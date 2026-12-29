import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Postgres, waitFor } from './support/postgres';
import { clone, directory, gated, launch, loaded, setup, task } from './support/work';

const postgres = new Postgres();
beforeAll(async () => {
  await postgres.start();
}, 180_000);
afterAll(async () => {
  await postgres.close();
});
async function fixture(offer: boolean, warm: boolean, lane?: string, extra = {}, holdStart = warm) {
  const control = directory();
  const has = (id: string) => existsSync(join(control, id));
  const release = (id: string) => writeFileSync(join(control, `release-${id}`), '');
  const f = await setup(
    postgres,
    {
      ...(warm ? { warm: task(gated(control, 'warm'), { needs: ['p'], lane: 'lane' }) } : {}),
      a: task(gated(control, 'a'), { needs: ['p'], lane: 'lane', ...extra }),
      ...(warm ? { b: task(gated(control, 'b'), { needs: ['p'], lane: 'lane' }) } : {}),
      ...(warm ? {} : { sibling: task(`echo hit >> '${control}/sibling'`) }),
      local: task(gated(control, 'local'), { platforms: undefined }),
    },
    {
      lanes: { lane: 2 },
      providers: {
        p: {
          start: holdStart ? gated(control, 'p') : `echo hit >> '${control}/p'`,
          stop: 'true',
          'start-cores': 3,
          lane,
        },
      },
    },
  );
  expect(f.poster.cli(['plan'], f.env).code).toBe(0);
  await f.sql`INSERT INTO results (project, task, key, outcome, seconds, cpu_seconds, host, "commit", dirty, finished_at)
    VALUES ('work', 'local', 'history', 'green', 1, ${warm ? 1 : 2}, 'host', 'old', 0, ${new Date().toISOString()})`;
  const env = { ...f.workerEnv, PROOF_CPUS: warm ? '3' : '4' };
  if (!offer) expect(f.post().code).toBe(0);
  const runs: ReturnType<typeof launch>[] = [];
  const start = (offered = offer, other = false, more = {}) => {
    const run = launch(
      offered ? f.poster : f.worker,
      offered
        ? [
            'run',
            '--offer',
            '--jobs',
            '4',
            '--tasks',
            ...(warm ? ['warm', 'a', 'b'] : ['a', 'sibling']),
          ]
        : ['work', '--once'],
      { ...env, ...(other ? { PROOF_STATE_DIR: directory() } : {}), ...more },
    );
    runs.push(run);
    return run;
  };
  const blocker = () => {
    const run = launch(f.poster, ['run', '--tasks', 'local'], env);
    runs.push(run);
    return run;
  };
  const rows = async (): Promise<
    { task: string; claim_token: string | null; outcome: string | null }[]
  > => f.sql`SELECT task, claim_token, outcome FROM jobs ORDER BY task`;
  const wait = async (check: () => Promise<boolean>) => {
    try {
      await waitFor(check);
    } catch (error) {
      using db = new Database(join(env.PROOF_STATE_DIR, 'core-budget.db'));
      throw new Error(
        `${error}\n${JSON.stringify(await rows())}\n${JSON.stringify(db.query('SELECT * FROM claims').all())}\n${runs.map((r) => r.out() + r.err()).join('\n')}`,
      );
    }
  };
  return { ...f, has, release, start, blocker, rows, wait, control };
}
for (const offer of [false, true])
  for (const remote of [false, true]) {
    test(`cold provider stays movable: offer=${offer}, remote=${remote}`, async () => {
      const f = await fixture(offer, false, undefined, {}, true);
      const blocker = f.blocker();
      await f.wait(async () => f.has('local'));
      const first = f.start();
      await f.wait(
        async () =>
          f.has('sibling') &&
          (first.out().includes('holding a') ||
            (await f.rows()).some((r) => r.task === 'a' && r.claim_token !== null) ||
            first.out().includes("holding provider 'p'")),
      );
      expect((await f.rows()).find((r) => r.task === 'a')?.claim_token).toBeNull();
      expect(first.out()).toContain('holding a; price 3.0 cores');
      expect(f.has('p')).toBe(false);
      const executor = remote ? f.start(false, true) : first;
      if (!remote) f.release('local');
      await f.wait(async () => f.has('p'));
      expect((await f.rows()).find((r) => r.task === 'a')?.claim_token).not.toBeNull();
      const row = () => {
        using db = new Database(join(f.workerEnv.PROOF_STATE_DIR, 'core-budget.db'));
        return db.query('SELECT task, price, claimed_at FROM claims WHERE task = ?').get('a') as {
          task: string;
          price: number;
          claimed_at: number;
        } | null;
      };
      const initial = remote ? null : row();
      if (!remote) expect(initial).toMatchObject({ task: 'a', price: 3 });
      f.release('p');
      await f.wait(async () => f.has('a'));
      if (!remote)
        expect(row()).toMatchObject({ task: 'a', price: 1, claimed_at: initial?.claimed_at });
      if (remote) expect(executor.out()).toContain("provider 'p' start ready");
      f.release('a');
      expect((await executor.done).code).toBe(0);
      f.release('local');
      expect((await blocker.done).code).toBe(0);
      expect((await first.done).code).toBe(0);
      expect(first.out()).not.toContain("holding provider 'p'");
      expect(readFileSync(join(f.control, 'p'), 'utf8')).toBe('hit\n');
      expect((await f.rows()).every((r) => r.outcome === 'green')).toBe(true);
    });
  }
