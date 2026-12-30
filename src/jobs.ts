import type { CoreUsage, HoldReason } from './host-room';
import type { JobNeeds } from './job-needs';
import { expireHistory } from './jobs-schema';
import type { Backend, Outcome, Query } from './store';
import { supportedPlatforms } from './task-options';

const leaseSeconds = 90;
const liveWorker = `seen_at > clock_timestamp() - interval '${leaseSeconds} seconds'`;
export const renewalMilliseconds = 20_000;

export class LostClaim extends Error {
  constructor(readonly id: string) {
    super(`claim ownership lost for job ${id}`);
  }
}

export type JobKind = 'ordinary' | 'fresh';

export type Job = {
  kind: JobKind;
  target?: string;
  id: string;
  project: string;
  commit: string;
  task: string;
  key: string;
  price: number | null;
  class: 'normal' | 'background' | null;
  peak_gb: number | null;
  task_container_gb: number | null;
  container_gb: number | null;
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

export type EligibleJob = Pick<Job, 'id' | 'price' | 'peak_gb' | 'container_gb' | 'class'>;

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

type StoredJob = Omit<Job, 'kind' | 'target'>;
type StoredWorker = Omit<Worker, 'kind'>;

function encode(value: string, kind: JobKind, target?: string) {
  if (target) return `on:${target}:${value}`;
  return kind === 'fresh' ? `fresh:${value}` : value;
}

function decodeJob(row: StoredJob): Job {
  const fresh = row.key.startsWith('fresh:');
  const target = row.key.startsWith('on:') ? row.key.split(':')[1] : undefined;
  if (target)
    return {
      ...row,
      kind: 'ordinary',
      target,
      key: row.key.slice(`on:${target}:`.length),
      platforms: JSON.stringify([target]),
    };
  return {
    ...row,
    kind: fresh ? 'fresh' : 'ordinary',
    key: fresh ? row.key.slice(6) : row.key,
    platforms: fresh
      ? JSON.stringify(JSON.parse(row.platforms).map((platform: string) => platform.slice(6)))
      : row.platforms,
  };
}

export { initializeJobs } from './jobs-schema';

const columns =
  'id::text AS id, project, "commit", task, key, price, class, peak_gb, task_container_gb, container_gb, platforms, poster_host, posted_at, log_public_key, tail_payload, tail_created_at::text AS tail_created_at, tail_reason, tail_path, claim_host, claimed_at, claim_token, renewed_at::text AS renewed_at, lease_lapses, rerun_reason, outcome, finishing_host, finished_at, generated';

const unclaimed = 'outcome IS NULL AND claim_host IS NULL AND claim_token IS NULL';

function eligibility(
  project: string,
  platform: string | undefined,
  declined: string[],
  kind: JobKind,
) {
  // Bun encodes a jsonb-bound string as a JSON string; bind the serialized list as text.
  return {
    predicate: `project = ? AND ${unclaimed}
      ${platform === undefined ? `AND key ${kind === 'fresh' ? 'LIKE' : 'NOT LIKE'} 'fresh:%'` : `AND (platforms::jsonb @> ?::text::jsonb${kind === 'ordinary' ? ' OR platforms::jsonb @> ?::text::jsonb' : ''})`}
      ${declined.length ? `AND id NOT IN (${declined.map(() => '?').join(', ')})` : ''}`,
    values: [
      project,
      ...(platform === undefined
        ? []
        : [
            JSON.stringify([encode(platform, kind)]),
            ...(kind === 'ordinary' ? [JSON.stringify([`on:${platform}`])] : []),
          ]),
      ...declined,
    ],
  };
}

export class Jobs {
  private readonly query: Query;
  constructor(private readonly backend: Backend) {
    this.query = backend.query;
  }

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
      `SELECT ${columns} FROM jobs WHERE project = ? AND task = ? AND key IN (?, ?, ?, ?)
       AND outcome = 'red' ORDER BY finished_at DESC LIMIT 1`,
      project,
      task,
      key,
      encode(key, 'fresh'),
      ...supportedPlatforms.map((platform) => encode(key, 'ordinary', platform)),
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
    figure?: { busy: number; cpus: number; waiting?: Record<string, HoldReason[]> },
  ) {
    const waiting = eligibility(project, platform, [], kind);
    const cpuFree = !!figure && figure.busy <= 0.6 * figure.cpus;
    const rows = await this.query<EligibleJob>(
      `WITH eligible AS (SELECT id::text AS id, price, peak_gb, container_gb, class FROM jobs WHERE ${waiting.predicate}), registered AS (INSERT INTO workers (project, host, platform, capacity, claimed, proof_version, no_room, seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, clock_timestamp())
       ON CONFLICT (project, host) DO UPDATE SET platform = excluded.platform,
       capacity = excluded.capacity, claimed = excluded.claimed,
       proof_version = excluded.proof_version, no_room = excluded.no_room, seen_at = excluded.seen_at
       ${
         figure
           ? `), minute AS (INSERT INTO host_minutes (host, minute, busy, cpus, depth, waiting, idle_while_waiting, hold_reasons)
         SELECT ?, date_trunc('minute', clock_timestamp()), ?, ?,
           (SELECT count(*) FROM jobs WHERE ${unclaimed}),
           EXISTS (SELECT 1 FROM eligible),
           CASE WHEN ?::int IS NULL THEN NULL ELSE ? = 1 AND EXISTS (SELECT 1 FROM eligible WHERE id IN (SELECT jsonb_object_keys(?::text::jsonb))) END,
           (SELECT jsonb_object_agg(reason, true) FROM (SELECT DISTINCT jsonb_array_elements_text(value) AS reason FROM jsonb_each(?::text::jsonb) WHERE key IN (SELECT id FROM eligible) AND ? = 1) reasons)
         ON CONFLICT (host, minute) DO UPDATE SET waiting = host_minutes.waiting OR excluded.waiting,
           idle_while_waiting = coalesce(host_minutes.idle_while_waiting OR excluded.idle_while_waiting, host_minutes.idle_while_waiting, excluded.idle_while_waiting),
           hold_reasons = coalesce(host_minutes.hold_reasons || excluded.hold_reasons, host_minutes.hold_reasons, excluded.hold_reasons)`
           : ''
}) SELECT * FROM eligible`,
      ...waiting.values,
      project,
      encode(host, kind),
      encode(platform, kind),
      usage.capacity,
      usage.claimed,
      version,
      noRoom ?? null,
      ...(figure
        ? [
            host,
            figure.busy,
            figure.cpus,
            figure.waiting === undefined ? null : 1,
            Number(cpuFree),
            JSON.stringify(figure.waiting ?? {}),
            JSON.stringify(figure.waiting ?? {}),
            Number(cpuFree),
          ]
        : []),
    );
    return rows;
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
       WHERE ${liveWorker}`,
    );
    return rows.map((row) => row.proof_version);
  }

  async workers(project: string) {
    const rows = await this.query<StoredWorker>(
      `SELECT project, host, platform, capacity::double precision AS capacity, claimed, proof_version, no_room, seen_at::text AS seen_at,
       ${liveWorker} AS live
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
    candidates: ({
      task: string;
      key: string;
      platforms: string[];
      reason?: string;
    } & JobNeeds)[],
    publicKey?: string,
    kind: JobKind = 'ordinary',
    generated?: string,
    target?: string,
  ) {
    return this.backend.transaction(JSON.stringify(['jobs', project]), async (query) => {
      // A run that only offers never opens the store as a poster, so expiry rides on the post itself.
      const expiring = expireHistory(query);
      // The connection keeps their order, so ids still follow the declarations.
      const [posted] = await Promise.all([
        Promise.all(
          candidates.map(({ task, key, platforms, reason: rerunReason, ...needs }) =>
            this.postOne(
              query,
              project,
              commit,
              task,
              encode(key, kind, target),
              target ? [`on:${target}`] : platforms.map((platform) => encode(platform, kind)),
              host,
              rerunReason,
              needs,
              publicKey,
              generated,
            ),
          ),
        ),
        expiring,
      ]);
      return posted;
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
    needs: JobNeeds = {},
    publicKey?: string,
    generated?: string,
  ) {
    const declared = JSON.stringify([...platforms].sort());
    const [created] = await query<StoredJob>(
      `INSERT INTO jobs (project, "commit", task, key, platforms, poster_host, posted_at, rerun_reason, price, log_public_key, generated, class, peak_gb, task_container_gb, container_gb)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (project, key) WHERE outcome IS NULL DO NOTHING RETURNING ${columns}`,
      project,
      commit,
      task,
      key,
      declared,
      host,
      new Date().toISOString(),
      rerunReason ?? null,
      needs.price ?? null,
      publicKey ?? null,
      generated ?? null,
      needs.class ?? null,
      needs.peak_gb ?? null,
      needs.task_container_gb ?? null,
      needs.container_gb ?? null,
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
    if (needs.class === 'normal') {
      const [promoted] = await query<StoredJob>(
        `UPDATE jobs SET class = 'normal' WHERE id = ? AND outcome IS NULL
         AND class = 'background' AND claim_host IS NULL AND claim_token IS NULL
         RETURNING ${columns}`,
        job.id,
      );
      job = promoted ?? job;
    }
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

  async list(project: string, platform: string, declined: string[], kind: JobKind = 'ordinary') {
    return this.backend.transaction(JSON.stringify(['jobs', project]), async (query) => {
      await this.expire(query, 'project = ?', [project]);
      const { predicate, values } = eligibility(project, platform, declined, kind);
      const rows = await query<StoredJob & { own: boolean; last_background_start: string | null }>(
        `SELECT ${columns}, (SELECT max(claimed_at::timestamptz)::text FROM jobs
          WHERE project = ? AND class = 'background' AND claimed_at IS NOT NULL)
          AS last_background_start, NOT EXISTS (SELECT 1 FROM workers
          WHERE workers.project = jobs.project AND workers.platform <> ? AND ${liveWorker}
          AND jobs.platforms::jsonb @> jsonb_build_array(workers.platform)) AS own
         FROM jobs WHERE ${predicate} ORDER BY posted_at, jobs.id`,
        project,
        encode(platform, kind),
        ...values,
      );
      return {
        jobs: rows.map((row) => ({ ...decodeJob(row), own: row.own })),
        lastBackgroundStart: rows[0]?.last_background_start ?? null,
      };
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
