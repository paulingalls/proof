import type { Provider, Task } from './declarations';
import { cores } from './timing';

export function taskPrices(
  rows: Parameters<typeof cores>[0],
  tasks: Map<string, Task>,
  providers: Map<string, Provider>,
) {
  const prices = new Map<string, number>();
  const own = Map.groupBy(rows, (row) => row.task);
  for (const [id, task] of tasks) {
    let price = Math.max(0.1, cores(own.get(id) ?? []) ?? 1);
    for (const name of task.needs ?? []) price += providers.get(name)?.cores ?? 0;
    prices.set(id, price);
  }
  return prices;
}

export function startPrice(names: string[], providers: Map<string, Provider>) {
  return Math.max(0, ...names.map((name) => providers.get(name)?.startCores ?? 0));
}
