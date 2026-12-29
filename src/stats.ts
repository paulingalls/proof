import { selectTasks } from './declarations';
import { flags } from './flags';
import { generateEvents } from './generate';
import { currentTree } from './plan';
import { localDay, Store } from './store';
import { cores, format, midpoint, pricesFor } from './timing';

type Held = { seconds: number; held: number; measured: number };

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
  const previous = boundary(1 - 2 * days);
  if ([start, end, previous].some((date) => !Number.isFinite(+date))) throw new Error(statsUsage);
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
    const history = await store.history(view.project, localDay(previous), localDay(end));
    const results = history.results.filter((row) => tasks.has(row.task));
    const prices = pricesFor(results);
    const own = Map.groupBy(results, (row) => row.task);
    const lines: string[] = [];
    const reports = [];
    const inWindow = (row: (typeof results)[number]) =>
      +new Date(row.finished_at) >= +start && +new Date(row.finished_at) < +end;
    const timing = (value: number | null) => (value === null ? 'unavailable' : `${format(value)}s`);
    const heldText = (held: Held) =>
      `held ${format(held.seconds)}s in ${held.held} of ${held.measured} runs`;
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
      const measurements = windowRows
        .map((row) => row.held_seconds)
        .filter((seconds): seconds is number => seconds !== null);
      const held = measurements.length
        ? {
            seconds: measurements.reduce((sum, seconds) => sum + seconds, 0),
            held: measurements.filter((seconds) => seconds > 0).length,
            measured: measurements.length,
          }
        : null;
      reports.push({ task: id, median: price, cores: taskCores, runs: count, held, cpu });
      lines.push(
        `${id}: median ${timing(price)}; ${count} runs in ${days}d${taskCores === null ? '' : `; cores ${taskCores.toFixed(1)}`}${held?.held ? `; ${heldText(held)}` : ''}`,
      );
    }
    const totalHeld = reports.reduce(
      (total, { held }) => ({
        seconds: total.seconds + (held?.seconds ?? 0),
        held: total.held + (held?.held ?? 0),
        measured: total.measured + (held?.measured ?? 0),
      }),
      { seconds: 0, held: 0, measured: 0 },
    );
    if (totalHeld.measured) lines.push(heldText(totalHeld));
    if (generation)
      lines.push(
        `generate: ${generation.hits} hits, ${generation.runs} runs, median ${timing(generation.median)} in ${days}d (local to this machine)`,
      );
    function window(from: Date, to: Date) {
      let saved = 0;
      let unpriced = 0;
      for (const skip of history.skips) {
        if (!tasks.has(skip.task) || skip.day < localDay(from) || skip.day >= localDay(to))
          continue;
        const price = prices.get(skip.task);
        if (price === undefined) unpriced += skip.count;
        else saved += skip.count * price;
      }
      const actual = results
        .filter((row) => +new Date(row.finished_at) >= +from && +new Date(row.finished_at) < +to)
        .reduce((sum, row) => sum + (row.seconds ?? 0), 0);
      const total = saved + actual;
      return {
        seconds: saved,
        totalSeconds: total,
        unpricedSkips: unpriced,
        percent: total === 0 ? null : (100 * saved) / total,
      };
    }
    const current = window(start, end);
    const prior = window(previous, start);
    const percentage = (value: number | null) =>
      value === null ? 'unavailable' : `${format(value)}%`;
    const usage = await store.hostUsage(start, now);
    for (const host of usage?.hosts ?? [])
      lines.push(
        `${host.host}: busy ${format(host.busyCores)} of ${format(host.cpus)} CPUs; idle while waiting ${host.idleWhileWaitingMinutes}/${host.judgedMinutes} judged minutes (${percentage(host.judgedMinutes ? (100 * host.idleWhileWaitingMinutes) / host.judgedMinutes : null)}); waiting ${host.waitingMinutes} minutes (${percentage(host.judgedWaitingMinutes ? (100 * host.idleWhileWaitingMinutes) / host.judgedWaitingMinutes : null)} idle of ${host.judgedWaitingMinutes} judged waiting minutes); coverage ${percentage(host.coverage)}`,
      );
    if (!usage?.hosts.length) lines.push('hosts: unavailable');
    const queue = usage?.queue;
    lines.push(
      queue
        ? `queue: median ${format(queue.median)}; p90 ${format(queue.p90)}; sampled peak ${queue.peak}; coverage ${percentage(queue.coverage)} (${queue.coveredMinutes} minutes)`
        : 'queue: unavailable',
    );
    lines.push(
      `saved ${format(current.seconds / 60)}m of ${format(current.totalSeconds / 60)}m in ${days}d (${percentage(current.percent)}); previous ${days}d: ${percentage(prior.percent)}${current.unpricedSkips || prior.unpricedSkips ? `; unpriced skips: ${current.unpricedSkips} current, ${prior.unpricedSkips} previous` : ''}`,
    );
    console.log(
      json
        ? JSON.stringify({
            days,
            ...(generation ? { generate: generation } : {}),
            tasks: reports,
            hosts: usage?.hosts ?? [],
            queue: queue ?? null,
            saved: { current, previous: prior },
          })
        : lines.join('\n'),
    );
  });
}
