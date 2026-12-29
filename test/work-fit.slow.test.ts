import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Postgres, waitFor } from './support/postgres';
import { directory, gated, launch, loaded, setup, task } from './support/work';

const postgres = new Postgres();
beforeAll(async () => {
  await postgres.start();
}, 180_000);
afterAll(async () => {
  await postgres.close();
});

async function pair(
  options: {
    busy?: boolean;
    unknown?: boolean;
    background?: boolean;
    aged?: boolean;
    contained?: boolean;
    measured?: boolean;
  } = {},
) {
  const control = directory();
  const f = await setup(postgres, {
    large: task(gated(control, 'large'), options.contained ? { 'container-gb': 4 } : {}),
    small: task(gated(control, 'small')),
    holder: task(gated(control, 'holder'), { platforms: undefined }),
  });
  expect(f.poster.cli(['plan'], f.env).code).toBe(0);
  for (const [id, gb] of [
    ['large', options.contained ? 5 : 12],
    ['small', 1],
    ['holder', 4],
  ] as const) {
    if (options.unknown && id === 'small') continue;
    await f.sql`INSERT INTO results (project, task, key, outcome, seconds, cpu_seconds, peak_gb, host, "commit", dirty, finished_at)
      VALUES ('work', ${id}, 'history', 'green', 10, ${options.measured && id === 'large' ? 20 : 1}, ${gb}, 'host', 'commit', 0, ${new Date().toISOString()})`;
  }
  const older = f.poster.git('rev-parse', 'HEAD');
  expect(
    f.post('--tasks', 'large', ...(options.background ? ['--priority', 'background'] : [])).code,
  ).toBe(0);
  if (options.aged)
    await f.sql`UPDATE jobs SET posted_at = ${new Date(Date.now() - 660_000).toISOString()}`;
  const newer = f.poster.commit({ input: 'new' });
  expect(f.post('--tasks', 'small').code).toBe(0);
  const host = options.measured ? loaded(undefined, 4) : undefined;
  host?.set(0, 0, 0.3);
  const env = {
    ...f.workerEnv,
    PROOF_CPUS: '4',
    PROOF_MEMORY_GB: options.measured ? '100' : '10',
    PROOF_CONTAINER_GB: '8',
    ...host?.env,
  };
  const has = (id: string) => existsSync(join(control, id));
  const release = (id: string) => writeFileSync(join(control, `release-${id}`), '');
  const holder = options.busy ? launch(f.poster, ['run', '--tasks', 'holder'], env) : undefined;
  if (holder) await waitFor(async () => has('holder'));
  return { ...f, older, newer, env, has, release, holder };
}

for (const unknown of [false, true]) {
  test(`a busy host chooses the newer fitting commit; unknown memory=${unknown}; measured CPU=${unknown}`, async () => {
    const f = await pair({ busy: true, unknown, measured: unknown });
    const worker = launch(f.worker, ['work', '--once'], f.env);
    await waitFor(async () => f.has('small'));
    expect(f.worker.git('rev-parse', 'HEAD')).toBe(f.newer);
    expect(f.has('large')).toBe(false);
    expect(await f.sql`SELECT claim_token FROM jobs WHERE task = 'large'`).toEqual([
      { claim_token: null },
    ]);
    f.release('small');
    f.release('holder');
    f.release('large');
    expect((await worker.done).code).toBe(0);
  });
}

test('a job is judged by the memory this host will claim for it', async () => {
  const f = await pair({ busy: true, contained: true });
  const worker = launch(f.worker, ['work', '--once'], f.env);
  // Its peak fits beside the holder and its peak plus its own containers does not; those count
  // only where containers take the host's memory.
  const [taken, left] = process.platform === 'linux' ? ['small', 'large'] : ['large', 'small'];
  await waitFor(async () => f.has(taken));
  expect(f.worker.git('rev-parse', 'HEAD')).toBe(taken === 'large' ? f.older : f.newer);
  expect(f.has(left)).toBe(false);
  f.release('large');
  f.release('small');
  f.release('holder');
  expect((await worker.done).code).toBe(0);
});

