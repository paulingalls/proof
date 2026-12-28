import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hold } from './support/budget';
import { output, Postgres, waitFor, watchOutput } from './support/postgres';
import { classLine, clone, directory, gated, launch, setup, task } from './support/work';

const postgres = new Postgres();
beforeAll(async () => {
  await postgres.start();
}, 180_000);
afterAll(async () => {
  await postgres.close();
});

test('two hosts share jobs using current prices and leave work without room open', async () => {
  const control = directory();
  const f = await setup(
    postgres,
    Object.fromEntries(
      ['a', 'b', 'c', 'd', 'e'].map((id) => [id, task(gated(control, id, 'all'))]),
    ),
  );
  expect(f.post().code).toBe(0);
  await f.sql`UPDATE jobs SET price = 0.1`;
  await f.sql`UPDATE jobs SET price = NULL WHERE task = 'e'`;
  const env = { ...f.workerEnv, PROOF_CPUS: '2' };
  const first = f.worker.spawnCli(['work', '--once'], env);
  const firstDone = output(first);
  const other = clone(f.source);
  const otherEnv = { ...env, PROOF_STATE_DIR: directory() };
  let second: ReturnType<typeof other.spawnCli> | undefined;
  let secondDone: ReturnType<typeof output> | undefined;
  try {
    await waitFor(async () => existsSync(join(control, 'a')) && existsSync(join(control, 'b')));
    expect(await f.sql`SELECT task, claim_host IS NOT NULL AS held FROM jobs ORDER BY id`).toEqual([
      { task: 'a', held: true },
      { task: 'b', held: true },
      { task: 'c', held: false },
      { task: 'd', held: false },
      { task: 'e', held: false },
    ]);
    second = other.spawnCli(['work', '--once'], otherEnv);
    secondDone = output(second);
    await waitFor(async () => existsSync(join(control, 'c')) && existsSync(join(control, 'd')));
    expect(await f.sql`SELECT claim_token FROM jobs WHERE task = 'e'`).toEqual([
      { claim_token: null },
    ]);
    expect(existsSync(join(control, 'e'))).toBe(false);
    writeFileSync(join(control, 'release-all'), '');
    const [one, two] = await Promise.all([firstDone, secondDone]);
    expect(one.code).toBe(0);
    expect(two.code).toBe(0);
    expect(one.err + two.err).toBe('');
    expect(one.out.match(/finished job /g)?.length).toBeGreaterThanOrEqual(2);
    expect(two.out.match(/finished job /g)?.length).toBeGreaterThanOrEqual(2);
    for (const id of ['a', 'b', 'c', 'd', 'e'])
      expect(readFileSync(join(control, id), 'utf8')).toBe('hit\n');
    expect(await f.sql`SELECT outcome FROM jobs`).toEqual(Array(5).fill({ outcome: 'green' }));
    for (const [state, count] of [
      [env.PROOF_STATE_DIR, one.out.match(/finished job /g)?.length ?? 0],
      [otherEnv.PROOF_STATE_DIR, two.out.match(/finished job /g)?.length ?? 0],
    ] as const) {
      using db = new Database(join(state, 'proof.db'));
      expect(db.query("SELECT task FROM results WHERE outcome = 'green'").all()).toHaveLength(
        count,
      );
    }
  } finally {
    writeFileSync(join(control, 'release-all'), '');
    first.kill('SIGTERM');
    second?.kill('SIGTERM');
    await Promise.all([firstDone, secondDone]);
  }
});

