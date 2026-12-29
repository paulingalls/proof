import { afterAll, beforeAll, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { version } from '../package.json';
import { signalProcess } from '../src/process-signal';
import { exited, output, Postgres, waitFor, watchOutput } from './support/postgres';
import { waitFile } from './support/wait-file';
import { clone, directory, launch, setup, task } from './support/work';

const postgres = new Postgres(true);
beforeAll(async () => {
  await postgres.start();
}, 180_000);
afterAll(async () => {
  await postgres.close();
});

test('idle registration samples host use; doctor scopes, ages and replaces workers', async () => {
  const control = directory();
  const f = await setup(postgres, {
    a: task(`touch '${control}/ready'; ${waitFile(control, 'release', 0.1)}`),
    b: task('true', { platforms: ['darwin', 'linux'] }),
  });
  const env = { ...f.workerEnv, PROOF_CPUS: '2', FAST_CLOCK_MS: '20000' };
  let text = '';
  let child = f.worker.spawnCli(['work'], env);
  let done = watchOutput(child, (out) => {
    text = out;
  });
  let run: ReturnType<typeof f.poster.spawnCli> | undefined;
  let ran: ReturnType<typeof output> | undefined;
  try {
    await waitFor(async () => text.includes('waiting for jobs'));
    const [initial] =
      await f.sql`SELECT *, capacity::double precision AS capacity, seen_at::text AS seen_at FROM workers`;
    expect(initial).toMatchObject({
      project: 'work',
      host: hostname(),
      platform: process.platform,
      capacity: 2,
      claimed: 0,
      proof_version: version,
      seen_at: expect.any(String),
    });
    await f.sql`INSERT INTO workers (project, host, platform, capacity, claimed, proof_version, seen_at) VALUES ('foreign', 'foreign-host', 'linux', 4, 3, 'other', clock_timestamp())`;
    run = f.poster.spawnCli(['run', '--tasks', 'a'], env);
    ran = output(run);
    await waitFor(async () => existsSync(join(control, 'ready')));
    const deadline = Date.now() + 30_000;
    while (true) {
      const [sample] =
        await f.sql`SELECT seen_at::text AS seen_at, claimed FROM workers WHERE project = 'work'`;
      if (sample.seen_at !== initial.seen_at && sample.claimed > 0) break;
      if (Date.now() > deadline) throw new Error('idle worker did not refresh its host usage');
      await Bun.sleep(100);
    }
    const report = f.poster.cli(['doctor'], f.env);
    expect(report.code).toBe(0);
    const line = report.out.split('\n').find((line) => line.startsWith('Worker:'));
    expect(line).toContain(hostname());
    expect(line).toContain('project work');
    expect(line).toContain('ordinary jobs');
    expect(line).toContain(process.platform);
    expect(line).toContain('capacity 2 cores');
    expect(line).toContain('claimed 1.0 cores');
    expect(line).toContain(`proof ${version}`);
    expect(line).toContain('live; last seen');
    expect(report.out).not.toContain('foreign-host');
    expect(f.post('--fresh', '--tasks', 'b').out).toContain('no live fresh worker');
    writeFileSync(join(control, 'release'), '');
    await exited(run, ran);
    expect((await ran).code).toBe(0);
    const posted = f.post('--tasks', 'b');
    expect(posted.code).toBe(0);
    expect(posted.out).not.toContain('no live worker');
    child.kill('SIGKILL');
    await done;
    const [aged] =
      await f.sql`UPDATE workers SET seen_at = clock_timestamp() - interval '91 seconds' WHERE project = 'work' RETURNING seen_at::text AS seen_at`;
    const lost = f.poster.cli(['doctor'], f.env);
    expect(lost.code).toBe(0);
    expect(lost.out).toContain(`lost; last seen ${aged.seen_at}`);
    text = '';
    child = f.worker.spawnCli(['work'], env);
    done = watchOutput(child, (out) => {
      text = out;
    });
    await waitFor(async () => text.includes('waiting for jobs'));
    expect(await f.sql`SELECT host FROM workers WHERE project = 'work'`).toEqual([
      { host: hostname() },
    ]);
    expect(f.poster.cli(['doctor'], f.env).out).toContain('live; last seen');
    child.kill('SIGTERM');
    await exited(child, done);
    expect((await done).code).toBe(143);
    const stopped = f.poster.cli(['doctor'], f.env);
    expect(stopped.code).toBe(0);
    expect(stopped.out).not.toContain('Worker:');
  } finally {
    writeFileSync(join(control, 'release'), '');
    run?.kill('SIGTERM');
    if (ran) await ran;
    child.kill('SIGKILL');
    await done;
  }
});

test('a worker blocked planning a commit still shows as live and stops cleanly', async () => {
  const control = directory();
  const plan = join(control, 'plan');
  writeFileSync(plan, '');
  const f = await setup(postgres, undefined, {
    generate: {
      run: `touch '${control}/planning'; ${waitFile(control, 'plan', 0.05)}; echo '{"tasks":{}}' > "$PROOF_DECLARATIONS/none.yaml"`,
      inputs: ['input'],
    },
  });
  expect(f.post().code).toBe(0);
  await f.sql`DELETE FROM generated`; // The worker has to generate for itself.
  rmSync(plan);
  rmSync(join(control, 'planning'));
  const preload = join(control, 'cpu.ts');
  const readings = join(control, 'readings');
  const burning = join(control, 'burning');
  writeFileSync(readings, '');
  writeFileSync(
    preload,
    `import { mock } from 'bun:test';
    import * as os from 'node:os';
    import { isMainThread } from 'node:worker_threads';
    import { appendFileSync, existsSync } from 'node:fs';
    const real = { ...os }, start = performance.now();
    let burnt = 0;
    const Thread = globalThis.Worker;
    globalThis.Worker = class extends Thread {
      constructor(url, options) { super(url, { ...options, preload: [import.meta.path] }); }
    };
    const interval = setInterval;
    globalThis.setInterval = (fn, ms, ...args) => interval(fn, ms === 20000 ? 500 : ms, ...args);
    mock.module('node:os', () => ({ ...real, cpus: () => {
      const at = performance.now(), user = Math.min(at - start, 200) + burnt;
      if (existsSync(${JSON.stringify(burning)})) burnt += 200;
      if (!isMainThread) appendFileSync(${JSON.stringify(readings)}, JSON.stringify({at, busy: user * 4 / 1000}) + '\\n');
      return Array.from({length: 4}, () => ({times: {user, nice: 0, sys: 0, irq: 0, idle: at - start - user}}));
    }}));`,
  );
  const running = launch(f.worker, ['work'], { ...f.workerEnv, PROOF_CPUS: '2' }, preload);
  const { child, done } = running;
  try {
    await waitFor(async () => existsSync(join(control, 'planning')));
    await waitFor(async () => (await f.sql`SELECT 1 FROM host_minutes`).length > 0);
    const [sample] = await f.sql`SELECT * FROM host_minutes`;
    const [first, second] = readFileSync(readings, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(sample.cpus).toBe(4);
    expect(sample.busy).toBeCloseTo(
      (second.busy - first.busy) / ((second.at - first.at) / 1000),
      1,
    );
    expect(sample.busy).toBeGreaterThan(0.5);
    expect(sample.waiting).toBe(true);
    await f.sql`CREATE FUNCTION pin_minute() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN NEW.minute := coalesce((SELECT min(minute) FROM host_minutes), NEW.minute); RETURN NEW; END $$`;
    await f.sql`CREATE TRIGGER pin_minute BEFORE INSERT ON host_minutes FOR EACH ROW EXECUTE FUNCTION pin_minute()`;
    const other = clone(f.source);
    other.commit({
      'proof.yaml': JSON.stringify({ version: 1, project: 'other', tasks: { a: task() } }),
    });
    const secondWorker = launch(
      other,
      ['work', '--fresh'],
      { ...f.workerEnv, PROOF_CPUS: '2' },
      preload,
    );
    const beaten = () =>
      f.sql`SELECT 1 FROM workers WHERE project = 'other' AND seen_at > 'epoch'::timestamptz`;
    await waitFor(async () => (await beaten()).length > 0);
    // Registration writes no minute; after it, only a beat moves seen_at.
    await f.sql`UPDATE workers SET seen_at = 'epoch' WHERE project = 'other'`;
    await waitFor(async () => (await beaten()).length > 0);
    expect(await f.sql`SELECT busy, cpus, depth, waiting FROM host_minutes`).toEqual([
      { busy: sample.busy, cpus: 4, depth: 1, waiting: true },
    ]);
    secondWorker.child.kill('SIGTERM');
    await exited(secondWorker.child, secondWorker.done);
    await f.sql`UPDATE host_minutes SET waiting = false`;
    await waitFor(async () => (await f.sql`SELECT 1 FROM host_minutes WHERE waiting`).length > 0);
    await f.sql`DROP TRIGGER pin_minute ON host_minutes`;
    await f.sql`UPDATE jobs SET platforms = '["another-platform"]'`;
    await f.sql`DELETE FROM host_minutes`;
    await waitFor(
      async () => (await f.sql`SELECT 1 FROM host_minutes WHERE NOT waiting`).length > 0,
    );
    await f.sql`UPDATE jobs SET platforms = ${JSON.stringify([process.platform])}, claim_host = 'elsewhere', claim_token = 'held', claimed_at = clock_timestamp()`;
    await f.sql`DELETE FROM host_minutes`;
    await waitFor(async () => (await f.sql`SELECT 1 FROM host_minutes`).length > 0);
    expect(await f.sql`SELECT DISTINCT depth, waiting FROM host_minutes`).toEqual([
      { depth: 0, waiting: false },
    ]);
    await f.sql`UPDATE jobs SET claim_host = NULL, claim_token = NULL, claimed_at = NULL`;
    await f.sql`UPDATE workers SET seen_at = clock_timestamp() - interval '91 seconds'`;
    await waitFor(async () => f.poster.cli(['doctor'], f.env).out.includes('live; last seen'));
    writeFileSync(plan, '');
    await waitFor(
      async () => (await f.sql`SELECT 1 FROM jobs WHERE outcome = 'green'`).length === 1,
    );
    writeFileSync(burning, '');
    await f.sql`CREATE FUNCTION unavailable() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'sample unavailable' USING ERRCODE = '57P01'; END $$`;
    await f.sql`CREATE TRIGGER unavailable BEFORE INSERT ON host_minutes FOR EACH ROW EXECUTE FUNCTION unavailable()`;
    await f.sql`DELETE FROM host_minutes`;
    await waitFor(async () => running.err().includes('heartbeat unavailable; retrying:'));
    rmSync(burning);
    const reads = readFileSync(readings, 'utf8').split('\n').length;
    await waitFor(async () => readFileSync(readings, 'utf8').split('\n').length >= reads + 6);
    expect(running.err().match(/heartbeat unavailable; retrying:/g)).toHaveLength(1);
    expect(child.exitCode).toBeNull();
    await f.sql`DROP TRIGGER unavailable ON host_minutes`;
    await waitFor(async () => (await f.sql`SELECT 1 FROM host_minutes`).length > 0);
    expect((await f.sql`SELECT busy FROM host_minutes`)[0].busy).toBe(0);
    await f.sql`DELETE FROM host_minutes`;
    await waitFor(
      async () => (await f.sql`SELECT 1 FROM host_minutes WHERE NOT waiting`).length > 0,
    );
    child.kill('SIGTERM');
    await exited(child, done);
    expect((await done).code).toBe(143);
    // A beat after the worker removed itself would bring it back.
    expect(await f.sql`SELECT host FROM workers`).toEqual([]);
  } finally {
    writeFileSync(plan, '');
    child.kill('SIGKILL');
    await done;
  }
}, 30_000);

test('a killed host stops its idle worker as SIGTERM; an unhosted worker stays alive', async () => {
  const control = directory();
  // Setup inherits the worker's environment. A nested worker that saw the host's pid there
  // would take its own parent for a lost host and stop.
  const f = await setup(postgres, undefined, {
    worker: {
      setup: `printf %s "\${PROOF_HOST_PID-unset}" > '${control}/seen'`,
      inputs: ['input'],
    },
  });
  expect(f.post().code).toBe(0);
  const cli = new URL('../src/cli.ts', import.meta.url).pathname;
  f.worker.write(
    'node_modules/.bin/proof',
    `#!${process.execPath} --no-env-file
    import { writeFileSync } from 'node:fs';
    writeFileSync(${JSON.stringify(join(control, 'pid'))}, String(process.pid));
    process.on('exit', code => writeFileSync(${JSON.stringify(join(control, 'exit'))}, String(code)));
    await import(${JSON.stringify(cli)});
  `,
  );
  chmodSync(join(f.worker.path, 'node_modules/.bin/proof'), 0o755);
  const home = join(control, 'config');
  mkdirSync(join(home, 'proof'), { recursive: true });
  writeFileSync(
    join(home, 'proof/host.yaml'),
    JSON.stringify({ workers: { hosted: { path: f.worker.path } } }),
  );
  const host = f.poster.spawnCli(['host'], { ...f.workerEnv, XDG_CONFIG_HOME: home });
  let text = '';
  const done = watchOutput(host, (value) => {
    text = value;
  });
  try {
    await waitFor(async () => text.includes('waiting for jobs') || host.exitCode !== null);
    expect(text).toContain('[hosted] work: waiting for jobs');
    await waitFor(async () => existsSync(join(control, 'seen')));
    expect(readFileSync(join(control, 'seen'), 'utf8')).toBe('unset');
    await waitFor(async () => {
      const [job] = await f.sql`SELECT outcome FROM jobs`;
      return job.outcome === 'green';
    });
    host.kill('SIGKILL');
    await waitFor(async () => existsSync(join(control, 'exit')), 5);
    expect(readFileSync(join(control, 'exit'), 'utf8')).toBe('143');
    expect(await f.sql`SELECT * FROM workers`).toEqual([]);
  } finally {
    host.kill('SIGKILL');
    if (existsSync(join(control, 'pid')))
      signalProcess(Number(readFileSync(join(control, 'pid'), 'utf8')), 'SIGTERM');
    await done;
  }
  const unhosted = f.worker.spawnCli(['work'], f.workerEnv);
  let idle = '';
  const stopped = watchOutput(unhosted, (value) => {
    idle = value;
  });
  try {
    await waitFor(async () => idle.includes('waiting for jobs'));
    await Bun.sleep(1200);
    expect(unhosted.exitCode).toBeNull();
    unhosted.kill('SIGTERM');
    expect((await stopped).code).toBe(143);
  } finally {
    unhosted.kill('SIGKILL');
    await stopped;
  }
});

test('two clones register both kinds on one host and stopping one preserves the other', async () => {
  const f = await setup(postgres);
  const freshClone = clone(f.source);
  const env = { ...f.workerEnv, PROOF_CPUS: '2', FAST_CLOCK_MS: '20000' };
  const ordinary = f.worker.spawnCli(['work'], env);
  let ordinaryText = '';
  const ordinaryDone = watchOutput(ordinary, (out) => {
    ordinaryText = out;
  });
  let fresh = freshClone.spawnCli(['work', '--fresh'], env);
  let freshText = '';
  let freshDone = watchOutput(fresh, (out) => {
    freshText = out;
  });
  try {
    await waitFor(
      async () =>
        ordinaryText.includes('waiting for jobs') &&
        (freshText.includes('waiting for jobs') || fresh.exitCode !== null),
    );
    expect(fresh.exitCode).toBe(null);
    const initial = await f.sql`SELECT host, seen_at::text AS seen_at FROM workers ORDER BY host`;
    expect(initial).toHaveLength(2);
    const report = f.poster.cli(['doctor'], f.env);
    const lines = report.out.split('\n').filter((line) => line.startsWith('Worker:'));
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line).toContain(`Worker: ${hostname()};`);
      expect(line).toContain('capacity 2 cores');
    }
    expect(report.out).toContain('ordinary jobs');
    expect(report.out).toContain('fresh jobs');
    expect(report.out).not.toContain(`fresh:${hostname()}`);
    ordinary.kill('SIGTERM');
    await exited(ordinary, ordinaryDone);
    expect((await ordinaryDone).code).toBe(143);
    expect(f.poster.cli(['doctor'], f.env).out).toContain('fresh jobs');
    expect(f.poster.cli(['doctor'], f.env).out).not.toContain('ordinary jobs');
    // Only matching kinds suppress support warnings.
    expect(f.post().out).toContain('no live worker takes');
    expect(f.post('--fresh').out).not.toContain('no live fresh worker');
    const deadline = Date.now() + 30_000;
    while (true) {
      const rows = await f.sql`SELECT host, seen_at::text AS seen_at FROM workers`;
      expect(rows).toHaveLength(1);
      if (
        rows[0].seen_at !==
        initial.find((row: { host: string }) => row.host === rows[0].host)?.seen_at
      )
        break;
      if (Date.now() > deadline) throw new Error('fresh registration did not refresh');
      await Bun.sleep(100);
    }
    fresh.kill('SIGTERM');
    await exited(fresh, freshDone);
    expect((await freshDone).code).toBe(143);
    expect(await f.sql`SELECT host FROM workers`).toHaveLength(0);
    freshText = '';
    fresh = freshClone.spawnCli(['work', '--fresh'], env);
    freshDone = watchOutput(fresh, (out) => {
      freshText = out;
    });
    await waitFor(async () => freshText.includes('waiting for jobs') || fresh.exitCode !== null);
    expect(fresh.exitCode).toBe(null);
    expect(f.poster.cli(['doctor'], f.env).out).toContain('fresh jobs');
  } finally {
    ordinary.kill('SIGTERM');
    fresh.kill('SIGTERM');
    await Promise.all([ordinaryDone, freshDone]);
  }
});

