import { afterAll, beforeAll, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Postgres, waitFor } from './support/postgres';
import { directory, launch, setup, task } from './support/work';

const postgres = new Postgres();
beforeAll(() => postgres.start(), 180_000);
afterAll(() => postgres.close());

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
