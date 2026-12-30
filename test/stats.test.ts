import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Task } from '../src/declarations';
import { Repo } from './support/repo';

const repos: Repo[] = [];
const paths: string[] = [];
afterEach(() => {
  for (const repo of repos.splice(0)) repo.close();
  for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true });
});
function fixture(tasks: Record<string, Task>, dimensions = {}) {
  const repo = Repo.from('stats', (r) => r.commit({ input: 'original', clean: 'clean' }));
  repos.push(repo);
  repo.commit({
    'proof.yaml': JSON.stringify({ version: 1, project: 'stats', tasks, dimensions }),
  });
  const state = mkdtempSync(join(tmpdir(), 'proof-stats-'));
  paths.push(state);
  const env = { PROOF_STATE_DIR: state, TZ: 'Etc/GMT-14' };
  return {
    repo,
    cli: (...args: string[]) => repo.cli(args, env),
    db: () => new Database(join(state, 'proof.db')),
  };
}
const task = (run = 'exit 0'): Task => ({ run, inputs: ['input'] });

test('proven tasks do not create skips and an old skips table stays untouched', () => {
  const { cli, db } = fixture({ a: task('exit 7') });
  expect(cli('plan').code).toBe(0);
  using history = db();
  expect(history.query("SELECT name FROM sqlite_master WHERE name = 'skips'").all()).toEqual([]);
  expect(cli('record', 'a', '--outcome', 'green').code).toBe(0);
  const proven = () => {
    const result = cli('run');
    expect(result.code, result.out + result.err).toBe(0);
    expect(result.out).toContain('PROVEN a');
    expect(result.out).toContain('summary: green 0, red 0, incomplete 0, proven 1');
  };
  proven();
  history.exec(`CREATE TABLE skips (
    project TEXT NOT NULL, task TEXT NOT NULL, day TEXT NOT NULL, count INTEGER NOT NULL,
    PRIMARY KEY (project, task, day));
    INSERT INTO skips VALUES ('stats', 'a', '2000-01-01', 7);
    DELETE FROM schema_stamps;`);
  proven();
  expect(history.query('SELECT * FROM skips').all()).toEqual([
    { project: 'stats', task: 'a', day: '2000-01-01', count: 7 },
  ]);
});

test('green medians exclude red and untimed results and expose unpriced tasks', () => {
  const { cli } = fixture({ a: task(), b: task(), c: task(), d: task() });
  for (const [id, outcome, seconds] of [
    ['a', 'green', '10'],
    ['a', 'green', '20'],
    ['a', 'green', '90'],
    ['a', 'red', '600'],
    ['a', 'green', undefined],
    ['b', 'green', '10'],
    ['b', 'green', '30'],
    ['c', 'green', undefined],
  ] as const) {
    expect(
      cli('record', id, '--outcome', outcome, ...(seconds ? ['--seconds', seconds] : [])).code,
    ).toBe(0);
  }
  for (let i = 0; i < 3; i++) expect(cli('run', '--tasks', 'a', 'c').code).toBe(0);
  const result = cli('stats');
  expect(result.code).toBe(0);
  expect(result.out).toBe(
    'a: median 20s; 5 runs in 30d\nb: median 20s; 2 runs in 30d\n' +
      'c: median unavailable; 1 runs in 30d\nd: median unavailable; 0 runs in 30d\n' +
      'hosts: unavailable\nqueue: unavailable\n',
  );
});

