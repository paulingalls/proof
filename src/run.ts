import { availableParallelism } from 'node:os';
import { admission } from './admission';
import { BlobPool } from './blob-pool';
import { declarations, selectTasks } from './declarations';
import { RefTree, resolveRef } from './git';
import { HostCpu, hostCapacity } from './host-cpu';
import { key } from './key';
import { Lanes } from './lanes';
import { currentTree, decide, inspectTaskLinks, renderDecision, Since } from './plan';
import { providerMismatch } from './provider-inputs';
import { Providers } from './providers';
import { RunProcesses } from './run-process';
import { runTask, type TaskResult } from './run-task';
import { localDay, Store } from './store';
import { pricesFor } from './timing';

export const runUsage =
  'usage: proof run [--fresh | --staged | --since <ref>] [--rerun-red <reason>] [--strict-inputs] [--jobs N] [--tasks <id> ... | --set <name>]';

export async function run(args: string[]) {
  const strictInputs = args.includes('--strict-inputs');
  if (args.filter((arg) => arg === '--strict-inputs').length > 1) throw new Error(runUsage);
  args = args.filter((arg) => arg !== '--strict-inputs');
  let mode: string | undefined;
  let sinceRef: string | undefined;
  let rerunReason: string | undefined;
  let jobs = availableParallelism();
  let set: string | undefined;
  let requested: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (seen.has(arg)) throw new Error(runUsage);
    seen.add(arg);
    if (arg === '--fresh' || arg === '--staged' || arg === '--since') {
      if (mode !== undefined) throw new Error(runUsage);
      mode = arg;
      if (arg !== '--since') continue;
    }
    if (arg === '--since' || arg === '--jobs' || arg === '--set' || arg === '--rerun-red') {
      const value = args[++i];
      if (!value || value.startsWith('-')) throw new Error(runUsage);
      if (arg === '--since') sinceRef = value;
      else if (arg === '--set') set = value;
      else if (arg === '--rerun-red') {
        if (!value.trim() || /[\r\n]/.test(value) || [...value].length > 200)
          throw new Error(runUsage);
        rerunReason = value;
      } else {
        jobs = Number(value);
        if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(jobs)) throw new Error(runUsage);
      }
    } else if (arg === '--tasks' && set === undefined) {
      requested = args.slice(i + 1);
      if (!requested.length || requested.some((id) => id.startsWith('--')))
        throw new Error(runUsage);
      break;
    } else throw new Error(runUsage);
  }
  if (mode === '--fresh' && rerunReason !== undefined) throw new Error(runUsage);
  const capacity = hostCapacity();
  const fresh = mode === '--fresh';
  const staged = mode === '--staged';
  const since = sinceRef === undefined ? undefined : new Since(sinceRef);
  const parent = staged ? resolveRef('HEAD') : undefined;
  const captured = staged ? RefTree.index() : undefined;
  const snapshot = captured
    ? { tree: captured, ...declarations(captured), dirty: [], declaration: undefined }
    : undefined;
  let selected = snapshot ?? currentTree();
  const refresh = () => {
    selected = snapshot ?? currentTree();
    return selected;
  };
  const lanes = new Lanes(selected.lanes);
  const roster = selectTasks(selected.tasks, set);
  for (const id of requested) if (!roster.has(id)) throw new Error(`undeclared task '${id}'`);
  const ids = [...roster.keys()].filter((id) => !requested.length || requested.includes(id));
  const store = await Store.open(selected.project);
  const summary: string[] = [];
  const skipped: string[] = [];
  const gaps = new Map<string, string[]>();
  const counts: Record<TaskResult['outcome'], number> = {
    green: 0,
    red: 0,
    refused: 0,
    incomplete: 0,
    proven: 0,
    unreached: 0,
  };
  let done = 0;
  let notRecorded = 0;
  const tally = () =>
    Object.entries(counts)
      .filter(([outcome, count]) => outcome !== 'refused' || count > 0)
      .map(([outcome, count]) => `${outcome} ${count}`)
      .join(', ') + (notRecorded ? `, not recorded ${notRecorded}` : '');
  let failed = false;
  let logFailed = false;
  const processes = new RunProcesses();
  const pool = new BlobPool();
  const providers = new Providers(
    async (command, stopping, name, environment) => {
      const start = new Date();
      const result = await processes.execute(
        command,
        process.cwd(),
        environment?.env ?? process.env,
        stopping,
        stopping
          ? undefined
          : {
              project: selected.project,
              kind: 'providers',
              task: name,
              live: jobs === 1,
            },
      );
      const end = new Date();
      if (!stopping) {
        refresh();
      }
      const problem = result.code === 0 && !result.signal ? environment?.accept() : undefined;
      const ready = result.code === 0 && !result.signal && !problem;
      const outcome = ready
        ? 'ready'
        : processes.cancelled || result.signal
          ? 'incomplete'
          : 'failed';
      const log =
        result.capture?.finish(
          outcome === 'ready' ? 'green' : outcome === 'failed' ? 'red' : 'incomplete',
        ) ?? {};
      if (log.error) logFailed = true;
      const phase = stopping ? `stop ${ready ? 'done' : 'failed'}` : `start ${outcome}`;
      const seconds = ((end.getTime() - start.getTime()) / 1000).toFixed(1);
      console.log(
        `provider '${name}' ${phase} ${seconds}s, ${start.toISOString()}..${end.toISOString()}`,
      );
      return { ready, code: result.code, problem, ...log };
    },
    (message) => {
      failed = true;
      summary.push(message);
    },
    () => selected.tasks.values(),
    selected.providers,
  );
  const providerMismatches = new Map<string, string>();
  let cpu: HostCpu | undefined;
  try {
    if (jobs > 1) cpu = new HostCpu(capacity);
    console.log(`run: ${ids.length} tasks, jobs ${jobs}`);
    const preview = new Map<string, string>();
    const initial = selected;
    const missing = new Map<string, string[]>();
    for (const id of ids) {
      const task = initial.tasks.get(id);
      if (!task) throw new Error(`undeclared task '${id}'`);
      const inspection = inspectTaskLinks(task, initial.tree, initial.dirty);
      const row = await decide(
        id,
        task,
        initial.tree,
        initial.dirty,
        initial.declaration,
        initial.project,
        store,
        inspection,
        fresh,
        since,
        rerunReason,
      );
      cpu?.check();
      preview.set(id, renderDecision(row));
      console.log(renderDecision(row));
      if (!fresh && row.state === 'RUN' && !task.needs?.length) {
        for (const path of inspection.missing) {
          const tasks = missing.get(path) ?? [];
          tasks.push(id);
          missing.set(path, tasks);
        }
      }
    }
    if (missing.size)
      throw new Error(
        [...missing]
          .map(
            ([path, tasks]) =>
              `link '${path}' is missing or dangling; needed by ${tasks.join(', ')}`,
          )
          .join('\n'),
      );
    if (initial.dirty.length) {
      const refusals = ids.flatMap((id) => {
        const task = initial.tasks.get(id);
        if (!task) throw new Error(`undeclared task '${id}'`);
        const reason = initial.declaration
          ? `dirty declaration '${initial.declaration}'`
          : key(id, task, initial.tree).key !== undefined
            ? key(id, task, initial.tree, initial.dirty).reason
            : undefined;
        return reason ? [reason] : [];
      });
      if (refusals.length)
        console.log(
          `warning: ${refusals.length} ${refusals.length === 1 ? 'task cannot' : 'tasks cannot'} publish: ${refusals[0]}`,
        );
    }
    const today = localDay(new Date());
    const prices = pricesFor((await store.history(initial.project, today, today)).results);
    const longest = Math.max(0, ...prices.values());
    const unfinished = new Set(ids);
    const startProvider: Providers['start'] = (name, declaration, slot) => {
      if (staged && !providers.attemptedInstance(name, slot)) {
        for (const dependent of unfinished) {
          const task = selected.tasks.get(dependent);
          if (!task?.needs?.includes(name)) continue;
          const mismatch = providerMismatch(task, selected.tree);
          if (mismatch && !providerMismatches.has(dependent))
            providerMismatches.set(dependent, mismatch);
        }
      }
      return providers.start(name, declaration, slot);
    };
    const runningNeeds = new Map<string, Set<string>>();
    const summaries: string[][] = [];
    const pending = ids.map((id, index) => ({ index, id, lane: initial.tasks.get(id)?.lane }));
    const active = new Map<
      number,
      {
        lane?: string;
        done: Promise<void>;
        ownsJob: boolean;
        resume?: () => void;
      }
    >();
    const jobCount = () => [...active.values()].filter((entry) => entry.ownsJob).length;
    let wake = () => {};
    let changed: Promise<void>;
    const notify = () => wake();
    let fatal: { error: unknown } | undefined;
    async function execute(index: number, id: string, lane?: string) {
      const taskSummary: string[] = [];
      summaries[index] = taskSummary;
      try {
        const result = await runTask(id, {
          pool,
          lanes,
          lane,
          view: () => selected,
          refresh,
          skipped: (id) => skipped.push(id),
          fresh,
          strictInputs,
          since,
          rerunReason,
          live: jobs === 1,
          logFailed: () => {
            logFailed = true;
          },
          staged,
          parent,
          startProvider,
          store,
          summary: jobs === 1 ? summary : taskSummary,
          preview,
          providerMismatches,
          processes,
          providers,
          suspend: () => {
            if (jobs === 1) return;
            const entry = active.get(index);
            if (!entry) throw new Error(`missing active task '${id}'`);
            entry.ownsJob = false;
            notify();
          },
          resume: async () => {
            const entry = active.get(index);
            if (!entry) throw new Error(`missing active task '${id}'`);
            if (entry.ownsJob) return;
            await new Promise<void>((resolve) => {
              entry.resume = resolve;
              notify();
            });
          },
          retain: (needs) => {
            const retained = runningNeeds.get(id) ?? new Set<string>();
            for (const name of needs) retained.add(name);
            runningNeeds.set(id, retained);
          },
          fail: () => {
            failed = true;
          },
        });
        if (result) {
          if (result.gaps?.length) gaps.set(id, result.gaps);
          counts[result.outcome]++;
          if (result.outcome !== 'incomplete') done++;
          if (result.notRecorded) notRecorded++;
          if (!result.quiet)
            console.log(`progress: ${done}/${ids.length} done; ${tally()}; task ${id}`);
        }
        unfinished.delete(id);
        runningNeeds.delete(id);
        if (processes.aborted) return;
        const view = selected;
        await providers.stopExcept(
          new Set(
            [...unfinished].flatMap((later) => [
              ...(runningNeeds.get(later) ?? view.tasks.get(later)?.needs ?? []),
            ]),
          ),
        );
      } catch (error) {
        fatal ??= { error };
        processes.abort();
      }
    }
    let starting: Promise<void> | undefined;
    while (pending.length || active.size || starting) {
      changed = new Promise<void>((resolve) => {
        wake = resolve;
      });
      try {
        cpu?.check();
        processes.memory.check();
      } catch (error) {
        fatal ??= { error };
        processes.abort();
      }
      for (const [, entry] of [...active].sort(([a], [b]) => a - b)) {
        if (!entry.resume) continue;
        if (jobCount() >= jobs && !processes.cancelled) break;
        entry.ownsJob = true;
        const resume = entry.resume;
        entry.resume = undefined;
        resume();
      }
      let gated = false;
      const excluded = new Set<string>();
      try {
        while (
          pending.length &&
          jobCount() < jobs &&
          !processes.aborted &&
          !(processes.interrupted && !providers.live())
        ) {
          const next = admission(
            pending,
            [...active.values()],
            jobs,
            lanes,
            prices,
            longest,
            excluded,
          );
          if (next < 0) break;
          const candidate = pending[next] as (typeof pending)[number];
          const proven = preview.get(candidate.id)?.startsWith('PROVEN ');
          if (!proven && cpu && !cpu.permits(active.size)) {
            cpu.reportHold(candidate.id, active.size);
            gated = true;
            break;
          }
          if (
            jobs > 1 &&
            !processes.cancelled &&
            candidate.lane !== undefined &&
            candidate.lane !== 'solo' &&
            !lanes.exhausted(candidate.lane) &&
            preview.get(candidate.id)?.startsWith('RUN ')
          ) {
            const task = selected.tasks.get(candidate.id);
            if (!task) throw new Error(`undeclared task '${candidate.id}'`);
            const waiting = task.needs?.find(
              (name) => providers.lane(name) === undefined && !providers.settled(name),
            );
            if (waiting !== undefined) {
              excluded.add(candidate.id);
              if (!starting && !providers.startingUnlaned()) {
                const provider = selected.providers.get(waiting);
                if (!provider) throw new Error(`unknown provider '${waiting}'`);
                cpu?.admitted();
                starting = startProvider(waiting, provider)
                  .then(
                    () => {},
                    (error) => {
                      fatal ??= { error };
                      processes.abort();
                    },
                  )
                  .finally(() => {
                    starting = undefined;
                    notify();
                  });
              }
              continue;
            }
          }
          const entry = pending.splice(next, 1)[0] as (typeof pending)[number];
          if (!proven) cpu?.admitted();
          const running = { lane: entry.lane, ownsJob: true, done: Promise.resolve() };
          active.set(entry.index, running);
          running.done = execute(entry.index, entry.id, entry.lane).finally(() => {
            active.delete(entry.index);
            notify();
          });
        }
      } catch (error) {
        fatal ??= { error };
        processes.abort();
      }
      if (!active.size && !starting) break;
      await Promise.race([
        changed,
        ...(starting ? [starting] : []),
        ...[...active.values()].map((entry) => entry.done),
        ...(gated && cpu ? [cpu.next] : []),
        ...(cpu && !fatal ? [cpu.failure] : []),
        ...(!fatal ? [processes.memory.failure] : []),
      ]);
    }
    if (jobs > 1) summary.push(...summaries.flat());
    cpu?.close();
    if (fatal) throw fatal.error;
    cpu?.check();
    processes.memory.check();
    await store.skip(initial.project, skipped);
    await providers.stopExcept(new Set());
    const failures = providers.failures();
    if (failures.length) failed = true;
    console.log(
      [
        ...summary,
        ...failures,
        `summary: ${tally()}`,
        ...ids
          .filter((id) => gaps.has(id))
          .map((id) => `declaration gap ${id}: ${gaps.get(id)?.join(', ')}`),
      ].join('\n'),
    );
    return processes.interrupted
      ? processes.interrupted === 'SIGHUP'
        ? 129
        : processes.interrupted === 'SIGINT'
          ? 130
          : 143
      : logFailed
        ? 2
        : failed
          ? 1
          : 0;
  } catch (error) {
    try {
      await providers.stopExcept(new Set());
      console.log([...summary, ...providers.failures()].join('\n'));
      await store.close();
    } catch {
      /* Preserve the command failure. */
    }
    throw error;
  } finally {
    cpu?.close();
    try {
      await store.close();
    } finally {
      await pool.close();
      processes.close();
    }
  }
}
