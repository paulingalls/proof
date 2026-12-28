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

test('only final PROVEN decisions increment one daily row; plan and fresh do not', () => {
  const { cli, db } = fixture({ a: task(), b: task('exit 7') });
  expect(cli('plan').code).toBe(0);
  using history = db();
  const skips = () =>
    history
      .query<{ project: string; task: string; day: string; count: number }, []>(
        'SELECT project, task, day, count FROM skips',
      )
      .all();
  expect(skips()).toEqual([]);
  expect(cli('record', 'a', '--outcome', 'green').code).toBe(0);
  expect(cli('run').code).toBe(1);
  const first = skips();
  expect(first).toEqual([
    {
      project: 'stats',
      task: 'a',
      day: new Date(Date.now() + 14 * 3600_000).toISOString().slice(0, 10),
      count: 1,
    },
  ]);
  expect(cli('plan').code).toBe(0);
  expect(cli('plan', '--json').code).toBe(0);
  expect(skips()).toEqual(first);
  const refused = cli('run');
  expect(refused.code).toBe(1);
  expect(refused.out).toContain('REFUSED b');
  expect(skips()).toEqual(first.map((row) => ({ ...row, count: 2 })));
  expect(history.query("SELECT * FROM results WHERE task = 'b'").all()).toHaveLength(1);
  expect(cli('record', 'b', '--outcome', 'green').code).toBe(0);
  expect(cli('run', '--tasks', 'a').code).toBe(0);
  expect(skips()).toEqual(first.map((row) => ({ ...row, count: 3 })));
  expect(cli('run', '--fresh', '--tasks', 'a').code).toBe(0);
  expect(skips()).toEqual(first.map((row) => ({ ...row, count: 3 })));
});

test('all-time green medians price actual skips and expose unpriced tasks', () => {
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
      'estimated 0m for 1 RUN tasks; unpriced 1: d\n' +
      'saved 1m of 13.67m in 30d (7.32%); previous 30d: unavailable; unpriced skips: 3 current, 0 previous\n',
  );
});

test('cores use the highest of the last ten eligible timed greens and preserve zero', () => {
  const { cli, db } = fixture({ a: task(), b: task(), c: task() });
  expect(cli('plan').code).toBe(0);
  using history = db();
  const insert = history.query(`INSERT INTO results
    (project, task, key, outcome, seconds, cpu_seconds, host, "commit", dirty, finished_at)
    VALUES ('stats', ?, 'history', ?, ?, ?, 'host', 'commit', 0, ?)`);
  const sample = (id: string, outcome: string, seconds: number | null, cpu: number | null) =>
    insert.run(id, outcome, seconds, cpu, new Date().toISOString());
  for (let i = 0; i < 10; i++)
    insert.run('a', 'green', 5.5, 5.5 * 9, `2000-01-01T00:00:0${i}.000Z`);
  for (const [i, ratio] of [4, 0.25, 0.25, 0.25, 4, 0.25, 0.25, 0.25, 0.25, 0.25].entries())
    sample('a', 'green', i + 1, (i + 1) * ratio);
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
  expect(text.out).toContain('a: median 5.5s; 10 runs in 30d; cores 4.0');
  expect(text.out.split('\n').find((line) => line.startsWith('b:'))).not.toContain('cores');
  expect(text.out).toContain('c: median 4s; 1 runs in 30d; cores 0.0');
  const json = cli('stats', '--json');
  expect(json.code).toBe(0);
  expect(JSON.parse(json.out).tasks).toMatchObject([
    { task: 'a', cores: 4 },
    { task: 'b', cores: null },
    { task: 'c', cores: 0 },
  ]);
});

