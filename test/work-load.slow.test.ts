import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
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

const lines = (text: string) => text.match(/work: no room; .*/g) ?? [];

for (const [claimed, idle, price, fitting] of [
  [1, 0.25, 5, 3],
  [10, 0.875, 7, 6],
] as const) {
  test(`measured CPU and claims share one budget; claimed=${claimed}`, async () => {
    const host = loaded();
    const f = await setup(
      postgres,
      Object.fromEntries(
        ['holder', 'a', 'b', 'own', 'other'].map((id) => [id, task(gated(host.control, id))]),
      ),
    );
    expect(f.poster.cli(['plan'], f.env).code).toBe(0);
    for (const [id, cores] of [
      ['holder', claimed],
      ['a', price],
      ['b', fitting],
      ['own', price],
      ['other', price],
    ] as const)
      await f.sql`INSERT INTO results (project, task, key, outcome, seconds, cpu_seconds, host, "commit", dirty, finished_at)
        VALUES ('work', ${id}, 'history', 'green', 1, ${cores}, 'host', 'old', 0, ${new Date().toISOString()})`;
    host.set(0, 0, idle);
    const env = { ...f.env, ...host.env };
    const has = (id: string) => existsSync(join(host.control, id));
    const release = (id: string) => writeFileSync(join(host.control, `release-${id}`), '');
    const holder = launch(f.poster, ['run', '--tasks', 'holder'], env);
    await waitFor(async () => has('holder'));
    if (claimed === 1) {
      host.set(0);
      expect(f.post('--tasks', 'own', 'other').code).toBe(0);
      await f.sql`UPDATE jobs SET poster_host = 'elsewhere' WHERE task = 'other'`;
      const worker = launch(f.worker, ['work', '--once'], env);
      await waitFor(async () => worker.out().includes('core budget: holding'));
      expect(worker.out()).toContain('measured busy 16.0 on 16 CPUs');
      expect(worker.out()).not.toMatch(/behind \d+ earlier runs/);
      expect(has('own') || has('other')).toBe(false);
      expect(await f.sql`SELECT claim_token FROM jobs`).toEqual([
        { claim_token: null },
        { claim_token: null },
      ]);
      // Runnable threads need not be using the CPU.
      host.set(9, 0, 0.9);
      await waitFor(async () => has('own') && has('other'));
      for (const id of ['own', 'other']) release(id);
      expect((await worker.done).code).toBe(0);
      host.set(0, 0, idle);
    }
    const run = launch(f.poster, ['run', '--tasks', 'a', 'b'], env);
    await waitFor(async () => has('b') && run.out().includes('core budget: holding a'), 20);
    expect(has('a')).toBe(false);
    expect(run.out()).toContain(
      `claimed ${claimed.toFixed(1)} of 16 cores; measured busy ${((1 - idle) * 16).toFixed(1)} on 16 CPUs`,
    );
    release('b');
    release('holder');
    await waitFor(async () => has('a'));
    release('a');
    expect((await holder.done).code).toBe(0);
    expect((await run.done).code).toBe(0);
  });
}

test('young claims count only the part the CPU window has not seen', async () => {
  const host = loaded();
  const ids = ['a', 'b', 'c', 'd', 'e'];
  const f = await setup(
    postgres,
    Object.fromEntries(ids.map((id) => [id, task(gated(host.control, id, 'all'))])),
  );
  expect(f.poster.cli(['plan'], f.env).code).toBe(0);
  for (const id of ids)
    await f.sql`INSERT INTO results (project, task, key, outcome, seconds, cpu_seconds, host, "commit", dirty, finished_at)
      VALUES ('work', ${id}, 'history', 'green', 1, 3, 'host', 'old', 0, ${new Date().toISOString()})`;
  const at = Date.now();
  let minutes = 0;
  // 9.6 cores busy: at exactly 16 of 16, rounding refuses a run now and then.
  const set = (step: number, idle = 0.4) => {
    minutes = step;
    host.set(0, minutes, idle, at);
  };
  set(0);
  const env = { ...f.env, ...host.env };
  const runs = ids.slice(0, 3).map((id) => launch(f.poster, ['run', '--tasks', id], env));
  const has = (id: string) => existsSync(join(host.control, id));
  const started = () => ids.filter(has).length;
  const settled = async (phase: string, check: () => boolean) => {
    try {
      await waitFor(async () => check());
    } catch (error) {
      using ledger = new Database(join(f.env.PROOF_STATE_DIR, 'core-budget.db'));
      ledger.exec('PRAGMA busy_timeout = 5000');
      const rows = ledger.query('SELECT task, price, claimed_at FROM claims').all();
      throw new Error(
        `${error}\n${phase}: started ${started()} at ${at + minutes * 60_000}; ${JSON.stringify(rows)}\n${runs.map((run) => `${run.child.exitCode} ${run.out()}${run.err()}`).join('\n')}`,
      );
    }
  };
  await settled('instant burst', () =>
    runs.every((run, i) => has(ids[i] as string) || run.out().includes('holding')),
  );
  expect(started()).toBe(2);
  expect(runs.find((run) => run.out().includes('holding'))?.out()).toContain('young claims 6.0');
  set(0.1);
  await settled('six seconds: unseen portion admits third', () => started() === 3);
  const d = launch(f.poster, ['run', '--tasks', 'd'], env);
  runs.push(d);
  await settled('six seconds: fourth held', () => has('d') || d.out().includes('holding'));
  expect(has('d')).toBe(false);
  expect(d.out()).toContain('young claims 5.4');
  set(11);
  await settled('expired: fourth admitted', () => has('d'));
  set(12, 0.0625);
  const e = launch(f.poster, ['run', '--tasks', 'e'], env);
  runs.push(e);
  await settled('expired: busy host holds fifth', () => has('e') || e.out().includes('holding'));
  expect(has('e')).toBe(false);
  expect(e.out()).toContain('claimed 12.0 of 16 cores; measured busy 15.0 on 16 CPUs');
  expect(e.out()).not.toContain('young claims');
  writeFileSync(join(host.control, 'release-all'), '');
  set(12, 1);
  await settled('released: fifth admitted', () => has('e'));
  for (const run of runs) expect((await run.done).code).toBe(0);
});

