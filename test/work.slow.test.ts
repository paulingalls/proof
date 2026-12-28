import { Database } from 'bun:sqlite';
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { output, Postgres, waitFor, watchOutput } from './support/postgres';
import { Repo } from './support/repo';

const postgres = new Postgres(true);
const repos: Repo[] = [];
const paths: string[] = [];
beforeAll(async () => {
  await postgres.start();
}, 180_000);
afterAll(async () => {
  await postgres.close();
});
afterEach(() => {
  for (const repo of repos.splice(0)) repo.close();
  for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true });
});
function directory() {
  const path = mkdtempSync(join(tmpdir(), 'proof-work-'));
  paths.push(path);
  return path;
}
function clone(source?: Repo) {
  const repo = new Repo(source);
  repos.push(repo);
  return repo;
}
const task = (run = 'true', extra = {}) => ({
  run,
  inputs: ['input'],
  platforms: [process.platform],
  ...extra,
});
const document = (tasks: Record<string, unknown>, extra = {}) =>
  JSON.stringify({ version: 1, project: 'work', tasks, ...extra });
async function setup(tasks: Record<string, unknown> = { a: task() }, extra = {}) {
  const source = clone();
  source.commit({ 'proof.yaml': document(tasks, extra), input: 'old' });
  const poster = clone(source);
  const worker = clone(source);
  const { PROOF_STORE, sql } = await postgres.database();
  const env = { PROOF_STORE, PROOF_STATE_DIR: directory() };
  const workerEnv = { PROOF_STORE, PROOF_STATE_DIR: directory() };
  const post = (...args: string[]) => {
    poster.git('push', 'origin', 'HEAD:refs/heads/posted');
    return poster.cli(['post', ...args], env);
  };
  const work = () => worker.cli(['work', '--once'], workerEnv);
  return { source, poster, worker, sql, env, workerEnv, post, work };
}
test('work refuses dirty checkouts, invalid options and missing or unreachable sharing before claims', async () => {
  const f = await setup();
  expect(f.post().code).toBe(0);
  for (const kind of ['tracked', 'staged', 'untracked']) {
    const worker = clone(f.source);
    worker.write(kind === 'untracked' ? 'new' : 'input', 'dirty');
    if (kind === 'staged') worker.git('add', '.');
    const result = worker.cli(['work', '--once'], f.workerEnv);
    expect(result.code).toBe(2);
    expect(result.err).toContain('work requires a clean tree');
  }
  for (const args of [['--bad'], ['--once', '--once'], ['extra']]) {
    const result = f.worker.cli(['work', ...args], f.workerEnv);
    expect(result.code).toBe(2);
    expect(result.err).toContain('usage: proof work [--once]');
  }
  const missing = f.worker.cli(['work', '--once'], { PROOF_STATE_DIR: directory() });
  expect(missing.code).toBe(2);
  expect(missing.err).toContain('work requires a shared store');
  const config = directory();
  mkdirSync(join(config, 'proof'));
  writeFileSync(join(config, 'proof/store'), `${f.env.PROOF_STORE}\nother-project\n`);
  const excluded = f.worker.cli(['work', '--once'], {
    PROOF_STATE_DIR: directory(),
    XDG_CONFIG_HOME: config,
  });
  expect(excluded.code).toBe(2);
  expect(excluded.err).toContain("project 'work' is not listed");
  const offline = f.worker.cli(['work', '--once'], {
    ...f.workerEnv,
    PROOF_STORE: 'postgres://127.0.0.1:1/missing',
  });
  expect(offline.code).toBe(2);
  expect(offline.err).toContain('Postgres store');
  expect(offline.err).not.toContain('using this machine');
  expect(await f.sql`SELECT claim_host, outcome FROM jobs`).toEqual([
    { claim_host: null, outcome: null },
  ]);
});
test('a clean worker with no jobs exits zero', async () => {
  const f = await setup();
  const result = f.work();
  expect(result.code).toBe(0);
  expect(result.err).toBe('');
});
test('reopens a pre-extension registry and executes a legacy writer job', async () => {
  const f = await setup();
  const [{ key }] = JSON.parse(f.poster.cli(['plan', '--json'], f.env).out);
  await f.sql`ALTER TABLE jobs DROP COLUMN IF EXISTS claim_token`;
  await f.sql`ALTER TABLE jobs DROP COLUMN IF EXISTS rerun_reason`;
  const commit = f.poster.git('rev-parse', 'HEAD');
  await f.sql`INSERT INTO jobs (project, "commit", task, key, platforms, poster_host, posted_at) VALUES ('work', ${commit}, 'a', ${key}, ${JSON.stringify([process.platform])}, 'legacy-poster', '2026-12-27')`;
  expect(f.work().code).toBe(0);
  expect(await f.sql`SELECT outcome, poster_host, rerun_reason FROM jobs`).toEqual([
    { outcome: 'green', poster_host: 'legacy-poster', rerun_reason: null },
  ]);
});
test('fetches the posted commit, uses ordinary sandboxes and publishes each task outcome', async () => {
  const control = directory();
  const f = await setup(
    {
      a: task(`test ! -f proof.yaml && cat input > '${control}/bytes'`),
      red: task('exit 1'),
      blocked: task('true', { needs: ['broken'] }),
      foreign: task(`touch '${control}/foreign'`, {
        platforms: [process.platform === 'darwin' ? 'linux' : 'darwin'],
      }),
    },
    { providers: { broken: { start: 'exit 1' } } },
  );
  const commit = f.poster.commit({ input: 'posted' });
  expect(f.post().code).toBe(0);
  const result = f.work();
  expect(result).toMatchObject({ code: 1 });
  expect(result.err).toBe('');
  expect(readFileSync(join(control, 'bytes'), 'utf8')).toBe('posted');
  expect(existsSync(join(control, 'foreign'))).toBe(false);
  expect(f.worker.git('rev-parse', 'HEAD')).toBe(commit);
  expect(await f.sql`SELECT task, outcome, finishing_host FROM jobs ORDER BY task`).toEqual([
    { task: 'a', outcome: 'green', finishing_host: hostname() },
    { task: 'blocked', outcome: 'incomplete', finishing_host: hostname() },
    { task: 'foreign', outcome: null, finishing_host: null },
    { task: 'red', outcome: 'red', finishing_host: hostname() },
  ]);
  expect(await f.sql`SELECT task, outcome, "commit", host FROM results ORDER BY task`).toEqual([
    { task: 'a', outcome: 'green', commit, host: hostname() },
    { task: 'blocked', outcome: 'incomplete', commit, host: hostname() },
    { task: 'red', outcome: 'red', commit, host: hostname() },
  ]);
  expect(f.poster.cli(['plan'], f.env).out).toContain('PROVEN a');
  expect(f.poster.cli(['plan'], f.env).out).toContain('REFUSED red');
});
test('claims no jobs for another project or another platform', async () => {
  const f = await setup();
  expect(f.post().code).toBe(0);
  await f.sql`UPDATE jobs SET project = 'other'`;
  expect(f.work().code).toBe(0);
  await f.sql`UPDATE jobs SET project = 'work', platforms = ${JSON.stringify([process.platform === 'darwin' ? 'linux' : 'darwin'])}`;
  expect(f.work().code).toBe(0);
  expect(await f.sql`SELECT claim_host, outcome FROM jobs`).toEqual([
    { claim_host: null, outcome: null },
  ]);
  expect(await f.sql`SELECT * FROM results`).toHaveLength(0);
  await f.sql`UPDATE jobs SET platforms = ${JSON.stringify([process.platform])}`;
  expect(f.work().code).toBe(0);
  expect(await f.sql`SELECT outcome FROM jobs`).toEqual([{ outcome: 'green' }]);
});
test('reuses a newly shared proof naming its proving host and refuses a newly unchanged red', async () => {
  const control = directory();
  const f = await setup(
    { a: task(`touch '${control}/task'`, { needs: ['p'] }), red: task(`touch '${control}/red'`) },
    { providers: { p: { start: `touch '${control}/provider'` } } },
  );
  expect(f.post().code).toBe(0);
  expect(f.poster.cli(['record', 'a', '--outcome', 'green'], f.env).code).toBe(0);
  expect(f.poster.cli(['record', 'red', '--outcome', 'red'], f.env).code).toBe(0);
  await f.sql`UPDATE results SET host = 'proving-host' WHERE task = 'a'`;
  const result = f.work();
  expect(result.code).toBe(1);
  expect(result.out).toContain('a green on proving-host');
  expect(result.out).toContain('REFUSED red');
  for (const marker of ['task', 'red', 'provider'])
    expect(existsSync(join(control, marker))).toBe(false);
  expect(await f.sql`SELECT * FROM results`).toHaveLength(2);
  expect(await f.sql`SELECT task, outcome, finishing_host FROM jobs ORDER BY task`).toEqual([
    { task: 'a', outcome: 'green', finishing_host: 'proving-host' },
    { task: 'red', outcome: 'red', finishing_host: hostname() },
  ]);
});

