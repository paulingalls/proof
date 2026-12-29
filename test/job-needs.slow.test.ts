import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Postgres, waitFor } from './support/postgres';
import { Repo } from './support/repo';
import { classLine, setup as setupWork } from './support/work';

let postgres: Postgres;
const repos: Repo[] = [];
const paths: string[] = [];
beforeAll(async () => {
  postgres = await new Postgres().start();
}, 180_000);
afterAll(async () => {
  await postgres?.close();
});
afterEach(() => {
  for (const repo of repos.splice(0)) repo.close();
  for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true });
});
function directory() {
  const path = mkdtempSync(join(tmpdir(), 'proof-post-'));
  paths.push(path);
  return path;
}
function document(platforms?: unknown) {
  return JSON.stringify({
    version: 1,
    project: 'post',
    tasks: {
      a: {
        run: 'echo must-not-execute',
        inputs: ['input'],
        sets: ['s'],
        ...(platforms === undefined ? {} : { platforms }),
      },
    },
  });
}
function fixture(platforms?: unknown) {
  const source = new Repo();
  repos.push(source);
  source.commit({ 'proof.yaml': document(platforms), input: 'a' });
  const repo = new Repo(source);
  repos.push(repo);
  return repo;
}

async function setup(tasks?: Record<string, unknown>, extra = {}) {
  const repo = fixture(['linux']);
  if (tasks) {
    repo.commit({ 'proof.yaml': JSON.stringify({ version: 1, project: 'post', tasks, ...extra }) });
    repo.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  }
  const { PROOF_STORE, sql } = await postgres.database();
  const env = { PROOF_STORE, PROOF_STATE_DIR: directory() };
  return { repo, sql, env, cli: (...args: string[]) => repo.cli(args, env) };
}
const task = (platforms?: string[], sets = ['s']) => ({
  run: 'echo must-not-execute',
  inputs: ['input'],
  sets,
  ...(platforms ? { platforms } : {}),
});

test('posts selected unproven platform tasks with plan keys and reports skips and existing jobs', async () => {
  const { repo, sql, env, cli } = await setup(
    {
      a: { ...task(['linux']), needs: ['p', 'q'], 'container-gb': 2 },
      local: task(),
      proven: task(['darwin']),
      other: task(['linux'], ['other']),
      historic: task(['linux'], ['other']),
      declared: { ...task(['linux'], ['other']), 'container-gb': 1 },
    },
    {
      providers: {
        p: { start: 'true', cores: 2, 'memory-gb': 2.5, 'container-gb': 3 },
        q: { start: 'true', 'container-gb': 4 },
      },
    },
  );
  expect(cli('record', 'proven', '--outcome', 'green').code).toBe(0);
  await sql`INSERT INTO results (project, task, key, outcome, seconds, cpu_seconds, host, "commit", dirty, finished_at) VALUES ('post', 'historic', 'unrelated-key', 'green', 2, 8, 'history-host', 'old-commit', 0, '2026-12-27')`;
  await sql`INSERT INTO results (project, task, key, outcome, seconds, cpu_seconds, peak_gb, host, "commit", dirty, finished_at) VALUES ('post', 'a', 'old-1', 'green', 2, 2, 1, 'host', 'old', 0, '2026-12-26'), ('post', 'a', 'old-2', 'green', 6, 6, 3, 'host', 'old', 0, '2026-12-27')`;
  const plan = JSON.parse(cli('plan', '--json').out);
  const posted = cli('post', '--set', 's');
  expect(posted.err).toBe('');
  expect(posted.code).toBe(0);
  expect(posted.out).toContain('posted job');
  expect(posted.out).toContain('no live worker takes [linux]');
  expect(posted.out).toContain('local: no platforms');
  expect(posted.out).toContain('proven: already PROVEN');
  expect(posted.out).not.toContain('must-not-execute');
  const rows =
    await sql`SELECT id::text AS id, task, key, project, "commit", platforms, poster_host, posted_at, price, class, expected_seconds, peak_gb, task_container_gb, container_gb FROM jobs`;
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    task: 'a',
    price: 3,
    class: 'normal',
    expected_seconds: 4,
    peak_gb: 5.5,
    task_container_gb: 2,
    container_gb: 9,
    project: 'post',
    commit: repo.git('rev-parse', 'HEAD'),
    key: plan.find((row: { task: string }) => row.task === 'a').key,
    platforms: '["linux"]',
    poster_host: hostname(),
    posted_at: expect.any(String),
  });
  expect(posted.out).toContain(rows[0].id);
  expect(posted.out).toContain(rows[0].key);
  const again = cli('post', '--tasks', 'a', 'a');
  expect(again.code).toBe(0);
  expect(again.out.match(/no live worker takes/g)).toHaveLength(1);
  expect(again.out).toContain(`already posted job ${rows[0].id}`);
  expect(await sql`SELECT id FROM jobs`).toHaveLength(1);
  await sql`INSERT INTO workers (project, host, platform, capacity, claimed, proof_version, seen_at) VALUES ('post', 'lost', 'linux', 2, 0, 'old', clock_timestamp() - interval '91 seconds'), ('foreign', 'other', 'linux', 2, 0, 'old', clock_timestamp()), ('post', 'mac', 'darwin', 2, 0, 'old', clock_timestamp())`;
  const unsupported = cli('post');
  expect(unsupported.code).toBe(0);
  expect(unsupported.out.match(/no live worker takes \[linux\]/g)).toHaveLength(1);
  await sql`UPDATE workers SET seen_at = clock_timestamp() - interval '80 seconds' WHERE host = 'lost'`;
  const supported = cli('post');
  expect(supported.code).toBe(0);
  expect(supported.out).not.toContain('no live worker');
  expect(await sql`SELECT task, price FROM jobs ORDER BY task`).toEqual([
    { task: 'a', price: 3 },
    { task: 'declared', price: 1 },
    { task: 'historic', price: 4 },
    { task: 'other', price: 1 },
  ]);
  expect(
    await sql`SELECT task, expected_seconds, peak_gb, container_gb FROM jobs WHERE task != 'a' ORDER BY task`,
  ).toEqual([
    { task: 'declared', expected_seconds: null, peak_gb: null, container_gb: 1 },
    { task: 'historic', expected_seconds: 2, peak_gb: null, container_gb: null },
    { task: 'other', expected_seconds: null, peak_gb: null, container_gb: null },
  ]);
  await sql`INSERT INTO results (project, task, key, outcome, seconds, cpu_seconds, host, "commit", dirty, finished_at) VALUES ('post', 'a', 'unrelated-key', 'green', 1, 8, 'history-host', 'old-commit', 0, '2026-12-27')`;
  // A newer commit with the same content key keeps the original job's commit and price.
  repo.commit({ unrelated: 'new commit' });
  repo.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  expect(cli('post', '--tasks', 'a').out).toContain(`already posted job ${rows[0].id}`);
  expect(
    (
      await sql`SELECT "commit", price, expected_seconds, peak_gb, container_gb FROM jobs WHERE task = 'a'`
    )[0],
  ).toEqual({
    commit: rows[0].commit,
    price: 3,
    expected_seconds: 4,
    peak_gb: 5.5,
    container_gb: 9,
  });
  await sql`UPDATE workers SET platform = 'darwin', claimed = capacity WHERE project = 'post'`;
  // A claimed job keeps the platforms it was claimed under; a waiting one takes the new commit's.
  await sql`UPDATE jobs SET platforms = '["darwin"]', claim_host = 'mac', claim_token = 't', claimed_at = clock_timestamp()::text WHERE task = 'a'`;
  const claimed = cli('post', '--tasks', 'a');
  expect(claimed.code).toBe(0);
  expect(claimed.out).not.toContain('no live worker');
  await sql`UPDATE jobs SET claim_host = NULL, claim_token = NULL, claimed_at = NULL WHERE task = 'a'`;
  expect(cli('post', '--tasks', 'a').out).toContain('no live worker takes [linux]');
  expect(await sql`SELECT platforms FROM jobs WHERE task = 'a'`).toEqual([
    { platforms: '["linux"]' },
  ]);
  expect(repo.cli(['status', '--ref', 'HEAD', '--json'], env).code).toBe(1);
});

