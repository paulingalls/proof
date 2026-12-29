import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture } from './support/jobs';
import { withoutResources } from './support/repo';

const summary = (out: string, id: string) => {
  const line = out.split('\n').find((line) => line.startsWith(`red ${id};`)) ?? '';
  expect(line).toMatch(/; exit \d+; host load \d+\.\d -> \d+\.\d on \d+ CPUs; log: /);
  return line.replace(/; exit \d+; host load \d+\.\d -> \d+\.\d on \d+ CPUs/, '');
};
const diagnostic = (path: string) => `printf '%s\\n' 'cat: ${path}: No such file or directory'`;

test('Bun missing scripts and unmatched filters name exact omitted paths', () => {
  const single = (filter: string, cwd: string) =>
    `printf 'Test filter "%s" had no matches in --cwd="%s"\\n' "${filter}" "${cwd}"`;
  const forms = {
    script: `'${process.execPath}' --no-env-file a/script.ts`,
    single: `${single('./missing.test.ts', '$(pwd -P)/nested')}; false`,
    multiple: `printf 'The following filters did not match any test files in --cwd="%s":\\n ./a.test.ts ./b.test.ts\\n\\n' "$(pwd -P)/nested"; printf '%s\\n' 'note: Tests need ".test", "_test_", ".spec" or "_spec_" in the filename (ex: "MyApp.test.ts")' 'note: To treat the "./a.test.ts" filter as a path, run "bun test ././a.test.ts"'; false`,
    excluded: `${single('absent.test.ts', '$(pwd -P)')}; ${single('input', '$(pwd -P)')}; ${single('$(pwd -P)/missing.test.ts', '$(pwd -P)-x')}; false`,
  };
  const f = fixture(
    Object.fromEntries(Object.entries(forms).map(([id, run]) => [id, { run, inputs: ['input'] }])),
    {},
    {
      'a/script.ts': 'console.log(1);',
      'nested/missing.test.ts': '',
      'nested/a.test.ts': '',
      'nested/b.test.ts': '',
      'missing.test.ts': '',
    },
  );
  const result = f.run();
  expect(result.code, result.err).toBe(1);
  expect(f.rows().map((row) => row.outcome)).toEqual(Object.keys(forms).map(() => 'red'));
  for (const [id, paths] of Object.entries({
    script: 'a/script.ts',
    single: 'nested/missing.test.ts',
    multiple: 'nested/a.test.ts, nested/b.test.ts',
  })) {
    expect(summary(result.out, id)).toContain(`; not delivered: ${paths}; log: `);
  }
  expect(summary(result.out, 'excluded')).not.toContain('not delivered');
});