test('once waits for host room, reports it once, and claims after an ordinary run releases it', async () => {
  const control = directory();
  const f = await setup(
    postgres,
    {
      a: task(`touch '${control}/a'`, { needs: ['p'], lane: 'lane' }),
      b: task(),
      local: task(
        `touch '${control}/ready'; while [ ! -f '${control}/release' ]; do sleep 0.05; done`,
        { platforms: undefined },
      ),
    },
    {
      providers: { p: { start: `touch '${control}/p'`, stop: 'true' } },
      lanes: { lane: 2 },
    },
  );
  expect(f.post().code).toBe(0);
  const env = { ...f.workerEnv, PROOF_CPUS: '1' };
  const local = f.poster.spawnCli(['run', '--tasks', 'local'], env);
  const localDone = output(local);
  let child: ReturnType<typeof f.worker.spawnCli> | undefined;
  let done: ReturnType<typeof output> | undefined;
  let text = '';
  try {
    await waitFor(async () => existsSync(join(control, 'ready')));
    child = f.worker.spawnCli(['work', '--once'], env);
    done = watchOutput(child, (out) => {
      text = out;
    });
    await waitFor(async () => text.includes('waiting for room') || text.includes('holding a'));
    expect(text).toContain(hold('a', '1.0', '1.0', 1));
    await Bun.sleep(700);
    expect(text.match(/core budget: holding/g)).toHaveLength(1);
    expect(child.exitCode).toBe(null);
    expect(await f.sql`SELECT claim_host, outcome FROM jobs`).toEqual([
      { claim_host: null, outcome: null },
      { claim_host: null, outcome: null },
    ]);
    await f.sql`UPDATE jobs SET claim_host = 'other', claim_token = gen_random_uuid()::text, claimed_at = clock_timestamp()::text WHERE task = 'a' AND claim_token IS NULL`;
    writeFileSync(join(control, 'release'), '');
    expect((await localDone).code).toBe(0);
    const result = await done;
    expect(result.code).toBe(0);
    expect(result.err).toBe('');
    expect(result.out).toContain('finished job');
    expect(existsSync(join(control, 'a')) || existsSync(join(control, 'p'))).toBe(false);
    expect(await f.sql`SELECT task FROM results WHERE task = 'a'`).toEqual([]);
    using db = new Database(join(env.PROOF_STATE_DIR, 'proof.db'));
    expect(db.query("SELECT task FROM results WHERE task = 'a'").all()).toEqual([]);
    expect(await f.sql`SELECT task, claim_host, outcome FROM jobs ORDER BY task`).toEqual([
      { task: 'a', claim_host: 'other', outcome: null },
      { task: 'b', claim_host: expect.any(String), outcome: 'green' },
    ]);
  } finally {
    writeFileSync(join(control, 'release'), '');
    local.kill('SIGTERM');
    child?.kill('SIGTERM');
    await Promise.all([localDone, done]);
  }
});

test('an empty ledger takes one oversized job and leaves the next open', async () => {
  const control = directory();
  const f = await setup(postgres, {
    a: task(`touch '${control}/ready'; while [ ! -f '${control}/release' ]; do sleep 0.05; done`),
    b: task(),
  });
  expect(f.post().code).toBe(0);
  await f.sql`INSERT INTO results (project, task, key, outcome, seconds, cpu_seconds, host, "commit", dirty, finished_at)
    VALUES ('work', 'a', 'history', 'green', 1, 3, 'host', 'commit', 0, ${new Date().toISOString()})`;
  const child = f.worker.spawnCli(['work', '--once'], { ...f.workerEnv, PROOF_CPUS: '2' });
  const done = output(child);
  try {
    await waitFor(async () => existsSync(join(control, 'ready')));
    expect(await f.sql`SELECT task, claim_host IS NOT NULL AS held FROM jobs ORDER BY id`).toEqual([
      { task: 'a', held: true },
      { task: 'b', held: false },
    ]);
    writeFileSync(join(control, 'release'), '');
    expect((await done).code).toBe(0);
    expect(await f.sql`SELECT outcome FROM jobs`).toEqual(Array(2).fill({ outcome: 'green' }));
  } finally {
    writeFileSync(join(control, 'release'), '');
    child.kill('SIGTERM');
    await done;
  }
});

