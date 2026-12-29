import { Database } from 'bun:sqlite';
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Postgres } from './support/postgres';
import { Repo, withoutResources } from './support/repo';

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

test('a red refuses only where this host or the task platforms include the one it failed on', async () => {
  const { PROOF_STORE, sql } = await postgres.database();
  const f = fixture(PROOF_STORE);
  const other = process.platform === 'darwin' ? 'linux' : 'darwin';
  const state = () =>
    JSON.parse(f.cli('plan', '--json').out).find((task: { task: string }) => task.task === 'check')
      .state;
  writeFileSync(join(f.control, 'fail'), '');
  expect(f.cli('run', '--tasks', 'check').code).toBe(1);
  expect(state()).toBe('REFUSED');
  const from = async (platform: string | null) => {
    const db = f.db();
    db.query('UPDATE results SET platform = ?').run(platform);
    db.close();
    await sql`UPDATE results SET platform = ${platform}`;
  };
  expect([...(await sql`SELECT platform FROM results`)]).toEqual([{ platform: process.platform }]);
  await from(null);
  expect(state()).toBe('REFUSED');
  await from(other);
  expect(state()).toBe('RUN');
  const yaml = JSON.parse(readFileSync(join(f.repo.path, 'proof.yaml'), 'utf8'));
  yaml.tasks.check.platforms = ['darwin', 'linux'];
  f.repo.commit({ 'proof.yaml': JSON.stringify(yaml) });
  expect(state()).toBe('REFUSED');
});

