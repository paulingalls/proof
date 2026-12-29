import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Provider, Task } from '../src/declarations';
import { cleanupGroup, command, launch, share } from './support/budget';
import { fixture, stop, task, until } from './support/jobs';
import { Postgres, waitFor } from './support/postgres';
import { waitFile } from './support/wait-file';
import {
  directory,
  gated,
  launch as launchWork,
  loaded,
  task as posted,
  setup,
} from './support/work';

type Run = ReturnType<typeof launch>;
type Fixture = ReturnType<typeof fixture>;

const provider = (gb: number, start = 'true', stopped = 'true') =>
  ({ start, stop: stopped, 'container-gb': gb }) as Provider;
const own = (run: string, gb: number, needs: string[] = []) =>
  ({ ...task(run, needs), 'container-gb': gb }) as Task;
/** Both fixtures on one host with eight cores and 10 GB for containers. */
function host(a: Fixture, b: Fixture) {
  share(a, b, '8');
  Object.assign(a.env, { PROOF_CPUS: '8', PROOF_CONTAINER_GB: '10' });
  Object.assign(b.env, { PROOF_CPUS: '8', PROOF_CONTAINER_GB: '10' });
}
async function finish(f: Fixture, run: Run | undefined, ...ids: string[]) {
  for (const id of ids) f.mark(`release-${id}`);
  // A killed child has a signal and never an exit code, which `stop` waits for.
  if (run && run.child.signalCode === null) await stop(run.child);
}

test('a run waits, before its first provider, until another run’s containers have stopped', async () => {
  const tasks = {
    a: own(command('a'), 1, ['p']),
    last: own(command('last'), 1, ['q']),
    tail: task(command('tail')),
  };
  const a = fixture(tasks);
  const up = join(a.directory(), 'up');
  const only = provider(
    3,
    `mkdir '${up}'`,
    `touch '${up}/stopping'; ${waitFile(up, 'release-stop', 0.05)}; rm '${up}/stopping' '${up}/release-stop'; rmdir '${up}'`,
  );
  a.repo.commit({
    'proof.yaml': JSON.stringify({
      version: 1,
      project: 'jobs',
      providers: {
        p: only,
        q: provider(3, 'true', `${command('stopping-last')}; touch scratch/stopped-last`),
      },
      tasks,
    }),
  });
  const b = fixture(
    { b: task(command('b'), ['p']), free: task(command('free')) },
    { p: provider(6, `mkdir '${up}'`, `rmdir '${up}'`) },
  );
  host(a, b);
  const first = launch(a, a.env, '--jobs', '3', '--priority', 'background');
  let second: Run | undefined;
  try {
    await until(() => a.has('a') && a.has('last') && a.has('tail'));
    second = launch(b, b.env, '--jobs', '2');
    await until(() => b.has('free') && Boolean(second?.text().includes('container memory:')));
    expect(second.text()).toContain(
      `container memory: holding b; needs 6.0 of 10.0 GB; reserved: jobs pid ${first.child.pid} 8.0 GB\n`,
    );
    await Bun.sleep(700);
    expect(b.has('b')).toBe(false);
    a.mark('release-a');
    await until(() => existsSync(join(up, 'stopping')));
    a.mark('release-last');
    await until(() => a.has('stopping-last'));
    using ledger = new Database(join(a.env.PROOF_STATE_DIR, 'container-memory.db'));
    ledger.exec('PRAGMA busy_timeout = 5000');
    expect(
      ledger.query('SELECT gb FROM reservations WHERE owner = ?').get(first.child.pid),
    ).toEqual({ gb: 8 });
    writeFileSync(join(up, 'release-stop'), '');
    await until(() => !existsSync(up));
    // Time for a wrong early release to reach the ledger.
    await Bun.sleep(300);
    expect(
      ledger.query('SELECT gb FROM reservations WHERE owner = ?').get(first.child.pid),
    ).toEqual({ gb: 8 });
    expect(b.has('b')).toBe(false);
    a.mark('release-stopping-last');
    await until(() => a.has('stopped-last'));
    // The share comes back when the provider stops, while the first run still has work.
    await until(() => b.has('b'));
    expect(
      ledger.query('SELECT gb FROM reservations WHERE owner = ?').get(first.child.pid),
    ).toBeNull();
    expect(a.has('release-tail')).toBe(false);
    a.mark('release-tail');
    b.mark('release-b');
    b.mark('release-free');
    await first.green();
    await second.green();
  } finally {
    if (existsSync(up)) writeFileSync(join(up, 'release-stop'), '');
    await finish(a, first, 'a', 'last', 'tail', 'stopping-last');
    await finish(b, second, 'b', 'free');
  }
});

