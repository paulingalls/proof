// Preloaded into a spawned CLI whose test would otherwise wait out a real timer.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';

// Shortens one exact interval: if the product changes it, nothing matches and the test times out.
const from = Number(process.env.FAST_CLOCK_MS);
const interval = globalThis.setInterval;
globalThis.setInterval = ((run: () => void, ms?: number, ...args: unknown[]) =>
  interval(run, ms === from ? 500 : ms, ...args)) as typeof setInterval;
const timeoutFrom = Number(process.env.FAST_CLOCK_TIMEOUT_MS);
const steps = process.env.FAST_CLOCK_STEPS;
const timeout = globalThis.setTimeout;
if (steps) {
  const count = () => readFileSync(steps, 'utf8').split('\n').length;
  globalThis.setTimeout = ((run: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (ms !== timeoutFrom) return timeout(run, ms, ...args);
    // A test that reads this sees the product chose the delay, not an unmatched real timer.
    appendFileSync(`${steps}.armed`, `${ms}\n`);
    const initial = count();
    const timer = interval(() => {
      if (count() <= initial) return;
      clearInterval(timer);
      run(...args);
    }, 100);
    return timer;
  }) as typeof setTimeout;
}
// The clock is a minute ahead once this file exists.
const minute = process.env.FAST_CLOCK_MINUTE;
const now = Date.now;
if (minute) Date.now = () => now() + (existsSync(minute) ? 60_000 : 0);
// Threads do not inherit --preload.
const Thread = globalThis.Worker;
globalThis.Worker = class extends Thread {
  constructor(url: string | URL, options?: WorkerOptions) {
    super(url, { ...options, preload: [options?.preload ?? [], import.meta.path].flat() });
  }
} as typeof Worker;
