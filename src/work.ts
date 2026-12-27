import { hostname } from 'node:os';
import { declarations } from './declarations';
import { resetDimensions } from './dimensions';
import { checkoutJob, dirtyPaths, RefTree, resolveRef } from './git';
import { Jobs } from './jobs';
import { key } from './key';
import { UnreachableStore } from './postgres';
import { executeRun } from './run';
import { runOptions } from './run-options';
import type { TaskResult } from './run-task';
import { Store } from './store';

export const workUsage = 'usage: proof work [--once]';

export async function work(args: string[]) {
  if (args.length && (args.length !== 1 || args[0] !== '--once')) throw new Error(workUsage);
  const dirty = dirtyPaths();
  if (dirty.length) throw new Error(`work requires a clean tree: ${dirty.join(', ')}`);
  const { project } = declarations(new RefTree(resolveRef('HEAD')));
  let store = await Store.open(project, true, 'work');
  let jobs = new Jobs(store.shared);
  const token = crypto.randomUUID();
  const held = new Set<string>();
  const declined: string[] = [];
  let failed = false;
  async function release(id: string) {
    const deadline = Date.now() + 10_000;
    let failure: UnreachableStore | undefined;
    do {
      try {
        if (failure) {
          try {
            await store.close();
          } catch (error) {
            if (!(error instanceof UnreachableStore)) throw error;
          }
          store = await Store.open(project, true, 'work');
          jobs = new Jobs(store.shared);
        }
        await jobs.release(id, token);
        held.delete(id);
        return;
      } catch (error) {
        if (!(error instanceof UnreachableStore)) throw error;
        failure = error;
        console.error(
          `release of job ${id} unavailable; retaining claim and retrying: ${error.message}`,
        );
        await Bun.sleep(250);
      }
    } while (Date.now() < deadline);
    throw new Error(`cannot release held jobs ${[...held].join(', ')}: ${failure?.message}`);
  }
  try {
    while (true) {
      const batch = await jobs.claim(project, process.platform, hostname(), token, declined);
      if (!batch.length) {
        if (args.includes('--once')) return failed ? 1 : 0;
        await Bun.sleep(250);
        continue;
      }
      for (const job of batch) held.add(job.id);
      checkoutJob((batch[0] as (typeof batch)[number]).commit);
      resetDimensions();
      const tree = new RefTree(resolveRef('HEAD'));
      const document = declarations(tree);
      if (document.project !== project)
        throw new Error(`job commit declares project '${document.project}', expected '${project}'`);
      const runnable = [];
      for (const job of batch) {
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
      for (const job of runnable) {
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
          await jobs.finish(job.id, token, outcome, host);
          console.log(`finished job ${job.id}: ${job.task} ${outcome} on ${host}`);
        } else {
          await release(job.id);
          declined.push(job.id);
          console.log(`returned job ${job.id}: ${job.task}; not finished`);
        }
        held.delete(job.id);
        if (!green && result?.outcome !== 'declined') failed = true;
      }
    }
  } finally {
    try {
      for (const id of held) await release(id);
    } finally {
      await store.close();
    }
  }
}
