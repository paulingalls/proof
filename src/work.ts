import { readFileSync, realpathSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import pkg from '../package.json';
import { storeConfig } from './config';
import { containerSnapshot } from './container-memory';
import { CoreBudget, jobPriority } from './core-budget';
import { workerRoot } from './declarations';
import { resetDimensions } from './dimensions';
import { checkoutJob, dirtyPaths, RefTree, resolveRef } from './git';
import { startHeartbeat } from './heartbeat';
import { heldClaims } from './held-claims';
import { hostCapacity } from './host-room';
import { chooseJobs } from './job-choice';
import { logPublicKey } from './job-logs';
import { type Job, Jobs, renewalMilliseconds } from './jobs';
import { key } from './key';
import { committedTree } from './plan';
import { UnreachableStore } from './postgres';
import { executeRun } from './run';
import { runOptions } from './run-options';
import { fetchGenerated } from './shared-generation';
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
  await jobs.addLogReader(hostname(), logPublicKey());
  let declined: string[] = [];
  let failed = false;
  let interrupted = 0;
  let draining = false;
  let waiting = false;
  let budget: CoreBudget | undefined;
  let heartbeat: ReturnType<typeof startHeartbeat> | undefined;
  let prepared: ({ commit: string } & ReturnType<typeof committedTree>) | undefined;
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
  const drain = () => {
    if (!draining) console.log('work: draining; claiming no more jobs');
    draining = true;
  };
  process.on('SIGUSR2', drain);
  let hostLost = false;
  const checkHost = () => {
    if (!hostLost && hostPid !== undefined && process.ppid !== Number(hostPid)) {
      hostLost = true;
      process.kill(process.pid, 'SIGTERM');
    }
  };
  const hostTimer = hostPid === undefined ? undefined : setInterval(checkHost, 1000);
  checkHost();
  const claims = heldClaims({
    registry: () => jobs,
    reopen: async () => {
      try {
        await store.close();
      } catch (error) {
        if (!(error instanceof UnreachableStore)) throw error;
      }
      store = await Store.open(project, true, 'work');
      jobs = new Jobs(store.shared);
    },
    fresh,
    logs: (task) => prepared?.document.tasks.get(task)?.logs,
    declined: (id) => declined.push(id),
    stopping: () => interrupted !== 0,
    failed: () => {
      failed = true;
    },
  });
  try {
    const placementBudget = new CoreBudget(capacity);
    budget = placementBudget;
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
      claims.fail,
    );
    claims.startRenewal();
    let named = false;
    const nameChange = (commit: string, cause: string) => {
      const dirty = named ? [] : dirtyPaths();
      named ||= dirty.length > 0;
      if (dirty.length) console.error(`work: ${dirty.join(', ')} changed in ${commit}; ${cause}`);
    };
    const seen = new Map<string, number>();
    const observe = <T extends { jobs: Job[] }>(listing: T) => {
      for (const job of listing.jobs) if (!seen.has(job.id)) seen.set(job.id, Date.now());
      return listing;
    };
    let nextChoice: ReturnType<typeof chooseJobs> | undefined;
    while (!interrupted && !draining) {
      claims.check();
      if (!nextChoice) {
        const listing = observe(await jobs.list(project, process.platform, declined, kind));
        nextChoice = chooseJobs(
          listing.jobs,
          jobPriority(listing),
          budget.placement(),
          containerSnapshot,
        );
      }
      const choice = nextChoice;
      nextChoice = undefined;
      let priority = choice.priority;
      const candidates = choice.jobs;
      if (interrupted || draining) break;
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
        prepared = undefined;
        checkoutJob(commit);
        const tree = new RefTree(resolveRef('HEAD'));
        const root = workerRoot(tree);
        if (root.project !== project)
          throw new Error(`job commit declares project '${root.project}', expected '${project}'`);
        const setupFailure = await prepareWorker(root.worker, project);
        if (interrupted || draining) break;
        claims.check();
        if (setupFailure) {
          console.error(
            `work: declined commit ${commit} for 10 minutes: worker setup ${setupFailure}`,
          );
          declined.push(...candidates.map((job) => job.id));
          setTimeout(() => {
            declined = declined.filter((id) => !candidates.some((job) => job.id === id));
          }, 600_000).unref();
          failed = true;
          continue;
        }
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
        const generated = candidates.find((job) => job.generated !== null)?.generated;
        if (generated) await fetchGenerated(store.shared, project, generated);
        prepared = { commit, ...committedTree() };
      }
      const { tree, document } = prepared;
      const runnable: Job[] = [];
      for (const job of [...candidates].sort((a, b) => Number(!!b.target) - Number(!!a.target))) {
        if (runnable.some((other) => other.task === job.task)) continue;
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
      let intent = choice.intent;
      const running = new Set<string>();
      nameChange(commit, 'before its jobs ran: by worker setup or an earlier provider stop');
      const byTask = new Map(runnable.map((job) => [job.task, job]));
      await executeRun({
        ...runOptions(fresh ? ['--fresh'] : []),
        requested: runnable.map((job) => job.task),
        forcedTasks: new Map(
          runnable.flatMap((job) => (job.target ? [[job.task, job.target]] : [])),
        ),
        expectedKeys: new Map(runnable.map((job) => [job.task, job.key])),
        rerunReasons: new Map(
          runnable.flatMap((job) =>
            job.rerun_reason === null ? [] : [[job.task, job.rerun_reason]],
          ),
        ),
        source: {
          worker: true,
          readyAt: (id) => {
            const job = byTask.get(id);
            if (!job || !seen.has(job.id)) throw new Error(`missing arrival for '${id}'`);
            return seen.get(job.id) as number;
          },
          exclusive: () => runnable.find((job) => job.id === intent)?.task,
          refresh: async (ids, reconsider) => {
            try {
              const listing = observe(await jobs.list(project, process.platform, declined, kind));
              priority = jobPriority(listing);
              const open = listing.jobs;
              const live = new Map(open.map((job) => [job.id, job]));
              const retained = intent && live.get(intent);
              const demoted = retained && priority(retained) !== 'normal' ? intent : undefined;
              if (demoted) live.delete(demoted);
              for (const id of ids) {
                const job = byTask.get(id);
                const current = job && live.get(job.id);
                if (current) byTask.set(id, current);
              }
              if (intent && !live.has(intent)) intent = undefined;
              let yielded = false;
              if (reconsider && !intent && !interrupted && !draining) {
                const selected = chooseJobs(
                  open,
                  priority,
                  placementBudget.placement(),
                  containerSnapshot,
                );
                if (
                  selected.jobs.length &&
                  (selected.jobs[0]?.commit !== commit ||
                    selected.jobs.some((job) => !ids.some((id) => byTask.get(id)?.id === job.id)))
                ) {
                  nextChoice = selected;
                  yielded = true;
                } else intent = selected.intent;
              }
              return {
                open: ids.filter((id) => {
                  const job = byTask.get(id);
                  return job !== undefined && live.has(job.id);
                }),
                yielded,
              };
            } catch (error) {
              if (!(error instanceof UnreachableStore)) throw error;
              return { unavailable: error.message };
            }
          },
          priority: (id) => {
            const job = byTask.get(id);
            if (!job) throw new Error(`missing candidate '${id}'`);
            return priority(job);
          },
          draining: () => draining,
          claim: async (id) => {
            const candidate = byTask.get(id);
            if (!candidate) throw new Error(`missing candidate '${id}'`);
            // A signal during the synchronous reads above predates the run's own handler.
            if (interrupted || draining) return { state: 'taken' };
            try {
              const job = await jobs.claim(
                project,
                process.platform,
                hostname(),
                declined,
                candidate.id,
                kind,
              );
              // Claimed here or taken elsewhere, it has ceased to be open: other jobs may start.
              if (candidate.id === intent) intent = undefined;
              if (!job) return { state: 'taken' };
              claims.held.set(job.id, job.claim_token as string);
              byTask.set(id, job);
              claims.startRenewal();
              running.add(id);
              return { state: 'claimed', rerunReason: job.rerun_reason ?? undefined };
            } catch (error) {
              if (!(error instanceof UnreachableStore)) throw error;
              return { state: 'unavailable', message: error.message };
            }
          },
        },
        completed: (id, result) => {
          running.delete(id);
          nameChange(
            commit,
            `one of these changed it: ${[id, ...running].map((task, i) => `${i ? 'running' : 'completed'} job ${byTask.get(task)?.id} ${task}, needs ${document.tasks.get(task)?.needs?.join(', ') || 'none'}`).join('; ')}`,
          );
          const job = byTask.get(id);
          if (!job) throw new Error(`missing candidate '${id}'`);
          return claims.complete(job, result);
        },
      });
      claims.check();
      for (const job of byTask.values()) {
        if (claims.held.has(job.id)) await claims.complete(job);
      }
    }
  } finally {
    try {
      await claims.close();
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
        process.off('SIGUSR2', drain);
      }
    }
  }
  claims.check();
  return interrupted || (failed ? 1 : 0);
}
