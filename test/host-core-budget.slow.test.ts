import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupGroup, command, hold, launch, seed, share } from './support/budget';
import { alive, fixture, preloaded, stop, task, until, wait } from './support/jobs';

test('different repositories atomically share claims even at jobs=1 and report once per admission', async () => {
  const a = fixture({ a: task(command('a')) });
  const b = fixture({ b: task(command('b')), c: task(command('c')) });
  const env = share(a, b, '2');
  const occupied = join(env.PROOF_STATE_DIR, 'occupied');
  const overlap = join(env.PROOF_STATE_DIR, 'overlap');
  for (const f of [a, b]) {
    const declaration = JSON.parse(readFileSync(join(f.repo.path, 'proof.yaml'), 'utf8'));
    for (const entry of Object.values(declaration.tasks) as { run: string }[])
      entry.run = `mkdir "${occupied}" || touch "${overlap}"; ${entry.run}; rmdir "${occupied}"`;
    f.repo.commit({ 'proof.yaml': JSON.stringify(declaration) });
  }
  for (const [f, ids] of [
    [a, ['a']],
    [b, ['b', 'c']],
  ] as const)
    for (const id of ids) seed(f, id, [2]);
  const first = launch(a, env, '--jobs', '1');
  let second: ReturnType<typeof launch> | undefined;
  try {
    await until(() => a.has('a'));
    second = launch(b, { ...b.env, PROOF_CPUS: '2' }, '--jobs', '2');
    await until(() => Boolean(second?.text().includes(hold('b', '2.0', '2.0', 2))));
    const refused = performance.now();
    await Bun.sleep(350);
    expect(b.has('b') || b.has('c')).toBe(false);
    expect(second.text().split(hold('b', '2.0', '2.0', 2))).toHaveLength(2);
    a.mark('release-a');
    await until(() => b.has('b'));
    const admitted = performance.now();
    await until(() => Boolean(second?.text().includes(hold('c', '2.0', '2.0', 2))));
    await Bun.sleep(350);
    expect(b.has('c')).toBe(false);
    b.mark('release-b');
    await until(() => b.has('c'));
    b.mark('release-c');
    const firstOut = await first.green();
    const out = await second.green();
    using db = new Database(join(env.PROOF_STATE_DIR, 'proof.db'));
    const rows = db
      .query<{ task: string; held_seconds: number }, []>(
        "SELECT task, held_seconds FROM results WHERE key != 'history' ORDER BY id",
      )
      .all();
    expect(rows.find((row) => row.task === 'a')?.held_seconds).toBe(0);
    expect(firstOut).not.toContain('; held ');
    for (const row of rows.filter((row) => row.task !== 'a')) {
      expect(row.held_seconds).toBeGreaterThanOrEqual(0.35);
      expect(out).toMatch(
        new RegExp(`green ${row.task}[^\n]*; cores [0-9.]+; held ${row.held_seconds.toFixed(1)}s`),
      );
    }
    const held = (id: string) => rows.find((row) => row.task === id)?.held_seconds ?? NaN;
    expect(held('b')).toBeLessThan((admitted - refused) / 1000 + 0.3);
    // c's first refusal is silent (throttled) and comes with b's, so its wait spans b's.
    expect(held('c')).toBeGreaterThanOrEqual(held('b') + 0.35);
    expect(out.split('\n').filter((line) => line.startsWith('core budget:'))).toEqual([
      hold('b', '2.0', '2.0', 2),
      hold('c', '2.0', '2.0', 2),
    ]);
    expect(await Bun.file(overlap).exists()).toBe(false);
    expect(b.rows().filter((row) => row.key !== 'history')).toHaveLength(3);
  } finally {
    a.mark('release-a');
    b.mark('release-b');
    b.mark('release-c');
    await stop(first.child);
    if (second) await stop(second.child);
  }
}, 20000);

