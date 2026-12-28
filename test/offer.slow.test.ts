import { afterAll, beforeAll, expect, test } from 'bun:test';
import { Postgres } from './support/postgres';
import { directory, setup, task } from './support/work';

let postgres: Postgres;
beforeAll(async () => {
  postgres = await new Postgres().start();
}, 180_000);
afterAll(async () => {
  await postgres?.close();
});

test('offer without workers runs the mixed selection and closes its jobs', async () => {
  const tasks = {
    a: task('echo offered-green', { platforms: ['linux'] }),
    red: task('echo offered-red; exit 1'),
    local: task('echo local-green', { platforms: undefined }),
    refused: task('echo must-not-run'),
    proven: task('echo must-not-run'),
    outside: task('echo must-not-run', { sets: ['other'] }),
  };
  const controls = [];
  for (const offer of [false, true]) {
    const f = await setup(postgres, tasks);
    f.poster.git('push', 'origin', 'HEAD:refs/heads/posted');
    expect(f.poster.cli(['record', 'refused', '--outcome', 'red'], f.env).code).toBe(0);
    expect(f.poster.cli(['record', 'proven', '--outcome', 'green'], f.env).code).toBe(0);
    await f.sql`INSERT INTO workers (project, host, platform, capacity, claimed, proof_version, seen_at)
      VALUES ('work', 'other-platform-only', 'darwin', 1, 0, 'test', clock_timestamp())`;
    const result = f.poster.cli(
      [
        'run',
        ...(offer ? ['--offer'] : []),
        '--jobs',
        '2',
        '--tasks',
        'a',
        'red',
        'local',
        'refused',
        'proven',
      ],
      f.env,
    );
    expect(result.code, result.err).toBe(1);
    expect(result.out).toContain('offered-green');
    expect(result.out).toContain('offered-red');
    expect(result.out).toContain('local-green');
    expect(result.out).not.toContain('must-not-run');
    controls.push(result.out.match(/^summary: .+$/m)?.[0]);
    const rows = await f.sql`SELECT task, outcome FROM jobs ORDER BY task`;
    expect(rows).toEqual(
      offer
        ? [
            { task: 'a', outcome: 'green' },
            { task: 'red', outcome: 'red' },
          ]
        : [],
    );
  }
  expect(controls[1]).toBe(controls[0]);
  expect(controls[0]).toContain('green 2, red 1');
});

for (const reason of [
  'tracked dirt',
  'untracked dirt',
  'no remote',
  'no store',
  'excluded store',
  'unreachable store',
]) {
  test(`offer falls back for ${reason}`, async () => {
    const f = await setup(postgres, { a: task('echo ordinary') });
    f.poster.git('push', 'origin', 'HEAD:refs/heads/posted');
    expect(f.poster.cli(['plan'], f.env).code).toBe(0);
    let env: Record<string, string | undefined> = f.env;
    if (reason === 'tracked dirt') f.poster.write('input', 'changed');
    if (reason === 'untracked dirt') f.poster.write('loose', 'changed');
    if (reason === 'no remote') f.poster.commit({ extra: 'unpushed' });
    if (reason === 'no store')
      env = { ...env, PROOF_STORE: undefined, XDG_CONFIG_HOME: directory() };
    if (reason === 'excluded store') {
      const config = directory();
      const { mkdirSync, writeFileSync } = await import('node:fs');
      mkdirSync(`${config}/proof`);
      writeFileSync(`${config}/proof/store`, `${f.env.PROOF_STORE}\nother-project\n`);
      env = { ...env, PROOF_STORE: undefined, XDG_CONFIG_HOME: config };
    }
    if (reason === 'unreachable store')
      env = { ...env, PROOF_STORE: 'postgres://127.0.0.1:1/missing' };
    const result = f.poster.cli(['run', '--offer'], env);
    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain('ordinary');
    expect(result.out).toContain('summary: green 1');
    expect(result.err.match(/offer: nothing offered:/g)).toHaveLength(1);
    expect(await f.sql`SELECT id FROM jobs`).toHaveLength(0);
  });
}

test('offer preserves rerun reasons for posted and local-only reds', async () => {
  const f = await setup(postgres, { a: task(), local: task('true', { platforms: undefined }) });
  f.poster.git('push', 'origin', 'HEAD:refs/heads/posted');
  for (const id of ['a', 'local'])
    expect(f.poster.cli(['record', id, '--outcome', 'red'], f.env).code).toBe(0);
  const refused = f.poster.cli(['run', '--offer'], f.env);
  expect(refused.code, refused.err).toBe(1);
  expect(await f.sql`SELECT id FROM jobs`).toHaveLength(0);
  const result = f.poster.cli(['run', '--offer', '--rerun-red', 'fixed externally'], f.env);
  expect(result.code, result.err).toBe(0);
  expect(await f.sql`SELECT task, rerun_reason, outcome FROM jobs`).toEqual([
    { task: 'a', rerun_reason: 'fixed externally', outcome: 'green' },
  ]);
  expect(
    await f.sql`SELECT task, rerun_reason FROM results WHERE outcome = 'green' ORDER BY task`,
  ).toEqual([
    { task: 'a', rerun_reason: 'fixed externally' },
    { task: 'local', rerun_reason: 'fixed externally' },
  ]);
});
