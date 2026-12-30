import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Repo } from './support/repo';

const repos: Repo[] = [];
const states: string[] = [];
afterEach(() => {
  for (const repo of repos.splice(0)) repo.close();
  for (const state of states.splice(0)) rmSync(state, { recursive: true, force: true });
});
function fixture(project = 'example') {
  const repo = Repo.from(`plan:${project}`, (template) =>
    template.commit({
      'proof.yaml': JSON.stringify({
        version: 1,
        project,
        tasks: {
          lint: { run: 'exit 99', inputs: ['src/**'] },
          'docs-check': { run: 'exit 99', inputs: ['docs/guide/**'] },
        },
      }),
      'src/a.ts': 'a',
      'docs/guide/start.md': 'guide',
    }),
  );
  repos.push(repo);
  return repo;
}
function state() {
  const path = mkdtempSync(join(tmpdir(), 'proof-state-'));
  states.push(path);
  return { PROOF_STATE_DIR: path };
}

test('empty store plans every declared task with its reason', () => {
  const result = fixture().cli(['plan'], state());
  expect(result).toEqual({
    code: 0,
    err: '',
    out: 'RUN lint: no proof for key\nRUN docs-check: no proof for key\nsummary: RUN 2, PROVEN 0, UNREACHED 0, REFUSED 0; estimated 0m; unpriced 2\n',
  });
});

function record(repo: Repo, env: Record<string, string>, seconds = ['--seconds', '3']) {
  return repo.cli(['record', 'lint', '--outcome', 'green', ...seconds], env);
}

test('clean greens publish scoped proof reused by another clone', () => {
  const repo = fixture();
  const env = state();
  expect(record(repo, env).code).toBe(0);
  const clone = new Repo(repo);
  repos.push(clone);
  const result = clone.cli(['plan'], env);
  expect(result.code).toBe(0);
  expect(result.out).toContain(
    `PROVEN lint: proven at ${repo.git('rev-parse', 'HEAD')} on ${hostname()} `,
  );
  expect(result.out).toContain('RUN docs-check: no proof for key');
  const db = new Database(join(env.PROOF_STATE_DIR, 'proof.db'));
  expect(db.query('SELECT outcome, seconds, dirty FROM results').all()).toEqual([
    {
      outcome: 'green',
      seconds: 3,
      dirty: 0,
    },
  ]);
  expect(db.query('SELECT result_id FROM proofs').all()).toEqual([
    {
      result_id: 1,
    },
  ]);
  db.close();
  expect(fixture('other').cli(['plan'], env).out).toContain('RUN lint: no proof for key');
});

test('store uses XDG state or HOME when no explicit directory is supplied', () => {
  const repo = fixture();
  for (const name of ['XDG_STATE_HOME', 'HOME']) {
    const base = state().PROOF_STATE_DIR;
    const env = { [name]: base };
    expect(record(repo, env).code).toBe(0);
    expect(repo.cli(['plan'], env).out).toContain('PROVEN lint');
    expect(
      Bun.file(join(base, name === 'HOME' ? '.local/state/proof/proof.db' : 'proof/proof.db')).size,
    ).toBeGreaterThan(0);
  }
});

