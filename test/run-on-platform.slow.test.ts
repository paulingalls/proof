import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { Postgres, waitFor } from './support/postgres';
import { clone, directory, foreignPlatform, launch, setup, task } from './support/work';

const postgres = new Postgres();
const here = process.platform;
const other = here === 'darwin' ? 'linux' : 'darwin';
beforeAll(async () => {
  await postgres.start();
}, 180_000);
afterAll(async () => {
  await postgres.close();
});

test('a matching target executes a proven task here even with offer, without posting', async () => {
  const control = directory();
  const f = await setup(postgres, { a: task(`echo hit >> '${control}/a'`) });
  expect(f.poster.cli(['record', 'a', '--outcome', 'green'], f.env).code).toBe(0);
  const result = f.poster.cli(['run', '--offer', '--on', here, '--tasks', 'a'], f.env);
  expect(result.code, result.err).toBe(0);
  expect(readFileSync(join(control, 'a'), 'utf8')).toBe('hit\n');
  expect(await f.sql`SELECT id FROM jobs`).toHaveLength(0);
  expect(await f.sql`SELECT id FROM results`).toHaveLength(2);
});

for (const command of ['run', 'post']) {
  for (const platforms of [[other], undefined]) {
    test(`${command} preflights the whole selection: ${platforms}`, async () => {
      const control = directory();
      const f = await setup(postgres, {
        a: task(`touch '${control}/a'`),
        b: task('true', { platforms }),
      });
      expect(f.poster.cli(['plan'], f.env).code).toBe(0);
      f.poster.git('push', 'origin', 'HEAD:refs/heads/posted');
      const result = f.poster.cli([command, '--on', here, '--tasks', 'a', 'b'], f.env);
      expect(result.code).toBe(2);
      expect(result.err).toContain(`b: --on ${here}`);
      expect(result.err).toContain(platforms ? other : 'none');
      expect(await f.sql`SELECT id FROM jobs`).toHaveLength(0);
      expect(existsSync(join(control, 'a'))).toBe(false);
    });
  }
}

for (const [red, proven] of [
  [false, true],
  [true, true],
  [true, false],
]) {
  test(`a foreign target waits for ordinary work and records an ordinary result: red=${red} proven=${proven}`, async () => {
    const control = directory();
    const f = await setup(postgres, {
      a: task(`echo hit >> '${control}/a'; ${red ? 'exit 1' : 'true'}`, {
        platforms: ['darwin', 'linux'],
      }),
    });
    if (proven) expect(f.poster.cli(['record', 'a', '--outcome', 'green'], f.env).code).toBe(0);
    const [{ key }] = JSON.parse(f.poster.cli(['plan', '--json'], f.env).out);
    f.poster.git('push', 'origin', 'HEAD:refs/heads/posted');
    const offered = launch(
      f.poster,
      ['run', '--on', here, '--tasks', 'a'],
      f.env,
      foreignPlatform(),
    );
    await waitFor(
      async () => offered.out().includes('posted job') || offered.child.exitCode !== null,
    );
    expect(offered.child.exitCode, offered.err()).toBe(null);
    expect(existsSync(join(control, 'a'))).toBe(false);
    expect(await f.sql`SELECT key, platforms, class FROM jobs`).toEqual([
      { key: `on:${here}:${key}`, platforms: JSON.stringify([`on:${here}`]), class: 'normal' },
    ]);
    expect(f.work().code).toBe(red ? 1 : 0);
    const result = await offered.done;
    expect(result.code, result.out + result.err).toBe(red ? 1 : 0);
    expect(result.out).toContain(`a ${red ? 'red' : 'green'} on ${hostname()}`);
    expect(readFileSync(join(control, 'a'), 'utf8')).toBe('hit\n');
    expect(
      await f.sql`SELECT key, platform, outcome FROM results ORDER BY id DESC LIMIT 1`,
    ).toEqual([{ key, platform: here, outcome: red ? 'red' : 'green' }]);
    const independent = clone(f.source);
    const reported = !red ? 'PROVEN a' : proven ? 'contested: red' : 'REFUSED a: no input changed';
    const planned = independent.cli(['plan'], { ...f.env, PROOF_STATE_DIR: directory() });
    expect(planned.out).toContain(reported);
    if (red) expect(planned.out).toContain(`on ${hostname()} (${here}) `);
    const foreignPlan = launch(
      independent,
      ['plan'],
      { ...f.env, PROOF_STATE_DIR: directory() },
      foreignPlatform(),
    );
    expect((await foreignPlan.done).out).toContain(reported);
    if (red && proven) {
      expect(await f.sql`SELECT kind FROM contradictions`).toEqual([{ kind: 'ordinary' }]);
      expect(await f.sql`SELECT task FROM proofs`).toHaveLength(1);
    }
    if (!proven) {
      const refused = independent.cli(['run', '--tasks', 'a'], {
        ...f.env,
        PROOF_STATE_DIR: directory(),
      });
      expect(refused.code, refused.err).toBe(1);
      expect(refused.out).toContain('log of the red from job');
      expect(readFileSync(join(control, 'a'), 'utf8')).toBe('hit\n');
    }
  });
}

