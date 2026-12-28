import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { availableParallelism, hostname } from 'node:os';
import { join } from 'node:path';
import { Postgres, waitFor } from './support/postgres';
import { gated, launch, loaded, setup, task } from './support/work';

const postgres = new Postgres();
beforeAll(async () => {
  await postgres.start();
}, 180_000);
afterAll(async () => {
  await postgres.close();
});
type Fixture = Awaited<ReturnType<typeof setup>>;
async function register(f: Fixture, host = 'helper', platform = process.platform as string) {
  expect(f.poster.cli(['plan'], f.env).code).toBe(0);
  await f.sql`INSERT INTO workers (project, host, platform, capacity, claimed, proof_version, seen_at)
    VALUES ('work', ${host}, ${platform}, 4, 0, 'test', clock_timestamp())`;
}
function offer(f: Fixture, host: ReturnType<typeof loaded>, fresh = false) {
  f.poster.git('push', 'origin', 'HEAD:refs/heads/posted');
  return launch(f.poster, ['run', '--offer', '--jobs', '2', ...(fresh ? ['--fresh'] : [])], {
    ...f.env,
    ...host.env,
  });
}
const otherPlatform = process.platform === 'linux' ? 'darwin' : 'linux';
const holding = (out: string) => out.includes('offer: leaving');

test('an overloaded offer leaves shareable jobs open while local-only work starts, then reports remote work', async () => {
  const host = loaded();
  host.set(9);
  const hit = (id: string) => `echo hit >> '${host.control}/${id}'`;
  const f = await setup(
    postgres,
    {
      a: task(gated(host.control, 'a'), { lane: 'x', needs: ['p'] }),
      local: task(hit('local'), { platforms: undefined }),
    },
    { lanes: { x: 1 }, providers: { p: { start: hit('provider'), stop: 'true' } } },
  );
  await register(f);
  const run = offer(f, host);
  await waitFor(async () => holding(run.out()) && existsSync(join(host.control, 'local')));
  expect(await f.sql`SELECT claim_host, claim_token FROM jobs`).toEqual([
    { claim_host: null, claim_token: null },
  ]);
  for (const id of ['a', 'provider']) expect(existsSync(join(host.control, id))).toBe(false);
  const cpus = availableParallelism();
  expect(run.out()).toContain(
    `offer: leaving 1 tasks to hosts with room; load ${(9 * cpus).toFixed(1)} on ${cpus} CPUs; maximum 1.5 per CPU`,
  );
  const remote = loaded('helper');
  const worker = launch(f.worker, ['work', '--once'], { ...f.workerEnv, ...remote.env });
  await waitFor(async () => existsSync(join(host.control, 'a')));
  expect(await f.sql`SELECT claim_host FROM jobs`).toEqual([{ claim_host: 'helper' }]);
  writeFileSync(join(host.control, 'release-a'), '');
  expect((await worker.done).code).toBe(0);
  const result = await run.done;
  expect(result.code, result.err).toBe(0);
  expect(result.out).toMatch(/finished job .* on helper/);
  expect(result.out).toContain('summary: green 2');
});

for (const release of ['no room', 'under limit']) {
  test(`a held offer starts promptly when ${release}`, async () => {
    const host = loaded();
    host.set(9);
    const f = await setup(postgres, { a: task(`touch '${host.control}/a'`) });
    await register(f);
    const run = offer(f, host);
    await waitFor(async () => holding(run.out()));
    if (release === 'no room') await f.sql`UPDATE workers SET no_room = 'busy'`;
    else host.set(0);
    await waitFor(async () => existsSync(join(host.control, 'a')));
    const result = await run.done;
    expect(result.code, result.err).toBe(0);
    expect(result.out).not.toContain('without remote progress');
  });
}

for (const worker of ['no room', 'stale', 'own host', 'ordinary only']) {
  test(`an overloaded offer starts here with ${worker} workers`, async () => {
    const host = loaded();
    host.set(9);
    const f = await setup(postgres);
    await register(f, worker === 'own host' ? hostname() : 'helper');
    if (worker === 'no room') await f.sql`UPDATE workers SET no_room = 'busy'`;
    if (worker === 'stale')
      await f.sql`UPDATE workers SET seen_at = clock_timestamp() - interval '10 minutes'`;
    const result = await offer(f, host, worker === 'ordinary only').done;
    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain('green a;');
    expect(holding(result.out)).toBe(false);
  });
}

test('a hold counts matching claims and finishes once and releases every task after a silent minute', async () => {
  const host = loaded();
  host.set(9);
  const f = await setup(postgres, {
    a: task(gated(host.control, 'a')),
    sibling: task(gated(host.control, 'sibling')),
    b: task(),
    d: task(),
    c: task('true', { platforms: [otherPlatform] }),
  });
  await register(f);
  await register(f, 'unrelated', otherPlatform);
  const run = offer(f, host);
  await waitFor(async () => holding(run.out()));
  await f.sql`UPDATE jobs SET claim_host = 'unrelated', claim_token = 'c0', claimed_at = clock_timestamp()::text WHERE task = 'c'`;
  host.set(9, 0.8);
  await f.sql`UPDATE jobs SET claim_host = 'helper', claim_token = 'b', claimed_at = clock_timestamp()::text WHERE task = 'b'`;
  await waitFor(async () => run.out().includes('b on helper'));
  host.set(9, 1.1);
  await Bun.sleep(500);
  expect(existsSync(join(host.control, 'a'))).toBe(false);
  await f.sql`UPDATE jobs SET outcome = 'red', finishing_host = 'helper', finished_at = clock_timestamp()::text WHERE task = 'd'`;
  await waitFor(async () => run.out().includes('d red on helper'));
  host.set(9, 1.9);
  await f.sql`UPDATE jobs SET claim_host = 'unrelated', claim_token = 'c', claimed_at = clock_timestamp()::text WHERE task = 'c'`;
  await waitFor(async () => run.out().includes('c on unrelated'));
  await Bun.sleep(500);
  expect(existsSync(join(host.control, 'a'))).toBe(false);
  host.set(9, 2.2);
  await waitFor(async () => ['a', 'sibling'].every((id) => existsSync(join(host.control, id))));
  for (const id of ['a', 'sibling']) {
    expect(run.out()).toContain(`offer: starting ${id} here after 60s without remote progress`);
    writeFileSync(join(host.control, `release-${id}`), '');
  }
  await f.sql`UPDATE jobs SET outcome = 'red', finishing_host = 'unrelated', finished_at = clock_timestamp()::text WHERE task IN ('b', 'c')`;
  const result = await run.done;
  expect(result.code, result.err).toBe(1);
  expect(result.out).toContain('summary: green 2, red 3');
});
