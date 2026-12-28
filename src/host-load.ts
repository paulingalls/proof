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
  publish?: (reason: string | undefined) => void;
  private heldSince: number | undefined;
  private reportedAt = -Infinity;

  constructor(private readonly maximum: number) {}

  reason() {
    const load = loadavg()[0] as number;
    const cpus = availableParallelism();
    if (load / cpus < this.maximum) return;
    return `load ${load.toFixed(1)} on ${cpus} CPUs; maximum ${this.maximum} per CPU`;
  }

  room() {
    const reason = this.reason();
    if (!reason) {
      this.reset();
      return;
    }
    const now = Date.now();
    this.heldSince ??= now;
    // Every host able to run a job may stay busy for hours: a slow result beats none.
    if (now - this.heldSince >= patience) {
      this.publish?.(undefined);
      return;
    }
    this.publish?.(reason);
    if (now - this.reportedAt >= 60_000) {
      console.log(`work: no room; ${reason}`);
      this.reportedAt = now;
    }
    return reason;
  }

  /** Forgets the wait: a job was claimed, there is room, or nothing is waiting. */
  reset() {
    this.publish?.(undefined);
    this.heldSince = undefined;
    this.reportedAt = -Infinity;
  }
}
