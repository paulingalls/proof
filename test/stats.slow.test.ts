import { Database } from 'bun:sqlite';
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Postgres } from './support/postgres';
import { Repo } from './support/repo';

let postgres: Postgres;
const repos: Repo[] = [];
const paths: string[] = [];
beforeAll(async () => {
  postgres = await new Postgres(true).start();
}, 180_000);
afterAll(async () => {
  await postgres?.close();
});
afterEach(() => {
  for (const repo of repos.splice(0)) repo.close();
  for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true });
});
function directory() {
  const path = mkdtempSync(join(tmpdir(), 'proof-stats-'));
  paths.push(path);
  return path;
}
async function setup() {
  const repo = Repo.from('stats-shared', (r) =>
    r.commit({
      'proof.yaml': JSON.stringify({
        version: 1,
        project: 'stats',
        dimensions: { platform: 'printf ios', arch: 'printf arm64' },
        tasks: {
          a: {
            run: 'exit 0',
            inputs: ['input'],
            dimensions: ['platform', 'arch'],
            env: ['STATS_SECRET'],
          },
        },
      }),
      input: 'input',
    }),
  );
  repos.push(repo);
  const { PROOF_STORE, sql } = await postgres.database();
  const env = {
    PROOF_STORE,
    TZ: 'UTC',
    PROOF_STATE_DIR: directory(),
    STATS_SECRET: 'stats-private-sentinel-394827',
  };
  return { repo, sql, env, cli: (...args: string[]) => repo.cli(args, env) };
}

test('shared result history crosses clones and offline history stays local', async () => {
  const { repo, sql, env, cli } = await setup();
  expect(cli('record', 'a', '--outcome', 'green', '--seconds', '20').code).toBe(0);
  for (let i = 0; i < 3; i++) expect(cli('run').code).toBe(0);
  using db = new Database(join(env.PROOF_STATE_DIR, 'proof.db'));
  for (const { name } of db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all())
    expect(JSON.stringify(db.query(`SELECT * FROM "${name}"`).all())).not.toContain(
      env.STATS_SECRET,
    );
  for (const {
    tablename,
  } of await sql`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`)
    expect(JSON.stringify(await sql.unsafe(`SELECT * FROM "${tablename}"`))).not.toContain(
      env.STATS_SECRET,
    );
  const clone = new Repo(repo);
  repos.push(clone);
  const shared = clone.cli(['stats'], { ...env, PROOF_STATE_DIR: directory() });
  expect(shared).toEqual({
    code: 0,
    err: '',
    out: 'a: median 20s; 1 runs in 30d\nhosts: unavailable\nqueue: unavailable\n',
  });
  postgres.stop();
  try {
    expect(cli('record', 'a', '--outcome', 'green', '--seconds', '100').code).toBe(0);
    const run = cli('run');
    expect(run.code).toBe(0);
    expect(run.err).toContain('store unreachable');
    const offline = cli('stats');
    expect(offline.code).toBe(0);
    expect(offline.err).toContain("using this machine's own proofs");
    expect(offline.out).toBe(
      'a: median 60s; 2 runs in 30d\nhosts: unavailable\nqueue: unavailable\n',
    );
  } finally {
    await postgres.restart();
  }
  expect(cli('stats')).toEqual(shared);
}, 60_000);

