import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { claims, command, launch as launchRun, share } from './support/budget';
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

for (const trigger of ['local', 'remote', 'return']) {
  test(`an offer keeps admitting and drains a ${trigger} provider stop`, async () => {
    const remote = trigger !== 'local';
    const returning = trigger === 'return';
    const control = directory();
    const f = await setup(
      postgres,
      {
        seed: task(gated(control, 'seed'), {
          needs: ['p'],
          ...(remote ? { platforms: undefined } : {}),
        }),
        ...(remote ? { dependent: task(gated(control, 'dependent'), { needs: ['p'] }) } : {}),
        pending: task(gated(control, 'pending'), remote ? { platforms: undefined } : {}),
      },
      {
        providers: {
          p: {
            start: `if [ -f '${control}/stopping' ] && [ ! -f '${control}/stopped' ]; then echo premature-start; exit 1; fi; echo start >> '${control}/provider'`,
            stop: `if [ "$HOLD_STOP" = yes ]; then ${gated(control, 'stopping')}; touch '${control}/stopped'; fi`,
          },
        },
      },
    );
    const holder = fixture({ holder: local(command('holder')) });
    const later = fixture({ later: local(command('later')) });
    const env = share(holder, later, '2', 'later');
    Object.assign(later.env, { PROOF_CPUS: '2' });
    Object.assign(f.env, {
      PROOF_STATE_DIR: env.PROOF_STATE_DIR,
      PROOF_CPUS: '2',
      HOLD_STOP: 'yes',
    });
    expect(f.post('--tasks', remote ? 'dependent' : 'pending').code).toBe(0);
    await f.sql`INSERT INTO results (project, task, key, outcome, seconds, cpu_seconds, host, "commit", dirty, finished_at)
    VALUES ('work', 'pending', 'history', 'green', 1, 2, 'host', 'old', 0, '2026-12-27')`;
    if (remote)
      await f.sql`INSERT INTO results (project, task, key, outcome, seconds, cpu_seconds, host, "commit", dirty, finished_at)
    VALUES ('work', 'dependent', 'history', 'green', 1, 2, 'host', 'old', 0, '2026-12-27')`;
    const holding = launchRun(holder, env);
    let offered: ReturnType<typeof launch> | undefined;
    let behind: ReturnType<typeof launchRun> | undefined;
    let worker: ReturnType<typeof launch> | undefined;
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
      if (remote) {
        await waitFor(async () => /progress:.*task seed/.test(offered?.out() ?? ''));
        expect(existsSync(join(control, 'stopping'))).toBe(false);
        if (returning) {
          await f.sql`UPDATE jobs SET claim_host = 'remote-host', claim_token = 'remote-token', claimed_at = clock_timestamp()::text WHERE task = 'dependent'`;
        } else {
          worker = launch(f.worker, ['work', '--once'], { ...f.workerEnv, PROOF_CPUS: '2' });
          await waitFor(async () => existsSync(join(control, 'dependent')));
        }
      }
      await waitFor(async () => existsSync(join(control, 'stopping')));
      if (returning)
        await f.sql`UPDATE jobs SET claim_host = NULL, claim_token = NULL, claimed_at = NULL WHERE task = 'dependent'`;
      if (!remote || returning) await Bun.sleep(3100);
      holder.mark('release-holder');
      await waitFor(async () => existsSync(join(control, 'pending')) || later.has('later'));
      expect(
        { pending: existsSync(join(control, 'pending')), later: later.has('later') },
        `${offered.out()} ${offered.err()}\n${behind.text()}\n${JSON.stringify(rows())}\nclaims: ${JSON.stringify(claims(holder))}`,
      ).toEqual({ pending: true, later: false });
      if (remote) {
        writeFileSync(join(control, 'release-pending'), '');
        if (returning) {
          await waitFor(async () => /progress:.*task pending/.test(offered?.out() ?? ''));
          later.mark('release-later');
          await behind.green();
          expect(offered.child.exitCode, offered.out() + offered.err()).toBe(null);
          expect(existsSync(join(control, 'dependent'))).toBe(false);
          writeFileSync(join(control, 'release-stopping'), '');
          await waitFor(
            async () => existsSync(join(control, 'dependent')) || offered?.child.exitCode !== null,
          );
          expect(existsSync(join(control, 'dependent')), offered.out() + offered.err()).toBe(true);
          expect(readFileSync(join(control, 'provider'), 'utf8')).toBe('start\nstart\n');
        }
        writeFileSync(join(control, 'release-dependent'), '');
        await waitFor(async () => /progress: 3\/3 done/.test(offered?.out() ?? ''));
        await Bun.sleep(300);
        if (!returning) {
          expect(offered.out()).not.toContain('summary:');
          expect(offered.child.exitCode).toBe(null);
        }
      }
    } catch (error) {
      throw new Error(
        `${error}\noffer: ${offered?.out()} ${offered?.err()}\nworker: ${worker?.out()} ${worker?.err()}\njobs: ${JSON.stringify(await f.sql`SELECT task, claim_host, outcome FROM jobs`)}\nclaims: ${JSON.stringify(claims(holder))}`,
      );
    } finally {
      for (const id of ['seed', 'dependent', 'pending', 'stopping'])
        writeFileSync(join(control, `release-${id}`), '');
      holder.mark('release-holder');
      later.mark('release-later');
      await holding.green();
      await Promise.all([offered?.done, worker?.done]);
      if (behind) await behind.green();
      await stop(holding.child);
    }
    if (!offered) throw new Error('the offer never started');
    const result = await offered.done;
    expect(result.code, result.out + result.err).toBe(0);
    expect(existsSync(join(control, 'stopped'))).toBe(true);
    expect(result.out.indexOf("provider 'p' stop done")).toBeLessThan(
      result.out.indexOf('summary:'),
    );
    if (worker) {
      expect(result.out.match(/finished job/g)).toHaveLength(1);
      const worked = await worker.done;
      expect(worked.code, worked.out + worked.err).toBe(0);
    }
  });
}

