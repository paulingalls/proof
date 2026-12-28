import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { exited, Postgres, waitFor, watchOutput } from './support/postgres';
import { clone, directory, gated, setup, task } from './support/work';

const postgres = new Postgres(true);
beforeAll(async () => {
  await postgres.start();
}, 180_000);
afterAll(async () => {
  await postgres.close();
});

test('fresh posting selects proven platform tasks and fresh workers execute them', async () => {
  const control = directory();
  const f = await setup(postgres, {
    a: task(`echo hit >> '${control}/runs'`),
    local: { run: 'true', inputs: ['input'] },
  });
  expect(f.poster.cli(['record', 'a', '--outcome', 'green'], f.env).code).toBe(0);
  const [{ key }] = JSON.parse(f.poster.cli(['plan', '--json'], f.env).out);
  const posted = f.post('--fresh');
  expect(posted.code).toBe(0);
  expect(posted.out).toContain(`key ${key}`);
  expect(posted.out).toContain('local: no platforms');
  expect(posted.out).toContain('no live fresh worker');
  expect(existsSync(join(control, 'runs'))).toBe(false);
  expect(f.work().code).toBe(0);
  expect(await f.sql`SELECT outcome, claim_host FROM jobs`).toEqual([
    { outcome: null, claim_host: null },
  ]);
  expect(await f.sql`SELECT id FROM results`).toHaveLength(1);
  const commit = f.poster.git('rev-parse', 'HEAD');
  const worked = f.worker.cli(['work', '--fresh', '--once'], f.workerEnv);
  expect(worked.code).toBe(0);
  expect(worked.err).toBe('');
  expect(readFileSync(join(control, 'runs'), 'utf8')).toBe('hit\n');
  expect(await f.sql`SELECT outcome, finishing_host FROM jobs`).toEqual([
    { outcome: 'green', finishing_host: hostname() },
  ]);
  expect(await f.sql`SELECT key, "commit", host, outcome FROM results ORDER BY id`).toEqual([
    { key, commit, host: hostname(), outcome: 'green' },
    { key, commit, host: hostname(), outcome: 'green' },
  ]);
});

test('fresh and ordinary open identities coexist and old workers cannot select fresh rows', async () => {
  const f = await setup(postgres);
  expect(f.post('--fresh').code).toBe(0);
  const [fresh] = await f.sql`SELECT * FROM jobs`;
  const [{ key }] = JSON.parse(f.poster.cli(['plan', '--json'], f.env).out);
  // This is the platform filter used by 0.50–0.53, including pre-token clients.
  expect(
    await f.sql`SELECT id FROM jobs WHERE project = 'work' AND outcome IS NULL AND claim_host IS NULL AND platforms::jsonb @> ${JSON.stringify([process.platform])}::text::jsonb`,
  ).toHaveLength(0);
  expect(f.post().out).toMatch(/^posted job /);
  const commit = f.poster.git('rev-parse', 'HEAD');
  await f.sql`INSERT INTO jobs (project, "commit", task, key, platforms, poster_host, posted_at) VALUES ('work', ${commit}, 'a', ${key}, ${JSON.stringify([process.platform])}, 'legacy', '2026-12-27') ON CONFLICT (project, key) WHERE outcome IS NULL DO NOTHING`;
  expect(f.post().out).toContain('already posted job');
  expect(f.post('--fresh').out).toContain(`already posted job ${fresh.id}`);
  const rows = await f.sql`SELECT * FROM jobs ORDER BY id`;
  expect(rows).toHaveLength(2);
  expect(rows[0]).toEqual(fresh);
  expect(rows[1].key).toBe(key);
  const legacy =
    await f.sql`SELECT id FROM jobs WHERE project = 'work' AND outcome IS NULL AND claim_host IS NULL AND platforms::jsonb @> ${JSON.stringify([process.platform])}::text::jsonb`;
  expect(legacy.map((r: { id: string }) => r.id)).toEqual([rows[1].id]);
  expect(f.worker.cli(['work', '--once', '--fresh'], f.workerEnv).code).toBe(0);
  expect(await f.sql`SELECT outcome FROM jobs WHERE id = ${rows[1].id}`).toEqual([
    { outcome: null },
  ]);
  expect(f.work().code).toBe(0);
  expect(await f.sql`SELECT outcome FROM jobs`).toEqual([
    { outcome: 'green' },
    { outcome: 'green' },
  ]);
  expect(f.post('--fresh').out).toContain('posted job');
  expect(await f.sql`SELECT id FROM jobs`).toHaveLength(3);
});