test('calendar windows, roster scope and current RUN estimate use exactly the selected history', () => {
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
  const now = new Date(Date.now() + 14 * 3600_000);
  const boundary = (offset: number) =>
    new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offset) - 14 * 3600_000,
    );
  const day = (offset: number) =>
    new Date(+boundary(offset) + 14 * 3600_000).toISOString().slice(0, 10);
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
  const skip = (id: string, offset: number, count: number, project = 'stats') =>
    history.query('INSERT INTO skips VALUES (?, ?, ?, ?)').run(project, id, day(offset), count);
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
  skip('a', -1, 3);
  skip('a', -3, 6);
  skip('a', 1, 9999);
  skip('a', -4, 9999);
  skip('a', 0, 9999, 'another-project');
  skip('excluded', 0, 9999);
  repo.write('input', 'dirty');
  const stats = (...args: string[]) =>
    repo.cli(['stats', ...args], {
      PROOF_STATE_DIR: history.filename.replace(/\/proof.db$/, ''),
      TZ: 'Etc/GMT-14',
    });
  const expected =
    'a: median 20s; 3 runs in 2d; cores 4.0; held 1.23s in 1 of 2 runs\nb: median 40s; 1 runs in 2d; held 2.5s in 1 of 1 runs\nc: median unavailable; 0 runs in 2d\nproven: median 30s; 0 runs in 2d\nestimated 1m for 3 RUN tasks; unpriced 1: c\nheld 3.73s in 2 of 3 runs\nsaved 1m of 2m in 2d (50%); previous 2d: 25%\n';
  expect(stats('--since', '2d', '--set', 'push')).toEqual({ code: 0, out: expected, err: '' });
  expect(stats('--set', 'push', '--since', '2d').out).toBe(expected);
  expect(stats('--since', '2d').out).toContain('excluded: median 9999s; 1 runs in 2d');
  skip('c', 0, 2);
  skip('c', -2, 4);
  expect(stats('--since', '2d', '--set', 'push').out.trim().split('\n').at(-1)).toBe(
    'saved 1m of 2m in 2d (50%); previous 2d: 25%; unpriced skips: 2 current, 4 previous',
  );
  for (const window of ['1d', '2d', '30d']) {
    const report = JSON.parse(stats('--json', '--since', window, '--set', 'push').out);
    expect(report.tasks.find((row: { task: string }) => row.task === 'a').cores).toBe(4);
  }
  const report = JSON.parse(stats('--json', '--since', '2d', '--set', 'push').out);
  expect(report.tasks[0].held).toEqual({ seconds: 1.2345, held: 1, measured: 2 });
  expect(report.tasks[1].held).toEqual({ seconds: 2.5, held: 1, measured: 1 });
  expect(report.tasks[2].held).toBeNull();
  expect(report.saved).toEqual({
    current: { seconds: 60, totalSeconds: 120, percent: 50, unpricedSkips: 2 },
    previous: { seconds: 120, totalSeconds: 480, percent: 25, unpricedSkips: 4 },
  });
  history.exec("DELETE FROM skips; DELETE FROM results WHERE task != 'proven'");
  expect(stats('--since', '2d').out.trim().split('\n').at(-1)).toBe(
    'saved 0m of 0m in 2d (unavailable); previous 2d: unavailable',
  );
  expect(stats('--since', '2d').out).not.toContain('held');
  expect(JSON.parse(stats('--json', '--since', '2d').out).tasks[0].held).toBeNull();
  result('a', 'green', 0, boundary(0));
  history.exec("UPDATE results SET held_seconds = 0 WHERE task = 'a'");
  const zeroText = stats('--since', '2d').out.trim().split('\n');
  expect(zeroText[0]).not.toContain('held');
  expect(zeroText.at(-2)).toBe('held 0s in 0 of 1 runs');
  skip('a', 0, 2);
  expect(stats('--since', '2d').out.trim().split('\n').at(-1)).toBe(
    'saved 0m of 0m in 2d (unavailable); previous 2d: unavailable',
  );
  const zero = JSON.parse(stats('--json', '--since', '2d').out);
  expect(zero.tasks[0]).toEqual({
    task: 'a',
    median: 0,
    cores: null,
    runs: 1,
    held: { seconds: 0, held: 0, measured: 1 },
  });
  expect(zero.saved.current).toEqual({
    seconds: 0,
    totalSeconds: 0,
    percent: null,
    unpricedSkips: 0,
  });
  result('a', 'red', 60, boundary(-3));
  expect(stats('--since', '2d').out.trim().split('\n').at(-1)).toBe(
    'saved 0m of 0m in 2d (unavailable); previous 2d: 0%',
  );
});

