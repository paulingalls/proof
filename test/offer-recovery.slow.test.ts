import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Postgres, waitFor } from './support/postgres';
import { directory, foreignPlatform, gated, launch, setup, task } from './support/work';

let postgres: Postgres;
beforeAll(async () => {
  postgres = await new Postgres(true).start();
}, 180_000);
afterAll(async () => {
  await postgres?.close();
});

test('remote takeover ends a zero start still waiting and then stops its provider', async () => {
  const control = directory();
  const f = await setup(
    postgres,
    { a: task(gated(control, 'task'), { needs: ['p'] }) },
    {
      providers: {
        p: {
          'start-cores': 0,
          start: `if mkdir '${control}/first' 2>/dev/null; then echo "$PROOF_RUN_PID" > '${control}/local-pid'; ${gated(control, 'starting', 'start')}; touch '${control}/acquired-'"$PROOF_RUN_PID"; fi`,
          stop: `rm -f '${control}/acquired-'"$PROOF_RUN_PID"; touch '${control}/stopped-'"$PROOF_RUN_PID"`,
        },
      },
    },
  );
  expect(f.post().code).toBe(0);
  const offered = launch(f.poster, ['run', '--offer'], f.env);
  try {
    await waitFor(async () => existsSync(join(control, 'starting')));
    const worker = launch(f.worker, ['work', '--once'], f.workerEnv);
    await waitFor(
      async () => existsSync(join(control, 'task')) && offered.out().includes('waiting for job'),
    );
    const pid = readFileSync(join(control, 'local-pid'), 'utf8').trim();
    // Never released: a start nobody needs must not hold the run until its turn comes.
    await waitFor(
      async () =>
        existsSync(join(control, `stopped-${pid}`)) &&
        offered.out().includes("provider 'p' start incomplete"),
    );
    writeFileSync(join(control, 'release-task'), '');
    expect((await worker.done).code, worker.out() + worker.err()).toBe(0);
    expect((await offered.done).code, offered.out() + offered.err()).toBe(0);
    expect(existsSync(join(control, `acquired-${pid}`)), offered.out()).toBe(false);
  } finally {
    for (const name of ['start', 'task']) writeFileSync(join(control, `release-${name}`), '');
  }
});

test('a task keeps its container memory while its claim on a shared job is awaited', async () => {
  const control = directory();
  const f = await setup(
    postgres,
    {
      a: task(gated(control, 'a'), { needs: ['p'] }),
      // One lane, so that `b` is claimed only after the lock below is taken.
      other: task(gated(control, 'other'), { lane: 'one' }),
      b: task(gated(control, 'b'), { 'container-gb': 4, lane: 'one' }),
    },
    {
      lanes: { one: 1 },
      providers: { p: { start: 'true', stop: gated(control, 'stop'), 'container-gb': 4 } },
    },
  );
  expect(f.post().code).toBe(0);
  const env = { ...f.env, PROOF_CONTAINER_GB: '10', PROOF_CPUS: '8' };
  const held = () => {
    using ledger = new Database(join(env.PROOF_STATE_DIR, 'container-memory.db'));
    ledger.exec('PRAGMA busy_timeout = 5000');
    return ledger.query<{ gb: number }, []>('SELECT gb FROM reservations').get()?.gb;
  };
  const run = launch(f.poster, ['run', '--offer', '--jobs', '2'], env);
  const seen = async (check: () => boolean) => {
    await waitFor(async () => check()).catch((error) => {
      throw new Error(`${error}; held ${held()}\n${run.out()}${run.err()}`);
    });
  };
  try {
    await seen(() => ['a', 'other'].every((id) => existsSync(join(control, id))));
    await f.sql.begin(async (locked) => {
      await locked`SELECT id FROM jobs WHERE task = 'b' FOR UPDATE`;
      writeFileSync(join(control, 'release-a'), '');
      await seen(() => existsSync(join(control, 'stop')));
      writeFileSync(join(control, 'release-other'), '');
      await seen(() => held() === 8);
      writeFileSync(join(control, 'release-stop'), '');
      await seen(() => held() !== 8);
      expect(held(), run.out()).toBe(4);
      expect(existsSync(join(control, 'b'))).toBe(false);
    });
    writeFileSync(join(control, 'release-b'), '');
    expect((await run.done).code, run.out() + run.err()).toBe(0);
    expect(held()).toBeUndefined();
  } finally {
    for (const id of ['a', 'other', 'b', 'stop']) writeFileSync(join(control, `release-${id}`), '');
  }
});

