import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Postgres } from './support/postgres';
import { Repo } from './support/repo';

let postgres: Postgres;
const repos: Repo[] = [];
const paths: string[] = [];
beforeAll(async () => {
  postgres = await new Postgres().start();
}, 180_000);
afterAll(async () => {
  await postgres?.close();
});
afterEach(() => {
  for (const repo of repos.splice(0)) repo.close();
  for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true });
});
function directory() {
  const path = mkdtempSync(join(tmpdir(), 'proof-post-'));
  paths.push(path);
  return path;
}
function document(platforms?: unknown) {
  return JSON.stringify({
    version: 1,
    project: 'post',
    tasks: {
      a: {
        run: 'echo must-not-execute',
        inputs: ['input'],
        sets: ['s'],
        ...(platforms === undefined ? {} : { platforms }),
      },
    },
  });
}
function fixture(platforms?: unknown) {
  const source = new Repo();
  repos.push(source);
  source.commit({ 'proof.yaml': document(platforms), input: 'a' });
  const repo = new Repo(source);
  repos.push(repo);
  return repo;
}

test('platform scheduling metadata parses without changing a proven key', () => {
  const repo = fixture();
  const env = { PROOF_STATE_DIR: directory() };
  expect(repo.cli(['record', 'a', '--outcome', 'green'], env).code).toBe(0);
  const before = JSON.parse(repo.cli(['plan', '--json'], env).out);
  for (const platforms of [['linux'], ['darwin'], ['darwin', 'linux']]) {
    repo.commit({ 'proof.yaml': document(platforms) });
    const plan = repo.cli(['plan', '--json'], env);
    expect(plan.err).toBe('');
    expect(plan.code).toBe(0);
    expect(JSON.parse(plan.out)).toEqual(before);
  }
  for (const platforms of [[], ['linux', 'linux'], ['windows'], 'linux']) {
    repo.commit({ 'proof.yaml': document(platforms) });
    const plan = repo.cli(['plan', '--json'], env);
    expect(plan.code).toBe(2);
    expect(plan.err).toContain("task 'a'");
    expect(plan.err).toContain('platforms');
  }
});
