// JSC's concurrent collector falls behind selection and blob garbage, more so under host load,
// tripling peak footprint. No suite test guards this; the evidence is a manual A/B (free-peak-memory).
let mark = process.memoryUsage.rss();

export function reclaim(): void {
  if (process.memoryUsage.rss() - mark < 128 * 1024 * 1024) return;
  Bun.gc(true);
  mark = process.memoryUsage.rss();
}
