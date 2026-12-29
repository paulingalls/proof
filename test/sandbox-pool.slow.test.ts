import { afterEach, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { Repo } from './support/repo';
import { waitFile } from './support/wait-file';

const repos: Repo[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.close();
});

test('concurrent sandboxes read each committed blob once in bounded batches', () => {
  const r = new Repo();
  repos.push(r);
  const files = Object.fromEntries(
    Array.from({ length: 70 }, (_, i) => [`data/${i}`, `blob-${i}`]),
  );
  const tasks = Object.fromEntries(
    ['a', 'b', 'c'].map((id) => [
      id,
      {
        inputs: ['data/**'],
        run: 'test "$(cat data/0)" = blob-0 && test "$(cat data/69)" = blob-69',
      },
    ]),
  );
  r.commit({ ...files, 'proof.yaml': JSON.stringify({ version: 1, project: 'pool', tasks }) });
  const ids = new Set(
    r
      .git('ls-tree', '-r', 'HEAD', 'data')
      .split('\n')
      .map((line) => line.split(/\s+/)[2] as string),
  );
  const realGit = Bun.which('git');
  r.write(
    '.git/bin/git',
    `#!/bin/sh
if [ "$1" = cat-file ] && [ "$2" = --batch ]; then
  input=$(cat)
  printf '%s\\n' "$input" >> '${r.path}/.git/ids'
  printf '%s\\n' "$input" | wc -l >> '${r.path}/.git/batches'
  printf '%s\\n' "$input" | '${realGit}' "$@"
else
  exec '${realGit}' "$@"
fi
`,
  );
  chmodSync(join(r.path, '.git/bin/git'), 0o755);
  const result = r.cli(['run', '--jobs', '3'], {
    PATH: `${r.path}/.git/bin:${process.env.PATH}`,
    PROOF_STATE_DIR: join(r.path, '.git/state'),
  });
  expect(result.code, result.err + result.out).toBe(0);
  const seen = readFileSync(join(r.path, '.git/ids'), 'utf8')
    .trim()
    .split('\n')
    .filter((id) => ids.has(id));
  expect(seen.length).toBe(70);
  expect(new Set(seen)).toEqual(ids);
  for (const count of readFileSync(join(r.path, '.git/batches'), 'utf8').trim().split('\n'))
    expect(Number(count)).toBeLessThanOrEqual(64);
});

function delivered(tasks: Record<string, { run: string; inputs: string[] }>) {
  const r = new Repo();
  repos.push(r);
  r.commit({
    'proof.yaml': JSON.stringify({ version: 1, project: 'pool', delivered: ['**'], tasks }),
    source: 'source',
    a: 'a bytes',
    b: 'b bytes',
    c: 'c bytes',
    'same-plain': 'same bytes',
    'same-executable': 'same bytes',
  });
  chmodSync(join(r.path, 'c'), 0o755);
  chmodSync(join(r.path, 'same-executable'), 0o755);
  symlinkSync('a', join(r.path, 'link'));
  r.git('add', '.');
  r.git('commit', '-qm', 'modes');
  const tmp = join(r.path, '.git/tmp');
  mkdirSync(tmp);
  return { r, tmp, env: { TMPDIR: tmp, PROOF_STATE_DIR: join(r.path, '.git/state') } };
}

test('delivered writes and modes cannot alter later sandboxes or the checkout', () => {
  const { r, tmp, env } = delivered({
    first: { inputs: ['source'], run: 'printf changed > a; printf appended >> b; chmod 644 c' },
    second: {
      inputs: ['source'],
      run: `cat a b c same-plain same-executable; test "$(cat a b c)" = 'a bytesb bytesc bytes' && test ! -x a && test ! -x b && test -x c && test "$(cat same-plain same-executable)" = 'same bytessame bytes' && test ! -x same-plain && test -x same-executable && test "$(readlink link)" = a`,
    },
  });
  const result = r.cli(['run', '--jobs', '1', '--tasks', 'first', 'second'], env);
  expect(result.code, result.out + result.err).toBe(0);
  expect(result.out).toContain('green second; proof published');
  for (const path of ['a', 'b', 'c'])
    expect(readFileSync(join(r.path, path), 'utf8')).toBe(`${path} bytes`);
  expect(statSync(join(r.path, 'c')).mode & 0o111).not.toBe(0);
  expect(r.git('status', '--porcelain', '--untracked-files=no')).toBe('');
  expect(readdirSync(tmp)).toEqual([]);
});

test('selected checkout changes still prevent publication with root delivery', () => {
  const { r, tmp, env } = delivered({
    edit: { inputs: ['source'], run: 'true' },
  });
  const doc = JSON.parse(readFileSync(join(r.path, 'proof.yaml'), 'utf8'));
  doc.tasks.edit.run = `printf changed > '${r.path}/source'`;
  r.commit({ 'proof.yaml': JSON.stringify(doc) });
  const result = r.cli(['run'], env);
  expect(result.out).toContain('no proof published: selected path changed');
  expect(readdirSync(tmp)).toEqual([]);
});

