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
