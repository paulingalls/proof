import { taskPrices } from './core-budget';
import type { Provider, Task } from './declarations';
import { localDay, type Store } from './store';
import { median, memory } from './timing';

export type JobNeeds = {
  price?: number;
  class?: 'normal' | 'background';
  expected_seconds?: number | null;
  /** The measured peak alone: each accepting host adds what the task's containers cost it. */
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
      const containers = [
        task.containerGb,
        ...(task.needs ?? []).map((name) => providers.get(name)?.containerGb),
      ].filter((gb): gb is number => gb !== undefined);
      return [
        id,
        {
          price: prices.get(id),
          expected_seconds: median(rows),
          peak_gb: memory(rows),
          task_container_gb: task.containerGb ?? null,
          container_gb: containers.length ? containers.reduce((sum, gb) => sum + gb, 0) : null,
        },
      ];
    }),
  );
}
