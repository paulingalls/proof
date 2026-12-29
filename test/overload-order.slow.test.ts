import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { claims, command, launch as localLaunch, seed } from './support/budget';
import { fixture, stop, task, until, wait } from './support/jobs';
import { Postgres, waitFor } from './support/postgres';
import { gated, launch, loaded, setup, task as workTask } from './support/work';

const postgres = new Postgres();
beforeAll(async () => {
  await postgres.start();
}, 180_000);
afterAll(async () => {
  await postgres.close();
});

const rule = 'admission: overloaded host; shortest eligible task first (unknown last): ';

test('an overloaded worker starts shortest normal jobs before unknown and background jobs', async () => {
  const host = loaded();
  const ids = ['unknown', 'long', 'tie1', 'short', 'tie2', 'background'];
  const expected = ['short', 'tie1', 'tie2', 'long', 'unknown', 'background'];
  const seconds = { long: 8, tie1: 3, short: 1, tie2: 3, background: 0.1 };
  const f = await setup(
    postgres,
    Object.fromEntries(ids.map((id) => [id, workTask(gated(host.control, id))])),
  );
  expect(f.post('--tasks', ...ids.slice(0, -1)).code).toBe(0);
  expect(f.post('--tasks', 'background', '--priority', 'background').code).toBe(0);
  for (const [id, duration] of Object.entries(seconds))
    await f.sql`INSERT INTO results
      (project, task, key, outcome, seconds, cpu_seconds, host, "commit", dirty, finished_at)
      VALUES ('work', ${id}, 'history', 'green', ${duration}, ${duration}, 'host', 'commit', 0, ${new Date().toISOString()})`;
  host.set(0);
  const worker = launch(f.worker, ['work', '--once'], {
    ...f.workerEnv,
    ...host.env,
  });
  for (const [index, id] of expected.entries()) {
    await waitFor(async () =>
      expected.slice(index).some((name) => existsSync(join(host.control, name))),
    );
    expect(ids.filter((name) => existsSync(join(host.control, name)))).toEqual(
      ids.filter((name) => expected.slice(0, index + 1).includes(name)),
    );
    await Bun.sleep(250);
    const unstarted = expected.slice(index + 1);
    const claims = await f.sql`SELECT task FROM jobs WHERE claim_host IS NOT NULL`;
    expect(claims.some(({ task: name }: { task: string }) => unstarted.includes(name))).toBe(false);
    writeFileSync(join(host.control, `release-${id}`), '');
  }
  const result = await worker.done;
  expect(result.code, result.out + result.err).toBe(0);
  expect(result.out.split(rule)).toHaveLength(2);
  expect(result.out).toContain(`${rule}short`);
}, 60000);

test('an overloaded run bypasses a saturated lane for the shortest eligible task', async () => {
  const host = loaded();
  host.set(0, 0, 3 / 32);
  const f = fixture(
    {
      starter: { ...task(command('starter'), ['stack']), lane: 'io' },
      blocked: { ...task(command('blocked')), lane: 'io' },
      long: task(command('long')),
      short: task(command('short')),
    },
    { stack: { lane: 'io', start: `touch scratch/provider; ${wait('ready')}` } },
    {},
    { io: 1 },
  );
  for (const [id, duration] of Object.entries({ starter: 1, blocked: 2, long: 8, short: 3 }))
    seed(f, id, [id === 'starter' ? 0.25 : 1], duration);
  Object.assign(f.env, host.env);
  const run = localLaunch(f, f.env, '--jobs', '4');
  try {
    await until(
      () => f.has('provider') || f.has('long') || f.has('blocked') || run.child.exitCode !== null,
    );
    if (run.child.exitCode !== null) {
      throw new Error(run.text() + (await run.errors));
    }
    expect(f.has('provider')).toBe(true);
    await until(() => f.has('short') || f.has('long'));
    expect(f.has('short')).toBe(true);
    await Bun.sleep(250);
    expect(f.has('blocked') || f.has('long')).toBe(false);
    f.mark('release-short');
    await until(() => f.has('long'));
    expect(f.has('blocked')).toBe(false);
    f.mark('release-long');
    f.mark('ready');
    await until(() => f.has('starter'));
    expect(f.has('blocked')).toBe(false);
    f.mark('release-starter');
    await until(() => f.has('blocked'));
    f.mark('release-blocked');
    await run.green();
  } catch (error) {
    throw new Error(
      `${error}\n${run.text()}\n${JSON.stringify(claims(f))}\n${JSON.stringify(Object.fromEntries(['provider', 'starter', 'blocked', 'short', 'long'].map((id) => [id, f.has(id)])))}`,
    );
  } finally {
    for (const id of [
      'ready',
      'release-short',
      'release-long',
      'release-starter',
      'release-blocked',
    ])
      f.mark(id);
    await stop(run.child);
    await run.errors;
  }
}, 30000);