test('an empty ledger chooses the older oversized job across the same two commits', async () => {
  const f = await pair();
  const worker = launch(f.worker, ['work', '--once'], f.env);
  await waitFor(async () => f.has('large'));
  expect(f.worker.git('rev-parse', 'HEAD')).toBe(f.older);
  expect(f.has('small')).toBe(false);
  expect(await f.sql`SELECT claim_token FROM jobs WHERE task = 'small'`).toEqual([
    { claim_token: null },
  ]);
  f.release('large');
  f.release('small');
  expect((await worker.done).code).toBe(0);
});

for (const aged of [false, true]) {
  test(`normal work wins across commits until background ages; aged=${aged}`, async () => {
    const f = await pair({ background: true, aged });
    const worker = launch(f.worker, ['work', '--once'], f.env);
    await waitFor(async () => f.has('large') || f.has('small'));
    expect(f.has(aged ? 'large' : 'small')).toBe(true);
    expect(f.has(aged ? 'small' : 'large')).toBe(false);
    f.release('large');
    f.release('small');
    expect((await worker.done).code).toBe(0);
  });
}

for (const mode of ['live', 'finished', 'overdue', 'room']) {
  test(`posted backgrounds promote one oldest job per project turn; ${mode}`, async () => {
    const control = directory();
    const backgrounds = Array.from({ length: 21 }, (_, i) => `bg${i}`);
    const f = await setup(
      postgres,
      Object.fromEntries([...backgrounds, 'normal'].map((id) => [id, task(gated(control, id))])),
    );
    expect(f.post('--tasks', ...backgrounds, '--priority', 'background').code).toBe(0);
    await f.sql`UPDATE jobs SET posted_at = ${new Date(Date.now() - 660_000).toISOString()}`;
    if (mode !== 'overdue') {
      await f.sql`UPDATE jobs SET claim_host = 'other', claim_token = gen_random_uuid()::text,
        claimed_at = (clock_timestamp() - interval '1 minute')::text,
        renewed_at = clock_timestamp(), outcome = ${mode === 'live' ? null : 'green'},
        finishing_host = ${mode === 'live' ? null : 'other'},
        finished_at = ${mode === 'live' ? null : new Date().toISOString()}
        WHERE task = 'bg20'`;
    }
    if (mode !== 'overdue') f.poster.commit({ input: 'normal' });
    if (mode !== 'room') expect(f.post('--tasks', 'normal').code).toBe(0);
    const env = { ...f.workerEnv, PROOF_CPUS: mode === 'room' ? '4' : '1' };
    const has = (id: string) => existsSync(join(control, id));
    const release = (id: string) => writeFileSync(join(control, `release-${id}`), '');
    const worker = launch(f.worker, ['work', '--once'], env);
    if (mode === 'overdue') {
      const [oldest] =
        await f.sql`SELECT task FROM jobs WHERE class = 'background' ORDER BY posted_at, id LIMIT 1`;
      await waitFor(async () => has(oldest.task));
      expect(has('normal')).toBe(false);
      release(oldest.task);
    }
    if (mode === 'room') {
      await waitFor(async () => backgrounds.filter(has).length >= 4);
    } else {
      await waitFor(
        async () => has('normal') || backgrounds.filter(has).length > (mode === 'overdue' ? 1 : 0),
      );
      expect({
        normal: has('normal'),
        started: backgrounds.filter(has),
        output: worker.out(),
        error: worker.err(),
      }).toMatchObject({ normal: true });
      const [{ waiting }] = await f.sql`SELECT count(*)::int AS waiting FROM jobs
        WHERE class = 'background' AND claim_token IS NULL`;
      expect(waiting).toBe(20);
      expect(backgrounds.filter(has)).toHaveLength(mode === 'overdue' ? 1 : 0);
    }
    for (const id of [...backgrounds, 'normal']) release(id);
    expect((await worker.done).code).toBe(0);
  });
}