for (const fresh of [false, true]) {
  test(`a failed clone never starts the command and cleans up; fresh=${fresh}`, () => {
    const { r, tmp, env } = delivered({
      first: { inputs: ['source'], run: 'find "$TMPDIR" -type f ! -name "*.owner" -delete' },
      second: { inputs: ['source'], run: 'touch "$TMPDIR/should-not-start"' },
      third: { inputs: ['source'], run: 'touch "$TMPDIR/should-not-start"' },
    });
    const result = r.cli(
      ['run', ...(fresh ? ['--fresh'] : []), '--jobs', '1', '--tasks', 'first', 'second', 'third'],
      env,
    );
    expect(result.code, result.out + result.err).toBe(fresh ? 1 : 2);
    expect(result.out + result.err).toContain('ENOENT');
    if (fresh) {
      expect(result.out).toContain('incomplete second; sandbox failed:');
      expect(result.out).toContain('incomplete third; sandbox failed:');
    }
    expect(readdirSync(tmp)).toEqual([]);
  });
}

test('run cleanup includes pool and markers after a red task', () => {
  const { r, tmp, env } = delivered({ task: { inputs: ['source'], run: 'exit 1' } });
  const result = r.cli(['run'], env);
  expect(result.code, result.out + result.err).toBe(1);
  expect(readdirSync(tmp)).toEqual([]);
});

test('SIGINT during extraction prevents command start and cleans every folder', async () => {
  const { r, tmp, env } = delivered({ task: { inputs: ['source'], run: 'true' } });
  const marker = join(r.path, '.git/command');
  const doc = JSON.parse(readFileSync(join(r.path, 'proof.yaml'), 'utf8'));
  doc.tasks.task.run = `touch '${marker}'`;
  r.commit({ 'proof.yaml': JSON.stringify(doc) });
  const started = join(r.path, '.git/started');
  const realGit = Bun.which('git');
  r.write(
    '.git/bin/git',
    `#!/bin/sh
if [ "$1" = cat-file ] && [ "$2" = --batch ]; then
  touch '${started}'
  ${waitFile(join(r.path, '.git'), 'release', 0.01)}
fi
exec '${realGit}' "$@"
`,
  );
  chmodSync(join(r.path, '.git/bin/git'), 0o755);
  const child = r.spawnCli(['run'], { ...env, PATH: `${r.path}/.git/bin:${process.env.PATH}` });
  const out = new Response(child.stdout).text();
  const err = new Response(child.stderr).text();
  try {
    const deadline = Date.now() + 10000;
    while (!existsSync(started) && Date.now() < deadline) await Bun.sleep(10);
    expect(existsSync(started)).toBe(true);
    process.kill(child.pid, 'SIGINT');
  } finally {
    r.write('.git/release', '');
  }
  expect(await child.exited, (await out) + (await err)).toBe(130);
  expect(existsSync(marker)).toBe(false);
  expect(readdirSync(tmp)).toEqual([]);
});

test('pool removal failure warns without changing the outcome', () => {
  const { r, tmp, env } = delivered({
    task: {
      inputs: ['source'],
      run: 'for p in "$TMPDIR"/proof-sandbox-*; do if [ -d "$p" ] && ! [ "$p" -ef . ]; then chmod 555 "$p"; fi; done',
    },
  });
  try {
    const result = r.cli(['run'], env);
    expect(result.code, result.out + result.err).toBe(0);
    expect(result.err).toContain('warning: scratch cleanup failed for');
    expect(readdirSync(tmp).length).toBeGreaterThan(0);
  } finally {
    for (const path of readdirSync(tmp)) {
      const full = join(tmp, path);
      if (statSync(full).isDirectory()) chmodSync(full, 0o755);
    }
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('a sandbox holds exactly its own files, whatever the sandboxes before it held', () => {
  const r = new Repo();
  repos.push(r);
  const shared = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`data/${i}`, `${i}`]));
  const list = 'find . -mindepth 1 | sort | tr "\\n" " "';
  const expected = (...extra: string[]) =>
    [...Object.keys(shared), 'data', ...extra]
      .map((path) => `./${path}`)
      .sort()
      .join(' ');
  const task = (inputs: string[], extra: string[]) => ({
    inputs: ['data/**', ...inputs],
    run: `test "$(${list})" = '${expected(...extra)} '`,
  });
  r.commit({
    ...shared,
    'own/deep/a': 'a',
    'own/b': 'b',
    'proof.yaml': JSON.stringify({
      version: 1,
      project: 'pool',
      tasks: {
        a: task(['own/deep/a'], ['own', 'own/deep', 'own/deep/a']),
        b: task(['own/b'], ['own', 'own/b']),
        c: task([], []),
      },
    }),
  });
  for (const jobs of ['1', '3']) {
    const result = r.cli(['run', '--fresh', '--jobs', jobs], {
      LC_ALL: 'C',
      PROOF_STATE_DIR: join(r.path, '.git/state'),
    });
    expect(result.code, result.out + result.err).toBe(0);
  }
});
