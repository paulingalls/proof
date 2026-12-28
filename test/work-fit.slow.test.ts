import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Postgres, waitFor } from './support/postgres';
import { directory, gated, launch, setup, task } from './support/work';

const postgres = new Postgres();
beforeAll(async () => {
  await postgres.start();
}, 180_000);
afterAll(async () => {
  await postgres.close();
});

async function pair(
  options: { busy?: boolean; unknown?: boolean; background?: boolean; aged?: boolean } = {},
) {
  const control = directory();
  const f = await setup(postgres, {
    large: task(gated(control, 'large')),
    small: task(gated(control, 'small')),
    holder: task(gated(control, 'holder'), { platforms: undefined }),
  });
  expect(f.poster.cli(['plan'], f.env).code).toBe(0);
  for (const [id, gb] of [
    ['large', 12],
    ['small', 1],
    ['holder', 4],
  ] as const) {
    if (options.unknown && id === 'small') continue;
    await f.sql`INSERT INTO results (project, task, key, outcome, seconds, cpu_seconds, peak_gb, host, "commit", dirty, finished_at)
      VALUES ('work', ${id}, 'history', 'green', 10, 1, ${gb}, 'host', 'commit', 0, ${new Date().toISOString()})`;
  }
  const older = f.poster.git('rev-parse', 'HEAD');
  expect(
    f.post('--tasks', 'large', ...(options.background ? ['--priority', 'background'] : [])).code,
  ).toBe(0);
  if (options.aged)
    await f.sql`UPDATE jobs SET posted_at = ${new Date(Date.now() - 660_000).toISOString()}`;
  const newer = f.poster.commit({ input: 'new' });
  expect(f.post('--tasks', 'small').code).toBe(0);
  const env = { ...f.workerEnv, PROOF_CPUS: '4', PROOF_MEMORY_GB: '10' };
  const has = (id: string) => existsSync(join(control, id));
  const release = (id: string) => writeFileSync(join(control, `release-${id}`), '');
  const holder = options.busy ? launch(f.poster, ['run', '--tasks', 'holder'], env) : undefined;
  if (holder) await waitFor(async () => has('holder'));
  return { ...f, older, newer, env, has, release, holder };
}

for (const unknown of [false, true]) {
  test(`a busy host chooses the newer fitting commit; unknown memory=${unknown}`, async () => {
    const f = await pair({ busy: true, unknown });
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

test('an aged oversized job suppresses newer fitting work until the host empties', async () => {
  const f = await pair({ busy: true, aged: true });
  const worker = launch(f.worker, ['work', '--once'], f.env);
  await waitFor(async () => worker.out().includes('holding large'));
  await Bun.sleep(400);
  expect(f.has('small') || f.has('large')).toBe(false);
  f.release('holder');
  await waitFor(async () => f.has('large'));
  expect(f.has('small')).toBe(false);
  f.release('large');
  f.release('small');
  expect((await worker.done).code).toBe(0);
});
