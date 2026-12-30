import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { Postgres, waitFor } from './support/postgres';
import { Repo } from './support/repo';
import { waitFile } from './support/wait-file';
import { directory, gated, launch, setup, task } from './support/work';

const postgres = new Postgres();
const repos: Repo[] = [];
const children: ReturnType<Repo['spawnCli']>[] = [];
const groups = new Set<number>();
beforeAll(() => postgres.start(), 180_000);
afterAll(() => postgres.close());
afterEach(async () => {
  for (const repo of repos) {
    const control = join(repo.path, '.git/control');
    if (existsSync(control))
      for (const name of readdirSync(control).filter((name) => name.startsWith('start-')))
        groups.add(Number(name.split('-').at(-1)));
  }
  for (const child of children.splice(0)) {
    if (child.exitCode === null) {
      signal(child.pid, 'SIGCONT');
      child.kill('SIGKILL');
    }
    await child.exited;
  }
  for (const pid of groups) signal(-pid, 'SIGKILL');
  groups.clear();
  for (const repo of repos.splice(0)) repo.close();
});
function signal(pid: number, name: NodeJS.Signals) {
  try {
    process.kill(pid, name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}
function clone(source?: Repo) {
  const repo = new Repo(source);
  repos.push(repo);
  return repo;
}
async function fixture(names = ['a']) {
  const source = clone();
  const control = join(source.path, '.git/control');
  mkdirSync(control);
  const tasks = Object.fromEntries(
    names.map((name) => [
      name,
      {
        run: `touch '${control}/start-${name}-'$$; ${waitFile(control, 'release-$$', 0.05)}`,
        inputs: ['input'],
        platforms: [process.platform],
      },
    ]),
  );
  source.commit({
    'proof.yaml': JSON.stringify({ version: 1, project: 'recovery', tasks }),
    input: 'x',
  });
  const poster = clone(source);
  const { PROOF_STORE, sql } = await postgres.database();
  const env = (repo: Repo) => ({ PROOF_STORE, PROOF_STATE_DIR: join(repo.path, '.git/state') });
  poster.git('push', 'origin', 'HEAD:refs/heads/posted');
  const posted = poster.cli(['post'], env(poster));
  expect(posted.code, posted.err).toBe(0);
  function spawn(repo: Repo, args: string[], clock = {}) {
    const child = repo.spawnCli(args, { ...env(repo), ...clock });
    children.push(child);
    let err = '';
    const stderr = (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of child.stderr) err += decoder.decode(chunk, { stream: true });
      err += decoder.decode();
      return err;
    })();
    const result = Promise.all([child.exited, new Response(child.stdout).text(), stderr]).then(
      ([code, out, err]) => ({ code, out, err }),
    );
    return { child, result, stderr: () => err };
  }
  // Renews every half second instead of every twenty.
  const work = () => spawn(clone(source), ['work', '--once'], { FAST_CLOCK_MS: '20000' });
  const starts = () => readdirSync(control).filter((name) => name.startsWith('start-'));
  async function started(count: number) {
    await waitFor(async () => starts().length === count);
    const pids = starts().map((name) => Number(name.split('-').at(-1)));
    for (const pid of pids) groups.add(pid);
    return pids;
  }
  const release = (pid: number) => writeFileSync(join(control, `release-${pid}`), '');
  const age = () =>
    sql`UPDATE jobs SET renewed_at = NULL, claimed_at = (clock_timestamp() - interval '91 seconds')::text WHERE outcome IS NULL AND claim_token IS NOT NULL`;
  return {
    sql,
    work,
    starts,
    started,
    release,
    age,
    waiter: () => spawn(poster, ['post', '--wait']),
  };
}
async function done(run: ReturnType<Awaited<ReturnType<typeof fixture>>['work']>) {
  await waitFor(async () => run.child.exitCode !== null);
  return run.result;
}
async function kill(run: Parameters<typeof done>[0], pid: number) {
  run.child.kill('SIGKILL');
  signal(-pid, 'SIGKILL');
  await run.child.exited;
  await run.result;
}

test('a killed worker lease is offered to a replacement after 90 seconds', async () => {
  const f = await fixture();
  const waiter = f.waiter();
  const first = f.work();
  const [pid] = await f.started(1);
  const [old] = await f.sql`SELECT claim_token FROM jobs`;
  await kill(first, pid as number);
  await f.age();
  const second = f.work();
  const pids = await f.started(2);
  const [replacement] = await f.sql`SELECT claim_token FROM jobs`;
  expect(replacement.claim_token).not.toBe(old.claim_token);
  f.release(pids.find((value) => value !== pid) as number);
  expect((await done(second)).code).toBe(0);
  const result = await done(waiter);
  expect(result.code, result.err).toBe(0);
  expect(result.out.match(/finished job/g)).toHaveLength(1);
  expect(await f.sql`SELECT outcome FROM jobs`).toEqual([{ outcome: 'green' }]);
});