for (const transition of ['released', 'expired']) {
  test(`offer takes a ${transition} remote job`, async () => {
    const control = directory();
    const f = await setup(postgres, { a: task(`echo hit >> '${control}/a'`) });
    expect(f.post().code).toBe(0);
    await f.sql`UPDATE jobs SET claim_host = 'foreign-host', claim_token = 'foreign-token', claimed_at = clock_timestamp()::text`;
    const offered = launch(f.poster, ['run', '--offer'], f.env);
    await waitFor(async () => offered.out().includes('waiting for job'));
    expect(offered.child.exitCode).toBe(null);
    if (transition === 'released')
      await f.sql`UPDATE jobs SET claim_host = NULL, claim_token = NULL, claimed_at = NULL`;
    else
      await f.sql`UPDATE jobs SET claimed_at = (clock_timestamp() - interval '91 seconds')::text`;
    const result = await offered.done;
    expect(result.code, result.out + result.err).toBe(0);
    expect(readFileSync(join(control, 'a'), 'utf8')).toBe('hit\n');
    const [job] = await f.sql`SELECT outcome, claim_token FROM jobs`;
    expect(job.outcome).toBe('green');
    expect(job.claim_token).not.toBe('foreign-token');
  });
}

for (const active of [false, true]) {
  for (const [signal, status] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const) {
    test(`offer returns its own claims on ${signal}; active=${active}`, async () => {
      const control = directory();
      const f = await setup(
        postgres,
        {
          a: task(`: > '${control}/ready'; exec sleep 100`, { needs: ['p'] }),
          remote: task('echo must-not-run'),
        },
        { providers: { p: { start: 'true', stop: `touch '${control}/stopped'` } } },
      );
      expect(f.post('--tasks', 'remote').code).toBe(0);
      await f.sql`UPDATE jobs SET claim_host = 'foreign-host', claim_token = 'foreign-token', claimed_at = clock_timestamp()::text`;
      const offered = launch(
        f.poster,
        ['run', '--offer', ...(active ? [] : ['--tasks', 'remote'])],
        f.env,
      );
      await waitFor(
        async () =>
          offered.out().includes('waiting for job') &&
          (!active || existsSync(join(control, 'ready'))),
      );
      offered.child.kill(signal);
      await waitFor(async () => offered.child.exitCode !== null);
      const result = await offered.done;
      expect(result.code, result.out + result.err).toBe(status);
      expect(result.out).not.toContain('must-not-run');
      expect(await f.sql`SELECT claim_token, outcome FROM jobs WHERE task = 'remote'`).toEqual([
        { claim_token: 'foreign-token', outcome: null },
      ]);
      if (active) {
        expect(existsSync(join(control, 'stopped'))).toBe(true);
        expect(await f.sql`SELECT claim_token, outcome FROM jobs WHERE task = 'a'`).toEqual([
          { claim_token: null, outcome: null },
        ]);
      }
    });
  }
}

test('offer returns a late acknowledged claim after interruption', async () => {
  const control = directory();
  const f = await setup(postgres, { a: task(`touch '${control}/must-not-run'`) });
  expect(f.post().code).toBe(0);
  await f.sql.unsafe(`CREATE FUNCTION slow_claim() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM pg_sleep(1); RETURN NEW; END $$`);
  await f.sql.unsafe(`CREATE TRIGGER slow_claim BEFORE UPDATE OF claim_token ON jobs
    FOR EACH ROW WHEN (NEW.claim_token IS NOT NULL) EXECUTE FUNCTION slow_claim()`);
  const offered = launch(f.poster, ['run', '--offer'], f.env);
  await waitFor(
    async () =>
      (
        await f.sql`SELECT 1 FROM pg_stat_activity WHERE wait_event = 'PgSleep' AND query LIKE '%UPDATE jobs SET claim_host%'`
      ).length > 0,
  );
  offered.child.kill('SIGINT');
  const result = await offered.done;
  expect(result.code, result.out + result.err).toBe(130);
  expect(existsSync(join(control, 'must-not-run'))).toBe(false);
  expect(await f.sql`SELECT claim_token, outcome FROM jobs`).toEqual([
    { claim_token: null, outcome: null },
  ]);
});

