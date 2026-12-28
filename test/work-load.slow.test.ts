import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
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

const lines = (text: string) => text.match(/work: no room; .*/g) ?? [];

test('an overloaded host starts one task at a time, whoever asked, until its CPU has room', async () => {
  const host = loaded();
  const ids = ['a', 'b', 'own', 'other'];
  const f = await setup(
    postgres,
    Object.fromEntries(ids.map((id) => [id, task(gated(host.control, id, 'all'))])),
  );
  const started = () => ids.filter((id) => existsSync(join(host.control, id))).length;
  expect(f.post('--tasks', 'own', 'other').code).toBe(0);
  await f.sql`UPDATE jobs SET poster_host = 'elsewhere' WHERE task = 'other'`;
  host.set(9);
  const env = { ...f.env, ...host.env, PROOF_CPUS: '8' };
  const run = launch(f.poster, ['run', '--tasks', 'a', 'b'], env);
  await waitFor(async () => started() === 1 && run.out().includes('core budget: holding'));
  const worker = launch(f.worker, ['work', '--once'], env);
  await waitFor(async () => worker.out().includes('core budget: holding'));
  await Bun.sleep(1500);
  expect(started()).toBe(1);
  expect(await f.sql`SELECT claim_host FROM jobs`).toEqual([
    { claim_host: null },
    { claim_host: null },
  ]);
  const cpus = availableParallelism();
  const reason = `load ${(9 * cpus).toFixed(1)} on ${cpus} CPUs, 0% idle; maximum 1.5 per CPU`;
  expect(run.out()).toMatch(
    new RegExp(`core budget: holding [ab]; price 1.0 cores; claimed 1.0 of 8 cores; ${reason}\\n`),
  );
  // Load alone holds nothing: runnable threads need not be using the CPU.
  host.set(9, 0, 0.9);
  await waitFor(async () => started() === 4);
  writeFileSync(join(host.control, 'release-all'), '');
  expect((await run.done).code).toBe(0);
  expect((await worker.done).code).toBe(0);
});

test('an overloaded host still starts one task when none runs there', async () => {
  const host = loaded();
  const f = await setup(postgres, { a: task(), b: task() });
  expect(f.post().code).toBe(0);
  host.set(9);
  const worked = await launch(f.worker, ['work', '--once'], { ...f.workerEnv, ...host.env }).done;
  expect(worked.code, worked.err).toBe(0);
  expect(worked.out.match(/finished job/g)).toHaveLength(2);
});

test('what an overloaded offer cannot start goes to a host with room', async () => {
  const host = loaded();
  const f = await setup(postgres, {
    a: task(gated(host.control, 'a', 'all')),
    b: task(gated(host.control, 'b', 'all')),
  });
  host.set(9);
  f.poster.git('push', 'origin', 'HEAD:refs/heads/posted');
  const offered = launch(f.poster, ['run', '--offer'], { ...f.env, ...host.env });
  await waitFor(async () => offered.out().includes('core budget: holding'));
  const helper = launch(f.worker, ['work', '--once'], f.workerEnv);
  await waitFor(async () => ['a', 'b'].every((id) => existsSync(join(host.control, id))));
  writeFileSync(join(host.control, 'release-all'), '');
  expect((await helper.done).out.match(/finished job/g)).toHaveLength(1);
  const result = await offered.done;
  expect(result.code, result.err).toBe(0);
  expect(result.out).toContain('summary: green 2');
});

test('a worker says why its host is overloaded', async () => {
  const host = loaded();
  const f = await setup(postgres, { a: task() });
  host.set(9);
  const worker = launch(f.worker, ['work'], {
    ...f.workerEnv,
    ...host.env,
    FAST_CLOCK_MS: '20000',
  });
  const published = async () => (await f.sql`SELECT no_room FROM workers`)[0]?.no_room;
  await waitFor(async () => worker.out().includes('waiting for jobs'));
  await waitFor(async () => /^load .*% idle; maximum 1.5 per CPU$/.test((await published()) ?? ''));
  expect(f.poster.cli(['doctor'], f.env).out).toContain('no room: load ');
  host.set(1);
  await waitFor(async () => (await published()) === null);
});

test('a worker takes nothing, its own host’s jobs included, while another run’s solo task runs', async () => {
  const control = directory();
  const f = await setup(postgres, {
    first: task(gated(control, 'first'), { lane: 'solo', platforms: undefined }),
    second: task(gated(control, 'second'), { lane: 'solo', platforms: undefined }),
    a: task(`echo hit >> '${control}/a'`),
  });
  const env = { ...f.env, PROOF_STATE_DIR: f.workerEnv.PROOF_STATE_DIR };
  const run = launch(f.poster, ['run', '--tasks', 'first', 'second'], env);
  await waitFor(async () => existsSync(join(control, 'first')));
  expect(f.post('--tasks', 'a').code).toBe(0);
  const worker = launch(f.worker, ['work'], f.workerEnv);
  await waitFor(async () => lines(worker.out()).length === 1);
  expect(lines(worker.out())).toEqual(['work: no room; a solo task is running on this host']);
  writeFileSync(join(control, 'release-first'), '');
  await waitFor(async () => existsSync(join(control, 'second')));
  await Bun.sleep(700);
  expect(existsSync(join(control, 'a'))).toBe(false);
  writeFileSync(join(control, 'release-second'), '');
  await waitFor(async () => existsSync(join(control, 'a')));
  expect((await run.done).code).toBe(0);
});

test('an invalid maximum stops the worker before it claims', async () => {
  const f = await setup(postgres);
  expect(f.post().code).toBe(0);
  const result = f.worker.cli(['work', '--once'], { ...f.workerEnv, PROOF_MAX_LOAD: '0' });
  expect(result.code).toBe(2);
  expect(result.err).toContain('PROOF_MAX_LOAD must be a positive decimal number');
  expect(await f.sql`SELECT claim_host FROM jobs`).toEqual([{ claim_host: null }]);
});