test('normal container reservations pass waiting background runs', async () => {
  const a = fixture({ a: own(command('a'), 6) });
  const b = fixture({ b: own(command('b'), 6) });
  const c = fixture({ c: own(command('c'), 6) });
  host(a, b);
  share(a, c, '8', 'third');
  Object.assign(c.env, { PROOF_CPUS: '8', PROOF_CONTAINER_GB: '10' });
  const first = launch(a, a.env);
  let second: Run | undefined;
  let normal: Run | undefined;
  try {
    await until(() => a.has('a'));
    second = launch(b, b.env, '--priority', 'background');
    await until(() => Boolean(second?.text().includes('container memory: holding b')));
    normal = launch(c, c.env);
    await until(() => Boolean(normal?.text().includes('container memory: holding c')));
    a.mark('release-a');
    await until(() => b.has('b') || c.has('c'));
    expect(c.has('c')).toBe(true);
    expect(b.has('b')).toBe(false);
    expect(second.text()).toContain('behind normal work');
    c.mark('release-c');
    await until(() => b.has('b'));
    b.mark('release-b');
    await Promise.all([first.green(), second.green(), normal.green()]);
  } finally {
    await finish(a, first, 'a');
    await finish(b, second, 'b');
    await finish(c, normal, 'c');
  }
});

test('a background container waiter keeps its age across retries and joins the normal line', async () => {
  const a = fixture({ a: own(command('a'), 6) });
  const b = fixture({ b: own(command('b'), 6) });
  const c = fixture({ c: own(command('c'), 6) });
  host(a, b);
  share(a, c, '8', 'third');
  Object.assign(c.env, { PROOF_CPUS: '8', PROOF_CONTAINER_GB: '10' });
  const first = launch(a, a.env);
  let second: Run | undefined;
  let normal: Run | undefined;
  try {
    await until(() => a.has('a'));
    second = launch(b, b.env, '--priority', 'background');
    await until(() => Boolean(second?.text().includes('container memory: holding b')));
    using db = new Database(join(a.env.PROOF_STATE_DIR, 'container-memory.db'));
    db.exec('PRAGMA busy_timeout = 5000');
    const count = (table: string) => db.query(`SELECT * FROM ${table} WHERE held = 0`).all().length;
    expect(db.query('SELECT * FROM background_reservations').all()).toHaveLength(1);
    db.query('UPDATE background_reservations SET asked = ?').run(Date.now() - 597_000);
    expect(count('reservations')).toBe(0);
    await until(() => count('reservations') === 1);
    expect(db.query('SELECT * FROM background_reservations').all()).toHaveLength(0);
    normal = launch(c, c.env);
    await until(() => Boolean(normal?.text().includes('container memory: holding c')));
    a.mark('release-a');
    await until(() => b.has('b') || c.has('c'));
    expect(b.has('b')).toBe(true);
    expect(c.has('c')).toBe(false);
    b.mark('release-b');
    await until(() => c.has('c'));
    c.mark('release-c');
    await Promise.all([first.green(), second.green(), normal.green()]);
  } finally {
    await finish(a, first, 'a');
    await finish(b, second, 'b');
    await finish(c, normal, 'c');
  }
});

test('runs that each need two providers never hold half of them', async () => {
  const providers = { p: provider(4), q: provider(4) };
  const f = () =>
    fixture({ one: task('sleep 0.3', ['p']), two: task('sleep 0.3', ['q']) }, providers);
  const [a, b] = [f(), f()];
  host(a, b);
  const runs = [launch(a, a.env, '--jobs', '1'), launch(b, b.env, '--jobs', '1')];
  try {
    const out = await Promise.all(runs.map((run) => run.green()));
    expect(out.join('').match(/needs 8.0 of 10.0 GB/g)).toHaveLength(1);
  } finally {
    for (const run of runs) await stop(run.child);
  }
});

