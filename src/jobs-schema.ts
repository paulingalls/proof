import type { Query } from './store';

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
    class: "TEXT CHECK (class IN ('normal', 'background'))",
    expected_seconds: 'DOUBLE PRECISION',
    peak_gb: 'DOUBLE PRECISION',
    task_container_gb: 'DOUBLE PRECISION',
    container_gb: 'DOUBLE PRECISION',
    generated: 'TEXT',
    renewed_at: 'TIMESTAMPTZ',
    lease_lapses: 'INTEGER NOT NULL DEFAULT 0 CHECK (lease_lapses >= 0)',
  };
  const missing = Object.entries(additions).filter(
    ([column]) => !existing.some((row) => row.column_name === column),
  );
  // One statement: a new store otherwise waits on the registry once for every column.
  if (missing.length)
    await query(
      `ALTER TABLE jobs ${missing.map(([column, definition]) => `ADD COLUMN IF NOT EXISTS ${column} ${definition}`).join(', ')}`,
    );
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
