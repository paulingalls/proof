import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Provider, Task } from '../src/declarations';
import { command, launch, share } from './support/budget';
import { fixture, stop, task, until } from './support/jobs';
import { Postgres, waitFor } from './support/postgres';
import { directory, gated, launch as launchWork, task as posted, setup } from './support/work';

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
  if (run) await stop(run.child);
}

test('a run waits, before its first provider, until another run’s containers have stopped', async () => {
  const a = fixture({ a: task(command('a'), ['p']), last: task(command('last')) });
  const up = join(a.directory(), 'up');
  const only = provider(6, `mkdir '${up}'`, `rmdir '${up}'`);
  a.repo.commit({
    'proof.yaml': JSON.stringify({
      version: 1,
      project: 'jobs',
      providers: { p: only },
      tasks: { a: task(command('a'), ['p']), last: task(command('last')) },
    }),
  });
  const b = fixture({ b: task(command('b'), ['p']), free: task(command('free')) }, { p: only });
  host(a, b);
  const first = launch(a, a.env, '--jobs', '2');
  let second: Run | undefined;
  try {
    await until(() => a.has('a') && a.has('last'));
    second = launch(b, b.env, '--jobs', '2');
    await until(() => b.has('free') && Boolean(second?.text().includes('container memory:')));
    expect(second.text()).toContain(
      `container memory: holding b; needs 6.0 of 10.0 GB; reserved: jobs pid ${first.child.pid} 6.0 GB\n`,
    );
    await Bun.sleep(700);
    expect(b.has('b')).toBe(false);
    a.mark('release-a');
    // The share comes back when the provider stops, while the first run still has work.
    await until(() => b.has('b'));
    expect(a.has('release-last')).toBe(false);
    a.mark('release-last');
    b.mark('release-b');
    b.mark('release-free');
    await first.green();
    await second.green();
  } finally {
    await finish(a, first, 'a', 'last');
    await finish(b, second, 'b', 'free');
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
  const a = fixture({ big: own(command('big'), 7, ['p']) }, { p: provider(7) });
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
  expect(f.post().code).toBe(0);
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
    await running.green();
  } finally {
    writeFileSync(join(control, 'release-small'), '');
    writeFileSync(join(control, 'release-big'), '');
    await finish(holder, running, 'held');
  }
});
