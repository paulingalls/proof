import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { exited, output, Postgres, waitFor, watchOutput } from './support/postgres';
import type { Repo } from './support/repo';
import { clone, directory, gated, setup, task } from './support/work';

const postgres = new Postgres(true);
beforeAll(async () => {
  await postgres.start();
}, 180_000);
afterAll(async () => {
  await postgres.close();
});
test('work refuses dirty checkouts, invalid options and missing or unreachable sharing before claims', async () => {
  const f = await setup(postgres);
  expect(f.post().code).toBe(0);
  for (const kind of ['tracked', 'staged', 'untracked']) {
    const worker = clone(f.source);
    worker.write(kind === 'untracked' ? 'new' : 'input', 'dirty');
    if (kind === 'staged') worker.git('add', '.');
    const result = worker.cli(['work', '--once'], f.workerEnv);
    expect(result.code).toBe(2);
    expect(result.err).toContain('work requires a clean tree');
  }
  for (const args of [['--bad'], ['--once', '--once'], ['--fresh', '--fresh'], ['extra']]) {
    const result = f.worker.cli(['work', ...args], f.workerEnv);
    expect(result.code).toBe(2);
    expect(result.err).toContain('usage: proof work [--once]');
  }
  const missing = f.worker.cli(['work', '--once'], { PROOF_STATE_DIR: directory() });
  expect(missing.code).toBe(2);
  expect(missing.err).toContain('work requires a shared store');
  const config = directory();
  mkdirSync(join(config, 'proof'));
  writeFileSync(join(config, 'proof/store'), `${f.env.PROOF_STORE}\nother-project\n`);
  const excluded = f.worker.cli(['work', '--once'], {
    PROOF_STATE_DIR: directory(),
    XDG_CONFIG_HOME: config,
  });
  expect(excluded.code).toBe(2);
  expect(excluded.err).toContain("project 'work' is not listed");
  const offline = f.worker.cli(['work', '--once'], {
    ...f.workerEnv,
    PROOF_STORE: 'postgres://127.0.0.1:1/missing',
  });
  expect(offline.code).toBe(2);
  expect(offline.err).toContain('Postgres store');
  expect(offline.err).not.toContain('using this machine');
  expect(await f.sql`SELECT claim_host, outcome FROM jobs`).toEqual([
    { claim_host: null, outcome: null },
  ]);
});
test('a clean worker with no jobs exits zero', async () => {
  const f = await setup(postgres);
  const result = f.work();
  expect(result.code).toBe(0);
  expect(result.err).toBe('');
});
test('reopens a pre-extension registry and executes a legacy writer job', async () => {
  const f = await setup(postgres);
  const [{ key }] = JSON.parse(f.poster.cli(['plan', '--json'], f.env).out);
  await f.sql`DROP TABLE IF EXISTS workers`;
  await f.sql`ALTER TABLE jobs DROP COLUMN IF EXISTS claim_token`;
  await f.sql`ALTER TABLE jobs DROP COLUMN IF EXISTS rerun_reason`;
  await f.sql`ALTER TABLE jobs DROP COLUMN IF EXISTS price`;
  const commit = f.poster.git('rev-parse', 'HEAD');
  await f.sql`INSERT INTO jobs (project, "commit", task, key, platforms, poster_host, posted_at) VALUES ('work', ${commit}, 'a', ${key}, ${JSON.stringify([process.platform])}, 'legacy-poster', '2026-12-27')`;
  expect(f.work().code).toBe(0);
  expect((await f.sql`SELECT to_regclass('workers')::text AS name`)[0].name).toBe('workers');
  expect(await f.sql`SELECT outcome, poster_host, rerun_reason, price FROM jobs`).toEqual([
    { outcome: 'green', poster_host: 'legacy-poster', rerun_reason: null, price: null },
  ]);
});
test('fetches the posted commit, uses ordinary sandboxes and publishes each task outcome', async () => {
  const control = directory();
  const f = await setup(
    postgres,
    {
      a: task(`test ! -f proof.yaml && cat input > '${control}/bytes'`),
      red: task('exit 1'),
      blocked: task('true', { needs: ['broken'] }),
      foreign: task(`touch '${control}/foreign'`, {
        platforms: [process.platform === 'darwin' ? 'linux' : 'darwin'],
      }),
    },
    { providers: { broken: { start: 'exit 1' } } },
  );
  const commit = f.poster.commit({ input: 'posted' });
  expect(f.post().code).toBe(0);
  const result = f.work();
  expect(result).toMatchObject({ code: 1 });
  expect(result.err).toBe('');
  expect(readFileSync(join(control, 'bytes'), 'utf8')).toBe('posted');
  expect(existsSync(join(control, 'foreign'))).toBe(false);
  expect(f.worker.git('rev-parse', 'HEAD')).toBe(commit);
  expect(await f.sql`SELECT task, outcome, finishing_host FROM jobs ORDER BY task`).toEqual([
    { task: 'a', outcome: 'green', finishing_host: hostname() },
    { task: 'blocked', outcome: 'incomplete', finishing_host: hostname() },
    { task: 'foreign', outcome: null, finishing_host: null },
    { task: 'red', outcome: 'red', finishing_host: hostname() },
  ]);
  expect(await f.sql`SELECT task, outcome, "commit", host FROM results ORDER BY task`).toEqual([
    { task: 'a', outcome: 'green', commit, host: hostname() },
    { task: 'blocked', outcome: 'incomplete', commit, host: hostname() },
    { task: 'red', outcome: 'red', commit, host: hostname() },
  ]);
  expect(f.poster.cli(['plan'], f.env).out).toContain('PROVEN a');
  expect(f.poster.cli(['plan'], f.env).out).toContain('REFUSED red');
});
test('claims no jobs for another project or another platform', async () => {
  const f = await setup(postgres);
  expect(f.post().code).toBe(0);
  await f.sql`UPDATE jobs SET project = 'other'`;
  expect(f.work().code).toBe(0);
  await f.sql`UPDATE jobs SET project = 'work', platforms = ${JSON.stringify([process.platform === 'darwin' ? 'linux' : 'darwin'])}`;
  expect(f.work().code).toBe(0);
  expect(await f.sql`SELECT claim_host, outcome FROM jobs`).toEqual([
    { claim_host: null, outcome: null },
  ]);
  expect(await f.sql`SELECT * FROM results`).toHaveLength(0);
  await f.sql`UPDATE jobs SET platforms = ${JSON.stringify([process.platform])}`;
  expect(f.work().code).toBe(0);
  expect(await f.sql`SELECT outcome FROM jobs`).toEqual([{ outcome: 'green' }]);
});
test('reuses a newly shared proof naming its proving host and refuses a newly unchanged red', async () => {
  const control = directory();
  const f = await setup(
    postgres,
    { a: task(`touch '${control}/task'`, { needs: ['p'] }), red: task(`touch '${control}/red'`) },
    { providers: { p: { start: `touch '${control}/provider'` } } },
  );
  expect(f.post().code).toBe(0);
  expect(f.poster.cli(['record', 'a', '--outcome', 'green'], f.env).code).toBe(0);
  expect(f.poster.cli(['record', 'red', '--outcome', 'red'], f.env).code).toBe(0);
  await f.sql`UPDATE results SET host = 'proving-host' WHERE task = 'a'`;
  const result = f.work();
  expect(result.code).toBe(1);
  expect(result.out).toContain('a green on proving-host');
  expect(result.out).toContain('REFUSED red');
  for (const marker of ['task', 'red', 'provider'])
    expect(existsSync(join(control, marker))).toBe(false);
  expect(await f.sql`SELECT * FROM results`).toHaveLength(2);
  expect(await f.sql`SELECT task, outcome, finishing_host FROM jobs ORDER BY task`).toEqual([
    { task: 'a', outcome: 'green', finishing_host: 'proving-host' },
    { task: 'red', outcome: 'red', finishing_host: hostname() },
  ]);
});

