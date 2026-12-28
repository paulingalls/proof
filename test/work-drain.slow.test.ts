import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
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

test('SIGUSR2 finishes held jobs, claims no more, and does not wait for room', async () => {
  const control = directory();
  const f = await setup(postgres, {
    a: task(gated(control, 'a')),
    b: task(gated(control, 'b')),
    local: { run: gated(control, 'local'), inputs: ['input'] },
  });
  expect(f.post('--tasks', 'a', 'b').code).toBe(0);
  const env = { ...f.workerEnv, PROOF_CPUS: '1' };
  const jobs = () => f.sql`SELECT task, claim_host, outcome FROM jobs ORDER BY task`;
  const finished = [
    { task: 'a', claim_host: hostname(), outcome: 'green' },
    { task: 'b', claim_host: null, outcome: null },
  ];

  const busy = launch(f.worker, ['work'], env);
  await waitFor(async () => existsSync(join(control, 'a')));
  busy.child.kill('SIGUSR2');
  busy.child.kill('SIGUSR2');
  await waitFor(async () => busy.out().includes('work: draining; claiming no more jobs'));
  expect(busy.child.exitCode).toBeNull();
  writeFileSync(join(control, 'release-a'), '');
  await busy.done;
  expect(busy.child.exitCode, busy.err()).toBe(0);
  expect(await jobs()).toEqual(finished);
  expect(await f.sql`SELECT * FROM workers`).toHaveLength(0);

  const local = launch(f.poster, ['run', '--tasks', 'local'], env);
  await waitFor(async () => existsSync(join(control, 'local')));
  const held = launch(f.worker, ['work'], env);
  await waitFor(async () => held.out().includes('holding b'));
  held.child.kill('SIGUSR2');
  await waitFor(async () => held.child.exitCode !== null);
  expect(held.child.exitCode, held.err()).toBe(0);
  expect(local.child.exitCode).toBeNull();
  expect(await jobs()).toEqual(finished);
  expect(existsSync(join(control, 'b'))).toBe(false);
  writeFileSync(join(control, 'release-local'), '');
  await local.done;
});
