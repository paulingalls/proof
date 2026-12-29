import { cpus } from 'node:os';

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
  samples = samples.filter(({ at }) => performance.now() - at < 10_000);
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