test('offer falls back locally with unclaimed and remote-held tasks during an outage', async () => {
  const control = directory();
  const f = await setup(postgres, {
    a: task(gated(control, 'a')),
    remote: task(`echo hit >> '${control}/remote'`),
    unclaimed: task(`echo hit >> '${control}/unclaimed'`),
  });
  expect(f.post('--tasks', 'remote').code).toBe(0);
  await f.sql`UPDATE jobs SET claim_host = 'foreign-host', claim_token = 'foreign-token', claimed_at = clock_timestamp()::text`;
  const offered = launch(f.poster, ['run', '--offer', '--jobs', '1'], {
    ...f.env,
    PROOF_CPUS: '1',
  });
  await waitFor(
    async () => existsSync(join(control, 'a')) && offered.out().includes('waiting for job'),
  );
  let stopped = false;
  try {
    postgres.stop();
    stopped = true;
    writeFileSync(join(control, 'release-a'), '');
    await waitFor(async () => offered.child.exitCode !== null);
    const result = await offered.done;
    expect(result.code, result.out + result.err).toBe(0);
    expect(result.out).toContain('summary: green 3');
    expect(result.err.match(/offer: store unavailable;/g)).toHaveLength(1);
    expect(result.err).toContain('lease expiry');
    for (const id of ['a', 'remote', 'unclaimed'])
      expect(readFileSync(join(control, id), 'utf8')).toBe('hit\n');
  } finally {
    writeFileSync(join(control, 'release-a'), '');
    if (stopped) await postgres.restart();
  }
  expect(await f.sql`SELECT task FROM proofs`).toHaveLength(0);
  expect(await f.sql`SELECT task FROM jobs WHERE outcome IS NOT NULL`).toHaveLength(0);
  expect(f.poster.cli(['plan'], f.env).out).not.toMatch(/^PROVEN /m);
});

test('a remote green job without a shared proof cannot skip execution', async () => {
  const control = directory();
  const f = await setup(postgres, { a: task(`echo hit >> '${control}/a'`) });
  expect(f.post().code).toBe(0);
  await f.sql`UPDATE jobs SET claim_host = 'foreign-host', claim_token = 'foreign-token', claimed_at = clock_timestamp()::text`;
  const offered = launch(f.poster, ['run', '--offer'], f.env);
  await waitFor(async () => offered.out().includes('waiting for job'));
  await f.sql`UPDATE jobs SET outcome = 'green', finishing_host = 'foreign-host', finished_at = clock_timestamp()::text`;
  const result = await offered.done;
  expect(result.code, result.out + result.err).toBe(0);
  expect(existsSync(join(control, 'a'))).toBe(true);
  expect(await f.sql`SELECT task, outcome FROM results`).toEqual([{ task: 'a', outcome: 'green' }]);
});

test('offer replaces a killed real worker after its lease expires', async () => {
  const control = directory();
  const f = await setup(postgres, {
    a: task(
      `if [ -f '${control}/first' ]; then echo replacement >> '${control}/hits'; else touch '${control}/first'; echo $$ > '${control}/pid'; exec sleep 100; fi`,
    ),
  });
  expect(f.post().code).toBe(0);
  const worker = launch(f.worker, ['work', '--once'], f.workerEnv);
  await waitFor(async () => existsSync(join(control, 'pid')));
  const [old] = await f.sql`SELECT claim_token FROM jobs`;
  const offered = launch(f.poster, ['run', '--offer'], f.env);
  await waitFor(async () => offered.out().includes('waiting for job'));
  worker.child.kill('SIGKILL');
  process.kill(-Number(readFileSync(join(control, 'pid'), 'utf8').trim()), 'SIGKILL');
  await worker.done;
  await f.sql`UPDATE jobs SET renewed_at = NULL, claimed_at = (clock_timestamp() - interval '91 seconds')::text`;
  const result = await offered.done;
  expect(result.code, result.out + result.err).toBe(0);
  expect(readFileSync(join(control, 'hits'), 'utf8')).toBe('replacement\n');
  const [job] = await f.sql`SELECT outcome, claim_token FROM jobs`;
  expect(job.outcome).toBe('green');
  expect(job.claim_token).not.toBe(old.claim_token);
  expect(await f.sql`SELECT task FROM results`).toEqual([{ task: 'a' }]);
});

