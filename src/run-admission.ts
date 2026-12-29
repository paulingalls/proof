import { type Admissions, admission } from './admission';
import type { ContainerMemory } from './container-memory';
import type { CoreBudget, RunPriority } from './core-budget';
import type { Lanes } from './lanes';
import type { currentTree } from './plan';
import type { Providers } from './providers';
import type { RunProcesses } from './run-process';
import type { TaskResult } from './run-task';
import { startPrice } from './task-prices';

type Candidate = { index: number; id: string; lane?: string };

export type Observation =
  | { id: string; state: 'ready' | 'remote' }
  | { id: string; state: 'done'; result: TaskResult };

export interface ClaimSource {
  observe?: () => Promise<Observation[]>;
  worker?: boolean;
  exclusive?: () => string | undefined;
  refresh?: (
    ids: string[],
    reconsider: boolean,
  ) => Promise<{ open: string[]; yielded: boolean } | { unavailable: string }>;
  priority?: (id: string) => RunPriority;
  draining?: () => boolean;
  posted?: (id: string) => boolean;
  claim(
    id: string,
  ): Promise<
    | { state: 'local' }
    | { state: 'claimed'; rerunReason?: string }
    | { state: 'taken' }
    | { state: 'unavailable'; message: string }
  >;
}

export async function dispatch({
  pending,
  admissions,
  budget,
  containers,
  lanes,
  prices,
  longest,
  preview,
  providers,
  processes,
  view,
  execute,
  fail,
  failed,
  source,
  offline,
  dropped,
  remoteCompleted,
  demandChanged,
}: {
  pending: Candidate[];
  admissions: Admissions;
  budget: CoreBudget;
  containers: ContainerMemory;
  lanes: Lanes;
  prices: Map<string, number>;
  longest: number;
  preview: Map<string, string>;
  providers: Providers;
  processes: RunProcesses;
  view: () => ReturnType<typeof currentTree>;
  execute: (
    index: number,
    id: string,
    lane: string | undefined,
    rerunReason: string | undefined,
    allocation: ReturnType<Lanes['allocate']>,
  ) => Promise<void>;
  source?: ClaimSource;
  offline: () => boolean;
  dropped: (id: string) => void;
  remoteCompleted?: (id: string, result: TaskResult) => void;
  demandChanged?: (remote: Set<string>) => void;
  fail: (error: unknown) => void;
  failed: () => boolean;
}) {
  const { active, jobs, notify } = admissions;
  const jobCount = () => admissions.count();
  const startRoom = (id: string, { slot, exhausted }: ReturnType<Lanes['allocate']>) => {
    if (exhausted) return 0;
    const needs = view().tasks.get(id)?.needs ?? [];
    return startPrice(
      needs.filter((name) => !providers.attemptedInstance(name, slot)),
      view().providers,
    );
  };
  const watched = new Map<string, Candidate>();
  let soloReportedAt = -Infinity;
  let refreshedAt = -Infinity;
  let shortestReported = false;
  while (pending.length || active.size || watched.size) {
    let held = false;
    try {
      admissions.listen();
      budget.pass();
      // Kept between an own run's solo tasks. A worker drops it, or two could hold each other's next.
      if (
        ![...active.values(), ...(source?.worker ? [] : pending)].some(
          ({ lane }) => lane === 'solo',
        )
      )
        budget.solo(false);
    } catch (error) {
      fail(error);
    }
    // Apart from the ledger writes above: while those fail, an aborted run must still end here.
    try {
      if (processes.cancelled) watched.clear();
      else if (source?.observe) {
        for (const event of await source.observe()) {
          const at = pending.findIndex(({ id }) => id === event.id);
          const candidate = at < 0 ? watched.get(event.id) : pending[at];
          if (!candidate) continue;
          if (event.state === 'remote') {
            if (at >= 0) pending.splice(at, 1);
            watched.set(event.id, candidate);
          } else {
            watched.delete(event.id);
            if (event.state === 'done') {
              if (at >= 0) pending.splice(at, 1);
              remoteCompleted?.(event.id, event.result);
            } else if (at < 0) pending.push(candidate);
          }
        }
        demandChanged?.(new Set(watched.keys()));
      }
      held = admissions.resumeReady(
        processes.cancelled,
        (id, slot) => startRoom(id, { slot }),
        source?.priority,
      );
      // Last: its error stays, and would keep the lines above from ending an aborted run.
      processes.memory.check();
    } catch (error) {
      fail(error);
    }
    // This run's store never reconnects, so a job claimed now could not publish. The source
    // lists what is left again for a run with a new connection.
    if (source?.worker && (offline() || source.draining?.()))
      for (const { id } of pending.splice(0)) dropped(id);
    let gated = false;
    const excluded = new Set<string>();
    try {
      if (source?.refresh && pending.length && performance.now() - refreshedAt >= 250) {
        const idle = !active.size;
        let reconsider = false;
        if (idle && !source.exclusive?.()) {
          const usage = budget.placement();
          const containerRoom = containers.fitting(pending.map(({ id }) => id));
          reconsider = !pending.some(({ id, lane }) => {
            const allocation = lanes.allocate(lane);
            lanes.release(lane, allocation.slot);
            return budget.fits(id, usage, startRoom(id, allocation)) && containerRoom.has(id);
          });
        }
        const current = await source.refresh(
          pending.map(({ id }) => id),
          reconsider,
        );
        refreshedAt = performance.now();
        if ('unavailable' in current) {
          console.error(`claim unavailable; this run claims no more jobs: ${current.unavailable}`);
          for (const { id } of pending.splice(0)) dropped(id);
        } else {
          const open = new Set(current.open);
          for (let at = pending.length - 1; at >= 0; at--) {
            const entry = pending[at] as Candidate;
            if (current.yielded || source.draining?.() || !open.has(entry.id)) {
              pending.splice(at, 1);
              dropped(entry.id);
            }
          }
        }
      }
      const overloaded = budget.overloaded();
      while (
        pending.length &&
        jobCount() < jobs &&
        !processes.aborted &&
        !(source?.worker && processes.cancelled) &&
        !(processes.interrupted && !providers.live())
      ) {
        const exclusive = source?.exclusive?.();
        const eligible = exclusive ? pending.filter(({ id }) => id === exclusive) : pending;
        const normal = eligible.filter(({ id }) => source?.priority?.(id) !== 'background');
        const preferred = admission(
          normal,
          [...active.values()],
          jobs,
          lanes,
          prices,
          longest,
          excluded,
          overloaded,
        );
        const next =
          preferred < 0
            ? ((at) => (at < 0 ? -1 : pending.indexOf(eligible[at] as Candidate)))(
                admission(
                  eligible,
                  [...active.values()],
                  jobs,
                  lanes,
                  prices,
                  longest,
                  excluded,
                  overloaded,
                ),
              )
            : pending.indexOf(normal[preferred] as Candidate);
        if (next < 0) break;
        const candidate = pending[next] as (typeof pending)[number];
        const needs = view().tasks.get(candidate.id)?.needs ?? [];
        const allocation = lanes.allocate(candidate.lane);
        let dispatched = false;
        try {
          const minimum = startRoom(candidate.id, allocation);
          const proven = preview.get(candidate.id)?.startsWith('PROVEN ');
          if (
            !proven &&
            !processes.cancelled &&
            needs.some(
              (name) =>
                !providers.settled(name, allocation.slot) &&
                (providers.attemptedInstance(name, allocation.slot) ||
                  [...active.values()].some(
                    (entry) =>
                      (providers.lane(name) === undefined || entry.slot === allocation.slot) &&
                      view().tasks.get(entry.id)?.needs?.includes(name),
                  )),
            )
          ) {
            excluded.add(candidate.id);
            continue;
          }
          if (!proven && !processes.cancelled) {
            const soloElsewhere = source?.worker === true && budget.soloElsewhere();
            let room = !soloElsewhere;
            // Asked before memory is reserved: an overloaded host can hold a task for minutes. The
            // claim is kept, since giving it back would cost the run its place in line.
            if (room && containers.declares(candidate.id) && overloaded)
              room = budget.claim(candidate.id, source?.priority?.(candidate.id), minimum);
            if (soloElsewhere && performance.now() - soloReportedAt >= 60_000) {
              console.log('work: no room; a solo task is running on this host');
              soloReportedAt = performance.now();
            }
            const memoryRefused =
              room &&
              !containers.admit(
                candidate.id,
                {
                  waiting: pending
                    .map(({ id }) => id)
                    .filter((id) => preview.get(id)?.startsWith('RUN ')),
                  active: [...active.values()].map(({ id }) => id),
                },
                source?.priority?.(candidate.id),
                exclusive === candidate.id,
              );
            if (!room || memoryRefused) {
              gated = true;
              excluded.add(candidate.id);
              budget.release(candidate.id);
              // The run holding the memory may be waiting for this host's solo turn.
              if (!active.size) budget.solo(false);
              // Memory kept for jobs that cannot start would hold up the run they wait for.
              if (source?.worker && !active.size && containers.holding && memoryRefused) {
                for (const { id } of pending.splice(0)) dropped(id);
                break;
              }
              continue;
            }
          }
          if (
            !proven &&
            !processes.cancelled &&
            !budget.claim(candidate.id, source?.priority?.(candidate.id), minimum)
          ) {
            gated = true;
            excluded.add(candidate.id);
            continue;
          }
          if (!proven && !processes.cancelled && candidate.lane === 'solo') budget.solo(true);
          const entry = candidate;
          const running = {
            id: entry.id,
            lane: entry.lane,
            ownsJob: true,
            slot: allocation.slot,
            done: Promise.resolve(),
          };
          active.set(entry.index, running);
          let rerunReason: string | undefined;
          if (source && !processes.cancelled) {
            try {
              const claim = await source.claim(entry.id);
              if (claim.state === 'unavailable') {
                console.error(`claim unavailable; this run claims no more jobs: ${claim.message}`);
                budget.release(entry.id);
                active.delete(entry.index);
                for (const { id } of pending.splice(0)) dropped(id);
                break;
              }
              if (processes.cancelled && !source.worker) {
                budget.release(entry.id);
                active.delete(entry.index);
                break;
              }
              if (claim.state === 'taken' || processes.cancelled) {
                budget.release(entry.id);
                active.delete(entry.index);
                pending.splice(next, 1);
                if (source.observe && !processes.cancelled) {
                  watched.set(entry.id, entry);
                  demandChanged?.(new Set(watched.keys()));
                } else dropped(entry.id);
                continue;
              }
              if (claim.state === 'claimed') rerunReason = claim.rerunReason;
            } catch (error) {
              budget.release(entry.id);
              active.delete(entry.index);
              throw error;
            }
          }
          pending.splice(next, 1);
          if (!proven) containers.started(entry.id);
          if (
            !proven &&
            !processes.cancelled &&
            overloaded &&
            entry.lane !== 'solo' &&
            !shortestReported
          ) {
            console.log(
              `admission: overloaded host; shortest eligible task first (unknown last): ${entry.id}`,
            );
            shortestReported = true;
          }
          running.done = execute(
            entry.index,
            entry.id,
            entry.lane,
            rerunReason,
            allocation,
          ).finally(() => {
            active.delete(entry.index);
            notify();
          });
          dispatched = true;
        } finally {
          if (!dispatched) lanes.release(candidate.lane, allocation.slot);
        }
      }
    } catch (error) {
      fail(error);
    }
    if (!active.size && !gated && !watched.size) break;
    // Nothing notifies this loop when another run releases its claim or a remote job changes,
    // so only a held task, an aborted run that must still wake its waiters, or an offered run
    // polls; a timer left pending would also keep a finished run alive until it fired.
    let poll: ReturnType<typeof setTimeout> | undefined;
    const polled =
      gated || held || failed() || source?.observe
        ? new Promise<void>((wake) => {
            poll = setTimeout(wake, 100);
          })
        : undefined;
    await Promise.race([
      admissions.changed,
      ...[...active.values()].map((entry) => entry.done),
      ...(polled ? [polled] : []),
      ...(!failed() ? [processes.memory.failure] : []),
    ]);
    clearTimeout(poll);
  }
}
