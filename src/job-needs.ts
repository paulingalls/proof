import { taskPrices } from './core-budget';
import type { Provider, Task } from './declarations';
import { localDay, type Store } from './store';

export async function jobNeeds(
  store: Store,
  project: string,
  ids: string[],
  tasks: Map<string, Task>,
  providers: Map<string, Provider>,
) {
  const today = localDay();
  const { results } = await store.history(project, today, today, { tasks: ids });
  return new Map([...taskPrices(results, tasks, providers)].map(([id, price]) => [id, { price }]));
}
