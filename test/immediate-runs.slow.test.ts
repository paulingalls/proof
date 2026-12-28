import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { claims, command, launch, seed, share } from './support/budget';
import { fixture, stop, task, until } from './support/jobs';
import { loaded } from './support/work';

test('immediate tasks bypass full cores, overload and memory while retaining claims', async () => {
  const host = loaded();
  host.set(9);
  const a = fixture({ blocker: task(command('blocker')) });
  const b = fixture({ staged: task(command('staged')) });
  const c = fixture({ explicit: task(command('explicit')) });
  const d = fixture({ normal: task(command('normal')) });
  share(a, b, '1');
  share(a, c, '1', 'explicit');
  share(a, d, '1', 'normal');
  for (const [f, id] of [
    [a, 'blocker'],
    [b, 'staged'],
    [c, 'explicit'],
  ] as const)
    seed(f, id, [1]);
  using results = new Database(join(a.env.PROOF_STATE_DIR, 'proof.db'));
  results.exec('PRAGMA busy_timeout = 5000');
  results.exec("UPDATE results SET peak_gb = 2 WHERE key = 'history'");
  using ledger = new Database(join(a.env.PROOF_STATE_DIR, 'core-budget.db'));
  ledger.exec('PRAGMA busy_timeout = 5000');
  const env = {
    ...a.env,
    ...host.env,
    PROOF_CPUS: '1',
    PROOF_MEMORY_GB: '1',
    PROOF_MAX_LOAD: '1.5',
  };
  const blocker = launch(a, env);
  const running: ReturnType<typeof launch>[] = [];
  try {
    await until(() => a.has('blocker'));
    const staged = launch(b, { ...env, ...b.env }, '--staged');
    running.push(staged);
    const explicit = launch(
      c,
      { ...env, ...c.env },
      '--priority',
      'immediate',
      '--tasks',
      'explicit',
    );
    running.push(explicit);
    await until(() => b.has('staged') && c.has('explicit'));
    expect(ledger.query('SELECT task, price, memory FROM claims ORDER BY task').all()).toEqual([
      { task: 'blocker', price: 1, memory: 2 },
      { task: 'explicit', price: 1, memory: 2 },
      { task: 'staged', price: 1, memory: 2 },
    ]);
    const normal = launch(d, { ...env, ...d.env }, '--staged', '--priority', 'normal');
    running.push(normal);
    await until(() => normal.text().includes('core budget: holding normal'));
    expect(d.has('normal')).toBe(false);
    b.mark('release-staged');
    const stagedOut = await staged.green();
    expect(claims(a)).toEqual([
      { task: 'blocker', price: 1 },
      { task: 'explicit', price: 1 },
    ]);
    c.mark('release-explicit');
    const explicitOut = await explicit.green();
    expect(claims(a)).toEqual([{ task: 'blocker', price: 1 }]);
    for (const out of [stagedOut, explicitOut]) {
      expect(out.split('\n')[0]).toContain('immediate');
      expect(out).not.toContain('core budget: holding');
      expect(out).not.toContain('; held ');
    }
    expect(
      results
        .query(
          "SELECT held_seconds FROM results WHERE task IN ('staged', 'explicit') AND key != 'history'",
        )
        .all(),
    ).toEqual([{ held_seconds: 0 }, { held_seconds: 0 }]);
    expect(d.has('normal')).toBe(false);
    a.mark('release-blocker');
    await until(() => d.has('normal'));
    d.mark('release-normal');
    await blocker.green();
    expect((await normal.green()).split('\n')[0]).not.toContain('immediate');
    expect(claims(a)).toEqual([]);
  } finally {
    for (const [f, id] of [
      [a, 'blocker'],
      [b, 'staged'],
      [c, 'explicit'],
      [d, 'normal'],
    ] as const)
      f.mark(`release-${id}`);
    await stop(blocker.child);
    for (const run of running) await stop(run.child);
  }
});

test('an all-proven staged run samples no host load and claims nothing', async () => {
  const f = fixture({ proven: task('touch scratch/unexpected') });
  expect(f.repo.cli(['record', 'proven', '--outcome', 'green'], f.env).code).toBe(0);
  const host = loaded();
  host.set(9);
  const run = launch(f, { ...f.env, ...host.env, PROOF_MAX_LOAD: '1.5' }, '--staged');
  try {
    const out = await run.green();
    expect(out).toContain('PROVEN proven');
    expect(host.reads()).toBe('');
    expect(claims(f)).toEqual([]);
    expect(f.has('unexpected')).toBe(false);
    expect(out.split('\n')[0]).toContain('immediate');
  } finally {
    await stop(run.child);
  }
});