test('declines mismatched or unavailable dimension keys without providers and another worker can finish', async () => {
  const control = directory();
  const f = await setup(
    { a: task(`touch '${control}/task'`, { dimensions: ['tool'], needs: ['p'] }) },
    {
      dimensions: { tool: 'test "$TOOL" != fail && printf "%s" "$TOOL"' },
      providers: { p: { start: `touch '${control}/provider'` } },
    },
  );
  f.poster.git('push', 'origin', 'HEAD:refs/heads/posted');
  expect(f.poster.cli(['post'], { ...f.env, TOOL: 'posted' }).code).toBe(0);
  for (const TOOL of ['different', 'fail']) {
    const result = f.worker.cli(['work', '--once'], { ...f.workerEnv, TOOL });
    expect(result.code).toBe(0);
    expect(result.out).toContain('a: key differs from posted key');
    expect(await f.sql`SELECT claim_host, outcome FROM jobs`).toEqual([
      { claim_host: null, outcome: null },
    ]);
    for (const marker of ['task', 'provider'])
      expect(existsSync(join(control, marker))).toBe(false);
  }
  expect(f.worker.cli(['work', '--once'], { ...f.workerEnv, TOOL: 'posted' }).code).toBe(0);
  expect(await f.sql`SELECT outcome FROM jobs`).toEqual([{ outcome: 'green' }]);
});

