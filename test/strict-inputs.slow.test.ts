import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { Repo } from './support/repo';

const repos: Repo[] = [];
afterEach(() => {
  for (const repo of repos.splice(0)) repo.close();
});
function fixture(command: (marker: string) => string, delivered: string[] = ['assets/**']) {
  const repo = new Repo();
  repos.push(repo);
  const marker = join(repo.path, '.git/attempts');
  const doc = {
    version: 1,
    project: 'strict',
    delivered,
    tasks: { read: { run: command(marker), inputs: ['source'] } },
  };
  repo.commit({
    'proof.yaml': JSON.stringify(doc),
    source: 'source',
    'assets/a': 'a',
    outside: 'outside',
  });
  const env = { PROOF_STATE_DIR: join(repo.path, '.git/state') };
  const cli = (...args: string[]) => repo.cli(args, env);
  const rows = <
    T = {
      id: number;
      outcome: string;
      task: string;
      key: string;
      seconds: number;
      cpu_seconds: number;
      held_seconds: number | null;
    },
  >(
    table = 'results',
  ) => {
    const db = new Database(join(env.PROOF_STATE_DIR, 'proof.db'));
    try {
      return db.query(`SELECT * FROM ${table} ORDER BY rowid`).all() as T[];
    } finally {
      db.close();
    }
  };
  return { repo, doc, marker, cli, rows };
}

test('strict first attempt receives selection without root delivery', () => {
  const f = fixture(() => 'test -f source && test ! -e assets/a');
  const result = f.cli('run', '--strict-inputs');
  expect(result.code, result.err + result.out).toBe(0);
  expect(result.out).toContain('summary: green 1, red 0');
  expect(result.out).not.toContain('declaration gap');
  expect(f.rows().map((row) => row.outcome)).toEqual(['green']);
});

const burn = `"${process.execPath}" -e 'const start = process.cpuUsage(); while (true) { const used = process.cpuUsage(start); if (used.user + used.system >= 1000000) break; }'`;

for (const [fresh, recognized] of [
  [false, true],
  [true, true],
  [false, false],
  [true, false],
]) {
  test(`strict retry records only its green outcome (${fresh ? 'fresh proven' : 'unproven'}, recognized ${recognized})`, () => {
    const f = fixture(
      (marker) =>
        `echo attempt >> '${marker}'; test ! -e leftover || echo reused >> '${marker}'; touch leftover; ${!fresh && recognized ? `if test -f assets/a; then sleep 2; else ${burn}; fi; ` : ''}${recognized ? 'cat assets/a' : 'test -f assets/a'}`,
    );
    if (fresh) expect(f.cli('run').code).toBe(0);
    const before = fresh ? f.rows().length : 0;
    const result = f.cli('run', ...(fresh ? ['--fresh'] : []), '--strict-inputs');
    expect({
      code: result.code,
      rows: f
        .rows()
        .slice(before)
        .map((row) => row.outcome),
      contradictions: f.rows('contradictions').length,
      deleted: result.out.includes('deleted proof'),
    }).toEqual({ code: 0, rows: ['green'], contradictions: 0, deleted: false });
    expect(readFileSync(f.marker, 'utf8').trim().split('\n')).toHaveLength(
      (fresh ? 1 : 0) + (recognized ? 2 : 3),
    );
    expect(result.out.match(/^(green|red) read;/gm)).toEqual(['green read;']);
    expect(result.out.match(/^progress:/gm)).toHaveLength(1);
    expect(result.out).toContain('summary: green 1, red 0');
    expect(result.out.trim().split('\n').at(-1)).toBe(
      `declaration gap read: ${recognized ? 'assets/a' : 'unidentified'}`,
    );
    if (!fresh && recognized) {
      expect(f.rows()[0]?.cpu_seconds).toBeLessThan(0.5);
      expect(f.rows()[0]?.seconds).toBeGreaterThanOrEqual(2);
    }
    expect(JSON.parse(f.cli('plan', '--json').out)[0].state).toBe('PROVEN');
  });
}