test('declines mismatched or unavailable dimension keys without providers and another worker can finish', async () => {
  const control = directory();
  const f = await setup(
    postgres,
    { a: task(`touch '${control}/task'`, { dimensions: ['tool'], needs: ['p'] }) },
    {
      dimensions: { tool: 'test "$TOOL" != fail && printf "%s" "$TOOL"' },
      providers: { p: { start: `touch '${control}/provider'` } },
    },
  );
  f.poster.git('push', 'origin', 'HEAD:refs/heads/posted');
  expect(f.poster.cli(['post'], { ...f.env, TOOL: 'posted' }).code).toBe(0);
  for (const TOOL of ['different', 'fail']) {
    const result = f.worker.cli(['work', '--once'], { ...f.workerEnv, TOOL });
    expect(result.code).toBe(0);
    expect(result.out).toContain('a: key differs from posted key');
    expect(await f.sql`SELECT claim_host, outcome FROM jobs`).toEqual([
      { claim_host: null, outcome: null },
    ]);
    for (const marker of ['task', 'provider'])
      expect(existsSync(join(control, marker))).toBe(false);
  }
  expect(f.worker.cli(['work', '--once'], { ...f.workerEnv, TOOL: 'posted' }).code).toBe(0);
  expect(await f.sql`SELECT outcome FROM jobs`).toEqual([{ outcome: 'green' }]);
});