for (const noticed of ['claim', 'result']) {
  test(`offer enters local mode when a ${noticed} first notices unavailability`, async () => {
    const control = directory();
    const f = await setup(postgres, {
      a: task(gated(control, 'a')),
      remote: task(`echo hit >> '${control}/remote'`),
      queued: task(`echo hit >> '${control}/queued'`),
    });
    expect(f.post('--tasks', 'remote').code).toBe(0);
    await f.sql`UPDATE jobs SET claim_host = 'foreign-host', claim_token = 'foreign-token', claimed_at = clock_timestamp()::text`;
    await f.sql.unsafe(`CREATE FUNCTION unavailable() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'injected unavailable ${noticed}' USING ERRCODE = '57P01'; END $$`);
    await f.sql.unsafe(
      noticed === 'claim'
        ? `CREATE TRIGGER unavailable BEFORE UPDATE OF claim_token ON jobs FOR EACH ROW
          WHEN (NEW.task = 'queued' AND NEW.claim_token IS NOT NULL) EXECUTE FUNCTION unavailable()`
        : `CREATE TRIGGER unavailable BEFORE INSERT ON results FOR EACH ROW
          WHEN (NEW.task = 'a') EXECUTE FUNCTION unavailable()`,
    );
    const offered = launch(f.poster, ['run', '--offer', '--jobs', '1'], {
      ...f.env,
      PROOF_CPUS: '1',
    });
    try {
      await waitFor(
        async () => existsSync(join(control, 'a')) && offered.out().includes('waiting for job'),
      );
    } finally {
      writeFileSync(join(control, 'release-a'), '');
    }
    const result = await offered.done;
    expect(result.code, result.out + result.err).toBe(0);
    expect(result.out).toContain('summary: green 3');
    expect(result.err.match(/offer: store unavailable;/g)).toHaveLength(1);
    expect(result.err).toContain('lease expiry');
    if (noticed === 'result') expect(result.err).toContain("using this machine's own proofs");
    for (const id of ['a', 'remote', 'queued'])
      expect(readFileSync(join(control, id), 'utf8')).toBe('hit\n');
    expect(await f.sql`SELECT task FROM proofs WHERE task IN ('remote', 'queued')`).toHaveLength(0);
    expect(
      await f.sql`SELECT task FROM jobs WHERE task IN ('remote', 'queued') AND outcome IS NOT NULL`,
    ).toHaveLength(0);
  });
}

for (const fault of ['outage', 'unproven green']) {
  test(`a targeted offer refuses local fallback after ${fault}`, async () => {
    const control = directory();
    const f = await setup(postgres, { a: task(`echo hit >> '${control}/a'`) });
    expect(f.post('--on', process.platform).code).toBe(0);
    await f.sql`UPDATE jobs SET claim_host = 'foreign-host', claim_token = 'foreign-token', claimed_at = clock_timestamp()::text`;
    const offered = launch(f.poster, ['run', '--on', process.platform], f.env, foreignPlatform());
    await waitFor(
      async () => offered.out().includes('waiting for job') || offered.child.exitCode !== null,
    );
    expect(offered.child.exitCode, offered.err()).toBe(null);
    let stopped = false;
    try {
      if (fault === 'outage') {
        postgres.stop();
        stopped = true;
      } else
        await f.sql`UPDATE jobs SET outcome = 'green', finishing_host = 'foreign-host', finished_at = clock_timestamp()::text`;
      const result = await offered.done;
      expect(result.code, result.out + result.err).toBe(2);
      expect(result.err).toContain(
        fault === 'outage' ? 'shared store' : 'does not prove the current key',
      );
      expect(existsSync(join(control, 'a'))).toBe(false);
    } finally {
      if (stopped) await postgres.restart();
    }
    expect(await f.sql`SELECT id FROM results`).toHaveLength(0);
  });
}
