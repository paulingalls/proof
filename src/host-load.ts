import { availableParallelism, loadavg } from 'node:os';

const patience = 300_000;

export function maximumLoad() {
  const value = process.env.PROOF_MAX_LOAD;
  if (value === undefined) return 1.5;
  const maximum = Number(value);
  if (!/^\d+(\.\d+)?$/.test(value) || !(maximum > 0) || !Number.isFinite(maximum))
    throw new Error('PROOF_MAX_LOAD must be a positive decimal number');
  return maximum;
}

/** Whether this host has room for another host's work. Load keeps rising when a host is overfull;
 * busy cores stop just under capacity, so a gate on them never closed. */
export class HostLoad {
  private heldSince: number | undefined;
  private reportedAt = -Infinity;

  constructor(private readonly maximum: number) {}

  room() {
    const load = loadavg()[0] as number;
    const cpus = availableParallelism();
    if (load / cpus < this.maximum) {
      this.reset();
      return true;
    }
    const now = Date.now();
    this.heldSince ??= now;
    // Every host able to run a job may stay busy for hours: a slow result beats none.
    if (now - this.heldSince >= patience) return true;
    if (now - this.reportedAt >= 60_000) {
      console.log(
        `work: no room; load ${load.toFixed(1)} on ${cpus} CPUs; maximum ${this.maximum} per CPU`,
      );
      this.reportedAt = now;
    }
    return false;
  }

  /** Forgets the wait: a job was claimed, there is room, or nothing is waiting. */
  reset() {
    this.heldSince = undefined;
    this.reportedAt = -Infinity;
  }
}
