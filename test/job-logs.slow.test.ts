import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { output, Postgres, waitFor } from './support/postgres';
import { setup, task } from './support/work';

const postgres = new Postgres(true);
beforeAll(async () => {
  await postgres.start();
}, 180_000);
afterAll(async () => {
  await postgres.close();
});

test('failed posted task prints its bounded private tail; green stores nothing', async () => {
  const f = await setup(postgres, {
    a: task('seq 1 230; echo private-tail-marker >&2; exit 1'),
    green: task('echo green-private-marker'),
  });
  expect(f.post().code).toBe(0);
  const waiter = output(f.poster.spawnCli(['post', '--wait'], f.env));
  await waitFor(async () => (await f.sql`SELECT id FROM jobs`).length === 2);
  expect(f.work().code).toBe(1);
  const result = await waiter;
  expect(result.code, result.err).toBe(1);
  const block = result.out
    .split(/finished job \d+: a red on [^\n]+\n/)[1]
    ?.split('finished job')[0];
  expect(block).toContain('private-tail-marker\n');
  expect(block).not.toContain('\n1\n');
  expect(block?.trimEnd().split('\n').length).toBeLessThanOrEqual(200);
  expect(Buffer.byteLength(block ?? '')).toBeLessThanOrEqual(65536);
  const rows = await f.sql`SELECT task, tail_payload FROM jobs ORDER BY task`;
  expect(rows[0].tail_payload).toBeTruthy();
  expect(rows[1].tail_payload).toBeNull();
  const tables = await f.sql`SELECT tablename FROM pg_tables WHERE schemaname = current_schema()`;
  for (const { tablename } of tables) {
    const records = await f.sql.unsafe(`SELECT * FROM "${tablename}"`);
    expect(JSON.stringify(records)).not.toContain('private-tail-marker');
    expect(JSON.stringify(records)).not.toContain('green-private-marker');
  }
  for (const env of [f.env, f.workerEnv]) {
    const db = new Database(join(env.PROOF_STATE_DIR, 'store.sqlite'), { readonly: true });
    try {
      const tables = db
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'")
        .all();
      for (const { name } of tables)
        expect(JSON.stringify(db.query(`SELECT * FROM "${name}"`).all())).not.toContain(
          'private-tail-marker',
        );
    } finally {
      db.close();
    }
  }
  const identity = join(f.env.PROOF_STATE_DIR, 'job-logs/private.pem');
  expect(statSync(identity).mode & 0o777).toBe(0o600);
  expect(statSync(join(f.env.PROOF_STATE_DIR, 'job-logs')).mode & 0o777).toBe(0o700);
  expect(readFileSync(identity, 'utf8')).toContain('PRIVATE KEY');
});