for (const lane of [undefined, 'lane']) {
  test(`only an available warm provider slot avoids startup price: lane=${lane}`, async () => {
    const f = await fixture(false, true, lane);
    const worker = f.start();
    await f.wait(async () => f.has('p'));
    const blocker = f.blocker();
    await f.wait(
      async () =>
        blocker.out().includes('holding local') && (!lane || worker.out().includes('holding a')),
    );
    f.release('p');
    await f.wait(async () => f.has('warm'));
    if (lane) {
      expect((await f.rows()).find((r) => r.task === 'a')?.claim_token).toBeNull();
      expect(readFileSync(join(f.control, 'p'), 'utf8')).toBe('hit\n');
      f.release('warm');
    }
    await f.wait(async () => f.has('a') && f.has('local'));
    expect((await f.rows()).find((r) => r.task === 'b')?.claim_token).toBeNull();
    f.release('a');
    await f.wait(async () => f.has('b'));
    expect(readFileSync(join(f.control, 'p'), 'utf8')).toBe('hit\n');
    f.release('warm');
    f.release('b');
    f.release('local');
    expect((await worker.done).code).toBe(0);
    expect((await blocker.done).code).toBe(0);
  });
}
test('an overloaded host asks for start room before it reserves container memory', async () => {
  const f = await fixture(false, false, undefined, { 'container-gb': 1 });
  const load = loaded(undefined, 4);
  load.set(9);
  const blocker = f.blocker();
  await f.wait(async () => f.has('local'));
  const worker = f.start(false, false, { ...load.env, PROOF_CONTAINER_GB: '10' });
  await f.wait(async () => worker.out().includes('holding a'));
  expect(worker.out()).toContain('holding a; price 3.0 cores');
  load.set(0, 0, 1);
  f.release('local');
  await f.wait(async () => f.has('a'));
  f.release('a');
  expect((await worker.done).code).toBe(0);
  expect((await blocker.done).code).toBe(0);
});
test('a worker held only by start room takes another commit that fits', async () => {
  const f = await fixture(false, false);
  const blocker = f.blocker();
  await f.wait(async () => f.has('local'));
  const worker = f.start();
  await f.wait(async () => f.has('sibling') && worker.out().includes('holding a'));
  f.poster.commit({ input: 'new' });
  expect(f.post('--tasks', 'sibling').code).toBe(0);
  await f.wait(async () => readFileSync(join(f.control, 'sibling'), 'utf8') === 'hit\nhit\n');
  expect((await f.rows()).find((r) => r.task === 'a')?.claim_token).toBeNull();
  expect(f.has('p')).toBe(false);
  f.release('local');
  await f.wait(async () => f.has('a'));
  f.release('a');
  expect((await worker.done).code).toBe(0);
  expect((await blocker.done).code).toBe(0);
});

