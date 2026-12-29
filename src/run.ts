import { Admissions } from './admission';
import { BlobPool } from './blob-pool';
import { ContainerMemory } from './container-memory';
import { CoreBudget } from './core-budget';
import { declarations, selectTasks } from './declarations';
import { RefTree, resolveRef } from './git';
import { hostBusySeconds } from './host-load';
import { hostCapacity } from './host-room';
import { key } from './key';
import { Lanes } from './lanes';
import { prepareOffer } from './offer';
import { currentTree, decide, linkInspector, renderDecision, Since } from './plan';
import { providerMismatch } from './provider-inputs';
import { recoverProviders } from './provider-records';
import { Providers } from './providers';
import { type ClaimSource, dispatch } from './run-admission';
import { runOptions, validateTarget } from './run-options';
import { RunProcesses } from './run-process';
import { runTask, type TaskResult } from './run-task';
import { localDay, Store } from './store';
import { pricesFor } from './timing';

export { runUsage } from './run-options';

export async function run(args: string[]) {
  return executeRun(runOptions(args));
}

export async function executeRun({
  priority,
  offer,
  strictInputs,
  mode,
  sinceRef,
  rerunReason,
  jobs,
  set,
  requested,
  target,
  forcedTasks,
  rerunReasons,
  expectedKeys,
  completed,
  source,
}: ReturnType<typeof runOptions> & {
  forcedTasks?: Map<string, string>;
  rerunReasons?: Map<string, string>;
  expectedKeys?: Map<string, string>;
  completed?: (id: string, result: TaskResult) => void | Promise<void>;
  source?: ClaimSource;
}) {
  const capacity = hostCapacity();
  const fresh = mode === '--fresh';
  const remoteTarget = target !== undefined && target !== process.platform;
  const forceReason = (id: string) => {
    const platform = target ?? forcedTasks?.get(id);
    return fresh
      ? 'fresh execution requested'
      : platform
        ? `execution on ${platform} requested`
        : undefined;
  };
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
  const roster = selectTasks(selected.tasks, set, requested);
  validateTarget(roster, target);
  const ids = [...roster.keys()];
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
    declined: 0,
  };
  let done = 0;
  let notRecorded = 0;
  const tally = () =>
    Object.entries(counts)
      .filter(([outcome, count]) => !['refused', 'declined'].includes(outcome) || count > 0)
      .map(([outcome, count]) => `${outcome} ${count}`)
      .join(', ') + (notRecorded ? `, not recorded ${notRecorded}` : '');
  let failed = false;
  let logFailed = false;
  let offering: Awaited<ReturnType<typeof prepareOffer>>;
  let budget: CoreBudget | undefined;
  let reservation: ContainerMemory | undefined;
  const processes = new RunProcesses((id, pid) => {
    if (!budget) throw new Error('core budget is not open');
    budget.bind(id, pid);
  });
  let admitStart: ConstructorParameters<typeof Providers>[4] | undefined;
  const pool = new BlobPool();
  const providers = new Providers(
    async (command, stopping, name, limit, environment) => {
      const start = new Date();
      const busy = hostBusySeconds();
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
        limit,
      );
      const end = new Date();
      if (!stopping) {
        refresh();
      }
      let problem = result.code === 0 && !result.signal ? environment?.accept() : undefined;
      if (result.budgetKilled === 'timeout') problem = `killed at budget after ${limit} seconds`;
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
      // A simulator runs outside the start command's process tree, so only the host's use shows it.
      const elapsed = Math.max(0.001, (end.getTime() - start.getTime()) / 1000);
      const use =
        stopping || result.cpuSeconds === undefined
          ? ''
          : `; cores ${(result.cpuSeconds / elapsed).toFixed(1)}, host ${((hostBusySeconds() - busy) / elapsed).toFixed(1)}`;
      console.log(
        `provider '${name}' ${phase} ${seconds}s, ${start.toISOString()}..${end.toISOString()}${use}`,
      );
      return { ready, code: result.code, problem, ...log };
    },
    (message) => {
      failed = true;
      summary.push(message);
    },
    () => selected.tasks.values(),
    selected.providers,
    (...start) => (admitStart ? admitStart(...start) : Promise.resolve(() => {})),
  );
  const providerMismatches = new Map<string, string>();
  try {
    if (!remoteTarget) {
      await recoverProviders(processes, selected.project, process.cwd());
      budget = new CoreBudget(capacity, priority);
    }
    console.log(
      `run: ${ids.length} tasks, jobs ${jobs}${priority === 'normal' ? '' : `; priority ${priority}`}`,
    );
    const preview = new Map<string, string>();
    const decisions = new Map<string, Awaited<ReturnType<typeof decide>>>();
    const initial = selected;
    const missing = new Map<string, string[]>();
    const inspect = linkInspector(initial.tree, initial.dirty);
    const rows = await Promise.all(
      ids.map(async (id) => {
        const task = initial.tasks.get(id);
        if (!task) throw new Error(`undeclared task '${id}'`);
        const inspection = inspect(task);
        const row = await decide(
          id,
          task,
          initial.tree,
          initial.dirty,
          initial.declaration,
          initial.project,
          store,
          inspection,
          forceReason(id),
          since,
          rerunReasons?.get(id) ?? rerunReason,
        );
        return { id, task, inspection, row };
      }),
    );
    for (const { id, task, inspection, row } of rows) {
      decisions.set(id, row);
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
    if (remoteTarget || (offer && !target)) {
      offering = await prepareOffer(
        selected,
        decisions,
        store,
        refresh,
        () => processes.cancelled,
        fresh,
        priority === 'background' ? 'background' : 'normal',
        remoteTarget ? target : undefined,
      );
      source = offering?.source;
    }
    if (remoteTarget) {
      if (!offering) throw new Error('targeted run was not posted');
      const results = await offering.wait();
      for (const result of results.values()) counts[result.outcome]++;
      console.log(`summary: ${tally()}`);
      return processes.interrupted === 'SIGINT'
        ? 130
        : processes.interrupted === 'SIGHUP'
          ? 129
          : processes.interrupted
            ? 143
            : [...results.values()].some((result) => result.outcome !== 'green')
              ? 1
              : 0;
    }
    if (!budget) throw new Error('core budget is not open');
    const today = localDay(new Date());
    // Proven tasks too: an edit during the run can revise one to RUN, which then needs its price.
    const history = (await store.history(initial.project, today, today, { tasks: ids })).results;
    const prices = pricesFor(history);
    budget.history(history, initial.tasks, initial.providers);
    const heldSeconds = budget.heldSeconds.bind(budget);
    const longest = Math.max(0, ...prices.values());
    const unfinished = new Set(ids);
    let total = ids.length;
    const containers = new ContainerMemory(
      initial.project,
      () => selected,
      lanes,
      source?.worker === true,
      priority,
    );
    reservation = containers;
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
    const admissions = new Admissions(jobs, budget);
    const ledger = budget;
    admitStart = async (display, name, { startCores, memoryGb }) => {
      if (startCores === undefined) return () => {};
      const id = `provider '${display}'`;
      ledger.price(id, startCores, memoryGb ?? 0);
      await admissions.claimStart(
        id,
        [...unfinished].filter((task) => selected.tasks.get(task)?.needs?.includes(name)),
      );
      return () => ledger.release(id);
    };
    let remote = new Set<string>();
    const needsOf = (ids: string[]) =>
      new Set(
        ids.flatMap((id) => [...(runningNeeds.get(id) ?? selected.tasks.get(id)?.needs ?? [])]),
      );
    // Tasks on other hosts still count: one that comes back must not have lost its share.
    const settle = (finished: string[]) =>
      containers.settle(needsOf([...unfinished]), [...unfinished], remote, finished);
    let stopping = 0;
    const finishedTasks: string[] = [];
    async function stopProviders(finished?: string) {
      if (processes.aborted) return;
      if (finished !== undefined) finishedTasks.push(finished);
      stopping++;
      try {
        await providers.stopExcept(() => needsOf([...unfinished].filter((id) => !remote.has(id))));
      } finally {
        stopping--;
      }
      if (!stopping) settle(finishedTasks.splice(0));
    }
    async function complete(id: string, result: TaskResult) {
      if (result.gaps?.length) gaps.set(id, result.gaps);
      counts[result.outcome]++;
      if (result.outcome !== 'incomplete') done++;
      if (result.notRecorded) notRecorded++;
      if (!result.quiet) console.log(`progress: ${done}/${total} done; ${tally()}; task ${id}`);
      unfinished.delete(id);
      runningNeeds.delete(id);
      await stopProviders(id);
    }
    async function execute(
      index: number,
      id: string,
      lane: string | undefined,
      claimedReason: string | undefined,
      allocation: ReturnType<Lanes['allocate']>,
    ) {
      const taskSummary: string[] = [];
      summaries[index] = taskSummary;
      try {
        const result = await runTask(id, {
          pool,
          lanes,
          lane,
          allocation,
          view: () => selected,
          refresh,
          skipped: (id) => skipped.push(id),
          fresh,
          forceReason: forceReason(id),
          strictInputs,
          since,
          rerunReason: claimedReason ?? rerunReasons?.get(id) ?? rerunReason,
          expectedKey: expectedKeys?.get(id),
          decided: selected === initial ? decisions.get(id) : undefined,
          posted: source?.worker || source?.posted?.(id),
          live: jobs === 1,
          logFailed: () => {
            logFailed = true;
          },
          staged,
          parent,
          startProvider,
          heldSeconds: () => heldSeconds(id),
          store,
          summary: jobs === 1 ? summary : taskSummary,
          preview,
          providerMismatches,
          processes,
          providers,
          suspend: () => admissions.suspend(index),
          resume: () => admissions.resume(index),
          retain: (needs) => {
            const retained = runningNeeds.get(id) ?? new Set<string>();
            for (const name of needs) retained.add(name);
            runningNeeds.set(id, retained);
          },
          fail: () => {
            failed = true;
          },
        }).finally(() => budget?.release(id));
        if (result) {
          await completed?.(id, result);
          await offering?.completed(id, result);
          await complete(id, result);
        } else {
          unfinished.delete(id);
          runningNeeds.delete(id);
          await stopProviders(id);
        }
      } catch (error) {
        processes.abort(error);
      }
    }
    await dispatch({
      pending,
      source,
      remoteCompleted: (id, result) => {
        if (result.outcome !== 'green') {
          failed = true;
          summary.push(`${result.outcome} ${id}; ${result.ranElsewhere}`);
        }
        complete(id, result).catch((error) => processes.abort(error));
      },
      demandChanged: (ids) => {
        remote = ids;
        stopProviders().catch((error) => processes.abort(error));
      },
      offline: () => store.offline,
      dropped: (id) => {
        unfinished.delete(id);
        total--;
        stopProviders().catch((error) => processes.abort(error));
      },
      admissions,
      budget,
      containers,
      lanes,
      prices,
      longest,
      preview,
      providers,
      processes,
      view: () => selected,
      startProvider,
      execute,
      fail: (error) => {
        processes.abort(error);
      },
      failed: () => processes.aborted,
    });
    if (jobs > 1) summary.push(...summaries.flat());
    await providers.drain();
    if (processes.failure) throw processes.failure.error;
    processes.memory.check();
    await store.skip(initial.project, skipped);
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
    processes.abort(error);
    try {
      await providers.drain();
      console.log([...summary, ...providers.failures()].join('\n'));
    } catch {}
    throw error;
  } finally {
    try {
      await offering?.close();
    } finally {
      budget?.close();
      reservation?.close();
      try {
        await store.close();
      } finally {
        await pool.close();
        processes.close();
      }
    }
  }
}
