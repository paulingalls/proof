import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Repo } from './support/repo';

let r: Repo;
let env: Record<string, string>;
afterEach(() => r?.close());
function fixture(doc: object, files: Record<string, string> = {}) {
  r?.close();
  r = new Repo();
  env = { PROOF_STATE_DIR: join(r.path, '.git/state') };
  r.commit({ 'proof.yaml': JSON.stringify({ version: 1, project: 'names', ...doc }), ...files });
}
function cli(...args: string[]) {
  return r.cli(args, env);
}
function rows() {
  const result = cli('plan', '--json');
  expect(result.code, result.err).toBe(0);
  return JSON.parse(result.out) as { task: string; state: string; key: string }[];
}

test('shared parser accepts nested named sets and refuses malformed names with context', () => {
  fixture(
    {
      inputs: { inner: [{ names: 'data/**' }], outer: ['$inner'] },
      tasks: { gate: { run: 'true', inputs: ['$outer'] } },
      generate: { run: `echo 'tasks: {}' > "$PROOF_DECLARATIONS/tasks.yaml"`, inputs: ['$outer'] },
    },
    { 'data/a': 'real' },
  );
  expect(rows().map((row) => row.task)).toEqual(['gate']);
  for (const names of [
    { names: 3 },
    { names: '' },
    { names: 'data/**', extra: true },
    { names: '!data/**' },
  ]) {
    for (const context of ['gate', 'generate']) {
      const decl = { run: 'true', inputs: [names] };
      r.commit({
        'proof.yaml': JSON.stringify({
          version: 1,
          project: 'names',
          ...(context === 'gate' ? { tasks: { gate: decl } } : { generate: decl }),
        }),
      });
      const result = cli('plan');
      expect(result.code, result.err).toBe(2);
      expect(result.err).toContain(context === 'gate' ? "task 'gate'" : 'generate');
    }
  }
});

test('generator caches committed byte edits and excluded paths but follows membership', () => {
  fixture(
    {
      generate: {
        run: 'sh generator.sh',
        inputs: [
          'generator.sh',
          { names: 'tests/**' },
          '!tests/skip*',
          { path: 'tests/a', json: ['x'] },
        ],
      },
    },
    { 'tests/a': '{"x":"real"}', 'tests/b': 'real', 'tests/skip': 'excluded' },
  );
  const marker = join(r.path, '.git/invocations');
  r.commit({
    'generator.sh': `grep -q real tests/a || exit 9
  test ! -e tests/skip || exit 8
  echo ran >> '${marker}'
  echo 'tasks:' > "$PROOF_DECLARATIONS/tasks.yaml"
  for f in tests/*; do
    echo "  \${f##*/}: {run: cat generator.sh, inputs: [generator.sh]}" >> "$PROOF_DECLARATIONS/tasks.yaml"
  done`,
  });
  const count = () => readFileSync(marker, 'utf8').trim().split('\n').length;
  expect(rows().map((row) => row.task)).toEqual(['a', 'b']);
  rows();
  r.commit({ 'tests/b': 'edited', 'tests/skip2': 'excluded' });
  expect(rows().map((row) => row.task)).toEqual(['a', 'b']);
  expect(count()).toBe(1);
  r.commit({ 'tests/c': 'added' });
  expect(rows().map((row) => row.task)).toEqual(['a', 'b', 'c']);
  expect(count()).toBe(2);
  r.git('rm', 'tests/b');
  r.commit({});
  expect(rows().map((row) => row.task)).toEqual(['a', 'c']);
  expect(count()).toBe(3);
  r.git('mv', 'tests/c', 'tests/d');
  r.commit({});
  expect(rows().map((row) => row.task)).toEqual(['a', 'd']);
  expect(count()).toBe(4);
  r.commit({ 'tests/a': '{"x":"real edit"}' });
  rows();
  expect(count()).toBe(5);
});

test('task names keep proof on byte edits, content wins, and why explains membership', () => {
  const names = { names: 'data/**' };
  const left = { run: 'sh run.sh', inputs: ['run.sh', names, 'data/b', '!data/skip*'] };
  const doc = {
    inputs: { inner: [names], outer: ['run.sh', '$inner', '!data/skip*'] },
    tasks: {
      gate: { run: 'sh run.sh', inputs: ['$outer'] },
      left,
      right: { run: 'sh run.sh', inputs: ['run.sh', 'data/b', names, '!data/skip*'] },
    },
  };
  fixture(doc, {
    'data/a': 'real',
    'data/b': 'real',
    'data/skip': 'excluded',
    'run.sh': 'test "$(cat data/a)" = real && test ! -e data/skip && cat data/a',
  });
  const run = cli('run');
  expect(run.code, run.out + run.err).toBe(0);
  expect(run.out).toContain('real');
  let key = rows()[0]?.key;
  r.commit({ 'data/b': 'edited', 'data/skip2': 'excluded' });
  const edited = rows();
  expect(edited.map((row) => row.state)).toEqual(['PROVEN', 'RUN', 'RUN']);
  expect(edited[0]?.key).toBe(key as string);
  const unchanged = cli('why', 'gate').out;
  expect(unchanged).toContain('no inputs changed');
  expect(unchanged).toContain('delivered keyed names data/a');
  expect(unchanged).not.toContain('data/skip');
  function changed(expected: string[]) {
    const row = rows()[0];
    expect(row?.state).toBe('RUN');
    expect(row?.key).not.toBe(key as string);
    const why = cli('why', 'gate');
    expect(why.code, why.err).toBe(0);
    expect(why.out.split('\n').filter((line) => /^(added|removed|changed) /.test(line))).toEqual(
      expected,
    );
    expect(cli('run', '--tasks', 'gate').code).toBe(0);
    key = rows()[0]?.key;
  }
  r.commit({ 'data/c': 'added' });
  changed(['added file data/c']);
  r.git('rm', 'data/b');
  r.commit({});
  changed(['removed file data/b']);
  r.git('mv', 'data/c', 'data/d');
  r.commit({});
  changed(['removed file data/c', 'added file data/d']);
  r.commit({
    'proof.yaml': JSON.stringify({
      version: 1,
      project: 'names',
      ...doc,
      unkeyed: ['data/d'],
      tasks: { ...doc.tasks, left: { ...left, keyed: ['data/d'] } },
    }),
  });
  expect(cli('why', 'gate').out).toContain('now unkeyed data/d');
});

test('lint and historical check report unmatched names exactly like plain globs', () => {
  const results = [];
  for (const input of ['absent/**', { names: 'absent/**' }]) {
    fixture({ tasks: { gate: { run: 'true', inputs: [input] } } });
    const ref = r.git('rev-parse', 'HEAD');
    r.write(
      '.git/cases.yaml',
      JSON.stringify([{ name: 'absent', from: ref, to: ref, expect: ['gate'] }]),
    );
    results.push([cli('lint'), cli('check', '.git/cases.yaml')]);
  }
  expect(results[0]?.[0]?.code).toBe(1);
  expect(results[0]?.[0]?.out).toContain("unmatched input 'absent/**'");
  expect(results[0]?.[1]?.code).toBe(0);
  expect(results[0]?.[1]?.out).toContain("RUN gate: unmatched input 'absent/**'");
  expect(results[1]).toEqual(results[0]);
});
