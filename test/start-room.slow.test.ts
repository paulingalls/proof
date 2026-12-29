import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Postgres, waitFor } from './support/postgres';
import { directory, gated, launch, setup, task } from './support/work';

const postgres = new Postgres();
beforeAll(async () => {
  await postgres.start();
}, 180_000);
afterAll(async () => {
  await postgres.close();
});
async function fixture(offer: boolean, warm: boolean, lane?: string) {
  const control = directory();
  const has = (id: string) => existsSync(join(control, id));
  const release = (id: string) => writeFileSync(join(control, `release-${id}`), '');
  const f = await setup(
    postgres,
    {
      ...(warm ? { warm: task(gated(control, 'warm'), { needs: ['p'], lane: 'lane' }) } : {}),
      a: task(gated(control, 'a'), { needs: ['p'], lane: 'lane' }),
      ...(warm ? { b: task(gated(control, 'b'), { needs: ['p'], lane: 'lane' }) } : {}),
      sibling: task(`touch '${control}/sibling'`),
      local: task(gated(control, 'local'), { platforms: undefined }),
    },
    {
      lanes: { lane: 2 },
      providers: {
        p: {
          start: warm ? gated(control, 'p') : `echo hit >> '${control}/p'`,
          stop: 'true',
          'start-cores': 3,
          lane,
        },
      },
    },
  );
  expect(f.poster.cli(['plan'], f.env).code).toBe(0);
  await f.sql`INSERT INTO results (project, task, key, outcome, seconds, cpu_seconds, host, "commit", dirty, finished_at)
    VALUES ('work', 'local', 'history', 'green', 1, ${warm ? 1 : 2}, 'host', 'old', 0, ${new Date().toISOString()})`;
  const env = { ...f.workerEnv, PROOF_CPUS: warm ? '3' : '4' };
  if (!offer) expect(f.post().code).toBe(0);
  const runs: ReturnType<typeof launch>[] = [];
  const start = (offered = offer, other = false) => {
    const run = launch(
      offered ? f.poster : f.worker,
      offered
        ? [
            'run',
            '--offer',
            '--jobs',
            '4',
            '--tasks',
            ...(warm ? ['warm', 'a', 'b', 'sibling'] : ['a', 'sibling']),
          ]
        : ['work', '--once'],
      other ? { ...env, PROOF_STATE_DIR: directory() } : env,
    );
    runs.push(run);
    return run;
  };
  const blocker = () => {
    const run = launch(f.poster, ['run', '--tasks', 'local'], env);
    runs.push(run);
    return run;
  };
  const rows = async (): Promise<
    { task: string; claim_token: string | null; outcome: string | null }[]
  > => f.sql`SELECT task, claim_token, outcome FROM jobs ORDER BY task`;
  const wait = async (check: () => Promise<boolean>) => {
    try {
      await waitFor(check);
    } catch (error) {
      using db = new Database(join(env.PROOF_STATE_DIR, 'core-budget.db'));
      throw new Error(
        `${error}\n${JSON.stringify(await rows())}\n${JSON.stringify(db.query('SELECT * FROM claims').all())}\n${runs.map((r) => r.out() + r.err()).join('\n')}`,
      );
    }
  };
  return { ...f, has, release, start, blocker, rows, wait, control };
}
for (const offer of [false, true])
  for (const remote of [false, true]) {
    test(`cold provider stays movable: offer=${offer}, remote=${remote}`, async () => {
      const f = await fixture(offer, false);
      const blocker = f.blocker();
      await f.wait(async () => f.has('local'));
      const first = f.start();
      await f.wait(
        async () =>
          f.has('sibling') &&
          (first.out().includes('holding a') ||
            (await f.rows()).some((r) => r.task === 'a' && r.claim_token !== null) ||
            first.out().includes("holding provider 'p'")),
      );
      expect((await f.rows()).find((r) => r.task === 'a')?.claim_token).toBeNull();
      expect(first.out()).toContain('holding a; price 3.0 cores');
      expect(f.has('p')).toBe(false);
      const executor = remote ? f.start(false, true) : first;
      if (!remote) f.release('local');
      await f.wait(async () => f.has('a'));
      expect((await f.rows()).find((r) => r.task === 'a')?.claim_token).not.toBeNull();
      if (remote) expect(executor.out()).toContain("provider 'p' start ready");
      f.release('a');
      expect((await executor.done).code).toBe(0);
      f.release('local');
      expect((await blocker.done).code).toBe(0);
      expect((await first.done).code).toBe(0);
      expect(first.out()).not.toContain("holding provider 'p'");
      expect(readFileSync(join(f.control, 'p'), 'utf8')).toBe('hit\n');
      expect((await f.rows()).every((r) => r.outcome === 'green')).toBe(true);
    });
  }
for (const lane of [undefined, 'lane']) {
  test(`only an available warm provider slot avoids startup price: lane=${lane}`, async () => {
    const f = await fixture(false, true, lane);
    const worker = f.start();
    await f.wait(async () => f.has('p'));
    const blocker = f.blocker();
    await f.wait(async () => blocker.out().includes('holding local'));
    f.release('p');
    await f.wait(
      async () =>
        f.has('local') &&
        f.has('warm') &&
        (worker.out().includes('holding a') ||
          (await f.rows()).some((r) => r.task === 'a' && r.claim_token !== null)),
    );
    if (lane) {
      expect((await f.rows()).find((r) => r.task === 'a')?.claim_token).toBeNull();
      expect(readFileSync(join(f.control, 'p'), 'utf8')).toBe('hit\n');
    }
    if (lane) f.release('warm');
    await f.wait(
      async () =>
        f.has('a') &&
        (!lane ||
          worker.out().includes('holding b') ||
          (await f.rows()).some((r) => r.task === 'b' && r.claim_token !== null)),
    );
    expect((await f.rows()).find((r) => r.task === 'b')?.claim_token).toBeNull();
    f.release('a');
    await f.wait(async () => f.has('b'));
    expect(readFileSync(join(f.control, 'p'), 'utf8')).toBe('hit\n');
    f.release('warm');
    f.release('b');
    f.release('local');
    expect((await worker.done).code).toBe(0);
    expect((await blocker.done).code).toBe(0);
  });
}