test('plan gates selected dirty inputs but ignores unrelated files and tags', () => {
  const repo = fixture();
  const doc = JSON.parse(repo.git('show', 'HEAD:proof.yaml'));
  doc.tasks.lint.inputs = ['src/**', '!src/gen/**', 'src/gen/keep.ts'];
  repo.commit({
    'proof.yaml': JSON.stringify(doc),
    'src/c d.ts': 'space',
    'src/gen/x.ts': 'excluded',
    'src/gen/keep.ts': 'included',
    '.gitignore': 'src/gen/ignored.ts\n',
  });
  const env = state();
  expect(record(repo, env).code).toBe(0);
  repo.write('notes/todo.md', 'todo');
  expect(repo.cli(['plan'], env).out).toContain('PROVEN lint');
  repo.git('tag', 'release');
  expect(repo.cli(['plan'], env).out).toContain('PROVEN lint');
  repo.write('src/gen/x.ts', 'changed');
  repo.write('src/gen/ignored.ts', 'ignored and excluded');
  expect(repo.cli(['plan'], env).out).toContain('PROVEN lint');
  repo.git('restore', '.');
  for (const [path, stage, remove] of [
    ['src/a.ts', false, false],
    ['src/a.ts', true, false],
    ['src/b.ts', false, false],
    ['src/c d.ts', false, true],
    ['src/gen/keep.ts', false, false],
  ] as const) {
    if (remove) rmSync(join(repo.path, path));
    else repo.write(path, 'changed');
    if (stage) repo.git('add', path);
    const result = repo.cli(['plan'], env);
    expect(result.code).toBe(0);
    expect(result.out).toContain(`RUN lint: undecidable: dirty input '${path}'`);
    expect(result.out).toContain('RUN docs-check: no proof for key');
    repo.git('reset', '--hard', 'HEAD');
    if (path === 'src/b.ts') rmSync(join(repo.path, path));
  }
});

test('restored historical bytes are undecidable until committed', () => {
  const repo = fixture();
  const env = state();
  expect(record(repo, env).code).toBe(0);
  repo.commit({ 'src/a.ts': 'b' });
  expect(repo.cli(['plan'], env).out).toContain('RUN lint: no proof for key');
  repo.write('src/a.ts', 'a');
  expect(repo.cli(['plan'], env).out).toContain("RUN lint: undecidable: dirty input 'src/a.ts'");
});

test('records publish only when their selected inputs are clean', () => {
  for (const path of ['src/a.ts', 'notes/todo.md']) {
    const repo = fixture();
    const env = state();
    repo.write(path, 'dirty');
    const result = record(repo, env, []);
    expect(result.code).toBe(0);
    const selected = path === 'src/a.ts';
    expect(result.out).toContain(
      selected ? `no proof published: dirty input '${path}'` : 'proof published',
    );
    if (!selected) expect(repo.cli(['plan'], env).out).toContain('PROVEN lint');
    const db = new Database(join(env.PROOF_STATE_DIR, 'proof.db'));
    expect(db.query('SELECT outcome, seconds, dirty FROM results').all()).toEqual([
      { outcome: 'green', seconds: null, dirty: selected ? 1 : 0 },
    ]);
    expect(db.query('SELECT * FROM proofs').all()).toHaveLength(selected ? 0 : 1);
    db.close();
    repo.git('restore', '.');
    if (path.startsWith('notes/')) rmSync(join(repo.path, path));
    expect(repo.cli(['plan'], env).out).toContain(
      selected ? 'RUN lint: no proof for key' : 'PROVEN lint',
    );
  }
});

test('JSON emits the same decisions as plain plan with exactly the public fields', () => {
  const repo = fixture();
  const doc = JSON.parse(repo.git('show', 'HEAD:proof.yaml'));
  doc.tasks.lint.platforms = ['linux', 'darwin'];
  doc.tasks.lint.run = "echo 'lint ok'; exit 99";
  repo.commit({ 'proof.yaml': JSON.stringify(doc) });
  const env = state();
  const unproven = JSON.parse(repo.cli(['plan', '--json'], env).out);
  expect(unproven[0].state).toBe('RUN');
  expect(unproven[0].platforms).toEqual(['linux', 'darwin']);
  expect(unproven[1]).not.toHaveProperty('platforms');
  for (const row of unproven) expect(row.run).toBe(doc.tasks[row.task].run);
  expect(record(repo, env).code).toBe(0);
  const plain = repo.cli(['plan'], env);
  const json = repo.cli(['plan', '--json'], env);
  expect(json.code).toBe(0);
  expect(json.err).toBe('');
  const rows = JSON.parse(json.out);
  expect(rows[0].state).toBe('PROVEN');
  expect(rows[0].platforms).toEqual(['linux', 'darwin']);
  expect(rows.map((row: { task: string }) => row.task)).toEqual(['lint', 'docs-check']);
  for (const row of rows) {
    expect(row.run).toBe(doc.tasks[row.task].run);
    expect(Object.keys(row).sort()).toEqual(
      row.task === 'lint'
        ? ['key', 'platforms', 'reason', 'run', 'state', 'task']
        : ['key', 'reason', 'run', 'state', 'task'],
    );
    expect(row.key).toMatch(/^[a-f0-9]{64}$/);
  }
  expect(
    rows
      .map(
        (row: { task: string; state: string; reason: string }) =>
          `${row.state} ${row.task}: ${row.reason}\n`,
      )
      .join(''),
  ).toBe(plain.out.split('summary:')[0]);
  expect(plain.out.trim().split('\n').at(-1)).toBe(
    'summary: RUN 1, PROVEN 1, UNREACHED 0, REFUSED 0; estimated 0m; unpriced 1',
  );
});