test('a run larger than the limit runs alone, first come first served', async () => {
  const a = fixture(
    { big: own(`echo $$ > scratch/pid; ${command('big')}`, 7, ['p']) },
    { p: provider(7) },
  );
  const b = fixture({ small: own(command('small'), 1) });
  host(a, b);
  const first = launch(a, a.env);
  let second: Run | undefined;
  try {
    await until(() => a.has('big'));
    second = launch(b, b.env);
    await until(() => Boolean(second?.text().includes('needs 1.0 of 10.0 GB')));
    expect(second.text()).toContain(`jobs pid ${first.child.pid} 10.0 GB`);
    expect(b.has('small')).toBe(false);
    first.child.kill('SIGKILL');
    // A dead run holds nothing.
    await until(() => b.has('small'));
    b.mark('release-small');
    await second.green();
  } finally {
    await finish(a, first, 'big');
    // The killed run's task outlives it.
    if (a.has('pid')) cleanupGroup(Number(a.read('pid')));
    await finish(b, second, 'small');
  }
});

test('one run’s own container tasks take turns when they do not fit together', async () => {
  const f = fixture({ a: own(command('a'), 6), b: own(command('b'), 6) });
  Object.assign(f.env, { PROOF_CPUS: '8', PROOF_CONTAINER_GB: '10' });
  const run = launch(f, f.env, '--jobs', '2');
  try {
    await until(() => f.has('a') || f.has('b'));
    await Bun.sleep(700);
    expect(f.has('a') && f.has('b')).toBe(false);
    f.mark('release-a');
    f.mark('release-b');
    await run.green();
  } finally {
    await finish(f, run, 'a', 'b');
  }
});

test('container-gb changes no key and refuses anything but a positive number', () => {
  const f = fixture({ a: task('true', ['p']) }, { p: { start: 'true' } });
  Object.assign(f.env, { PROOF_CONTAINER_GB: '10' });
  expect(f.run().code).toBe(0);
  const declare = (gb: unknown, where: 'a' | 'p') => {
    const doc = JSON.parse(readFileSync(join(f.repo.path, 'proof.yaml'), 'utf8'));
    (where === 'a' ? doc.tasks.a : doc.providers.p)['container-gb'] = gb;
    f.repo.commit({ 'proof.yaml': JSON.stringify(doc) });
  };
  declare(1.5, 'a');
  declare(2, 'p');
  expect(f.repo.cli(['plan'], f.env).out).toContain('PROVEN a');
  for (const where of ['a', 'p'] as const) {
    for (const bad of [0, -1, '3']) {
      declare(bad, where);
      const refused = f.repo.cli(['plan'], f.env);
      expect(refused.code).toBe(2);
      expect(refused.err).toMatch(
        new RegExp(`'${where}'.*container-gb: expected a positive finite number`),
      );
    }
    declare(1, where);
  }
});

const postgres = new Postgres();
beforeAll(async () => {
  await postgres.start();
}, 180_000);
afterAll(async () => {
  await postgres.close();
});

test('a worker leaves a job whose containers do not fit and takes one that does', async () => {
  const control = directory();
  const f = await setup(postgres, {
    big: posted(gated(control, 'big'), { 'container-gb': 8 }),
    small: posted(gated(control, 'small'), { 'container-gb': 2 }),
  });
  expect(f.post('--priority', 'background').code).toBe(0);
  const holder = fixture({ held: own(command('held'), 6) });
  const env = { ...f.workerEnv, PROOF_CPUS: '8', PROOF_CONTAINER_GB: '10' };
  Object.assign(holder.env, {
    PROOF_STATE_DIR: env.PROOF_STATE_DIR,
    PROOF_CPUS: '8',
    PROOF_CONTAINER_GB: '10',
  });
  const running = launch(holder, holder.env);
  try {
    await until(() => holder.has('held'));
    const worker = launchWork(f.worker, ['work', '--once'], env);
    await waitFor(async () => existsSync(join(control, 'small')));
    await Bun.sleep(700);
    expect(await f.sql`SELECT claim_token IS NULL AS open FROM jobs WHERE task = 'big'`).toEqual([
      { open: true },
    ]);
    writeFileSync(join(control, 'release-small'), '');
    holder.mark('release-held');
    await waitFor(async () => existsSync(join(control, 'big')));
    writeFileSync(join(control, 'release-big'), '');
    expect((await worker.done).code).toBe(0);
    expect(worker.out()).not.toContain('; priority');
    await running.green();
  } finally {
    writeFileSync(join(control, 'release-small'), '');
    writeFileSync(join(control, 'release-big'), '');
    await finish(holder, running, 'held');
  }
});

