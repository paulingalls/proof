import { Database } from 'bun:sqlite';
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { Postgres } from './support/postgres';
import { Repo } from './support/repo';

const postgres = new Postgres();
const repos: Repo[] = [];
beforeAll(async () => {
  await postgres.start();
}, 60_000);
afterAll(async () => {
  await postgres.close();
});
afterEach(() => {
  for (const r of repos.splice(0)) r.close();
});
function declaration(inputs: unknown[], extra = {}) {
  return JSON.stringify({
    version: 1,
    project: 'stack',
    tasks: {
      gate: { run: 'test ! -f stack.conf && echo executed', inputs, ...extra },
    },
  });
}
function fixture(inputs: unknown[], files = {}, extra = {}) {
  const repo = new Repo();
  repos.push(repo);
  repo.commit({
    '.gitignore': 'stack.conf\n',
    'proof.yaml': declaration(inputs, extra),
    ...files,
  });
  const env = { PROOF_STATE_DIR: join(repo.path, '.git/state') };
  const cli = (...args: string[]) => repo.cli(args, env);
  return { repo, env, cli };
}
function success(r: ReturnType<Repo['cli']>) {
  expect(r.code).toBe(0);
  return r.out;
}

test('dotenv declarations validate fields, exclusions, projections and checkout paths', () => {
  for (const [input, diagnostic] of [
    [{ dotenv: 'stack.conf', typo: true }, "unknown field 'typo'"],
    ...[[], 'FLAG', [''], [1]].map(
      (exclude) => [{ dotenv: 'stack.conf', exclude }, 'exclude'] as const,
    ),
    ...['/outside', '../outside', 'a//b', './a', '.git/a', 'a/'].map(
      (dotenv) => [{ dotenv }, 'unsafe dotenv'] as const,
    ),
  ] as const) {
    const f = fixture([input]);
    const r = f.cli('plan');
    expect(r.code).toBe(2);
    expect(r.err).toContain("task 'gate'");
    expect(r.err).toContain(diagnostic);
  }
  const f = fixture([{ dotenv: 'stack.conf' }]);
  expect(f.cli('lint').code).toBe(0);
  f.repo.write('stack.conf', 'FLAG=one');
  expect(f.cli('lint').code).toBe(0);
});

test('checkout dotenv values, missing and malformed files never enter either store key', async () => {
  const f = fixture([{ dotenv: 'stack.conf' }]);
  const remote = await postgres.database();
  const env = { ...f.env, PROOF_STORE: remote.PROOF_STORE };
  const cli = (...args: string[]) => success(f.repo.cli(args, env));
  f.repo.write('stack.conf', 'FLAG=first');
  expect(cli('run')).toContain('green gate');
  const key = JSON.parse(cli('plan', '--json'))[0].key;
  for (const text of ['FLAG=second', 'malformed', undefined]) {
    if (text === undefined) rmSync(join(f.repo.path, 'stack.conf'));
    else f.repo.write('stack.conf', text);
    expect(JSON.parse(cli('plan', '--json'))[0]).toMatchObject({ key, state: 'PROVEN' });
    expect(cli('status', '--ref', 'HEAD')).toContain('PROVEN gate');
    expect(cli('why', 'gate')).not.toContain('env stack.conf:');
  }
  using db = new Database(join(f.env.PROOF_STATE_DIR, 'proof.db'));
  expect(db.query('SELECT env_hashes FROM proofs').all()).toEqual([{ env_hashes: '[]' }]);
  expect(await remote.sql`SELECT env_hashes FROM proofs`).toEqual([{ env_hashes: '[]' }]);
  f.repo.commit({ 'proof.yaml': declaration(['proof.yaml', '!proof.yaml']) });
  expect(JSON.parse(cli('plan', '--json'))[0]).toMatchObject({ key, state: 'PROVEN' });
});

test('deprecated dotenv declarations ignore tracked values at old refs; ignored links provide access', () => {
  const f = fixture(
    [{ dotenv: 'tracked.conf' }],
    { 'tracked.conf': 'A=old' },
    { run: 'test ! -f tracked.conf' },
  );
  const a = f.repo.git('rev-parse', 'HEAD');
  f.repo.commit({ 'tracked.conf': 'A=new' });
  expect(success(f.cli('run'))).toContain('green gate');
  expect(success(f.cli('status', '--ref', a))).toContain('PROVEN gate');
  const linked = fixture(
    [{ dotenv: 'stack.conf' }],
    {},
    {
      links: ['stack.conf'],
      run: 'test -f stack.conf',
    },
  );
  linked.repo.write('stack.conf', 'A=value');
  expect(success(linked.cli('run'))).toContain('green gate');
});