test('dirty root or included declarations make every task undecidable', () => {
  const repo = fixture();
  const root = JSON.parse(repo.git('show', 'HEAD:proof.yaml'));
  root.include = 'proof.d/*.yaml';
  repo.commit({
    'proof.yaml': JSON.stringify(root),
    'proof.d/extra.yaml': JSON.stringify({
      tasks: {
        missing: { run: 'exit 99', inputs: ['absent/**'] },
      },
    }),
  });
  const env = state();
  expect(record(repo, env).code).toBe(0);
  expect(repo.cli(['plan'], env).out).toContain(
    "RUN missing: undecidable: unmatched input 'absent/**'",
  );
  for (const path of ['proof.yaml', 'proof.d/extra.yaml', 'proof.d/new.yaml']) {
    repo.write(
      path,
      path.endsWith('new.yaml') ? '{"tasks":{}}' : `${repo.git('show', `HEAD:${path}`)}\n`,
    );
    const result = repo.cli(['plan'], env);
    expect(result.code).toBe(0);
    expect(result.out.trim().split('\n').slice(0, -1)).toEqual(
      ['lint', 'docs-check', 'missing'].map(
        (id) => `RUN ${id}: undecidable: dirty declaration '${path}'`,
      ),
    );
    expect(record(repo, env).out).toContain(`no proof published: dirty declaration '${path}'`);
    const json = repo.cli(['plan', '--json'], env);
    expect(json.code).toBe(0);
    for (const row of JSON.parse(json.out)) expect(row).not.toHaveProperty('key');
    repo.git('restore', '.');
    if (path.endsWith('new.yaml')) rmSync(join(repo.path, path));
  }
});

test('a submodule moved off its gitlink is dirty even when .gitmodules ignores it', () => {
  const repo = fixture();
  const sub = ['-C', 'src/sub', '-c', 'user.name=t', '-c', 'user.email=t@example.invalid'];
  repo.git('init', '-q', 'src/sub');
  repo.git(...sub, 'commit', '-q', '--allow-empty', '-m', 'one');
  repo.commit({
    '.gitmodules': '[submodule "sub"]\n\tpath = src/sub\n\turl = ./sub\n\tignore = all\n',
  });
  const env = state();
  expect(record(repo, env).out).toContain('proof published');
  repo.git(...sub, 'commit', '-q', '--allow-empty', '-m', 'two');
  expect(repo.cli(['plan'], env).out).toContain("RUN lint: undecidable: dirty input 'src/sub'");
  expect(record(repo, env).out).toContain("no proof published: dirty input 'src/sub'");
});

