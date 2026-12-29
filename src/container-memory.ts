import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { totalmem } from 'node:os';
import { join } from 'node:path';
import { positiveDecimal, statePath } from './config';
import { backgroundPromotionMs, type CoreBudget, type RunPriority } from './core-budget';
import type { Provider, Task } from './declarations';
import { processAlive } from './process-table';
import type { Providers } from './providers';

type Row = {
  sequence: number;
  run: string;
  project: string;
  owner: number;
  gb: number;
  held: number;
  asked: number | null;
};

type BackgroundRow = Omit<Row, 'held'> & { asked: number };

export function containerLimit() {
  const set = positiveDecimal('PROOF_CONTAINER_GB');
  if (set !== undefined) return set;
  if (process.platform === 'linux') return (totalmem() / 2 ** 30) * (3 / 8);
  const result = Bun.spawnSync(['docker', 'info', '--format', '{{.MemTotal}}'], {
    timeout: 10_000,
    stderr: 'pipe',
  });
  const bytes = Number(result.stdout.toString().trim());
  if (result.exitCode !== 0 || !(bytes > 0))
    throw new Error(
      `container-gb needs Docker's memory, and 'docker info' gave none: ${result.stderr.toString().trim() || `exit ${result.exitCode}`}; start Docker or set PROOF_CONTAINER_GB`,
    );
  return (bytes / 2 ** 30) * 0.75;
}

function initialize(db: Database, schema = 'main') {
  db.exec(`CREATE TABLE IF NOT EXISTS ${schema}.reservations (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, run TEXT NOT NULL UNIQUE,
      project TEXT NOT NULL, owner INTEGER NOT NULL, gb REAL NOT NULL, held INTEGER NOT NULL, asked INTEGER
    );
    CREATE TABLE IF NOT EXISTS ${schema}.background_reservations (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, run TEXT NOT NULL UNIQUE,
      project TEXT NOT NULL, owner INTEGER NOT NULL, gb REAL NOT NULL, asked INTEGER NOT NULL
    )`);
  if (
    !db
      .query(`SELECT 1 FROM ${schema}.pragma_table_info('reservations') WHERE name = 'asked'`)
      .get()
  )
    db.exec(`ALTER TABLE ${schema}.reservations ADD COLUMN asked INTEGER`);
}

function openLedger() {
  mkdirSync(statePath(), { recursive: true });
  const db = new Database(join(statePath(), 'container-memory.db'));
  db.exec('PRAGMA busy_timeout = 30000');
  initialize(db);
  return db;
}

/** Undefined when neither the task nor a provider it needs declares any. */
export function containerNeed(task: Task, providers: Map<string, Provider>) {
  const declared = [
    task.containerGb,
    ...(task.needs ?? []).map((name) => providers.get(name)?.containerGb),
  ].filter((gb): gb is number => gb !== undefined);
  return declared.length ? declared.reduce((sum, gb) => sum + gb, 0) : undefined;
}

export type ContainerSnapshot = { limit: number; used: number };

export function containerFits({ limit, used }: ContainerSnapshot, wanted: number) {
  return used + Math.min(wanted, limit) <= limit + 1e-6;
}

function liveReservations(db: Database, schema = 'main') {
  const rows: Row[] = [];
  for (const row of db
    .query<Row, []>(`SELECT * FROM ${schema}.reservations ORDER BY sequence`)
    .all())
    if (processAlive(row.owner)) rows.push(row);
    else db.query(`DELETE FROM ${schema}.reservations WHERE run = ?`).run(row.run);
  return rows;
}

let unavailableUntil = -Infinity;

/** Observing capacity never joins a line or reserves memory. */
export function containerSnapshot(exclude?: string): ContainerSnapshot | undefined {
  if (performance.now() < unavailableUntil) return undefined;
  let limit: number;
  try {
    limit = containerLimit();
  } catch {
    // Admission reports why capacity is unavailable.
    unavailableUntil = performance.now() + 60_000;
    return undefined;
  }
  if (!existsSync(join(statePath(), 'container-memory.db'))) return { limit, used: 0 };
  using db = openLedger();
  return db
    .transaction(() => ({
      limit,
      used: liveReservations(db)
        .filter((row) => row.held && row.run !== exclude)
        .reduce((total, row) => total + row.gb, 0),
    }))
    .immediate();
}

export type ContainerClaim = {
  turn: (db: Database) => { admitted: boolean; front: boolean; priority: RunPriority };
  hold: (db: Database) => void;
  acquired: () => void;
};

type Share = { name: string; slot?: number; gb: number };
type Pressure = { priority: RunPriority; asked: number | null };