test('two workers claim one job exactly once', async () => {
  const control = directory();
  const f = await setup({
    a: task(
      `echo run >> '${control}/runs'; touch '${control}/ready'; while [ ! -f '${control}/release' ]; do sleep 0.05; done`,
    ),
  });
  expect(f.post().code).toBe(0);
  const second = clone(f.source);
  await f.sql`BEGIN`;
  await f.sql`LOCK TABLE jobs IN ACCESS EXCLUSIVE MODE`;
  const [{ pid: blocker }] = await f.sql`SELECT pg_backend_pid() AS pid`;
  const observer = postgres.connect(f.env.PROOF_STORE);
  const children = [
    f.worker.spawnCli(['work', '--once'], f.workerEnv),
    second.spawnCli(['work', '--once'], { ...f.workerEnv, PROOF_STATE_DIR: directory() }),
  ];
  try {
    await waitFor(
      async () =>
        (
          await observer`WITH RECURSIVE blocked(pid) AS (
            SELECT pid FROM pg_stat_activity WHERE ${blocker} = ANY(pg_blocking_pids(pid))
            UNION
            SELECT activity.pid FROM pg_stat_activity activity JOIN blocked
              ON blocked.pid = ANY(pg_blocking_pids(activity.pid))
          ) SELECT pid FROM blocked`
        ).length === 2,
    );
    await f.sql`ROLLBACK`;
    await waitFor(async () => existsSync(join(control, 'ready')));
    writeFileSync(join(control, 'release'), '');
    for (const child of children) {
      await waitFor(async () => child.exitCode !== null);
      expect((await output(child)).code).toBe(0);
    }
    expect(readFileSync(join(control, 'runs'), 'utf8')).toBe('run\n');
    expect(await f.sql`SELECT * FROM results`).toHaveLength(1);
  } finally {
    await f.sql`ROLLBACK`;
    for (const child of children) {
      child.kill('SIGKILL');
      await child.exited;
    }
  }
});

test('a green result without a published proof leaves the job open', async () => {
  const f = await setup({ a: task('echo changed > "$TARGET"', { env: ['TARGET'] }) });
  const TARGET = join(f.worker.path, 'input');
  f.poster.git('push', 'origin', 'HEAD:refs/heads/posted');
  expect(f.poster.cli(['post'], { ...f.env, TARGET }).code).toBe(0);
  const result = f.worker.cli(['work', '--once'], { ...f.workerEnv, TARGET });
  expect(result.code).toBe(1);
  expect(result.out).toContain('no proof published');
  expect(await f.sql`SELECT outcome FROM results`).toEqual([{ outcome: 'green' }]);
  expect(await f.sql`SELECT * FROM proofs`).toHaveLength(0);
  expect(await f.sql`SELECT outcome, claim_host FROM jobs`).toEqual([
    { outcome: null, claim_host: null },
  ]);
});