for (const background of [false, true]) {
  test(`only an aged normal-ranked job keeps its host; background=${background}`, async () => {
    const f = await pair({ busy: true, aged: true, background });
    if (background) {
      await f.sql`UPDATE jobs SET class = 'background', claimed_at = clock_timestamp()::text,
        outcome = 'green', finishing_host = 'other', finished_at = clock_timestamp()::text WHERE task = 'small'`;
    }
    for (const input of ['later-2', 'later-3']) {
      f.poster.commit({ input });
      expect(f.post('--tasks', 'small').code).toBe(0);
    }
    const worker = launch(f.worker, ['work', '--once'], f.env);
    if (background) {
      await waitFor(async () => f.has('small') || worker.out().includes('holding large'));
      expect({ small: f.has('small'), output: worker.out(), error: worker.err() }).toMatchObject({
        small: true,
      });
      expect(f.has('large')).toBe(false);
    } else {
      await waitFor(async () => worker.out().includes('holding large'));
      await Bun.sleep(400);
      expect(f.has('small') || f.has('large')).toBe(false);
    }
    if (background) f.release('small');
    f.release('holder');
    await waitFor(async () => f.has('large'));
    expect(f.has('small')).toBe(background);
    f.release('large');
    f.release('small');
    expect((await worker.done).code).toBe(0);
  });
}

for (const sameCommit of [false, true]) {
  test(`an idle worker refreshes blocked work before starting its provider; same commit=${sameCommit}`, async () => {
    const control = directory();
    const f = await setup(
      postgres,
      {
        large: task(gated(control, 'large'), { needs: ['p'] }),
        small: task(gated(control, 'small')),
        holder: task(gated(control, 'holder'), { platforms: undefined }),
      },
      {
        worker: { setup: gated(control, 'prepare'), inputs: ['input'] },
        providers: { p: { start: `touch '${control}/provider'`, stop: 'true' } },
      },
    );
    expect(f.poster.cli(['plan'], f.env).code).toBe(0);
    for (const [id, gb] of [
      ['large', 12],
      ['small', 1],
      ['holder', 4],
    ] as const)
      await f.sql`INSERT INTO results (project, task, key, outcome, seconds, cpu_seconds, peak_gb, host, "commit", dirty, finished_at)
      VALUES ('work', ${id}, 'history', 'green', 10, 1, ${gb}, 'host', 'commit', 0, ${new Date().toISOString()})`;
    expect(f.post('--tasks', 'large').code).toBe(0);
    const env = { ...f.workerEnv, PROOF_CPUS: '4', PROOF_MEMORY_GB: '10' };
    const has = (id: string) => existsSync(join(control, id));
    const release = (id: string) => writeFileSync(join(control, `release-${id}`), '');
    const worker = launch(f.worker, ['work', '--once'], env);
    await waitFor(async () => has('prepare'));
    const holder = launch(f.poster, ['run', '--tasks', 'holder'], env);
    await waitFor(async () => has('holder'));
    const newer = sameCommit
      ? f.poster.git('rev-parse', 'HEAD')
      : f.poster.commit({ input: 'new' });
    expect(f.post('--tasks', 'small').code).toBe(0);
    release('prepare');
    await waitFor(async () => has('small'));
    expect(f.worker.git('rev-parse', 'HEAD')).toBe(newer);
    expect(has('provider') || has('large')).toBe(false);
    expect(await f.sql`SELECT claim_token FROM jobs WHERE task = 'large'`).toEqual([
      { claim_token: null },
    ]);
    release('small');
    release('holder');
    release('large');
    expect((await holder.done).code).toBe(0);
    expect((await worker.done).code).toBe(0);
  });
}