test('host usage covers readings only and queue percentiles sample each minute once', async () => {
  const { cli, sql, repo, env } = await setup();
  expect(cli('plan').code).toBe(0);
  for (const [offset, busy, depth, waiting, idle] of [
    [4, 2, 0, true, null],
    [3, 2, 0, true, false],
    [2, 10, 2, true, true],
    [1, 2, 10, false, false],
  ] as const) {
    await sql`INSERT INTO host_minutes (host, minute, busy, cpus, depth, waiting, idle_while_waiting, observed_at)
      VALUES ('alpha', date_trunc('minute', clock_timestamp()) - ${offset} * interval '1 minute',
        ${busy}, 10, ${depth}, ${waiting}, ${idle}, clock_timestamp() - interval '1 second')`;
    await sql`INSERT INTO host_minutes (host, minute, busy, cpus, depth, waiting)
      VALUES ('beta', date_trunc('minute', clock_timestamp()) - ${offset} * interval '1 minute',
        1, 2, 999, true)`;
  }
  await sql`INSERT INTO host_minutes (host, minute, busy, cpus, depth, waiting)
    VALUES ('outside', date_trunc('minute', clock_timestamp()) - interval '32 days', 0, 2, 999, true)`;
  await sql`UPDATE host_minutes SET hold_reasons = '{"reserved":true,"memory":true,"solo":true}' WHERE host = 'alpha' AND idle_while_waiting`;
  await sql`UPDATE host_minutes SET hold_reasons = '{"reserved":true}' WHERE host = 'alpha' AND NOT waiting`;
  const result = cli('stats', '--json');
  expect(result.code, result.err).toBe(0);
  const { hosts, queue } = JSON.parse(result.out);
  expect(hosts).toHaveLength(2);
  expect(hosts[0]).toMatchObject({
    host: 'alpha',
    reasons: [
      { reason: 'reserved', minutes: 2 },
      { reason: 'memory', minutes: 1 },
      { reason: 'solo', minutes: 1 },
    ],
    reasonMinutes: 2,
    cpus: 10,
    idleWhileWaitingMinutes: 1,
    waitingMinutes: 3,
    coveredMinutes: 4,
    judgedMinutes: 3,
    judgedWaitingMinutes: 2,
  });
  expect(hosts[0].busyCores).toBeCloseTo(4, 10);
  expect(hosts[1]).toMatchObject({
    host: 'beta',
    reasons: [],
    reasonMinutes: 0,
    busyCores: 1,
    cpus: 2,
    idleWhileWaitingMinutes: 0,
    waitingMinutes: 4,
    coveredMinutes: 4,
    judgedMinutes: 0,
    judgedWaitingMinutes: 0,
  });
  const [{ minutes }] = await sql`SELECT (extract(epoch FROM
    (date_trunc('minute', clock_timestamp()) - date_trunc('day', clock_timestamp()) + interval '29 days')) / 60 + 1)::int AS minutes`;
  expect(hosts[0].coverage).toBeCloseTo(400 / minutes, 5);
  expect(queue).toMatchObject({ median: 1, peak: 10, coveredMinutes: 4 });
  expect(queue.p90).toBeCloseTo(7.6, 10);
  expect(queue.coverage).toBeCloseTo(400 / minutes, 5);
  expect(cli('stats').out).toContain(
    'alpha: busy 4 of 10 CPUs; idle while waiting 1/3 judged minutes (33.33%); waiting 3 minutes (50% idle of 2 judged waiting minutes); coverage',
  );
  expect(cli('stats').out).toContain(
    'beta: busy 1 of 2 CPUs; idle while waiting 0/0 judged minutes (unavailable); waiting 4 minutes (unavailable idle of 0 judged waiting minutes)',
  );
  expect(cli('stats').out).toContain(
    'alpha: reasons reserved 2 minutes; memory 1 minutes; solo 1 minutes; counts overlap; minutes without reasons are left out',
  );
  expect(cli('stats').out).toContain('beta: reasons unavailable');
  expect(cli('stats').out).toContain('queue: median 1; p90 7.6; sampled peak 10; coverage');
  await sql`INSERT INTO host_minutes (host, minute, busy, cpus, depth, waiting)
    VALUES ('retained', clock_timestamp() - interval '29 days', 0, 2, 0, false)`;
  const poster = new Repo(repo);
  repos.push(poster);
  poster.git('push', 'origin', 'HEAD:refs/heads/posted');
  expect(poster.cli(['post'], env).code).toBe(0);
  expect(await sql`SELECT host FROM host_minutes WHERE host IN ('outside', 'retained')`).toEqual([
    { host: 'retained' },
  ]);
  await sql`DELETE FROM host_minutes`;
  expect(JSON.parse(cli('stats', '--json').out)).toMatchObject({ hosts: [], queue: null });
});
