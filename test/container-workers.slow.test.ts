import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Provider, Task } from '../src/declarations';
import { command, launch } from './support/budget';
import { fixture, stop, task, until } from './support/jobs';
import { Postgres, waitFor } from './support/postgres';
import {
  directory,
  gated,
  launch as launchWork,
  loaded,
  task as posted,
  setup,
} from './support/work';

type Run = ReturnType<typeof launch>;
type Fixture = ReturnType<typeof fixture>;

const provider = (gb: number, start = 'true', stopped = 'true') =>
  ({ start, stop: stopped, 'container-gb': gb }) as Provider;
const own = (run: string, gb: number, needs: string[] = []) =>
  ({ ...task(run, needs), 'container-gb': gb }) as Task;
async function finish(f: Fixture, run: Run | undefined, ...ids: string[]) {
  for (const id of ids) f.mark(`release-${id}`);
  // A killed child has a signal and never an exit code, which `stop` waits for.
  if (run && run.child.signalCode === null) await stop(run.child);
}

const postgres = new Postgres();
beforeAll(async () => {
  await postgres.start();
}, 180_000);
afterAll(async () => {
  await postgres.close();
});

test('a worker leaves a job whose containers do not fit and takes one that does', async () => {
  const control = directory();
  const f = await setup(postgres, {
    big: posted(gated(control, 'big'), { 'container-gb': 8 }),
    small: posted(gated(control, 'small'), { 'container-gb': 2 }),
  });
  expect(f.post('--priority', 'background').code).toBe(0);
  const holder = fixture({ held: own(command('held'), 6) });
  const env = { ...f.workerEnv, PROOF_CPUS: '8', PROOF_CONTAINER_GB: '10' };
  Object.assign(holder.env, {
    PROOF_STATE_DIR: env.PROOF_STATE_DIR,
    PROOF_CPUS: '8',
    PROOF_CONTAINER_GB: '10',
  });
  const running = launch(holder, holder.env);
  try {
    await until(() => holder.has('held'));
    const worker = launchWork(f.worker, ['work', '--once'], env);
    await waitFor(async () => existsSync(join(control, 'small')));
    await Bun.sleep(700);
    expect(await f.sql`SELECT claim_token IS NULL AS open FROM jobs WHERE task = 'big'`).toEqual([
      { open: true },
    ]);
    writeFileSync(join(control, 'release-small'), '');
    holder.mark('release-held');
    await waitFor(async () => existsSync(join(control, 'big')));
    writeFileSync(join(control, 'release-big'), '');
    expect((await worker.done).code).toBe(0);
    expect(worker.out()).not.toContain('; priority');
    await running.green();
  } finally {
    writeFileSync(join(control, 'release-small'), '');
    writeFileSync(join(control, 'release-big'), '');
    await finish(holder, running, 'held');
  }
});

test('a worker on an overloaded host, or without Docker, holds no memory from a run', async () => {
  const load = loaded();
  const bin = directory();
  writeFileSync(join(bin, 'docker'), '#!/bin/sh\necho stopped >&2; exit 1\n', { mode: 0o755 });
  const f = await setup(postgres, { job: posted('true', { 'container-gb': 20 }) });
  expect(f.post().code).toBe(0);
  await f.sql`UPDATE jobs SET poster_host = 'elsewhere'`;
  load.set(9);
  // An overloaded host may start one task, so another must be running.
  const other = fixture({ held: task(command('held')) });
  other.env.PROOF_STATE_DIR = f.workerEnv.PROOF_STATE_DIR;
  const running = launch(other, other.env);
  await until(() => other.has('held'));
  const env = { ...f.workerEnv, PROOF_CPUS: '8', PROOF_CONTAINER_GB: '10' };
  const busy = launchWork(f.worker, ['work'], { ...env, ...load.env });
  await waitFor(async () => busy.out().includes('core budget: holding job'));
  // The ledger exists only once something has reserved.
  await Bun.sleep(700);
  expect(existsSync(join(env.PROOF_STATE_DIR, 'container-memory.db'))).toBe(false);
  busy.child.kill('SIGTERM');
  await busy.done;
  other.mark('release-held');
  await running.green();
  if (process.platform === 'linux') return;
  const stopped = launchWork(f.worker, ['work'], {
    ...env,
    PROOF_CONTAINER_GB: undefined,
    PATH: `${bin}:${process.env.PATH}`,
  });
  await waitFor(async () => stopped.out().includes('container memory: leaving job;'));
  await Bun.sleep(500);
  expect(stopped.child.exitCode).toBeNull();
  expect(stopped.out().match(/leaving job/g)).toHaveLength(1);
  expect(await f.sql`SELECT claim_host FROM jobs`).toEqual([{ claim_host: null }]);
});

