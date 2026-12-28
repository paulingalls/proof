type TimedResult = { task: string; outcome: string; seconds: number | null };

export const format = (value: number) => String(Number(value.toFixed(2)));

export function median(rows: TimedResult[]) {
  return midpoint(
    rows
      .filter((row) => row.outcome === 'green' && row.seconds !== null)
      .map((row) => row.seconds as number),
  );
}

function p90(samples: number[]) {
  samples.sort((a, b) => a - b);
  return samples.length ? (samples[Math.ceil(0.9 * samples.length) - 1] as number) : null;
}

// Recent greens only, so a task made smaller soon claims less. Their highest, because a claim
// that is too small runs the host out of memory.
export function memory(rows: { outcome: string; peak_gb: number | null; finished_at: string }[]) {
  const recent = rows
    .filter((row) => row.outcome === 'green' && row.peak_gb !== null)
    .sort((a, b) => (a.finished_at < b.finished_at ? 1 : -1))
    .slice(0, 10);
  return recent.length ? Math.max(...recent.map((row) => row.peak_gb as number)) : null;
}

export function cores(rows: (TimedResult & { cpu_seconds: number | null })[]) {
  const samples = rows
    .filter(
      (row) =>
        row.outcome === 'green' &&
        row.cpu_seconds !== null &&
        row.seconds !== null &&
        row.seconds > 0,
    )
    .map((row) => (row.cpu_seconds as number) / (row.seconds as number));
  return p90(samples);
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