test('two workers acquire the solo turn atomically with their task claims', async () => {
  const control = directory();
  const first = await setup(
    postgres,
    { a: task(gated(control, 'a'), { lane: 'solo', needs: ['p'] }) },
    { providers: { p: { start: gated(control, 'start-a') } } },
  );
  const second = await setup(
    postgres,
    { b: task(gated(control, 'b'), { lane: 'solo', needs: ['p'] }) },
    { providers: { p: { start: gated(control, 'start-b') } } },
  );
  expect(first.post().code).toBe(0);
  expect(second.post().code).toBe(0);
  const state = directory();
  const preload = join(control, 'race.ts');
  writeFileSync(
    preload,
    `
    import { CoreBudget } from ${JSON.stringify(new URL('../src/core-budget.ts', import.meta.url).pathname)};
    import { writeFileSync, readdirSync } from 'node:fs';
    const claim = CoreBudget.prototype.claim;
    let first = true;
    CoreBudget.prototype.claim = function(...args) {
      if (first) {
        first = false;
        writeFileSync(${JSON.stringify(control)} + '/arrival-' + process.pid, '');
        const end = Date.now() + 8000;
        while (readdirSync(${JSON.stringify(control)}).filter(n => n.startsWith('arrival-')).length < 2) {
          if (Date.now() > end) throw new Error('solo race did not rendezvous');
          Bun.sleepSync(10);
        }
      }
      return claim.apply(this, args);
    };
  `,
  );
  const runs = [first, second].map((f) =>
    launch(
      f.worker,
      ['work', '--once'],
      { ...f.workerEnv, PROOF_STATE_DIR: state, PROOF_CPUS: '4' },
      preload,
    ),
  );
  const has = (id: string) => existsSync(join(control, id));
  await waitFor(async () => has('start-a') || has('start-b'));
  // Let the losing worker reach its atomic refusal, before inspecting either ledger.
  await waitFor(
    async () =>
      runs.some((r) => r.out().includes('solo task')) || (has('start-a') && has('start-b')),
  );
  using db = new Database(join(state, 'core-budget.db'));
  const diagnostics = () => runs.map((r) => r.out() + r.err()).join('\n');
  expect(db.query('SELECT * FROM solos').all(), diagnostics()).toHaveLength(1);
  expect(db.query('SELECT * FROM claims').all(), diagnostics()).toHaveLength(1);
  const jobs = [
    ...(await first.sql`SELECT claim_token FROM jobs`),
    ...(await second.sql`SELECT claim_token FROM jobs`),
  ];
  expect(
    jobs.filter((j) => j.claim_token !== null),
    diagnostics(),
  ).toHaveLength(1);
  const plain = clone();
  plain.commit({
    'proof.yaml': JSON.stringify({ version: 1, project: 'plain', tasks: { plain: task('true') } }),
    input: 'plain',
  });
  const normal = plain.cli(['run'], { PROOF_STATE_DIR: state, PROOF_CPUS: '4' });
  expect(normal.code, normal.out + normal.err).toBe(0);
  for (const id of ['start-a', 'start-b', 'a', 'b'])
    writeFileSync(join(control, `release-${id}`), '');
  for (const run of runs) expect((await run.done).code, diagnostics()).toBe(0);
});

for (const offered of [false, true]) {
  test(`a zero start runs before its job or host claim; offered=${offered}`, async () => {
    const control = directory();
    const f = await setup(
      postgres,
      { a: task(gated(control, 'a'), { needs: ['p'], lane: 'solo' }) },
      {
        providers: { p: { start: gated(control, 'p'), 'start-cores': 0, 'memory-gb': 2 } },
      },
    );
    if (!offered) expect(f.post().code).toBe(0);
    const env = { ...f.workerEnv, PROOF_CPUS: '1' };
    const run = launch(
      offered ? f.poster : f.worker,
      offered ? ['run', '--offer'] : ['work', '--once'],
      env,
    );
    await waitFor(async () => existsSync(join(control, 'p')));
    using db = new Database(join(env.PROOF_STATE_DIR, 'core-budget.db'));
    expect(db.query('SELECT * FROM claims').all()).toEqual([]);
    expect(db.query('SELECT * FROM solos').all()).toEqual([]);
    expect(await f.sql`SELECT claim_token FROM jobs`).toEqual([{ claim_token: null }]);
    writeFileSync(join(control, 'release-p'), '');
    await waitFor(async () => existsSync(join(control, 'a')));
    expect(db.query('SELECT task, price, memory FROM claims').all()).toEqual([
      { task: 'a', price: 1, memory: 2 },
    ]);
    expect(db.query('SELECT * FROM solos').all()).toHaveLength(1);
    writeFileSync(join(control, 'release-a'), '');
    expect((await run.done).code, run.out() + run.err()).toBe(0);
  });
}
