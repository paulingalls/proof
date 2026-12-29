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
  remoteCompleted?: (id: string, result: TaskResult) => Promise<void>;
  demandChanged?: (remote: Set<string>) => Promise<void>;
  fail: (error: unknown) => void;
  failed: () => boolean;
}) {
  const { active, jobs, notify } = admissions;
  const jobCount = () => admissions.count();
  const sharing = (id: string) => source?.worker || source?.posted?.(id);
  const startNeed = (id: string, { slot, exhausted }: ReturnType<Lanes['allocate']>) => {
    if (exhausted) return 0;
    const needs = view().tasks.get(id)?.needs ?? [];
    return startPrice(
      needs.filter((name) => !providers.attemptedInstance(name, slot)),
      view().providers,
    );
  };
  /** The start room a shared job needs before it is claimed: held, no other host could take it. */
  const startRoom = (id: string, allocation: ReturnType<Lanes['allocate']>) =>
    sharing(id) ? startNeed(id, allocation) : 0;
  let starting: Promise<void> | undefined;
  const watched = new Map<string, Candidate>();
  let soloReportedAt = -Infinity;
  let refreshedAt = -Infinity;
  let shortestReported = false;
  while (pending.length || active.size || starting || watched.size) {
    admissions.listen();
    budget.pass();
    // Kept between an own run's solo tasks. A worker drops it, or two could hold each other's next.
    if (
      ![...active.values(), ...(source?.worker ? [] : pending)].some(({ lane }) => lane === 'solo')
    )
      budget.solo(false);
    let held = false;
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
              await remoteCompleted?.(event.id, event.result);
            } else if (at < 0) pending.push(candidate);
          }
        }
        await demandChanged?.(new Set(watched.keys()));
      }
      processes.memory.check();
      held = admissions.resumeReady(processes.cancelled, source?.priority);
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
        const idle = !active.size && !starting;
        let reconsider = false;
        if (idle && !source.exclusive?.()) {
          const usage = budget.placement();
          const containerRoom = containers.fitting(pending.map(({ id }) => id));
          reconsider = !pending.some(
            ({ id, lane }) =>
              budget.fits(id, usage, startRoom(id, lanes.next(lane))) && containerRoom.has(id),
          );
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
        // This run's small tasks would otherwise take each core as it frees, and the start would never
        // see enough at once. A task whose provider is up goes ahead: idle, that provider earns nothing.
        const startHeld = pending.find(({ id }) => sharing(id) && budget.heldForStart(id))?.id;
        // A task hashes its inputs before it asks for its start, and again before it asks for its
        // cores once its providers are up. Other passes run meanwhile.
        const promised = new Map<string, number>();
        for (const { id, allocation, ownsJob, resume } of active.values()) {
          const needs = view().tasks.get(id)?.needs ?? [];
          const up = needs.every((name) => providers.settled(name, allocation.slot));
          const start = startNeed(id, allocation) - (budget.owns(id) ? budget.priceOf(id) : 0);
          if (start > 0) promised.set(`${needs} ${allocation.slot}`, start);
          else if (up && !ownsJob && !resume) promised.set(id, budget.priceOf(id));
        }
        const due = promised.values().reduce((total, cores) => total + cores, 0);
        const waiting = admissions.startsWaiting || startHeld !== undefined;
        if ((waiting || due) && !processes.cancelled) {
          const fitsBeside = budget.beside(due);
          for (const { id, lane } of pending) {
            const needs = view().tasks.get(id)?.needs ?? [];
            const next = lanes.next(lane);
            const ready = needs.length > 0 && needs.every((name) => providers.up(name, next.slot));
            if (id === startHeld || ready || preview.get(id)?.startsWith('PROVEN ')) continue;
            if (!waiting && fitsBeside(id, startNeed(id, next))) continue;
            excluded.add(id);
            gated = true;
          }
        }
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
        const shared = sharing(candidate.id);
        const needs = view().tasks.get(candidate.id)?.needs ?? [];
        const allocation = lanes.allocate(candidate.lane);
        let dispatched = false;
        try {
          const minimum = startRoom(candidate.id, allocation);
          const proven = preview.get(candidate.id)?.startsWith('PROVEN ');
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
            if (
              !room ||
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
              )
            ) {
              gated = true;
              excluded.add(candidate.id);
              // A refusal by the budget left nothing to give back, and its reason must stand.
              if (room) budget.release(candidate.id);
              // The run holding the memory may be waiting for this host's solo turn.
              if (!active.size) budget.solo(false);
              // Memory kept for jobs that cannot start would hold up the run they wait for.
              if (source?.worker && !exclusive && !active.size && containers.holding) {
                for (const { id } of pending.splice(0)) dropped(id);
                break;
              }
              continue;
            }
          }
          if (shared) {
            const sharedStartup = needs.some(
              (name) =>
                providers.lane(name) === undefined &&
                !providers.settled(name) &&
                // An admitted dependent may still be deciding, before its provider attempt exists.
                (providers.attemptedInstance(name) ||
                  [...active.values()].some((entry) =>
                    view().tasks.get(entry.id)?.needs?.includes(name),
                  )),
            );
            if (sharedStartup) {
              excluded.add(candidate.id);
              budget.release(candidate.id);
              continue;
            }
          }
          if (
            !shared &&
            jobs > 1 &&
            !processes.cancelled &&
            candidate.lane !== undefined &&
            candidate.lane !== 'solo' &&
            !lanes.exhausted(candidate.lane) &&
            preview.get(candidate.id)?.startsWith('RUN ')
          ) {
            const task = view().tasks.get(candidate.id);
            if (!task) throw new Error(`undeclared task '${candidate.id}'`);
            const waiting = task.needs?.find(
              (name) => providers.lane(name) === undefined && !providers.settled(name),
            );
            if (waiting !== undefined) {
              excluded.add(candidate.id);
              const start = !starting && !providers.startingUnlaned();
              // A provider starts only when its task could, or services boot into a full host. The
              // claim is given back at once: a start holds only its own `start-cores`.
              if (start && !budget.claim(candidate.id, source?.priority?.(candidate.id))) {
                gated = true;
                continue;
              }
              budget.release(candidate.id);
              if (start) {
                const provider = view().providers.get(waiting);
                if (!provider) throw new Error(`unknown provider '${waiting}'`);
                starting = startProvider(waiting, provider)
                  .then(
                    () => {},
                    (error) => {
                      fail(error);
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
            allocation,
            ownsJob: true,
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
                  await demandChanged?.(new Set(watched.keys()));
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
    try {
      if (admissions.resumeStarts(processes.cancelled, source?.priority)) held = true;
    } catch (error) {
      fail(error);
    }
    if (!active.size && !starting && !gated && !watched.size) break;
    // Nothing notifies this loop when another run releases its claim or a remote job changes,
    // so only a held task or an offered run polls; a timer left pending would also keep a
    // finished run alive until it fired.
    let poll: ReturnType<typeof setTimeout> | undefined;
    const polled =
      gated || held || source?.observe
        ? new Promise<void>((wake) => {
            poll = setTimeout(wake, 100);
          })
        : undefined;
    await Promise.race([
      admissions.changed,
      ...(starting ? [starting] : []),
      ...[...active.values()].map((entry) => entry.done),
      ...(polled ? [polled] : []),
      ...(!failed() ? [processes.memory.failure] : []),
    ]);
    clearTimeout(poll);
  }
}