test('stored rerun reasons reach only their tasks while a refused sibling runs nothing', async () => {
  const control = directory();
  const f = await setup({ a: task('true'), b: task('true'), c: task(`touch '${control}/c'`) });
  expect(f.post().code).toBe(0);
  for (const id of ['a', 'b', 'c'])
    expect(f.poster.cli(['record', id, '--outcome', 'red'], f.env).code).toBe(0);
  for (const id of ['a', 'b'])
    expect(f.post('--rerun-red', `reason ${id}`, '--tasks', id).code).toBe(0);
  const result = f.work();
  expect(result.code).toBe(1);
  expect(existsSync(join(control, 'c'))).toBe(false);
  expect(
    await f.sql`SELECT task, outcome, rerun_reason FROM results WHERE outcome = 'green' ORDER BY task`,
  ).toEqual([
    { task: 'a', outcome: 'green', rerun_reason: 'reason a' },
    { task: 'b', outcome: 'green', rerun_reason: 'reason b' },
  ]);
  expect(await f.sql`SELECT task, outcome FROM jobs ORDER BY task`).toEqual([
    { task: 'a', outcome: 'green' },
    { task: 'b', outcome: 'green' },
    { task: 'c', outcome: 'red' },
  ]);
});

test('rechecks the posted identity after provider startup changes the committed input', async () => {
  const control = directory();
  const f = await setup(
    {
      a: task(`touch '${control}/task'`, { needs: ['p'], lane: 'serial' }),
      b: task(`touch '${control}/task'`, { needs: ['q'], lane: 'serial' }),
    },
    {
      lanes: { serial: 1 },
      providers: {
        p: { start: 'echo changed > input; git add input; git commit -qm provider' },
        q: { start: `touch '${control}/q'` },
      },
    },
  );
  expect(f.post().code).toBe(0);
  const result = f.work();
  expect(result.code).toBe(0);
  expect(result.out).toContain('a: key differs from posted key');
  expect(existsSync(join(control, 'task'))).toBe(false);
  expect(existsSync(join(control, 'q'))).toBe(false);
  expect(await f.sql`SELECT outcome, claim_host FROM jobs`).toEqual(
    Array(2).fill({ outcome: null, claim_host: null }),
  );
  expect(await f.sql`SELECT * FROM results`).toHaveLength(0);
});

test('uncertain and offline results return their claims after sharing recovers and once terminates', async () => {
  const control = directory();
  const f = await setup({
    a: task(`touch '${control}/ready'; while [ ! -f '${control}/release' ]; do sleep 0.05; done`, {
      lane: 'solo',
    }),
    b: task('true', { lane: 'solo' }),
  });
  expect(f.post().code).toBe(0);
  const child = f.worker.spawnCli(['work', '--once'], f.workerEnv);
  const done = output(child);
  let stopped = false;
  try {
    await waitFor(async () => existsSync(join(control, 'ready')));
    postgres.stop();
    stopped = true;
    writeFileSync(join(control, 'release'), '');
    const db = new Database(join(f.workerEnv.PROOF_STATE_DIR, 'proof.db'));
    db.exec('PRAGMA busy_timeout = 1000');
    try {
      await waitFor(
        async () => (db.query('SELECT count(*) AS n FROM results').get() as { n: number }).n === 2,
      );
    } finally {
      db.close();
    }
    await postgres.restart();
    stopped = false;
    await waitFor(async () => child.exitCode !== null);
    const result = await done;
    expect(result.code, result.out + result.err).toBe(1);
    expect(result.out).toContain('sharing uncertain');
    expect(result.out).toContain('not shared');
    expect(result.out).not.toContain('finished job');
    expect(await f.sql`SELECT outcome, claim_host FROM jobs`).toEqual(
      Array(2).fill({ outcome: null, claim_host: null }),
    );
    expect(await f.sql`SELECT * FROM proofs`).toHaveLength(0);
    expect(f.poster.cli(['plan'], f.env).out).not.toMatch(/^PROVEN /m);
  } finally {
    child.kill('SIGKILL');
    await done;
    if (stopped) await postgres.restart();
  }
});