test('previous-release workers and waiting posters keep working on a current store', async () => {
  const f = await setup(postgres);
  // The store is created by this version: one created by the older worker is not migrated.
  expect(f.poster.cli(['plan'], f.env).code).toBe(0);
  await f.sql`DROP TABLE host_minutes`;
  await f.sql`DELETE FROM schema_stamps`;
  const current = launch(f.worker, ['work'], { ...f.workerEnv, FAST_CLOCK_MS: '20000' });
  await waitFor(async () => current.out().includes('waiting for jobs'));
  await waitFor(async () => (await f.sql`SELECT 1 FROM host_minutes`).length > 0);
  current.child.kill('SIGTERM');
  await exited(current.child, current.done);
  const oldCli = new URL('../node_modules/proof-previous/src/cli.ts', import.meta.url).pathname;
  const old = (repo: typeof f.worker, args: string[], env: typeof f.env) =>
    Bun.spawn([process.execPath, '--no-env-file', oldCli, ...args], {
      cwd: repo.path,
      env: repo.cliEnv(env),
      stdout: 'pipe',
      stderr: 'pipe',
    });
  const worker = old(f.worker, ['work'], f.workerEnv);
  let text = '';
  const worked = watchOutput(worker, (out) => {
    text = out;
  });
  try {
    await waitFor(async () => text.includes('waiting for jobs'));
    const doctor = f.poster.cli(['doctor'], f.env);
    expect(doctor.code, doctor.err).toBe(0);
    expect(doctor.out).toContain('proof 0.60.2; live');
    expect(await f.sql`SELECT no_room FROM workers`).toEqual([{ no_room: null }]);
    f.poster.git('push', 'origin', 'HEAD:refs/heads/posted');
    const poster = old(f.poster, ['post', '--wait'], f.env);
    const posted = await output(poster);
    expect(posted.code, posted.err).toBe(0);
    expect(posted.out).toContain('green on');
    const targeted = f.post('--on', process.platform);
    expect(targeted.code, targeted.err).toBe(0);
    const [target] = await f.sql`SELECT id FROM jobs WHERE outcome IS NULL`;
    f.poster.commit({ input: 'current poster' });
    await f.sql`INSERT INTO results (project, task, key, outcome, seconds, cpu_seconds, peak_gb, host, "commit", dirty, finished_at)
      VALUES ('work', 'a', 'measured', 'green', 2, 2, 1, 'host', 'old', 0, '2026-12-28')`;
    const current = f.post('--priority', 'background');
    expect(current.code, current.err).toBe(0);
    await waitFor(
      async () =>
        (await f.sql`SELECT outcome FROM jobs ORDER BY id DESC LIMIT 1`)[0]?.outcome === 'green',
    );
    const [job] =
      await f.sql`SELECT class, expected_seconds, peak_gb FROM jobs ORDER BY id DESC LIMIT 1`;
    expect(job.class).toBe('background');
    expect(job.expected_seconds).toBeGreaterThan(0);
    expect(job.peak_gb).toBeGreaterThanOrEqual(1);
    expect(text).not.toContain('key differs from posted key');
    expect(await f.sql`SELECT outcome, claim_host FROM jobs WHERE id = ${target.id}`).toEqual([
      { outcome: null, claim_host: null },
    ]);
    const currentWorker = clone(f.source);
    const before = (await f.sql`SELECT id FROM results`).length;
    const validated = currentWorker.cli(['work', '--once'], {
      ...f.workerEnv,
      PROOF_STATE_DIR: directory(),
    });
    expect(validated.code, validated.err).toBe(0);
    expect(await f.sql`SELECT outcome FROM jobs WHERE id = ${target.id}`).toEqual([
      { outcome: 'green' },
    ]);
    expect(await f.sql`SELECT id FROM results`).toHaveLength(before + 1);
  } finally {
    worker.kill('SIGTERM');
    await worked;
  }
});

