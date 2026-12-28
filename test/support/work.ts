import { afterEach, expect } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Postgres, waitFor, watchOutput } from './postgres';
import { Repo } from './repo';

const repos: Repo[] = [];
const paths: string[] = [];
const running: { child: ReturnType<Repo['spawnCli']>; done: Promise<unknown> }[] = [];
afterEach(async () => {
  for (const run of running.splice(0)) {
    if (run.child.exitCode === null) run.child.kill('SIGTERM');
    await run.done;
  }
  for (const repo of repos.splice(0)) repo.close();
  for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true });
});
export function directory() {
  const path = mkdtempSync(join(tmpdir(), 'proof-work-'));
  paths.push(path);
  return path;
}
export function clone(source?: Repo) {
  const repo = new Repo(source);
  repos.push(repo);
  return repo;
}
export const task = (run = 'true', extra = {}) => ({
  run,
  inputs: ['input'],
  platforms: [process.platform],
  ...extra,
});
export const document = (tasks: Record<string, unknown>, extra = {}) =>
  JSON.stringify({ version: 1, project: 'work', tasks, ...extra });
export async function waiting(poster: Repo, env: Record<string, string>) {
  const child = poster.spawnCli(['post', '--wait'], env);
  let out = '';
  const done = watchOutput(child, (text) => {
    out = text;
  });
  await waitFor(async () => out.includes('posted job') || child.exitCode !== null);
  if (child.exitCode !== null)
    throw new Error(`waiter exited before work: ${JSON.stringify(await done)}`);
  return { done };
}
export async function setup(
  postgres: Postgres,
  tasks: Record<string, unknown> = { a: task() },
  extra = {},
) {
  const source = clone();
  source.commit({ 'proof.yaml': document(tasks, extra), input: 'old' });
  const poster = clone(source);
  const worker = clone(source);
  const { PROOF_STORE, sql } = await postgres.database();
  const env = { PROOF_STORE, PROOF_STATE_DIR: directory() };
  const workerEnv = { PROOF_STORE, PROOF_STATE_DIR: directory() };
  const post = (...args: string[]) => {
    poster.git('push', 'origin', 'HEAD:refs/heads/posted');
    return poster.cli(['post', ...args], env);
  };
  const work = () => worker.cli(['work', '--once'], workerEnv);
  return { source, poster, worker, sql, env, workerEnv, post, work };
}

export const gated = (control: string, id: string, release = id) =>
  `echo hit >> '${control}/${id}'; while [ ! -f '${control}/release-${release}' ]; do sleep 0.05; done`;

export function launch(repo: Repo, args: string[], env: Record<string, string | undefined>) {
  const child = repo.spawnCli(args, env);
  let out = '';
  let err = '';
  const done = watchOutput(
    child,
    (text) => {
      out = text;
    },
    (text) => {
      err = text;
    },
  );
  running.push({ child, done });
  return { child, done, out: () => out, err: () => err };
}

export function loaded(host?: string) {
  const control = directory();
  const reading = join(control, 'load');
  const preload = join(control, 'preload.ts');
  const samples = join(control, 'samples');
  writeFileSync(samples, '');
  writeFileSync(
    preload,
    `import { mock } from 'bun:test';
     import { appendFileSync, readFileSync } from 'node:fs';
     import * as os from 'node:os';
     const real = { ...os };
     // The heartbeat reads load in a thread, which inherits no preload.
     const Thread = globalThis.Worker;
     globalThis.Worker = class extends Thread {
       constructor(url, options) { super(url, { ...options, preload: [options?.preload ?? [], import.meta.path].flat() }); }
     };
     const now = Date.now;
     let last = performance.now(), idle = 0, busy = 0;
     const sampled = () => appendFileSync(${JSON.stringify(samples)}, 'read\\n');
     const cpus = () => {
       sampled();
       const now = performance.now(), share = read()[2];
       idle += (now - last) * share; busy += (now - last) * (1 - share); last = now;
       return [{ times: { user: busy, nice: 0, sys: 0, irq: 0, idle } }];
     };
     const read = () => readFileSync(${JSON.stringify(reading)}, 'utf8').split(' ').map(Number);
     Date.now = () => now() + read()[1] * 60_000;
     mock.module('node:os', () => ({ ...real, cpus, hostname: () => ${JSON.stringify(host)} ?? real.hostname(), loadavg: () => { sampled(); return [read()[0] * real.availableParallelism(), 0, 0]; } }));`,
  );
  // Renamed into place: a worker reading a half-written file would see no load.
  const set = (perCpu: number, minutes = 0, idle = 0) => {
    writeFileSync(`${reading}.new`, `${perCpu} ${minutes} ${idle}`);
    renameSync(`${reading}.new`, reading);
  };
  set(0);
  return {
    control,
    set,
    reads: () => readFileSync(samples, 'utf8'),
    env: { BUN_OPTIONS: `--preload ${preload}`, PROOF_MAX_LOAD: undefined },
  };
}

