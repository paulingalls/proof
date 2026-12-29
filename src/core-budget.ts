import { Database, SQLiteError } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { statePath } from './config';
import type { ContainerClaim } from './container-memory';
import type { Provider, Task } from './declarations';
import { cpuWindowMs, idleShare, overload } from './host-load';
import {
  type CoreUsage,
  configuredCpus,
  fits,
  freeMemory,
  hostMemory,
  hostPeak,
  roomInMemory,
} from './host-room';
import { groupAlive, processAlive } from './process-table';
import { taskPrices } from './task-prices';
import type { cores, memory } from './timing';

type Claim = {
  run: string;
  task: string;
  owner: number;
  pgid: number | null;
  price: number;
  memory: number;
  claimed_at: number;
};

type Waiter = { run: string; owner: number; requested: number };

const busy = (error: unknown) =>
  error instanceof SQLiteError && error.code?.startsWith('SQLITE_BUSY') === true;

export const backgroundPromotionMs = 600_000;

type PriorityJob = { id: string; class: 'normal' | 'background' | null; posted_at: string };

export function jobPriority(listing: {
  jobs: readonly PriorityJob[];
  lastBackgroundStart: string | null;
}) {
  const oldest = listing.jobs.find((job) => job.class === 'background');
  const lastStart = listing.lastBackgroundStart ? Date.parse(listing.lastBackgroundStart) : 0;
  return (job: PriorityJob) => {
    if (job.class !== 'background') return 'normal';
    return job.id === oldest?.id &&
      Date.now() - Math.max(Date.parse(job.posted_at), lastStart) >= backgroundPromotionMs
      ? 'normal'
      : 'background';
  };
}

export type RunPriority = 'immediate' | 'normal' | 'background';

export class CoreBudget {
  private readonly db: Database;
  private readonly path: string;
  /** What this pass last read; a task it already rules out is refused without another write. */
  private readonly refusal = new Map<RunPriority, { usage?: CoreUsage; earlier: number }>();
  private containersAttached = false;
  private alone = false;
  private soloSeen = false;
  private readonly run = crypto.randomUUID();
  private readonly claims = new Set<string>();
  private prices = new Map<string, number>();
  private memories = new Map<string, number>();
  private readonly memoryCapacity = hostMemory();
  private readonly measured = configuredCpus() === undefined;
  private readonly waitingSince = new Map<string, number>();
  private readonly waited = new Map<string, number>();
  private reportedAt: number | undefined;