test('two workers claim one job exactly once', async () => {
  const control = directory();
  const f = await setup(postgres, {
    a: task(
      `echo run >> '${control}/runs'; touch '${control}/ready'; while [ ! -f '${control}/release' ]; do sleep 0.05; done`,
    ),
  });
  expect(f.post().code).toBe(0);
  const second = clone(f.source);
  await f.sql`BEGIN`;
  await f.sql`LOCK TABLE jobs IN ACCESS EXCLUSIVE MODE`;
  const [{ pid: blocker }] = await f.sql`SELECT pg_backend_pid() AS pid`;
  const observer = postgres.connect(f.env.PROOF_STORE);
  const children = [
    f.worker.spawnCli(['work', '--once'], f.workerEnv),
    second.spawnCli(['work', '--once'], { ...f.workerEnv, PROOF_STATE_DIR: directory() }),
  ];
  try {
    await waitFor(
      async () =>
        (
          await observer`WITH RECURSIVE blocked(pid) AS (
            SELECT pid FROM pg_stat_activity WHERE ${blocker} = ANY(pg_blocking_pids(pid))
            UNION
            SELECT activity.pid FROM pg_stat_activity activity JOIN blocked
              ON blocked.pid = ANY(pg_blocking_pids(activity.pid))
          ) SELECT pid FROM blocked`
        ).length === 2,
    );
    await f.sql`ROLLBACK`;
    await waitFor(async () => existsSync(join(control, 'ready')));
    writeFileSync(join(control, 'release'), '');
    for (const child of children) {
      await waitFor(async () => child.exitCode !== null);
      expect((await output(child)).code).toBe(0);
    }
    expect(readFileSync(join(control, 'runs'), 'utf8')).toBe('run\n');
    expect(await f.sql`SELECT * FROM results`).toHaveLength(1);
  } finally {
    await f.sql`ROLLBACK`;
    for (const child of children) {
      child.kill('SIGKILL');
      await child.exited;
    }
  }
});

test('a green result without a published proof leaves the job open', async () => {
  const f = await setup(postgres, { a: task('echo changed > "$TARGET"', { env: ['TARGET'] }) });
  const TARGET = join(f.worker.path, 'input');
  f.poster.git('push', 'origin', 'HEAD:refs/heads/posted');
  expect(f.poster.cli(['post'], { ...f.env, TARGET }).code).toBe(0);
  const result = f.worker.cli(['work', '--once'], { ...f.workerEnv, TARGET });
  expect(result.code).toBe(1);
  expect(result.out).toContain('no proof published');
  expect(await f.sql`SELECT outcome FROM results`).toEqual([{ outcome: 'green' }]);
  expect(await f.sql`SELECT * FROM proofs`).toHaveLength(0);
  expect(await f.sql`SELECT outcome, claim_host FROM jobs`).toEqual([
    { outcome: null, claim_host: null },
  ]);
});