export class ContainerMemory {
  private initialized = false;
  private limit: number | undefined;
  private readonly run = crypto.randomUUID();
  private readonly waiter = crypto.randomUUID();
  private readonly shares = new Map<string, Share>();
  private readonly tasks = new Map<string, { gb: number; stacks: Map<string, Share> }>();
  private reportedAt = -Infinity;
  private unknownUntil = -Infinity;

  constructor(
    private readonly budget: CoreBudget,
    private readonly project: string,
    private readonly view: () => { tasks: Map<string, Task>; providers: Map<string, Provider> },
    private readonly providers: Providers,
    private readonly worker: boolean,
    private readonly priority: RunPriority = 'normal',
  ) {}

  private demand(id: string, slot?: number) {
    const task = this.view().tasks.get(id);
    if (!task) throw new Error(`undeclared task '${id}'`);
    const stacks = new Map<string, Share>();
    for (const name of task.needs ?? []) {
      const gb = this.view().providers.get(name)?.containerGb;
      if (gb !== undefined) stacks.set(this.providers.instanceKey(name, slot), { name, slot, gb });
    }
    return { gb: task.containerGb ?? 0, stacks };
  }

  fitting(ids: string[]) {
    const room = containerSnapshot(this.run);
    return new Set(
      ids.filter((id) => {
        const wanted = containerNeed(this.view().tasks.get(id) as Task, this.view().providers);
        return wanted === undefined || (room !== undefined && containerFits(room, wanted));
      }),
    );
  }

  private sum() {
    return (
      this.shares.values().reduce((sum, share) => sum + share.gb, 0) +
      this.tasks.values().reduce((sum, task) => sum + task.gb, 0)
    );
  }

  private write<T>(work: (db: Database) => T) {
    return this.budget.containers((db) => {
      if (!this.initialized) {
        initialize(db, 'containers');
        this.initialized = true;
      }
      return work(db);
    });
  }

  private rows(db: Database) {
    const rows = liveReservations(db, 'containers');
    for (const row of db
      .query<BackgroundRow, []>(
        'SELECT * FROM containers.background_reservations ORDER BY sequence',
      )
      .all()) {
      if (!processAlive(row.owner)) {
        db.query('DELETE FROM containers.background_reservations WHERE run = ?').run(row.run);
      } else if (Date.now() - row.asked >= backgroundPromotionMs) {
        const inserted = db
          .query(
            'INSERT INTO containers.reservations (run, project, owner, gb, held, asked) VALUES (?, ?, ?, ?, 0, ?)',
          )
          .run(row.run, row.project, row.owner, row.gb, row.asked);
        db.query('DELETE FROM containers.background_reservations WHERE run = ?').run(row.run);
        rows.push({ ...row, held: 0, sequence: Number(inserted.lastInsertRowid) });
      }
    }
    return rows;
  }

  request(
    id: string,
    slot?: number,
    priority = this.priority,
    wait = false,
  ): ContainerClaim | false | undefined {
    if (this.tasks.has(id)) return;
    const task = this.demand(id, slot);
    const added =
      task.gb +
      [...task.stacks].reduce(
        (sum, [key, share]) => sum + (this.shares.has(key) ? 0 : share.gb),
        0,
      );
    if (!added && !task.stacks.size) return;
    if (this.limit === undefined) {
      if (performance.now() < this.unknownUntil) return false;
      try {
        this.limit = containerLimit();
      } catch (error) {
        if (!this.worker) throw error;
        console.log(`container memory: leaving ${id}; ${(error as Error).message}`);
        this.unknownUntil = performance.now() + 60_000;
        return false;
      }
    }
    this.write(() => {});
    const limit = this.limit;
    const wanted = this.sum() + added;
    const gb = Math.min(wanted, limit) - Math.min(this.sum(), limit);
    return {
      turn: (db) => {
        if (!added) return { admitted: true, front: false, priority };
        const rows = this.rows(db);
        const mine = rows.find((row) => row.run === this.waiter);
        const background = priority === 'background' && !mine;
        const waiting = db
          .query<BackgroundRow, []>(
            'SELECT * FROM containers.background_reservations ORDER BY sequence',
          )
          .all();
        const queued = waiting.find((row) => row.run === this.waiter);
        const ahead = rows.filter(
          (row) =>
            !row.held && row.run !== this.waiter && row.sequence < (mine?.sequence ?? Infinity),
        );
        if (background)
          ahead.push(
            ...waiting
              .filter(
                (row) => row.run !== this.waiter && row.sequence < (queued?.sequence ?? Infinity),
              )
              .map((row) => ({ ...row, held: 0 })),
          );
        const held = rows.filter((row) => row.held);
        const used = held.reduce((sum, row) => sum + row.gb, 0);
        const admitted =
          !ahead.length &&
          containerFits({ used, limit }, gb) &&
          !(this.sum() > 0 && wanted > limit);
        if (!admitted && (!this.worker || wait)) {
          const table = background ? 'background_reservations' : 'reservations';
          const fields = background ? 'asked' : 'asked, held';
          const values = background ? '?' : '?, 0';
          db.query(
            `INSERT INTO containers.${table} (run, project, owner, gb, ${fields}) VALUES (?, ?, ?, ?, ${values}) ON CONFLICT(run) DO UPDATE SET gb = excluded.gb`,
          ).run(this.waiter, this.project, process.pid, Math.min(added, limit), Date.now());
        }
        if (!admitted && performance.now() - this.reportedAt >= 60_000) {
          this.reportedAt = performance.now();
          const list = (rows: Row[]) =>
            rows.map((row) => `${row.project} pid ${row.owner} ${row.gb.toFixed(1)} GB`).join(', ');
          console.log(
            `container memory: holding ${id}; needs ${Math.min(added, limit).toFixed(1)} of ${limit.toFixed(1)} GB; reserved: ${list(held) || 'none'}${ahead.length ? `; ahead in line: ${list(ahead)}` : ''}${background ? '; behind normal work' : ''}`,
          );
        }
        return {
          admitted,
          front: mine !== undefined || queued !== undefined,
          priority: background ? 'background' : priority === 'background' ? 'normal' : priority,
        };
      },
      hold: (db) => {
        this.record(db, wanted);
        this.leave(db);
      },
      acquired: () => {
        this.tasks.set(id, task);
        for (const [key, share] of task.stacks) this.shares.set(key, share);
        this.reportedAt = -Infinity;
      },
    };
  }