test('medians and cores use the last ten eligible timed greens and preserve zero', () => {
  const { cli, db } = fixture({ a: task(), b: task(), c: task() });
  expect(cli('plan').code).toBe(0);
  using history = db();
  const insert = history.query(`INSERT INTO results
    (project, task, key, outcome, seconds, cpu_seconds, host, "commit", dirty, finished_at)
    VALUES ('stats', ?, 'history', ?, ?, ?, 'host', 'commit', 0, ?)`);
  const sample = (id: string, outcome: string, seconds: number | null, cpu: number | null) =>
    insert.run(id, outcome, seconds, cpu, new Date().toISOString());
  // Stored first, so taking rows in storage order instead of by finish time picks the old ones.
  for (let i = 0; i < 10; i++) insert.run('a', 'green', 100, 900, `2000-01-01T00:00:0${i}.000Z`);
  for (const [i, ratio] of [4, 0.25, 0.25, 0.25, 4, 0.25, 0.25, 0.25, 0.25, 0.25].entries())
    sample('a', 'green', i + 1, (i + 1) * ratio);
  for (let i = 0; i < 2; i++) sample('a', 'red', 1000, 9000);
  for (const outcome of ['red', 'incomplete'])
    for (let i = 0; i < 2; i++) sample('b', outcome, 4, 16);
  for (let i = 0; i < 2; i++) {
    sample('b', 'green', 4, null);
    sample('b', 'green', 0, 16);
  }
  sample('b', 'green', null, 16);
  sample('c', 'green', 4, 0);
  const text = cli('stats');
  expect(text.code).toBe(0);
  expect(text.out).toContain('a: median 5.5s; 12 runs in 30d; cores 4.0');
  expect(text.out.split('\n').find((line) => line.startsWith('b:'))).not.toContain('cores');
  expect(text.out).toContain('c: median 4s; 1 runs in 30d; cores 0.0');
  const json = cli('stats', '--json');
  expect(json.code).toBe(0);
  expect(JSON.parse(json.out).tasks).toMatchObject([
    { task: 'a', median: 5.5, cores: 4 },
    { task: 'b', cores: null },
    { task: 'c', cores: 0 },
  ]);
  const plan = cli('plan');
  expect(plan.code).toBe(0);
  expect(plan.out).toContain('estimated 0.19m; unpriced 0');
});

