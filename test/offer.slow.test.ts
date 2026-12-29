import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Postgres, waitFor } from './support/postgres';
import { waitFile } from './support/wait-file';
import { directory, gated, launch, setup, task } from './support/work';

let postgres: Postgres;
beforeAll(async () => {
  postgres = await new Postgres().start();
}, 180_000);
afterAll(async () => {
  await postgres?.close();
});

test('offer without workers runs the mixed selection and closes its jobs', async () => {
  const tasks = {
    a: task('echo offered-green', { platforms: ['linux'] }),
    red: task('echo offered-red; exit 1'),
    local: task('echo local-green', { platforms: undefined }),
    refused: task('echo must-not-run'),
    proven: task('echo must-not-run'),
    outside: task('echo must-not-run', { sets: ['other'] }),
  };
  const controls = [];
  for (const offer of [false, true]) {
    const f = await setup(postgres, tasks);
    f.poster.git('push', 'origin', 'HEAD:refs/heads/posted');
    expect(f.poster.cli(['record', 'refused', '--outcome', 'red'], f.env).code).toBe(0);
    expect(f.poster.cli(['record', 'proven', '--outcome', 'green'], f.env).code).toBe(0);
    await f.sql`INSERT INTO workers (project, host, platform, capacity, claimed, proof_version, seen_at)
      VALUES ('work', 'other-platform-only', 'darwin', 1, 0, 'test', clock_timestamp())`;
    await f.sql`INSERT INTO results (project, task, key, outcome, seconds, peak_gb, host, "commit", dirty, finished_at) VALUES ('work', 'a', 'history', 'green', 2, 1, 'host', 'old', 0, '2026-12-27')`;
    const result = f.poster.cli(
      [
        'run',
        ...(offer ? ['--offer'] : []),
        '--jobs',
        '2',
        '--tasks',
        'a',
        'red',
        'local',
        'refused',
        'proven',
      ],
      f.env,
    );
    expect(result.code, result.err).toBe(1);
    expect(result.out).toContain('offered-green');
    expect(result.out).toContain('offered-red');
    expect(result.out).toContain('local-green');
    expect(result.out).not.toContain('must-not-run');
    controls.push(result.out.match(/^summary: .+$/m)?.[0]);
    const rows =
      await f.sql`SELECT task, outcome, class, expected_seconds, peak_gb, container_gb FROM jobs ORDER BY task`;
    expect(rows).toEqual(
      offer
        ? [
            {
              task: 'a',
              outcome: 'green',
              class: 'normal',
              expected_seconds: 2,
              peak_gb: 1,
              container_gb: null,
            },
            {
              task: 'red',
              outcome: 'red',
              class: 'normal',
              expected_seconds: null,
              peak_gb: null,
              container_gb: null,
            },
          ]
        : [],
    );
  }
  expect(controls[1]).toBe(controls[0]);
  expect(controls[0]).toContain('green 2, red 1');
});

test('offers promote shared background jobs but background offers never demote', async () => {
  for (const priority of ['normal', 'background']) {
    const f = await setup(postgres);
    expect(f.post('--priority', priority === 'normal' ? 'background' : 'normal').code).toBe(0);
    const [before] = await f.sql`SELECT id, posted_at, price FROM jobs`;
    const result = f.poster.cli(['run', '--priority', priority, '--offer'], f.env);
    expect(result.code, result.err).toBe(0);
    expect(await f.sql`SELECT id, posted_at, price, class, outcome FROM jobs`).toEqual([
      { ...before, class: 'normal', outcome: 'green' },
    ]);
  }
});