test('a taken candidate costs no reservation and the next open job keeps the worker turn', async () => {
  const control = directory();
  const f = await setup(
    postgres,
    {
      a: task(gated(control, 'a'), { needs: ['p'], 'container-gb': 3 }),
      b: task(gated(control, 'b'), { 'container-gb': 2 }),
      c: task(gated(control, 'c'), { 'container-gb': 1 }),
      holder: task(gated(control, 'holder'), { platforms: undefined, 'container-gb': 1 }),
      competitor: task(gated(control, 'competitor'), { platforms: undefined }),
    },
    {
      worker: { setup: gated(control, 'prepare'), inputs: ['input'] },
      providers: { p: { start: `touch '${control}/provider'`, stop: 'true' } },
    },
  );
  expect(f.post('--tasks', 'a', 'b', 'c').code).toBe(0);
  const env = { ...f.workerEnv, PROOF_CPUS: '1', PROOF_CONTAINER_GB: '10' };
  const has = (id: string) => existsSync(join(control, id));
  const release = (id: string) => writeFileSync(join(control, `release-${id}`), '');
  const holder = launch(f.poster, ['run', '--tasks', 'holder'], env);
  await waitFor(async () => has('holder'));
  using cores = new Database(join(env.PROOF_STATE_DIR, 'core-budget.db'));
  using containers = new Database(join(env.PROOF_STATE_DIR, 'container-memory.db'));
  for (const db of [cores, containers]) db.exec('PRAGMA busy_timeout = 5000');
  cores.exec(`CREATE TABLE audit (task TEXT, owner INTEGER);
    CREATE TRIGGER audit_claim AFTER INSERT ON claims BEGIN
      INSERT INTO audit VALUES (NEW.task, NEW.owner); END`);
  containers.exec(`CREATE TABLE audit (gb REAL, owner INTEGER);
    CREATE TRIGGER audit_insert AFTER INSERT ON reservations WHEN NEW.held = 1 BEGIN
      INSERT INTO audit VALUES (NEW.gb, NEW.owner); END;
    CREATE TRIGGER audit_update AFTER UPDATE ON reservations WHEN NEW.held = 1 BEGIN
      INSERT INTO audit VALUES (NEW.gb, NEW.owner); END`);
  const worker = launch(f.worker, ['work', '--once'], env);
  const claims = () => cores.query('SELECT task FROM audit WHERE owner = ?').all(worker.child.pid);
  const reservations = () =>
    containers.query('SELECT gb FROM audit WHERE owner = ?').all(worker.child.pid);
  await waitFor(async () => has('prepare'));
  await f.sql`UPDATE jobs SET claim_host = 'other', claim_token = gen_random_uuid()::text, claimed_at = clock_timestamp()::text, renewed_at = clock_timestamp() WHERE task = 'a'`;
  release('prepare');
  await waitFor(async () => worker.out().includes('holding b'));
  expect(claims()).toEqual([]);
  expect(reservations()).not.toContainEqual({ gb: 3 });
  const competitor = launch(f.poster, ['run', '--tasks', 'competitor'], env);
  await waitFor(async () => competitor.out().includes('holding competitor'));
  const observer = postgres.connect(f.env.PROOF_STORE);
  await f.sql.begin(async (tx) => {
    // Hold the registry transaction while the worker refreshes its eligibility snapshot.
    await tx`SELECT pg_advisory_xact_lock(hashtextextended('["jobs","work"]', 0))`;
    const [{ pid }] = await tx`SELECT pg_backend_pid() AS pid`;
    await waitFor(async () => {
      const [{ blocked }] = await observer`SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))
      ) AS blocked`;
      return blocked;
    });
    await tx`UPDATE jobs SET claim_host = 'other', claim_token = gen_random_uuid()::text, claimed_at = clock_timestamp()::text, renewed_at = clock_timestamp() WHERE task = 'b'`;
    containers.exec('DELETE FROM audit');
  });
  release('holder');
  await waitFor(async () => has('c'));
  expect(has('competitor')).toBe(false);
  expect(has('a') || has('b') || has('provider')).toBe(false);
  expect(claims()).toEqual([{ task: 'c' }]);
  expect(reservations()).toContainEqual({ gb: 1 });
  expect(reservations()).not.toContainEqual({ gb: 2 });
  expect(reservations()).not.toContainEqual({ gb: 3 });
  release('c');
  release('competitor');
  expect((await holder.done).code).toBe(0);
  expect((await worker.done).code).toBe(0);
  expect((await competitor.done).code).toBe(0);
});

test('unknown memory remains unconstrained beside an already oversized local claim', async () => {
  const f = await pair({ busy: true, unknown: true });
  const worker = launch(f.worker, ['work', '--once'], { ...f.env, PROOF_MEMORY_GB: '3' });
  await waitFor(async () => worker.out().includes('holding'));
  expect(f.worker.git('rev-parse', 'HEAD')).toBe(f.newer);
  expect(f.has('small') || f.has('large')).toBe(false);
  f.release('holder');
  f.release('small');
  f.release('large');
  expect((await worker.done).code).toBe(0);
});

