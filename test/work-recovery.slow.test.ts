import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { output, Postgres, waitFor } from './support/postgres';
import { Repo } from './support/repo';

const postgres = new Postgres();
const repos: Repo[] = [];
const children: ReturnType<Repo['spawnCli']>[] = [];
const groups = new Set<number>();
beforeAll(() => postgres.start(), 180_000);
afterAll(() => postgres.close());
afterEach(async () => {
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
        run: `echo $$ > '${control}/start-${name}-'$$; while [ ! -f '${control}/release-'$$ ]; do sleep 0.05; done`,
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
  function spawn(repo: Repo, args: string[]) {
    const child = repo.spawnCli(args, env(repo));
    children.push(child);
    return { child, result: output(child) };
  }
  const work = () => spawn(clone(source), ['work', '--once']);
  const starts = () => readdirSync(control).filter((name) => name.startsWith('start-'));
  async function started(count: number) {
    await waitFor(async () => starts().length === count);
    const pids = starts().map((name) => Number(readFileSync(join(control, name), 'utf8')));
    for (const pid of pids) groups.add(pid);
    return pids;
  }
  const release = (pid: number) => writeFileSync(join(control, `release-${pid}`), '');
  const age = () =>
    sql`UPDATE jobs SET claimed_at = (clock_timestamp() - interval '91 seconds')::text WHERE outcome IS NULL AND claim_token IS NOT NULL`;
  return { sql, work, started, release, age, waiter: () => spawn(poster, ['post', '--wait']) };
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
  const [job] = await f.sql`SELECT outcome, finishing_host, finished_at FROM jobs`;
  expect(job.outcome).toBe('incomplete');
  expect(job.finishing_host).toBe(hostname());
  expect(job.finished_at).toBeTruthy();
  expect(await f.sql`SELECT * FROM results`).toHaveLength(0);
  expect(await f.sql`SELECT * FROM proofs`).toHaveLength(0);
});
