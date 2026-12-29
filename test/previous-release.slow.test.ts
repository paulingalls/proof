import { afterAll, beforeAll, expect, test } from 'bun:test';
import { hostname } from 'node:os';
import { exited, output, Postgres, waitFor, watchOutput } from './support/postgres';
import { clone, directory, launch, setup } from './support/work';

const postgres = new Postgres(true);
beforeAll(async () => {
  await postgres.start();
}, 180_000);
afterAll(async () => {
  await postgres.close();
});

test('previous-release workers and waiting posters keep working on a current store', async () => {
  const f = await setup(postgres);
  // The store is created by this version: one created by the older worker is not migrated.
  expect(f.poster.cli(['plan'], f.env).code).toBe(0);
  await f.sql`DROP TABLE host_minutes`;
  await f.sql`DELETE FROM schema_stamps`;
  const current = launch(f.worker, ['work'], { ...f.workerEnv, FAST_CLOCK_MS: '20000' });
  await waitFor(async () => current.out().includes('waiting for jobs'));
  await waitFor(async () => (await f.sql`SELECT 1 FROM host_minutes`).length > 0);
  current.child.kill('SIGTERM');
  await exited(current.child, current.done);
  const oldCli = new URL('../node_modules/proof-previous/src/cli.ts', import.meta.url).pathname;
  const old = (repo: typeof f.worker, args: string[], env: typeof f.env) =>
    Bun.spawn([process.execPath, '--no-env-file', oldCli, ...args], {
      cwd: repo.path,
      env: repo.cliEnv(env),
      stdout: 'pipe',
      stderr: 'pipe',
    });
  const worker = old(f.worker, ['work'], f.workerEnv);
  let text = '';
  const worked = watchOutput(worker, (out) => {
    text = out;
  });
  try {
    await waitFor(async () => text.includes('waiting for jobs'));
    const doctor = f.poster.cli(['doctor'], f.env);
    expect(doctor.code, doctor.err).toBe(0);
    expect(doctor.out).toContain('proof 0.60.2; live');
    expect(await f.sql`SELECT no_room FROM workers`).toEqual([{ no_room: null }]);
    f.poster.git('push', 'origin', 'HEAD:refs/heads/posted');
    const poster = old(f.poster, ['post', '--wait'], f.env);
    const posted = await output(poster);
    expect(posted.code, posted.err).toBe(0);
    expect(posted.out).toContain('green on');
    const targeted = f.post('--on', process.platform);
    expect(targeted.code, targeted.err).toBe(0);
    const [target] = await f.sql`SELECT id FROM jobs WHERE outcome IS NULL`;
    f.poster.commit({ input: 'current poster' });
    await f.sql`INSERT INTO results (project, task, key, outcome, seconds, cpu_seconds, peak_gb, host, "commit", dirty, finished_at)
      VALUES ('work', 'a', 'measured', 'green', 2, 2, 1, 'host', 'old', 0, '2026-12-28')`;
    const current = f.post('--priority', 'background');
    expect(current.code, current.err).toBe(0);
    await waitFor(
      async () =>
        (await f.sql`SELECT outcome FROM jobs ORDER BY id DESC LIMIT 1`)[0]?.outcome === 'green',
    );
    const [job] =
      await f.sql`SELECT class, expected_seconds, peak_gb FROM jobs ORDER BY id DESC LIMIT 1`;
    expect(job.class).toBe('background');
    expect(job.expected_seconds).toBeGreaterThan(0);
    expect(job.peak_gb).toBeGreaterThanOrEqual(1);
    expect(text).not.toContain('key differs from posted key');
    expect(await f.sql`SELECT outcome, claim_host FROM jobs WHERE id = ${target.id}`).toEqual([
      { outcome: null, claim_host: null },
    ]);
    const currentWorker = clone(f.source);
    const before = (await f.sql`SELECT id FROM results`).length;
    const validated = currentWorker.cli(['work', '--once'], {
      ...f.workerEnv,
      PROOF_STATE_DIR: directory(),
    });
    expect(validated.code, validated.err).toBe(0);
    expect(await f.sql`SELECT outcome FROM jobs WHERE id = ${target.id}`).toEqual([
      { outcome: 'green' },
    ]);
    expect(await f.sql`SELECT id FROM results`).toHaveLength(before + 1);
  } finally {
    worker.kill('SIGTERM');
    await worked;
  }
});

test('a 0.79.0 store gains verdicts while its worker keeps beating', async () => {
  const f = await setup(postgres);
  const oldCli = new URL('../node_modules/proof-0.79/src/cli.ts', import.meta.url).pathname;
  const clock = new URL('./support/fast-clock.ts', import.meta.url).pathname;
  const old = Bun.spawn([process.execPath, '--no-env-file', '--preload', clock, oldCli, 'work'], {
    cwd: f.worker.path,
    env: f.worker.cliEnv({ ...f.workerEnv, FAST_CLOCK_MS: '20000' }),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const done = output(old);
  try {
    await waitFor(async () => {
      if (old.exitCode !== null) throw new Error(JSON.stringify(await done));
      const [table] = await f.sql`SELECT to_regclass('host_minutes') AS name`;
      return table.name && (await f.sql`SELECT 1 FROM host_minutes`).length > 0;
    });
    const report = f.poster.cli(['stats', '--json'], f.env);
    expect(report.code, report.err).toBe(0);
    expect(JSON.parse(report.out).hosts).toMatchObject([{ judgedMinutes: 0 }]);
    expect(await f.sql`SELECT DISTINCT idle_while_waiting FROM host_minutes`).toEqual([
      { idle_while_waiting: null },
    ]);
    await f.sql`DELETE FROM host_minutes`;
    await f.sql`UPDATE workers SET seen_at = 'epoch'`;
    await waitFor(
      async () =>
        (await f.sql`SELECT 1 FROM workers WHERE seen_at > 'epoch'::timestamptz`).length > 0,
    );
    await waitFor(async () => (await f.sql`SELECT 1 FROM host_minutes`).length > 0);
    await f.sql`CREATE FUNCTION pin_minute() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN NEW.minute := coalesce((SELECT min(minute) FROM host_minutes), NEW.minute); RETURN NEW; END $$`;
    await f.sql`CREATE TRIGGER pin_minute BEFORE INSERT ON host_minutes FOR EACH ROW EXECUTE FUNCTION pin_minute()`;
    const other = clone(f.source);
    other.commit({ 'proof.yaml': JSON.stringify({ version: 1, project: 'other', tasks: {} }) });
    const current = launch(other, ['work'], { ...f.workerEnv, FAST_CLOCK_MS: '20000' });
    await waitFor(
      async () =>
        (await f.sql`SELECT 1 FROM host_minutes WHERE idle_while_waiting = false`).length > 0,
    );
    expect(await f.sql`SELECT DISTINCT host, idle_while_waiting FROM host_minutes`).toEqual([
      { host: hostname(), idle_while_waiting: false },
    ]);
    current.child.kill('SIGTERM');
    await exited(current.child, current.done);
  } finally {
    old.kill('SIGTERM');
    await done;
  }
});