for (const demoted of [false, true]) {
  test(`a worker leaves the container line after losing its aged intent; demoted=${demoted}`, async () => {
    const control = directory();
    const own = (id: string, gb: number, extra = {}) =>
      task(gated(control, id), { 'container-gb': gb, ...extra });
    const f = await setup(postgres, {
      aged: own('aged', 6),
      sibling: own('sibling', 6),
      holder: own('holder', 6, { platforms: undefined }),
      local: own('local', 1, { platforms: undefined }),
    });
    expect(
      f.post('--tasks', 'aged', 'sibling', ...(demoted ? ['--priority', 'background'] : [])).code,
    ).toBe(0);
    await f.sql`UPDATE jobs SET posted_at = ${new Date(Date.now() - 660_000).toISOString()} WHERE task = 'aged'`;
    const env = { ...f.workerEnv, PROOF_CPUS: '4', PROOF_CONTAINER_GB: '8' };
    const has = (id: string) => existsSync(join(control, id));
    const release = (id: string) => writeFileSync(join(control, `release-${id}`), '');
    const holder = launch(f.poster, ['run', '--tasks', 'holder'], env);
    await waitFor(async () => has('holder'));
    const worker = launch(f.worker, ['work', '--once'], env);
    await waitFor(async () => worker.out().includes('container memory: holding aged'));
    await f.sql`UPDATE jobs SET claim_host = 'other', claim_token = gen_random_uuid()::text, claimed_at = clock_timestamp()::text, renewed_at = clock_timestamp() WHERE task = ${demoted ? 'sibling' : 'aged'}`;
    const local = launch(f.poster, ['run', '--tasks', 'local'], env);
    await waitFor(async () => has('local')).catch((error) => {
      throw new Error(
        `${error}\nworker: ${worker.out()}\n${worker.err()}\nlocal: ${local.out()}\n${local.err()}`,
      );
    });
    expect(has('sibling') || has('aged')).toBe(false);
    using ledger = new Database(join(env.PROOF_STATE_DIR, 'container-memory.db'));
    expect(ledger.query('SELECT * FROM reservations WHERE held = 0').all()).toHaveLength(0);
    if (demoted)
      expect(await f.sql`SELECT claim_token FROM jobs WHERE task = 'aged'`).toEqual([
        { claim_token: null },
      ]);
    for (const id of ['holder', 'local', 'sibling', 'aged']) release(id);
    expect((await holder.done).code).toBe(0);
    expect((await local.done).code).toBe(0);
    expect((await worker.done).code).toBe(0);
  });
}

test('a run that loses its aged job at the claim goes on to its next open job', async () => {
  const control = directory();
  const f = await setup(postgres, { a: task(gated(control, 'a')), b: task(gated(control, 'b')) });
  expect(f.post().code).toBe(0);
  await f.sql`UPDATE jobs SET posted_at = ${new Date(Date.now() - 660_000).toISOString()} WHERE task = 'a'`;
  const observer = postgres.connect(f.env.PROOF_STORE);
  const worker = await f.sql.begin(async (tx) => {
    await tx`SELECT id FROM jobs WHERE task = 'a' FOR UPDATE`;
    const [{ pid }] = await tx`SELECT pg_backend_pid() AS pid`;
    const worker = launch(f.worker, ['work', '--once'], f.workerEnv);
    await waitFor(async () => {
      const [{ blocked }] = await observer`SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))
          AND query LIKE 'UPDATE jobs SET claim_host%'
      ) AS blocked`;
      return blocked;
    });
    await tx`UPDATE jobs SET claim_host = 'other', claim_token = gen_random_uuid()::text, claimed_at = clock_timestamp()::text, renewed_at = clock_timestamp() WHERE task = 'a'`;
    return worker;
  });
  await waitFor(async () => existsSync(join(control, 'b')));
  writeFileSync(join(control, 'release-b'), '');
  expect((await worker.done).code).toBe(0);
  expect(existsSync(join(control, 'a'))).toBe(false);
  expect(worker.out().match(/^summary: /gm)).toHaveLength(1);
});

