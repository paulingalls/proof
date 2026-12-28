import { type Admissions, admission } from './admission';
import type { CoreBudget } from './core-budget';
import { key } from './key';
import type { Lanes } from './lanes';
import type { currentTree } from './plan';
import type { Providers } from './providers';
import type { RunProcesses } from './run-process';

type Candidate = { index: number; id: string; lane?: string };

export async function dispatch({
  pending,
  admissions,
  budget,
  lanes,
  prices,
  longest,
  preview,
  providers,
  processes,
  view,
  expectedKeys,
  startProvider,
  execute,
  fail,
  failed,
}: {
  pending: Candidate[];
  admissions: Admissions;
  budget: CoreBudget;
  lanes: Lanes;
  prices: Map<string, number>;
  longest: number;
  preview: Map<string, string>;
  providers: Providers;
  processes: RunProcesses;
  view: () => ReturnType<typeof currentTree>;
  expectedKeys?: Map<string, string>;
  startProvider: Providers['start'];
  execute: (index: number, id: string, lane?: string) => Promise<void>;
  fail: (error: unknown) => void;
  failed: () => boolean;
}) {
  const { active, jobs, notify } = admissions;
  const jobCount = () => admissions.count();
  let starting: Promise<void> | undefined;
  while (pending.length || active.size || starting) {
    admissions.listen();
    let held = false;
    try {
      processes.memory.check();
      held = admissions.resumeReady(processes.cancelled);
    } catch (error) {
      fail(error);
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
        if (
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
          const expected = expectedKeys?.get(candidate.id);
          const matchesPosted =
            expected === undefined ||
            (!view().declaration &&
              key(candidate.id, task, view().tree, view().dirty).key === expected);
          if (waiting !== undefined && matchesPosted) {
            excluded.add(candidate.id);
            if (!starting && !providers.startingUnlaned()) {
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
        if (!proven && !processes.cancelled && !budget.claim(candidate.id)) {
          gated = true;
          excluded.add(candidate.id);
          continue;
        }
        const entry = pending.splice(next, 1)[0] as (typeof pending)[number];
        const running = {
          id: entry.id,
          lane: entry.lane,
          ownsJob: true,
          done: Promise.resolve(),
        };
        active.set(entry.index, running);
        running.done = execute(entry.index, entry.id, entry.lane).finally(() => {
          active.delete(entry.index);
          notify();
        });
      }
    } catch (error) {
      fail(error);
    }
    if (!active.size && !starting && !gated) break;
    // Nothing notifies this loop when another run releases its claim, so only a held task
    // polls; a timer left pending would also keep a finished run alive until it fired.
    let poll: ReturnType<typeof setTimeout> | undefined;
    const polled =
      gated || held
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