for (const fresh of [false, true])
  test(`strict verification identifies a flake (${fresh ? 'fresh proven' : 'unproven'})`, () => {
    const f = fixture(
      (marker) =>
        `echo attempt >> '${marker}'; if test ! -e '${marker}.once'; then touch '${marker}.once'; ${fresh ? 'sleep 0.5' : burn}; exit 1; fi; if test -f assets/a; then sleep 2; fi`,
    );
    if (fresh) {
      f.repo.write('.git/attempts.once', 'ready');
      expect(f.cli('run').code).toBe(0);
      unlinkSync(`${f.marker}.once`);
    }
    const result = f.cli('run', ...(fresh ? ['--fresh'] : []), '--strict-inputs');
    expect(result.code, result.err + result.out).toBe(0);
    expect(readFileSync(f.marker, 'utf8').trim().split('\n')).toHaveLength(fresh ? 4 : 3);
    const rows = f.rows();
    expect(rows.map((row) => row.outcome)).toEqual(
      fresh ? ['green', 'red', 'green'] : ['red', 'green'],
    );
    const [red, green] = rows.slice(-2);
    expect(rows.every((row) => row.task === 'read' && row.key === green?.key)).toBe(true);
    expect(red?.seconds).toBeGreaterThanOrEqual(fresh ? 0.5 : 0.9);
    expect(green?.seconds).toBeGreaterThanOrEqual(2);
    expect(red?.seconds).not.toBe(green?.seconds);
    expect(red?.held_seconds).toBeNull();
    expect(green?.held_seconds).toBe(0);
    const stats = JSON.parse(f.cli('stats', '--since', '1d', '--json').out);
    expect(stats.tasks[0].held.measured).toBe(fresh ? 2 : 1);
    if (!fresh) {
      expect(red?.cpu_seconds).toBeGreaterThanOrEqual(0.9);
      expect(green?.cpu_seconds).toBeLessThan(0.5);
    }
    expect(f.rows<{ result_id: number }>('proofs')).toMatchObject([{ result_id: green?.id }]);
    expect(result.out).not.toContain('declaration gap');
    expect(result.out.match(/^(green|red) read;/gm)).toEqual(['green read;']);
    expect(result.out.match(/^progress:/gm)).toHaveLength(1);
    expect(result.out).toContain('summary: green 1, red 0');
    expect(f.rows('contradictions')).toHaveLength(fresh ? 1 : 0);
    if (fresh) {
      expect(f.rows('contradictions')).toMatchObject([
        { kind: 'super', deleted_proof: 1, green_result: rows[0]?.id, red_result: red?.id },
      ]);
      expect(result.out.match(/^deleted proof local /gm)).toHaveLength(1);
      expect(f.cli('flakes').out).toBe('ordinary task super\n0 read 1\n');
      const proven = f.cli('run');
      expect(proven.code, proven.err + proven.out).toBe(0);
      expect(proven.out).toContain('PROVEN read');
      expect(readFileSync(f.marker, 'utf8').trim().split('\n')).toHaveLength(4);
      expect(f.rows()).toHaveLength(3);
    }
  });

test('incomplete strict verification preserves the retry green without contesting proof', () => {
  const f = fixture(
    (marker) =>
      `echo attempt >> '${marker}'; if test ! -e '${marker}.once'; then touch '${marker}.once'; exit 1; fi; test -f assets/a || kill -TERM $$`,
  );
  f.repo.write('.git/attempts.once', 'ready');
  expect(f.cli('run').code).toBe(0);
  unlinkSync(`${f.marker}.once`);
  const result = f.cli('run', '--fresh', '--strict-inputs');
  expect(result.code, result.err + result.out).toBe(0);
  expect(readFileSync(f.marker, 'utf8').trim().split('\n')).toHaveLength(4);
  expect(f.rows().map((row) => row.outcome)).toEqual(['green', 'green']);
  expect(f.rows('contradictions')).toHaveLength(0);
  expect(result.out).not.toContain('deleted proof');
  expect(result.out.trim().split('\n').at(-1)).toBe('declaration gap read: unidentified');
  expect(JSON.parse(f.cli('plan', '--json').out)[0].state).toBe('PROVEN');
});