test('a blocked young job earns an exclusive container turn when it ages in place', async () => {
  const control = directory();
  const own = (id: string, gb: number, extra = {}) =>
    task(gated(control, id), { 'container-gb': gb, ...extra });
  const f = await setup(postgres, {
    aging: own('aging', 6),
    holder: own('holder', 6, { platforms: undefined }),
    local: own('local', 1, { platforms: undefined }),
  });
  expect(f.post('--tasks', 'aging').code).toBe(0);
  const env = { ...f.workerEnv, PROOF_CPUS: '8', PROOF_CONTAINER_GB: '8' };
  const has = (id: string) => existsSync(join(control, id));
  const release = (id: string) => writeFileSync(join(control, `release-${id}`), '');
  const holder = launch(f.poster, ['run', '--tasks', 'holder'], env);
  await waitFor(async () => has('holder'));
  const worker = launch(f.worker, ['work', '--once'], env);
  await waitFor(async () => worker.out().includes('container memory: holding aging'));
  using ledger = new Database(join(env.PROOF_STATE_DIR, 'container-memory.db'));
  ledger.exec('PRAGMA busy_timeout = 5000');
  const waiting = () => ledger.query('SELECT * FROM reservations WHERE held = 0').all();
  expect(waiting()).toHaveLength(0);
  await f.sql`UPDATE jobs SET posted_at = ${new Date(Date.now() - 660_000).toISOString()} WHERE task = 'aging'`;
  await waitFor(async () => waiting().length === 1);
  const local = launch(f.poster, ['run', '--tasks', 'local'], env);
  await waitFor(async () => local.out().includes('container memory: holding local'));
  expect(has('local')).toBe(false);
  release('holder');
  await waitFor(async () => has('aging') && has('local'));
  for (const id of ['aging', 'local']) release(id);
  expect((await holder.done).code).toBe(0);
  expect((await local.done).code).toBe(0);
  expect((await worker.done).code).toBe(0);
});

test('an idle worker gives back retained provider memory for its aged job', async () => {
  const control = directory();
  const own = (id: string, gb: number, extra = {}) =>
    task(gated(control, id), { 'container-gb': gb, ...extra });
  const f = await setup(
    postgres,
    {
      seed: task(gated(control, 'seed'), { needs: ['p'] }),
      sibling: own('sibling', 4, { needs: ['p'] }),
      big: own('big', 7),
      holder: own('holder', 2, { platforms: undefined }),
    },
    {
      providers: {
        p: {
          start: `touch '${control}/provider'`,
          stop: `touch '${control}/stopped'`,
          'container-gb': 3,
        },
      },
    },
  );
  expect(f.post('--tasks', 'seed', 'sibling', 'big').code).toBe(0);
  const env = {
    ...f.workerEnv,
    ...loaded(undefined, 1).env,
    PROOF_CPUS: '8',
    PROOF_CONTAINER_GB: '8',
  };
  const has = (id: string) => existsSync(join(control, id));
  const release = (id: string) => writeFileSync(join(control, `release-${id}`), '');
  const holder = launch(f.poster, ['run', '--tasks', 'holder'], env);
  await waitFor(async () => has('holder'));
  const worker = launch(f.worker, ['work', '--once'], env);
  using ledger = new Database(join(env.PROOF_STATE_DIR, 'container-memory.db'));
  ledger.exec('PRAGMA busy_timeout = 5000');
  const rows = () =>
    ledger.query<{ gb: number; held: number }, []>('SELECT * FROM reservations').all();
  const until = async (check: () => Promise<boolean>) => {
    try {
      await waitFor(check);
    } catch (error) {
      throw new Error(
        `${error}\nworker stdout:\n${worker.out()}\nworker stderr:\n${worker.err()}\njobs: ${JSON.stringify(await f.sql`SELECT task, posted_at, claim_host, outcome FROM jobs`)}\nledger: ${JSON.stringify(rows())}`,
      );
    }
  };
  await until(async () => has('holder') && has('seed'));
  expect(rows().some((row) => row.held === 1 && row.gb === 3)).toBe(true);
  await f.sql`UPDATE jobs SET posted_at = ${new Date(Date.now() - 660_000).toISOString()} WHERE task = 'big'`;
  // One refresh period makes the seed's completion refresh intent before admission.
  await Bun.sleep(300);
  release('seed');
  await until(async () => {
    const [seed] = await f.sql`SELECT outcome FROM jobs WHERE task = 'seed'`;
    return seed.outcome === 'green';
  });
  release('holder');
  await until(async () => has('big'));
  expect(has('stopped')).toBe(true);
  expect(has('sibling')).toBe(false);
  for (const id of ['big', 'sibling']) release(id);
  expect((await holder.done).code).toBe(0);
  expect((await worker.done).code).toBe(0);
});
