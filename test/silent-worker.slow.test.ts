import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Postgres, waitFor } from './support/postgres';
import { bounded, counted, limit } from './support/postgres-proxy';
import { directory, gated, launch, setup, task } from './support/work';

// Apart from the other silence cases so the two files wait at the same time.
const postgres = new Postgres();
beforeAll(() => postgres.start(), 180_000);
afterAll(() => postgres.close());

test('a worker whose store goes silent keeps its claim and ends uncertain, never shared', async () => {
  const control = directory();
  const f = await setup(postgres, { a: task(gated(control, 'a')) });
  expect(f.post().code).toBe(0);
  const proxy = counted(f.env.PROOF_STORE);
  const run = launch(f.worker, ['work', '--once'], {
    ...f.workerEnv,
    PROOF_STORE: proxy.url,
    FAST_CLOCK_MS: '20000',
  });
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