async function retainedWorker(gb: number, load: ReturnType<typeof loaded>, gateStop = false) {
  const control = directory();
  const f = await setup(
    postgres,
    {
      seed: posted(gated(control, 'seed'), { needs: ['p'], lane: 'one' }),
      sibling: posted(gated(control, 'sibling'), { needs: ['p'], 'container-gb': 4, lane: 'one' }),
      dependent: posted(gated(control, 'dependent'), { 'container-gb': gb, lane: 'one' }),
      holder: posted(gated(control, 'holder'), {
        platforms: undefined,
        ...(gateStop ? { 'container-gb': 2 } : {}),
      }),
    },
    {
      lanes: { one: 1 },
      providers: {
        p: provider(
          3,
          `echo hit >> '${control}/provider'`,
          `${gateStop ? gated(control, 'stopping', 'stop') : 'true'}; touch '${control}/stopped'`,
        ),
      },
    },
  );
  expect(f.post('--tasks', 'seed', 'sibling', 'dependent').code).toBe(0);
  const env = {
    ...f.workerEnv,
    ...load.env,
    PROOF_CPUS: gateStop ? '8' : undefined,
    PROOF_CONTAINER_GB: '8',
  };
  const has = (id: string) => existsSync(join(control, id));
  const release = (id: string) => writeFileSync(join(control, `release-${id}`), '');
  const holder = launchWork(f.poster, ['run', '--tasks', 'holder'], env);
  await waitFor(async () => has('holder'));
  const worker = launchWork(f.worker, ['work', '--once'], env);
  await waitFor(async () => has('seed'));
  const ledger = new Database(join(env.PROOF_STATE_DIR, 'container-memory.db'));
  ledger.exec('PRAGMA busy_timeout = 5000');
  const rows = () =>
    ledger.query<{ gb: number; held: number }, []>('SELECT * FROM reservations').all();
  const until = async (check: () => boolean) => {
    try {
      await waitFor(async () => check());
    } catch (error) {
      throw new Error(
        `${error}\n${worker.out()}\n${worker.err()}\njobs: ${JSON.stringify(await f.sql`SELECT task, posted_at, claim_host, outcome FROM jobs`)}\nledger: ${JSON.stringify(rows())}`,
      );
    }
  };
  expect(rows().some((row) => row.held === 1 && row.gb === 3)).toBe(true);
  await f.sql`UPDATE jobs SET posted_at = ${new Date(Date.now() - 660_000).toISOString()} WHERE task = 'dependent'`;
  load.set(gateStop ? 0 : 9);
  // Measured overload uses a ten-second CPU window; configured CPUs bypass it.
  await Bun.sleep(gateStop ? 300 : 10_000);
  release('seed');
  return { has, release, holder, worker, ledger, rows, until, control };
}

test('a worker keeps returned memory reserved until its provider stop ends', async () => {
  const f = await retainedWorker(7, loaded(undefined, 1), true);
  using _ledger = f.ledger;
  try {
    await f.until(() => f.has('stopping'));
    expect(f.rows().some((row) => row.held === 1 && row.gb === 3)).toBe(true);
    f.release('stop');
    await f.until(() => f.has('stopped') && !f.rows().some((row) => row.gb === 3));
    f.release('holder');
    await f.until(() => f.has('dependent'));
    for (const id of ['dependent', 'sibling']) f.release(id);
    expect((await f.holder.done).code).toBe(0);
    expect((await f.worker.done).code).toBe(0);
  } finally {
    for (const id of ['stop', 'holder', 'seed', 'dependent', 'sibling']) f.release(id);
  }
});

test('an idle worker keeps its memory and run when only cores refuse its aged job', async () => {
  const load = loaded(undefined, 8);
  load.set(0, 0, 1);
  const f = await retainedWorker(4, load);
  using _ledger = f.ledger;
  await f.until(() => f.worker.out().includes('core budget: holding dependent'));
  await Bun.sleep(300);
  expect(f.rows().some((row) => row.held === 1 && row.gb === 3)).toBe(true);
  expect(f.has('stopped')).toBe(false);
  load.set(0, 0, 1);
  await f.until(() => f.has('dependent'));
  expect(f.has('stopped')).toBe(false);
  for (const id of ['holder', 'dependent', 'sibling']) f.release(id);
  expect((await f.holder.done).code).toBe(0);
  expect((await f.worker.done).code).toBe(0);
  expect(readFileSync(join(f.control, 'provider'), 'utf8').trim()).toBe('hit');
  expect(f.worker.out().match(/run: /g)).toHaveLength(1);
});
