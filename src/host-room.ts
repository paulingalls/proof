import { readFileSync } from 'node:fs';
import { availableParallelism, totalmem } from 'node:os';
import { positiveDecimal } from './config';
import type { Provider, Task } from './declarations';
import { memory } from './timing';

export function configuredCpus() {
  const value = process.env.PROOF_CPUS;
  if (value === undefined) return;
  const capacity = Number(value);
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(capacity))
    throw new Error('PROOF_CPUS must be a positive safe integer');
  return capacity;
}

export function hostCapacity() {
  return configuredCpus() ?? availableParallelism();
}

/** Free memory in GB less a reserve. Containers and other programs are in no task's peak, and a Linux
 * host without swap kills a process when they run it out; a Mac compresses and swaps instead. */
export function freeMemory() {
  if (process.platform !== 'linux') return Number.POSITIVE_INFINITY;
  const kilobytes = (name: string) => {
    const value = new RegExp(`^${name}:\\s+(\\d+) kB$`, 'm').exec(meminfo)?.[1];
    if (value === undefined) throw new Error(`/proc/meminfo has no ${name}`);
    return Number(value);
  };
  const meminfo = readFileSync('/proc/meminfo', 'utf8');
  return (kilobytes('MemAvailable') - kilobytes('MemTotal') / 16) / 2 ** 20;
}

/** The rest is for the system and for containers, whose memory no task's peak includes. */
export function hostMemory() {
  return positiveDecimal('PROOF_MEMORY_GB') ?? (totalmem() / 2 ** 30) * 0.75;
}

/** The recorded peak misses what a provider runs outside the task's process tree, as cores do.
 * Null when nothing is known of the task. */
export function hostPeak(
  rows: Parameters<typeof memory>[0],
  task: Task,
  providers: Map<string, Provider>,
) {
  const peak = memory(rows);
  let declared = 0;
  for (const name of new Set(task.needs)) declared += providers.get(name)?.memoryGb ?? 0;
  return peak === null && !declared ? null : (peak ?? 0) + declared;
}

export type CoreUsage = {
  count: number;
  claimed: number;
  capacity: number;
  memory: number;
  memoryCapacity: number;
  free: number;
  measuredBusy?: number;
  youngClaimed: number;
};

export const roomInMemory = (usage: CoreUsage, gb: number) =>
  usage.memory + gb <= usage.memoryCapacity && gb <= usage.free;

export type HoldReason =
  | 'reserved'
  | 'busy'
  | 'memory'
  | 'containers'
  | 'line'
  | 'unexplained'
  | 'solo';

export function shortages(usage: CoreUsage, price: number | null, gb: number | null) {
  const reasons: HoldReason[] = [];
  if (!usage.count) return reasons;
  if (price !== null) {
    if (usage.claimed + price > usage.capacity) reasons.push('reserved');
    else if (
      usage.measuredBusy !== undefined &&
      usage.measuredBusy + usage.youngClaimed + price > usage.capacity
    )
      reasons.push('busy');
  }
  if (gb !== null && !roomInMemory(usage, gb)) reasons.push('memory');
  return reasons;
}

export const fits = (usage: CoreUsage, price: number | null, gb: number | null) =>
  !shortages(usage, price, gb).length;