test('competing CLI reservations never overdraw the ledger', async () => {
  const a = fixture({ a: task(command('a')) });
  const b = fixture({ b: task(command('b')) });
  const env = share(a, b, '1');
  const barrier = join(env.PROOF_STATE_DIR, 'barrier');
  const preload = join(a.directory(), 'contend.ts');
  writeFileSync(
    preload,
    `
    import { Database } from 'bun:sqlite';
    import { existsSync, writeFileSync } from 'node:fs';
    import { CoreBudget } from ${JSON.stringify(new URL('../src/core-budget.ts', import.meta.url).pathname)};
    const base = ${JSON.stringify(barrier)};
    const id = process.env.CONTENDER;
    const other = id === 'a' ? 'b' : 'a';
    const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    const claim = CoreBudget.prototype.claim;
    let first = true;
    CoreBudget.prototype.claim = function(task) {
      if (first) {
        first = false;
        writeFileSync(base + '-ready-' + id, '');
        const deadline = Date.now() + 5000;
        while (!existsSync(base + '-go')) {
          if (Date.now() > deadline) throw Error('reservation barrier timed out');
          pause();
        }
      }
      return claim.call(this, task);
    };
    const query = Database.prototype.query;
    Database.prototype.query = function(sql, ...args) {
      const statement = query.call(this, sql, ...args);
      if (sql === 'SELECT * FROM claims') {
        const all = statement.all;
        statement.all = function(...args) {
          const rows = all.apply(this, args);
          writeFileSync(base + '-read-' + id, '');
          // A transaction keeps the other reader out; without it both empty reads rendezvous.
          const deadline = Date.now() + 1000;
          while (!existsSync(base + '-read-' + other) && Date.now() < deadline) pause();
          return rows;
        };
      }
      return statement;
    };
  `,
  );
  const runs = [a, b].map((f, i) =>
    launch(f, {
      ...f.env,
      PROOF_CPUS: '1',
      BUN_OPTIONS: `--preload=${preload}`,
      CONTENDER: i ? 'b' : 'a',
    }),
  );
  try {
    await until(() => ['a', 'b'].every((id) => existsSync(`${barrier}-ready-${id}`)));
    writeFileSync(`${barrier}-go`, '');
    await until(() =>
      [a, b].every(
        (f, i) => f.has(i ? 'b' : 'a') || runs[i]?.text().includes('core budget: holding'),
      ),
    );
    using db = new Database(join(env.PROOF_STATE_DIR, 'core-budget.db'));
    db.exec('PRAGMA busy_timeout = 5000');
    expect(db.query('SELECT sum(price) AS cores FROM claims').get()).toEqual({ cores: 1 });
    expect(Number(a.has('a')) + Number(b.has('b'))).toBe(1);
    a.mark('release-a');
    b.mark('release-b');
    for (const run of runs) await run.green();
  } finally {
    writeFileSync(`${barrier}-go`, '');
    a.mark('release-a');
    b.mark('release-b');
    for (const run of runs) await stop(run.child);
  }
}, 20000);

test('an oversized p90 task starts immediately and runs alone', async () => {
  const f = fixture({ big: task(command('big')), small: task(command('small')) });
  seed(f, 'big', [10, 1, 1, 3, 1, 1, 1, 1, 1, 1], 2);
  seed(f, 'small', [1]);
  const run = launch(f, { ...f.env, PROOF_CPUS: '2' }, '--jobs', '2');
  try {
    await until(() => f.has('big'));
    await until(() => run.text().includes(hold('small', '1.0', '3.0', 2)));
    expect(f.has('small')).toBe(false);
    f.mark('release-big');
    await until(() => f.has('small'));
    f.mark('release-small');
    await run.green();
  } finally {
    f.mark('release-big');
    f.mark('release-small');
    await stop(run.child);
  }
}, 15000);

