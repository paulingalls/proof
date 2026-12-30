import { selectTasks } from './declarations';
import { flags } from './flags';
import { generateEvents } from './generate';
import { currentTree } from './plan';
import { Store } from './store';
import { cores, format, midpoint, pricesFor } from './timing';

export const statsUsage = 'usage: proof stats [--since Nd] [--set <name>] [--json]';

export async function stats(args: string[]) {
  const { values, on } = flags(args, statsUsage, ['--set', '--since'], ['--json']);
  const set = values['--set'];
  const since = values['--since'];
  const json = on.has('--json');
  if (since !== undefined && !/^[1-9]\d*d$/.test(since)) throw new Error(statsUsage);
  const days = since === undefined ? 30 : Number(since.slice(0, -1));
  if (!Number.isSafeInteger(days)) throw new Error(statsUsage);
  const now = new Date();
  const boundary = (offset: number) =>
    new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
  const start = boundary(1 - days);
  const end = boundary(1);
  if ([start, end].some((date) => !Number.isFinite(+date))) throw new Error(statsUsage);
  const view = currentTree();
  const tasks = selectTasks(view.tasks, set);
  await Store.use(view.project, async (store) => {
    const events = view.generate ? generateEvents(view.project, start, now) : undefined;
    const runs = events?.filter((seconds): seconds is number => seconds !== null);
    const generation =
      events && runs
        ? {
            hits: events.length - runs.length,
            runs: runs.length,
            median: midpoint(runs),
            local: true,
          }
        : undefined;
    const history = await store.history(view.project);
    const results = history.filter((row) => tasks.has(row.task));
    const prices = pricesFor(results);
    const own = Map.groupBy(results, (row) => row.task);
    const lines: string[] = [];
    const reports = [];
    const inWindow = (row: (typeof results)[number]) =>
      +new Date(row.finished_at) >= +start && +new Date(row.finished_at) < +end;
    const timing = (value: number | null) => (value === null ? 'unavailable' : `${format(value)}s`);
    for (const id of tasks.keys()) {
      const rows = own.get(id) ?? [];
      const price = prices.get(id) ?? null;
      const taskCores = cores(rows);
      const windowRows = rows.filter(inWindow);
      const count = windowRows.length;
      let cpu: Record<string, { runs: number; seconds: number }> | null = null;
      for (const row of windowRows) {
        if (row.cpu_seconds === null) continue;
        cpu ??= {};
        const platform = row.platform ?? 'unknown';
        const bucket = cpu[platform] ?? { runs: 0, seconds: 0 };
        cpu[platform] = bucket;
        bucket.runs++;
        bucket.seconds += row.cpu_seconds;
      }
      reports.push({ task: id, median: price, cores: taskCores, runs: count, cpu });
      lines.push(
        `${id}: median ${timing(price)}; ${count} runs in ${days}d${taskCores === null ? '' : `; cores ${taskCores.toFixed(1)}`}`,
      );
    }
    if (generation)
      lines.push(
        `generate: ${generation.hits} hits, ${generation.runs} runs, median ${timing(generation.median)} in ${days}d (local to this machine)`,
      );
    const percentage = (value: number | null) =>
      value === null ? 'unavailable' : `${format(value)}%`;
    const usage = await store.hostUsage(start, now);
    for (const host of usage?.hosts ?? []) {
      lines.push(
        `${host.host}: busy ${format(host.busyCores)} of ${format(host.cpus)} CPUs; idle while waiting ${host.idleWhileWaitingMinutes}/${host.judgedMinutes} judged minutes (${percentage(host.judgedMinutes ? (100 * host.idleWhileWaitingMinutes) / host.judgedMinutes : null)}); waiting ${host.waitingMinutes} minutes (${percentage(host.judgedWaitingMinutes ? (100 * host.idleWhileWaitingMinutes) / host.judgedWaitingMinutes : null)} idle of ${host.judgedWaitingMinutes} judged waiting minutes); coverage ${percentage(host.coverage)}`,
      );
      lines.push(
        `${host.host}: reasons ${host.reasonMinutes ? host.reasons.map(({ reason, minutes }) => `${reason} ${minutes} minutes`).join('; ') : 'unavailable'}; counts overlap; minutes without reasons are left out`,
      );
    }
    if (!usage?.hosts.length) lines.push('hosts: unavailable');
    const queue = usage?.queue;
    lines.push(
      queue
        ? `queue: median ${format(queue.median)}; p90 ${format(queue.p90)}; sampled peak ${queue.peak}; coverage ${percentage(queue.coverage)} (${queue.coveredMinutes} minutes)`
        : 'queue: unavailable',
    );
    console.log(
      json
        ? JSON.stringify({
            days,
            ...(generation ? { generate: generation } : {}),
            tasks: reports,
            hosts: usage?.hosts ?? [],
            queue: queue ?? null,
          })
        : lines.join('\n'),
    );
  });
}
