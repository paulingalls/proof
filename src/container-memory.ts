import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { positiveDecimal, statePath } from './config';
import { backgroundPromotionMs, type RunPriority } from './core-budget';
import type { Provider, Task } from './declarations';
import type { Lanes } from './lanes';
import { processAlive } from './process-table';

type Row = {
  sequence: number;
  run: string;
  project: string;
  owner: number;
  gb: number;
  held: number;
};

type BackgroundRow = Omit<Row, 'held'> & { asked: number };

/** On Linux containers use the host's own memory, which the core budget already watches. */
export function containerLimit() {
  const set = positiveDecimal('PROOF_CONTAINER_GB');
  if (set !== undefined) return set;
  if (process.platform === 'linux') return Number.POSITIVE_INFINITY;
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

function openLedger() {
  mkdirSync(statePath(), { recursive: true });
  const db = new Database(join(statePath(), 'container-memory.db'));
  db.exec('PRAGMA busy_timeout = 30000');
  db.exec(`CREATE TABLE IF NOT EXISTS reservations (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, run TEXT NOT NULL UNIQUE,
      project TEXT NOT NULL, owner INTEGER NOT NULL, gb REAL NOT NULL, held INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS background_reservations (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, run TEXT NOT NULL UNIQUE,
      project TEXT NOT NULL, owner INTEGER NOT NULL, gb REAL NOT NULL, asked INTEGER NOT NULL
    )`);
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

function liveReservations(db: Database) {
  const rows: Row[] = [];
  for (const row of db.query<Row, []>('SELECT * FROM reservations ORDER BY sequence').all())
    if (processAlive(row.owner)) rows.push(row);
    else db.query('DELETE FROM reservations WHERE run = ?').run(row.run);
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
  if (limit === Number.POSITIVE_INFINITY) return { limit, used: 0 };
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

/**
 * Holds a run until the containers it will need fit beside those other runs reserved. A run reserves
 * all of them before its first: two runs that each held half would wait for each other forever.
 * The line is of runs, so it is not in the core budget's ledger, whose line is of tasks.
 */
export class ContainerMemory {
  private db: Database | undefined;
  private limit: number | undefined;
  private readonly run = crypto.randomUUID();
  private readonly providers = new Map<string, number>();
  private readonly running = new Map<string, number>();
  /** The largest task's share, kept while tasks remain so that one can always start. */
  private largest = 0;
  private reserved = 0;
  private inLine = false;
  /** The job a worker keeps its place in line for. */
  private awaited: string | undefined;
  private unknownUntil = -Infinity;
  private readonly checkedAt = new Map<string, number>();
  private reportedAt = -Infinity;

  constructor(
    private readonly project: string,
    private readonly view: () => { tasks: Map<string, Task>; providers: Map<string, Provider> },
    private readonly lanes: Lanes,
    private readonly worker: boolean,
    private readonly priority: RunPriority = 'normal',
  ) {}

  private task(id: string) {
    const task = this.view().tasks.get(id);
    if (!task) throw new Error(`undeclared task '${id}'`);
    return task;
  }

  private stacks(id: string) {
    return (this.task(id).needs ?? []).flatMap((name) => {
      const provider = this.view().providers.get(name);
      return provider?.containerGb === undefined ? [] : [{ name, provider }];
    });
  }

  declares(id: string) {
    return this.task(id).containerGb !== undefined || this.stacks(id).length > 0;
  }

  fitting(ids: string[]) {
    let room: ContainerSnapshot | undefined;
    let read = false;
    return new Set(
      ids.filter((id) => {
        const wanted = containerNeed(this.task(id), this.view().providers);
        if (wanted === undefined) return true;
        if (!read) {
          room = containerSnapshot(this.run);
          read = true;
        }
        return room !== undefined && containerFits(room, wanted);
      }),
    );
  }

  private sum(largest = this.largest) {
    return this.providers.values().reduce((total, gb) => total + gb, 0) + largest;
  }

  /** Adds what these tasks' providers need, one instance for each lane slot they can use. */
  private include(ids: string[]) {
    const users = new Map<string, number>();
    for (const id of ids)
      for (const { name, provider } of this.stacks(id)) {
        const count = (users.get(name) ?? 0) + 1;
        users.set(name, count);
        const slots =
          provider.lane === undefined ? 1 : Math.min(count, this.lanes.capacity(provider.lane));
        const gb = slots * (provider.containerGb as number);
        this.providers.set(name, Math.max(this.providers.get(name) ?? 0, gb));
      }
    for (const id of ids) this.largest = Math.max(this.largest, this.task(id).containerGb ?? 0);
  }

  /** Whether the task may start now; `others` are the run's other tasks still to finish. */
  admit(
    id: string,
    others: { waiting: string[]; active: string[] },
    priority = this.priority,
    wait = false,
  ) {
    if (!this.declares(id)) return true;
    const own = this.task(id).containerGb ?? 0;
    if (this.limit === undefined) {
      if (performance.now() < this.unknownUntil) return false;
      try {
        this.limit = containerLimit();
      } catch (error) {
        if (!this.worker) throw error;
        // Thrown, it would end the worker, whose restart would take the same job.
        console.log(`container memory: leaving ${id}; ${(error as Error).message}`);
        this.unknownUntil = performance.now() + 60_000;
        return false;
      }
    }
    if (this.limit === Number.POSITIVE_INFINITY) return true;
    const before = { providers: new Map(this.providers), largest: this.largest };
    if (this.worker) this.include([...others.active, id]);
    else if (!this.reserved) this.include([...others.waiting, ...others.active, id]);
    else this.include([id]);
    const together = this.running.values().reduce((total, gb) => total + gb, 0) + own;
    const needed = this.sum();
    const wanted = this.sum(Math.max(this.largest, together));
    let admitted = true;
    if (!this.reserved)
      admitted = this.take(id, wanted, this.worker && !wait ? 'try' : 'wait', priority);
    else {
      // What only a mid-run edit can add is already promised to nobody: waiting could deadlock.
      if (needed > this.reserved && !this.worker) this.take(id, needed, 'force', priority);
      if (wanted > this.reserved) admitted = this.take(id, wanted, 'try', priority);
    }
    if (admitted) return true;
    if (this.worker || !this.reserved) {
      this.providers.clear();
      for (const [name, gb] of before.providers) this.providers.set(name, gb);
      this.largest = before.largest;
    }
    return false;
  }

  get holding() {
    return this.reserved > 0;
  }

  started(id: string) {
    const gb = this.task(id).containerGb;
    if (gb !== undefined) this.running.set(id, gb);
  }

  /** Returns the shares of providers that have stopped and of tasks that are done. */
  settle(needed: Set<string>, remaining: string[], remote: Set<string>, finished?: string) {
    if (finished !== undefined) this.running.delete(finished);
    if (!this.reserved) {
      // Its container tasks all went to other hosts, or a worker lost the one job it may wait
      // for: its place would hold up the runs behind it.
      const lost = this.awaited !== undefined && !remaining.includes(this.awaited);
      if (this.inLine && (lost || !remaining.some((id) => !remote.has(id) && this.declares(id))))
        this.leave();
      return;
    }
    for (const name of this.providers.keys()) if (!needed.has(name)) this.providers.delete(name);
    const together = this.running.values().reduce((total, gb) => total + gb, 0);
    const kept = this.worker
      ? [...this.running.values()]
      : remaining.map((id) => this.view().tasks.get(id)?.containerGb ?? 0);
    this.largest = Math.min(this.largest, Math.max(0, ...kept));
    const left = this.sum(Math.max(this.largest, together));
    if (left > 0 && left < this.reserved) this.take('', left, 'force');
    else if (left <= 0) this.leave();
  }

  private open() {
    if (this.db) return this.db;
    const db = openLedger();
    this.db = db;
    return db;
  }

  /** `wait` keeps a place in line, `try` does not, and `force` always succeeds. */
  private take(
    id: string,
    wanted: number,
    mode: 'wait' | 'try' | 'force',
    priority = this.priority,
  ) {
    const limit = this.limit as number;
    // Per task on a worker: a job too large must not keep a smaller one from being tried.
    const check = mode === 'wait' ? '' : id;
    if (mode !== 'force' && performance.now() - (this.checkedAt.get(check) ?? -Infinity) < 500)
      return false;
    // More than Docker has can only run alone; a run already holding that much adds nothing to it.
    if (mode === 'try' && this.reserved && wanted > limit) return false;
    const gb = Math.min(wanted, limit);
    const db = this.open();
    const { admitted, ahead, held } = db
      .transaction(() => {
        const rows = liveReservations(db);
        let mine = rows.find((row) => row.run === this.run);
        let background = priority === 'background' && (!mine || mine.held === 1);
        const waiting: BackgroundRow[] = [];
        if (background) {
          for (const row of db
            .query<BackgroundRow, []>('SELECT * FROM background_reservations ORDER BY sequence')
            .all()) {
            if (row.run === this.run || processAlive(row.owner)) waiting.push(row);
            else db.query('DELETE FROM background_reservations WHERE run = ?').run(row.run);
          }
          const queued = waiting.find((row) => row.run === this.run);
          if (queued && Date.now() - queued.asked >= backgroundPromotionMs) {
            const inserted = db
              .query(
                'INSERT INTO reservations (run, project, owner, gb, held) VALUES (?, ?, ?, ?, 0)',
              )
              .run(this.run, this.project, process.pid, gb);
            db.query('DELETE FROM background_reservations WHERE run = ?').run(this.run);
            mine = { ...queued, sequence: Number(inserted.lastInsertRowid), gb, held: 0 };
            rows.push(mine);
            background = false;
          }
        }
        const others = rows.filter((row) => row !== mine);
        const place = mine && !mine.held ? mine.sequence : Infinity;
        const ahead: (Row | BackgroundRow)[] = others.filter(
          (row) => !row.held && row.sequence < place,
        );
        if (background) {
          const queued = waiting.find((row) => row.run === this.run);
          ahead.push(...waiting.filter((row) => row.sequence < (queued?.sequence ?? Infinity)));
        }
        const held = others.filter((row) => row.held);
        const used = held.reduce((total, row) => total + row.gb, 0);
        const admitted = mode === 'force' || (!ahead.length && containerFits({ used, limit }, gb));
        if (admitted || (mode === 'wait' && !background))
          db.query(`INSERT INTO reservations (run, project, owner, gb, held) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(run) DO UPDATE SET gb = excluded.gb, held = excluded.held`).run(
            this.run,
            this.project,
            process.pid,
            gb,
            admitted ? 1 : 0,
          );
        if (admitted) db.query('DELETE FROM background_reservations WHERE run = ?').run(this.run);
        else if (mode === 'wait' && background)
          db.query(`INSERT INTO background_reservations (run, project, owner, gb, asked) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(run) DO UPDATE SET gb = excluded.gb`).run(
            this.run,
            this.project,
            process.pid,
            gb,
            Date.now(),
          );
        return { admitted, ahead, held };
      })
      .immediate();
    if (admitted) {
      this.reserved = wanted;
      this.inLine = false;
      this.checkedAt.clear();
      return true;
    }
    if (mode === 'wait') {
      this.inLine = true;
      if (this.worker) this.awaited = id;
    }
    this.checkedAt.set(check, performance.now());
    if (performance.now() - this.reportedAt >= 60_000) {
      this.reportedAt = performance.now();
      const list = (rows: Pick<Row, 'project' | 'owner' | 'gb'>[]) =>
        rows.map((row) => `${row.project} pid ${row.owner} ${row.gb.toFixed(1)} GB`).join(', ');
      console.log(
        `container memory: holding ${id}; needs ${gb.toFixed(1)} of ${limit.toFixed(1)} GB; reserved: ${list(held) || 'none'}${ahead.length ? `; ahead in line: ${list(ahead)}` : ''}${priority === 'background' ? '; behind normal work' : ''}`,
      );
    }
    return false;
  }

  /** Needing containers again, the run joins the end of the line. */
  private leave() {
    this.db?.query('DELETE FROM reservations WHERE run = ?').run(this.run);
    this.db?.query('DELETE FROM background_reservations WHERE run = ?').run(this.run);
    this.reserved = 0;
    this.inLine = false;
    this.awaited = undefined;
  }

  close() {
    try {
      this.leave();
    } finally {
      this.db?.close();
      this.db = undefined;
    }
  }
}
