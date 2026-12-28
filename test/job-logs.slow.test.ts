import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { privateDecrypt } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Postgres } from './support/postgres';
import { directory, setup, task, waiting } from './support/work';

const postgres = new Postgres(true);
beforeAll(async () => {
  await postgres.start();
}, 180_000);
afterAll(async () => {
  await postgres.close();
});

test('only the original posting identity reads a failed job; equal tails encrypt differently', async () => {
  const f = await setup(postgres, { a: task('echo recipient-private-marker; exit 1') });
  expect(f.post().code).toBe(0);
  const identity = readFileSync(join(f.env.PROOF_STATE_DIR, 'job-logs/private.pem'));
  const original = await waiting(f.poster, f.env);
  const foreign = await waiting(f.poster, { ...f.env, PROOF_STATE_DIR: directory() });
  expect(f.work().code).toBe(1);
  expect((await original.done).out).toContain('recipient-private-marker');
  const other = await foreign.done;
  expect(other.out).toContain('only the posting host can read this log tail');
  expect(other.out).not.toContain('recipient-private-marker');
  expect(readFileSync(join(f.env.PROOF_STATE_DIR, 'job-logs/private.pem'))).toEqual(identity);
  const [{ log_public_key: publicKey }] = await f.sql`SELECT log_public_key FROM jobs`;
  const { encryptJobTail } = await import('../src/job-logs');
  const text = { text: 'identical bytes', cut: false };
  // RSA-OAEP alone randomizes the envelope, so compare the per-tail secret and nonce.
  const [one, two] = [0, 1].map(() => JSON.parse(encryptJobTail(publicKey, text)));
  const secret = (envelope: { key: string }) =>
    privateDecrypt({ key: identity, oaepHash: 'sha256' }, Buffer.from(envelope.key, 'base64'));
  expect(secret(one)).not.toEqual(secret(two));
  expect(one.nonce).not.toBe(two.nonce);
  expect(one.ciphertext).not.toBe(two.ciphertext);
});

test('local-only failures name the worker path and old posters send no tail', async () => {
  const f = await setup(postgres, {
    local: task('echo local-private-marker; exit 1', { logs: 'local' }),
    legacy: task('echo legacy-private-marker; exit 1'),
  });
  expect(f.post().code).toBe(0);
  await f.sql`UPDATE jobs SET log_public_key = NULL WHERE task = 'legacy'`;
  const waiter = await waiting(f.poster, f.env);
  expect(f.work().code).toBe(1);
  const result = await waiter.done;
  expect(result.out).toContain('task keeps its log on the worker');
  expect(result.out).toContain('job was posted without a log key');
  expect(result.out).not.toContain('private-marker');
  const rows =
    await f.sql`SELECT task, finishing_host, tail_payload, tail_path FROM jobs ORDER BY task`;
  expect(rows.every((row: { tail_payload: string | null }) => row.tail_payload === null)).toBe(
    true,
  );
  const local = rows[1];
  expect(result.out).toContain(`${local.finishing_host}: ${local.tail_path}`);
  expect(readFileSync(local.tail_path, 'utf8')).toContain('local-private-marker');
});

test('overlong multibyte output is bounded and a huge final line keeps its suffix', async () => {
  const f = await setup(postgres, {
    a: task(`bun -e 'process.stdout.write("界".repeat(30000) + "final-marker")'; exit 1`),
  });
  expect(f.post().code).toBe(0);
  const waiter = await waiting(f.poster, f.env);
  expect(f.work().code).toBe(1);
  const result = await waiter.done;
  const block = result.out.split(/finished job \d+: a red on [^\n]+\n/)[1] as string;
  expect(block).toContain('[log tail cut]\n');
  expect(block).toContain('final-marker');
  expect(block).not.toContain('\ufffd');
  expect(Buffer.byteLength(block)).toBeLessThanOrEqual(65536);
  // Captures append load diagnostics, so a huge last line needs the reader boundary.
  const { postedLogTail } = await import('../src/job-logs');
  const exact = join(directory(), 'exact.log');
  writeFileSync(exact, 'x'.repeat(65536));
  const capped = postedLogTail(exact);
  expect(capped.cut).toBe(true);
  expect(Buffer.byteLength(`${capped.text}\n`)).toBeLessThanOrEqual(65536);
  for (const newline of ['', '\n']) {
    const path = join(directory(), 'huge.log');
    writeFileSync(path, `${'界'.repeat(30000)}end${newline}`);
    const tail = postedLogTail(path);
    expect(tail.cut).toBe(true);
    expect(tail.text).toEndWith(`end${newline}`);
    expect(tail.text).not.toContain('\ufffd');
    expect(Buffer.byteLength(tail.text + (newline ? '' : '\n'))).toBeLessThanOrEqual(65536);
  }
});

test('opening the shared store expires only old tails by database time', async () => {
  const f = await setup(postgres, {
    old: task('echo expired-private-marker; exit 1'),
    fresh: task('echo fresh-private-marker; exit 1'),
  });
  expect(f.post().code).toBe(0);
  expect(f.work().code).toBe(1);
  const before = await f.sql`SELECT task, tail_payload FROM jobs ORDER BY task`;
  expect(before.every((row: { tail_payload: string | null }) => row.tail_payload !== null)).toBe(
    true,
  );
  await f.sql`UPDATE jobs SET tail_created_at = clock_timestamp() - interval '7 days 1 second' WHERE task = 'old'`;
  expect(f.poster.cli(['plan'], f.env).code).toBe(0);
  const rows = await f.sql`SELECT task, tail_payload, tail_reason FROM jobs ORDER BY task`;
  expect(rows).toHaveLength(2);
  expect(rows[0].tail_payload).toBe(before[0].tail_payload);
  expect(rows[1].tail_payload).toBeNull();
  expect(rows[1].tail_reason).toBe('expired');
});

test('a job blocked by a provider returns what the provider printed', async () => {
  const f = await setup(
    postgres,
    { a: task('true', { needs: ['db'] }) },
    { providers: { db: { start: 'echo missing-tool-marker >&2; exit 3', stop: 'true' } } },
  );
  expect(f.post().code).toBe(0);
  const waiter = await waiting(f.poster, f.env);
  expect(f.work().code).toBe(1);
  const result = await waiter.done;
  expect(result.code, result.err).toBe(1);
  expect(result.out).toMatch(
    /finished job \d+: a incomplete on [^\n]+\nprovider 'db' start failed: exit 3\n(?:.*\n)*missing-tool-marker\n/,
  );
});

test('failed posted task prints its bounded private tail; green stores nothing', async () => {
  const f = await setup(postgres, {
    a: task('seq 1 230; echo private-tail-marker >&2; exit 1'),
    green: task('echo green-private-marker'),
  });
  expect(f.post().code).toBe(0);
  const waiter = await waiting(f.poster, f.env);
  expect(f.work().code).toBe(1);
  const result = await waiter.done;
  expect(result.code, result.err).toBe(1);
  const block = result.out
    .split(/finished job \d+: a red on [^\n]+\n/)[1]
    ?.split('finished job')[0];
  expect(block).toContain('private-tail-marker\n');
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
    const db = new Database(join(env.PROOF_STATE_DIR, 'proof.db'), { readonly: true });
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
