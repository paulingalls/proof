import { afterAll, beforeAll, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { version } from '../package.json';
import { signalProcess } from '../src/process-signal';
import { exited, output, Postgres, waitFor, watchOutput } from './support/postgres';
import { directory, setup, task } from './support/work';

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
    a: task(`touch '${control}/ready'; while test ! -f '${control}/release'; do sleep 0.1; done`),
    b: task('true', { platforms: ['darwin', 'linux'] }),
  });
  const env = { ...f.workerEnv, PROOF_CPUS: '2' };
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
    expect(line).toContain(process.platform);
    expect(line).toContain('capacity 2 cores');
    expect(line).toContain('claimed 1.0 cores');
    expect(line).toContain(`proof ${version}`);
    expect(line).toContain('live; last seen');
    expect(report.out).not.toContain('foreign-host');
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

test('a killed host stops its idle worker as SIGTERM; an unhosted worker stays alive', async () => {
  const f = await setup(postgres);
  const control = directory();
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
