import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { command, launch as launchRun, share } from './support/budget';
import { fixture, task as local, stop, until } from './support/jobs';
import { Postgres, waitFor } from './support/postgres';
import { directory, gated, launch, setup, task } from './support/work';

let postgres: Postgres;
beforeAll(async () => {
  postgres = await new Postgres().start();
}, 180_000);
afterAll(async () => {
  await postgres?.close();
});

test('an offer keeps its core turn while a provider stop lasts three seconds', async () => {
  const control = directory();
  const f = await setup(
    postgres,
    {
      seed: task(gated(control, 'seed'), { needs: ['p'] }),
      pending: task(gated(control, 'pending')),
    },
    { providers: { p: { start: 'true', stop: gated(control, 'stopping') } } },
  );
  const holder = fixture({ holder: local(command('holder')) });
  const later = fixture({ later: local(command('later')) });
  const env = share(holder, later, '2', 'later');
  Object.assign(later.env, { PROOF_CPUS: '2' });
  Object.assign(f.env, { PROOF_STATE_DIR: env.PROOF_STATE_DIR, PROOF_CPUS: '2' });
  expect(f.post('--tasks', 'pending').code).toBe(0);
  await f.sql`INSERT INTO results (project, task, key, outcome, seconds, cpu_seconds, host, "commit", dirty, finished_at)
    VALUES ('work', 'pending', 'history', 'green', 1, 2, 'host', 'old', 0, '2026-12-27')`;
  const holding = launchRun(holder, env);
  let offered: ReturnType<typeof launch> | undefined;
  let behind: ReturnType<typeof launchRun> | undefined;
  try {
    await until(() => holder.has('holder'));
    offered = launch(f.poster, ['run', '--offer', '--jobs', '2'], f.env);
    await waitFor(async () => existsSync(join(control, 'seed')));
    using ledger = new Database(join(env.PROOF_STATE_DIR, 'core-budget.db'));
    ledger.exec('PRAGMA busy_timeout = 5000');
    const rows = () => ledger.query('SELECT * FROM waiters ORDER BY sequence').all();
    await waitFor(async () => rows().length === 1);
    behind = launchRun(later, later.env);
    await until(() => Boolean(behind?.text().includes('holding later')));
    writeFileSync(join(control, 'release-seed'), '');
    await waitFor(async () => existsSync(join(control, 'stopping')));
    await Bun.sleep(3100);
    holder.mark('release-holder');
    await waitFor(async () => existsSync(join(control, 'pending')) || later.has('later'));
    expect(
      { pending: existsSync(join(control, 'pending')), later: later.has('later') },
      `${offered.out()} ${offered.err()}\n${behind.text()}\n${JSON.stringify(rows())}`,
    ).toEqual({ pending: true, later: false });
    expect(existsSync(join(control, 'release-stopping'))).toBe(false);
  } finally {
    for (const id of ['seed', 'pending', 'stopping'])
      writeFileSync(join(control, `release-${id}`), '');
    holder.mark('release-holder');
    later.mark('release-later');
    await holding.green();
    if (offered) {
      const result = await offered.done;
      expect(result.code, result.out + result.err).toBe(0);
    }
    if (behind) await behind.green();
    await stop(holding.child);
  }
});
