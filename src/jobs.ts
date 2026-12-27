import type { Backend, Outcome, Query } from './store';

export type Job = {
  id: string;
  project: string;
  commit: string;
  task: string;
  key: string;
  platforms: string;
  poster_host: string;
  posted_at: string;
  claim_host: string | null;
  claimed_at: string | null;
  outcome: Outcome | null;
  finishing_host: string | null;
  finished_at: string | null;
};

export async function initializeJobs(query: Query) {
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
  const index = await query(
    "SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'jobs_open_key'",
  );
  if (!index.length)
    await query('CREATE UNIQUE INDEX jobs_open_key ON jobs (project, key) WHERE outcome IS NULL');
}

const columns =
  'id::text AS id, project, "commit", task, key, platforms, poster_host, posted_at, claim_host, claimed_at, outcome, finishing_host, finished_at';

export class Jobs {
  private readonly query: Query;
  constructor(backend: Backend) {
    this.query = backend.query;
  }

  async post(
    project: string,
    commit: string,
    task: string,
    key: string,
    platforms: string[],
    host: string,
  ) {
    const [created] = await this.query<Job>(
      `INSERT INTO jobs (project, "commit", task, key, platforms, poster_host, posted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (project, key) WHERE outcome IS NULL DO NOTHING RETURNING ${columns}`,
      project,
      commit,
      task,
      key,
      JSON.stringify([...platforms].sort()),
      host,
      new Date().toISOString(),
    );
    if (created) return { job: created, created: true };
    const [job] = await this.query<Job>(
      `SELECT ${columns} FROM jobs WHERE project = ? AND key = ? AND outcome IS NULL`,
      project,
      key,
    );
    if (!job) throw new Error(`open job disappeared for task '${task}'`);
    return { job, created: false };
  }

  async read(ids: string[]) {
    const rows = await this.query<Job>(
      `SELECT ${columns} FROM jobs WHERE id IN (${ids.map(() => '?').join(', ')})`,
      ...ids,
    );
    for (const id of ids)
      if (!rows.some((job) => job.id === id)) throw new Error(`watched job ${id} is missing`);
    return rows;
  }
}
