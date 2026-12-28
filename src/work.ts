import { readFileSync, realpathSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import pkg from '../package.json';
import { storeConfig } from './config';
import { CoreBudget, hostCapacity } from './core-budget';
import { declarations, workerRoot } from './declarations';
import { resetDimensions } from './dimensions';
import { checkoutJob, dirtyPaths, RefTree, resolveRef } from './git';
import { startHeartbeat } from './heartbeat';
import { prepareJobTail } from './job-logs';
import { type Job, Jobs, LostClaim, renewalMilliseconds } from './jobs';
import { key } from './key';
import { UnreachableStore } from './postgres';
import { executeRun } from './run';
import { runOptions } from './run-options';
import type { TaskResult } from './run-task';
import { Store } from './store';
import { prepareWorker } from './worker-setup';

export const workUsage = 'usage: proof work [--once] [--fresh]';

export async function work(args: string[]) {
  if (
    new Set(args).size !== args.length ||
    args.some((arg) => arg !== '--once' && arg !== '--fresh')
  )
    throw new Error(workUsage);
  const fresh = args.includes('--fresh');
  const kind = fresh ? 'fresh' : 'ordinary';
  const hostPid = process.env.PROOF_HOST_PID;
  delete process.env.PROOF_HOST_PID;
  if (hostPid !== undefined && !/^[1-9][0-9]*$/.test(hostPid))
    throw new Error('invalid PROOF_HOST_PID');
  const install = join(process.cwd(), 'node_modules', pkg.name);
  const runningRoot = realpathSync(new URL('..', import.meta.url));
  let checkoutInstalled = false;
  try {
    checkoutInstalled = realpathSync(install) === runningRoot;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const versionRoot =
    realpathSync(process.cwd()) === runningRoot
      ? process.cwd()
      : checkoutInstalled
        ? install
        : undefined;
  const capacity = hostCapacity();
  const dirty = dirtyPaths();
  if (dirty.length) throw new Error(`work requires a clean tree: ${dirty.join(', ')}`);
  const { project } = workerRoot(new RefTree(resolveRef('HEAD')));
  let store = await Store.open(project, true, 'work');
  const { url } = storeConfig(project);
  if (!url) throw new Error('work requires a shared store');
  let jobs = new Jobs(store.shared);
  const held = new Map<string, string>();
  const declined: string[] = [];
  let failed = false;
  let interrupted = 0;
  let waiting = false;
  let budget: CoreBudget | undefined;
  let heartbeat: ReturnType<typeof startHeartbeat> | undefined;
  let prepared:
    | { commit: string; tree: RefTree; document: ReturnType<typeof declarations> }
    | undefined;
  let recoveryDeadline: number | undefined;
  const handlers = (
    [
      ['SIGINT', 130],
      ['SIGTERM', 143],
      ['SIGHUP', 129],
    ] as const
  ).map(([signal, code]) => {
    const handler = () => {
      interrupted = code;
    };
    process.on(signal, handler);
    return { signal, handler };
  });
  let hostLost = false;
  const checkHost = () => {
    if (!hostLost && hostPid !== undefined && process.ppid !== Number(hostPid)) {
      hostLost = true;
      process.kill(process.pid, 'SIGTERM');
    }
  };
  const hostTimer = hostPid === undefined ? undefined : setInterval(checkHost, 1000);
  checkHost();
  let closing = false;
  let renewalTimer: ReturnType<typeof setInterval> | undefined;
  let renewing: Promise<void> | undefined;
  let renewalFailure: unknown;
  let renewalWarning = false;
  function takeover(id: string) {
    if (held.delete(id))
      console.error(
        `job ${id}: another worker took it over; its result stays ${fresh ? 'a fresh' : 'an ordinary'} result`,
      );
  }
  async function renew() {
    const claims = [...held];
    try {
      if (!claims.length) return;
      const renewed = await jobs.renew(claims);
      renewalWarning = false;
      for (const [id, token] of claims)
        if (!renewed.has(id) && held.get(id) === token) takeover(id);
    } catch (error) {
      if (error instanceof UnreachableStore) {
        if (!renewalWarning)
          console.error(`renewal unavailable; retaining claims and retrying: ${error.message}`);
        renewalWarning = true;
      } else {
        renewalFailure = error;
        console.error(`renewal failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  function startRenewal() {
    if (closing || renewalTimer) return;
    renewalTimer = setInterval(() => {
      if (!renewing && renewalFailure === undefined)
        renewing = renew().finally(() => {
          renewing = undefined;
        });
    }, renewalMilliseconds);
  }
  async function stopRenewal() {
    clearInterval(renewalTimer);
    renewalTimer = undefined;
    await renewing;
  }
  async function release(id: string) {
    const token = held.get(id);
    if (!token) throw new Error(`missing held claim for job ${id}`);
    const deadline = recoveryDeadline ?? Date.now() + 30_000;
    let failure: UnreachableStore | undefined;
    do {
      try {
        if (failure) {
          await stopRenewal();
          try {
            await store.close();
          } catch (error) {
            if (!(error instanceof UnreachableStore)) throw error;
          }
          store = await Store.open(project, true, 'work');
          jobs = new Jobs(store.shared);
          startRenewal();
        }
        await jobs.release(id, token);
        held.delete(id);
        recoveryDeadline = undefined;
        return true;
      } catch (error) {
        if (error instanceof LostClaim) {
          takeover(error.id);
          recoveryDeadline = undefined;
          return false;
        }
        if (!(error instanceof UnreachableStore)) throw error;
        const changed = failure?.message !== error.message;
        failure = error;
        recoveryDeadline = deadline;
        if (changed)
          console.error(
            `release of job ${id} unavailable; retaining claim and retrying: ${error.message}`,
          );
        await Bun.sleep(250);
      }
    } while (Date.now() < deadline);
    throw new Error(`cannot release held jobs ${[...held.keys()].join(', ')}: ${failure?.message}`);
  }
  async function complete(job: Job, result?: TaskResult) {
    if (!held.has(job.id)) return;
    const green = result?.proofHost !== undefined;
    const outcome = green
      ? 'green'
      : result?.outcome === 'refused'
        ? 'red'
        : result?.sharing === 'shared' &&
            (result.outcome === 'red' || result.outcome === 'incomplete')
          ? result.outcome
          : undefined;
    if (outcome) {
      const host = result?.proofHost ?? hostname();
      try {
        const tail =
          outcome === 'green'
            ? undefined
            : prepareJobTail(job, prepared?.document.tasks.get(job.task)?.logs, result?.retained);
        await jobs.finish(job.id, job.claim_token as string, outcome, host, tail);
      } catch (error) {
        if (!(error instanceof LostClaim)) throw error;
        takeover(error.id);
        return;
      }
      held.delete(job.id);
      console.log(`finished job ${job.id}: ${job.task} ${outcome} on ${host}`);
    } else {
      if (!(await release(job.id))) return;
      declined.push(job.id);
      console.log(`returned job ${job.id}: ${job.task}; not finished`);
    }
    if (!green && result?.outcome !== 'declined') failed = true;
  }
  try {
    budget = new CoreBudget(capacity);
    await jobs.registerWorker(
      project,
      hostname(),
      process.platform,
      pkg.version,
      budget.snapshot(),
      kind,
    );
    heartbeat = startHeartbeat(
      { url, project, capacity, kind, every: renewalMilliseconds },
      (error) => {
        renewalFailure = error;
        console.error(error.message);
      },
    );
    startRenewal();
    while (!interrupted) {
      if (renewalFailure !== undefined) throw renewalFailure;
      const candidates = await jobs.list(
        project,
        process.platform,
        declined,
        prepared?.commit,
        kind,
      );
      if (interrupted) break;
      if (!candidates.length) {
        if (args.includes('--once')) break;
        if (!waiting) console.log('work: waiting for jobs');
        waiting = true;
        await Bun.sleep(250);
        continue;
      }
      waiting = false;
      const commit = (candidates[0] as Job).commit;
      if (prepared?.commit !== commit) {
        checkoutJob(commit);
        const tree = new RefTree(resolveRef('HEAD'));
        const root = workerRoot(tree);
        if (root.project !== project)
          throw new Error(`job commit declares project '${root.project}', expected '${project}'`);
        await prepareWorker(root.worker, project);
        if (interrupted) break;
        if (renewalFailure !== undefined) throw renewalFailure;
        if (versionRoot) {
          const { version } = JSON.parse(readFileSync(join(versionRoot, 'package.json'), 'utf8'));
          if (typeof version !== 'string' || !version.trim())
            throw new Error(`proof at '${versionRoot}' has no valid version`);
          if (version !== pkg.version)
            throw new Error(
              `worker is running proof ${pkg.version}, but preparation now has ${version}; start the worker again`,
            );
        }
        resetDimensions();
        prepared = { commit, tree, document: declarations(tree) };
      }
      const { tree, document } = prepared;
      const runnable = [];
      for (const job of candidates) {
        const task = document.tasks.get(job.task);
        if (!task) throw new Error(`undeclared posted task '${job.task}'`);
        const current = key(job.task, task, tree);
        if (current.key === job.key) runnable.push(job);
        else {
          console.log(
            `${job.task}: key differs from posted key${current.reason ? `: ${current.reason}` : ''}`,
          );
          declined.push(job.id);
        }
      }
      if (!runnable.length) continue;
      const byTask = new Map(runnable.map((job) => [job.task, job]));
      // Release recovery reopens the registry connection; completions must not reopen it concurrently.
      let completing = Promise.resolve();
      await executeRun({
        ...runOptions(fresh ? ['--fresh'] : []),
        requested: runnable.map((job) => job.task),
        expectedKeys: new Map(runnable.map((job) => [job.task, job.key])),
        rerunReasons: new Map(
          runnable.flatMap((job) =>
            job.rerun_reason === null ? [] : [[job.task, job.rerun_reason]],
          ),
        ),
        source: {
          claim: async (id) => {
            const candidate = byTask.get(id);
            if (!candidate) throw new Error(`missing candidate '${id}'`);
            try {
              const job = await jobs.claim(
                project,
                process.platform,
                hostname(),
                declined,
                candidate.id,
                kind,
              );
              if (!job) return { state: 'taken' };
              held.set(job.id, job.claim_token as string);
              byTask.set(id, job);
              startRenewal();
              return { state: 'claimed', rerunReason: job.rerun_reason ?? undefined };
            } catch (error) {
              if (!(error instanceof UnreachableStore)) throw error;
              return { state: 'unavailable', message: error.message };
            }
          },
        },
        completed: (id, result) => {
          const job = byTask.get(id);
          if (!job) throw new Error(`missing candidate '${id}'`);
          completing = completing.then(() => complete(job, result));
          return completing;
        },
      });
      if (renewalFailure !== undefined) throw renewalFailure;
      for (const job of byTask.values()) {
        if (held.has(job.id)) await complete(job);
      }
    }
  } finally {
    closing = true;
    await stopRenewal();
    try {
      for (const id of held.keys()) await release(id);
    } finally {
      try {
        try {
          await heartbeat?.stop();
          await jobs.removeWorker(project, hostname(), kind);
        } finally {
          await store.close();
        }
      } finally {
        clearInterval(hostTimer);
        budget?.close();
        for (const { signal, handler } of handlers) process.off(signal, handler);
      }
    }
  }
  if (renewalFailure !== undefined) throw renewalFailure;
  return interrupted || (failed ? 1 : 0);
}