test('waiting ordinary and fresh jobs report only their own live worker kind', async () => {
  const f = await setup(postgres);
  expect(f.poster.cli(['plan'], f.env).code).toBe(0);
  await f.sql`INSERT INTO workers (project, host, platform, capacity, claimed, proof_version, seen_at, no_room)
    VALUES ('work', 'remote-host', ${process.platform}, 2, 0, 'test', clock_timestamp(), 'host is full'),
    ('work', ${hostname()}, ${process.platform}, 2, 0, 'test', clock_timestamp(), 'own host full'),
    ('work', 'fresh:remote-host', ${`fresh:${process.platform}`}, 2, 0, 'test', clock_timestamp(), NULL)`;
  f.poster.git('push', 'origin', 'HEAD:refs/heads/posted');
  const minute = join(f.poster.path, '.git/minute');
  const env = { ...f.env, FAST_CLOCK_MINUTE: minute };
  const ordinary = launch(f.poster, ['post', '--wait'], env);
  const fresh = launch(f.poster, ['post', '--fresh', '--wait'], env);
  const posted = [ordinary, fresh];
  await waitFor(async () => {
    const stopped = posted.find(({ child }) => child.exitCode !== null);
    if (stopped) throw new Error(`post exited ${stopped.child.exitCode}: ${stopped.err()}`);
    return posted.every(({ out }) => out().includes('posted job'));
  });
  writeFileSync(minute, '');
  await waitFor(
    async () => ordinary.out().includes('waiting:') && fresh.out().includes('waiting:'),
  );
  const line = (text: string) => text.split('\n').find((line) => line.startsWith('waiting:'));
  expect(line(ordinary.out())).toContain('remote-host (host is full)');
  expect(line(ordinary.out())).toContain('(own host full)');
  expect(line(fresh.out())).not.toContain('remote-host');
  expect(line(fresh.out())).not.toContain('no live');
});
