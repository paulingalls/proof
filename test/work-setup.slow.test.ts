import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Postgres } from './support/postgres';
import { Repo } from './support/repo';

const repos: Repo[] = [];
afterEach(() => {
  for (const repo of repos.splice(0)) repo.close();
});
function clone(source?: Repo) {
  const repo = new Repo(source);
  repos.push(repo);
  return repo;
}
const document = (worker: unknown, extra = {}) =>
  JSON.stringify({ version: 1, project: 'setup', worker, tasks: {}, ...extra });

const valid = { setup: 'true', inputs: ['input'] };
test.each([
  [{ ...valid, extra: true }, "unknown field 'extra'"],
  [{ ...valid, setup: 1 }, 'setup: expected a nonempty string'],
  [{ ...valid, setup: '' }, 'setup: expected a nonempty string'],
  [{ setup: 'true' }, 'inputs must be a nonempty list'],
  [{ ...valid, inputs: 'input' }, 'inputs must be a nonempty list'],
  [{ ...valid, inputs: [] }, 'inputs must be a nonempty list'],
  [{ ...valid, inputs: [{ path: 'input', json: ['x'] }] }, 'expected a nonempty string'],
  [{ ...valid, inputs: ['$named'] }, 'plain patterns'],
  [{ ...valid, inputs: ['missing'] }, "missing input 'missing'"],
  [{ ...valid, inputs: ['missing*'] }, "unmatched input 'missing*'"],
  [{ ...valid, inputs: ['input', '!missing'] }, "unmatched input '!missing'"],
  [{ ...valid, inputs: ['input', '!input'] }, 'inputs match no files'],
] as const)('lint refuses worker %j before generation (%s)', (worker, diagnostic) => {
  const repo = clone();
  repo.commit({ 'proof.yaml': 'version: 1\nproject: setup\n', input: 'bytes' });
  repo.write(
    'proof.yaml',
    document(worker, { generate: { run: 'echo SENTINEL >&2; exit 1', inputs: ['input'] } }),
  );
  repo.git('add', 'proof.yaml');
  const result = repo.cli(['lint']);
  expect(result.code).toBe(2);
  expect(result.err).toContain(`worker`);
  expect(result.err).toContain(diagnostic);
  expect(result.out + result.err).not.toContain('SENTINEL');
});

test('work validates worker at HEAD before claims', () => {
  const repo = clone();
  repo.commit({ 'proof.yaml': document({ ...valid, setup: false }), input: 'bytes' });
  const result = repo.cli(['work', '--once']);
  expect(result.code).toBe(2);
  expect(result.err).toContain('worker setup: expected a nonempty string');
});

const setupCommand =
  'mkdir -p .prepared; cat dependency > .prepared/value; echo setup >> .prepared/count';
const task = (run = 'true', inputs = ['input']) => ({ run, inputs, platforms: [process.platform] });
const bytes = (repo: Repo, path: string) => readFileSync(join(repo.path, path), 'utf8');

describe('worker preparation', () => {
  const postgres = new Postgres();
  beforeAll(() => postgres.start(), 180_000);
  afterAll(() => postgres.close());
  async function fixture(extra = {}, files = {}) {
    const source = clone();
    source.commit({
      'proof.yaml': document(
        { setup: setupCommand, inputs: ['dependency'] },
        { tasks: { a: task() }, ...extra },
      ),
      '.gitignore': '.prepared/\n',
      dependency: 'old',
      input: 'old',
      ...files,
    });
    const poster = clone(source);
    const worker = clone(source);
    const { PROOF_STORE, sql } = await postgres.database();
    const env = { PROOF_STORE, PROOF_STATE_DIR: join(poster.path, '.git/state') };
    const workerEnv = { PROOF_STORE, PROOF_STATE_DIR: join(worker.path, '.git/state') };
    const post = (...args: string[]) => {
      poster.git('push', '-q', 'origin', 'HEAD:refs/heads/posted');
      const result = poster.cli(['post', ...args], env);
      expect(result.code, result.err).toBe(0);
    };
    const work = (checkout = worker) => checkout.cli(['work', '--once'], workerEnv);
    return { source, poster, worker, sql, env, workerEnv, post, work };
  }

  test('prepares the posted bytes before cold generation, independently in each checkout', async () => {
    const f = await fixture(
      {
        generate: {
          run: 'sh generator.sh',
          inputs: ['generator.sh', 'dependency'],
          links: ['.prepared'],
        },
        tasks: {},
      },
      { 'generator.sh': 'cat .prepared/value > /dev/null; exit 9' },
    );
    const marker = join(f.source.path, '.git/task-bytes');
    f.poster.commit({
      dependency: 'posted',
      'generator.sh': `test "$(cat .prepared/value)" = "$(cat dependency)" || exit 9
cat > "$PROOF_DECLARATIONS/tasks.yaml" <<'YAML'
${JSON.stringify({ tasks: { a: { ...task(`cat .prepared/value > '${marker}'`, ['dependency']), links: ['.prepared'] } } })}
YAML
`,
    });
    // The poster already has its dependencies; only the fresh worker must prepare them.
    f.poster.write('.prepared/value', 'posted');
    f.post();
    const first = f.work();
    expect(first.code, first.err + first.out).toBe(0);
    expect(bytes(f.worker, '.prepared/count')).toBe('setup\n');
    expect(readFileSync(marker, 'utf8')).toBe('posted');
    expect(await f.sql`SELECT outcome FROM jobs`).toEqual([{ outcome: 'green' }]);
    const fresh = clone(f.source);
    // Remove proof so the same posted task actually gets claimed in the second checkout.
    expect(f.poster.cli(['invalidate', '--task', 'a', '--all'], f.env).code).toBe(0);
    f.post();
    const second = f.work(fresh);
    expect(second.code, second.err + second.out).toBe(0);
    expect(bytes(fresh, '.prepared/count')).toBe('setup\n');
    expect(await f.sql`SELECT outcome FROM jobs`).toEqual([
      { outcome: 'green' },
      { outcome: 'green' },
    ]);
  });
});
