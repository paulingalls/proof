import { readFileSync, realpathSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import pkg from '../package.json';
import { CoreBudget, hostCapacity } from './core-budget';
import { declarations, workerRoot } from './declarations';
import { resetDimensions } from './dimensions';
import { checkoutJob, dirtyPaths, RefTree, resolveRef } from './git';
import { prepareJobTail } from './job-logs';
import { Jobs, LostClaim, renewalMilliseconds } from './jobs';
import { key } from './key';
import { UnreachableStore } from './postgres';
import { executeRun } from './run';
import { runOptions } from './run-options';
import type { TaskResult } from './run-task';
import { Store } from './store';
import { prepareWorker } from './worker-setup';

export const workUsage = 'usage: proof work [--once]';

export async function work(args: string[]) {
  if (args.length && (args.length !== 1 || args[0] !== '--once')) throw new Error(workUsage);
  const install = join(process.cwd(), 'node_modules', pkg.name);
  const runningRoot = realpathSync(new URL('..', import.meta.url));
  let checkoutInstalled = false;
  try {
    checkoutInstalled = realpathSync(install) === runningRoot;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const capacity = hostCapacity();
  const dirty = dirtyPaths();
  if (dirty.length) throw new Error(`work requires a clean tree: ${dirty.join(', ')}`);
  const { project } = workerRoot(new RefTree(resolveRef('HEAD')));
  let store = await Store.open(project, true, 'work');
  let jobs = new Jobs(store.shared);
  const held = new Map<string, string>();
  const declined: string[] = [];
  let failed = false;
  let interrupted = 0;
  let waiting = false;
  let waitingForRoom = false;
  let budget: CoreBudget | undefined;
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
  let closing = false;
  let renewalTimer: ReturnType<typeof setInterval> | undefined;
  let renewing: Promise<void> | undefined;
  let renewalFailure: unknown;
  let renewalWarning = false;
  function takeover(id: string) {
    if (held.delete(id))
      console.error(`job ${id}: another worker took it over; its result stays an ordinary result`);
  }
  async function renew() {
    const claims = [...held];
    try {
      if (!budget) throw new Error('worker core budget is not open');
      await jobs.registerWorker(
        project,
        hostname(),
        process.platform,
        pkg.version,
        budget.snapshot(),
      );
      const renewed = claims.length ? await jobs.renew(claims) : new Set<string>();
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
  try {
    budget = new CoreBudget(capacity);
    await jobs.registerWorker(
      project,
      hostname(),
      process.platform,
      pkg.version,
      budget.snapshot(),
    );
    startRenewal();
    while (!interrupted) {
      if (renewalFailure !== undefined) throw renewalFailure;
      const usage = budget.snapshot();
      const grant = await jobs.claim(project, process.platform, hostname(), declined, usage);
      if (grant.state === 'room') {
        if (!waitingForRoom)
          console.log(
            `work: waiting for room; required ${grant.required.toFixed(1)} cores; claimed ${usage.claimed.toFixed(1)} of ${capacity} cores`,
          );
        waitingForRoom = true;
        waiting = false;
        await Bun.sleep(250);
        continue;
      }
      waitingForRoom = false;
      const batch = grant.state === 'claimed' ? grant.jobs : [];
      for (const job of batch) held.set(job.id, job.claim_token as string);
      if (interrupted) break;
      if (!batch.length) {
        if (args.includes('--once')) break;
        if (!waiting) console.log('work: waiting for jobs');
        waiting = true;
        await Bun.sleep(250);
        continue;
      }
      waiting = false;
      const commit = (batch[0] as (typeof batch)[number]).commit;
      if (prepared?.commit !== commit) {
        checkoutJob(commit);
        const tree = new RefTree(resolveRef('HEAD'));
        const root = workerRoot(tree);
        if (root.project !== project)
          throw new Error(`job commit declares project '${root.project}', expected '${project}'`);
        await prepareWorker(root.worker, project);
        if (interrupted) break;
        if (renewalFailure !== undefined) throw renewalFailure;
        if (checkoutInstalled) {
          const { version } = JSON.parse(readFileSync(join(install, 'package.json'), 'utf8'));
          if (typeof version !== 'string' || !version.trim())
            throw new Error(`installed proof at '${install}' has no valid version`);
          if (version !== pkg.version)
            throw new Error(
              `worker is running proof ${pkg.version}, but setup installed ${version}; start the worker again`,
            );
        }
        resetDimensions();
        prepared = { commit, tree, document: declarations(tree) };
      }
      const { tree, document } = prepared;
      const runnable = [];
      for (const job of batch) {
        if (!held.has(job.id)) continue;
        const task = document.tasks.get(job.task);
        if (!task) throw new Error(`undeclared posted task '${job.task}'`);
        const current = key(job.task, task, tree);
        if (current.key === job.key) runnable.push(job);
        else {
          console.log(
            `${job.task}: key differs from posted key${current.reason ? `: ${current.reason}` : ''}`,
          );
          await release(job.id);
          declined.push(job.id);
        }
      }
      if (!runnable.length) continue;
      const results = new Map<string, TaskResult>();
      await executeRun({
        ...runOptions([]),
        requested: runnable.map((job) => job.task),
        expectedKeys: new Map(runnable.map((job) => [job.task, job.key])),
        rerunReasons: new Map(
          batch.flatMap((job) => (job.rerun_reason === null ? [] : [[job.task, job.rerun_reason]])),
        ),
        completed: (id, result) => {
          results.set(id, result);
        },
      });
      if (renewalFailure !== undefined) throw renewalFailure;
      for (const job of runnable) {
        if (!held.has(job.id)) continue;
        const result = results.get(job.task);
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
                : prepareJobTail(job, document.tasks.get(job.task)?.logs, result?.retained);
            await jobs.finish(job.id, job.claim_token as string, outcome, host, tail);
          } catch (error) {
            if (!(error instanceof LostClaim)) throw error;
            takeover(error.id);
            continue;
          }
          held.delete(job.id);
          console.log(`finished job ${job.id}: ${job.task} ${outcome} on ${host}`);
        } else {
          if (!(await release(job.id))) continue;
          declined.push(job.id);
          console.log(`returned job ${job.id}: ${job.task}; not finished`);
        }
        if (!green && result?.outcome !== 'declined') failed = true;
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
          await jobs.removeWorker(project, hostname());
        } finally {
          await store.close();
        }
      } finally {
        budget?.close();
        for (const { signal, handler } of handlers) process.off(signal, handler);
      }
    }
  }
  if (renewalFailure !== undefined) throw renewalFailure;
  return interrupted || (failed ? 1 : 0);
}