test('calendar windows and roster scope use exactly the selected history', () => {
  const { repo, cli, db } = fixture({
    a: { ...task(), sets: ['push'] },
    b: { ...task(), sets: ['push'] },
    c: { ...task(), sets: ['push'] },
    proven: { run: 'exit 0', inputs: ['clean'], sets: ['push'] },
    excluded: { ...task(), sets: ['other'] },
  });
  expect(cli('record', 'proven', '--outcome', 'green', '--seconds', '30').code).toBe(0);
  using history = db();
  history.exec("UPDATE results SET finished_at = '2000-01-01T00:00:00.000Z'");
  const instant = new Date('2026-12-30T09:59:59.999Z');
  const now = new Date(+instant + 14 * 3600_000);
  repo.write(
    '.git/stats-clock.ts',
    `
    const RealDate = Date;
    globalThis.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [${+instant}])); }
      static now() { return ${+instant}; }
    };
  `,
  );
  const boundary = (offset: number) =>
    new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offset) - 14 * 3600_000,
    );
  const result = (
    id: string,
    outcome: string,
    seconds: number | null,
    at: Date,
    project = 'stats',
  ) =>
    history
      .query(
        'INSERT INTO results (project, task, key, outcome, seconds, host, "commit", dirty, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(project, id, 'history', outcome, seconds, 'host', 'commit', 1, at.toISOString());
  for (const seconds of [10, 20, 90]) result('a', 'green', seconds, boundary(-10));
  history.exec("UPDATE results SET cpu_seconds = seconds * 4 WHERE task = 'a'");
  result('b', 'green', 40, boundary(-10));
  result('a', 'red', 60, boundary(-1));
  result('a', 'incomplete', 360, boundary(-3));
  result('a', 'green', null, boundary(0));
  result('a', 'red', null, boundary(0));
  history.exec(
    "UPDATE results SET held_seconds = CASE WHEN outcome = 'incomplete' THEN 90 WHEN seconds = 60 THEN 1.2345 WHEN outcome = 'green' AND seconds IS NULL THEN 0 END WHERE task = 'a'",
  );
  result('a', 'red', 9999, boundary(1));
  result('a', 'red', 9999, new Date(+boundary(-3) - 1));
  result('a', 'red', 9999, boundary(0), 'another-project');
  result('excluded', 'green', 9999, boundary(0));
  result('b', 'red', null, boundary(0));
  history.exec("UPDATE results SET held_seconds = 2.5 WHERE task = 'b' AND outcome = 'red'");
  repo.write('input', 'dirty');
  const stats = (...args: string[]) =>
    repo.cli(['stats', ...args], {
      PROOF_STATE_DIR: history.filename.replace(/\/proof.db$/, ''),
      TZ: 'Etc/GMT-14',
      BUN_OPTIONS: `--preload=${join(repo.path, '.git/stats-clock.ts')}`,
    });
  const expected =
    'a: median 20s; 3 runs in 2d; cores 4.0\nb: median 40s; 1 runs in 2d\nc: median unavailable; 0 runs in 2d\nproven: median 30s; 0 runs in 2d\nhosts: unavailable\nqueue: unavailable\n';
  expect(
    stats('--since', '2d', '--set', 'push'),
    JSON.stringify({ now: instant, start: boundary(-1), end: boundary(1) }),
  ).toEqual({ code: 0, out: expected, err: '' });
  expect(stats('--set', 'push', '--since', '2d').out).toBe(expected);
  expect(stats('--since', '2d').out).toContain('excluded: median 9999s; 1 runs in 2d');
  for (const window of ['1d', '2d', '30d']) {
    const report = JSON.parse(stats('--json', '--since', window, '--set', 'push').out);
    expect(report.tasks.find((row: { task: string }) => row.task === 'a').cores).toBe(4);
  }
  const report = JSON.parse(stats('--json', '--since', '2d', '--set', 'push').out);
  expect(report.tasks).toEqual([
    { task: 'a', median: 20, cores: 4, runs: 3, cpu: null },
    { task: 'b', median: 40, cores: null, runs: 1, cpu: null },
    { task: 'c', median: null, cores: null, runs: 0, cpu: null },
    { task: 'proven', median: 30, cores: null, runs: 0, cpu: null },
  ]);
  for (const row of report.tasks) expect(row).not.toHaveProperty('held');
  expect(report).not.toHaveProperty('saved');
  const cpu = (outcome: string, at: Date, seconds: number | null, platform: string | null) =>
    history
      .query(
        `INSERT INTO results (project, task, key, outcome, host, "commit", dirty, finished_at, cpu_seconds, platform)
       VALUES ('stats', 'a', 'history', ?, 'host', 'commit', 1, ?, ?, ?)`,
      )
      .run(outcome, at.toISOString(), seconds, platform);
  cpu('green', boundary(-1), 1.25, 'darwin');
  cpu('red', boundary(0), 2.5, 'darwin');
  cpu('incomplete', new Date(+boundary(1) - 1), 4, 'linux');
  cpu('red', boundary(0), 0, null);
  cpu('red', new Date(+boundary(-1) - 1), 9999, 'darwin');
  cpu('red', boundary(1), 9999, 'darwin');
  cpu('red', boundary(0), null, 'freebsd');
  expect(
    JSON.parse(stats('--json', '--since', '2d', '--set', 'push').out).tasks.map(
      (row: { cpu: unknown }) => row.cpu,
    ),
  ).toEqual([
    {
      darwin: { runs: 2, seconds: 3.75 },
      linux: { runs: 1, seconds: 4 },
      unknown: { runs: 1, seconds: 0 },
    },
    null,
    null,
    null,
  ]);
  history.exec("DELETE FROM results WHERE task != 'proven'");
  expect(stats('--since', '2d').out).not.toMatch(/held|saved/);
  result('a', 'green', 0, boundary(0));
  history.exec("UPDATE results SET held_seconds = 0 WHERE task = 'a'");
  expect(stats('--since', '2d').out).toContain('a: median 0s; 1 runs in 2d');
  const zero = JSON.parse(stats('--json', '--since', '2d').out);
  expect(zero.tasks[0]).toEqual({
    task: 'a',
    median: 0,
    cores: null,
    cpu: null,
    runs: 1,
  });
  expect(zero).not.toHaveProperty('saved');
});

test('invalid stats arguments fail with usage; unknown set shares plan diagnostics', () => {
  const { cli } = fixture({ a: { ...task(), sets: ['push'] } });
  for (const args of [
    ['--since', '0d'],
    ['--since', 'x'],
    ['--unknown'],
    ['--never-green'],
    ['--by', 'platform'],
    ['--where', 'x'],
    ['--json', '--json'],
    ['--since'],
    ['--set'],
    ['--since', '1d', '--since', '2d'],
    ['--set', 'push', '--set', 'push'],
    ['--since', '999999999999999999d'],
    ['--since', '99999999999d'],
  ]) {
    const result = cli('stats', ...args);
    expect(result.code).toBe(2);
    expect(result.err).toBe('proof: usage: proof stats [--since Nd] [--set <name>] [--json]\n');
    expect(result.out).toBe('');
  }
  expect(cli('stats', '--set', 'missing')).toEqual(cli('plan', '--set', 'missing'));
});