test('reopens a pre-extension registry and executes a legacy writer job', async () => {
  const f = await setupWork(postgres);
  const [{ key }] = JSON.parse(f.poster.cli(['plan', '--json'], f.env).out);
  await f.sql`DROP TABLE IF EXISTS workers`;
  await f.sql`DELETE FROM schema_stamps`;
  await f.sql`ALTER TABLE jobs DROP COLUMN IF EXISTS claim_token`;
  await f.sql`ALTER TABLE jobs DROP COLUMN IF EXISTS rerun_reason`;
  await f.sql`ALTER TABLE jobs DROP COLUMN IF EXISTS price`;
  for (const column of [
    'class',
    'expected_seconds',
    'peak_gb',
    'task_container_gb',
    'container_gb',
  ])
    await f.sql.unsafe(`ALTER TABLE jobs DROP COLUMN IF EXISTS ${column}`);
  const commit = f.poster.git('rev-parse', 'HEAD');
  await f.sql`INSERT INTO jobs (project, "commit", task, key, platforms, poster_host, posted_at) VALUES ('work', ${commit}, 'a', ${key}, ${JSON.stringify([process.platform])}, 'legacy-poster', '2026-12-27')`;
  expect(f.work().code).toBe(0);
  expect((await f.sql`SELECT to_regclass('workers')::text AS name`)[0].name).toBe('workers');
  expect(
    await f.sql`SELECT outcome, poster_host, rerun_reason, price, class, expected_seconds, peak_gb, container_gb FROM jobs`,
  ).toEqual([
    {
      outcome: 'green',
      poster_host: 'legacy-poster',
      rerun_reason: null,
      price: null,
      class: null,
      expected_seconds: null,
      peak_gb: null,
      container_gb: null,
    },
  ]);
});

test('a background job ages from posting and takes its normal turn on the accepting host', async () => {
  const f = await classLine(postgres, 11);
  try {
    f.release('holder');
    await waitFor(async () => f.has('local') || f.has('a'));
    expect(f.has('a')).toBe(true);
    expect(f.has('local')).toBe(false);
    f.release('a');
    await waitFor(async () => f.has('local'));
    f.release('local');
    for (const run of [f.holder, f.worker, f.normal]) expect((await run.done).code).toBe(0);
  } finally {
    for (const id of ['holder', 'local', 'a']) f.release(id);
  }
});