  constructor(
    private readonly capacity: number,
    private readonly priority: RunPriority = 'normal',
  ) {
    const base = statePath();
    mkdirSync(base, { recursive: true });
    this.path = join(base, 'core-budget.db');
    this.db = new Database(this.path);
    try {
      this.db.exec('PRAGMA busy_timeout = 5000');
      this.write('opening', () =>
        this.db.exec(`CREATE TABLE IF NOT EXISTS claims (
          run TEXT NOT NULL, task TEXT NOT NULL, owner INTEGER NOT NULL,
          pgid INTEGER, price REAL NOT NULL, memory REAL NOT NULL DEFAULT 0,
          PRIMARY KEY (run, task)
        );
        CREATE TABLE IF NOT EXISTS waiters (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT, run TEXT NOT NULL UNIQUE,
          owner INTEGER NOT NULL, requested INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS background_waiters (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT, run TEXT NOT NULL UNIQUE,
          owner INTEGER NOT NULL, requested INTEGER NOT NULL, asked INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS solos (run TEXT PRIMARY KEY, owner INTEGER NOT NULL)`),
      );
      this.write('adding claim columns', () => {
        for (const [name, type] of [
          ['memory', 'REAL'],
          ['claimed_at', 'INTEGER'],
        ] as const) {
          const known = this.db
            .query("SELECT 1 FROM pragma_table_info('claims') WHERE name = ?")
            .get(name);
          if (!known)
            this.db.exec(`ALTER TABLE claims ADD COLUMN ${name} ${type} NOT NULL DEFAULT 0`);
        }
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  history(
    rows: (Parameters<typeof cores>[0][number] & Parameters<typeof memory>[0][number])[],
    tasks: Map<string, Task>,
    providers: Map<string, Provider>,
  ) {
    const results = Map.groupBy(rows, (row) => row.task);
    for (const [id, task] of tasks)
      this.memories.set(id, hostPeak(results.get(id) ?? [], task, providers) ?? 0);
    this.prices = taskPrices(rows, tasks, providers);
  }

  private liveUsage(): CoreUsage {
    let count = 0;
    let claimed = 0;
    let memory = 0;
    let youngClaimed = 0;
    const now = Date.now();
    for (const claim of this.db.query<Claim, []>('SELECT * FROM claims').all()) {
      if (!processAlive(claim.owner) && (claim.pgid === null || !groupAlive(claim.pgid))) {
        this.db.query('DELETE FROM claims WHERE run = ? AND task = ?').run(claim.run, claim.task);
      } else {
        count++;
        claimed += claim.price;
        if (now - claim.claimed_at < cpuWindowMs) youngClaimed += claim.price;
        memory += claim.memory;
      }
    }
    const { capacity, memoryCapacity } = this;
    return { count, claimed, youngClaimed, capacity, memory, memoryCapacity, free: freeMemory() };
  }

  private transact<T>(work: () => T) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** SQLite does not queue writers fairly, so one busy timeout proves nothing: ask for a minute. */
  private write<T>(operation: string, work: () => T) {
    for (let attempt = 1; ; attempt++) {
      try {
        return this.transact(work);
      } catch (error) {
        if (busy(error) && attempt < 12) continue;
        if (!(error instanceof SQLiteError)) throw error;
        throw new Error(`${this.path}: ${operation} failed: ${error.message}`, { cause: error });
      }
    }
  }

  containers<T>(work: (db: Database) => T) {
    if (!this.containersAttached) {
      this.db
        .query('ATTACH DATABASE ? AS containers')
        .run(join(statePath(), 'container-memory.db'));
      this.containersAttached = true;
    }
    return this.write('updating container memory', () => work(this.db));
  }

  snapshot() {
    return this.write('reading claims', () => this.liveUsage());
  }

  placement() {
    const measuredBusy = this.busyCores();
    return { ...this.snapshot(), measuredBusy };
  }

  private busyCores() {
    return this.measured ? (1 - idleShare()) * this.capacity : undefined;
  }

  figures(usage: CoreUsage, onlyFull = false) {
    if (onlyFull && !overload(1 - (usage.measuredBusy ?? 0) / usage.capacity)) return;
    return `claimed ${usage.claimed.toFixed(1)} of ${usage.capacity} cores${usage.measuredBusy === undefined ? '' : `; measured busy ${usage.measuredBusy.toFixed(1)} on ${usage.capacity} CPUs${usage.youngClaimed ? `; young claims ${usage.youngClaimed.toFixed(1)}` : ''}`}`;
  }

  fits(id: string, usage: CoreUsage, minimum = 0) {
    return fits(usage, Math.max(this.prices.get(id) ?? 1, minimum), this.memoryOf(id));
  }

  pass() {
    this.refusal.clear();
    this.soloSeen = false;
  }

  releaseSolo() {
    if (!this.alone) return;
    this.write('releasing the solo turn', () =>
      this.db.query('DELETE FROM solos WHERE run = ?').run(this.run),
    );
    this.alone = false;
  }

  private soloElsewhere() {
    let live = false;
    for (const { run, owner } of this.db
      .query<{ run: string; owner: number }, [string]>(
        'SELECT run, owner FROM solos WHERE run <> ?',
      )
      .all(this.run)) {
      if (processAlive(owner)) live = true;
      else this.db.query('DELETE FROM solos WHERE run = ?').run(run);
    }
    return live;
  }

  overloaded() {
    return this.priority !== 'immediate' && overload(1 - (this.busyCores() ?? 0) / this.capacity);
  }

  owns(id: string) {
    return this.claims.has(id);
  }

  heldSeconds(id: string) {
    return this.waitingSince.has(id) ? null : (this.waited.get(id) ?? 0);
  }

  claim(
    id: string,
    jobClass?: RunPriority,
    minimum = 0,
    intent: { worker?: boolean; solo?: boolean; container?: ContainerClaim } = {},
  ) {
    let priority = jobClass ?? this.priority;
    if (this.owns(id)) return true;
    // One look a pass: each look takes the write lock the solo run itself needs.
    if (intent.worker && this.soloSeen) return false;
    const price = Math.max(this.prices.get(id) ?? 1, minimum);
    const known = this.refusal.get(priority);
    if (
      !intent.container &&
      priority !== 'immediate' &&
      known &&
      (!known.usage || known.earlier || !fits(known.usage, price, this.memoryOf(id)))
    )
      return this.refuse(id, price, known, priority);
    try {
      const measuredBusy = this.busyCores();
      const acquire = () => {
        if (intent.worker && this.soloElsewhere()) return undefined;
        const turn = intent.container?.turn(this.db);
        if (turn && !turn.admitted) {
          this.db.query('DELETE FROM waiters WHERE run = ?').run(this.run);
          this.db.query('DELETE FROM background_waiters WHERE run = ?').run(this.run);
          return { admitted: false, earlier: 0, container: true };
        }
        priority = turn?.priority ?? priority;
        if (priority === 'immediate') this.insertClaim(id, price);
        const reading =
          priority === 'immediate'
            ? { admitted: true, earlier: 0 }
            : this.reserve(id, price, measuredBusy, priority, jobClass !== undefined, turn?.front);
        if (reading.admitted) intent.container?.hold(this.db);
        if (reading.admitted && intent.solo && !this.alone)
          this.db.query('INSERT INTO solos (run, owner) VALUES (?, ?)').run(this.run, process.pid);
        return reading;
      };
      const reading =
        priority === 'immediate' ? this.write(`claiming '${id}'`, acquire) : this.transact(acquire);
      if (!reading) {
        this.soloSeen = true;
        if (Date.now() - (this.reportedAt ?? -Infinity) >= 60_000) {
          console.log('work: no room; a solo task is running on this host');
          this.reportedAt = Date.now();
        }
        return false;
      }
      if ('container' in reading) return false;
      if (!reading.admitted) return this.refuse(id, price, reading, priority);
    } catch (error) {
      if (!busy(error)) throw error;
      return this.refuse(id, price, { earlier: 0 }, priority);
    }
    intent.container?.acquired();
    if (intent.solo) this.alone = true;
    const since = this.waitingSince.get(id);
    if (since !== undefined) {
      this.waited.set(id, (this.waited.get(id) ?? 0) + (performance.now() - since) / 1000);
      this.waitingSince.delete(id);
    }
    this.claims.add(id);
    this.reportedAt = undefined;
    this.refusal.clear();
    return true;
  }

  private memoryOf(id: string) {
    return this.memories.get(id) ?? 0;
  }

  private insertClaim(id: string, price: number) {
    this.db
      .query(
        'INSERT INTO claims (run, task, owner, price, memory, claimed_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(this.run, id, process.pid, price, this.memoryOf(id), Date.now());
  }

  private reserve(
    id: string,
    price: number,
    measuredBusy: number | undefined,
    priority: RunPriority,
    posted: boolean,
    front = false,
  ) {
    const now = Date.now();
    const usage = { ...this.liveUsage(), measuredBusy };
    const live: Waiter[] = [];
    for (const waiter of this.db
      .query<Waiter, []>('SELECT * FROM waiters ORDER BY sequence')
      .all()) {
      if (now - waiter.requested >= 2000 || !processAlive(waiter.owner))
        this.db.query('DELETE FROM waiters WHERE run = ?').run(waiter.run);
      else live.push(waiter);
    }
    // Older binaries read only waiters: putting background rows there would deadlock both lines.
    let background =
      priority === 'background' && (posted || !live.some((row) => row.run === this.run));
    const waiting: (Waiter & { asked: number })[] = [];
    if (background) {
      for (const row of this.db
        .query<Waiter & { asked: number }, []>('SELECT * FROM background_waiters ORDER BY sequence')
        .all()) {
        if (now - row.requested >= 2000 || !processAlive(row.owner))
          this.db.query('DELETE FROM background_waiters WHERE run = ?').run(row.run);
        else waiting.push(row);
      }
      const mine = waiting.find((row) => row.run === this.run);
      if (!posted && mine && now - mine.asked >= backgroundPromotionMs) {
        this.db.query('DELETE FROM background_waiters WHERE run = ?').run(this.run);
        this.db
          .query('INSERT INTO waiters (run, owner, requested) VALUES (?, ?, ?)')
          .run(this.run, process.pid, now);
        live.push(mine);
        background = false;
      }
    }
    if (front) {
      const table = background ? 'background_waiters' : 'waiters';
      this.db.query(`DELETE FROM ${table} WHERE run = ?`).run(this.run);
      this.db
        .query(
          `INSERT INTO ${table} (sequence, run, owner, requested${background ? ', asked' : ''}) SELECT COALESCE(MIN(sequence), 0) - 1, ?, ?, ?${background ? ', ?' : ''} FROM ${table}`,
        )
        .run(...(background ? [this.run, process.pid, now, now] : [this.run, process.pid, now]));
      const line = background ? waiting : live;
      const own = line.findIndex((row) => row.run === this.run);
      if (own >= 0) line.splice(own, 1);
      if (background)
        waiting.unshift({ run: this.run, owner: process.pid, requested: now, asked: now });
      else live.unshift({ run: this.run, owner: process.pid, requested: now });
    }
    const position = live.findIndex((waiter) => waiter.run === this.run);
    const backgroundPosition = waiting.findIndex((row) => row.run === this.run);
    const earlier = background
      ? live.length + (backgroundPosition < 0 ? waiting.length : backgroundPosition)
      : position < 0
        ? live.length
        : position;
    const table = background ? 'background_waiters' : 'waiters';
    const admitted = earlier === 0 && fits(usage, price, this.memoryOf(id));
    if (admitted) {
      this.insertClaim(id, price);
      this.db.query(`DELETE FROM ${table} WHERE run = ?`).run(this.run);
    } else if (background) {
      this.db
        .query(`INSERT INTO background_waiters (run, owner, requested, asked) VALUES (?, ?, ?, ?)
        ON CONFLICT(run) DO UPDATE SET requested = excluded.requested`)
        .run(this.run, process.pid, now, now);
    } else {
      this.db
        .query(`INSERT INTO waiters (run, owner, requested) VALUES (?, ?, ?)
          ON CONFLICT(run) DO UPDATE SET requested = excluded.requested`)
        .run(this.run, process.pid, now);
    }
    return { usage, earlier, admitted };
  }

  private refuse(
    id: string,
    price: number,
    reading: { usage?: CoreUsage; earlier: number },
    priority: RunPriority,
  ) {
    this.refusal.set(priority, reading);
    if (!this.waitingSince.has(id)) this.waitingSince.set(id, performance.now());
    const now = Date.now();
    if (this.reportedAt === undefined || now - this.reportedAt >= 60000) {
      const { usage, earlier } = reading;
      const state = usage
        ? `${this.figures(usage)}${earlier ? `; behind ${earlier} earlier runs` : ''}${this.shortage(usage, id)}`
        : `${this.path} is locked`;
      console.log(
        `core budget: holding ${id}; price ${price.toFixed(1)} cores; ${state}${priority === 'background' ? '; behind normal work' : ''}`,
      );
      this.reportedAt = now;
    }
    return false;
  }

  private shortage(usage: CoreUsage, id: string) {
    const gb = this.memoryOf(id);
    return roomInMemory(usage, gb)
      ? ''
      : `; needs ${gb.toFixed(1)} GB with ${usage.memory.toFixed(1)} of ${usage.memoryCapacity.toFixed(1)} GB claimed${gb > usage.free ? ` and ${Math.max(0, usage.free).toFixed(1)} GB free` : ''}`;
  }

  running(id: string) {
    if (!this.owns(id)) return;
    this.write(`shrinking '${id}'`, () => {
      const { changes } = this.db
        .query('UPDATE claims SET price = ? WHERE run = ? AND task = ?')
        .run(this.prices.get(id) ?? 1, this.run, id);
      if (changes !== 1) throw new Error(`missing core claim for '${id}'`);
    });
  }

  bind(id: string, pgid: number) {
    this.write(`binding '${id}'`, () => {
      const { changes } = this.db
        .query('UPDATE claims SET pgid = ? WHERE run = ? AND task = ?')
        .run(pgid, this.run, id);
      if (changes !== 1) throw new Error(`missing core claim for '${id}'`);
    });
  }

  release(id: string) {
    if (!this.owns(id)) return;
    this.write(`releasing '${id}'`, () => {
      const claim = this.db
        .query<Claim, [string, string]>('SELECT * FROM claims WHERE run = ? AND task = ?')
        .get(this.run, id);
      if (!claim) throw new Error(`missing core claim for '${id}'`);
      if (claim.pgid !== null && groupAlive(claim.pgid))
        throw new Error(`task group ${claim.pgid} still holds core claim for '${id}'`);
      this.db.query('DELETE FROM claims WHERE run = ? AND task = ?').run(this.run, id);
    });
    this.claims.delete(id);
    this.refusal.clear();
  }

  close() {
    try {
      this.db.query('DELETE FROM waiters WHERE run = ?').run(this.run);
      this.db.query('DELETE FROM background_waiters WHERE run = ?').run(this.run);
      this.db.query('DELETE FROM solos WHERE run = ?').run(this.run);
    } catch (error) {
      // Other runs drop these rows once this one is gone, so a busy ledger costs it nothing.
      if (!busy(error)) throw error;
    } finally {
      this.db.close();
    }
  }
}
