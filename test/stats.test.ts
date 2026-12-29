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

test('green medians price actual skips and expose unpriced tasks', () => {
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
      'hosts: unavailable\nqueue: unavailable\nsaved 1m of 13.67m in 30d (7.32%); previous 30d: unavailable; unpriced skips: 3 current, 0 previous\n',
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
    'a: median 20s; 3 runs in 2d; cores 4.0; held 1.23s in 1 of 2 runs\nb: median 40s; 1 runs in 2d; held 2.5s in 1 of 1 runs\nc: median unavailable; 0 runs in 2d\nproven: median 30s; 0 runs in 2d\nheld 3.73s in 2 of 3 runs\nhosts: unavailable\nqueue: unavailable\nsaved 1m of 2m in 2d (50%); previous 2d: 25%\n';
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
  expect(zeroText).toContain('held 0s in 0 of 1 runs');
  skip('a', 0, 2);
  expect(stats('--since', '2d').out.trim().split('\n').at(-1)).toBe(
    'saved 0m of 0m in 2d (unavailable); previous 2d: unavailable',
  );
  const zero = JSON.parse(stats('--json', '--since', '2d').out);
  expect(zero.tasks[0]).toEqual({
    task: 'a',
    median: 0,
    cores: null,
    cpu: null,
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
