import type { CoreUsage } from './core-budget';
import type { Backend, Outcome, Query } from './store';

const leaseSeconds = 90;
export const renewalMilliseconds = 20_000;

export class LostClaim extends Error {
  constructor(readonly id: string) {
    super(`claim ownership lost for job ${id}`);
  }
}

export type JobKind = 'ordinary' | 'fresh';

export type Job = {
  kind: JobKind;
  id: string;
  project: string;
  commit: string;
  task: string;
  key: string;
  price: number | null;
  platforms: string;
  poster_host: string;
  posted_at: string;
  log_public_key: string | null;
  tail_payload: string | null;
  tail_created_at: string | null;
  tail_reason: string | null;
  tail_path: string | null;
  claim_host: string | null;
  claimed_at: string | null;
  claim_token: string | null;
  renewed_at: string | null;
  lease_lapses: number;
  rerun_reason: string | null;
  outcome: Outcome | null;
  finishing_host: string | null;
  finished_at: string | null;
  generated: string | null;
};

export type Worker = {
  kind: JobKind;
  project: string;
  host: string;
  platform: string;
  capacity: number;
  claimed: number;
  proof_version: string;
  no_room: string | null;
  seen_at: string;
  live: boolean;
};

type StoredJob = Omit<Job, 'kind'>;
type StoredWorker = Omit<Worker, 'kind'>;

function encode(value: string, kind: JobKind) {
  return kind === 'fresh' ? `fresh:${value}` : value;
}

function decodeJob(row: StoredJob): Job {
  const fresh = row.key.startsWith('fresh:');
  return {
    ...row,
    kind: fresh ? 'fresh' : 'ordinary',
    key: fresh ? row.key.slice(6) : row.key,
    platforms: fresh
      ? JSON.stringify(JSON.parse(row.platforms).map((platform: string) => platform.slice(6)))
      : row.platforms,
  };
}

export async function initializeJobs(query: Query) {
  await query(`CREATE TABLE IF NOT EXISTS workers (
    project TEXT NOT NULL, host TEXT NOT NULL, platform TEXT NOT NULL,
    capacity BIGINT NOT NULL CHECK (capacity > 0),
    claimed DOUBLE PRECISION NOT NULL CHECK (claimed >= 0),
    proof_version TEXT NOT NULL, seen_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (project, host)
  )`);
  const room = await query(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'workers' AND column_name = 'no_room'",
  );
  if (!room.length) await query('ALTER TABLE workers ADD COLUMN no_room TEXT');
  await query(
    'CREATE TABLE IF NOT EXISTS log_readers (public_key TEXT PRIMARY KEY, host TEXT NOT NULL)',
  );
  await query(`CREATE TABLE IF NOT EXISTS jobs (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    project TEXT NOT NULL, "commit" TEXT NOT NULL, task TEXT NOT NULL, key TEXT NOT NULL,
    platforms TEXT NOT NULL, poster_host TEXT NOT NULL, posted_at TEXT NOT NULL,
    claim_host TEXT, claimed_at TEXT,
    outcome TEXT CHECK (outcome IN ('green', 'red', 'incomplete')),
    finishing_host TEXT, finished_at TEXT,
    CHECK ((outcome IS NULL AND finishing_host IS NULL AND finished_at IS NULL) OR
      (outcome IS NOT NULL AND finishing_host IS NOT NULL AND finished_at IS NOT NULL))
  )`);
  const existing = await query<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'jobs'",
  );
  const additions = {
    log_public_key: 'TEXT',
    tail_payload: 'TEXT',
    tail_created_at: 'TIMESTAMPTZ',
    tail_reason: 'TEXT',
    tail_path: 'TEXT',
    claim_token: 'TEXT',
    rerun_reason: 'TEXT',
    price: 'DOUBLE PRECISION',
    generated: 'TEXT',
    renewed_at: 'TIMESTAMPTZ',
    lease_lapses: 'INTEGER NOT NULL DEFAULT 0 CHECK (lease_lapses >= 0)',
  };
  for (const [column, definition] of Object.entries(additions))
    if (!existing.some((row) => row.column_name === column))
      await query(`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS ${column} ${definition}`);
  const expired =
    "tail_created_at < clock_timestamp() - interval '7 days' AND tail_payload IS NOT NULL";
  // Avoid a write lock on every open while the schema advisory lock is held.
  if ((await query(`SELECT id FROM jobs WHERE ${expired} LIMIT 1`)).length)
    await query(`UPDATE jobs SET tail_payload = NULL, tail_path = NULL, tail_reason = 'expired'
      WHERE ${expired}`);
  const index = await query(
    "SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'jobs_open_key'",
  );
  if (!index.length)
    await query('CREATE UNIQUE INDEX jobs_open_key ON jobs (project, key) WHERE outcome IS NULL');
}

