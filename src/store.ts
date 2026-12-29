import { lookup, newestResult, type Proof } from './store-proof';

export { lookup } from './store-proof';

import { storeConfig } from './config';
import { Jobs } from './jobs';
import { expireTails } from './jobs-schema';
import { postgres, UnreachableStore } from './postgres';
import { sqlite } from './sqlite';
import { initialize } from './store-schema';

export type Sharing = 'local' | 'shared' | 'not shared' | 'sharing uncertain';
export type Outcome = 'green' | 'red' | 'incomplete';
export type Value = string | number | null;
export type Query = <T = Record<string, unknown>>(sql: string, ...values: Value[]) => Promise<T[]>;
export interface Backend {
  query: Query;
  transaction<T>(lock: string, work: (query: Query) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  remote: boolean;
}

export function localDay(date = new Date()) {
  return `${String(date.getFullYear()).padStart(4, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

type HistoryResult = {
  task: string;
  outcome: Outcome;
  seconds: number | null;
  cpu_seconds: number | null;
  peak_gb: number | null;
  held_seconds: number | null;
  finished_at: string;
  dimension_value: string | null;
};
type Skip = { task: string; day: string; count: number };

export class Store {
  private closed = false;
  offline = false;
  private constructor(
    private readonly local: Backend,
    private readonly remote?: Backend,
    private readonly requiredShared = false,
  ) {}

  static async open(project: string, requiredShared = false, command = 'post') {
    const { url, excluded } = storeConfig(project);
    if (requiredShared && (!url || excluded))
      throw new Error(
        `${command} requires a shared store${excluded ? `: ${excluded.split(';')[0]}` : ''}`,
      );
    if (excluded) console.error(excluded);
    const local = sqlite();
    const store = new Store(local, url === undefined ? undefined : postgres(url), requiredShared);
    try {
      await initialize(local);
      if (store.remote) {
        try {
          await initialize(store.remote);
          if (requiredShared) await expireTails(store.remote.query);
        } catch (error) {
          store.fallback(error);
        }
      }
      return store;
    } catch (error) {
      try {
        await store.close();
      } catch {}
      throw error;
    }
  }

  /** A failed close must not replace the first error. */
  static async use<T>(project: string, work: (store: Store) => Promise<T>) {
    const store = await Store.open(project);
    try {
      return await work(store);
    } catch (error) {
      try {
        await store.close();
      } catch {}
      throw error;
    } finally {
      await store.close();
    }
  }

  get shared() {
    if (!this.remote || this.offline) throw new Error('shared store is unavailable');
    return this.remote;
  }

  private fallback(error: unknown) {
    if (this.requiredShared || !(error instanceof UnreachableStore)) throw error;
    // Queries sent together fail together; one of them says so.
    if (this.offline) return;
    this.offline = true;
    console.error(`store unreachable (${error.message}); using this machine's own proofs`);
  }

  async proof(project: string, task: string, key: string) {
    if (this.remote && !this.offline) {
      try {
        const proof = await lookup(project, task, key, this.remote.query, false);
        await this.observe(project, task, key, this.remote.query, proof);
        const [red] = await this.local.query<{ red_commit: string; red_host: string }>(
          `SELECT r."commit" AS red_commit, r.host AS red_host
          FROM unshared_reds u JOIN results r ON r.id = u.result_id
          WHERE u.project = ? AND u.task = ? AND u.key = ?`,
          project,
          task,
          key,
        );
        return proof && red ? { ...proof, ...red } : proof;
      } catch (error) {
        this.fallback(error);
      }
    }
    return lookup(project, task, key, this.local.query, true);
  }

  async sharedProof(project: string, task: string, key: string) {
    if (!this.remote || this.offline) return;
    try {
      const proof = await lookup(project, task, key, this.remote.query, false);
      return proof && !proof.red_commit ? proof : undefined;
    } catch (error) {
      this.fallback(error);
    }
  }

  async newestResult(project: string, task: string, key: string, platforms: string[]) {
    const local = await newestResult(project, task, key, platforms, this.local.query);
    if (this.remote && !this.offline) {
      try {
        const shared = await newestResult(project, task, key, platforms, this.remote.query);
        if (shared && (!local || shared.finished_at > local.finished_at)) return shared;
      } catch (error) {
        this.fallback(error);
      }
    }
    return local;
  }

  async newestRedJob(project: string, task: string, key: string) {
    if (!this.remote || this.offline) return;
    try {
      return await new Jobs(this.remote).newestRed(project, task, key);
    } catch (error) {
      this.fallback(error);
    }
  }

  async proofHistory(project: string, task: string) {
    return this.sharedThenLocal((query) => this.lookupHistory(project, task, query));
  }

  private async sharedThenLocal<T>(read: (query: Query) => Promise<T>) {
    if (this.remote && !this.offline) {
      try {
        return await read(this.remote.query);
      } catch (error) {
        this.fallback(error);
      }
    }
    return read(this.local.query);
  }

