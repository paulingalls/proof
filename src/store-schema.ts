import { initializeJobs } from './jobs';
import { UnreachableStore } from './postgres';
import { initializeGenerated } from './shared-generation';
import type { Backend } from './store';

function supported(version: number, ...others: number[]) {
  if (version !== 2 && !others.includes(version))
    throw new Error(`store schema version ${version}; supported version 2`);
}

export async function initialize(backend: Backend) {
  // The statements below, as written, are their own version: a store that has applied them answers
  // in one query. Applying them on every open cost each command about thirty waits under one lock.
  const stamp = Bun.hash(`${initialize}${initializeJobs}${initializeGenerated}`).toString(36);
  const [applied] = await backend
    .query<{ version: number }>(
      'SELECT version FROM schema_version WHERE EXISTS (SELECT 1 FROM schema_stamps WHERE stamp = ?)',
      stamp,
    )
    .catch((error) => {
      // A store without these tables is new; applying the statements reports any other fault.
      if (error instanceof UnreachableStore) throw error;
      return [];
    });
  if (applied) {
    supported(applied.version);
    return 2;
  }
  return await backend.transaction('proof:schema', async (query) => {
    await query(`CREATE TABLE IF NOT EXISTS schema_version (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1), version INTEGER NOT NULL
        )`);
    const [row] = await query<{ version: number }>('SELECT version FROM schema_version');
    if (row) supported(row.version, 1);
    const id = backend.remote
      ? 'BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY'
      : 'INTEGER PRIMARY KEY';
    const reference = backend.remote ? 'BIGINT' : 'INTEGER';
    await query(`CREATE TABLE IF NOT EXISTS results (
          id ${id}, project TEXT NOT NULL, task TEXT NOT NULL, key TEXT NOT NULL,
          outcome TEXT NOT NULL, seconds DOUBLE PRECISION, host TEXT NOT NULL, "commit" TEXT NOT NULL,
          dirty INTEGER NOT NULL, finished_at TEXT NOT NULL
        )`);
    for (const [name, type] of [
      ['rerun_reason', 'TEXT'],
      ['cpu_seconds', 'DOUBLE PRECISION'],
      ['held_seconds', 'DOUBLE PRECISION'],
      ['peak_gb', 'DOUBLE PRECISION'],
      ['platform', 'TEXT'],
    ]) {
      const column = await query(
        backend.remote
          ? `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'results' AND column_name = '${name}'`
          : `SELECT name FROM pragma_table_info('results') WHERE name = '${name}'`,
      );
      if (!column.length)
        await query(
          `ALTER TABLE results ADD COLUMN ${backend.remote ? 'IF NOT EXISTS ' : ''}${name} ${type}`,
        );
    }
    const index = await query(
      backend.remote
        ? "SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'results_task_key'"
        : "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'results_task_key'",
    );
    if (!index.length)
      await query('CREATE INDEX IF NOT EXISTS results_task_key ON results (project, task, key)');
    // Nothing here reads or writes this table; workers on older versions still insert into it.
    await query(`CREATE TABLE IF NOT EXISTS dimension_values (
      result_id ${reference} NOT NULL REFERENCES results(id), name TEXT NOT NULL,
      value TEXT NOT NULL, PRIMARY KEY (result_id, name)
    )`);
    await query(`CREATE TABLE IF NOT EXISTS proofs (
          project TEXT NOT NULL, task TEXT NOT NULL, key TEXT NOT NULL,
          result_id ${reference} NOT NULL REFERENCES results(id),
          PRIMARY KEY (project, task, key)
        )`);
    if (!row || row.version === 1) await query('ALTER TABLE proofs ADD COLUMN env_hashes TEXT');
    await query(`CREATE TABLE IF NOT EXISTS contradictions (
          id ${id}, project TEXT NOT NULL, task TEXT NOT NULL, key TEXT NOT NULL,
          green_result ${reference} NOT NULL REFERENCES results(id),
          red_result ${reference} NOT NULL REFERENCES results(id), kind TEXT NOT NULL,
          deleted_proof INTEGER NOT NULL, recorded_at TEXT NOT NULL
        )`);
    if (!backend.remote)
      await query(`CREATE TABLE IF NOT EXISTS observed_contests (
        result_id INTEGER PRIMARY KEY REFERENCES results(id),
        red_commit TEXT NOT NULL, red_host TEXT NOT NULL
      )`);
    if (!backend.remote)
      await query(`CREATE TABLE IF NOT EXISTS unshared_reds (
        project TEXT NOT NULL, task TEXT NOT NULL, key TEXT NOT NULL,
        result_id INTEGER NOT NULL REFERENCES results(id), PRIMARY KEY (project, task, key)
      )`);
    await query(`CREATE TABLE IF NOT EXISTS skips (
      project TEXT NOT NULL, task TEXT NOT NULL, day TEXT NOT NULL, count INTEGER NOT NULL,
      PRIMARY KEY (project, task, day)
    )`);
    if (backend.remote) {
      await initializeJobs(query);
      await initializeGenerated(query);
    }
    await query('CREATE TABLE IF NOT EXISTS schema_stamps (stamp TEXT PRIMARY KEY)');
    await query('INSERT INTO schema_stamps (stamp) VALUES (?) ON CONFLICT DO NOTHING', stamp);
    if (!row) await query('INSERT INTO schema_version (singleton, version) VALUES (1, 2)');
    else if (row.version === 1) await query('UPDATE schema_version SET version = 2');
    return 2;
  });
}