test('empty-store JSON distinguishes input changes from unrelated dirt and tags', () => {
  const repo = fixture();
  const env = state();
  const rows = () => {
    const result = repo.cli(['plan', '--json'], env);
    expect(result.code).toBe(0);
    return JSON.parse(result.out);
  };
  const baseline = rows();
  expect(baseline[0].key).toMatch(/^[a-f0-9]{64}$/);
  repo.write('notes/todo.md', 'todo');
  expect(rows()).toEqual(baseline);
  repo.git('tag', 'release');
  expect(rows()).toEqual(baseline);
  repo.write('src/a.ts', 'changed');
  expect(rows()[0]).toEqual({
    task: 'lint',
    run: 'exit 99',
    state: 'RUN',
    reason: "undecidable: dirty input 'src/a.ts'",
  });
  repo.commit({});
  expect(rows()[0].key).toMatch(/^[a-f0-9]{64}$/);
  expect(rows()[0].key).not.toBe(baseline[0].key);
});

test('shared globs keep dirty selection and negation task-local in either order', () => {
  for (const order of [
    ['all', 'filtered'],
    ['filtered', 'all'],
  ]) {
    const r = fixture();
    const tasks = Object.fromEntries(
      order.map((id) => [
        id,
        {
          run: 'true',
          inputs: id === 'all' ? ['src/**'] : ['src/**', '!src/gen/**'],
        },
      ]),
    );
    r.commit({
      'proof.yaml': JSON.stringify({ version: 1, project: 'shared', tasks }),
      'src/gen/x.ts': 'generated',
    });
    const env = state();
    for (const id of order) expect(r.cli(['record', id, '--outcome', 'green'], env).code).toBe(0);
    const rows = () => {
      const result = r.cli(['plan', '--json'], env);
      expect(result.code).toBe(0);
      return JSON.parse(result.out);
    };
    const clean = rows();
    r.write('src/gen/x.ts', 'dirty');
    expect(rows()).toEqual(
      clean.map((row: { task: string }) =>
        row.task === 'all'
          ? {
              task: 'all',
              run: 'true',
              state: 'RUN',
              reason: "undecidable: dirty input 'src/gen/x.ts'",
            }
          : row,
      ),
    );
    r.git('restore', 'src/gen/x.ts');
    r.write('src/gen/new.ts', 'untracked');
    expect(rows()).toEqual(
      clean.map((row: { task: string }) =>
        row.task === 'all'
          ? {
              task: 'all',
              run: 'true',
              state: 'RUN',
              reason: "undecidable: dirty input 'src/gen/new.ts'",
            }
          : row,
      ),
    );
    rmSync(join(r.path, 'src/gen/new.ts'));
    r.write('src/a.ts', 'edited');
    expect(rows()).toEqual(
      order.map((task) => ({
        task,
        run: 'true',
        state: 'RUN',
        reason: "undecidable: dirty input 'src/a.ts'",
      })),
    );
    r.git('restore', 'src/a.ts');
    expect(rows()).toEqual(clean);
    const from = r.git('rev-parse', 'HEAD');
    const to = r.commit({ 'src/gen/x.ts': 'changed' });
    const result = r.check([{ name: 'task-local exclusion', from, to, expect: ['all'] }]);
    expect(result.code, result.err + result.out).toBe(0);
  }
});

test('negations exclude dirty import targets without changing proof or delivery', () => {
  const r = fixture();
  r.commit({
    'proof.yaml': JSON.stringify({
      version: 1,
      project: 'imports',
      tasks: { gate: { run: 'true', inputs: [{ 'imports-of': 'entry.ts' }, '!gen/**'] } },
    }),
    'entry.ts': "import './gen/x';",
    'gen/x.js': 'export default 1;',
  });
  const env = state();
  expect(r.cli(['record', 'gate', '--outcome', 'green'], env).code).toBe(0);
  const rows = () => {
    const result = r.cli(['plan', '--json'], env);
    expect(result.code).toBe(0);
    return JSON.parse(result.out);
  };
  const clean = rows();
  expect(clean[0].state).toBe('PROVEN');
  expect(clean[0].key).toMatch(/^[a-f0-9]{64}$/);
  r.write('gen/x.ts', 'export default 2;');
  expect(rows()).toEqual(clean);
  const why = r.cli(['why', 'gate'], env);
  expect(why.code).toBe(0);
  expect(why.out).toContain('delivered keyed file entry.ts ');
  expect(why.out).not.toContain('file gen/x.ts ');
  expect(why.out).not.toContain('file gen/x.js ');
});