test('red summaries name omitted tracked paths, keeping delivery separate from keys', () => {
  const forms = {
    many: `${['omitted', 'input', 'omitted', 'absent', 'with spaces', 'nested/collision', 'directory/file', 'extra'].map(diagnostic).join('; ')}; false`,
    relative: 'cat ./omitted',
    absolute: 'cp "$(pwd)/omitted" copy',
    spaces: 'cat "with spaces"',
    python: `printf "%s\\n" "[Errno 2] No such file or directory: 'omitted'"; false`,
    bun: `printf "%s\\n" "ENOENT: no such file or directory, open 'omitted'"; false`,
    apostrophe: `printf "%s\\n" "can't open file 'omitted': [Errno 2] No such file or directory"; false`,
    go: `printf '%s\\n' 'open omitted: no such file or directory'; false`,
    shell: `printf '%s\\n' 'script: line 4: omitted: No such file or directory'; false`,
    exclusions: `rm input config.json shared; ${['absent', 'input', 'config.json', 'shared', '/outside/omitted', '../omitted', 'collision', 'directory'].map(diagnostic).join('; ')}; printf '%s\\n' 'Script not found: omitted'; cat omitted`,
  };
  const inputs = ['input', 'shared', { path: 'config.json', json: ['name'] }];
  const f = fixture(
    {
      ...Object.fromEntries(Object.entries(forms).map(([id, run]) => [id, { run, inputs }])),
      green: { run: `${diagnostic('omitted')}; echo 'not a git repository'`, inputs },
    },
    {},
    {
      extra: 'yes',
      omitted: 'yes',
      'with spaces': 'yes',
      'config.json': '{"name":"x"}',
      shared: 'yes',
      'nested/collision': 'yes',
      'directory/file': 'yes',
    },
  );
  const declaration = JSON.parse(f.repo.git('show', 'HEAD:proof.yaml'));
  declaration['super-only'] = ['shared'];
  f.repo.commit({ 'proof.yaml': JSON.stringify(declaration) });
  const result = f.run();
  expect(result.code, result.err).toBe(1);
  // Tasks run concurrently, so rows arrive in completion order.
  expect(Object.fromEntries(f.rows().map((row) => [row.task, row.outcome]))).toEqual({
    ...Object.fromEntries(Object.keys(forms).map((id) => [id, 'red'])),
    green: 'green',
  });
  for (const id of Object.keys(forms)) {
    const line = summary(result.out, id);
    expect(line).toContain(
      `; not delivered: ${id === 'many' ? 'omitted, with spaces, nested/collision (+2 more)' : id === 'spaces' ? 'with spaces' : 'omitted'}; log: `,
    );
    const bytes = readFileSync(line.split('; log: ')[1] as string, 'utf8');
    expect(bytes).toMatch(/no such file or directory/i);
    expect(result.out).toContain(
      bytes.replace(/exit \d+\nhost load \d+\.\d -> \d+\.\d on \d+ CPUs\n$/, '').trim(),
    );
  }
  const green = result.out.split('\n').find((line) => line.startsWith('green green;'));
  expect(green).not.toContain('not delivered');
  expect(green).not.toContain('sandbox is not a git checkout');
});

test('a pruned retained log leaves the red unchanged', () => {
  const f = fixture(
    {
      pruned: { run: 'cat omitted', inputs: ['input'] },
      readable: { run: 'cat omitted', inputs: ['input'] },
    },
    {},
    { omitted: 'yes' },
  );
  const directory = join(f.env.PROOF_STATE_DIR, 'logs/jobs/tasks/pruned');
  mkdirSync(directory, { recursive: true });
  for (let n = 90; n < 100; n++) writeFileSync(join(directory, `${n}.log`), '');
  const result = f.run();
  expect(result.code, result.err).toBe(1);
  expect(f.rows().map((row) => row.outcome)).toEqual(['red', 'red']);
  const line = summary(result.out, 'pruned');
  expect(line).toContain('; log: ');
  expect(line).not.toContain('not delivered');
  expect(existsSync(line.split('; log: ')[1] as string)).toBe(false);
  expect(summary(result.out, 'readable')).toContain('; not delivered: omitted; log: ');
});

test('workspace module errors name omitted export targets on the first red', () => {
  const leaf = 'packages/db/__tests__/fixture.ts';
  const error = (message: string) => `printf '%s\\n' '${message}'; false`;
  const module = 'Cannot find module "@fixture/db/testing/fixture"';
  const forms = {
    actual: {
      run: `'${process.execPath}' --no-install entry.ts`,
      inputs: [{ 'imports-of': 'entry.ts' }, '!**/__tests__/**'],
    },
    root: { run: error('Cannot find package "@fixture/db"'), inputs: ['input'] },
    subpath: {
      run: `echo "Cannot find module '@fixture/db/testing/fixture'"; false`,
      inputs: ['input'],
    },
    conditional: {
      run: error('Cannot find module "@fixture/db/conditional"'),
      inputs: ['input', 'packages/db/import.ts'],
    },
    selected: { run: error(module), inputs: ['input', leaf] },
    unknown: { run: error('Cannot find module "@fixture/db/unknown"'), inputs: ['input'] },
    missing: { run: error('Cannot find module "@fixture/db/missing"'), inputs: ['input'] },
    thirdparty: { run: error('Cannot find package "third-party"'), inputs: ['input'] },
    alias: { run: error('Cannot find module "@alias/fixture"'), inputs: ['input'] },
  };
  const f = fixture(
    forms,
    {},
    {
      'package.json': JSON.stringify({ name: 'fixture', workspaces: ['packages/*'] }),
      'packages/db/package.json': JSON.stringify({
        name: '@fixture/db',
        exports: {
          '.': './__tests__/fixture.ts',
          './testing/fixture': { import: './__tests__/fixture.ts' },
          './conditional': { import: './import.ts', require: './require.ts' },
          './missing': './missing.ts',
        },
      }),
      [leaf]: 'export const value = 1;',
      'packages/db/import.ts': 'export {};',
      'packages/db/require.ts': 'module.exports = {};',
      'entry.ts': "import { value } from '@fixture/db/testing/fixture'; console.log(value);",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { paths: { '@alias/*': ['packages/db/__tests__/*'] } },
      }),
    },
  );
  const result = f.run();
  expect(result.code, result.err).toBe(1);
  expect(f.rows().map((row) => row.outcome)).toEqual(Object.keys(forms).map(() => 'red'));
  for (const id of ['actual', 'root', 'subpath', 'conditional', 'alias']) {
    const line = summary(result.out, id);
    expect(line).toContain(
      `; not delivered: ${id === 'conditional' ? 'packages/db/require.ts' : leaf}; log: `,
    );
    const bytes = readFileSync(line.split('; log: ')[1] as string, 'utf8');
    expect(bytes).toMatch(/Cannot find (module|package)/);
    expect(result.out).toContain(
      bytes.replace(/exit \d+\nhost load \d+\.\d -> \d+\.\d on \d+ CPUs\n$/, '').trim(),
    );
  }
  for (const id of ['selected', 'unknown', 'missing', 'thirdparty']) {
    expect(summary(result.out, id)).not.toContain('not delivered');
  }
});

