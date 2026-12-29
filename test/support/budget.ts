import { Database } from 'bun:sqlite';
import { expect } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type fixture, killGroup, preloaded, wait } from './jobs';

type Fixture = ReturnType<typeof fixture>;
export function seed(f: Fixture, id: string, samples: number[], seconds = 1) {
  expect(f.repo.cli(['plan'], f.env).code).toBe(0);
  const project = JSON.parse(readFileSync(join(f.repo.path, 'proof.yaml'), 'utf8')).project;
  using db = new Database(join(f.env.PROOF_STATE_DIR, 'proof.db'));
  db.exec('PRAGMA busy_timeout = 5000');
  const insert = db.query(`INSERT INTO results
    (project, task, key, outcome, seconds, cpu_seconds, host, "commit", dirty, finished_at)
    VALUES (?, ?, 'history', 'green', ?, ?, 'host', 'commit', 0, ?)`);
  for (const price of samples)
    insert.run(project, id, seconds, seconds * price, new Date().toISOString());
}
export function share(a: Fixture, b: Fixture, capacity: string, project = 'other') {
  const declaration = JSON.parse(readFileSync(join(b.repo.path, 'proof.yaml'), 'utf8'));
  b.repo.commit({ 'proof.yaml': JSON.stringify({ ...declaration, project }) });
  b.env.PROOF_STATE_DIR = a.env.PROOF_STATE_DIR;
  return { ...a.env, PROOF_CPUS: capacity };
}
export function launch(f: Fixture, env: Record<string, string | undefined>, ...args: string[]) {
  const child = f.repo.spawnCli(['run', ...args], env);
  let out = '';
  const output = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout) out += decoder.decode(chunk, { stream: true });
    out += decoder.decode();
  })();
  const errors = new Response(child.stderr).text();
  return {
    child,
    errors,
    text: () => out,
    async green() {
      expect(await child.exited).toBe(0);
      await output;
      expect(await errors).toBe('');
      return out;
    },
  };
}
export function cleanupGroup(pid: number) {
  try {
    killGroup(pid);
  } catch (error) {
    // macOS cannot signal a group containing only zombies awaiting reaping.
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
  }
}
export function claims(f: Fixture) {
  using db = new Database(join(f.env.PROOF_STATE_DIR, 'core-budget.db'));
  db.exec('PRAGMA busy_timeout = 5000');
  return db.query('SELECT task, price FROM claims ORDER BY task').all();
}
export function claimedMemory(f: Fixture) {
  using db = new Database(join(f.env.PROOF_STATE_DIR, 'core-budget.db'));
  db.exec('PRAGMA busy_timeout = 5000');
  return db.query('SELECT task, memory FROM claims ORDER BY task').all();
}
export function auditClaims(f: Fixture) {
  using db = new Database(join(f.env.PROOF_STATE_DIR, 'core-budget.db'));
  db.exec(`CREATE TABLE claim_events (op TEXT, task TEXT, price REAL, run TEXT, owner INTEGER,
    claimed_at INTEGER);
    CREATE TRIGGER claim_insert AFTER INSERT ON claims BEGIN
      INSERT INTO claim_events SELECT 'insert', NEW.task, NEW.price, NEW.run, NEW.owner, NEW.claimed_at;
    END;
    CREATE TRIGGER claim_resize AFTER UPDATE OF price ON claims WHEN OLD.price <> NEW.price BEGIN
      INSERT INTO claim_events SELECT 'resize', NEW.task, NEW.price, NEW.run, NEW.owner, NEW.claimed_at;
    END;
    CREATE TRIGGER claim_delete AFTER DELETE ON claims BEGIN
      INSERT INTO claim_events SELECT 'delete', OLD.task, OLD.price, OLD.run, OLD.owner, OLD.claimed_at;
    END;`);
  return (task: string) => {
    using reading = new Database(join(f.env.PROOF_STATE_DIR, 'core-budget.db'));
    return reading.query('SELECT * FROM claim_events WHERE task = ? ORDER BY rowid').all(task);
  };
}
export const hold = (id: string, price: string, claimed: string, capacity: number) =>
  `core budget: holding ${id}; price ${price} cores; claimed ${claimed} of ${capacity} cores`;
export const command = (id: string) => `touch scratch/${id}; ${wait(`release-${id}`)}`;

export function observed(f: ReturnType<typeof fixture>, capacity: string) {
  f.env = { ...f.env, PROOF_CPUS: capacity } as typeof f.env;
  const clock = join(f.directory(), 'clock');
  const calls = join(f.directory(), 'calls');
  writeFileSync(clock, '0');
  writeFileSync(calls, '');
  const running = preloaded(
    f,
    `
    import { CoreBudget } from ${JSON.stringify(new URL('../../src/core-budget.ts', import.meta.url).pathname)};
    import { readFileSync, appendFileSync } from 'node:fs';
    const claim = CoreBudget.prototype.claim;
    CoreBudget.prototype.claim = function(id) {
      const offset = Number(readFileSync(${JSON.stringify(clock)}, 'utf8'));
      const now = Date.now;
      let admitted;
      try {
        Date.now = () => now() + offset;
        admitted = claim.call(this, id);
        return admitted;
      } finally {
        Date.now = now;
        appendFileSync(${JSON.stringify(calls)}, offset + ':' + admitted + '\\n');
      }
    };
  `,
  );
  return {
    ...running,
    offset: (value: number) => writeFileSync(clock, String(value)),
    calls: () => readFileSync(calls, 'utf8').trim().split('\n'),
  };
}
