import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { availableParallelism, hostname } from 'node:os';
import { join } from 'node:path';
import { Postgres, waitFor } from './support/postgres';
import { directory, document, gated, launch, setup, task } from './support/work';

const postgres = new Postgres();
beforeAll(async () => {
  await postgres.start();
}, 180_000);
afterAll(async () => {
  await postgres.close();
});

function loaded() {
  const control = directory();
  const reading = join(control, 'load');
  const preload = join(control, 'preload.ts');
  writeFileSync(
    preload,
    `import { mock } from 'bun:test';
     import { readFileSync } from 'node:fs';
     import * as os from 'node:os';
     const real = { ...os };
     const now = Date.now;
     const read = () => readFileSync(${JSON.stringify(reading)}, 'utf8').split(' ').map(Number);
     Date.now = () => now() + read()[1] * 60_000;
     mock.module('node:os', () => ({ ...real, loadavg: () => [read()[0] * real.availableParallelism(), 0, 0] }));`,
  );
  // Renamed into place: a worker reading a half-written file would see no load.
  const set = (perCpu: number, minutes = 0) => {
    writeFileSync(`${reading}.new`, `${perCpu} ${minutes}`);
    renameSync(`${reading}.new`, reading);
  };
  set(0);
  return { control, set, env: { BUN_OPTIONS: `--preload ${preload}`, PROOF_MAX_LOAD: undefined } };
}
type Setup = Awaited<ReturnType<typeof setup>>;
async function postElsewhere(f: Setup) {
  expect(f.poster.cli(['plan'], f.env).code).toBe(0); // Creates the tables.
  // A trigger, not an update after the post: a live worker could take the job in between.
  await f.sql`CREATE OR REPLACE FUNCTION elsewhere() RETURNS trigger AS
    'BEGIN NEW.poster_host := ''elsewhere''; RETURN NEW; END' LANGUAGE plpgsql`;
  await f.sql`CREATE OR REPLACE TRIGGER elsewhere BEFORE INSERT ON jobs
    FOR EACH ROW EXECUTE FUNCTION elsewhere()`;
  expect(f.post().code).toBe(0);
}
const lines = (text: string) => text.match(/work: no room; .*/g) ?? [];

test('a worker takes nothing while its host is loaded, finishes what it holds, and resumes', async () => {
  const host = loaded();
  const f = await setup(postgres, { a: task(gated(host.control, 'a')) });
  await postElsewhere(f);
  const worker = launch(f.worker, ['work'], {
    ...f.workerEnv,
    ...host.env,
    FAST_CLOCK_MS: '20000',
  });
  await waitFor(async () => existsSync(join(host.control, 'a')));
  host.set(1.5);
  f.poster.commit({
    'proof.yaml': document({ a: task(gated(host.control, 'b')) }),
    input: 'new',
  });
  await postElsewhere(f);
  writeFileSync(join(host.control, 'release-a'), '');
  await waitFor(async () => lines(worker.out()).length === 1);
  await Bun.sleep(700);
  const cpus = availableParallelism();
  expect(lines(worker.out())).toEqual([
    `work: no room; load ${(1.5 * cpus).toFixed(1)} on ${cpus} CPUs; maximum 1.5 per CPU`,
  ]);
  const jobs = () => f.sql`SELECT claim_host IS NOT NULL AS held, outcome FROM jobs ORDER BY id`;
  expect(await jobs()).toEqual([
    { held: true, outcome: 'green' },
    { held: false, outcome: null },
  ]);
  const reason = lines(worker.out()).join('').slice('work: no room; '.length);
  await waitFor(async () => (await f.sql`SELECT * FROM workers`)[0]?.no_room === reason);
  expect(f.poster.cli(['doctor'], f.env).out).toContain(`no room: ${reason}`);
  const clock = loaded();
  const poster = launch(f.poster, ['post', '--wait'], { ...f.env, ...clock.env });
  await waitFor(async () => poster.out().includes('already posted job'));
  await Bun.sleep(500);
  clock.set(0, 1);
  await waitFor(async () => poster.out().includes('waiting:'));
  expect(poster.out()).toContain(`${hostname()} (${reason})`);
  expect((await jobs())[1]).toEqual({ held: false, outcome: null });
  host.set(1.4);
  await waitFor(async () => existsSync(join(host.control, 'b')));
  await waitFor(async () => (await f.sql`SELECT * FROM workers`)[0]?.no_room === null);
  expect(f.poster.cli(['doctor'], f.env).out).not.toContain('no room:');
  clock.set(0, 2);
  await waitFor(async () => poster.out().includes('waiting: unclaimed 0'));
  expect(poster.out().trim().split('\n').at(-1)).not.toContain(reason);
  writeFileSync(join(host.control, 'release-b'), '');
  expect((await poster.done).code).toBe(0);
  await waitFor(async () => (await jobs())[1].outcome === 'green');
});

test('a host loaded for five minutes takes one job, then waits again', async () => {
  const host = loaded();
  const f = await setup(postgres, { a: task(), b: task() });
  await postElsewhere(f);
  host.set(9);
  const worker = launch(f.worker, ['work'], { ...f.workerEnv, ...host.env });
  await waitFor(async () => lines(worker.out()).length === 1);
  host.set(9, 4.9);
  await waitFor(async () => lines(worker.out()).length === 2);
  const claimed = async () =>
    (await f.sql`SELECT count(claim_host)::int AS n FROM jobs`)[0].n as number;
  expect(await claimed()).toBe(0);
  host.set(9, 5.1);
  await waitFor(async () => worker.out().includes('finished job'));
  await waitFor(async () => lines(worker.out()).length === 3);
  expect(await claimed()).toBe(1);
  worker.child.kill('SIGTERM');
  expect((await worker.done).code).toBe(143);
});

test('a wait that ended with every job taken elsewhere does not admit a later job', async () => {
  const host = loaded();
  const f = await setup(postgres);
  await postElsewhere(f);
  host.set(9);
  const worker = launch(f.worker, ['work'], { ...f.workerEnv, ...host.env });
  await waitFor(async () => lines(worker.out()).length === 1);
  await f.sql`UPDATE jobs SET claim_host = 'other', claim_token = 'other', claimed_at = clock_timestamp()::text`;
  host.set(9, 5.1);
  await waitFor(async () => worker.out().includes('work: waiting for jobs'));
  f.poster.commit({ input: 'new' });
  await postElsewhere(f);
  await waitFor(async () => lines(worker.out()).length === 2);
  await Bun.sleep(700);
  expect(await f.sql`SELECT claim_host FROM jobs ORDER BY id`).toEqual([
    { claim_host: 'other' },
    { claim_host: null },
  ]);
});

test('load never holds a job its own host posted', async () => {
  const host = loaded();
  const f = await setup(postgres);
  expect(f.post().code).toBe(0);
  host.set(9);
  const worked = await launch(f.worker, ['work', '--once'], { ...f.workerEnv, ...host.env }).done;
  expect(worked.code, worked.err).toBe(0);
  expect(worked.out).toContain('finished job');
  expect(worked.out).not.toContain('no room');
});

test('load never holds the host’s own runs', async () => {
  const host = loaded();
  const f = await setup(postgres);
  host.set(9);
  f.poster.git('push', 'origin', 'HEAD:refs/heads/posted');
  const offered = await launch(f.poster, ['run', '--offer'], { ...f.env, ...host.env }).done;
  expect(offered.code, offered.err).toBe(0);
  expect(offered.out).toContain('green a;');
  expect(offered.out).not.toContain('no room');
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