test('drains the earliest commit with one checkout and preparation per commit', async () => {
  const control = directory();
  const f = await setup(
    postgres,
    Object.fromEntries(
      ['a', 'b'].map((id) => [
        id,
        task(
          `value=$(cat input); cat input >> '${control}/${id}'; touch "${control}/ready-$value-${id}"; while [ ! -f "${control}/release-$value-${id}" ]; do sleep 0.05; done`,
          { dimensions: ['version'] },
        ),
      ]),
    ),
    {
      dimensions: { version: 'echo hit >> .git/dimensions; cat input' },
      worker: { setup: 'echo hit >> .git/setup', inputs: ['input'] },
    },
  );
  f.worker.write('.git/hooks/post-checkout', '#!/bin/sh\ngit rev-parse HEAD >> .git/checkouts\n');
  chmodSync(join(f.worker.path, '.git/hooks/post-checkout'), 0o755);
  const older = f.poster.git('rev-parse', 'HEAD');
  expect(f.post().code).toBe(0);
  const newer = f.poster.commit({ input: 'new' });
  expect(f.post().code).toBe(0);
  for (const id of ['a', 'b'])
    await f.sql`INSERT INTO results (project, task, key, outcome, seconds, cpu_seconds, host, "commit", dirty, finished_at)
      VALUES ('work', ${id}, 'history', 'green', ${id === 'a' ? 100 : 1}, ${id === 'a' ? 100 : 1}, 'host', 'commit', 0, ${new Date().toISOString()})`;
  const child = f.worker.spawnCli(['work', '--once'], { ...f.workerEnv, PROOF_CPUS: '1' });
  const done = output(child);
  try {
    for (const value of ['old', 'new']) {
      for (const id of ['a', 'b']) {
        await waitFor(async () => existsSync(join(control, `ready-${value}-${id}`)));
        const commit = value === 'old' ? older : newer;
        expect(f.worker.git('rev-parse', 'HEAD')).toBe(commit);
        if (id === 'a') {
          expect(
            await f.sql`SELECT claim_host FROM jobs WHERE "commit" = ${commit} AND task = 'b'`,
          ).toEqual([{ claim_host: null }]);
        }
        if (value === 'old') {
          expect(
            await f.sql`SELECT claim_host, outcome FROM jobs WHERE "commit" = ${newer}`,
          ).toEqual(Array(2).fill({ claim_host: null, outcome: null }));
        }
        writeFileSync(join(control, `release-${value}-${id}`), '');
      }
    }
    const result = await done;
    expect(result.code).toBe(0);
    expect(result.err).toBe('');
    for (const id of ['a', 'b']) expect(readFileSync(join(control, id), 'utf8')).toBe('oldnew');
    expect(await f.sql`SELECT outcome FROM jobs`).toEqual(Array(4).fill({ outcome: 'green' }));
    expect(readFileSync(join(f.worker.path, '.git/checkouts'), 'utf8')).toBe(
      `${older}\n${newer}\n`,
    );
    expect(readFileSync(join(f.worker.path, '.git/setup'), 'utf8')).toBe('hit\nhit\n');
    expect(readFileSync(join(f.worker.path, '.git/dimensions'), 'utf8')).toBe('hit\nhit\n');
  } finally {
    for (const value of ['old', 'new'])
      for (const id of ['a', 'b']) writeFileSync(join(control, `release-${value}-${id}`), '');
    child.kill('SIGTERM');
    await done;
  }
});

test('refills a short job and finishes it while the long job is still running', async () => {
  const control = directory();
  const f = await setup(
    postgres,
    Object.fromEntries(['long', 'a', 'b', 'c'].map((id) => [id, task(gated(control, id))])),
  );
  expect(f.post().code).toBe(0);
  const child = f.worker.spawnCli(['work', '--once'], { ...f.workerEnv, PROOF_CPUS: '2' });
  const done = output(child);
  try {
    await waitFor(async () => existsSync(join(control, 'long')) && existsSync(join(control, 'a')));
    expect(await f.sql`SELECT claim_token FROM jobs WHERE task IN ('b', 'c')`).toEqual(
      Array(2).fill({ claim_token: null }),
    );
    for (const [id, next] of [
      ['a', 'b'],
      ['b', 'c'],
    ]) {
      writeFileSync(join(control, `release-${id}`), '');
      await waitFor(async () => existsSync(join(control, next as string)));
      await waitFor(
        async () =>
          (await f.sql`SELECT outcome FROM jobs WHERE task = ${id}`)[0]?.outcome === 'green',
      );
      expect(await f.sql`SELECT outcome FROM jobs WHERE task = ${id}`).toEqual([
        { outcome: 'green' },
      ]);
      expect(await f.sql`SELECT outcome FROM jobs WHERE task = 'long'`).toEqual([
        { outcome: null },
      ]);
    }
    writeFileSync(join(control, 'release-c'), '');
    writeFileSync(join(control, 'release-long'), '');
    expect((await done).code).toBe(0);
  } finally {
    for (const id of ['long', 'a', 'b', 'c']) writeFileSync(join(control, `release-${id}`), '');
    child.kill('SIGTERM');
    await done;
  }
});