test('fresh posters share one open job even after it is claimed', async () => {
  const f = await setup(postgres);
  f.poster.git('push', 'origin', 'HEAD:refs/heads/posted');
  const children = [1, 2].map(() => f.poster.spawnCli(['post', '--fresh'], f.env));
  const results = await Promise.all(children.map((child) => watchOutput(child, () => {})));
  expect(results.map((r) => r.code)).toEqual([0, 0]);
  const [job] = await f.sql`SELECT * FROM jobs`;
  expect(await f.sql`SELECT id FROM jobs`).toHaveLength(1);
  await f.sql`UPDATE jobs SET claim_host = 'busy', claim_token = 'token', claimed_at = clock_timestamp()::text`;
  expect(f.poster.cli(['record', 'a', '--outcome', 'red'], f.env).code).toBe(0);
  const repeat = f.post('--fresh');
  expect(repeat.code).toBe(0);
  expect(repeat.out).toContain(`already posted job ${job.id}`);
  expect(await f.sql`SELECT rerun_reason FROM jobs`).toEqual([{ rerun_reason: null }]);
});

test('fresh workers leave an ordinary-only queue untouched', async () => {
  const f = await setup(postgres);
  expect(f.post().code).toBe(0);
  expect(f.worker.cli(['work', '--fresh', '--once'], f.workerEnv).code).toBe(0);
  expect(await f.sql`SELECT claim_host, outcome FROM jobs`).toEqual([
    { claim_host: null, outcome: null },
  ]);
  expect(await f.sql`SELECT id FROM results`).toHaveLength(0);
  const commit = f.poster.commit({ input: 'later fresh commit' });
  expect(f.post('--fresh').code).toBe(0);
  expect(f.worker.cli(['work', '--fresh', '--once'], f.workerEnv).code).toBe(0);
  expect(f.worker.git('rev-parse', 'HEAD')).toBe(commit);
  expect(await f.sql`SELECT outcome FROM jobs ORDER BY id`).toEqual([
    { outcome: null },
    { outcome: 'green' },
  ]);
});

test('fresh workers rerun a red recorded after posting with the fresh reason', async () => {
  const f = await setup(postgres);
  expect(f.poster.cli(['record', 'a', '--outcome', 'green'], f.env).code).toBe(0);
  expect(f.post('--fresh').code).toBe(0);
  expect(f.poster.cli(['record', 'a', '--outcome', 'red'], f.env).code).toBe(0);
  expect(f.worker.cli(['work', '--fresh', '--once'], f.workerEnv).code).toBe(0);
  expect((await f.sql`SELECT rerun_reason FROM results ORDER BY id DESC LIMIT 1`)[0]).toEqual({
    rerun_reason: 'fresh: scheduled fresh run',
  });
  const local = new Database(join(f.workerEnv.PROOF_STATE_DIR, 'proof.db'));
  try {
    expect(local.query('SELECT rerun_reason FROM results ORDER BY id DESC LIMIT 1').get()).toEqual({
      rerun_reason: 'fresh: scheduled fresh run',
    });
  } finally {
    local.close();
  }
});