for (const recognized of [true, false])
  test(`strict retry records one final red and one fresh contradiction (recognized ${recognized})`, () => {
    const f = fixture(
      (marker) =>
        `echo attempt >> '${marker}'; ${recognized ? `cat assets/a; echo "ENOENT: no such file or directory, open 'assets/a'"` : 'test -f assets/a || exit 1'}; test ! -e '${marker}.fail'`,
    );
    expect(f.cli('run').code).toBe(0);
    f.repo.write('.git/attempts.fail', 'fail');
    const result = f.cli('run', '--fresh', '--strict-inputs');
    expect(result.code, result.err + result.out).toBe(1);
    expect(readFileSync(f.marker, 'utf8').trim().split('\n')).toHaveLength(3);
    expect(f.rows().map((row) => row.outcome)).toEqual(['green', 'red']);
    expect(f.rows('contradictions')).toHaveLength(1);
    expect(result.out.match(/^deleted proof local /gm)).toHaveLength(1);
    expect(result.out.match(/^red read;/gm)).toHaveLength(1);
    expect(result.out.match(/^progress:/gm)).toHaveLength(1);
    expect(result.out).toContain('summary: green 0, red 1');
    expect(result.out.includes('declaration gap read: assets/a')).toBe(recognized);
  });

test('parallel gaps follow the tally in declaration order without hint truncation', () => {
  const diagnostics = `for path in outside assets/a assets/b assets/c assets/d assets/a source untracked; do echo "ENOENT: no such file or directory, open '$path'"; done; exit 1`;
  const command = (code: number) => `if test -f assets/a; then exit ${code}; fi; ${diagnostics}`;
  const f = fixture(() => command(0));
  Object.assign(f.doc.tasks, { second: { run: command(1), inputs: ['source'] } });
  f.repo.commit({
    'proof.yaml': JSON.stringify(f.doc),
    'assets/b': 'b',
    'assets/c': 'c',
    'assets/d': 'd',
  });
  f.repo.write('untracked', 'untracked');
  const result = f.cli('run', '--strict-inputs', '--jobs', '2');
  expect(result.code, result.err + result.out).toBe(1);
  expect(result.out.trim().split('\n').slice(-3)).toEqual([
    'summary: green 1, red 1, incomplete 0, proven 0, unreached 0',
    'declaration gap read: assets/a, assets/b, assets/c, assets/d',
    'declaration gap second: assets/a, assets/b, assets/c, assets/d',
  ]);
  expect(result.out.match(/^declaration gap /gm)).toHaveLength(2);
  expect(
    f
      .rows()
      .map((row) => row.outcome)
      .sort(),
  ).toEqual(['green', 'red']);
});

for (const [strict, delivered] of [
  [true, true],
  [true, false],
  [false, true],
]) {
  test(`red outside delivery (strict ${strict}, root delivery ${delivered})`, () => {
    const f = fixture((marker) => `echo attempt >> '${marker}'; cat outside`);
    if (!delivered)
      f.repo.commit({ 'proof.yaml': JSON.stringify({ ...f.doc, delivered: undefined }) });
    const result = f.cli('run', ...(strict ? ['--strict-inputs'] : []));
    expect(result.code, result.err + result.out).toBe(1);
    expect(readFileSync(f.marker, 'utf8')).toBe('attempt\n'.repeat(strict && delivered ? 2 : 1));
    expect(f.rows().map((row) => row.outcome)).toEqual(['red']);
    expect(result.out).toContain('not delivered: outside');
    expect(result.out).not.toContain('declaration gap');
  });
}

test('strict red with only selected delivery records without retry', () => {
  const f = fixture((marker) => `echo attempt >> '${marker}'; false`, ['source']);
  const result = f.cli('run', '--strict-inputs');
  expect(result.code, result.err + result.out).toBe(1);
  expect(readFileSync(f.marker, 'utf8')).toBe('attempt\n');
  expect(f.rows().map((row) => row.outcome)).toEqual(['red']);
  expect(result.out).not.toContain('declaration gap');
});
