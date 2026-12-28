import { hostname } from 'node:os';
import { storeConfig } from './config';
import { taskPrices } from './core-budget';
import { heldClaims } from './held-claims';
import { postingPublicKey } from './job-logs';
import { type Job, Jobs } from './jobs';
import type { currentTree, decide } from './plan';
import { postingHead } from './post';
import { UnreachableStore } from './postgres';
import type { ClaimSource } from './run-admission';
import type { TaskResult } from './run-task';
import { localDay, type Store } from './store';

export async function prepareOffer(
  view: ReturnType<typeof currentTree>,
  decisions: Map<string, Awaited<ReturnType<typeof decide>>>,
  store: Store,
) {
  const { commit, problem } = postingHead();
  const config = storeConfig(view.project);
  const reason =
    problem ??
    (store.offline
      ? 'shared store is unreachable'
      : (config.excluded ?? (!config.url ? 'requires a shared store' : undefined)));
  if (reason) {
    console.error(`offer: nothing offered: ${reason}`);
    return;
  }
  const jobs = new Jobs(store.shared);
  const eligible = [];
  for (const [id, decision] of decisions) {
    const task = view.tasks.get(id);
    if (!task?.platforms || decision.state !== 'RUN') continue;
    if (!('key' in decision)) {
      console.log(`${id}: not offered: ${decision.reason}`);
      continue;
    }
    eligible.push({
      task: id,
      key: decision.key,
      platforms: task.platforms,
      reason: decision.rerunReason,
    });
  }
  const today = localDay();
  const prices = taskPrices(
    (await store.history(view.project, today, today)).results,
    view.tasks,
    view.providers,
  );
  if (store.offline) {
    console.error('offer: nothing offered: shared store is unreachable');
    return;
  }
  let posted: Awaited<ReturnType<Jobs['post']>>;
  try {
    posted = await jobs.post(
      view.project,
      commit,
      hostname(),
      eligible.map((task) => ({ ...task, price: prices.get(task.task) })),
      postingPublicKey(),
    );
  } catch (error) {
    if (!(error instanceof UnreachableStore)) throw error;
    console.error(`offer: nothing offered: ${error.message}`);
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
  const claims = heldClaims({
    registry: () => jobs,
    reopen: async () => {
      throw new Error('offer store cannot reconnect');
    },
    tick: async () => {},
    fresh: false,
    verifyKey: true,
    logs: (id) => view.tasks.get(id)?.logs,
    declined: () => {},
    failed: () => {},
  });
  const source: ClaimSource = {
    posted: (id) => byTask.has(id),
    claim: async (id) => {
      const candidate = byTask.get(id);
      if (!candidate) return { state: 'local' };
      const job = await jobs.claim(view.project, undefined, hostname(), [], candidate.id);
      if (!job) return { state: 'taken' };
      claims.held.set(job.id, job.claim_token as string);
      byTask.set(id, job);
      claims.startRenewal();
      return { state: 'claimed', rerunReason: job.rerun_reason ?? undefined };
    },
  };
  return {
    source,
    async completed(id: string, result: TaskResult) {
      const job = byTask.get(id);
      if (job) await claims.complete(job, result);
      byTask.delete(id);
    },
    close: () => claims.close(),
  };
}
