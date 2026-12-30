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

const shared = { platforms: ['darwin', 'linux'] };
async function peer(sql: Awaited<ReturnType<typeof setup>>['sql'], mode = 'live') {
  if (mode === 'absent') return;
  const other = process.platform === 'darwin' ? 'linux' : 'darwin';
  // `both` is the ordinary fleet, two Macs and a Linux host: a same-platform peer must not make
  // this platform's work shared, as a per-host rule would.
  const platforms =
    mode === 'same' ? [process.platform] : mode === 'both' ? [process.platform, other] : [other];
  for (const platform of platforms)
    await sql`INSERT INTO workers (project, host, platform, capacity, claimed, proof_version, seen_at)
      VALUES ('work', ${`peer-${platform}`}, ${platform}, 4, 0, '0.82.1', clock_timestamp() - ${mode === 'stale' ? '1 hour' : '0 seconds'}::interval)`;
}

async function pair(
  options: {
    busy?: boolean;
    unknown?: boolean;
    background?: boolean;
    aged?: boolean;
    contained?: boolean;
    measured?: boolean;
    own?: 'large' | 'small';
    peer?: string;
  } = {},
) {
  const control = directory();
  const f = await setup(postgres, {
    large: task(gated(control, 'large'), {
      ...(options.own === 'small' ? shared : {}),
      ...(options.contained ? { 'container-gb': 4 } : {}),
    }),
    small: task(gated(control, 'small'), options.own === 'large' ? shared : {}),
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
  else await f.sql`UPDATE jobs SET posted_at = (clock_timestamp() - interval '1 second')::text`;
  if (options.own) await peer(f.sql, options.peer);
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
    const f = await pair({ busy: true, unknown, measured: unknown, own: 'large' });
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
  await waitFor(async () => f.has('large') || f.has('small'));
  expect(f.worker.git('rev-parse', 'HEAD')).toBe(f.older);
  expect(f.has('large')).toBe(true);
  expect(f.has('small')).toBe(false);
  f.release('large');
  f.release('small');
  f.release('holder');
  expect((await worker.done).code).toBe(0);
});

for (const mode of ['oversized', 'live', 'both', 'absent', 'stale', 'same']) {
  test(`commit choice prefers fitting own work with another live platform; peer=${mode}`, async () => {
    const f = await pair(mode === 'oversized' ? {} : { own: 'small', peer: mode });
    const worker = launch(f.worker, ['work', '--once'], f.env);
    await waitFor(async () => f.has('large') || f.has('small'));
    const first = mode === 'live' || mode === 'both' ? 'small' : 'large';
    const second = first === 'small' ? 'large' : 'small';
    expect({ first, large: f.has('large'), small: f.has('small') }).toEqual({
      first,
      large: first === 'large',
      small: first === 'small',
    });
    expect(f.worker.git('rev-parse', 'HEAD')).toBe(first === 'small' ? f.newer : f.older);
    expect(await f.sql`SELECT claim_token FROM jobs WHERE task = ${second}`).toEqual([
      { claim_token: null },
    ]);
    f.release('large');
    f.release('small');
    expect((await worker.done).code).toBe(0);
  });
}

for (const mode of ['own', 'blocked', 'background']) {
  test(`within a commit own work precedes shared work of its class if it fits; ${mode}`, async () => {
    const control = directory();
    const f = await setup(postgres, {
      shared: task(gated(control, 'shared'), shared),
      own: task(gated(control, 'own')),
      holder: task(gated(control, 'holder'), { platforms: undefined }),
    });
    expect(f.poster.cli(['plan'], f.env).code).toBe(0);
    for (const [id, seconds, gb] of [
      ['shared', 20, 1],
      ['own', 10, mode === 'blocked' ? 12 : 1],
      ['holder', 10, 4],
    ] as const)
      await f.sql`INSERT INTO results (project, task, key, outcome, seconds, cpu_seconds, peak_gb, host, "commit", dirty, finished_at)
        VALUES ('work', ${id}, 'history', 'green', ${seconds}, ${seconds}, ${gb}, 'host', 'commit', 0, clock_timestamp()::text)`;
    expect(f.post('--tasks', 'shared').code).toBe(0);
    expect(
      f.post('--tasks', 'own', ...(mode === 'background' ? ['--priority', 'background'] : [])).code,
    ).toBe(0);
    await peer(f.sql);
    const env = {
      ...f.workerEnv,
      ...loaded(undefined, 1).env,
      PROOF_CPUS: mode === 'blocked' ? '4' : '1',
      PROOF_MEMORY_GB: '10',
    };
    const has = (id: string) => existsSync(join(control, id));
    const release = (id: string) => writeFileSync(join(control, `release-${id}`), '');
    const holder =
      mode === 'blocked' ? launch(f.poster, ['run', '--tasks', 'holder'], env) : undefined;
    if (holder) await waitFor(async () => has('holder'));
    const worker = launch(f.worker, ['work', '--once'], env);
    await waitFor(async () => has('shared') || has('own'));
    const first = mode === 'own' ? 'own' : 'shared';
    const second = first === 'own' ? 'shared' : 'own';
    expect({ own: has('own'), shared: has('shared') }).toEqual({
      own: first === 'own',
      shared: first === 'shared',
    });
    expect(await f.sql`SELECT claim_token FROM jobs WHERE task = ${second}`).toEqual([
      { claim_token: null },
    ]);
    for (const id of ['holder', 'own', 'shared']) release(id);
    expect((await worker.done).code).toBe(0);
    if (holder) expect((await holder.done).code).toBe(0);
  });
}

for (const aged of [false, true]) {
  test(`normal work wins across commits until background ages; aged=${aged}`, async () => {
    const f = await pair({ background: true, aged, own: 'large' });
    const worker = launch(f.worker, ['work', '--once'], f.env);
    await waitFor(async () => f.has('large') || f.has('small'));
    expect(f.has(aged ? 'large' : 'small')).toBe(true);
    expect(f.has(aged ? 'small' : 'large')).toBe(false);
    f.release('large');
    f.release('small');
    expect((await worker.done).code).toBe(0);
  });
}

for (const background of [false, true]) {
  test(`only an aged normal-ranked job keeps its host; background=${background}`, async () => {
    const f = await pair({ busy: true, aged: true, background, own: 'small' });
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
