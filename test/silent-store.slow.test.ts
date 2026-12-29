import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Postgres, waitFor } from './support/postgres';
import { counted } from './support/postgres-proxy';
import { directory, gated, launch, setup, task } from './support/work';

const postgres = new Postgres();
beforeAll(() => postgres.start(), 180_000);
afterAll(() => postgres.close());
const limit = 45_000;

async function bounded<T>(run: ReturnType<typeof launch>, work: () => Promise<T>, ms: number) {
  const deadline = setTimeout(() => run.child.kill('SIGKILL'), ms);
  try {
    return await work();
  } catch (error) {
    throw new Error(`${error}\nstdout: ${run.out()}\nstderr: ${run.err()}`);
  } finally {
    clearTimeout(deadline);
    if (run.child.exitCode === null) run.child.kill('SIGKILL');
    await run.done;
  }
}

test("a logged-in silent store falls back to this machine's proofs", async () => {
  const f = await setup(postgres, { a: task(), b: task() });
  expect(f.poster.cli(['plan'], f.env).code).toBe(0);
  expect(
    f.poster.cli(['record', 'a', '--outcome', 'green'], {
      PROOF_STATE_DIR: f.env.PROOF_STATE_DIR,
    }).code,
  ).toBe(0);
  const proxy = counted(f.env.PROOF_STORE);
  let silentAt = 0;
  proxy.afterQuery(() => {
    if (!silentAt) {
      silentAt = Date.now();
      proxy.silence();
    }
  });
  const run = launch(f.poster, ['run', '--jobs', '1'], { ...f.env, PROOF_STORE: proxy.url });
  try {
    await bounded(
      run,
      async () => {
        const result = await run.done;
        expect(result.code, result.err).toBe(0);
        expect(proxy.swallowed()).toBeGreaterThan(0);
        expect(Date.now() - silentAt).toBeLessThan(limit + 10_000);
        expect(result.err.match(/store unreachable/g)).toHaveLength(1);
        expect(result.err).toContain('no store answer for 45 seconds; connection closed');
        expect(result.err).toContain("using this machine's own proofs");
        expect(result.err).not.toContain('proof-test');
        expect(result.err).toContain('127.0.0.1');
        expect(result.out).toContain('PROVEN a:');
        expect(result.out).toContain('green b;');
      },
      limit + 12_000,
    );
  } finally {
    proxy.stop();
  }
}, 75_000);

test('a worker whose store goes silent keeps its claim and ends uncertain, never shared', async () => {
  const control = directory();
  const f = await setup(postgres, { a: task(gated(control, 'a')) });
  expect(f.post().code).toBe(0);
  const proxy = counted(f.env.PROOF_STORE);
  const run = launch(f.worker, ['work', '--once'], { ...f.workerEnv, PROOF_STORE: proxy.url });
  try {
    await bounded(
      run,
      async () => {
        await waitFor(async () => existsSync(join(control, 'a')));
        proxy.silence();
        await waitFor(async () => proxy.swallowed() > 0, 25);
        const silentAt = Date.now();
        await waitFor(
          async () => run.err().includes('renewal unavailable; retaining claims and retrying'),
          55,
        );
        expect(Date.now() - silentAt).toBeLessThan(limit + 10_000);
        expect(run.err().match(/renewal unavailable/g)).toHaveLength(1);
        const [failed] = await f.sql`SELECT clock_timestamp()::text AS at`;
        await waitFor(
          async () =>
            (await f.sql`SELECT id FROM jobs WHERE renewed_at > ${failed.at}::timestamptz`)
              .length === 1,
          25,
        );
        expect(run.err()).not.toContain('another worker took it over');
        proxy.silence(true);
        writeFileSync(join(control, 'release-a'), '');
        await waitFor(async () => run.err().includes('store unreachable'), 65);
        expect(run.out()).not.toMatch(/; shared(?:;|\n)/);
        proxy.resume();
        const result = await run.done;
        expect(result.code, result.out + result.err).toBe(1);
        expect(result.out).toContain('sharing uncertain');
        expect(result.out).not.toMatch(/; shared(?:;|\n)/);
        expect(result.out).toContain('returned job');
        expect(await f.sql`SELECT outcome, claim_host FROM jobs`).toEqual([
          { outcome: null, claim_host: null },
        ]);
      },
      200_000,
    );
  } finally {
    writeFileSync(join(control, 'release-a'), '');
    proxy.stop();
  }
}, 220_000);

test('a slow store under the limit changes nothing and leaves no timer', async () => {
  const f = await setup(postgres);
  f.poster.git('push', 'origin', 'HEAD:refs/heads/posted');
  const proxy = counted(f.env.PROOF_STORE);
  proxy.delay(limit - 10_000);
  const run = launch(f.poster, ['post'], { ...f.env, PROOF_STORE: proxy.url });
  try {
    await bounded(
      run,
      async () => {
        const result = await run.done;
        expect(proxy.delayedAt()).toBeGreaterThan(0);
        expect(Date.now() - proxy.delayedAt()).toBeLessThan(limit - 5_000);
        expect(result.code, result.err).toBe(0);
        expect(result.err).toBe('');
        expect(result.out).toContain('posted job');
      },
      limit + 10_000,
    );
  } finally {
    proxy.stop();
  }
}, 65_000);
