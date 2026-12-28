import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Postgres, waitFor } from './support/postgres';
import { directory, gated, launch, setup, task } from './support/work';

const postgres = new Postgres();
beforeAll(async () => {
  await postgres.start();
}, 180_000);
afterAll(async () => {
  await postgres.close();
});

test('a fresh offered run without workers executes proven tasks here and leaves ordinary jobs alone', async () => {
  const control = directory();
  const hit = (id: string) => `echo hit >> '${control}/${id}'`;
  const f = await setup(postgres, {
    a: task(hit('a')),
    local: task(hit('local'), { platforms: undefined }),
  });
  expect(f.post('--tasks', 'a').code).toBe(0);
  for (const id of ['a', 'local'])
    expect(f.poster.cli(['record', id, '--outcome', 'green'], f.env).code).toBe(0);
  const result = f.poster.cli(['run', '--fresh', '--offer', '--priority', 'background'], f.env);
  expect(result.code, result.err).toBe(0);
  expect(result.out).toContain('summary: green 2');
  for (const id of ['a', 'local']) expect(readFileSync(join(control, id), 'utf8')).toBe('hit\n');
  const jobs =
    await f.sql`SELECT key LIKE 'fresh:%' AS fresh, outcome, class FROM jobs ORDER BY id`;
  expect(jobs).toEqual([
    { fresh: false, outcome: null, class: 'normal' },
    { fresh: true, outcome: 'green', class: 'background' },
  ]);
});

test('a fresh worker takes offered fresh jobs, and its red reads like a local one', async () => {
  const control = directory();
  const f = await setup(postgres, {
    a: task(gated(control, 'a'), { platforms: undefined }),
    far: task(`echo hit >> '${control}/far'; echo far-marker; exit 1`),
  });
  expect(f.poster.cli(['record', 'far', '--outcome', 'green'], f.env).code).toBe(0);
  f.poster.git('push', 'origin', 'HEAD:refs/heads/posted');
  const offered = launch(f.poster, ['run', '--fresh', '--offer', '--jobs', '1'], {
    ...f.env,
    PROOF_CPUS: '1',
  });
  await waitFor(async () => existsSync(join(control, 'a')));
  expect(f.worker.cli(['work', '--once'], f.workerEnv).code).toBe(0);
  expect(existsSync(join(control, 'far'))).toBe(false);
  expect(f.worker.cli(['work', '--fresh', '--once'], f.workerEnv).code).toBe(1);
  writeFileSync(join(control, 'release-a'), '');
  const result = await offered.done;
  expect(result.code, result.err).toBe(1);
  expect(result.out).toContain('far-marker\n');
  expect(result.out).toMatch(/^red far; ran on \S+; job \d+$/m);
  expect(result.out).toContain('summary: green 1, red 1');
  expect(readFileSync(join(control, 'far'), 'utf8')).toBe('hit\n');
});
