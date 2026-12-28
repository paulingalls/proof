import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { command, launch, share } from './support/budget';
import { fixture, stop, task, until } from './support/jobs';

type Fixture = ReturnType<typeof fixture>;

/** Runs with a 200 ms busy timeout and counts the write transactions on the core budget. */
function instrumented(f: Fixture, env: Record<string, string>, ...args: string[]) {
  const writes = join(f.directory(), 'writes');
  const preload = join(f.directory(), 'instrument.ts');
  appendFileSync(writes, '');
  writeFileSync(
    preload,
    `import { Database } from 'bun:sqlite';
    import { appendFileSync } from 'node:fs';
    const exec = Database.prototype.exec;
    Database.prototype.exec = function(sql, ...args) {
      if (this.filename.endsWith('core-budget.db') && sql === 'BEGIN IMMEDIATE')
        appendFileSync(${JSON.stringify(writes)}, '.');
      return exec.call(this, sql.replace('busy_timeout = 5000', 'busy_timeout = 200'), ...args);
    };`,
  );
  const run = launch(f, { ...env, BUN_OPTIONS: `--preload=${preload}` }, ...args);
  return { ...run, writes: () => readFileSync(writes, 'utf8').length };
}

function lock(f: Fixture) {
  const db = new Database(join(f.env.PROOF_STATE_DIR, 'core-budget.db'));
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('BEGIN IMMEDIATE');
  return db;
}

test('a waiting run writes the ledger a few times a second however many tasks it holds', async () => {
  const a = fixture({ a: task(command('a')) });
  const ids = Array.from({ length: 40 }, (_, i) => `b${i}`);
  const b = fixture(Object.fromEntries(ids.map((id) => [id, task('true')])));
  const env = share(a, b, '1');
  const first = launch(a, env);
  let second: ReturnType<typeof instrumented> | undefined;
  try {
    await until(() => a.has('a'));
    second = instrumented(b, { ...b.env, PROOF_CPUS: '1' }, '--jobs', '4');
    await until(() => Boolean(second?.text().includes('core budget: holding')));
    const before = second.writes();
    await Bun.sleep(1000);
    const written = second.writes() - before;
    expect(written).toBeGreaterThan(1);
    expect(written).toBeLessThan(ids.length);
    a.mark('release-a');
    await first.green();
    await second.green();
  } finally {
    a.mark('release-a');
    await stop(first.child);
    if (second) await stop(second.child);
  }
}, 30000);

test('a run outlasts a locked ledger while it holds one task and finishes another', async () => {
  const f = fixture({ a: task(command('a')), b: task(command('b')) });
  const run = instrumented(f, { ...f.env, PROOF_CPUS: '1' }, '--jobs', '2');
  let held: Database | undefined;
  try {
    await until(() => f.has('a') && run.text().includes('core budget: holding b'));
    held = lock(f);
    // First only b's claim meets the lock; then a's release does.
    await Bun.sleep(700);
    f.mark('release-a');
    await Bun.sleep(700);
    expect(run.child.exitCode).toBe(null);
    held.close();
    await until(() => f.has('b'));
    f.mark('release-b');
    await run.green();
  } finally {
    held?.close();
    f.mark('release-a');
    f.mark('release-b');
    await stop(run.child);
  }
}, 30000);

test('a ledger that stays locked fails the release by file and operation', async () => {
  const f = fixture({ a: task(command('a')) });
  const run = instrumented(f, { ...f.env, PROOF_CPUS: '1' });
  let held: Database | undefined;
  try {
    await until(() => f.has('a'));
    held = lock(f);
    f.mark('release-a');
    expect(await run.child.exited).toBe(2);
    expect(await run.errors).toMatch(/core-budget\.db: releasing 'a' failed: database is locked/);
  } finally {
    held?.close();
    f.mark('release-a');
    await stop(run.child);
  }
}, 30000);
