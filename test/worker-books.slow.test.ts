import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Postgres, waitFor } from './support/postgres';
import { waitFile } from './support/wait-file';
import { directory, launch, setup, task } from './support/work';

const postgres = new Postgres();
beforeAll(() => postgres.start(), 180_000);
afterAll(() => postgres.close());

function killGroup(pid: number) {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

test('a worker that cannot close its ledger exits and frees the next solo turn', async () => {
  const f = await setup(postgres, { a: task('true', { lane: 'solo' }) });
  const preload = join(directory(), 'lock-close.ts');
  writeFileSync(
    preload,
    `import { Database } from 'bun:sqlite';
    let lock;
    function closing(db) {
      if (lock || !db.filename.endsWith('core-budget.db') || !new Error().stack.includes('at close (')) return;
      lock = new Database(db.filename);
      lock.exec('BEGIN IMMEDIATE');
    }
    const exec = Database.prototype.exec;
    Database.prototype.exec = function(sql, ...args) {
      if (sql === 'BEGIN IMMEDIATE') closing(this);
      return exec.call(this, sql.replace('busy_timeout = 5000', 'busy_timeout = 200'), ...args);
    };
    const query = Database.prototype.query;
    Database.prototype.query = function(sql, ...args) {
      if (sql.startsWith('DELETE FROM waiters')) closing(this);
      return query.call(this, sql, ...args);
    };
    const Thread = globalThis.Worker;
    globalThis.Worker = class extends Thread {
      constructor(url, options) {
        super(url, { ...options, preload: [options?.preload ?? [], import.meta.path].flat() });
      }
    };`,
  );
  expect((await f.post()).code).toBe(0);
  const worker = launch(f.worker, ['work'], f.workerEnv, preload);
  await waitFor(async () => worker.child.exitCode !== null, 15);
  const result = await worker.done;
  expect(result.code, result.err).toBe(2);
  expect(result.err).toMatch(/core-budget\.db: closing failed: database is locked/);
  f.source.commit({ input: 'next' });
  f.poster.git('fetch', 'origin', 'HEAD');
  f.poster.git('merge', '--ff-only', 'FETCH_HEAD');
  expect((await f.post()).code).toBe(0);
  const next = launch(f.worker, ['work', '--once'], f.workerEnv);
  await waitFor(async () => next.child.exitCode !== null);
  const second = await next.done;
  expect(second.code, second.err).toBe(0);
  expect(second.out).toContain('finished job');
  expect(await f.sql`SELECT outcome FROM jobs ORDER BY posted_at`).toEqual([
    { outcome: 'green' },
    { outcome: 'green' },
  ]);
}, 45_000);

test('a renewal still in flight at the lease deadline kills work without finishing or returning it', async () => {
  const control = directory();
  const marker = join(control, 'pid');
  const minute = join(control, 'minute');
  const f = await setup(postgres, {
    a: task(`echo $$ > '${marker}'; ${waitFile(control, 'release', 0.05)}`),
  });
  await f.sql.unsafe(`CREATE FUNCTION hang_renewal() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM pg_sleep(600); RETURN NEW; END $$`);
  await f.sql.unsafe(`CREATE TRIGGER renewal_outage BEFORE UPDATE OF renewed_at ON jobs
    FOR EACH ROW WHEN (NEW.renewed_at IS NOT NULL) EXECUTE FUNCTION hang_renewal()`);
  expect((await f.post()).code).toBe(0);
  const worker = launch(f.worker, ['work', '--once'], {
    ...f.workerEnv,
    FAST_CLOCK_MS: '20000',
    FAST_CLOCK_MINUTE: minute,
  });
  await waitFor(async () => existsSync(marker));
  const pid = Number(readFileSync(marker, 'utf8'));
  let backend: number | undefined;
  try {
    await waitFor(async () => {
      const [query] = await f.sql`SELECT pid FROM pg_stat_activity
        WHERE query LIKE 'UPDATE jobs SET renewed_at%' AND wait_event = 'PgSleep'`;
      backend = query?.pid;
      return backend !== undefined;
    });
    writeFileSync(minute, '');
    await waitFor(async () => {
      try {
        process.kill(-pid, 0);
        return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        return true;
      }
    }, 15);
    expect(existsSync(join(control, 'release'))).toBe(false);
    expect(await f.sql`SELECT outcome FROM jobs`).toEqual([{ outcome: null }]);
    expect(await f.sql`SELECT * FROM proofs`).toHaveLength(0);
  } finally {
    if (backend !== undefined) await f.sql`SELECT pg_cancel_backend(${backend})`;
    killGroup(pid);
  }
  await waitFor(async () => worker.child.exitCode !== null);
  const result = await worker.done;
  expect(result.code, result.err).toBe(2);
  expect(result.err).toContain('renewal');
  expect(result.out).not.toMatch(/finished job|returned job/);
}, 45_000);
