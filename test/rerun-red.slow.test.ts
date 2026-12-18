import { Database } from 'bun:sqlite';
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Postgres } from './support/postgres';
import { Repo } from './support/repo';

const postgres = new Postgres();
const repos: Repo[] = [];
const paths: string[] = [];
beforeAll(async () => {
  await postgres.start();
}, 180_000);
afterAll(async () => {
  await postgres.close();
});
afterEach(() => {
  for (const repo of repos.splice(0)) repo.close();
  for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true });
});
function directory() {
  const path = mkdtempSync(join(tmpdir(), 'proof-rerun-'));
  paths.push(path);
  return path;
}
function fixture(remote = '') {
  const repo = new Repo();
  repos.push(repo);
  const control = directory();
  repo.commit({
    'proof.yaml': JSON.stringify({
      version: 1,
      project: 'rerun',
      providers: { service: { start: `touch '${control}/provider'` } },
      tasks: {
        check: {
          run: `touch '${control}/task'; test ! -f '${control}/fail'`,
          inputs: ['input'],
          needs: ['service'],
        },
        other: { run: `touch '${control}/other'`, inputs: ['other'] },
      },
    }),
    input: 'one',
    other: 'other',
  });
  const env = { PROOF_STATE_DIR: directory(), ...(remote ? { PROOF_STORE: remote } : {}) };
  const cli = (...args: string[]) => repo.cli(args, env);
  const db = () => new Database(join(env.PROOF_STATE_DIR, 'proof.db'));
  return { repo, control, env, cli, db };
}

test('version-2 stores gain nullable metadata and retain explicit-column legacy writers', async () => {
  const { PROOF_STORE, sql } = await postgres.database();
  const f = fixture(PROOF_STORE);
  expect(f.cli('record', 'check', '--outcome', 'red').code).toBe(0);
  const db = f.db();
  try {
    if (db.query("SELECT name FROM pragma_table_info('results') WHERE name = 'rerun_reason'").get())
      db.exec('ALTER TABLE results DROP COLUMN rerun_reason');
    await sql`ALTER TABLE results DROP COLUMN IF EXISTS rerun_reason`;
    for (let i = 0; i < 2; i++) expect(f.cli('plan').code).toBe(0);
    expect(
      db
        .query(
          "SELECT type, [notnull] FROM pragma_table_info('results') WHERE name = 'rerun_reason'",
        )
        .get(),
    ).toEqual({ type: 'TEXT', notnull: 0 });
    expect(
      await sql`SELECT data_type, is_nullable FROM information_schema.columns WHERE table_name = 'results' AND column_name = 'rerun_reason'`,
    ).toEqual([{ data_type: 'text', is_nullable: 'YES' }]);
    const legacy = `INSERT INTO results (project, task, key, outcome, seconds, host, "commit", dirty, finished_at) VALUES ('old', 'task', 'key', 'red', NULL, 'host', 'commit', 0, '2026-12-17')`;
    db.exec(legacy);
    await sql.unsafe(legacy);
    expect(db.query('SELECT version FROM schema_version').get()).toEqual({ version: 2 });
    expect(await sql`SELECT version FROM schema_version`).toEqual([{ version: 2 }]);
    expect(db.query('SELECT rerun_reason FROM results ORDER BY id').all()).toEqual([
      { rerun_reason: null },
      { rerun_reason: null },
    ]);
    expect(await sql`SELECT rerun_reason FROM results ORDER BY id`).toEqual([
      { rerun_reason: null },
      { rerun_reason: null },
    ]);
  } finally {
    db.close();
  }
});

for (const jobs of ['1', '2']) {
  test(`refusal starts nothing, preserves history and lets siblings finish; jobs=${jobs}`, () => {
    const f = fixture();
    expect(f.cli('record', 'check', '--outcome', 'red').code).toBe(0);
    const db = f.db();
    try {
      const red = db.query('SELECT * FROM results').get() as {
        commit: string;
        host: string;
        finished_at: string;
      };
      const reason = `no input changed since red at ${red.commit} on ${red.host} ${red.finished_at}`;
      const row = `REFUSED check: ${reason}`;
      expect(f.cli('plan').out).toContain(`${row}\n`);
      expect(f.cli('plan').out).toContain('REFUSED 1');
      expect(JSON.parse(f.cli('plan', '--json').out)[0]).toMatchObject({
        state: 'REFUSED',
        reason,
      });
      const status = f.cli('status', '--ref', 'HEAD');
      expect(status.code).toBe(1);
      expect(status.out).toContain(row);
      const result = f.cli('run', '--jobs', jobs);
      expect(result.code).toBe(1);
      expect(result.out).toContain(row);
      expect(result.out).toContain(
        'summary: green 1, red 0, refused 1, incomplete 0, proven 0, unreached 0',
      );
      for (const marker of ['provider', 'task'])
        expect(existsSync(join(f.control, marker))).toBe(false);
      expect(existsSync(join(f.control, 'other'))).toBe(true);
      expect(db.query("SELECT id FROM results WHERE task = 'check'").all()).toEqual([{ id: 1 }]);
      for (const table of ['contradictions', 'skips'])
        expect(db.query(`SELECT * FROM ${table}`).all()).toEqual([]);
      expect(existsSync(join(f.env.PROOF_STATE_DIR, 'logs/rerun/tasks/check'))).toBe(false);
    } finally {
      db.close();
    }
  });
}
