import { hostname } from 'node:os';
import { storeConfig } from './config';
import { heldClaims } from './held-claims';
import { logPublicKey } from './job-logs';
import { jobNeeds } from './job-needs';
import { type Job, type JobKind, Jobs } from './jobs';
import { key } from './key';
import type { currentTree, decide } from './plan';
import { postingHead, printJobOutcome, warnMissingWorkers } from './post';
import { UnreachableStore } from './postgres';
import type { ClaimSource, Observation } from './run-admission';
import type { TaskResult } from './run-task';
import { shareGenerated } from './shared-generation';
import type { Store } from './store';

export async function prepareOffer(
  view: ReturnType<typeof currentTree>,
  decisions: Map<string, Awaited<ReturnType<typeof decide>>>,
  store: Store,
  refresh: () => ReturnType<typeof currentTree>,
  cancelled: () => boolean,
  fresh: boolean,
  priority: 'normal' | 'background',
  target?: string,
) {
  const kind: JobKind = fresh ? 'fresh' : 'ordinary';
  const { commit, problem } = postingHead();
  const config = storeConfig(view.project);
  const reason =
    problem ??
    (store.offline
      ? 'shared store is unreachable'
      : (config.excluded ?? (!config.url ? 'requires a shared store' : undefined)));
  if (reason) {
    if (target) throw new Error(`--on ${target}: ${reason}`);
    console.error(`offer: nothing offered: ${reason}`);
    return;
  }
  const jobs = new Jobs(store.shared);
  const eligible = [];
  for (const [id, decision] of decisions) {
    const task = view.tasks.get(id);
    if (!task?.platforms || decision.state !== 'RUN') continue;
    if (!('key' in decision)) {
      if (target) throw new Error(`${id}: --on ${target}: ${decision.reason}`);
      console.log(`${id}: not offered: ${decision.reason}`);
      continue;
    }
    eligible.push({
      task: id,
      key: decision.key,
      platforms: target ? [target] : task.platforms,
      reason: fresh ? undefined : decision.rerunReason,
    });
  }
  const needs = await jobNeeds(
    store,
    view.project,
    eligible.map(({ task }) => task),
    view.tasks,
    view.providers,
  );
  if (store.offline) {
    if (target) throw new Error(`--on ${target}: shared store is unreachable`);
    console.error('offer: nothing offered: shared store is unreachable');
    return;
  }
  let posted: Awaited<ReturnType<Jobs['post']>>;
  try {
    if (eligible.length && view.generatedIdentity)
      await shareGenerated(store.shared, view.project, {
        identity: view.generatedIdentity,
        files: view.generated,
      });
    await jobs.addLogReader(hostname(), logPublicKey());
    posted = await jobs.post(
      view.project,
      commit,
      hostname(),
      eligible.map((task) => ({ ...task, ...needs.get(task.task), class: priority })),
      logPublicKey(),
      kind,
      view.generatedIdentity,
      target,
    );
    if (posted.length)
      await warnMissingWorkers(
        jobs,
        view.project,
        kind,
        posted.map(({ job }) => job.platforms),
      );
  } catch (error) {
    if (!(error instanceof UnreachableStore) || target) throw error;
    console.error(
      `offer: nothing offered: posting unconfirmed (${error.message}); jobs may remain open`,
    );
    return;
  }
  const byTask = new Map<string, Job>();
  for (const { job, created, reasonApplied } of posted) {
    if (!reasonApplied)
      console.log(`already claimed job ${job.id}: ${job.task}; rerun reason not applied`);
    console.log(
      `${created ? 'posted' : 'already posted'} job ${job.id}: ${job.task} key ${job.key}`,
    );
    byTask.set(job.task, job);
  }
  let local = false;
  function fallback(message: string) {
    if (target) throw new Error(`--on ${target}: shared store unavailable: ${message}`);
    if (local) return;
    local = true;
    store.offline = true;
    console.error(
      `offer: store unavailable; running outstanding tasks here: ${message}; leaving held jobs ${[...claims.held.keys()].join(', ') || 'none'} and any unacknowledged claim to lease expiry`,
    );
  }
  const claims = heldClaims({
    registry: () => jobs,
    reopen: async () => {
      throw new Error('offer store cannot reconnect');
    },
    fresh,
    verifyKey: true,
    inactive: () => local,
    unavailable: (error) => fallback(error.message),
    logs: (id) => view.tasks.get(id)?.logs,
    declined: () => {},
    failed: () => {},
  });
  const waiting = new Map<string, string>();
  let nextRead = 0;
  function matches(job: Job) {
    const current = refresh();
    const task = current.tasks.get(job.task);
    if (!task) throw new Error(`undeclared task '${job.task}'`);
    return !current.declaration && key(job.task, task, current.tree, current.dirty).key === job.key;
  }
  const source: ClaimSource & { observe: () => Promise<Observation[]> } = {
    observe: async () => {
      claims.check();
      if (store.offline) fallback('this run has switched to local proofs');
      const localEvents = (): Observation[] =>
        [...byTask.values()]
          .filter((job) => !claims.held.has(job.id))
          .map((job) => ({ id: job.task, state: 'ready' }));
      if (local) return localEvents();
      const outstanding = [...byTask.values()].filter((job) => !claims.held.has(job.id));
      if (!outstanding.length || Date.now() < nextRead) return [];
      nextRead = Date.now() + 250;
      let rows: Job[];
      try {
        rows = await jobs.read(outstanding.map(({ id }) => id));
      } catch (error) {
        if (!(error instanceof UnreachableStore)) throw error;
        fallback(error.message);
        return localEvents();
      }
      if (store.offline) {
        fallback('this run has switched to local proofs');
        return localEvents();
      }
      const events: Observation[] = [];
      for (const job of rows) {
        if (job.outcome) {
          const proof =
            job.outcome === 'green'
              ? await store.sharedProof(view.project, job.task, job.key)
              : undefined;
          if (store.offline) {
            fallback('this run has switched to local proofs');
            return [...events, ...localEvents()];
          }
          byTask.delete(job.task);
          if (!matches(job) || (job.outcome === 'green' && !proof)) {
            if (target)
              throw new Error(
                `${job.task}: posted outcome does not prove the current key on ${target}`,
              );
            console.log(`${job.task}: posted outcome does not prove the current key; running here`);
            events.push({ id: job.task, state: 'ready' });
          } else {
            await printJobOutcome(job);
            events.push({
              id: job.task,
              state: 'done',
              result: {
                outcome: job.outcome,
                key: job.key,
                notRecorded: false,
                ranElsewhere: `ran on ${job.finishing_host}; job ${job.id}`,
              },
            });
          }
        } else if (job.claim_host) {
          if (waiting.get(job.task) !== job.claim_token) {
            console.log(`waiting for job ${job.id}: ${job.task} on ${job.claim_host}`);
            waiting.set(job.task, job.claim_token as string);
          }
          events.push({ id: job.task, state: 'remote' });
        } else {
          waiting.delete(job.task);
          events.push({ id: job.task, state: target ? 'remote' : 'ready' });
        }
      }
      return events;
    },
    posted: (id) => !local && byTask.has(id),
    claim: async (id) => {
      if (target) return { state: 'taken' };
      if (store.offline) fallback('this run has switched to local proofs');
      const candidate = byTask.get(id);
      if (local || !candidate) return { state: 'local' };
      let job: Job | undefined;
      try {
        job = await jobs.claim(view.project, undefined, hostname(), [], candidate.id, kind);
      } catch (error) {
        if (!(error instanceof UnreachableStore)) throw error;
        fallback(error.message);
        return { state: 'local' };
      }
      if (!job) return { state: 'taken' };
      claims.held.set(job.id, job.claim_token as string);
      byTask.set(id, job);
      claims.startRenewal();
      return { state: 'claimed', rerunReason: job.rerun_reason ?? undefined };
    },
  };
  return {
    source,
    async wait() {
      const results = new Map<string, TaskResult>();
      while (byTask.size && !cancelled()) {
        for (const event of await source.observe())
          if (event.state === 'done') results.set(event.id, event.result);
        if (byTask.size) await Bun.sleep(250);
      }
      return results;
    },
    async completed(id: string, result: TaskResult) {
      const job = byTask.get(id);
      if (store.offline) fallback('this run has switched to local proofs');
      if (job) await claims.complete(job, cancelled() ? undefined : result);
      byTask.delete(id);
    },
    close: () => {
      if (store.offline) fallback('this run has switched to local proofs');
      return claims.close();
    },
  };
}