test('a worker on an overloaded host, or without Docker, holds no memory from a run', async () => {
  const load = loaded();
  const bin = directory();
  writeFileSync(join(bin, 'docker'), '#!/bin/sh\necho stopped >&2; exit 1\n', { mode: 0o755 });
  const f = await setup(postgres, { job: posted('true', { 'container-gb': 20 }) });
  expect(f.post().code).toBe(0);
  await f.sql`UPDATE jobs SET poster_host = 'elsewhere'`;
  load.set(9);
  // An overloaded host may start one task, so another must be running.
  const other = fixture({ held: task(command('held')) });
  other.env.PROOF_STATE_DIR = f.workerEnv.PROOF_STATE_DIR;
  const running = launch(other, other.env);
  await until(() => other.has('held'));
  const env = { ...f.workerEnv, PROOF_CPUS: '8', PROOF_CONTAINER_GB: '10' };
  const busy = launchWork(f.worker, ['work'], { ...env, ...load.env });
  await waitFor(async () => busy.out().includes('core budget: holding job'));
  // The ledger exists only once something has reserved.
  await Bun.sleep(700);
  expect(existsSync(join(env.PROOF_STATE_DIR, 'container-memory.db'))).toBe(false);
  busy.child.kill('SIGTERM');
  await busy.done;
  other.mark('release-held');
  await running.green();
  if (process.platform === 'linux') return;
  const stopped = launchWork(f.worker, ['work'], {
    ...env,
    PROOF_CONTAINER_GB: undefined,
    PATH: `${bin}:${process.env.PATH}`,
  });
  await waitFor(async () => stopped.out().includes('container memory: leaving job;'));
  await Bun.sleep(500);
  expect(stopped.child.exitCode).toBeNull();
  expect(stopped.out().match(/leaving job/g)).toHaveLength(1);
  expect(await f.sql`SELECT claim_host FROM jobs`).toEqual([{ claim_host: null }]);
});

test('on an overloaded host a run with containers keeps its place in line', async () => {
  const load = loaded();
  load.set(9);
  const first = fixture({ held: task(command('held')) });
  const second = fixture({ mine: own(command('mine'), 1) });
  const third = fixture({ later: task(command('later')) });
  for (const f of [first, second, third])
    Object.assign(f.env, load.env, {
      PROOF_STATE_DIR: first.env.PROOF_STATE_DIR,
      PROOF_CONTAINER_GB: '10',
    });
  const runs = [launch(first, first.env)];
  try {
    await until(() => first.has('held'));
    for (const f of [second, third]) {
      const run = launch(f, f.env);
      runs.push(run);
      await until(() => run.text().includes('core budget: holding'));
    }
    first.mark('release-held');
    await until(() => second.has('mine') || third.has('later'));
    expect([second.has('mine'), third.has('later')]).toEqual([true, false]);
    second.mark('release-mine');
    await until(() => third.has('later'));
    third.mark('release-later');
    for (const run of runs) await run.green();
  } finally {
    first.mark('release-held');
    second.mark('release-mine');
    third.mark('release-later');
    for (const run of runs) await stop(run.child);
  }
});

