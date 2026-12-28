import { selectTasks } from './declarations';
import { generateEvents } from './generate';
import { currentTree, decide, linkInspector } from './plan';
import { localDay, Store } from './store';
import { cores, estimate, format, median, midpoint, pricesFor } from './timing';

type Held = { seconds: number; held: number; measured: number };

export const statsUsage =
  'usage: proof stats [--never-green | [--since Nd] [--by <dimension>]] [--set <name>] [--json]';

export async function stats(args: string[]) {
  let set: string | undefined;
  let days: number | undefined;
  let by: string | undefined;
  let json = false;
  let neverGreen = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json' && !json) {
      json = true;
      continue;
    }
    if (args[i] === '--never-green' && !neverGreen) {
      neverGreen = true;
      continue;
    }
    const flag = args[i];
    const value = args[++i];
    if (!value || value.startsWith('-')) throw new Error(statsUsage);
    if (flag === '--set' && set === undefined) set = value;
    else if (flag === '--since' && days === undefined && /^[1-9]\d*d$/.test(value)) {
      days = Number(value.slice(0, -1));
      if (!Number.isSafeInteger(days)) throw new Error(statsUsage);
    } else if (flag === '--by' && by === undefined) by = value;
    else throw new Error(statsUsage);
  }
  if (neverGreen && (days !== undefined || by !== undefined)) throw new Error(statsUsage);
  days ??= 30;
  const now = new Date();
  const boundary = (offset: number) =>
    new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
  const start = boundary(1 - days);
  const end = boundary(1);
  const previous = boundary(1 - 2 * days);
  if ([start, end, previous].some((date) => !Number.isFinite(+date))) throw new Error(statsUsage);
  const view = currentTree();
  const tasks = selectTasks(view.tasks, set);
  if (by && ![...tasks.values()].some((task) => task.dimensions?.some(([name]) => name === by)))
    throw new Error(statsUsage);
  const store = await Store.open(view.project);
  try {
    if (neverGreen) {
      const today = localDay(now);
      const history = await store.history(view.project, today, today);
      const green = new Set(
        history.results.filter((row) => row.outcome === 'green').map((row) => row.task),
      );
      const ids = [...tasks.keys()].filter((id) => !green.has(id));
      if (json) console.log(JSON.stringify(ids));
      else for (const id of ids) console.log(id);
      return;
    }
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
    const inspect = linkInspector(view.tree, view.dirty);
    const decisions = await Promise.all(
      [...tasks].map(([id, task]) =>
        decide(
          id,
          task,
          view.tree,
          view.dirty,
          view.declaration,
          view.project,
          store,
          inspect(task),
        ),
      ),
    );
    const running = decisions.filter(({ state }) => state === 'RUN').map(({ task }) => task);
    const history = await store.history(view.project, localDay(previous), localDay(end), {
      dimension: by,
    });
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
      const report: {
        task: string;
        median: number | null;
        cores: number | null;
        runs: number;
        held: Held | null;
        split?: {
          dimension: string;
          values: { value: string | null; median: number | null; runs: number }[];
        };
      } = { task: id, median: price, cores: taskCores, runs: count, held };
      reports.push(report);
      lines.push(
        `${id}: median ${timing(price)}; ${count} runs in ${days}d${taskCores === null ? '' : `; cores ${taskCores.toFixed(1)}`}${held?.held ? `; ${heldText(held)}` : ''}`,
      );
      if (by && tasks.get(id)?.dimensions?.some(([name]) => name === by)) {
        const groups = new Map<string | null, typeof rows>();
        for (const row of rows.filter(inWindow)) {
          const value = row.dimension_value;
          groups.set(value, [...(groups.get(value) ?? []), row]);
        }
        const values = [...groups]
          .sort(([a], [b]) => (a === b ? 0 : a === null ? 1 : b === null ? -1 : a < b ? -1 : 1))
          .map(([value, rows]) => ({ value, median: median(rows), runs: rows.length }));
        report.split = { dimension: by, values };
        for (const value of values)
          lines.push(
            `  ${by}=${value.value === null ? '(no recorded value)' : JSON.stringify(value.value)}: median ${timing(value.median)}; ${value.runs} runs in ${days}d`,
          );
      }
    }
    const { seconds: estimated, unpriced } = estimate(running, prices);
    lines.push(
      `estimated ${format(estimated / 60)}m for ${running.length} RUN tasks${unpriced.length ? `; unpriced ${unpriced.length}: ${unpriced.join(', ')}` : ''}`,
    );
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
    lines.push(
      `saved ${format(current.seconds / 60)}m of ${format(current.totalSeconds / 60)}m in ${days}d (${percentage(current.percent)}); previous ${days}d: ${percentage(prior.percent)}${current.unpricedSkips || prior.unpricedSkips ? `; unpriced skips: ${current.unpricedSkips} current, ${prior.unpricedSkips} previous` : ''}`,
    );
    console.log(
      json
        ? JSON.stringify({
            days,
            ...(generation ? { generate: generation } : {}),
            tasks: reports,
            estimate: { seconds: estimated, runs: running.length, unpriced },
            saved: { current, previous: prior },
          })
        : lines.join('\n'),
    );
  } catch (error) {
    try {
      await store.close();
    } catch {
      /* Preserve the report failure. */
    }
    throw error;
  } finally {
    await store.close();
  }
}