test('the third lapsed lease ends a waiting post as incomplete without fabricating results', async () => {
  const f = await fixture();
  const waiter = f.waiter();
  const dead = new Set<number>();
  for (let attempt = 1; attempt <= 3; attempt++) {
    const worker = f.work();
    const pids = await f.started(attempt);
    const pid = pids.find((pid) => !dead.has(pid)) as number;
    await kill(worker, pid);
    dead.add(pid);
    await f.age();
  }
  const result = await done(waiter);
  expect(result.code, result.err).toBe(1);
  expect(result.out.match(/finished job/g)).toHaveLength(1);
  expect(result.out).toContain(`a incomplete on ${hostname()}`);
  expect(result.out).toContain('no log reached the store: three lapsed leases; no worker result');
  const [job] = await f.sql`SELECT outcome, finishing_host, finished_at FROM jobs`;
  expect(job.outcome).toBe('incomplete');
  expect(job.finishing_host).toBe(hostname());
  expect(job.finished_at).toBeTruthy();
  expect(await f.sql`SELECT * FROM results`).toHaveLength(0);
  expect(await f.sql`SELECT * FROM proofs`).toHaveLength(0);
});

test('a working worker keeps both jobs beyond ninety seconds and finishes each once', async () => {
  const f = await fixture(['a', 'b']);
  const waiter = f.waiter();
  const first = f.work();
  const pids = await f.started(2);
  const claims = await f.sql`SELECT id, claim_token FROM jobs ORDER BY id`;
  // Claimed over ninety seconds ago: only the renewals keep the claims.
  await f.sql`UPDATE jobs SET claimed_at = (clock_timestamp() - interval '95 seconds')::text,
    renewed_at = clock_timestamp() - interval '80 seconds'`;
  await waitFor(
    async () =>
      (await f.sql`SELECT id FROM jobs WHERE renewed_at > clock_timestamp() - interval '5 seconds'`)
        .length === 2,
  );
  const second = f.work();
  await waitFor(async () => second.child.exitCode !== null || f.starts().length !== 2);
  expect(f.starts()).toHaveLength(2);
  expect((await done(second)).code).toBe(0);
  expect(await f.sql`SELECT id, claim_token FROM jobs ORDER BY id`).toEqual(claims);
  for (const pid of pids) f.release(pid);
  expect((await done(first)).code).toBe(0);
  const result = await done(waiter);
  expect(result.code, result.err).toBe(0);
  expect(result.out.match(/finished job/g)).toHaveLength(2);
  expect(await f.sql`SELECT task, outcome FROM results ORDER BY task`).toEqual([
    { task: 'a', outcome: 'green' },
    { task: 'b', outcome: 'green' },
  ]);
});

for (const code of ['57P01', 'P0001'])
  test(`a renewal outage ${code} is reported and retried without surrendering the claim`, async () => {
    const f = await fixture();
    await f.sql.unsafe('CREATE SEQUENCE renewal_fail');
    await f.sql.unsafe(`CREATE FUNCTION fail_renewal() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF nextval('renewal_fail') = 1 THEN
          RAISE EXCEPTION 'injected renewal outage' USING ERRCODE = '${code}';
        END IF;
        RETURN NEW;
      END $$`);
    await f.sql.unsafe(`CREATE TRIGGER renewal_outage BEFORE UPDATE OF renewed_at ON jobs
      FOR EACH ROW WHEN (NEW.renewed_at IS NOT NULL) EXECUTE FUNCTION fail_renewal()`);
    const worker = f.work();
    const [pid] = await f.started(1);
    const [claimed] = await f.sql`SELECT claim_token FROM jobs`;
    await waitFor(async () => worker.stderr().includes('injected renewal outage'));
    expect(worker.stderr()).not.toContain('ownership lost');
    await waitFor(
      async () => (await f.sql`SELECT id FROM jobs WHERE renewed_at IS NOT NULL`).length === 1,
    );
    expect(await f.sql`SELECT claim_token FROM jobs`).toEqual([claimed]);
    f.release(pid as number);
    const result = await done(worker);
    expect(result.code, result.err).toBe(0);
    expect(result.err.match(/injected renewal outage/g)).toHaveLength(1);
    expect(await f.sql`SELECT outcome FROM jobs`).toEqual([{ outcome: 'green' }]);
  }, 60_000);