for (const lane of [undefined, 'lane']) {
  test(`only one job holds an unsettled provider, lane=${lane}`, async () => {
    const control = directory();
    const f = await setup(
      postgres,
      {
        ...Object.fromEntries(
          ['a', 'b', 'c', 'd'].map((id) => [
            id,
            task(gated(control, id, 'deps'), { needs: ['p'], lane }),
          ]),
        ),
        unrelated: task(`touch '${control}/unrelated'`),
      },
      {
        providers: { p: { start: gated(control, 'p'), stop: `echo hit >> '${control}/stop'` } },
        lanes: { lane: 3 },
      },
    );
    expect(f.post().code).toBe(0);
    const child = f.worker.spawnCli(['work', '--once'], { ...f.workerEnv, PROOF_CPUS: '3' });
    const done = output(child);
    try {
      await waitFor(
        async () => existsSync(join(control, 'p')) && existsSync(join(control, 'unrelated')),
      );
      expect(
        await f.sql`SELECT task FROM jobs WHERE task != 'unrelated' AND claim_token IS NOT NULL`,
      ).toEqual([{ task: 'a' }]);
      for (const id of ['a', 'b', 'c', 'd']) expect(existsSync(join(control, id))).toBe(false);
      writeFileSync(join(control, 'release-p'), '');
      // Dependents overlap once the provider has settled.
      await waitFor(
        async () => ['a', 'b', 'c', 'd'].filter((id) => existsSync(join(control, id))).length >= 2,
      );
      writeFileSync(join(control, 'release-deps'), '');
      expect((await done).code).toBe(0);
      expect(readFileSync(join(control, 'p'), 'utf8')).toBe('hit\n');
      expect(readFileSync(join(control, 'stop'), 'utf8')).toBe('hit\n');
      expect(await f.sql`SELECT outcome FROM jobs`).toEqual(Array(5).fill({ outcome: 'green' }));
    } finally {
      writeFileSync(join(control, 'release-p'), '');
      writeFileSync(join(control, 'release-deps'), '');
      child.kill('SIGTERM');
      await done;
    }
  });
}

test('a waiting worker sees a whole post and finishes short while long runs', async () => {
  const control = directory();
  const f = await setup(postgres, { long: task(gated(control, 'long')), short: task() });
  const child = f.worker.spawnCli(['work'], { ...f.workerEnv, PROOF_CPUS: '2' });
  let text = '';
  const done = watchOutput(child, (out) => {
    text = out;
  });
  try {
    await waitFor(async () => text.includes('waiting for jobs'));
    await f.sql.unsafe(`CREATE FUNCTION slow_short_post() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.task = 'short' THEN PERFORM pg_sleep(0.6); END IF; RETURN NEW; END $$;
    CREATE TRIGGER slow_short_post BEFORE INSERT ON jobs FOR EACH ROW EXECUTE FUNCTION slow_short_post()`);
    expect(f.post().code).toBe(0);
    await waitFor(
      async () =>
        (await f.sql`SELECT outcome FROM jobs WHERE task = 'short'`)[0]?.outcome === 'green',
    );
    expect(existsSync(join(control, 'long'))).toBe(true);
    expect(await f.sql`SELECT outcome FROM jobs WHERE task = 'long'`).toEqual([{ outcome: null }]);
    writeFileSync(join(control, 'release-long'), '');
    await waitFor(
      async () =>
        (await f.sql`SELECT outcome FROM jobs WHERE task = 'long'`)[0]?.outcome === 'green',
    );
    child.kill('SIGTERM');
    expect((await done).code).toBe(143);
  } finally {
    writeFileSync(join(control, 'release-long'), '');
    child.kill('SIGTERM');
    await done;
  }
});