test('invalid stats arguments fail with usage; unknown set shares plan diagnostics', () => {
  const { cli } = fixture({ a: { ...task(), sets: ['push'] } });
  for (const args of [
    ['--since', '0d'],
    ['--since', 'x'],
    ['--unknown'],
    ['--never-green', '--never-green'],
    ['--never-green', '--since', '2d'],
    ['--by', 'platform', '--never-green'],
    ['--by'],
    ['--by', 'missing'],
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
    expect(result.err).toBe(
      'proof: usage: proof stats [--never-green | [--since Nd] [--by <dimension>]] [--set <name>] [--json]\n',
    );
    expect(result.out).toBe('');
  }
  expect(cli('stats', '--set', 'missing')).toEqual(cli('plan', '--set', 'missing'));
});

test('every recorded outcome retains resolved dimensions', () => {
  const { cli, db } = fixture(
    { a: { ...task('exit 7'), dimensions: ['platform', 'arch'] } as unknown as Task, b: task() },
    { platform: 'printf ios', arch: 'printf arm64' },
  );
  for (const outcome of ['green', 'red', 'incomplete'])
    expect(cli('record', 'a', '--outcome', outcome).code).toBe(0);
  expect(cli('run', '--fresh', '--tasks', 'a').code).toBe(1);
  expect(cli('record', 'b', '--outcome', 'green').code).toBe(0);
  using history = db();
  expect(
    history
      .query(`SELECT r.outcome, d.name, d.value FROM results r
    JOIN dimension_values d ON d.result_id = r.id ORDER BY r.id, d.name`)
      .all(),
  ).toEqual(
    ['green', 'red', 'incomplete', 'red'].flatMap((outcome) => [
      { outcome, name: 'arch', value: 'arm64' },
      { outcome, name: 'platform', value: 'ios' },
    ]),
  );
});

test('dimension splits reconcile window runs and JSON shares text figures', () => {
  const { cli, db } = fixture(
    {
      a: { ...task(), dimensions: ['platform'], sets: ['push'] } as unknown as Task,
      b: { ...task(), sets: ['push'] },
      excluded: { ...task(), dimensions: ['arch'] } as unknown as Task,
    },
    { platform: 'printf ios', arch: 'printf arm64' },
  );
  expect(cli('plan').code).toBe(0);
  using history = db();
  const samples = [
    ['ios', 'green', 10],
    ['ios', 'green', 30],
    ['ios', 'red', 600],
    ['ios', 'green', null],
    ['ios', 'incomplete', null],
    ['android', 'green', 50],
    ['android', 'red', 900],
    [null, 'green', 70],
    [null, 'red', 800],
    ['red-only', 'red', 0],
  ] as const;
  for (const [value, outcome, seconds] of [...samples, ['ios', 'green', 100] as const]) {
    const at = seconds === 100 ? '2000-01-01T00:00:00.000Z' : new Date().toISOString();
    const inserted = history
      .query(`INSERT INTO results
      (project, task, key, outcome, seconds, host, "commit", dirty, finished_at)
      VALUES ('stats', 'a', 'seed', ?, ?, 'host', 'commit', 1, ?)`)
      .run(outcome, seconds, at);
    if (value !== null) {
      history
        .query('INSERT INTO dimension_values VALUES (?, ?, ?)')
        .run(inserted.lastInsertRowid, 'platform', value);
      history
        .query('INSERT INTO dimension_values VALUES (?, ?, ?)')
        .run(inserted.lastInsertRowid, 'arch', 'arm64');
    }
  }
  const split = {
    dimension: 'platform',
    values: [
      { value: 'android', median: 50, runs: 2 },
      { value: 'ios', median: 20, runs: 5 },
      { value: 'red-only', median: null, runs: 1 },
      { value: null, median: 70, runs: 2 },
    ],
  };
  const text = cli('stats', '--since', '2d', '--by', 'platform', '--set', 'push');
  expect(text.code).toBe(0);
  expect(text.out).toBe(
    'a: median 50s; 10 runs in 2d\n' +
      '  platform="android": median 50s; 2 runs in 2d\n' +
      '  platform="ios": median 20s; 5 runs in 2d\n' +
      '  platform="red-only": median unavailable; 1 runs in 2d\n' +
      '  platform=(no recorded value): median 70s; 2 runs in 2d\n' +
      'b: median unavailable; 0 runs in 2d\nestimated 0.83m for 2 RUN tasks; unpriced 1: b\n' +
      'saved 0m of 41m in 2d (0%); previous 2d: unavailable\n',
  );
  for (const by of [[], ['--by', 'platform']])
    for (const set of [[], ['--set', 'push']]) {
      const result = cli('stats', '--json', ...by, '--since', '2d', ...set);
      expect(result.code).toBe(0);
      const report = JSON.parse(result.out);
      expect(report).toEqual({
        days: 2,
        tasks: [
          {
            task: 'a',
            median: 50,
            cores: null,
            runs: 10,
            held: null,
            ...(by.length ? { split } : {}),
          },
          { task: 'b', median: null, cores: null, runs: 0, held: null },
          ...(set.length
            ? []
            : [{ task: 'excluded', median: null, cores: null, runs: 0, held: null }]),
        ],
        estimate: {
          seconds: 50,
          runs: set.length ? 2 : 3,
          unpriced: set.length ? ['b'] : ['b', 'excluded'],
        },
        saved: {
          current: { seconds: 0, totalSeconds: 2460, percent: 0, unpricedSkips: 0 },
          previous: { seconds: 0, totalSeconds: 0, percent: null, unpricedSkips: 0 },
        },
      });
    }
  expect(cli('stats', '--by', 'arch', '--set', 'push').code).toBe(2);
  expect(cli('stats', '--by', 'platform', '--by', 'platform').code).toBe(2);
});

test('never-green lists the selected all-time roster independently of keys and proof', () => {
  const tasks = Object.fromEntries(
    ['never', 'red', 'incomplete', 'old', 'untimed', 'dirty', 'excluded'].map((id) => [
      id,
      { ...task(), sets: [id === 'excluded' ? 'other' : 'push'] },
    ]),
  );
  const { repo, cli, db } = fixture(tasks);
  for (const [id, outcome] of [
    ['red', 'red'],
    ['incomplete', 'incomplete'],
    ['old', 'green'],
    ['untimed', 'green'],
  ])
    expect(cli('record', id as string, '--outcome', outcome as string).code).toBe(0);
  expect(cli('record', 'old', '--outcome', 'red', '--seconds', '999').code).toBe(0);
  repo.write('input', 'dirty');
  expect(cli('record', 'dirty', '--outcome', 'green').code).toBe(0);
  using history = db();
  history.exec(
    "DELETE FROM proofs; UPDATE results SET finished_at = '2000-01-01T00:00:00.000Z'; UPDATE results SET seconds = 42 WHERE outcome = 'red'; UPDATE results SET key = 'old-key' WHERE task = 'old' AND outcome = 'green'",
  );
  history.exec(`INSERT INTO results (project, task, key, outcome, host, "commit", dirty, finished_at)
    VALUES ('other', 'never', 'key', 'green', 'host', 'commit', 0, '2000-01-01'),
           ('stats', 'removed', 'key', 'green', 'host', 'commit', 0, '2000-01-01')`);
  for (const set of [[], ['--set', 'push']]) {
    const ids = ['never', 'red', 'incomplete', ...(set.length ? [] : ['excluded'])];
    expect(cli('stats', '--never-green', ...set)).toEqual({
      code: 0,
      err: '',
      out: `${ids.join('\n')}\n`,
    });
    expect(cli('stats', '--json', ...set, '--never-green')).toEqual({
      code: 0,
      err: '',
      out: `${JSON.stringify(ids)}\n`,
    });
  }
  expect(cli('stats', '--never-green', '--set', 'missing')).toEqual(
    cli('plan', '--set', 'missing'),
  );
  for (const id of ['never', 'red', 'incomplete', 'excluded'])
    expect(cli('record', id, '--outcome', 'green').code).toBe(0);
  expect(cli('stats', '--never-green')).toEqual({ code: 0, err: '', out: '' });
  expect(cli('stats', '--never-green', '--json').out).toBe('[]\n');
});
