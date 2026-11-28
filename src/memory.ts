let mark = process.memoryUsage.rss();

export function reclaim(): void {
  if (process.memoryUsage.rss() - mark < 128 * 1024 * 1024) return;
  Bun.gc(true);
  mark = process.memoryUsage.rss();
}
