import { afterAll, beforeAll, expect, test } from 'bun:test';
import { Postgres } from './support/postgres';
import { bounded, counted, limit } from './support/postgres-proxy';
import { launch, setup, task } from './support/work';

const postgres = new Postgres();
beforeAll(() => postgres.start(), 180_000);
afterAll(() => postgres.close());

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