test('a late ordinary result cannot finish the replacement claim', async () => {
  const f = await fixture();
  const waiter = f.waiter();
  const first = f.work();
  const [oldPid] = await f.started(1);
  signal(first.child.pid, 'SIGSTOP');
  try {
    await f.age();
    const second = f.work();
    const pids = await f.started(2);
    const [replacement] = await f.sql`SELECT claim_token FROM jobs`;
    signal(first.child.pid, 'SIGCONT');
    f.release(oldPid as number);
    const late = await done(first);
    expect(late.code, late.err).toBe(0);
    expect(late.err).toContain('another worker took it over');
    expect(late.err).toContain('its result stays an ordinary result');
    expect(late.out).not.toContain('finished job');
    expect(late.out).not.toContain('returned job');
    expect(await f.sql`SELECT outcome FROM results`).toEqual([{ outcome: 'green' }]);
    expect(await f.sql`SELECT outcome, claim_token FROM jobs`).toEqual([
      { outcome: null, claim_token: replacement.claim_token },
    ]);
    f.release(pids.find((pid) => pid !== oldPid) as number);
    const finished = await done(second);
    expect(finished.code, finished.err).toBe(0);
    expect(finished.out).toContain('finished job');
    expect(await f.sql`SELECT outcome, claim_token FROM jobs`).toEqual([
      { outcome: 'green', claim_token: replacement.claim_token },
    ]);
    expect(await f.sql`SELECT outcome FROM results`).toEqual([
      { outcome: 'green' },
      { outcome: 'green' },
    ]);
    const watched = await done(waiter);
    expect(watched.code, watched.err).toBe(0);
    expect(watched.out.match(/finished job/g)).toHaveLength(1);
  } finally {
    signal(first.child.pid, 'SIGCONT');
  }
});

test('renewal notices a superseded identity while its task is still running', async () => {
  const f = await fixture();
  const first = f.work();
  await f.started(1);
  signal(first.child.pid, 'SIGSTOP');
  try {
    await f.age();
    f.work();
    await f.started(2);
    const [replacement] = await f.sql`SELECT claim_token FROM jobs`;
    signal(first.child.pid, 'SIGCONT');
    const deadline = Date.now() + 25_000;
    while (!first.stderr().includes('another worker took it over') && Date.now() < deadline)
      await Bun.sleep(50);
    expect(first.stderr()).toContain('another worker took it over');
    expect(first.child.exitCode).toBeNull();
    expect(await f.sql`SELECT outcome, claim_token FROM jobs`).toEqual([
      { outcome: null, claim_token: replacement.claim_token },
    ]);
  } finally {
    signal(first.child.pid, 'SIGCONT');
  }
}, 40_000);

test('does not blame a job for a tree its worker setup changed', async () => {
  const worker = { setup: 'echo x >> package.json', inputs: ['input'] };
  const f = await setup(postgres, { a: task('true') }, { worker });
  const commit = f.poster.commit({ 'package.json': '{}' });
  expect(f.post().code).toBe(0);
  expect(f.work().err).toBe(
    `work: package.json changed in ${commit}; before its jobs ran: by worker setup or an earlier provider stop\n`,
  );
});

test('names possible tree-changing jobs once and still refuses the next checkout', async () => {
  const control = directory();
  const f = await setup(
    postgres,
    {
      a: task(gated(control, 'a'), { needs: ['p'] }),
      b: task(gated(control, 'b'), { needs: ['q'] }),
    },
    { providers: { p: { start: 'echo x >> package.json' }, q: { start: 'true' } } },
  );
  const commit = f.poster.commit({ 'package.json': '{}' });
  expect(f.post().code).toBe(0);
  const jobs = await f.sql`SELECT id, task FROM jobs ORDER BY task`;
  const worker = launch(f.worker, ['work'], { ...f.workerEnv, PROOF_CPUS: '2' });
  try {
    await waitFor(async () => existsSync(join(control, 'a')) && existsSync(join(control, 'b')));
    const next = f.poster.commit({ input: 'new' });
    expect(f.post().code).toBe(0);
    writeFileSync(join(control, 'release-a'), '');
    await waitFor(
      async () =>
        (await f.sql`SELECT outcome FROM jobs WHERE id = ${jobs[0].id}`)[0]?.outcome === 'green',
    );
    expect(worker.err()).toContain(
      `work: package.json changed in ${commit}; one of these changed it: completed job ${jobs[0].id} a, needs p; running job ${jobs[1].id} b, needs q\n`,
    );
    writeFileSync(join(control, 'release-b'), '');
    const result = await worker.done;
    expect(result.code, result.err).toBe(2);
    expect(result.err).toContain('work requires a clean tree: package.json');
    expect(result.err.match(/one of these changed it/g)).toHaveLength(1);
    expect(await f.sql`SELECT claim_host FROM jobs WHERE "commit" = ${next}`).toEqual([
      { claim_host: null },
      { claim_host: null },
    ]);
  } finally {
    for (const id of ['a', 'b']) writeFileSync(join(control, `release-${id}`), '');
  }
});