for (const solo of [false, true]) {
  test(`fitting work bypasses an expensive task only within solo ordering: solo=${solo}`, async () => {
    const a = fixture({ a: task(command('a')) });
    const b = fixture({
      expensive: { ...task(command('expensive')), ...(solo ? { lane: 'solo' } : {}) },
      cheap: task(command('cheap')),
    });
    const env = share(a, b, '2');
    seed(a, 'a', [1]);
    seed(b, 'expensive', [2], 3);
    seed(b, 'cheap', [1]);
    const preload = join(b.directory(), 'no-cpus.ts');
    await Bun.write(
      preload,
      `import os from 'node:os'; import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(join(b.repo.path, 'scratch/preloaded'))}, 'yes'); os.cpus = () => { throw Error('sampled host'); };`,
    );
    const first = launch(a, env, '--jobs', '1');
    let second: ReturnType<typeof launch> | undefined;
    try {
      await until(() => a.has('a'));
      second = launch(
        b,
        { ...b.env, PROOF_CPUS: '2', BUN_OPTIONS: `--preload=${preload}` },
        '--jobs',
        '2',
      );
      await until(() => Boolean(second?.text().includes(hold('expensive', '2.0', '1.0', 2))));
      expect(b.has('preloaded')).toBe(true);
      if (solo) {
        await Bun.sleep(250);
        expect(b.has('cheap')).toBe(false);
      } else {
        await until(() => b.has('cheap'));
        expect(b.has('expensive')).toBe(false);
        b.mark('release-cheap');
      }
      a.mark('release-a');
      await until(() => b.has('expensive'));
      b.mark('release-expensive');
      await until(() => b.has('cheap'));
      b.mark('release-cheap');
      await first.green();
      await second.green();
    } finally {
      a.mark('release-a');
      b.mark('release-expensive');
      b.mark('release-cheap');
      await stop(first.child);
      if (second) await stop(second.child);
    }
  }, 20000);
}

test('a killed owner retains its claim until every member of its detached group exits', async () => {
  const a = fixture({
    a: task(
      `echo $$ > scratch/leader; sh -c 'echo $$ > scratch/child; ${wait('release-child')}' & ${wait('release-leader')}`,
    ),
  });
  const b = fixture({ b: task(command('b')) });
  const env = share(a, b, '1');
  const first = launch(a, env);
  let second: ReturnType<typeof launch> | undefined;
  let pgid: number | undefined;
  try {
    await until(() => a.has('child') && a.has('leader'));
    pgid = Number(a.read('leader'));
    // The task can run before its group is committed; killed in between, the owner's claim is freed.
    using ledger = new Database(join(env.PROOF_STATE_DIR, 'core-budget.db'));
    ledger.exec('PRAGMA busy_timeout = 5000');
    await until(
      () => ledger.query('SELECT 1 FROM claims WHERE pgid = ?').get(pgid as number) !== null,
    );
    first.child.kill('SIGKILL');
    await first.child.exited;
    a.mark('release-leader');
    await until(() => !alive(pgid as number));
    second = launch(b, { ...b.env, PROOF_CPUS: '1' });
    await until(() => Boolean(second?.text().includes(hold('b', '1.0', '1.0', 1))));
    expect(b.has('b')).toBe(false);
    a.mark('release-child');
    await until(() => b.has('b'));
    b.mark('release-b');
    await second.green();
  } finally {
    a.mark('release-child');
    a.mark('release-leader');
    b.mark('release-b');
    if (pgid) cleanupGroup(pgid);
    if (!first.child.signalCode) await stop(first.child);
    if (second) await stop(second.child);
  }
}, 20000);

test('no history costs one, PROVEN costs nothing, and a tiny price floors at a tenth', async () => {
  const a = fixture({ a: task(command('a')) });
  const b = fixture({
    proven: task('touch scratch/proven'),
    tiny: task(command('tiny')),
    rest: task(command('rest')),
  });
  const env = share(a, b, '1');
  expect(b.repo.cli(['record', 'proven', '--outcome', 'green'], b.env).code).toBe(0);
  seed(b, 'tiny', [0.001]);
  seed(b, 'rest', [0.9]);
  const first = launch(a, env, '--jobs', '1');
  let second: ReturnType<typeof launch> | undefined;
  try {
    await until(() => a.has('a'));
    second = launch(b, { ...b.env, PROOF_CPUS: '1' }, '--jobs', '3');
    await until(() => Boolean(second?.text().includes(hold('tiny', '0.1', '1.0', 1))));
    expect(b.has('proven') || b.has('tiny') || b.has('rest')).toBe(false);
    a.mark('release-a');
    await until(() => b.has('tiny') && b.has('rest'));
    b.mark('release-tiny');
    b.mark('release-rest');
    await first.green();
    await second.green();
  } finally {
    a.mark('release-a');
    b.mark('release-tiny');
    b.mark('release-rest');
    await stop(first.child);
    if (second) await stop(second.child);
  }
}, 20000);