for (const reason of [
  'tracked dirt',
  'untracked dirt',
  'no remote',
  'no store',
  'excluded store',
  'unreachable store',
]) {
  test(`offer falls back for ${reason}`, async () => {
    const f = await setup(postgres, { a: task('echo ordinary') });
    f.poster.git('push', 'origin', 'HEAD:refs/heads/posted');
    expect(f.poster.cli(['plan'], f.env).code).toBe(0);
    let env: Record<string, string | undefined> = f.env;
    if (reason === 'tracked dirt') f.poster.write('input', 'changed');
    if (reason === 'untracked dirt') f.poster.write('loose', 'changed');
    if (reason === 'no remote') f.poster.commit({ extra: 'unpushed' });
    if (reason === 'no store')
      env = { ...env, PROOF_STORE: undefined, XDG_CONFIG_HOME: directory() };
    if (reason === 'excluded store') {
      const config = directory();
      const { mkdirSync, writeFileSync } = await import('node:fs');
      mkdirSync(`${config}/proof`);
      writeFileSync(`${config}/proof/store`, `${f.env.PROOF_STORE}\nother-project\n`);
      env = { ...env, PROOF_STORE: undefined, XDG_CONFIG_HOME: config };
    }
    if (reason === 'unreachable store')
      env = { ...env, PROOF_STORE: 'postgres://127.0.0.1:1/missing' };
    const result = f.poster.cli(['run', '--offer'], env);
    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain('ordinary');
    expect(result.out).toContain('summary: green 1');
    expect(result.err.match(/offer: nothing offered:/g)).toHaveLength(1);
    expect(await f.sql`SELECT id FROM jobs`).toHaveLength(0);
  });
}

test('offer preserves rerun reasons for posted and local-only reds', async () => {
  const f = await setup(postgres, { a: task(), local: task('true', { platforms: undefined }) });
  f.poster.git('push', 'origin', 'HEAD:refs/heads/posted');
  for (const id of ['a', 'local'])
    expect(f.poster.cli(['record', id, '--outcome', 'red'], f.env).code).toBe(0);
  const refused = f.poster.cli(['run', '--offer'], f.env);
  expect(refused.code, refused.err).toBe(1);
  expect(await f.sql`SELECT id FROM jobs`).toHaveLength(0);
  const result = f.poster.cli(['run', '--offer', '--rerun-red', 'fixed externally'], f.env);
  expect(result.code, result.err).toBe(0);
  expect(await f.sql`SELECT task, rerun_reason, outcome FROM jobs`).toEqual([
    { task: 'a', rerun_reason: 'fixed externally', outcome: 'green' },
  ]);
  expect(
    await f.sql`SELECT task, rerun_reason FROM results WHERE outcome = 'green' ORDER BY task`,
  ).toEqual([
    { task: 'a', rerun_reason: 'fixed externally' },
    { task: 'local', rerun_reason: 'fixed externally' },
  ]);
});

test('offer with since posts reached tasks and leaves unreached ones alone', async () => {
  const f = await setup(postgres, {
    reached: task('echo ran-reached'),
    unreached: task('echo ran-unreached', { inputs: ['still'] }),
  });
  f.poster.commit({ still: 'same' });
  const base = f.poster.git('rev-parse', 'HEAD');
  f.poster.commit({ input: 'new' });
  f.poster.git('push', 'origin', 'HEAD:refs/heads/posted');
  const result = f.poster.cli(['run', '--offer', '--since', base], f.env);
  expect(result.code, result.err).toBe(0);
  expect(result.out).toContain('ran-reached');
  expect(result.out).not.toContain('ran-unreached');
  expect(result.out).toContain('summary: green 1, red 0, incomplete 0, proven 0, unreached 1');
  expect(await f.sql`SELECT task, outcome FROM jobs`).toEqual([
    { task: 'reached', outcome: 'green' },
  ]);
});