test('stored rerun reasons reach only their tasks while a refused sibling runs nothing', async () => {
  const control = directory();
  const f = await setup(postgres, {
    a: task('true'),
    b: task('true'),
    c: task(`touch '${control}/c'`),
  });
  expect(f.post().code).toBe(0);
  for (const id of ['a', 'b', 'c'])
    expect(f.poster.cli(['record', id, '--outcome', 'red'], f.env).code).toBe(0);
  for (const id of ['a', 'b'])
    expect(f.post('--rerun-red', `reason ${id}`, '--tasks', id).code).toBe(0);
  const result = f.work();
  expect(result.code).toBe(1);
  expect(existsSync(join(control, 'c'))).toBe(false);
  expect(
    await f.sql`SELECT task, outcome, rerun_reason FROM results WHERE outcome = 'green' ORDER BY task`,
  ).toEqual([
    { task: 'a', outcome: 'green', rerun_reason: 'reason a' },
    { task: 'b', outcome: 'green', rerun_reason: 'reason b' },
  ]);
  expect(await f.sql`SELECT task, outcome FROM jobs ORDER BY task`).toEqual([
    { task: 'a', outcome: 'green' },
    { task: 'b', outcome: 'green' },
    { task: 'c', outcome: 'red' },
  ]);
});

test('rechecks the posted identity after provider startup changes the committed input', async () => {
  const control = directory();
  const f = await setup(
    postgres,
    {
      a: task(`touch '${control}/task'`, { needs: ['p'], lane: 'serial' }),
      b: task(`touch '${control}/task'`, { needs: ['q'], lane: 'serial' }),
    },
    {
      lanes: { serial: 1 },
      providers: {
        p: { start: 'echo changed > input; git add input; git commit -qm provider' },
        q: { start: `touch '${control}/q'` },
      },
    },
  );
  expect(f.post().code).toBe(0);
  const result = f.work();
  expect(result.code).toBe(0);
  expect(result.out).toContain('a: key differs from posted key');
  expect(existsSync(join(control, 'task'))).toBe(false);
  expect(existsSync(join(control, 'q'))).toBe(false);
  expect(await f.sql`SELECT outcome, claim_host FROM jobs`).toEqual(
    Array(2).fill({ outcome: null, claim_host: null }),
  );
  expect(await f.sql`SELECT * FROM results`).toHaveLength(0);
});