for (const jobs of ['1', '2']) {
  test(`provider waits release claims and resume reacquires them at jobs=${jobs}`, async () => {
    const a = fixture(
      { a: task(command('a'), ['stack']) },
      {
        stack: { start: `touch scratch/provider; ${wait('ready')}` },
      },
    );
    const b = fixture({ b: task(command('b')) });
    const c = fixture({ c: task(command('c')) });
    const env = share(a, b, '1');
    share(a, c, '1', 'third');
    const blocker = launch(c, { ...c.env, PROOF_CPUS: '1' });
    await until(() => c.has('c'));
    const first = launch(a, env, '--jobs', jobs);
    let second: ReturnType<typeof launch> | undefined;
    try {
      await until(() => first.text().includes(hold('a', '1.0', '1.0', 1)));
      const started = performance.now();
      // Longer than a lone resumed wait's admission lag, so dropping either wait fails.
      await Bun.sleep(1000);
      c.mark('release-c');
      await until(() => a.has('provider'));
      const providerStarted = performance.now();
      second = launch(b, { ...b.env, PROOF_CPUS: '1' });
      await until(() => b.has('b'));
      await Bun.sleep(1200);
      a.mark('ready');
      await until(() => first.text().split(hold('a', '1.0', '1.0', 1)).length === 3);
      const resumed = performance.now();
      await Bun.sleep(350);
      expect(a.has('a')).toBe(false);
      b.mark('release-b');
      await until(() => a.has('a'));
      const admitted = performance.now();
      a.mark('release-a');
      await first.green();
      await second.green();
      await blocker.green();
      using db = new Database(join(env.PROOF_STATE_DIR, 'proof.db'));
      const row = db
        .query<{ held_seconds: number }, []>("SELECT held_seconds FROM results WHERE task = 'a'")
        .get();
      expect(row?.held_seconds).toBeGreaterThanOrEqual(1.35);
      expect(row?.held_seconds).toBeLessThan(
        (providerStarted - started + admitted - resumed) / 1000 + 0.3,
      );
    } finally {
      c.mark('release-c');
      await stop(blocker.child);
      a.mark('ready');
      a.mark('release-a');
      b.mark('release-b');
      await stop(first.child);
      if (second) await stop(second.child);
    }
  }, 20000);
}

test('a red releases its claim while its run stays alive', async () => {
  const a = fixture({ red: task('false'), held: task(command('held')) });
  const b = fixture({ b: task(command('b')) });
  const env = share(a, b, '2');
  seed(a, 'red', [1], 2);
  seed(a, 'held', [1]);
  seed(b, 'b', [1]);
  const first = launch(a, env, '--jobs', '1');
  let second: ReturnType<typeof launch> | undefined;
  try {
    await until(() => a.has('held'));
    second = launch(b, { ...b.env, PROOF_CPUS: '2' });
    await until(() => b.has('b'));
    b.mark('release-b');
    await second.green();
    a.mark('release-held');
    expect(await first.child.exited).toBe(1);
  } finally {
    a.mark('release-held');
    b.mark('release-b');
    await stop(first.child);
    if (second) await stop(second.child);
  }
}, 15000);