async function retainedWorker(gb: number, load: ReturnType<typeof loaded>, gateStop = false) {
  const control = directory();
  const f = await setup(
    postgres,
    {
      seed: posted(gated(control, 'seed'), { needs: ['p'], lane: 'one' }),
      sibling: posted(gated(control, 'sibling'), { needs: ['p'], 'container-gb': 4, lane: 'one' }),
      dependent: posted(gated(control, 'dependent'), { 'container-gb': gb, lane: 'one' }),
      holder: posted(gated(control, 'holder'), {
        platforms: undefined,
        ...(gateStop ? { 'container-gb': 2 } : {}),
      }),
    },
    {
      lanes: { one: 1 },
      providers: {
        p: provider(
          3,
          `echo hit >> '${control}/provider'`,
          `${gateStop ? gated(control, 'stopping', 'stop') : 'true'}; touch '${control}/stopped'`,
        ),
      },
    },
  );
  expect(f.post('--tasks', 'seed', 'sibling', 'dependent').code).toBe(0);
  const env = {
    ...f.workerEnv,
    ...load.env,
    PROOF_CPUS: gateStop ? '8' : undefined,
    PROOF_CONTAINER_GB: '8',
  };
  const has = (id: string) => existsSync(join(control, id));
  const release = (id: string) => writeFileSync(join(control, `release-${id}`), '');
  const holder = launchWork(f.poster, ['run', '--tasks', 'holder'], env);
  await waitFor(async () => has('holder'));
  const worker = launchWork(f.worker, ['work', '--once'], env);
  await waitFor(async () => has('seed'));
  const ledger = new Database(join(env.PROOF_STATE_DIR, 'container-memory.db'));
  ledger.exec('PRAGMA busy_timeout = 5000');
  const rows = () =>
    ledger.query<{ gb: number; held: number }, []>('SELECT * FROM reservations').all();
  const until = async (check: () => boolean) => {
    try {
      await waitFor(async () => check());
    } catch (error) {
      throw new Error(
        `${error}\n${worker.out()}\n${worker.err()}\njobs: ${JSON.stringify(await f.sql`SELECT task, posted_at, claim_host, outcome FROM jobs`)}\nledger: ${JSON.stringify(rows())}`,
      );
    }
  };
  expect(rows().some((row) => row.held === 1 && row.gb === 3)).toBe(true);
  await f.sql`UPDATE jobs SET posted_at = ${new Date(Date.now() - 660_000).toISOString()} WHERE task = 'dependent'`;
  load.set(gateStop ? 0 : 9);
  // Measured overload uses a ten-second CPU window; configured CPUs bypass it.
  await Bun.sleep(gateStop ? 300 : 10_000);
  release('seed');
  return { has, release, holder, worker, ledger, rows, until, control };
}

test('a worker keeps returned memory reserved until its provider stop ends', async () => {
  const f = await retainedWorker(7, loaded(undefined, 1), true);
  using _ledger = f.ledger;
  try {
    await f.until(() => f.has('stopping'));
    expect(f.rows().some((row) => row.held === 1 && row.gb === 3)).toBe(true);
    f.release('stop');
    await f.until(() => f.has('stopped') && !f.rows().some((row) => row.gb === 3));
    f.release('holder');
    await f.until(() => f.has('dependent'));
    for (const id of ['dependent', 'sibling']) f.release(id);
    expect((await f.holder.done).code).toBe(0);
    expect((await f.worker.done).code).toBe(0);
  } finally {
    for (const id of ['stop', 'holder', 'seed', 'dependent', 'sibling']) f.release(id);
  }
});

test('an idle worker keeps its memory and run when only cores refuse its aged job', async () => {
  const load = loaded(undefined, 8);
  load.set(0, 0, 1);
  const f = await retainedWorker(4, load);
  using _ledger = f.ledger;
  await f.until(() => f.worker.out().includes('core budget: holding dependent'));
  await Bun.sleep(300);
  expect(f.rows().some((row) => row.held === 1 && row.gb === 3)).toBe(true);
  expect(f.has('stopped')).toBe(false);
  load.set(0, 0, 1);
  await f.until(() => f.has('dependent'));
  expect(f.has('stopped')).toBe(false);
  for (const id of ['holder', 'dependent', 'sibling']) f.release(id);
  expect((await f.holder.done).code).toBe(0);
  expect((await f.worker.done).code).toBe(0);
  expect(readFileSync(join(f.control, 'provider'), 'utf8').trim()).toBe('hit');
  expect(f.worker.out().match(/run: /g)).toHaveLength(1);
});
