import { afterEach, expect, test } from 'bun:test';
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