  private async lookupHistory(project: string, task: string, query: Query) {
    return query<{
      key: string;
      env_hashes: string | null;
      commit: string;
      host: string;
      finished_at: string;
    }>(
      `SELECT p.key, p.env_hashes, r."commit", r.host, r.finished_at FROM proofs p JOIN results r
      ON r.id = p.result_id AND r.project = p.project AND r.task = p.task
      WHERE p.project = ? AND p.task = ?
      ORDER BY r.finished_at DESC, p.result_id DESC`,
      project,
      task,
    );
  }

  private async observe(project: string, task: string, key: string, query: Query, proof?: Proof) {
    let red = proof;
    if (!proof) {
      [red] = await query<Proof>(
        `SELECT r."commit" AS red_commit, r.host AS red_host
        FROM contradictions c JOIN results r ON r.id = c.red_result
        WHERE c.project = ? AND c.task = ? AND c.key = ? AND c.deleted_proof = 1 LIMIT 1`,
        project,
        task,
        key,
      );
    }
    if (red?.red_commit) {
      await this.local.query(
        `INSERT OR IGNORE INTO observed_contests
        (result_id, red_commit, red_host)
        SELECT result_id, ?, ? FROM proofs WHERE project = ? AND task = ? AND key = ?`,
        red.red_commit,
        red.red_host,
        project,
        task,
        key,
      );
    }
  }

  async record(
    project: string,
    task: string,
    key: string,
    outcome: Outcome,
    seconds: number | null,
    host: string,
    commit: string,
    dirty: boolean,
    dirtyInputs: boolean,
    envHashes: [string, string][],
    dimensionValues: [string, string][],
    mode: 'ordinary' | 'super' = 'ordinary',
    rerunReason?: string,
    cpuSeconds: number | null = null,
    heldSeconds: number | null = null,
    peakGb: number | null = null,
  ): Promise<{ sharing: Sharing; deletedLocal: boolean; deletedShared: boolean }> {
    const finishedAt = new Date().toISOString();
    const write = async (backend: Backend) =>
      backend.transaction(JSON.stringify([project, task, key]), async (query) => {
        const [result] = await query<{ id: number | string }>(
          `
        INSERT INTO results (project, task, key, outcome, seconds, host, "commit", dirty, finished_at, rerun_reason, cpu_seconds, held_seconds, peak_gb, platform)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id
      `,
          project,
          task,
          key,
          outcome,
          seconds,
          host,
          commit,
          Number(dirty),
          finishedAt,
          rerunReason ?? null,
          cpuSeconds,
          heldSeconds,
          peakGb,
          process.platform,
        );
        if (!result) throw new Error('store did not return the inserted result');
        for (const [name, value] of dimensionValues)
          await query('INSERT INTO dimension_values VALUES (?, ?, ?)', result.id, name, value);
        if (outcome === 'green' && !dirty)
          await query(
            `
          INSERT INTO proofs (project, task, key, result_id, env_hashes) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT (project, task, key) DO UPDATE SET
            result_id = excluded.result_id, env_hashes = excluded.env_hashes
        `,
            project,
            task,
            key,
            result.id,
            JSON.stringify(envHashes),
          );
        let deleted = false;
        if (outcome === 'red' && !dirtyInputs) {
          const proof = await lookup(project, task, key, query, !backend.remote);
          if (proof) {
            deleted = mode === 'super' || proof.red_commit !== null;
            await query(
              `
          INSERT INTO contradictions
            (project, task, key, green_result, red_result, kind, deleted_proof, recorded_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `,
              project,
              task,
              key,
              proof.result_id,
              result.id,
              mode,
              Number(deleted),
              finishedAt,
            );
            if (deleted)
              await query(
                `DELETE FROM proofs WHERE project = ? AND task = ? AND key = ? AND result_id = ?`,
                project,
                task,
                key,
                proof.result_id,
              );
          }
        }
        if (!backend.remote) {
          if (outcome === 'red' && !dirtyInputs)
            await query(
              `INSERT INTO unshared_reds (project, task, key, result_id) VALUES (?, ?, ?, ?)
              ON CONFLICT (project, task, key) DO UPDATE SET result_id = excluded.result_id`,
              project,
              task,
              key,
              result.id,
            );
          if (outcome === 'green' && !dirty)
            await query(
              'DELETE FROM unshared_reds WHERE project = ? AND task = ? AND key = ?',
              project,
              task,
              key,
            );
        }
        if (backend.remote) {
          const proof = await lookup(project, task, key, query, false);
          await this.observe(project, task, key, query, proof);
        }
        return { id: result.id, deleted };
      });
    const local = await write(this.local);
    const result = { deletedLocal: local.deleted, deletedShared: false };
    if (!this.remote) return { ...result, sharing: 'local' };
    if (this.offline) return { ...result, sharing: 'not shared' };
    try {
      const remote = await write(this.remote);
      await this.local.query('DELETE FROM unshared_reds WHERE result_id = ?', local.id);
      return { ...result, deletedShared: remote.deleted, sharing: 'shared' };
    } catch (error) {
      this.fallback(error);
      return { ...result, sharing: 'sharing uncertain' };
    }
  }