const columns =
  'id::text AS id, project, "commit", task, key, price, platforms, poster_host, posted_at, log_public_key, tail_payload, tail_created_at::text AS tail_created_at, tail_reason, tail_path, claim_host, claimed_at, claim_token, renewed_at::text AS renewed_at, lease_lapses, rerun_reason, outcome, finishing_host, finished_at, generated';

function eligibility(
  project: string,
  platform: string | undefined,
  declined: string[],
  kind: JobKind,
) {
  // Bun encodes a jsonb-bound string as a JSON string; bind the serialized list as text.
  return {
    predicate: `project = ? AND outcome IS NULL AND claim_host IS NULL
      AND claim_token IS NULL
      ${platform === undefined ? `AND key ${kind === 'fresh' ? 'LIKE' : 'NOT LIKE'} 'fresh:%'` : 'AND platforms::jsonb @> ?::text::jsonb'}
      ${declined.length ? `AND id NOT IN (${declined.map(() => '?').join(', ')})` : ''}`,
    values: [
      project,
      ...(platform === undefined ? [] : [JSON.stringify([encode(platform, kind)])]),
      ...declined,
    ],
  };
}

export class Jobs {
  private readonly query: Query;
  constructor(private readonly backend: Backend) {
    this.query = backend.query;
  }

  /** Failed jobs' log tails can be read with this key from now on. */
  async addLogReader(host: string, publicKey: string) {
    await this.query(
      'INSERT INTO log_readers (public_key, host) VALUES (?, ?) ON CONFLICT DO NOTHING',
      publicKey,
      host,
    );
  }

  async logReaders() {
    const rows = await this.query<{ public_key: string }>('SELECT public_key FROM log_readers');
    return rows.map((row) => row.public_key);
  }

  async newestRed(project: string, task: string, key: string) {
    const [row] = await this.query<StoredJob>(
      `SELECT ${columns} FROM jobs WHERE project = ? AND task = ? AND key IN (?, ?)
       AND outcome = 'red' ORDER BY finished_at DESC LIMIT 1`,
      project,
      task,
      key,
      encode(key, 'fresh'),
    );
    return row && decodeJob(row);
  }

  async registerWorker(
    project: string,
    host: string,
    platform: string,
    version: string,
    usage: CoreUsage,
    kind: JobKind = 'ordinary',
    noRoom?: string,
  ) {
    await this.query(
      `INSERT INTO workers (project, host, platform, capacity, claimed, proof_version, no_room, seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, clock_timestamp())
       ON CONFLICT (project, host) DO UPDATE SET platform = excluded.platform,
       capacity = excluded.capacity, claimed = excluded.claimed,
       proof_version = excluded.proof_version, no_room = excluded.no_room, seen_at = excluded.seen_at`,
      project,
      encode(host, kind),
      encode(platform, kind),
      usage.capacity,
      usage.claimed,
      version,
      noRoom ?? null,
    );
  }

  async removeWorker(project: string, host: string, kind: JobKind = 'ordinary') {
    await this.query(
      'DELETE FROM workers WHERE project = ? AND host = ?',
      project,
      encode(host, kind),
    );
  }

  /** Every project's live workers: any of them shows what version this store has seen at work. */
  async liveVersions() {
    const rows = await this.query<{ proof_version: string }>(
      `SELECT DISTINCT proof_version FROM workers
       WHERE seen_at > clock_timestamp() - interval '${leaseSeconds} seconds'`,
    );
    return rows.map((row) => row.proof_version);
  }