test('an ignored projection is missing and stays outside the sandbox', () => {
  const repo = fixture('prefilter-projection');
  repo.commit({
    '.gitignore': 'config.json\n',
    'proof.yaml': JSON.stringify({
      version: 1,
      project: 'prefilter-projection',
      tasks: {
        gate: { run: 'test ! -e config.json', inputs: [{ path: 'config.json', json: ['key'] }] },
      },
    }),
  });
  repo.write('config.json', '{"key":1}');
  const env = state();
  const [row] = JSON.parse(repo.cli(['plan', '--json'], env).out);
  expect(row.reason).toBe("undecidable: missing input 'config.json'");
  const why = repo.cli(['why', 'gate'], env);
  expect(why.out).toContain("missing input 'config.json'");
  expect(why.out).not.toContain('member config.json');
  const result = repo.cli(['run'], env);
  expect(result.code, result.err + result.out).toBe(0);
  expect(result.out).toContain("green gate; not recorded: missing input 'config.json'");
});

test('plan prices only selected RUN rows, including keyless and zero-second histories', () => {
  const repo = fixture();
  repo.commit({
    'proof.yaml': JSON.stringify({
      version: 1,
      project: 'example',
      tasks: {
        timed: { run: 'exit 99', inputs: ['src/**'], sets: ['push'] },
        zero: { run: 'exit 99', inputs: ['src/**'], sets: ['push'] },
        unknown: { run: 'exit 99', inputs: ['src/**'], sets: ['push'] },
        proven: { run: 'exit 99', inputs: ['docs/**'], sets: ['push'] },
        excluded: { run: 'exit 99', inputs: ['src/**'], sets: ['other'] },
      },
    }),
  });
  const env = state();
  for (const [id, seconds] of [
    ['timed', '20'],
    ['zero', '0'],
    ['proven', '900'],
    ['excluded', '900'],
  ])
    expect(
      repo.cli(['record', id as string, '--outcome', 'green', '--seconds', seconds as string], env)
        .code,
    ).toBe(0);
  const summary = (...args: string[]) =>
    repo
      .cli(['plan', ...args], env)
      .out.trim()
      .split('\n')
      .at(-1);
  expect(summary('--set', 'push')).toBe(
    'summary: RUN 1, PROVEN 3, UNREACHED 0, REFUSED 0; estimated 0m; unpriced 1',
  );
  expect(summary('--since', 'HEAD', '--set', 'push')).toBe(
    'summary: RUN 0, PROVEN 3, UNREACHED 1, REFUSED 0; estimated 0m; unpriced 0',
  );
  expect(summary('--set', 'other')).toBe(
    'summary: RUN 0, PROVEN 1, UNREACHED 0, REFUSED 0; estimated 0m; unpriced 0',
  );
  repo.write('src/a.ts', 'dirty');
  expect(summary('--set', 'push')).toBe(
    'summary: RUN 3, PROVEN 1, UNREACHED 0, REFUSED 0; estimated 0.33m; unpriced 1',
  );
  repo.commit({ 'src/a.ts': 'changed' });
  expect(summary('--set', 'push')).toBe(
    'summary: RUN 3, PROVEN 1, UNREACHED 0, REFUSED 0; estimated 0.33m; unpriced 1',
  );
  expect(summary('--since', 'HEAD', '--set', 'push')).toBe(
    'summary: RUN 0, PROVEN 1, UNREACHED 3, REFUSED 0; estimated 0m; unpriced 0',
  );
  repo.commit({ 'proof.yaml': '{"version":1,"project":"example","tasks":{}}' });
  expect(summary()).toBe(
    'summary: RUN 0, PROVEN 0, UNREACHED 0, REFUSED 0; estimated 0m; unpriced 0',
  );
  expect(repo.cli(['plan', '--json'], env).out).toBe('[]\n');
});
