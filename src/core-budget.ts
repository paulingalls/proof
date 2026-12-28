import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { statePath } from './config';
import type { Provider, Task } from './declarations';
import { groupAlive, processAlive } from './process-table';
import { cores } from './timing';

export function hostCapacity() {
  const value = process.env.PROOF_CPUS;
  if (value === undefined) return availableParallelism();
  const capacity = Number(value);
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(capacity))
    throw new Error('PROOF_CPUS must be a positive safe integer');
  return capacity;
}

export function taskPrices(
  rows: Parameters<typeof cores>[0],
  tasks: Map<string, Task>,
  providers: Map<string, Provider>,
) {
  const prices = new Map<string, number>();
  for (const [id, task] of tasks) {
    let price = Math.max(0.1, cores(rows.filter((row) => row.task === id)) ?? 1);
    for (const name of task.needs ?? []) price += providers.get(name)?.cores ?? 0;
    prices.set(id, price);
  }
  return prices;
}

export type CoreUsage = { count: number; claimed: number; capacity: number };

export function fits(usage: CoreUsage, price: number) {
  return usage.count === 0 || usage.claimed + price <= usage.capacity;
}

type Claim = { run: string; task: string; owner: number; pgid: number | null; price: number };

type Waiter = { run: string; owner: number; requested: number };

export class CoreBudget {
  private readonly db: Database;
  private readonly run = crypto.randomUUID();
  private readonly claims = new Set<string>();
  private prices = new Map<string, number>();
  private readonly waitingSince = new Map<string, number>();
  private readonly waited = new Map<string, number>();
  private reportedAt: number | undefined;

  constructor(private readonly capacity: number) {
    const base = statePath();
    mkdirSync(base, { recursive: true });
    this.db = new Database(join(base, 'core-budget.db'));
    try {
      this.db.exec(`PRAGMA busy_timeout = 5000;
        CREATE TABLE IF NOT EXISTS claims (
          run TEXT NOT NULL, task TEXT NOT NULL, owner INTEGER NOT NULL,
          pgid INTEGER, price REAL NOT NULL, PRIMARY KEY (run, task)
        );
        CREATE TABLE IF NOT EXISTS waiters (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT, run TEXT NOT NULL UNIQUE,
          owner INTEGER NOT NULL, requested INTEGER NOT NULL
        )`);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  history(
    rows: Parameters<typeof cores>[0],
    tasks: Map<string, Task>,
    providers: Map<string, Provider>,
  ) {
    this.prices = taskPrices(rows, tasks, providers);
  }

  private liveUsage(): CoreUsage {
    let count = 0;
    let claimed = 0;
    for (const claim of this.db.query<Claim, []>('SELECT * FROM claims').all()) {
      if (!processAlive(claim.owner) && (claim.pgid === null || !groupAlive(claim.pgid))) {
        this.db.query('DELETE FROM claims WHERE run = ? AND task = ?').run(claim.run, claim.task);
      } else {
        count++;
        claimed += claim.price;
      }
    }
    return { count, claimed, capacity: this.capacity };
  }

  snapshot() {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const usage = this.liveUsage();
      this.db.exec('COMMIT');
      return usage;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  owns(id: string) {
    return this.claims.has(id);
  }

  heldSeconds(id: string) {
    return this.waitingSince.has(id) ? null : (this.waited.get(id) ?? 0);
  }

  claim(id: string) {
    if (this.owns(id)) return true;
    const price = this.prices.get(id) ?? 1;
    this.db.exec('BEGIN IMMEDIATE');
    const now = Date.now();
    let claimed = 0;
    let admitted = false;
    let earlier = 0;
    try {
      const usage = this.liveUsage();
      claimed = usage.claimed;
      const live: Waiter[] = [];
      for (const waiter of this.db
        .query<Waiter, []>('SELECT * FROM waiters ORDER BY sequence')
        .all()) {
        if (now - waiter.requested >= 2000 || !processAlive(waiter.owner))
          this.db.query('DELETE FROM waiters WHERE run = ?').run(waiter.run);
        else live.push(waiter);
      }
      const position = live.findIndex((waiter) => waiter.run === this.run);
      earlier = position < 0 ? live.length : position;
      admitted = earlier === 0 && fits(usage, price);
      if (admitted) {
        this.db
          .query('INSERT INTO claims (run, task, owner, price) VALUES (?, ?, ?, ?)')
          .run(this.run, id, process.pid, price);
        this.db.query('DELETE FROM waiters WHERE run = ?').run(this.run);
      } else {
        this.db
          .query(`INSERT INTO waiters (run, owner, requested) VALUES (?, ?, ?)
            ON CONFLICT(run) DO UPDATE SET requested = excluded.requested`)
          .run(this.run, process.pid, now);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    if (admitted) {
      const since = this.waitingSince.get(id);
      if (since !== undefined) {
        this.waited.set(id, (this.waited.get(id) ?? 0) + (performance.now() - since) / 1000);
        this.waitingSince.delete(id);
      }
      this.claims.add(id);
      this.reportedAt = undefined;
    } else {
      if (!this.waitingSince.has(id)) this.waitingSince.set(id, performance.now());
      if (this.reportedAt === undefined || now - this.reportedAt >= 60000) {
        console.log(
          `core budget: holding ${id}; price ${price.toFixed(1)} cores; claimed ${claimed.toFixed(1)} of ${this.capacity} cores${earlier ? `; behind ${earlier} earlier runs` : ''}`,
        );
        this.reportedAt = now;
      }
    }
    return admitted;
  }

  bind(id: string, pgid: number) {
    if (
      this.db.query('UPDATE claims SET pgid = ? WHERE run = ? AND task = ?').run(pgid, this.run, id)
        .changes !== 1
    )
      throw new Error(`missing core claim for '${id}'`);
  }

  release(id: string) {
    if (!this.owns(id)) return;
    const claim = this.db
      .query<Claim, [string, string]>('SELECT * FROM claims WHERE run = ? AND task = ?')
      .get(this.run, id);
    if (!claim) throw new Error(`missing core claim for '${id}'`);
    if (claim.pgid !== null && groupAlive(claim.pgid))
      throw new Error(`task group ${claim.pgid} still holds core claim for '${id}'`);
    this.db.query('DELETE FROM claims WHERE run = ? AND task = ?').run(this.run, id);
    this.claims.delete(id);
  }

  close() {
    this.db.query('DELETE FROM waiters WHERE run = ?').run(this.run);
    this.db.close();
  }
}