test('offer refills local room during a provider stop and remote completion', async () => {
  const control = directory();
  // Only the offering run may take these, so a freed worker cannot stand in for it.
  const other = [process.platform === 'darwin' ? 'linux' : 'darwin'];
  const f = await setup(
    postgres,
    {
      a: task(gated(control, 'a'), { needs: ['p'] }),
      b: task(gated(control, 'b')),
      local: task(`echo hit >> '${control}/local'`, { platforms: undefined }),
      c: task(gated(control, 'c')),
      d: task(gated(control, 'd'), { platforms: other }),
      e: task(`echo hit >> '${control}/e'`, { platforms: other }),
    },
    { providers: { p: { start: 'true', stop: gated(control, 'stopping') } } },
  );
  expect(f.post('--tasks', 'b').code).toBe(0);
  const worker = launch(f.worker, ['work', '--once'], { ...f.workerEnv, PROOF_CPUS: '1' });
  await waitFor(async () => existsSync(join(control, 'b')));
  const offered = launch(f.poster, ['run', '--offer', '--jobs', '2'], {
    ...f.env,
    PROOF_CPUS: '2',
  });
  try {
    await waitFor(
      async () =>
        existsSync(join(control, 'a')) &&
        existsSync(join(control, 'local')) &&
        existsSync(join(control, 'c')),
    );
    expect(offered.out()).toContain('waiting for job');
    expect(offered.child.exitCode).toBe(null);
    writeFileSync(join(control, 'release-a'), '');
    await waitFor(async () => existsSync(join(control, 'stopping')));
    // The stop's gate opens only in `finally`, so both refills happen while it is held.
    writeFileSync(join(control, 'release-c'), '');
    await waitFor(async () => existsSync(join(control, 'd')));
    expect(
      await f.sql`SELECT claim_host IS NOT NULL AS held, outcome FROM jobs WHERE task = 'b'`,
    ).toEqual([{ held: true, outcome: null }]);
    writeFileSync(join(control, 'release-b'), '');
    await waitFor(async () => /progress:.*task b/.test(offered.out()));
    writeFileSync(join(control, 'release-d'), '');
    await waitFor(async () => existsSync(join(control, 'e')));
    expect(offered.child.exitCode).toBe(null);
  } catch (error) {
    throw new Error(
      `${error}\noffer: ${offered.out()} ${offered.err()}\nworker: ${worker.out()} ${worker.err()}\njobs: ${JSON.stringify(await f.sql`SELECT task, claim_host, outcome FROM jobs`)}`,
    );
  } finally {
    for (const id of ['a', 'b', 'c', 'd', 'stopping'])
      writeFileSync(join(control, `release-${id}`), '');
    await Promise.all([worker.done, offered.done]);
  }
  expect((await worker.done).code).toBe(0);
  const result = await offered.done;
  expect(result.code, result.out + result.err).toBe(0);
  expect(result.out).toContain('summary: green 6');
  for (const id of ['a', 'b', 'local', 'c', 'd', 'e'])
    expect(readFileSync(join(control, id), 'utf8')).toBe('hit\n');
  expect(await f.sql`SELECT task FROM results ORDER BY task`).toEqual(
    ['a', 'b', 'c', 'd', 'e', 'local'].map((task) => ({ task })),
  );
  expect(await f.sql`SELECT task, outcome FROM jobs ORDER BY task`).toEqual(
    ['a', 'b', 'c', 'd', 'e'].map((task) => ({ task, outcome: 'green' })),
  );
});

test('offer counts remote green red and incomplete once and prints its private red tail', async () => {
  const control = directory();
  const f = await setup(postgres, {
    blocker: task(gated(control, 'blocker'), { platforms: undefined }),
    green: task('echo remote-green'),
    red: task('echo distinctive-remote-red; exit 1'),
    incomplete: task('echo must-not-run'),
  });
  expect(f.post('--tasks', 'incomplete').code).toBe(0);
  const [existing] =
    await f.sql`UPDATE jobs SET claim_host = 'foreign-host', claim_token = 'foreign-token', claimed_at = clock_timestamp()::text, lease_lapses = 2 RETURNING id::text AS id`;
  const offered = launch(f.poster, ['run', '--offer', '--jobs', '1'], {
    ...f.env,
    PROOF_CPUS: '1',
  });
  await waitFor(
    async () => existsSync(join(control, 'blocker')) && offered.out().includes('posted job'),
  );
  const worker = launch(f.worker, ['work', '--once'], { ...f.workerEnv, PROOF_CPUS: '2' });
  try {
    await waitFor(async () => worker.child.exitCode !== null);
    expect((await worker.done).code).toBe(1);
    await waitFor(async () => offered.out().includes('distinctive-remote-red'));
    expect(offered.out()).toContain('on foreign-host');
    expect(offered.child.exitCode).toBe(null);
    await f.sql`UPDATE jobs SET claimed_at = (clock_timestamp() - interval '91 seconds')::text WHERE task = 'incomplete'`;
    await waitFor(async () => offered.out().includes('incomplete on foreign-host'));
  } finally {
    writeFileSync(join(control, 'release-blocker'), '');
  }
  const result = await offered.done;
  expect(result.code, result.out + result.err).toBe(1);
  expect(result.out).toContain('summary: green 2, red 1, incomplete 1');
  expect(result.out.match(/finished job/g)).toHaveLength(3);
  expect(result.out).not.toContain('must-not-run');
  expect(await f.sql`SELECT id::text AS id FROM jobs WHERE task = 'incomplete'`).toEqual([
    { id: existing.id },
  ]);
  expect(await f.sql`SELECT task FROM results ORDER BY task`).toEqual([
    { task: 'blocker' },
    { task: 'green' },
    { task: 'red' },
  ]);
});

