import { containerNeed } from './container-memory';
import { hostPeak, taskPrices } from './core-budget';
import type { Provider, Task } from './declarations';
import { localDay, type Store } from './store';
import { median } from './timing';

export type JobNeeds = {
  price?: number;
  class?: 'normal' | 'background';
  expected_seconds?: number | null;
  /** The measured peak and its providers' `memory-gb`: each accepting host adds the task's containers. */
  peak_gb?: number | null;
  task_container_gb?: number | null;
  container_gb?: number | null;
};

export async function jobNeeds(
  store: Store,
  project: string,
  ids: string[],
  tasks: Map<string, Task>,
  providers: Map<string, Provider>,
) {
  const today = localDay();
  const { results } = await store.history(project, today, today, { tasks: ids });
  const prices = taskPrices(results, tasks, providers);
  const history = Map.groupBy(results, (row) => row.task);
  return new Map(
    ids.map((id) => {
      const task = tasks.get(id);
      if (!task) throw new Error(`undeclared task '${id}'`);
      const rows = history.get(id) ?? [];
      const price = prices.get(id);
      if (price === undefined) throw new Error(`missing price for '${id}'`);
      return [
        id,
        {
          // A worker needs room to start the task's providers before it can run the task.
          price: Math.max(
            price,
            ...(task.needs ?? []).map((name) => providers.get(name)?.startCores ?? 0),
          ),
          expected_seconds: median(rows),
          peak_gb: hostPeak(rows, task, providers),
          task_container_gb: task.containerGb ?? null,
          container_gb: containerNeed(task, providers) ?? null,
        },
      ];
    }),
  );
}
