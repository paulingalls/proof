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
  readyAt?: (id: string) => number;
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
  startProvider,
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
  startProvider: Providers['start'];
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
  const readyAt = Date.now();
  const startRoom = (id: string, { slot, exhausted }: ReturnType<Lanes['allocate']>) => {
    if (exhausted) return 0;
    const needs = view().tasks.get(id)?.needs ?? [];
    return startPrice(
      needs.filter((name) => !providers.attemptedInstance(name, slot)),
      view().providers,
    );
  };
  const zero = new Map<string, ReturnType<Lanes['allocate']>>();
  const starts = new Set<Promise<void>>();
  const watched = new Map<string, Candidate>();
  let refreshedAt = -Infinity;
  let shortestReported = false;
  while (pending.length || active.size || watched.size || starts.size) {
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
        budget.releaseSolo();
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
        source?.worker,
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
    for (const [id, allocation] of zero) {
      if (pending.some((entry) => entry.id === id)) continue;
      lanes.release(view().tasks.get(id)?.lane, allocation.slot);
      zero.delete(id);
    }
    let gated = false;
    const excluded = new Set<string>();
    try {
      if (source?.refresh && pending.length && performance.now() - refreshedAt >= 250) {
        const idle = !active.size && !starts.size;
        let reconsider = false;
        if (idle && !source.exclusive?.()) {
          const usage = budget.placement();
          const containerRoom = containers.fitting(pending.map(({ id }) => id));
          reconsider = !pending.some(({ id, lane }) => {
            const allocation = zero.get(id) ?? lanes.allocate(lane);
            if (!zero.has(id)) lanes.release(lane, allocation.slot);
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
      if (containers.pressure().length && !processes.cancelled) {
        const keep = (name: string, slot?: number) => {
          if (view().providers.get(name)?.containerGb === undefined || containers.used(name, slot))
            return true;
          const pressure = containers.pressure();
          return (
            !pressure.length ||
            pending.some(
              ({ id, lane }) =>
                preview.get(id)?.startsWith('RUN ') &&
                lane !== 'solo' &&
                ![...active.values()].some((entry) => entry.lane === 'solo') &&
                (lane === undefined || !lanes.exhausted(lane)) &&
                view().tasks.get(id)?.needs?.includes(name) &&
                (providers.lane(name) === undefined || lane === providers.lane(name)) &&
                containers.protects(
                  id,
                  slot,
                  pressure,
                  source?.readyAt?.(id) ?? readyAt,
                  source?.priority?.(id),
                ),
            )
          );
        };
        if (providers.canStop(keep)) {
          const stopping = providers
            .stopExcept(keep)
            .catch(fail)
            .finally(() => {
              starts.delete(stopping);
              notify();
            });
          starts.add(stopping);
        }
      }
      const overloaded = budget.overloaded();
      while (
        pending.length &&
        admissions.count() < jobs &&
        !processes.aborted &&
        !(source?.worker && processes.cancelled) &&
        !(processes.interrupted && !providers.live())
      ) {
        const exclusive = source?.exclusive?.();
        const eligible = pending.filter(
          ({ id }) =>
            (!exclusive || id === exclusive) &&
            !(
              zero.has(id) &&
              (view().tasks.get(id)?.needs ?? []).some(
                (name) =>
                  providers.attemptedInstance(name, zero.get(id)?.slot) &&
                  !providers.settled(name, zero.get(id)?.slot),
              )
            ),
        );
        const normal = eligible.filter(({ id }) => source?.priority?.(id) !== 'background');
        const occupied = [...active.values()].filter(
          (entry) => entry.startClaim !== false || entry.lane !== 'solo',
        );
        const choose = (candidates: Candidate[]) =>
          admission(candidates, occupied, jobs, lanes, prices, longest, excluded, overloaded);
        const preferred = choose(normal);
        const entry = preferred < 0 ? eligible[choose(eligible)] : normal[preferred];
        if (!entry) break;
        const next = pending.indexOf(entry);
        const needs = view().tasks.get(entry.id)?.needs ?? [];
        const allocation = zero.get(entry.id) ?? lanes.allocate(entry.lane);
        let dispatched = false;
        try {
          if (allocation.exhausted && entry.lane && !lanes.exhausted(entry.lane)) {
            excluded.add(entry.id);
            continue;
          }
          if (needs.some((name) => providers.stopping(name, allocation.slot))) {
            gated = true;
            excluded.add(entry.id);
            continue;
          }
          const minimum = startRoom(entry.id, allocation);
          const proven = preview.get(entry.id)?.startsWith('PROVEN ');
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
            excluded.add(entry.id);
            continue;
          }
          const waiting =
            !proven &&
            !processes.cancelled &&
            !allocation.exhausted &&
            needs.find(
              (name) =>
                view().providers.get(name)?.startCores === 0 &&
                !providers.attemptedInstance(name, allocation.slot),
            );
          if (waiting) {
            if (entry.lane === 'solo') budget.releaseSolo();
            zero.set(entry.id, allocation);
            const provider = view().providers.get(waiting);
            if (!provider) throw new Error(`unknown provider '${waiting}'`);
            const start = startProvider(waiting, provider, allocation.slot)
              .then(() => {}, fail)
              .finally(() => {
                starts.delete(start);
                notify();
              });
            starts.add(start);
            excluded.add(entry.id);
            continue;
          }
          if (!proven && !processes.cancelled) {
            const container = containers.request(
              entry.id,
              allocation.slot,
              source?.priority?.(entry.id),
              exclusive === entry.id,
            );
            if (
              container === false ||
              !budget.claim(entry.id, source?.priority?.(entry.id), minimum, {
                worker: source?.worker,
                solo: entry.lane === 'solo',
                container,
              })
            ) {
              gated = true;
              excluded.add(entry.id);
              continue;
            }
          }
          let rerunReason: string | undefined;
          if (source && !processes.cancelled) {
            const claim = await source.claim(entry.id);
            if (claim.state === 'unavailable') {
              console.error(`claim unavailable; this run claims no more jobs: ${claim.message}`);
              for (const { id } of pending.splice(0)) dropped(id);
              break;
            }
            if (processes.cancelled && !source.worker) {
              break;
            }
            if (claim.state === 'taken' || processes.cancelled) {
              pending.splice(next, 1);
              if (source.observe && !processes.cancelled) {
                watched.set(entry.id, entry);
                demandChanged?.(new Set(watched.keys()));
              } else dropped(entry.id);
              continue;
            }
            if (claim.state === 'claimed') rerunReason = claim.rerunReason;
          }
          pending.splice(next, 1);
          zero.delete(entry.id);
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
          const done = Promise.resolve()
            .then(() => execute(entry.index, entry.id, entry.lane, rerunReason, allocation))
            .finally(() => {
              active.delete(entry.index);
              notify();
            });
          active.set(entry.index, {
            id: entry.id,
            lane: entry.lane,
            ownsJob: true,
            slot: allocation.slot,
            done,
          });
          dispatched = true;
        } finally {
          if (!dispatched) {
            budget.release(entry.id);
            containers.release(entry.id);
            if (!active.size) budget.releaseSolo();
          }
          if (!dispatched && !zero.has(entry.id)) lanes.release(entry.lane, allocation.slot);
        }
      }
    } catch (error) {
      fail(error);
    }
    if (!active.size && !starts.size && !gated && !watched.size) break;
    // Nothing notifies this loop when another run releases its claim or a remote job changes,
    // so only a held task, an aborted run that must still wake its waiters, or an offered run
    // polls; a timer left pending would also keep a finished run alive until it fired.
    let poll: ReturnType<typeof setTimeout> | undefined;
    const polled =
      gated || held || active.size || starts.size || failed() || source?.observe
        ? new Promise<void>((wake) => {
            poll = setTimeout(wake, 100);
          })
        : undefined;
    await Promise.race([
      admissions.changed,
      ...starts,
      ...[...active.values()].map((entry) => entry.done),
      ...(polled ? [polled] : []),
      ...(!failed() ? [processes.memory.failure] : []),
    ]);
    clearTimeout(poll);
  }
  for (const [id, allocation] of zero) lanes.release(view().tasks.get(id)?.lane, allocation.slot);
}