  private record(db: Database, gb = this.sum()) {
    if (!gb) db.query('DELETE FROM containers.reservations WHERE run = ?').run(this.run);
    else
      db.query(`INSERT INTO containers.reservations (run, project, owner, gb, held) VALUES (?, ?, ?, ?, 1)
      ON CONFLICT(run) DO UPDATE SET gb = excluded.gb`).run(
        this.run,
        this.project,
        process.pid,
        Math.min(gb, this.limit as number),
      );
  }

  release(id: string) {
    if (!this.tasks.delete(id)) return;
    for (const [key, share] of this.shares)
      if (
        !this.providers.attemptedInstance(share.name, share.slot) &&
        !this.providers.stopping(share.name, share.slot) &&
        ![...this.tasks.values()].some((task) => task.stacks.has(key))
      )
        this.shares.delete(key);
    this.write((db) => this.record(db));
  }

  used(name: string, slot?: number) {
    const key = this.providers.instanceKey(name, slot);
    return [...this.tasks.values()].some((task) => task.stacks.has(key));
  }

  stopped(name: string, slot?: number) {
    if (this.shares.delete(this.providers.instanceKey(name, slot)))
      this.write((db) => this.record(db));
  }

  pressure(): Pressure[] {
    if (!this.initialized) return [];
    return this.write((db) => {
      const rows = this.rows(db);
      const used = rows.filter((row) => row.held).reduce((sum, row) => sum + row.gb, 0);
      const waiting = db
        .query<BackgroundRow, []>('SELECT * FROM containers.background_reservations')
        .all();
      return [
        ...rows.filter((row) => !row.held).map((row) => ({ ...row, priority: 'normal' as const })),
        ...waiting.map((row) => ({ ...row, priority: 'background' as const })),
      ]
        .filter((row) => !containerFits({ used, limit: this.limit as number }, row.gb))
        .map(({ priority, asked }) => ({ priority, asked }));
    });
  }

  protects(
    id: string,
    slot: number | undefined,
    pressure: Pressure[],
    ready: number,
    priority = this.priority,
  ) {
    const task = this.demand(id, slot);
    const added =
      task.gb +
      [...task.stacks].reduce(
        (sum, [key, share]) => sum + (this.shares.has(key) ? 0 : share.gb),
        0,
      );
    const room = containerSnapshot();
    return (
      (!added || (room !== undefined && containerFits(room, added))) &&
      pressure.every(
        (waiter) =>
          (priority !== 'background' && waiter.priority === 'background') ||
          (priority === waiter.priority && waiter.asked !== null && ready < waiter.asked),
      )
    );
  }

  forgetWaiting() {
    if (this.initialized) this.write((db) => this.leave(db));
  }

  private leave(db: Database) {
    db.query('DELETE FROM containers.reservations WHERE run = ?').run(this.waiter);
    db.query('DELETE FROM containers.background_reservations WHERE run = ?').run(this.waiter);
  }

  close() {
    if (this.initialized)
      this.write((db) => {
        this.leave(db);
        db.query('DELETE FROM containers.reservations WHERE run = ?').run(this.run);
      });
  }
}
