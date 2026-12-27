import { Database } from 'bun:sqlite';
import { expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type fixture, killGroup, wait } from './jobs';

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
export function launch(f: Fixture, env: Record<string, string>, ...args: string[]) {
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
export const hold = (id: string, price: string, claimed: string, capacity: number) =>
  `core budget: holding ${id}; price ${price} cores; claimed ${claimed} of ${capacity} cores`;
export const command = (id: string) => `touch scratch/${id}; ${wait(`release-${id}`)}`;