for (const noticed of ['result', 'claim']) {
  test(`an outage noticed by a ${noticed} returns running jobs and a new run takes the rest`, async () => {
    const control = directory();
    const f = await setup(postgres, {
      a: task(gated(control, 'a')),
      b: task(gated(control, 'b')),
      c: task(`touch '${control}/c'`),
    });
    // An empty worker run creates the ledger, so another owner can hold the third core.
    expect(f.work().code).toBe(0);
    const ledger = new Database(join(f.workerEnv.PROOF_STATE_DIR, 'core-budget.db'));
    ledger.exec('PRAGMA busy_timeout = 5000');
    ledger
      .query("INSERT INTO claims (run, task, owner, price) VALUES ('other', 'other', ?, 1)")
      .run(process.pid);
    expect(f.post().code).toBe(0);
    const child = f.worker.spawnCli(['work', '--once'], { ...f.workerEnv, PROOF_CPUS: '3' });
    let err = '';
    const done = watchOutput(child, undefined, (text) => {
      err = text;
    });
    let stopped = false;
    try {
      await waitFor(async () => existsSync(join(control, 'a')) && existsSync(join(control, 'b')));
      expect(await f.sql`SELECT claim_host FROM jobs WHERE task = 'c'`).toEqual([
        { claim_host: null },
      ]);
      postgres.stop();
      stopped = true;
      const free = () => ledger.exec("DELETE FROM claims WHERE run = 'other'");
      if (noticed === 'claim') {
        free();
        await waitFor(async () => err.includes('claim unavailable; this run claims no more jobs:'));
      }
      // Otherwise `c` gets no cores until the store is back, so only the run's own store knows.
      else ledger.exec("UPDATE claims SET price = 3 WHERE run = 'other'");
      writeFileSync(join(control, 'release-a'), '');
      const db = new Database(join(f.workerEnv.PROOF_STATE_DIR, 'proof.db'));
      db.exec('PRAGMA busy_timeout = 1000');
      const results = () => db.query('SELECT task, outcome FROM results ORDER BY task').all();
      try {
        await waitFor(async () => results().length === 1);
        expect(child.exitCode).toBe(null);
        writeFileSync(join(control, 'release-b'), '');
        await waitFor(async () => results().length === 2);
        expect(results()).toEqual([
          { task: 'a', outcome: 'green' },
          { task: 'b', outcome: 'green' },
        ]);
      } finally {
        db.close();
      }
      expect(existsSync(join(control, 'c'))).toBe(false);
      await postgres.restart();
      stopped = false;
      // The worker allows itself 30 s to return its jobs.
      await waitFor(
        async () => (await f.sql`SELECT 1 FROM jobs WHERE claim_host IS NOT NULL`).length === 0,
        40,
      ).catch((error) => {
        // Seen once at host load 93: say what the worker was doing when it had not let go.
        throw new Error(`${error.message}; worker stderr so far:\n${err}`);
      });
      free();
      await waitFor(async () => child.exitCode !== null);
      const result = await done;
      expect(result.code, result.out + result.err).toBe(1);
      // The second says "not shared" only if the first had already found the store down.
      expect(result.out).toContain('sharing uncertain');
      expect(result.out.match(/; (sharing uncertain|not shared)/g)).toHaveLength(2);
      expect(result.out.match(/returned job /g)).toHaveLength(2);
      expect(
        await f.sql`SELECT task, outcome, claim_host IS NULL AS open FROM jobs ORDER BY id`,
      ).toEqual([
        { task: 'a', outcome: null, open: true },
        { task: 'b', outcome: null, open: true },
        { task: 'c', outcome: 'green', open: false },
      ]);
      expect(await f.sql`SELECT task FROM proofs`).toEqual([{ task: 'c' }]);
      // `c` ran after the outage, so only the two returned jobs must stay unproven.
      expect(f.poster.cli(['plan', '--tasks', 'a', 'b'], f.env).out).not.toMatch(/^PROVEN /m);
    } finally {
      ledger.close();
      child.kill('SIGKILL');
      await done;
      if (stopped) await postgres.restart();
    }
  });
}

test('a waiting worker takes a later post and its real outcomes release post --wait', async () => {
  const f = await setup(postgres);
  f.poster.git('push', 'origin', 'HEAD:refs/heads/posted');
  let text = '';
  const worker = f.worker.spawnCli(['work'], f.workerEnv);
  const done = watchOutput(worker, (out) => {
    text = out;
  });
  let waiter: ReturnType<Repo['spawnCli']> | undefined;
  try {
    await waitFor(async () => text.includes('waiting for jobs'));
    waiter = f.poster.spawnCli(['post', '--wait'], f.env);
    const waited = output(waiter);
    await waitFor(async () => waiter?.exitCode !== null);
    const result = await waited;
    expect(result.code).toBe(0);
    expect(result.out).toContain(`a green on ${hostname()}`);
    expect(result.out.match(/finished job/g)).toHaveLength(1);
    expect(f.poster.cli(['plan'], f.env).out).toContain('PROVEN a');
    worker.kill('SIGTERM');
    await waitFor(async () => worker.exitCode !== null);
    expect((await done).code).toBe(143);
  } finally {
    worker.kill('SIGKILL');
    await done;
    waiter?.kill('SIGKILL');
    await waiter?.exited;
  }
  f.poster.commit({ input: 'once' });
  f.poster.git('push', 'origin', 'HEAD:refs/heads/posted');
  text = '';
  const queued = f.poster.spawnCli(['post', '--wait'], f.env);
  const queuedDone = watchOutput(queued, (out) => {
    text = out;
  });
  let once: ReturnType<Repo['spawnCli']> | undefined;
  try {
    await waitFor(async () => text.includes('posted job'));
    once = f.worker.spawnCli(['work', '--once'], f.workerEnv);
    const onceDone = output(once);
    await waitFor(async () => once?.exitCode !== null);
    expect((await onceDone).code).toBe(0);
    await waitFor(async () => queued.exitCode !== null);
    expect((await queuedDone).out).toContain(`a green on ${hostname()}`);
    expect(queued.exitCode).toBe(0);
  } finally {
    once?.kill('SIGKILL');
    await once?.exited;
    queued.kill('SIGKILL');
    await queuedDone;
  }
});

