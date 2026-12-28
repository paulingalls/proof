type TimedResult = { task: string; outcome: string; seconds: number | null };

export const format = (value: number) => String(Number(value.toFixed(2)));

export function median(rows: TimedResult[]) {
  return midpoint(
    rows
      .filter((row) => row.outcome === 'green' && row.seconds !== null)
      .map((row) => row.seconds as number),
  );
}

type Recorded = { outcome: string; finished_at: string };

// Recent greens only, so a changed task's price follows it. Their highest, because a price that
// is too small overloads the host.
function recentHighest<Row extends Recorded>(rows: Row[], value: (row: Row) => number | null) {
  const recent = rows
    .filter((row) => row.outcome === 'green' && value(row) !== null)
    .sort((a, b) => (a.finished_at < b.finished_at ? 1 : -1))
    .slice(0, 10);
  return recent.length ? Math.max(...recent.map((row) => value(row) as number)) : null;
}

export function memory(rows: (Recorded & { peak_gb: number | null })[]) {
  return recentHighest(rows, (row) => row.peak_gb);
}

export function cores(rows: (TimedResult & Recorded & { cpu_seconds: number | null })[]) {
  return recentHighest(rows, ({ cpu_seconds, seconds }) =>
    cpu_seconds !== null && seconds !== null && seconds > 0 ? cpu_seconds / seconds : null,
  );
}

export function pricesFor(rows: TimedResult[]) {
  const prices = new Map<string, number>();
  for (const [id, own] of Map.groupBy(rows, (row) => row.task)) {
    const price = median(own);
    if (price !== null) prices.set(id, price);
  }
  return prices;
}

export function estimate(running: string[], prices: Map<string, number>) {
  return {
    seconds: running.reduce((sum, id) => sum + (prices.get(id) ?? 0), 0),
    unpriced: running.filter((id) => !prices.has(id)),
  };
}

export function midpoint(samples: number[]) {
  samples.sort((a, b) => a - b);
  return samples.length
    ? ((samples[Math.floor(samples.length / 2)] as number) +
        (samples[Math.floor((samples.length - 1) / 2)] as number)) /
        2
    : null;
}
