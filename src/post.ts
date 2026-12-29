import { hostname } from 'node:os';
import { declarations, selectTasks } from './declarations';
import { dirtyPaths, RefTree, remoteContains, resolveRef } from './git';
import { logPublicKey, readAndDecryptJobTail } from './job-logs';
import { jobNeeds } from './job-needs';
import { type Job, type JobKind, Jobs, targetedFrom, type Worker } from './jobs';
import { decide, linkInspector } from './plan';
import { takePriority, takeTarget, validateRerunReason, validateTarget } from './run-options';
import { shareGenerated } from './shared-generation';
import { Store } from './store';

export const postUsage =
  'usage: proof post [--set <name> | --tasks <id> ...] [--wait] [--priority normal|background] [--fresh | --on <platform>] [--rerun-red <reason>]';

export function matchingWorkers(
  workers: Worker[],
  kind: JobKind,
  platforms: string[],
  target?: string,
) {
  return workers.filter(
    (worker) =>
      worker.live &&
      worker.kind === kind &&
      platforms.includes(worker.platform) &&
      (!target || Bun.semver.satisfies(worker.proof_version, `>=${targetedFrom}`)),
  );
}

function noLiveWorker(workers: Worker[], kind: JobKind, platforms: string[], target?: string) {
  const older = target ? matchingWorkers(workers, kind, platforms) : [];
  return `no live ${kind === 'fresh' ? 'fresh ' : ''}worker takes [${platforms.join(', ')}]${
    older.length
      ? `: workers older than proof ${targetedFrom} cannot see a job sent to one platform: ${older.map((worker) => `${worker.host} (${worker.proof_version})`).join(', ')}`
      : ''
  }`;
}

export async function post(input: string[]) {
  const taken = takePriority(input, ['normal', 'background']);
  const priority = taken.priority ?? 'normal';
  const targeted = takeTarget(taken.rest, postUsage);
  const target = targeted.target;
  let args = targeted.rest;
  const fresh = args.includes('--fresh');
  if (
    args.filter((arg) => arg === '--fresh').length > 1 ||
    (fresh && (target || args.includes('--rerun-red')))
  )
    throw new Error(postUsage);
  args = args.filter((arg) => arg !== '--fresh');
  const kind = fresh ? 'fresh' : 'ordinary';
  const wait = args.includes('--wait');
  if (args.filter((arg) => arg === '--wait').length > 1) throw new Error(postUsage);
  args = args.filter((arg) => arg !== '--wait');
  let rerunReason: string | undefined;
  const reasonAt = args.indexOf('--rerun-red');
  if (reasonAt >= 0) {
    const value = args[reasonAt + 1];
    if (args.lastIndexOf('--rerun-red') !== reasonAt || !value || value.startsWith('-'))
      throw new Error(postUsage);
    validateRerunReason(value, postUsage);
    rerunReason = value;
    args.splice(reasonAt, 2);
  }
  let set: string | undefined;
  let requested: string[] = [];
  if (args[0] === '--set' && args.length === 2 && !args[1]?.startsWith('-')) set = args[1];
  else if (
    args[0] === '--tasks' &&
    args.length > 1 &&
    !args.slice(1).some((id) => id.startsWith('-'))
  )
    requested = args.slice(1);
  else if (args.length) throw new Error(postUsage);
  const { commit, problem } = postingHead();
  if (problem) throw new Error(`post ${problem}`);
  const tree = new RefTree(commit);
  const document = declarations(tree);
  const selected = selectTasks(document.tasks, set, requested);
  validateTarget(selected, target);
  const store = await Store.open(document.project, true);
  try {
    const jobs = new Jobs(store.shared);
    let failed = false;
    const eligible: { task: string; key: string; platforms: string[]; reason?: string }[] = [];
    const inspect = linkInspector(tree, []);
    const decisions = new Map(
      await Promise.all(
        [...selected].flatMap(([task, decl]) =>
          decl.platforms
            ? [
                decide(
                  task,
                  decl,
                  tree,
                  [],
                  undefined,
                  document.project,
                  store,
                  inspect(decl),
                  fresh
                    ? 'fresh execution requested'
                    : target
                      ? `execution on ${target} requested`
                      : undefined,
                  undefined,
                  rerunReason,
                ).then((decision) => [task, decision] as const),
              ]
            : [],
        ),
      ),
    );
    for (const [task, decl] of selected) {
      const decision = decisions.get(task);
      if (!decl.platforms || !decision) {
        console.log(`${task}: no platforms`);
        continue;
      }
      if (decision.state === 'PROVEN') {
        console.log(`${task}: already PROVEN`);
        continue;
      }
      if (decision.state === 'REFUSED') {
        console.log(`REFUSED ${task}: ${decision.reason}`);
        await printRefusingLog(store, document.project, decision);
        failed = true;
        continue;
      }
      if (!('key' in decision)) throw new Error(`${task}: ${decision.reason}`);
      eligible.push({
        task,
        key: decision.key,
        platforms: target ? [target] : decl.platforms,
        reason: !fresh && 'rerunReason' in decision ? decision.rerunReason : undefined,
      });
    }
    const needs = await jobNeeds(
      store,
      document.project,
      eligible.map(({ task }) => task),
      document.tasks,
      document.providers,
    );
    const ids: string[] = [];
    const postedPlatforms = new Set<string>();
    if (eligible.length && document.generatedIdentity)
      await shareGenerated(store.shared, document.project, {
        identity: document.generatedIdentity,
        files: document.generated,
      });
    // Taken before the jobs are visible: a minute counted from a later line could be signalled early.
    const firstReport = Date.now() + 60_000;
    await jobs.addLogReader(hostname(), logPublicKey());
    const posted = await jobs.post(
      document.project,
      commit,
      hostname(),
      eligible.map((candidate) => ({
        ...candidate,
        ...needs.get(candidate.task),
        class: priority,
      })),
      logPublicKey(),
      kind,
      document.generatedIdentity,
      target,
    );
    for (const { job, created, reasonApplied } of posted) {
      const task = job.task;
      if (!reasonApplied) {
        console.log(`already claimed job ${job.id}: ${task}; rerun reason not applied`);
        failed = true;
        continue;
      }
      ids.push(job.id);
      postedPlatforms.add(job.platforms);
      console.log(`${created ? 'posted' : 'already posted'} job ${job.id}: ${task} key ${job.key}`);
    }
    if (ids.length) await warnMissingWorkers(jobs, document.project, kind, postedPlatforms, target);
    const status =
      wait && ids.length
        ? await waitForJobs(jobs, ids, document.project, kind, firstReport, target)
        : 0;
    return status || (failed ? 1 : 0);
  } finally {
    await store.close();
  }
}

