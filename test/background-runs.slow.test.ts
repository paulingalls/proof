import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { command, launch, share } from './support/budget';
import { fixture, stop, task, until } from './support/jobs';

for (const args of [
  ['--priority', 'background', '--tasks', 'a'],
  ['--tasks', 'a', '--priority', 'background'],
  ['--fresh', '--priority', 'background', '--tasks', 'a'],
  ['--fresh', '--tasks', 'a'],
]) {
  test(`local priority executes a task: ${args.join(' ')}`, () => {
    const f = fixture({ a: task('touch scratch/a') });
    const result = f.run(...args);
    expect(result.code).toBe(0);
    expect(f.has('a')).toBe(true);
    expect(result.out.split('\n')[0]).toContain(
      args.includes('background') ? '; priority background' : 'tasks, jobs',
    );
    if (!args.includes('background')) expect(result.out).not.toContain('priority background');
  });
}

test('normal work passes background waiters without interrupting running work; backgrounds stay FIFO', async () => {
  const a = fixture({
    a: task(`echo $$ >> scratch/pids; trap 'touch scratch/signalled' INT TERM; ${command('a')}`),
    next: task(command('next')),
  });
  const b = fixture({ b: task(command('b')) });
  const c = fixture({ c: task(command('c')) });
  const env = share(a, b, '1');
  share(a, c, '1', 'third');
  const first = launch(a, env, '--priority', 'background', '--jobs', '2');
  let second: ReturnType<typeof launch> | undefined;
  let normal: ReturnType<typeof launch> | undefined;
  try {
    await until(() => a.has('a') && first.text().includes('holding next'));
    const pid = a.read('pids');
    second = launch(b, { ...b.env, PROOF_CPUS: '1' }, '--priority', 'background');
    await until(() => Boolean(second?.text().includes('holding b')));
    normal = launch(c, { ...c.env, PROOF_CPUS: '1' });
    await until(() => Boolean(normal?.text().includes('holding c')));
    expect(a.read('pids')).toBe(pid);
    expect(a.has('signalled')).toBe(false);
    a.mark('release-a');
    await until(() => c.has('c') || a.has('next'));
    expect(c.has('c')).toBe(true);
    expect(a.has('next')).toBe(false);
    expect(first.text()).toContain('behind normal work');
    c.mark('release-c');
    await until(() => a.has('next') || b.has('b'));
    expect(a.has('next')).toBe(true);
    expect(b.has('b')).toBe(false);
    a.mark('release-next');
    await until(() => b.has('b'));
    b.mark('release-b');
    await Promise.all([first.green(), second.green(), normal.green()]);
    expect(a.read('pids')).toBe(pid);
    expect(a.has('signalled')).toBe(false);
  } finally {
    a.mark('release-a');
    a.mark('release-next');
    b.mark('release-b');
    c.mark('release-c');
    await stop(first.child);
    if (second) await stop(second.child);
    if (normal) await stop(normal.child);
  }
});

test('a background waiter keeps its first request age across retries and joins the normal line', async () => {
  const a = fixture({ a: task(command('a')) });
  const b = fixture({ b: task(command('b')) });
  const c = fixture({ c: task(command('c')) });
  const env = share(a, b, '1');
  share(a, c, '1', 'third');
  const first = launch(a, env);
  let second: ReturnType<typeof launch> | undefined;
  let normal: ReturnType<typeof launch> | undefined;
  try {
    await until(() => a.has('a'));
    second = launch(b, { ...b.env, PROOF_CPUS: '1' }, '--priority', 'background');
    await until(() => Boolean(second?.text().includes('holding b')));
    using db = new Database(join(env.PROOF_STATE_DIR, 'core-budget.db'));
    db.exec('PRAGMA busy_timeout = 5000');
    const count = (table: string) => db.query(`SELECT * FROM ${table}`).all().length;
    expect(count('background_waiters')).toBe(1);
    db.query('UPDATE background_waiters SET asked = ?').run(Date.now() - 597_000);
    expect(count('waiters')).toBe(0);
    await until(() => count('waiters') === 1);
    expect(count('background_waiters')).toBe(0);
    normal = launch(c, { ...c.env, PROOF_CPUS: '1' });
    await until(() => Boolean(normal?.text().includes('holding c')));
    a.mark('release-a');
    await until(() => b.has('b') || c.has('c'));
    expect(b.has('b')).toBe(true);
    expect(c.has('c')).toBe(false);
    b.mark('release-b');
    c.mark('release-c');
    await Promise.all([first.green(), second.green(), normal.green()]);
  } finally {
    a.mark('release-a');
    b.mark('release-b');
    c.mark('release-c');
    await stop(first.child);
    if (second) await stop(second.child);
    if (normal) await stop(normal.child);
  }
});

test('normal and background runs both start when cores and containers have room', async () => {
  const a = fixture({ a: { ...task(command('a')), 'container-gb': 3 } as ReturnType<typeof task> });
  const b = fixture({ b: { ...task(command('b')), 'container-gb': 3 } as ReturnType<typeof task> });
  const env = { ...share(a, b, '8'), PROOF_CONTAINER_GB: '10' };
  const first = launch(a, env, '--priority', 'background');
  const second = launch(b, { ...b.env, PROOF_CPUS: '8', PROOF_CONTAINER_GB: '10' });
  try {
    await until(() => a.has('a') && b.has('b'));
    expect(first.text() + second.text()).not.toContain('holding');
    a.mark('release-a');
    b.mark('release-b');
    await Promise.all([first.green(), second.green()]);
  } finally {
    a.mark('release-a');
    b.mark('release-b');
    await stop(first.child);
    await stop(second.child);
  }
});