test('strict relative Bun module errors name the omitted file', () => {
  const f = fixture(
    {
      relative: {
        run: `'${process.execPath}' --no-env-file src/lib/user.ts`,
        inputs: ['src/lib/user.ts'],
      },
    },
    {},
    {
      'src/lib/user.ts': "import { id } from '../id'; console.log(id);",
      'src/id.ts': 'export const id = 1;',
    },
  );
  const declaration = JSON.parse(f.repo.git('show', 'HEAD:proof.yaml'));
  declaration.delivered = ['**'];
  f.repo.commit({ 'proof.yaml': JSON.stringify(declaration) });
  const result = f.run('--strict-inputs', '--tasks', 'relative');
  expect(result.code, result.err + result.out).toBe(0);
  expect(result.out).toContain('declaration gap relative: src/id.ts');
  expect(result.out).not.toContain('unidentified');
  expect(f.rows().map((row) => row.outcome)).toEqual(['green']);
});

test('Bun resolver blocks use only their sandbox importer; git reds explain the checkout', () => {
  const f = fixture(
    {
      build: {
        run: `'${process.execPath}' build web/index.html --outdir out`,
        inputs: ['web/index.html'],
      },
      blocks: {
        run: `printf 'error: Could not resolve: "./client"\\n    at %s/web space/a.ts:1:8\\nerror: Could not resolve: "./outside.ts"\\n    at /outside/a.ts\\nerror: Could not resolve: "./orphan.ts"\\nerror: Could not resolve: "./later.ts"\\n    at /outside/b.ts\\n' "$(pwd -P)"; false`,
        inputs: ['input'],
      },
      git: { run: 'git rev-parse --show-toplevel', inputs: ['input'] },
    },
    {},
    {
      'web/index.html': '<script type="module" src="./client.ts"></script>',
      'web/client.ts': 'console.log(1);',
      'client.ts': '',
      'web space/a.ts': '',
      'web space/client.ts': '',
      'outside.ts': '',
      'orphan.ts': '',
      'later.ts': '',
    },
  );
  const result = f.run();
  expect(result.code, result.err + result.out).toBe(1);
  expect(f.rows().map((row) => row.outcome)).toEqual(['red', 'red', 'red']);
  const hint = (id: string) => withoutResources(summary(result.out, id)).split('; log: ')[0];
  const line = summary(result.out, 'git');
  expect({ build: hint('build'), blocks: hint('blocks'), git: hint('git') }).toEqual({
    build: 'red build; not delivered: web/client.ts',
    blocks: 'red blocks; not delivered: web space/client.ts',
    git: 'red git; the sandbox is not a git checkout',
  });
  expect(readFileSync(line.split('; log: ')[1] as string, 'utf8')).toContain(
    'not a git repository',
  );
});