test('version-2 stores gain nullable metadata and retain explicit-column legacy writers', async () => {
  const { PROOF_STORE, sql } = await postgres.database();
  const f = fixture(PROOF_STORE);
  expect(f.cli('record', 'check', '--outcome', 'red').code).toBe(0);
  const db = f.db();
  try {
    if (db.query("SELECT name FROM pragma_table_info('results') WHERE name = 'rerun_reason'").get())
      db.exec('ALTER TABLE results DROP COLUMN rerun_reason');
    db.exec('DELETE FROM schema_stamps');
    await sql`ALTER TABLE results DROP COLUMN IF EXISTS rerun_reason`;
    await sql`DELETE FROM schema_stamps`;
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

test('refusal ends with the newest retained red log for this key', () => {
  const f = fixture();
  expect(f.cli('record', 'check', '--outcome', 'red').code).toBe(0);
  const db = f.db();
  try {
    const { key } = db.query('SELECT key FROM results').get() as { key: string };
    const dir = join(f.env.PROOF_STATE_DIR, 'logs/rerun/tasks/check');
    mkdirSync(dir, { recursive: true });
    const newest = join(dir, `20261217T120000Z-new-${key.slice(0, 8)}-red.log`);
    for (const path of [
      newest,
      // APFS lists names in hash order; eight older logs make an unsorted pick miss the newest.
      ...Array.from({ length: 8 }, (_, day) =>
        join(dir, `2026120${day + 1}T120000Z-old${day}-${key.slice(0, 8)}-red.log`),
      ),
      join(dir, '20261218T120000Z-other-00000000-red.log'),
      join(dir, `20261219T120000Z-interrupted-${key.slice(0, 8)}-incomplete.log`),
    ])
      writeFileSync(path, 'private');
    for (const args of [['plan'], ['run', '--tasks', 'check']]) {
      const result = f.cli(...args);
      expect(
        result.out
          .split('\n')
          .filter((line) => line.startsWith('REFUSED check:'))
          .every((line) => line.endsWith(`; log: ${newest}`)),
      ).toBe(true);
      expect(result.out).toContain(`; log: ${newest}\n`);
    }
  } finally {
    db.close();
  }
});

test('explicit reasons survive both stores and end green and red result lines', async () => {
  const { PROOF_STORE, sql } = await postgres.database();
  const f = fixture(PROOF_STORE);
  expect(f.cli('record', 'check', '--outcome', 'red').code).toBe(0);
  writeFileSync(join(f.control, 'fail'), 'fail');
  const red = f.cli('run', '--rerun-red', 'stack stall', '--tasks', 'check');
  expect(red.code).toBe(1);
  expect(red.out).toMatch(/red check;.*; log: .*; rerun of red: stack stall\n/);
  rmSync(join(f.control, 'fail'));
  const green = f.cli('run', '--rerun-red', 'x'.repeat(200), '--tasks', 'check');
  expect(green.code).toBe(0);
  expect(withoutResources(green.out)).toContain(
    `green check; proof published; shared; rerun of red: ${'x'.repeat(200)}\n`,
  );
  const db = f.db();
  try {
    const expected = [null, 'stack stall', 'x'.repeat(200)].map((rerun_reason) => ({
      rerun_reason,
    }));
    expect(db.query('SELECT rerun_reason FROM results ORDER BY id').all()).toEqual(expected);
    expect(await sql`SELECT rerun_reason FROM results ORDER BY id`).toEqual(expected);
    const proven = f.cli('run', '--rerun-red', 'unused', '--tasks', 'check');
    expect(proven.code).toBe(0);
    expect(proven.out).toContain('PROVEN check');
    expect(db.query('SELECT id FROM results').all()).toHaveLength(3);
  } finally {
    db.close();
  }
});

test('invalid reasons fail before execution or opening a store', () => {
  const f = fixture();
  for (const args of [
    ['--rerun-red'],
    ['--rerun-red', ''],
    ['--rerun-red', '  '],
    ['--rerun-red', 'a\nb'],
    ['--rerun-red', 'a\rb'],
    ['--rerun-red', 'x'.repeat(201)],
    ['--rerun-red', '-reason'],
    ['--rerun-red', 'a', '--rerun-red', 'b'],
    ['--fresh', '--rerun-red', 'a'],
  ]) {
    const result = f.cli('run', ...args);
    expect(result.code).toBe(2);
    expect(result.err).toContain('usage: proof run');
    expect(existsSync(join(f.env.PROOF_STATE_DIR, 'proof.db'))).toBe(false);
    for (const marker of ['task', 'provider', 'other'])
      expect(existsSync(join(f.control, marker))).toBe(false);
  }
});

for (const history of [
  'incomplete',
  'dirty red',
  'red then incomplete',
  'red then dirty',
  'red then manual',
]) {
  test(`only eligible clean history governs refusal: ${history}`, () => {
    const f = fixture();
    if (history.startsWith('red then'))
      expect(f.cli('record', 'check', '--outcome', 'red').code).toBe(0);
    if (history.includes('dirty')) f.repo.write('input', 'dirty');
    expect(
      f.cli('record', 'check', '--outcome', history.includes('incomplete') ? 'incomplete' : 'red')
        .code,
    ).toBe(0);
    f.repo.git('restore', 'input');
    const db = f.db();
    try {
      if (history.endsWith('manual')) db.exec("UPDATE results SET outcome = 'manual' WHERE id = 2");
      const refused = history.startsWith('red then');
      const result = f.cli('run', '--tasks', 'check');
      expect(result.code).toBe(refused ? 1 : 0);
      expect(result.out).toContain(`${refused ? 'REFUSED' : 'RUN'} check`);
      expect(existsSync(join(f.control, 'task'))).toBe(!refused);
    } finally {
      db.close();
    }
  });
}

test('selected changes run; unrelated dirt does not bypass refusal', () => {
  const f = fixture();
  expect(f.cli('record', 'check', '--outcome', 'red').code).toBe(0);
  f.repo.write('notes', 'unrelated dirt');
  expect(f.cli('run', '--tasks', 'check').out).toContain('REFUSED check');
  f.repo.write('input', 'dirty');
  const dirty = f.cli('run', '--rerun-red', 'unused', '--tasks', 'check');
  expect(dirty.code).toBe(0);
  expect(dirty.out).toContain("undecidable: dirty input 'input'");
  expect(dirty.out).not.toContain('rerun of red:');
  f.repo.commit({ input: 'changed' });
  const changed = f.cli('run', '--rerun-red', 'unused', '--tasks', 'check');
  expect(changed.code).toBe(0);
  expect(changed.out).not.toContain('rerun of red:');
});