for (const outcome of ['green', 'red'] as const) {
  test(`fresh ${outcome} finishes from its own run despite a foreign proof`, async () => {
    const control = directory();
    const f = await setup(postgres, {
      a: task(`${gated(control, 'ready')}; exit ${outcome === 'green' ? 0 : 1}`),
    });
    expect(f.post('--fresh').code).toBe(0);
    if (outcome === 'green') {
      // Another host proved the key before the claim: an ordinary worker would finish from it.
      expect(f.poster.cli(['record', 'a', '--outcome', 'green'], f.env).code).toBe(0);
      await f.sql`UPDATE results SET host = 'foreign-host'`;
    }
    const child = f.worker.spawnCli(['work', '--fresh', '--once'], f.workerEnv);
    const done = watchOutput(child, () => {});
    try {
      await waitFor(async () => existsSync(join(control, 'ready')) || child.exitCode !== null);
      expect(child.exitCode).toBe(null);
      expect(f.poster.cli(['record', 'a', '--outcome', 'green'], f.env).code).toBe(0);
      await f.sql`UPDATE results SET host = 'foreign-host'`;
      writeFileSync(join(control, 'release-ready'), '');
      await exited(child, done);
      expect((await done).code).toBe(outcome === 'green' ? 0 : 1);
      expect(await f.sql`SELECT outcome, finishing_host FROM jobs`).toEqual([
        { outcome, finishing_host: hostname() },
      ]);
      expect((await f.sql`SELECT outcome, host FROM results ORDER BY id DESC LIMIT 1`)[0]).toEqual({
        outcome,
        host: hostname(),
      });
      if (outcome === 'red') {
        expect(await f.sql`SELECT kind FROM contradictions`).toEqual([{ kind: 'super' }]);
        expect(await f.sql`SELECT * FROM proofs`).toHaveLength(0);
        const [job] = await f.sql`SELECT tail_payload, log_public_key FROM jobs`;
        expect(job.log_public_key).toBeTruthy();
        expect(job.tail_payload).toBeTruthy();
      }
    } finally {
      writeFileSync(join(control, 'release-ready'), '');
      child.kill('SIGTERM');
      await done;
    }
  });
}

for (const outcome of ['green', 'red', 'incomplete'] as const) {
  test(`fresh wait watches fresh IDs and reports ${outcome} and its host once`, async () => {
    const f = await setup(postgres);
    expect(f.post('--fresh').code).toBe(0);
    expect(f.post().code).toBe(0);
    const [fresh, ordinary] = await f.sql`SELECT id FROM jobs ORDER BY id`;
    const child = f.poster.spawnCli(['post', '--fresh', '--wait'], f.env);
    let text = '';
    const done = watchOutput(child, (out) => {
      text = out;
    });
    try {
      await waitFor(async () => text.includes('already posted job') || child.exitCode !== null);
      expect(child.exitCode).toBe(null);
      await f.sql`UPDATE jobs SET outcome = 'green', finishing_host = 'ordinary', finished_at = clock_timestamp()::text WHERE id = ${ordinary.id}`;
      await f.sql`UPDATE jobs SET outcome = ${outcome}, finishing_host = 'fresh-host', finished_at = clock_timestamp()::text WHERE id = ${fresh.id}`;
      await exited(child, done);
      const result = await done;
      expect(result.code).toBe(outcome === 'green' ? 0 : 1);
      expect(result.out.match(/finished job/g)).toHaveLength(1);
      expect(result.out).toContain(`finished job ${fresh.id}: a ${outcome} on fresh-host`);
      expect(result.out).not.toContain('on ordinary');
    } finally {
      child.kill('SIGTERM');
      await done;
    }
  });
}

test('a waiting fresh worker releases a real fresh post waiter', async () => {
  const f = await setup(postgres);
  const second = clone(f.source);
  const child = second.spawnCli(['work', '--fresh'], f.workerEnv);
  let text = '';
  const done = watchOutput(child, (out) => {
    text = out;
  });
  try {
    await waitFor(async () => text.includes('waiting for jobs') || child.exitCode !== null);
    expect(child.exitCode).toBe(null);
    f.poster.git('push', 'origin', 'HEAD:refs/heads/posted');
    const waiter = f.poster.spawnCli(['post', '--fresh', '--wait'], f.env);
    const waited = watchOutput(waiter, () => {});
    await exited(waiter, waited);
    expect((await waited).code).toBe(0);
    expect((await waited).out).toContain(`green on ${hostname()}`);
    expect((await waited).out).not.toContain('no live');
  } finally {
    child.kill('SIGTERM');
    await done;
  }
});