test('foreign ordinary, target fresh and older target workers leave a target waiting', async () => {
  const f = await setup(postgres);
  expect(f.poster.cli(['plan'], f.env).code).toBe(0);
  await f.sql`INSERT INTO workers (project, host, platform, capacity, claimed, proof_version, seen_at)
    VALUES ('work', 'foreign', ${other}, 1, 0, 'test', clock_timestamp()),
    ('work', 'fresh:target', ${`fresh:${here}`}, 1, 0, 'test', clock_timestamp()),
    ('work', 'older', ${here}, 1, 0, '0.75.0', clock_timestamp())`;
  f.poster.git('push', 'origin', 'HEAD:refs/heads/posted');
  const offered = launch(f.poster, ['run', '--on', here], f.env, foreignPlatform());
  await waitFor(
    async () => offered.out().includes('no live worker') || offered.child.exitCode !== null,
  );
  expect(offered.child.exitCode, offered.err()).toBe(null);
  expect(offered.out()).toContain(
    `no live worker takes [${here}]: workers older than proof 0.76.0 cannot see a job sent to one platform: older (0.75.0)\n`,
  );
  expect(f.worker.cli(['work', '--fresh', '--once'], f.workerEnv).code).toBe(0);
  expect(await f.sql`SELECT outcome, claim_host FROM jobs`).toEqual([
    { outcome: null, claim_host: null },
  ]);
  expect(await f.sql`SELECT id FROM results`).toHaveLength(0);
  offered.child.kill('SIGINT');
  expect((await offered.done).code).toBe(130);
});

test('a worker forces only targeted jobs and drains both identities of a contested task', async () => {
  const control = directory();
  const f = await setup(
    postgres,
    {
      a: task(`echo hit >> '${control}/a'`, { needs: ['ready'] }),
      b: task(`echo must-not-run >> '${control}/b'`),
    },
    { providers: { ready: { start: 'true' } } },
  );
  expect(f.post('--tasks', 'b').code).toBe(0);
  for (const id of ['a', 'b'])
    expect(f.poster.cli(['record', id, '--outcome', 'green'], f.env).code).toBe(0);
  await f.sql`UPDATE results SET host = 'original-prover' WHERE task = 'b'`;
  expect(f.post('--on', here, '--tasks', 'a').code).toBe(0);
  expect(f.post('--on', here, '--tasks', 'a').out).toContain('already posted job');
  await f.sql`UPDATE jobs SET claim_host = 'busy', claim_token = 'held', renewed_at = clock_timestamp() WHERE key LIKE 'on:%'`;
  expect(f.post('--on', here, '--tasks', 'a').out).toContain('already posted job');
  await f.sql`UPDATE jobs SET claim_host = NULL, claim_token = NULL, renewed_at = NULL WHERE key LIKE 'on:%'`;
  expect(await f.sql`SELECT id FROM jobs`).toHaveLength(2);
  const worked = f.work();
  expect(worked.code, worked.err).toBe(0);
  expect(worked.out).toContain('PROVEN b');
  expect(worked.out).toContain('original-prover');
  expect(readFileSync(join(control, 'a'), 'utf8')).toBe('hit\n');
  expect(existsSync(join(control, 'b'))).toBe(false);
  expect(await f.sql`SELECT outcome FROM jobs`).toEqual([
    { outcome: 'green' },
    { outcome: 'green' },
  ]);
  expect(f.poster.cli(['record', 'a', '--outcome', 'red'], f.env).code).toBe(0);
  expect(f.post('--rerun-red', 'validate', '--tasks', 'a').code).toBe(0);
  expect(f.post('--on', here, '--priority', 'background', '--tasks', 'a').code).toBe(0);
  expect(await f.sql`SELECT outcome, class FROM jobs WHERE key LIKE 'on:%' ORDER BY id`).toEqual([
    { outcome: 'green', class: 'normal' },
    { outcome: null, class: 'background' },
  ]);
  expect(f.work().code).toBe(0);
  expect(readFileSync(join(control, 'a'), 'utf8')).toBe('hit\nhit\n');
  expect(await f.sql`SELECT id FROM jobs WHERE outcome IS NULL`).toHaveLength(0);
});