test('claims all eligible tasks of the earliest posted commit and drains them before the next checkout', async () => {
  const control = directory();
  const f = await setup(
    Object.fromEntries(
      ['a', 'b'].map((id) => [
        id,
        task(
          `cat input >> '${control}/${id}'; touch '${control}/ready-${id}'; while [ ! -f '${control}/release' ]; do sleep 0.05; done`,
          { dimensions: ['version'] },
        ),
      ]),
    ),
    { dimensions: { version: 'echo hit >> .git/dimensions; cat input' } },
  );
  const older = f.poster.git('rev-parse', 'HEAD');
  expect(f.post().code).toBe(0);
  const newer = f.poster.commit({ input: 'new' });
  expect(f.post().code).toBe(0);
  const child = f.worker.spawnCli(['work', '--once'], f.workerEnv);
  try {
    await waitFor(
      async () => existsSync(join(control, 'ready-a')) && existsSync(join(control, 'ready-b')),
    );
    expect(f.worker.git('rev-parse', 'HEAD')).toBe(older);
    const rows = await f.sql`SELECT "commit", claim_host FROM jobs ORDER BY id`;
    expect(rows.map((row: { claim_host: string | null }) => row.claim_host)).toEqual([
      hostname(),
      hostname(),
      null,
      null,
    ]);
    writeFileSync(join(control, 'release'), '');
    await waitFor(async () => child.exitCode !== null);
    expect((await output(child)).code).toBe(0);
    expect(f.worker.git('rev-parse', 'HEAD')).toBe(newer);
    for (const id of ['a', 'b']) expect(readFileSync(join(control, id), 'utf8')).toBe('oldnew');
    expect(await f.sql`SELECT outcome FROM jobs`).toEqual(Array(4).fill({ outcome: 'green' }));
    expect(readFileSync(join(f.worker.path, '.git/dimensions'), 'utf8')).toBe('hit\nhit\n');
  } finally {
    child.kill('SIGKILL');
    await child.exited;
  }
});

test('a waiting worker takes a later post and its real outcomes release post --wait', async () => {
  const f = await setup();
  f.poster.git('push', 'origin', 'HEAD:refs/heads/posted');
  let text = '';
  const worker = f.worker.spawnCli(['work'], f.workerEnv);
  const done = watchOutput(worker, (out) => {
    text = out;
  });
  let waiter: ReturnType<Repo['spawnCli']> | undefined;
  try {
    await waitFor(async () => text.includes('waiting for jobs'));
    waiter = f.poster.spawnCli(['post', '--wait'], f.env);
    const waited = output(waiter);
    await waitFor(async () => waiter?.exitCode !== null);
    const result = await waited;
    expect(result.code).toBe(0);
    expect(result.out).toContain(`a green on ${hostname()}`);
    expect(result.out.match(/finished job/g)).toHaveLength(1);
    expect(f.poster.cli(['plan'], f.env).out).toContain('PROVEN a');
    worker.kill('SIGTERM');
    await waitFor(async () => worker.exitCode !== null);
    expect((await done).code).toBe(143);
  } finally {
    worker.kill('SIGKILL');
    await done;
    waiter?.kill('SIGKILL');
    await waiter?.exited;
  }
  f.poster.commit({ input: 'once' });
  f.poster.git('push', 'origin', 'HEAD:refs/heads/posted');
  text = '';
  const queued = f.poster.spawnCli(['post', '--wait'], f.env);
  const queuedDone = watchOutput(queued, (out) => {
    text = out;
  });
  let once: ReturnType<Repo['spawnCli']> | undefined;
  try {
    await waitFor(async () => text.includes('posted job'));
    once = f.worker.spawnCli(['work', '--once'], f.workerEnv);
    const onceDone = output(once);
    await waitFor(async () => once?.exitCode !== null);
    expect((await onceDone).code).toBe(0);
    await waitFor(async () => queued.exitCode !== null);
    expect((await queuedDone).out).toContain(`a green on ${hostname()}`);
    expect(queued.exitCode).toBe(0);
  } finally {
    once?.kill('SIGKILL');
    await once?.exited;
    queued.kill('SIGKILL');
    await queuedDone;
  }
});

for (const active of [false, true])
  test(`signals clean up worker claims and providers; active=${active}`, async () => {
    for (const [signal, code] of [
      ['SIGINT', 130],
      ['SIGTERM', 143],
      ['SIGHUP', 129],
    ] as const) {
      const control = directory();
      const f = await setup(
        { a: task(`touch '${control}/ready'; sleep 100`, { needs: ['p'] }) },
        { providers: { p: { start: 'true', stop: `touch '${control}/stopped'` } } },
      );
      if (active) expect(f.post().code).toBe(0);
      let text = '';
      const child = f.worker.spawnCli(['work'], f.workerEnv);
      const done = watchOutput(child, (out) => {
        text = out;
      });
      try {
        await waitFor(async () =>
          active ? existsSync(join(control, 'ready')) : text.includes('waiting for jobs'),
        );
        child.kill(signal);
        await waitFor(async () => child.exitCode !== null);
        expect((await done).code).toBe(code);
        expect(
          await f.sql`SELECT * FROM jobs WHERE outcome IS NULL AND claim_host IS NOT NULL`,
        ).toHaveLength(0);
        if (active) expect(existsSync(join(control, 'stopped'))).toBe(true);
      } finally {
        child.kill('SIGKILL');
        await done;
      }
    }
  });
