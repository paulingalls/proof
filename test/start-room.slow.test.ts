import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Postgres, waitFor } from './support/postgres';
import { directory, gated, launch, loaded, setup, task } from './support/work';

const postgres = new Postgres();
beforeAll(async () => {
  await postgres.start();
}, 180_000);
afterAll(async () => {
  await postgres.close();
});
async function fixture(offer: boolean, warm: boolean, lane?: string, extra = {}, aged = false) {
  const control = directory();
  const siblings = aged ? ['s1', 's2', 's3', 's4', 's5'] : ['sibling'];
  const preload = join(control, 'clock.ts');
  writeFileSync(
    preload,
    `import { existsSync } from 'node:fs';
import { Providers } from ${JSON.stringify(new URL('../src/providers.ts', import.meta.url).pathname)};
// Deciding a real task hashes its inputs, so other passes run between its claim and its start.
const start = Providers.prototype.start;
Providers.prototype.start = async function (...args) { await Bun.sleep(500); const up = await start.apply(this, args); await Bun.sleep(500); return up; };
const now = performance.now.bind(performance); performance.now = () => now() + (existsSync('${control}/aged') ? 60_000 : 0);`,
  );
  const has = (id: string) => existsSync(join(control, id));
  const release = (id: string) => writeFileSync(join(control, `release-${id}`), '');
  const f = await setup(
    postgres,
    {
      ...(warm ? { warm: task(gated(control, 'warm'), { needs: ['p'], lane: 'lane' }) } : {}),
      a: task(`echo a >> '${control}/order'; ${gated(control, 'a')}`, {
        needs: ['p'],
        lane: 'lane',
        ...extra,
      }),
      ...(warm ? { b: task(gated(control, 'b'), { needs: ['p'], lane: 'lane' }) } : {}),
      ...(warm
        ? {}
        : Object.fromEntries(
            siblings.map((id) => [
              id,
              task(
                aged
                  ? `echo ${id} >> '${control}/order'; ${gated(control, id)}`
                  : `echo hit >> '${control}/${id}'`,
                id === 's1' ? extra : {},
              ),
            ]),
          )),
      local: task(gated(control, 'local'), { platforms: undefined }),
    },
    {
      lanes: { lane: 2 },
      providers: {
        p: {
          start: warm
            ? gated(control, 'p')
            : `echo p >> '${control}/order'; echo hit >> '${control}/p'`,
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
  if (aged)
    for (const id of ['a', ...siblings])
      await f.sql`INSERT INTO results (project, task, key, outcome, seconds, cpu_seconds, host, "commit", dirty, finished_at)
        VALUES ('work', ${id}, 'history', 'green', ${id === 'a' ? 10 : 1}, ${id === 'a' ? 10 : 1}, 'host', 'old', 0, ${new Date().toISOString()})`;
  const env = { ...f.workerEnv, PROOF_CPUS: warm ? '3' : '4' };
  if (!offer) expect(f.post().code).toBe(0);
  const runs: ReturnType<typeof launch>[] = [];
  const start = (offered = offer, other = false, more = {}) => {
    const run = launch(
      offered ? f.poster : f.worker,
      offered
        ? [
            'run',
            '--offer',
            '--jobs',
            '4',
            '--tasks',
            ...(warm ? ['warm', 'a', 'b'] : ['a', ...siblings]),
          ]
        : ['work', '--once'],
      { ...env, ...(other ? { PROOF_STATE_DIR: directory() } : {}), ...more },
      preload,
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
  const report = async () => {
    using db = new Database(join(env.PROOF_STATE_DIR, 'core-budget.db'));
    db.exec('PRAGMA busy_timeout = 5000');
    return `aged=${has('aged')}; order=${has('order') ? readFileSync(join(control, 'order'), 'utf8') : ''}\n${JSON.stringify(await rows())}\n${JSON.stringify(db.query('SELECT * FROM claims').all())}\n${runs.map((r) => r.out() + r.err()).join('\n')}`;
  };
  const wait = async (check: () => Promise<boolean>) => {
    try {
      await waitFor(check);
    } catch (error) {
      throw new Error(`${error}\n${await report()}`);
    }
  };
  return { ...f, has, release, start, blocker, rows, wait, report, control };
}
for (const offer of [false, true])
  for (const mode of ['local', 'remote', 'memory', 'container']) {
    test(`aged cold provider makes room: offer=${offer}, mode=${mode}`, async () => {
      const short = mode === 'memory' || mode === 'container';
      const extra = mode === 'container' ? { 'container-gb': 1 } : {};
      const f = await fixture(offer, false, undefined, extra, true);
      const siblings = ['s1', 's2', 's3', 's4', 's5'];
      if (mode === 'memory')
        for (const [id, gb] of [['a', 7], ...siblings.map((id) => [id, 1]), ['local', 1]])
          await f.sql`INSERT INTO results (project, task, key, outcome, seconds, cpu_seconds, peak_gb, host, "commit", dirty, finished_at)
            VALUES ('work', ${id}, 'memory', 'green', ${id === 'a' ? 10 : 1}, ${id === 'a' ? 10 : id === 'local' ? 2 : 1}, ${gb}, 'host', 'old', 0, ${new Date().toISOString()})`;
      const blocker = f.blocker();
      try {
        await f.wait(async () => f.has('local'));
        const first = f.start(offer, false, { PROOF_MEMORY_GB: '8', PROOF_CONTAINER_GB: '1' });
        await f.wait(
          async () =>
            siblings.filter(f.has).length === 2 && first.out().includes('core budget: holding'),
        );
        expect((await f.rows()).find((r) => r.task === 'a')?.claim_token).toBeNull();
        if (mode !== 'memory') expect(first.out()).toContain('holding a; price 3.0 cores');
        expect(f.has('p')).toBe(false);
        writeFileSync(join(f.control, 'aged'), '');
        // Let dispatch see the aged refusal before room changes.
        await Bun.sleep(500);
        f.release('local');
        expect((await blocker.done).code).toBe(0);
        if (short) {
          await f.wait(async () => siblings.filter(f.has).length > 2);
        } else {
          await Bun.sleep(500);
          expect(siblings.filter(f.has), await f.report()).toHaveLength(2);
        }
        const executor = mode === 'remote' ? f.start(false, true, { PROOF_CPUS: '1' }) : first;
        if (mode !== 'remote') {
          // Without the hold, more siblings start as these end: a short job waits for them all.
          for (const id of short ? siblings : siblings.filter(f.has).slice(0, 1)) f.release(id);
        }
        await f.wait(
          async () => f.has('p') || (mode === 'local' && siblings.filter(f.has).length > 2),
        );
        if (mode === 'local')
          expect(
            readFileSync(join(f.control, 'order'), 'utf8').trim().split('\n').slice(0, 3),
            await f.report(),
          ).toContain('p');
        await f.wait(async () => f.has('a'));
        if (mode === 'remote') {
          await f.wait(async () => siblings.filter(f.has).length > 2);
          expect(executor.out()).toContain("provider 'p' start ready");
        }
        f.release('a');
        for (const id of siblings) f.release(id);
        expect((await executor.done).code).toBe(0);
        expect((await first.done).code).toBe(0);
        expect(first.out()).not.toContain("holding provider 'p'");
        expect(readFileSync(join(f.control, 'p'), 'utf8')).toBe('hit\n');
        expect((await f.rows()).every((r) => r.outcome === 'green')).toBe(true);
      } finally {
        for (const id of ['local', 'a', ...siblings]) f.release(id);
      }
    });
  }
for (const lane of [undefined, 'lane']) {
  test(`only an available warm provider slot avoids startup price: lane=${lane}`, async () => {
    const f = await fixture(false, true, lane);
    const worker = f.start();
    await f.wait(async () => f.has('p'));
    const blocker = f.blocker();
    await f.wait(
      async () =>
        blocker.out().includes('holding local') && (!lane || worker.out().includes('holding a')),
    );
    // While slot 0 starts, `a` is refused at any price: only a later refusal shows the slot rule.
    let seen = worker.out().length;
    f.release('p');
    await f.wait(
      async () =>
        f.has('local') &&
        f.has('warm') &&
        (/holding a; price 3\.0 cores; claimed [012]\./.test(worker.out().slice(seen)) ||
          (await f.rows()).some((r) => r.task === 'a' && r.claim_token !== null)),
    );
    if (lane) {
      expect((await f.rows()).find((r) => r.task === 'a')?.claim_token).toBeNull();
      expect(readFileSync(join(f.control, 'p'), 'utf8')).toBe('hit\n');
    }
    seen = worker.out().length;
    if (lane) f.release('warm');
    await f.wait(
      async () =>
        f.has('a') &&
        (!lane ||
          worker.out().slice(seen).includes('holding b') ||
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
test('a task whose provider is up goes before a start in a cold slot', async () => {
  const f = await fixture(false, true, 'lane');
  const worker = f.start();
  const claimed = async () =>
    (await f.rows()).some((r) => r.task !== 'warm' && r.claim_token !== null);
  await f.wait(async () => f.has('p'));
  // Nothing else runs, so a cold slot's start fits until the warm task asks for its cores.
  f.release('p');
  await f.wait(async () => f.has('warm') || (await claimed()));
  expect(await claimed(), await f.report()).toBe(false);
  for (const id of ['warm', 'a', 'b']) f.release(id);
  expect((await worker.done).code).toBe(0);
});
test('an overloaded host asks for start room before it reserves container memory', async () => {
  const f = await fixture(false, false, undefined, { 'container-gb': 1 });
  const load = loaded(undefined, 4);
  load.set(9);
  const blocker = f.blocker();
  await f.wait(async () => f.has('local'));
  const worker = f.start(false, false, { ...load.env, PROOF_CONTAINER_GB: '10' });
  await f.wait(async () => worker.out().includes('holding a'));
  expect(worker.out()).toContain('holding a; price 3.0 cores');
  load.set(0, 0, 1);
  f.release('local');
  await f.wait(async () => f.has('a'));
  f.release('a');
  expect((await worker.done).code).toBe(0);
  expect((await blocker.done).code).toBe(0);
});
test('a worker held only by start room takes another commit that fits', async () => {
  const f = await fixture(false, false);
  const blocker = f.blocker();
  await f.wait(async () => f.has('local'));
  const worker = f.start();
  await f.wait(async () => f.has('sibling') && worker.out().includes('holding a'));
  f.poster.commit({ input: 'new' });
  expect(f.post('--tasks', 'sibling').code).toBe(0);
  await f.wait(async () => readFileSync(join(f.control, 'sibling'), 'utf8') === 'hit\nhit\n');
  expect((await f.rows()).find((r) => r.task === 'a')?.claim_token).toBeNull();
  expect(f.has('p')).toBe(false);
  f.release('local');
  await f.wait(async () => f.has('a'));
  f.release('a');
  expect((await worker.done).code).toBe(0);
  expect((await blocker.done).code).toBe(0);
});