test('a worker leaves a job open while its past peak does not fit beside what runs', async () => {
  const control = directory();
  const f = await setup(postgres, {
    a: task(gated(control, 'a')),
    b: task(gated(control, 'b')),
    small: task(`echo hit >> '${control}/small'`),
  });
  expect(f.poster.cli(['plan'], f.env).code).toBe(0);
  for (const [id, gb] of [
    ['a', 5],
    ['b', 4],
    ['small', 1],
  ] as const)
    await f.sql`INSERT INTO results (project, task, key, outcome, seconds, cpu_seconds, peak_gb, host, "commit", dirty, finished_at)
      VALUES ('work', ${id}, 'history', 'green', 10, 1, ${gb}, 'host', 'commit', 0, '2026-12-28T00:00:00Z')`;
  // b took 7 GB until lately; only its last ten greens count.
  await f.sql`INSERT INTO results (project, task, key, outcome, seconds, cpu_seconds, peak_gb, host, "commit", dirty, finished_at)
    SELECT 'work', 'b', 'history', 'green', 10, 1, CASE WHEN n > 20 THEN 3 ELSE 7 END, 'host', 'commit', 0, '2026-12-27T00:00:' || n || 'Z'
    FROM generate_series(10, 29) n`;
  expect(f.post().code).toBe(0);
  const worker = launch(f.worker, ['work', '--once'], { ...f.workerEnv, PROOF_MEMORY_GB: '8' });
  await waitFor(async () => existsSync(join(control, 'a')) && existsSync(join(control, 'small')));
  await waitFor(async () => worker.out().includes('needs 4.0 GB with '));
  await Bun.sleep(300);
  expect(existsSync(join(control, 'b'))).toBe(false);
  expect(await f.sql`SELECT claim_token FROM jobs WHERE task = 'b'`).toEqual([
    { claim_token: null },
  ]);
  writeFileSync(join(control, 'release-a'), '');
  await waitFor(async () => existsSync(join(control, 'b')));
  writeFileSync(join(control, 'release-b'), '');
  const done = await worker.done;
  expect(done.code, done.err).toBe(0);
  const [{ peak }] =
    await f.sql`SELECT peak_gb AS peak FROM results WHERE task = 'b' AND key <> 'history'`;
  expect(peak).toBeGreaterThan(0);
});

test('a young background job yields to a later normal run on its accepting host', async () => {
  const f = await classLine(postgres);
  try {
    f.release('holder');
    await waitFor(async () => f.has('local') || f.has('a'));
    expect(f.has('local')).toBe(true);
    expect(f.has('a')).toBe(false);
    expect(await f.sql`SELECT claim_token FROM jobs`).toEqual([{ claim_token: null }]);
    f.release('local');
    await waitFor(async () => f.has('a'));
    f.release('a');
    for (const run of [f.holder, f.worker, f.normal]) expect((await run.done).code).toBe(0);
  } finally {
    for (const id of ['holder', 'local', 'a']) f.release(id);
  }
});

test('mixed job classes share one provider and keep its container reservation', async () => {
  const control = directory();
  const f = await setup(
    postgres,
    {
      background: task(gated(control, 'background'), { needs: ['p'], lane: 'solo' }),
      normal: task(gated(control, 'normal'), { needs: ['p'] }),
    },
    {
      providers: {
        p: {
          start: `echo hit >> '${control}/p'`,
          stop: `echo hit >> '${control}/stop'`,
          'container-gb': 2,
          cores: 1,
        },
      },
    },
  );
  expect(f.post('--tasks', 'background', '--priority', 'background').code).toBe(0);
  expect(f.post('--tasks', 'normal').code).toBe(0);
  const env = { ...f.workerEnv, PROOF_CPUS: '2', PROOF_CONTAINER_GB: '4' };
  const worker = launch(f.worker, ['work', '--once'], env);
  try {
    await waitFor(
      async () => existsSync(join(control, 'normal')) || existsSync(join(control, 'background')),
    );
    expect(existsSync(join(control, 'normal'))).toBe(true);
    expect(existsSync(join(control, 'background'))).toBe(false);
    writeFileSync(join(control, 'release-normal'), '');
    await waitFor(async () => existsSync(join(control, 'background')));
    expect(readFileSync(join(control, 'p'), 'utf8')).toBe('hit\n');
    expect(existsSync(join(control, 'stop'))).toBe(false);
    using db = new Database(join(env.PROOF_STATE_DIR, 'container-memory.db'));
    expect(db.query('SELECT gb, held FROM reservations').all()).toEqual([{ gb: 2, held: 1 }]);
    writeFileSync(join(control, 'release-background'), '');
    expect((await worker.done).code).toBe(0);
    expect(readFileSync(join(control, 'stop'), 'utf8')).toBe('hit\n');
    expect(await f.sql`SELECT outcome FROM jobs`).toEqual([
      { outcome: 'green' },
      { outcome: 'green' },
    ]);
  } finally {
    for (const id of ['normal', 'background']) writeFileSync(join(control, `release-${id}`), '');
  }
});
