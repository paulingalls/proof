import { Database, SQLiteError } from 'bun:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { availableParallelism, totalmem } from 'node:os';
import { join } from 'node:path';
import { positiveDecimal, statePath } from './config';
import type { Provider, Task } from './declarations';
import { cpuWindowMs, idleShare, overload } from './host-load';
import { groupAlive, processAlive } from './process-table';
import { taskPrices } from './task-prices';
import { type cores, memory } from './timing';

function configuredCpus() {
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
function freeMemory() {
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

const roomInMemory = (usage: CoreUsage, gb: number) =>
  usage.memory + gb <= usage.memoryCapacity && gb <= usage.free;

/** What a task claims here. Without a VM its own containers take the host's memory, which its
 * recorded peak misses. Providers' do too, but tasks share those, and the free memory shows what is
 * running. Null when nothing is known of the task. */
export function taskMemory(peak: number | null, ownContainerGb: number | null) {
  const containers = process.platform === 'linux' ? (ownContainerGb ?? 0) : 0;
  return peak === null && !containers ? null : (peak ?? 0) + containers;
}

export function fits(usage: CoreUsage, price: number | null, gb: number | null) {
  return (
    usage.count === 0 ||
    ((price === null ||
      Math.max(
        usage.claimed,
        usage.measuredBusy === undefined ? 0 : usage.measuredBusy + usage.youngClaimed,
      ) +
        price <=
        usage.capacity) &&
      (gb === null || roomInMemory(usage, gb)))
  );
}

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

// Let short work pass first, then protect a start before another typical task-length delay.
const startWaitMs = 10_000;
export const backgroundPromotionMs = 600_000;

export function jobPriority(job: { class: 'normal' | 'background' | null; posted_at: string }) {
  return job.class === 'background' &&
    Date.now() - Date.parse(job.posted_at) < backgroundPromotionMs
    ? 'background'
    : 'normal';
}

export type RunPriority = 'immediate' | 'normal' | 'background';

export class CoreBudget {
  private readonly db: Database;
  private readonly path: string;
  /** What this pass last read; a task it already rules out is refused without another write. */
  private readonly refusal = new Map<RunPriority, { usage?: CoreUsage; earlier: number }>();
  private elsewhere: boolean | undefined;
  private alone = false;
  private readonly run = crypto.randomUUID();
  private readonly claims = new Set<string>();
  private prices = new Map<string, number>();
  private memories = new Map<string, number>();
  private readonly memoryCapacity = hostMemory();
  private readonly measured = configuredCpus() === undefined;
  private readonly startOnly = new Set<string>();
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
      this.memories.set(
        id,
        taskMemory(hostPeak(results.get(id) ?? [], task, providers), task.containerGb ?? null) ?? 0,
      );
    this.prices = taskPrices(rows, tasks, providers);
  }

  /** Prices something the run claims for that is not a task. */
  price(id: string, cores: number, memoryGb: number) {
    this.prices.set(id, cores);
    this.memories.set(id, memoryGb);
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
    this.elsewhere = undefined;
  }

  solo(alone: boolean) {
    if (alone === this.alone) return;
    this.write('marking a solo task', () =>
      alone
        ? this.db.query('INSERT INTO solos (run, owner) VALUES (?, ?)').run(this.run, process.pid)
        : this.db.query('DELETE FROM solos WHERE run = ?').run(this.run),
    );
    this.alone = alone;
  }

  soloElsewhere() {
    if (this.elsewhere === undefined) {
      const rows = this.db
        .query<{ run: string; owner: number }, [string]>('SELECT * FROM solos WHERE run <> ?')
        .all(this.run);
      const gone = rows.filter(({ owner }) => !processAlive(owner));
      if (gone.length)
        this.write('dropping ended solo runs', () => {
          for (const { run } of gone) this.db.query('DELETE FROM solos WHERE run = ?').run(run);
        });
      this.elsewhere = gone.length < rows.length;
    }
    return this.elsewhere;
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

  heldForStart(id: string) {
    return (
      this.startOnly.has(id) &&
      performance.now() - (this.waitingSince.get(id) ?? Infinity) >= startWaitMs
    );
  }

  claim(id: string, jobClass?: RunPriority, minimum = 0) {
    const priority = jobClass ?? this.priority;
    if (this.owns(id)) return true;
    const price = Math.max(this.prices.get(id) ?? 1, minimum);
    if (priority === 'immediate') {
      this.write(`claiming '${id}'`, () => this.insertClaim(id));
    } else {
      const known = this.refusal.get(priority);
      if (known && (!known.usage || known.earlier || !fits(known.usage, price, this.memoryOf(id))))
        return this.refuse(id, price, known, priority);
      let reading: { usage: CoreUsage; earlier: number; admitted: boolean };
      try {
        // Read before the ledger is locked: it can take a moment.
        const measuredBusy = this.busyCores();
        reading = this.transact(() =>
          this.reserve(id, price, measuredBusy, priority, jobClass !== undefined),
        );
      } catch (error) {
        if (!busy(error)) throw error;
        return this.refuse(id, price, { earlier: 0 }, priority);
      }
      if (!reading.admitted) return this.refuse(id, price, reading, priority);
    }
    const since = this.waitingSince.get(id);
    if (since !== undefined) {
      this.waited.set(id, (this.waited.get(id) ?? 0) + (performance.now() - since) / 1000);
      this.waitingSince.delete(id);
    }
    this.startOnly.delete(id);
    this.claims.add(id);
    this.reportedAt = undefined;
    this.refusal.clear();
    return true;
  }

  private memoryOf(id: string) {
    return this.memories.get(id) ?? 0;
  }

  private insertClaim(id: string) {
    this.db
      .query(
        'INSERT INTO claims (run, task, owner, price, memory, claimed_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(this.run, id, process.pid, this.prices.get(id) ?? 1, this.memoryOf(id), Date.now());
  }

  private reserve(
    id: string,
    price: number,
    measuredBusy: number | undefined,
    priority: RunPriority,
    posted: boolean,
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
      this.insertClaim(id);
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
    const running = this.prices.get(id) ?? 1;
    if (reading.usage)
      if (!reading.earlier && price > running && fits(reading.usage, running, this.memoryOf(id)))
        this.startOnly.add(id);
      else this.startOnly.delete(id);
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