test('an overloaded host still starts one task when none runs there', async () => {
  const host = loaded();
  const f = await setup(postgres, { a: task(), b: task() });
  expect(f.poster.cli(['plan'], f.env).code).toBe(0);
  for (const id of ['a', 'b'])
    await f.sql`INSERT INTO results (project, task, key, outcome, seconds, cpu_seconds, host, "commit", dirty, finished_at)
      VALUES ('work', ${id}, 'history', 'green', 1, 5, 'host', 'old', 0, ${new Date().toISOString()})`;
  expect(f.post().code).toBe(0);
  host.set(0, 0, 0.25);
  const worked = await launch(f.worker, ['work', '--once'], { ...f.workerEnv, ...host.env }).done;
  expect(worked.code, worked.err).toBe(0);
  expect(worked.out.match(/finished job/g)).toHaveLength(2);
});

test('what an overloaded offer cannot start goes to a host with room', async () => {
  const host = loaded();
  const f = await setup(postgres, {
    a: task(gated(host.control, 'a', 'all')),
    b: task(gated(host.control, 'b', 'all')),
  });
  host.set(0);
  f.poster.git('push', 'origin', 'HEAD:refs/heads/posted');
  const offered = launch(f.poster, ['run', '--offer'], { ...f.env, ...host.env });
  await waitFor(async () => offered.out().includes('core budget: holding'));
  const helper = launch(f.worker, ['work', '--once'], f.workerEnv);
  await waitFor(async () => ['a', 'b'].every((id) => existsSync(join(host.control, id))));
  writeFileSync(join(host.control, 'release-all'), '');
  expect((await helper.done).out.match(/finished job/g)).toHaveLength(1);
  const result = await offered.done;
  expect(result.code, result.err).toBe(0);
  expect(result.out).toContain('summary: green 2');
});

test('a worker says why its host is overloaded', async () => {
  const host = loaded();
  const f = await setup(postgres, { a: task() });
  host.set(0);
  const worker = launch(f.worker, ['work'], {
    ...f.workerEnv,
    ...host.env,
    FAST_CLOCK_MS: '20000',
  });
  const published = async () => (await f.sql`SELECT no_room FROM workers`)[0]?.no_room;
  await waitFor(async () => worker.out().includes('waiting for jobs'));
  await waitFor(
    async () => (await published()) === 'claimed 0.0 of 16 cores; measured busy 16.0 on 16 CPUs',
  );
  expect(f.poster.cli(['doctor'], f.env).out).toContain(
    'no room: claimed 0.0 of 16 cores; measured busy 16.0 on 16 CPUs',
  );
  host.set(1, 0, 0.9);
  await waitFor(async () => (await published()) === null);
});

test('a worker takes nothing, its own host’s jobs included, while another run’s solo task runs', async () => {
  const control = directory();
  const f = await setup(postgres, {
    first: task(gated(control, 'first'), { lane: 'solo', platforms: undefined }),
    second: task(gated(control, 'second'), { lane: 'solo', platforms: undefined }),
    a: task(`echo hit >> '${control}/a'`),
  });
  const env = { ...f.env, PROOF_STATE_DIR: f.workerEnv.PROOF_STATE_DIR };
  const run = launch(f.poster, ['run', '--tasks', 'first', 'second'], env);
  await waitFor(async () => existsSync(join(control, 'first')));
  expect(f.post('--tasks', 'a').code).toBe(0);
  const worker = launch(f.worker, ['work'], f.workerEnv);
  await waitFor(async () => lines(worker.out()).length === 1);
  expect(lines(worker.out())).toEqual(['work: no room; a solo task is running on this host']);
  writeFileSync(join(control, 'release-first'), '');
  await waitFor(async () => existsSync(join(control, 'second')));
  await Bun.sleep(700);
  expect(existsSync(join(control, 'a'))).toBe(false);
  writeFileSync(join(control, 'release-second'), '');
  await waitFor(async () => existsSync(join(control, 'a')));
  expect((await run.done).code).toBe(0);
});

test('the removed maximum is ignored by the worker', async () => {
  const f = await setup(postgres);
  expect(f.post().code).toBe(0);
  const result = f.worker.cli(['work', '--once'], { ...f.workerEnv, PROOF_MAX_LOAD: '0' });
  expect(result.code, result.err).toBe(0);
  expect(result.out).toContain('finished job');
});

test('an explicit CPU budget disables measurement and overloaded ordering', async () => {
  const host = loaded();
  host.set(9);
  const f = await setup(postgres, {
    a: task(gated(host.control, 'a', 'all')),
    b: task(gated(host.control, 'b', 'all')),
  });
  const run = launch(f.poster, ['run'], { ...f.env, ...host.env, PROOF_CPUS: '2' });
  await waitFor(async () => ['a', 'b'].every((id) => existsSync(join(host.control, id))));
  expect(run.out()).not.toContain('overloaded host');
  writeFileSync(join(host.control, 'release-all'), '');
  expect((await run.done).code).toBe(0);
});