test('cancellation exits while waiting solely on another run and starts no command', async () => {
  const a = fixture({ a: task(command('a')) });
  const b = fixture({ b: task(command('b')) });
  const env = share(a, b, '1');
  const first = launch(a, env);
  let second: ReturnType<typeof launch> | undefined;
  try {
    await until(() => a.has('a'));
    second = launch(b, { ...b.env, PROOF_CPUS: '1' });
    await until(() => Boolean(second?.text().includes(hold('b', '1.0', '1.0', 1))));
    second.child.kill('SIGINT');
    await until(() => second?.child.exitCode !== null);
    expect(await second.child.exited).toBe(130);
    expect(b.has('b')).toBe(false);
  } finally {
    a.mark('release-a');
    b.mark('release-b');
    await stop(first.child);
    if (second) await stop(second.child);
  }
}, 15000);

for (const [jobs, values] of [
  ['1', ['0']],
  ['2', ['x', '1.5', '01', '', '9007199254740992']],
] as const) {
  for (const value of values) {
    test(`PROOF_CPUS=${JSON.stringify(value)} fails before tasks with jobs ${jobs}`, () => {
      const f = fixture({ a: task('touch scratch/ran') });
      const result = f.repo.cli(['run', '--jobs', jobs], { ...f.env, PROOF_CPUS: value });
      expect(result.code).toBe(2);
      expect(result.err).toContain('PROOF_CPUS');
      expect(f.has('ran')).toBe(false);
    });
  }
}
test('invalid capacity rejects an empty selection', () => {
  const f = fixture({});
  expect(f.repo.cli(['run'], { ...f.env, PROOF_CPUS: '0' }).code).toBe(2);
});

test('a queued PROVEN revised to RUN must acquire a claim even with its serial job slot', async () => {
  const a = fixture(
    {
      first: task(command('first')),
      revised: { ...task(command('revised')), inputs: ['later'] },
    },
    {},
    { later: 'old' },
  );
  const b = fixture({ b: task(command('b')) });
  const env = share(a, b, '2');
  seed(a, 'first', [1]);
  seed(a, 'revised', [2]);
  seed(b, 'b', [1]);
  expect(a.repo.cli(['record', 'revised', '--outcome', 'green'], a.env).code).toBe(0);
  const first = launch(a, env, '--jobs', '1');
  let second: ReturnType<typeof launch> | undefined;
  try {
    await until(() => a.has('first'));
    second = launch(b, { ...b.env, PROOF_CPUS: '2' });
    await until(() => b.has('b'));
    a.repo.write('later', 'changed');
    a.mark('release-first');
    await until(() => first.text().includes(hold('revised', '2.0', '1.0', 2)));
    expect(a.has('revised')).toBe(false);
    b.mark('release-b');
    await until(() => a.has('revised'));
    a.mark('release-revised');
    expect(await first.green()).toContain("RUN revised: undecidable: dirty input 'later'");
    await second.green();
  } finally {
    a.mark('release-first');
    a.mark('release-revised');
    b.mark('release-b');
    await stop(first.child);
    if (second) await stop(second.child);
  }
}, 20000);

test('a claim-binding failure kills and drains the spawned group before releasing', async () => {
  const f = fixture({ a: task('sleep 60') });
  const source = `
    import { CoreBudget } from ${JSON.stringify(new URL('../src/core-budget.ts', import.meta.url).pathname)};
    import { writeFileSync } from 'node:fs';
    CoreBudget.prototype.bind = (_id, pid) => {
      writeFileSync(${JSON.stringify(join(f.repo.path, 'scratch/pid'))}, String(pid));
      throw Error('injected bind failure');
    };
  `;
  const run = preloaded(f, source);
  let pid: number | undefined;
  try {
    await until(() => f.has('pid'));
    pid = Number(f.read('pid'));
    await until(() => run.child.exitCode !== null);
    expect(await run.child.exited).toBe(2);
    expect((await run.output)[1]).toContain('injected bind failure');
    expect(() => process.kill(-(pid as number), 0)).toThrow('ESRCH');
    using db = new Database(join(f.env.PROOF_STATE_DIR, 'core-budget.db'));
    expect(db.query('SELECT * FROM claims').all()).toEqual([]);
  } finally {
    if (pid) cleanupGroup(pid);
    await stop(run.child);
  }
}, 15000);