async function waitForJobs(
  jobs: Jobs,
  ids: string[],
  project: string,
  kind: JobKind,
  firstReport: number,
  target?: string,
) {
  const reported = new Set<string>();
  let failed = false;
  let interrupted = 0;
  const onInt = () => {
    interrupted = 130;
  };
  const onTerm = () => {
    interrupted = 143;
  };
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);
  let progress = firstReport;
  try {
    while (!interrupted) {
      const rows = await jobs.read(ids);
      for (const job of rows) {
        if (!job.outcome || reported.has(job.id)) continue;
        await printJobOutcome(job);
        reported.add(job.id);
        if (job.outcome !== 'green') failed = true;
      }
      if (reported.size === ids.length) return failed ? 1 : 0;
      if (Date.now() >= progress) {
        const groups = new Map<string, Job[]>();
        for (const job of rows) {
          if (job.outcome || job.claim_host) continue;
          const platforms = JSON.stringify(JSON.parse(job.platforms));
          const group = groups.get(platforms) ?? [];
          group.push(job);
          groups.set(platforms, group);
        }
        const workers = await jobs.workers(project);
        const summaries = [...groups].map(([stored, group]) => {
          const platforms: string[] = JSON.parse(stored);
          const matching = matchingWorkers(workers, kind, platforms, target);
          const list = platforms.join(', ');
          const reasons = matching
            .filter((worker) => worker.no_room !== null)
            .map((worker) => `${worker.host} (${worker.no_room})`);
          const why = matching.length
            ? reasons.join(', ')
            : noLiveWorker(workers, kind, platforms, target);
          return `${group.length} [${list}]${why ? `: ${why}` : ''}`;
        });
        console.log(`waiting: unclaimed ${summaries.join('; ') || '0'}`);
        progress = Date.now() + 60_000;
      }
      await Bun.sleep(250);
    }
    return interrupted;
  } finally {
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
  }
}

export async function printJobOutcome(job: Job) {
  console.log(`finished job ${job.id}: ${job.task} ${job.outcome} on ${job.finishing_host}`);
  if (job.outcome !== 'green') await printTail(job);
}

async function printTail(job: Job) {
  const tail = await readAndDecryptJobTail(job);
  process.stdout.write(tail.text + (tail.text.endsWith('\n') ? '' : '\n'));
}

/** Shows why another host's red refuses a task here; this host's own log is named by the refusal. */
export async function printRefusingLog(
  store: Store,
  project: string,
  { task, key, reason }: { task: string; key?: string; reason: string },
) {
  if (!key || reason.includes('; log: ')) return;
  const job = await store.newestRedJob(project, task, key);
  if (!job) return;
  console.log(`log of the red from job ${job.id} on ${job.finishing_host}:`);
  await printTail(job);
}

export function postingHead() {
  const commit = resolveRef('HEAD');
  const dirty = dirtyPaths();
  const problem = dirty.length
    ? `requires a clean tree: ${dirty.join(', ')}`
    : !remoteContains(commit)
      ? `requires HEAD ${commit} contained in a remote-tracking branch`
      : undefined;
  return { commit, problem };
}

export async function warnMissingWorkers(
  jobs: Jobs,
  project: string,
  kind: JobKind,
  groups: Iterable<string>,
  target?: string,
) {
  const workers = await jobs.workers(project);
  for (const group of new Set(groups)) {
    const platforms: string[] = JSON.parse(group);
    if (!matchingWorkers(workers, kind, platforms, target).length)
      console.log(noLiveWorker(workers, kind, platforms, target));
  }
}