test('a returned job keeps the next provider alive during a serial stop', async () => {
  const control = directory();
  const f = await setup(
    postgres,
    {
      seed: task(gated(control, 'seed'), { needs: ['p', 'q'] }),
      dependent: task(`${gated(control, 'dependent')}; test ! -f '${control}/q-stopped'`, {
        needs: ['q'],
      }),
    },
    {
      providers: {
        p: { start: 'true', stop: gated(control, 'p-stopping') },
        q: {
          start: `echo start >> '${control}/q'`,
          stop: `echo stop >> '${control}/q'; touch '${control}/q-stopped'`,
        },
      },
    },
  );
  expect(f.post('--tasks', 'dependent').code).toBe(0);
  await f.sql`UPDATE jobs SET claim_host = 'remote-host', claim_token = 'remote-token', claimed_at = clock_timestamp()::text WHERE task = 'dependent'`;
  const preload = join(control, 'preload.ts');
  writeFileSync(
    preload,
    `
    import { existsSync } from 'node:fs';
    import { Providers } from ${JSON.stringify(new URL('../src/providers.ts', import.meta.url).pathname)};
    const stop = Providers.prototype.stopExcept;
    Providers.prototype.stopExcept = async function(remaining) {
      // Isolate the pass paused at p: another pass could legitimately stop q before the return.
      while (existsSync(${JSON.stringify(join(control, 'p-stopping'))}) &&
        !existsSync(${JSON.stringify(join(control, 'dependent'))}) &&
        !existsSync(${JSON.stringify(join(control, 'release-p-stopping'))})) await Bun.sleep(5);
      return stop.call(this, remaining);
    };
  `,
  );
  const offered = launch(f.poster, ['run', '--offer', '--jobs', '2'], f.env, preload);
  const has = (id: string) => existsSync(join(control, id));
  try {
    await waitFor(async () => has('seed'));
    writeFileSync(join(control, 'release-seed'), '');
    await waitFor(async () => has('p-stopping'));
    await f.sql`UPDATE jobs SET claim_host = NULL, claim_token = NULL, claimed_at = NULL WHERE task = 'dependent'`;
    await waitFor(async () => has('dependent'));
    expect(readFileSync(join(control, 'q'), 'utf8')).toBe('start\n');
    writeFileSync(join(control, 'release-p-stopping'), '');
    await waitFor(async () => offered.out().includes("provider 'p' stop done"));
    expect(readFileSync(join(control, 'q'), 'utf8')).toBe('start\n');
    writeFileSync(join(control, 'release-dependent'), '');
    const result = await offered.done;
    expect(result.code, result.out + result.err).toBe(0);
    expect(readFileSync(join(control, 'q'), 'utf8')).toBe('start\nstop\n');
    expect(result.out.indexOf("provider 'q' stop done")).toBeLessThan(
      result.out.indexOf('summary:'),
    );
    const [job] = await f.sql`SELECT outcome FROM jobs WHERE task = 'dependent'`;
    expect(job.outcome).toBe('green');
  } catch (error) {
    throw new Error(
      `${error}\n${offered.out()} ${offered.err()}\nq: ${has('q') ? readFileSync(join(control, 'q'), 'utf8') : 'missing'}\njobs: ${JSON.stringify(await f.sql`SELECT task, claim_host, outcome FROM jobs`)}`,
    );
  } finally {
    for (const id of ['seed', 'p-stopping', 'dependent'])
      writeFileSync(join(control, `release-${id}`), '');
    await offered.done;
  }
});