  async skip(project: string, tasks: string[]) {
    if (!tasks.length) return;
    const day = localDay();
    const statement = `INSERT INTO skips (project, task, day, count) VALUES
      ${tasks.map(() => '(?, ?, ?, 1)').join(', ')}
      ON CONFLICT (project, task, day) DO UPDATE SET count = skips.count + excluded.count`;
    const values = tasks.flatMap((task) => [project, task, day]);
    await this.local.query(statement, ...values);
    if (this.remote && !this.offline) {
      try {
        await this.remote.query(statement, ...values);
      } catch (error) {
        this.fallback(error);
      }
    }
  }

  async invalidate(
    project: string,
    task: string,
    selected: string | undefined,
    host: string,
    commit: string,
  ) {
    const finishedAt = new Date().toISOString();
    const write = async (backend: Backend) => {
      const keys =
        selected === undefined
          ? await backend.query<{ key: string }>(
              'SELECT key FROM proofs WHERE project = ? AND task = ?',
              project,
              task,
            )
          : [{ key: selected }];
      let deleted = 0;
      for (const { key } of keys) {
        deleted += await backend.transaction(
          JSON.stringify([project, task, key]),
          async (query) => {
            const proof = await lookup(project, task, key, query, !backend.remote);
            if (!proof) return 0;
            const [result] = await query<{ id: number | string }>(
              `INSERT INTO results (project, task, key, outcome, seconds, host, "commit", dirty, finished_at)
            VALUES (?, ?, ?, 'manual', NULL, ?, ?, 0, ?) RETURNING id`,
              project,
              task,
              key,
              host,
              commit,
              finishedAt,
            );
            if (!result) throw new Error('store did not return the inserted result');
            await query(
              `INSERT INTO contradictions
            (project, task, key, green_result, red_result, kind, deleted_proof, recorded_at)
            VALUES (?, ?, ?, ?, ?, 'manual', 1, ?)`,
              project,
              task,
              key,
              proof.result_id,
              result.id,
              finishedAt,
            );
            await query(
              'DELETE FROM proofs WHERE project = ? AND task = ? AND key = ?',
              project,
              task,
              key,
            );
            return 1;
          },
        );
      }
      return deleted;
    };
    const local = await write(this.local);
    if (!this.remote) return { local };
    if (!this.offline) {
      try {
        return { local, shared: await write(this.remote) };
      } catch (error) {
        this.fallback(error);
      }
    }
    throw new Error(`deleted ${local} local proof(s); shared proof may survive`);
  }

  async flakes(project: string, start: string) {
    const read = async (query: Query) =>
      (
        await query<{
          task: string;
          ordinary: number | string;
          super: number | string;
        }>(
          `SELECT task,
      SUM(CASE WHEN kind = 'ordinary' THEN 1 ELSE 0 END) AS ordinary,
      SUM(CASE WHEN kind = 'super' THEN 1 ELSE 0 END) AS super
      FROM contradictions WHERE project = ? AND recorded_at >= ?
      AND kind IN ('ordinary', 'super') GROUP BY task ORDER BY ordinary DESC, task ASC`,
          project,
          start,
        )
      ).map((row) => ({
        task: row.task,
        ordinary: Number(row.ordinary),
        super: Number(row.super),
      }));
    return this.sharedThenLocal(read);
  }

  /** Name `tasks` unless every one is needed: a long history is hundreds of megabytes in memory. */
  async history(
    project: string,
    start: string,
    end: string,
    { dimension, tasks }: { dimension?: string; tasks?: string[] } = {},
  ) {
    const only = !tasks
      ? ''
      : tasks.length
        ? `AND r.task IN (${tasks.map(() => '?').join(', ')})`
        : 'AND 1 = 0';
    const read = async (query: Query) => ({
      results: await query<HistoryResult>(
        `SELECT r.task, r.outcome, r.seconds, r.cpu_seconds, r.held_seconds, r.peak_gb, r.finished_at, d.value AS dimension_value
        FROM results r LEFT JOIN dimension_values d ON d.result_id = r.id AND d.name = ?
        WHERE r.project = ? AND r.outcome <> 'manual' ${only}`,
        dimension ?? null,
        project,
        ...(tasks ?? []),
      ),
      skips: await query<Skip>(
        'SELECT task, day, count FROM skips WHERE project = ? AND day >= ? AND day < ?',
        project,
        start,
        end,
      ),
    });
    return this.sharedThenLocal(read);
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    const results = await Promise.allSettled([this.local.close(), this.remote?.close()]);
    for (const [index, result] of results.entries()) {
      if (result.status === 'fulfilled') continue;
      if (index === 1 && this.offline && result.reason instanceof UnreachableStore) continue;
      throw result.reason;
    }
  }
}