  async workers(project: string) {
    const rows = await this.query<StoredWorker>(
      `SELECT project, host, platform, capacity::double precision AS capacity, claimed, proof_version, no_room, seen_at::text AS seen_at,
       seen_at > clock_timestamp() - interval '${leaseSeconds} seconds' AS live
       FROM workers WHERE project = ? ORDER BY host`,
      project,
    );
    return rows.map((row): Worker => {
      const fresh = row.platform.startsWith('fresh:');
      return {
        ...row,
        kind: fresh ? 'fresh' : 'ordinary',
        host: fresh ? row.host.slice(6) : row.host,
        platform: fresh ? row.platform.slice(6) : row.platform,
      };
    });
  }

  async post(
    project: string,
    commit: string,
    host: string,
    candidates: {
      task: string;
      key: string;
      platforms: string[];
      reason?: string;
      price?: number;
    }[],
    publicKey?: string,
    kind: JobKind = 'ordinary',
    generated?: string,
  ) {
    return this.backend.transaction(JSON.stringify(['jobs', project]), async (query) => {
      // The connection keeps their order, so ids still follow the declarations.
      return Promise.all(
        candidates.map(({ task, key, platforms, reason: rerunReason, price }) =>
          this.postOne(
            query,
            project,
            commit,
            task,
            encode(key, kind),
            platforms.map((platform) => encode(platform, kind)),
            host,
            rerunReason,
            price,
            publicKey,
            generated,
          ),
        ),
      );
    });
  }

  private async postOne(
    query: Query,
    project: string,
    commit: string,
    task: string,
    key: string,
    platforms: string[],
    host: string,
    rerunReason?: string,
    price?: number,
    publicKey?: string,
    generated?: string,
  ) {
    const declared = JSON.stringify([...platforms].sort());
    const [created] = await query<StoredJob>(
      `INSERT INTO jobs (project, "commit", task, key, platforms, poster_host, posted_at, rerun_reason, price, log_public_key, generated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (project, key) WHERE outcome IS NULL DO NOTHING RETURNING ${columns}`,
      project,
      commit,
      task,
      key,
      declared,
      host,
      new Date().toISOString(),
      rerunReason ?? null,
      price ?? null,
      publicKey ?? null,
      generated ?? null,
    );
    if (created) return { job: decodeJob(created), created: true, reasonApplied: true };
    let [job] = await query<StoredJob>(
      `SELECT ${columns} FROM jobs WHERE project = ? AND key = ? AND outcome IS NULL`,
      project,
      key,
    );
    if (!job) throw new Error(`open job disappeared for task '${task}'`);
    // Content, not the platform list, makes the key: an older post may bar hosts this one allows.
    const [moved] = await query<StoredJob>(
      `UPDATE jobs SET platforms = ? WHERE id = ? AND platforms <> ? AND outcome IS NULL
       AND claim_host IS NULL AND claim_token IS NULL RETURNING ${columns}`,
      declared,
      job.id,
      declared,
    );
    job = moved ?? job;
    if (rerunReason !== undefined) {
      if (job.claim_host || job.claim_token)
        return { job: decodeJob(job), created: false, reasonApplied: false };
      [job] = await query<StoredJob>(
        `UPDATE jobs SET rerun_reason = ? WHERE id = ? AND outcome IS NULL
         AND claim_host IS NULL AND claim_token IS NULL RETURNING ${columns}`,
        rerunReason,
        job.id,
      );
      if (!job) throw new Error(`open job changed for task '${task}'`);
    }
    return { job: decodeJob(job), created: false, reasonApplied: true };
  }

  async list(
    project: string,
    platform: string,
    declined: string[],
    commit?: string,
    kind: JobKind = 'ordinary',
  ) {
    return this.backend.transaction(JSON.stringify(['jobs', project]), async (query) => {
      await this.expire(query, 'project = ?', [project]);
      const { predicate, values } = eligibility(project, platform, declined, kind);
      if (commit) {
        const current = await query<StoredJob>(
          `SELECT ${columns} FROM jobs WHERE ${predicate} AND "commit" = ? ORDER BY posted_at, id`,
          ...values,
          commit,
        );
        if (current.length) return current.map(decodeJob);
      }
      const [oldest] = await query<{ commit: string }>(
        `SELECT "commit" FROM jobs WHERE ${predicate}
         GROUP BY "commit" ORDER BY MIN(posted_at), MIN(id) LIMIT 1`,
        ...values,
      );
      if (!oldest) return [];
      const rows = await query<StoredJob>(
        `SELECT ${columns} FROM jobs WHERE ${predicate} AND "commit" = ? ORDER BY posted_at, id`,
        ...values,
        oldest.commit,
      );
      return rows.map(decodeJob);
    });
  }