for (const lane of [false, true]) {
  test(`offer provider demand excludes remote dependents and restarts on return; lane=${lane}`, async () => {
    const control = directory();
    const extra = { needs: ['p'], ...(lane ? { lane: 'x' } : {}) };
    const f = await setup(
      postgres,
      {
        local: task(gated(control, 'local'), { ...extra, platforms: undefined }),
        sibling: task(gated(control, 'sibling'), extra),
        remote: task(gated(control, 'remote'), extra),
        free: task(`touch '${control}/free'`, { platforms: undefined }),
        probe: task(`touch '${control}/probe'`),
      },
      {
        ...(lane ? { lanes: { x: 2 } } : {}),
        providers: {
          p: {
            start: `if [ -f '${control}/stopping' ] && [ ! -f '${control}/stopped' ]; then echo premature-start >> '${control}/provider'; exit 1; fi; echo start >> '${control}/provider'; ${waitFile(control, 'ready', 0.05)}`,
            stop: `echo stop >> '${control}/provider'; ${gated(control, 'stopping')}; touch '${control}/stopped'; echo stopped >> '${control}/provider'`,
          },
        },
      },
    );
    const posted = f.post('--tasks', 'remote', 'probe');
    expect(posted.code, posted.out + posted.err).toBe(0);
    await f.sql`UPDATE jobs SET claim_host = 'remote-host', claim_token = 'remote-token', claimed_at = clock_timestamp()::text`;
    const offered = launch(f.poster, ['run', '--offer', '--jobs', '3'], {
      ...f.env,
      PROOF_CPUS: '3',
    });
    try {
      await waitFor(
        async () => existsSync(join(control, 'provider')) && existsSync(join(control, 'free')),
      );
      expect(existsSync(join(control, 'remote'))).toBe(false);
      expect(await f.sql`SELECT claim_token FROM jobs WHERE task = 'sibling'`).toEqual([
        { claim_token: null },
      ]);
      writeFileSync(join(control, 'ready'), '');
      await waitFor(
        async () => existsSync(join(control, 'local')) && existsSync(join(control, 'sibling')),
      );
      expect(readFileSync(join(control, 'provider'), 'utf8')).toBe('start\n');
      for (const id of ['local', 'sibling']) writeFileSync(join(control, `release-${id}`), '');
      await waitFor(async () => readFileSync(join(control, 'provider'), 'utf8').includes('stop'));
      expect(offered.child.exitCode).toBe(null);
      await f.sql`UPDATE jobs SET claim_host = NULL, claim_token = NULL, claimed_at = NULL WHERE task IN ('remote', 'probe')`;
      await waitFor(async () => /progress:.*task probe/.test(offered.out()));
      await Bun.sleep(500);
      writeFileSync(join(control, 'release-stopping'), '');
      await waitFor(
        async () => existsSync(join(control, 'remote')) || offered.child.exitCode !== null,
      );
      expect(existsSync(join(control, 'remote')), offered.out() + offered.err()).toBe(true);
      expect(readFileSync(join(control, 'provider'), 'utf8')).toBe('start\nstop\nstopped\nstart\n');
    } catch (error) {
      throw new Error(
        `${error}\n${offered.out()} ${offered.err()}\nevents: ${readFileSync(join(control, 'provider'), 'utf8')}\njobs: ${JSON.stringify(await f.sql`SELECT task, claim_host, outcome FROM jobs`)}`,
      );
    } finally {
      writeFileSync(join(control, 'release-stopping'), '');
      for (const id of ['local', 'sibling', 'remote'])
        writeFileSync(join(control, `release-${id}`), '');
      writeFileSync(join(control, 'ready'), '');
    }
    const result = await offered.done;
    expect(result.code, result.out + result.err).toBe(0);
    expect(result.out).toContain('summary: green 5');
    expect(readFileSync(join(control, 'provider'), 'utf8')).toBe(
      'start\nstop\nstopped\nstart\nstop\nstopped\n',
    );
  });
}

