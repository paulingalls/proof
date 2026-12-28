import { availableParallelism, cpus, loadavg } from 'node:os';

const spare = 0.1;
let samples: { at: number; idle: number; total: number }[] = [];

function sample() {
  const now = { at: performance.now(), idle: 0, total: 0 };
  for (const { times } of cpus()) {
    now.idle += times.idle;
    now.total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return now;
}

/** Idle share of the CPU over the last ten seconds, or a quarter of one when nothing is known. */
export function idleShare() {
  samples = samples.filter(({ at }) => performance.now() - at < 10_000);
  if (!samples.length) samples.push(sample());
  const first = samples[0] as (typeof samples)[number];
  const short = 250 - (performance.now() - first.at);
  if (short > 0) Bun.sleepSync(short);
  const now = sample();
  if (now.at - (samples.at(-1) as typeof now).at >= 500) samples.push(now);
  return now.total > first.total ? (now.idle - first.idle) / (now.total - first.total) : 0;
}

/** Load alone is no measure: a phone simulator adds hundreds of runnable threads for one core of
 * work, so a host over its load still has room while its CPU is idle. */
export function overload(maximum: number) {
  const load = loadavg()[0] as number;
  const count = availableParallelism();
  if (load / count < maximum) return;
  const idle = idleShare();
  if (idle >= spare) return;
  return `load ${load.toFixed(1)} on ${count} CPUs, ${Math.floor(idle * 100)}% idle; maximum ${maximum} per CPU`;
}

export function maximumLoad() {
  const value = process.env.PROOF_MAX_LOAD;
  if (value === undefined) return 1.5;
  const maximum = Number(value);
  if (!/^\d+(\.\d+)?$/.test(value) || !(maximum > 0) || !Number.isFinite(maximum))
    throw new Error('PROOF_MAX_LOAD must be a positive decimal number');
  return maximum;
}
