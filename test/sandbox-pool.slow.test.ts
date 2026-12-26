import { afterEach, expect, test } from 'bun:test';
import { chmodSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Repo } from './support/repo';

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
});