test('provider edits run the new identity without closing the old offered job green', async () => {
  const f = await setup(
    postgres,
    { a: task('cat input', { needs: ['p'] }) },
    {
      providers: {
        p: {
          start: `echo new > input; git add input; git commit -qm changed; bun --no-env-file '${new URL('../src/cli.ts', import.meta.url).pathname}' record a --outcome green`,
        },
      },
    },
  );
  f.poster.git('push', 'origin', 'HEAD:refs/heads/posted');
  const result = f.poster.cli(['run', '--offer'], f.env);
  expect(result.code, result.out + result.err).toBe(0);
  expect(result.out).toContain('PROVEN a');
  const [job] = await f.sql`SELECT key, outcome, claim_token FROM jobs`;
  expect(job.outcome).toBe(null);
  expect(job.claim_token).toBe(null);
  const [proof] = await f.sql`SELECT key FROM proofs`;
  expect(proof.key).not.toBe(job.key);
});

test('a remote proof of the posted key does not finish a selection whose key changed', async () => {
  const control = directory();
  const f = await setup(
    postgres,
    {
      a: task(`cat input >> '${control}/values'; ${gated(control, 'a')}`),
      edit: task('true', { needs: ['p'], platforms: undefined }),
    },
    {
      providers: {
        p: {
          start: `echo new > input; git add input; git commit -qm changed; touch '${control}/edited'`,
        },
      },
    },
  );
  expect(f.post('--tasks', 'a').code).toBe(0);
  const worker = launch(f.worker, ['work', '--once'], f.workerEnv);
  await waitFor(async () => existsSync(join(control, 'a')));
  const offered = launch(f.poster, ['run', '--offer'], f.env);
  try {
    await waitFor(
      async () => existsSync(join(control, 'edited')) && offered.out().includes('waiting for job'),
    );
  } finally {
    writeFileSync(join(control, 'release-a'), '');
  }
  expect((await worker.done).code).toBe(0);
  const result = await offered.done;
  expect(result.code, result.out + result.err).toBe(0);
  expect(readFileSync(join(control, 'a'), 'utf8')).toBe('hit\nhit\n');
  expect(readFileSync(join(control, 'values'), 'utf8')).toBe('oldnew\n');
  expect(result.out).toContain('posted outcome does not prove the current key');
  expect(result.out).toContain('summary: green 2');
  expect(await f.sql`SELECT key FROM results WHERE task = 'a'`).toHaveLength(2);
});

test('a keyless RUN is explained and runs locally without being posted', async () => {
  const f = await setup(postgres, { a: task('echo keyless-run', { inputs: ['missing'] }) });
  f.poster.git('push', 'origin', 'HEAD:refs/heads/posted');
  const result = f.poster.cli(['run', '--offer'], f.env);
  expect(result.code, result.out + result.err).toBe(0);
  expect(result.out).toContain('a: not offered: undecidable:');
  expect(result.out).toContain('keyless-run');
  expect(result.out).toContain('not recorded 1');
  expect(await f.sql`SELECT id FROM jobs`).toHaveLength(0);
});
