import { cpus } from 'node:os';

export const cpuWindowMs = 10_000;

let samples: { at: number; idle: number; total: number }[] = [];

function sample() {
  const now = { at: performance.now(), idle: 0, total: 0 };
  for (const { times } of cpus()) {
    now.idle += times.idle;
    now.total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return now;
}

export function idleShare() {
  samples = samples.filter(({ at }) => performance.now() - at < cpuWindowMs);
  if (!samples.length) samples.push(sample());
  const first = samples[0] as (typeof samples)[number];
  const short = 250 - (performance.now() - first.at);
  if (short > 0) Bun.sleepSync(short);
  const now = sample();
  if (now.at - (samples.at(-1) as typeof now).at >= 500) samples.push(now);
  return now.total > first.total ? (now.idle - first.idle) / (now.total - first.total) : 0;
}

export function overload(idle: number) {
  return idle < 0.1;
}

/** CPU seconds this host has spent on any work since it booted. */
export function hostBusySeconds() {
  let busy = 0;
  for (const { times } of cpus()) busy += times.user + times.nice + times.sys + times.irq;
  return busy / 1000;
}