for (const active of [false, true])
  test(`signals clean up worker claims and providers; active=${active}`, async () => {
    for (const [signal, code] of [
      ['SIGINT', 130],
      ['SIGTERM', 143],
      ['SIGHUP', 129],
    ] as const) {
      const control = directory();
      const f = await setup(
        postgres,
        // exec: a signal sent as the marker appears would otherwise race the shell's fork of
        // sleep, and a member the group signal missed keeps the run draining for 100 s.
        { a: task(`touch '${control}/ready'; exec sleep 100`, { needs: ['p'] }) },
        { providers: { p: { start: 'true', stop: `touch '${control}/stopped'` } } },
      );
      if (active) expect(f.post().code).toBe(0);
      let text = '';
      const child = f.worker.spawnCli(['work'], f.workerEnv);
      const done = watchOutput(child, (out) => {
        text = out;
      });
      try {
        await waitFor(async () =>
          active ? existsSync(join(control, 'ready')) : text.includes('waiting for jobs'),
        );
        expect(await f.sql`SELECT host FROM workers`).toEqual([{ host: hostname() }]);
        child.kill(signal);
        await exited(child, done);
        expect((await done).code).toBe(code);
        expect(await f.sql`SELECT * FROM workers`).toHaveLength(0);
        expect(
          await f.sql`SELECT * FROM jobs WHERE outcome IS NULL AND claim_host IS NOT NULL`,
        ).toHaveLength(0);
        if (active) {
          expect(existsSync(join(control, 'stopped'))).toBe(true);
          expect(await f.sql`SELECT outcome, claim_host FROM jobs`).toEqual([
            { outcome: null, claim_host: null },
          ]);
        }
      } finally {
        child.kill('SIGKILL');
        await done;
      }
    }
  });

test('a stop while the worker reads a commit starts none of its jobs', async () => {
  const control = directory();
  const f = await setup(
    postgres,
    { a: task(`touch '${control}/ran'`, { dimensions: ['d'] }) },
    { dimensions: { d: `test ! -f '${control}/armed' || kill -TERM $PPID; echo same` } },
  );
  expect(f.post().code).toBe(0);
  writeFileSync(join(control, 'armed'), '');
  const result = await output(f.worker.spawnCli(['work'], f.workerEnv));
  expect(result.code, result.err).toBe(143);
  expect(existsSync(join(control, 'ran'))).toBe(false);
  expect(await f.sql`SELECT outcome, claim_host FROM jobs`).toEqual([
    { outcome: null, claim_host: null },
  ]);
});

test('a task that ignores the stop still ends at its own timeout and returns its job', async () => {
  const control = directory();
  const f = await setup(postgres, {
    a: task(`trap '' TERM; touch '${control}/ready'; while :; do sleep 0.1; done`, { timeout: 3 }),
  });
  expect(f.post().code).toBe(0);
  const child = f.worker.spawnCli(['work'], f.workerEnv);
  const done = output(child);
  try {
    await waitFor(async () => existsSync(join(control, 'ready')));
    child.kill('SIGTERM');
    expect(await Promise.race([done.then(({ code }) => code), Bun.sleep(12_000)])).toBe(143);
    expect(await f.sql`SELECT outcome, claim_host FROM jobs`).toEqual([
      { outcome: null, claim_host: null },
    ]);
  } finally {
    child.kill('SIGKILL');
    await done;
  }
});
