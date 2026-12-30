import type { Query } from './store';

export async function initializeJobs(query: Query) {
  await query(`CREATE TABLE IF NOT EXISTS workers (
    project TEXT NOT NULL, host TEXT NOT NULL, platform TEXT NOT NULL,
    capacity BIGINT NOT NULL CHECK (capacity > 0),
    claimed DOUBLE PRECISION NOT NULL CHECK (claimed >= 0),
    proof_version TEXT NOT NULL, seen_at TIMESTAMPTZ NOT NULL, no_room TEXT,
    PRIMARY KEY (project, host)
  )`);
  await query(
    'CREATE TABLE IF NOT EXISTS log_readers (public_key TEXT PRIMARY KEY, host TEXT NOT NULL)',
  );
  await query(`CREATE TABLE IF NOT EXISTS host_minutes (
    host TEXT NOT NULL, minute TIMESTAMPTZ NOT NULL, busy DOUBLE PRECISION NOT NULL,
    cpus INTEGER NOT NULL, depth INTEGER NOT NULL, waiting BOOLEAN NOT NULL, idle_while_waiting BOOLEAN,
    observed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY (minute, host)
  )`);
  await query(`ALTER TABLE host_minutes ADD COLUMN IF NOT EXISTS hold_reasons JSONB`);
  await query(`CREATE TABLE IF NOT EXISTS jobs (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    project TEXT NOT NULL, "commit" TEXT NOT NULL, task TEXT NOT NULL, key TEXT NOT NULL,
    platforms TEXT NOT NULL, poster_host TEXT NOT NULL, posted_at TEXT NOT NULL,
    claim_host TEXT, claimed_at TEXT,
    outcome TEXT CHECK (outcome IN ('green', 'red', 'incomplete')),
    finishing_host TEXT, finished_at TEXT,
    log_public_key TEXT, tail_payload TEXT, tail_created_at TIMESTAMPTZ, tail_reason TEXT,
    tail_path TEXT, claim_token TEXT, rerun_reason TEXT, price DOUBLE PRECISION,
    class TEXT CHECK (class IN ('normal', 'background')), expected_seconds DOUBLE PRECISION,
    peak_gb DOUBLE PRECISION, task_container_gb DOUBLE PRECISION, container_gb DOUBLE PRECISION,
    generated TEXT, renewed_at TIMESTAMPTZ,
    lease_lapses INTEGER NOT NULL DEFAULT 0 CHECK (lease_lapses >= 0),
    CHECK ((outcome IS NULL AND finishing_host IS NULL AND finished_at IS NULL) OR
      (outcome IS NOT NULL AND finishing_host IS NOT NULL AND finished_at IS NOT NULL))
  )`);
  await query(
    'CREATE UNIQUE INDEX IF NOT EXISTS jobs_open_key ON jobs (project, key) WHERE outcome IS NULL',
  );
  await query(
    "CREATE INDEX IF NOT EXISTS jobs_background_starts ON jobs (project, claimed_at) WHERE class = 'background' AND claimed_at IS NOT NULL",
  );
}

export async function expireHistory(query: Query) {
  await query(`DELETE FROM host_minutes WHERE minute < clock_timestamp() - interval '30 days'`);
  await query(`UPDATE jobs SET tail_payload = NULL, tail_path = NULL, tail_reason = 'expired'
    WHERE tail_created_at < clock_timestamp() - interval '7 days' AND tail_payload IS NOT NULL`);
}