export async function classLine(postgres: Postgres, minutes = 0) {
  const control = directory();
  const f = await setup(postgres, {
    a: task(gated(control, 'a')),
    holder: task(gated(control, 'holder'), { platforms: undefined }),
    local: task(gated(control, 'local'), { platforms: undefined }),
  });
  expect(f.post('--priority', 'background').code).toBe(0);
  if (minutes)
    await f.sql`UPDATE jobs SET posted_at = ${new Date(Date.now() - minutes * 60_000).toISOString()}`;
  const env = { ...f.workerEnv, PROOF_CPUS: '1' };
  const has = (id: string) => existsSync(join(control, id));
  const release = (id: string) => writeFileSync(join(control, `release-${id}`), '');
  const holder = launch(f.poster, ['run', '--tasks', 'holder'], env);
  await waitFor(async () => has('holder'));
  const worker = launch(f.worker, ['work', '--once'], env);
  await waitFor(async () => worker.out().includes('holding a'));
  const normal = launch(f.poster, ['run', '--tasks', 'local'], env);
  await waitFor(async () => normal.out().includes('holding local'));
  return { ...f, has, release, holder, worker, normal };
}

/**
 * A stale-job race must catch transient reservations, not only the final ledger. Holding `lists`
 * pauses the first and third listing; holding `claim` pauses before the first claim instead.
 */
export function workProbe(hold: 'lists' | 'claim' = 'lists') {
  const control = directory();
  const preload = join(control, 'probe.ts');
  const ledger = join(control, 'attempts');
  writeFileSync(ledger, '');
  writeFileSync(
    preload,
    `
    import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
    import { Jobs } from ${JSON.stringify(new URL('../../src/jobs.ts', import.meta.url).pathname)};
    import { CoreBudget } from ${JSON.stringify(new URL('../../src/core-budget.ts', import.meta.url).pathname)};
    import { ContainerMemory } from ${JSON.stringify(new URL('../../src/container-memory.ts', import.meta.url).pathname)};
    const list = Jobs.prototype.list, claim = Jobs.prototype.claim;
    const lists = ${hold === 'lists'};
    let reads = 0, claims = 0, stopping = false;
    process.once('SIGTERM', () => { stopping = true; });
    const pause = async (ready, resume) => {
      writeFileSync(${JSON.stringify(control)} + '/' + ready, '');
      while (!existsSync(${JSON.stringify(control)} + '/' + resume) && !stopping) await Bun.sleep(10);
    };
    Jobs.prototype.list = async function(...args) {
      const read = lists ? ++reads : 0;
      if (read === 3) await pause('rechecking', 'resume-refresh');
      const rows = await list.apply(this, args);
      if (read === 1) await pause('listed', 'resume');
      return rows;
    };
    Jobs.prototype.claim = async function(...args) {
      if (!lists && !claims++) await pause('claiming', 'resume');
      return claim.apply(this, args);
    };
    for (const [owner, method] of [[CoreBudget, 'claim'], [ContainerMemory, 'admit']]) {
      const real = owner.prototype[method];
      owner.prototype[method] = function(id, ...args) {
        appendFileSync(${JSON.stringify(ledger)}, method + ' ' + id + '\\n');
        return real.call(this, id, ...args);
      };
    }
  `,
  );
  return {
    env: { BUN_OPTIONS: `--preload ${preload}` },
    listed: () => existsSync(join(control, 'listed')),
    resume: () => writeFileSync(join(control, 'resume'), ''),
    claiming: () => existsSync(join(control, 'claiming')),
    rechecking: () => existsSync(join(control, 'rechecking')),
    resumeRefresh: () => writeFileSync(join(control, 'resume-refresh'), ''),
    clearAttempts: () => writeFileSync(ledger, ''),
    attempts: () => readFileSync(ledger, 'utf8'),
  };
}