  async claim(
    project: string,
    platform: string | undefined,
    host: string,
    declined: string[],
    id: string,
    kind: JobKind = 'ordinary',
  ) {
    return this.backend.transaction(JSON.stringify(['jobs', project]), async (query) => {
      await this.expire(query, 'project = ?', [project]);
      const { predicate, values } = eligibility(project, platform, declined, kind);
      const [job] = await query<StoredJob>(
        `UPDATE jobs SET claim_host = ?, claim_token = gen_random_uuid()::text,
         claimed_at = clock_timestamp()::text, renewed_at = NULL
         WHERE ${predicate} AND id = ? RETURNING ${columns}`,
        host,
        ...values,
        id,
      );
      return job ? decodeJob(job) : undefined;
    });
  }

  private async expire(query: Query, scope: string, values: string[]) {
    await query(
      `UPDATE jobs SET lease_lapses = lease_lapses + 1,
       outcome = CASE WHEN lease_lapses >= 2 THEN 'incomplete' ELSE NULL END,
       finishing_host = CASE WHEN lease_lapses >= 2 THEN claim_host ELSE NULL END,
       finished_at = CASE WHEN lease_lapses >= 2 THEN clock_timestamp()::text ELSE NULL END,
       claim_host = NULL, claim_token = NULL, claimed_at = NULL, renewed_at = NULL
       WHERE ${scope} AND outcome IS NULL AND claim_token IS NOT NULL
       AND coalesce(renewed_at, claimed_at::timestamptz)
         <= clock_timestamp() - interval '${leaseSeconds} seconds'`,
      ...values,
    );
  }

  async renew(claims: [string, string][]) {
    const rows = await this.query<{ id: string }>(
      `UPDATE jobs SET renewed_at = clock_timestamp() WHERE outcome IS NULL
       AND (${claims.map(() => '(id = ? AND claim_token = ?)').join(' OR ')})
       RETURNING id::text AS id`,
      ...claims.flat(),
    );
    return new Set(rows.map((row) => row.id));
  }

  async finish(
    id: string,
    token: string,
    outcome: Outcome,
    host: string,
    tail?: { payload?: string; reason?: string; path?: string },
  ) {
    const rows = await this.query(
      `UPDATE jobs SET outcome = ?, finishing_host = ?, finished_at = ?, tail_payload = ?, tail_reason = ?, tail_path = ?,
       tail_created_at = CASE WHEN ?::text IS NOT NULL THEN clock_timestamp() ELSE NULL END
       WHERE id = ? AND claim_token = ? AND outcome IS NULL RETURNING id`,
      outcome,
      host,
      new Date().toISOString(),
      tail?.payload ?? null,
      tail?.reason ?? null,
      tail?.path ?? null,
      tail?.payload ?? null,
      id,
      token,
    );
    if (!rows.length) throw new LostClaim(id);
  }

  async release(id: string, token: string) {
    const rows = await this.query(
      `UPDATE jobs SET claim_host = NULL, claim_token = NULL, claimed_at = NULL, renewed_at = NULL
       WHERE id = ? AND claim_token = ? AND outcome IS NULL RETURNING id`,
      id,
      token,
    );
    if (!rows.length) throw new LostClaim(id);
  }

  async read(ids: string[]) {
    await this.expire(this.query, `id IN (${ids.map(() => '?').join(', ')})`, ids);
    const rows = await this.query<StoredJob>(
      `SELECT ${columns} FROM jobs WHERE id IN (${ids.map(() => '?').join(', ')})`,
      ...ids,
    );
    for (const id of ids)
      if (!rows.some((job) => job.id === id)) throw new Error(`watched job ${id} is missing`);
    return rows.map(decodeJob);
  }
}
