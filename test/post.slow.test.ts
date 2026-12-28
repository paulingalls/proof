import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { output, Postgres, waitFor } from './support/postgres';
import { Repo } from './support/repo';

let postgres: Postgres;
const repos: Repo[] = [];
const paths: string[] = [];
beforeAll(async () => {
  postgres = await new Postgres().start();
}, 180_000);
afterAll(async () => {
  await postgres?.close();
});
afterEach(() => {
  for (const repo of repos.splice(0)) repo.close();
  for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true });
});
function directory() {
  const path = mkdtempSync(join(tmpdir(), 'proof-post-'));
  paths.push(path);
  return path;
}
function document(platforms?: unknown) {
  return JSON.stringify({
    version: 1,
    project: 'post',
    tasks: {
      a: {
        run: 'echo must-not-execute',
        inputs: ['input'],
        sets: ['s'],
        ...(platforms === undefined ? {} : { platforms }),
      },
    },
  });
}
function fixture(platforms?: unknown) {
  const source = new Repo();
  repos.push(source);
  source.commit({ 'proof.yaml': document(platforms), input: 'a' });
  const repo = new Repo(source);
  repos.push(repo);
  return repo;
}

test('platform scheduling metadata parses without changing a proven key', () => {
  const repo = fixture();
  const env = { PROOF_STATE_DIR: directory() };
  expect(repo.cli(['record', 'a', '--outcome', 'green'], env).code).toBe(0);
  const before = JSON.parse(repo.cli(['plan', '--json'], env).out);
  for (const platforms of [['linux'], ['darwin'], ['darwin', 'linux']]) {
    repo.commit({ 'proof.yaml': document(platforms) });
    const plan = repo.cli(['plan', '--json'], env);
    expect(plan.err).toBe('');
    expect(plan.code).toBe(0);
    expect(JSON.parse(plan.out)).toEqual(before);
  }
  for (const logs of ['local', undefined]) {
    const decl = JSON.parse(document(['linux']));
    decl.tasks.a.logs = logs;
    repo.commit({ 'proof.yaml': JSON.stringify(decl) });
    const plan = repo.cli(['plan', '--json'], env);
    expect(plan.code, plan.err).toBe(0);
    expect(JSON.parse(plan.out)).toEqual(before);
  }
  for (const logs of ['remote', true]) {
    const decl = JSON.parse(document(['linux']));
    decl.tasks.a.logs = logs;
    repo.commit({ 'proof.yaml': JSON.stringify(decl) });
    const plan = repo.cli(['plan', '--json'], env);
    expect(plan.code).toBe(2);
    expect(plan.err).toContain("task 'a'");
    expect(plan.err).toContain('logs');
  }
  for (const platforms of [[], ['linux', 'linux'], ['windows'], 'linux']) {
    repo.commit({ 'proof.yaml': document(platforms) });
    const plan = repo.cli(['plan', '--json'], env);
    expect(plan.code).toBe(2);
    expect(plan.err).toContain("task 'a'");
    expect(plan.err).toContain('platforms');
  }
});

async function setup(tasks?: Record<string, unknown>, extra = {}) {
  const repo = fixture(['linux']);
  if (tasks) {
    repo.commit({ 'proof.yaml': JSON.stringify({ version: 1, project: 'post', tasks, ...extra }) });
    repo.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  }
  const { PROOF_STORE, sql } = await postgres.database();
  const env = { PROOF_STORE, PROOF_STATE_DIR: directory() };
  return { repo, sql, env, cli: (...args: string[]) => repo.cli(args, env) };
}
const task = (platforms?: string[], sets = ['s']) => ({
  run: 'echo must-not-execute',
  inputs: ['input'],
  sets,
  ...(platforms ? { platforms } : {}),
});

test('posts selected unproven platform tasks with plan keys and reports skips and existing jobs', async () => {
  const { repo, sql, env, cli } = await setup(
    {
      a: { ...task(['linux']), needs: ['p'] },
      local: task(),
      proven: task(['darwin']),
      other: task(['linux'], ['other']),
      historic: task(['linux'], ['other']),
    },
    { providers: { p: { start: 'echo must-not-execute', cores: 2 } } },
  );
  expect(cli('record', 'proven', '--outcome', 'green').code).toBe(0);
  await sql`INSERT INTO results (project, task, key, outcome, seconds, cpu_seconds, host, "commit", dirty, finished_at) VALUES ('post', 'historic', 'unrelated-key', 'green', 2, 8, 'history-host', 'old-commit', 0, '2026-12-27')`;
  const plan = JSON.parse(cli('plan', '--json').out);
  const posted = cli('post', '--set', 's');
  expect(posted.err).toBe('');
  expect(posted.code).toBe(0);
  expect(posted.out).toContain('posted job');
  expect(posted.out).toContain('no live worker takes [linux]');
  expect(posted.out).toContain('local: no platforms');
  expect(posted.out).toContain('proven: already PROVEN');
  expect(posted.out).not.toContain('must-not-execute');
  const rows =
    await sql`SELECT id::text AS id, task, key, project, "commit", platforms, poster_host, posted_at, price FROM jobs`;
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    task: 'a',
    price: 3,
    project: 'post',
    commit: repo.git('rev-parse', 'HEAD'),
    key: plan.find((row: { task: string }) => row.task === 'a').key,
    platforms: '["linux"]',
    poster_host: hostname(),
    posted_at: expect.any(String),
  });
  expect(posted.out).toContain(rows[0].id);
  expect(posted.out).toContain(rows[0].key);
  const again = cli('post', '--tasks', 'a', 'a');
  expect(again.code).toBe(0);
  expect(again.out.match(/no live worker takes/g)).toHaveLength(1);
  expect(again.out).toContain(`already posted job ${rows[0].id}`);
  expect(await sql`SELECT id FROM jobs`).toHaveLength(1);
  await sql`INSERT INTO workers (project, host, platform, capacity, claimed, proof_version, seen_at) VALUES ('post', 'lost', 'linux', 2, 0, 'old', clock_timestamp() - interval '91 seconds'), ('foreign', 'other', 'linux', 2, 0, 'old', clock_timestamp()), ('post', 'mac', 'darwin', 2, 0, 'old', clock_timestamp())`;
  const unsupported = cli('post');
  expect(unsupported.code).toBe(0);
  expect(unsupported.out.match(/no live worker takes \[linux\]/g)).toHaveLength(1);
  await sql`UPDATE workers SET seen_at = clock_timestamp() - interval '80 seconds' WHERE host = 'lost'`;
  const supported = cli('post');
  expect(supported.code).toBe(0);
  expect(supported.out).not.toContain('no live worker');
  expect(await sql`SELECT task, price FROM jobs ORDER BY task`).toEqual([
    { task: 'a', price: 3 },
    { task: 'historic', price: 4 },
    { task: 'other', price: 1 },
  ]);
  await sql`INSERT INTO results (project, task, key, outcome, seconds, cpu_seconds, host, "commit", dirty, finished_at) VALUES ('post', 'a', 'unrelated-key', 'green', 1, 8, 'history-host', 'old-commit', 0, '2026-12-27')`;
  // A newer commit with the same content key keeps the original job's commit and price.
  repo.commit({ unrelated: 'new commit' });
  repo.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  expect(cli('post', '--tasks', 'a').out).toContain(`already posted job ${rows[0].id}`);
  expect((await sql`SELECT "commit", price FROM jobs WHERE task = 'a'`)[0]).toEqual({
    commit: rows[0].commit,
    price: 3,
  });
  await sql`UPDATE workers SET platform = 'darwin', claimed = capacity WHERE project = 'post'`;
  // A claimed job keeps the platforms it was claimed under; a waiting one takes the new commit's.
  await sql`UPDATE jobs SET platforms = '["darwin"]', claim_host = 'mac', claim_token = 't', claimed_at = clock_timestamp()::text WHERE task = 'a'`;
  const claimed = cli('post', '--tasks', 'a');
  expect(claimed.code).toBe(0);
  expect(claimed.out).not.toContain('no live worker');
  await sql`UPDATE jobs SET claim_host = NULL, claim_token = NULL, claimed_at = NULL WHERE task = 'a'`;
  expect(cli('post', '--tasks', 'a').out).toContain('no live worker takes [linux]');
  expect(await sql`SELECT platforms FROM jobs WHERE task = 'a'`).toEqual([
    { platforms: '["linux"]' },
  ]);
  expect(repo.cli(['status', '--ref', 'HEAD', '--json'], env).code).toBe(1);
});

test('post validates selectors with its usage and uses the existing selection owner', async () => {
  const { cli } = await setup();
  for (const args of [
    ['--set'],
    ['--tasks'],
    ['--set', 's', '--tasks', 'a'],
    ['--tasks', 'a', '--set', 's'],
    ['--wait', '--wait'],
    ['--fresh', '--fresh'],
    ['--fresh', '--rerun-red', 'retry'],
    ['--rerun-red', 'retry', '--fresh'],
    ['--set', 's', '--set', 's'],
    ['--unknown'],
    ['--tasks', 'a', '--tasks', 'a'],
  ]) {
    const result = cli('post', ...args);
    expect(result.code).toBe(2);
    expect(result.err).toContain('usage: proof post');
  }
  expect(cli('post', '--set', 'absent').err).toContain("unknown task set 'absent'");
  expect(cli('post', '--tasks', 'absent').err).toContain("undeclared task 'absent'");
});

test('post refuses dirty, unpushed and unavailable shared stores before any registry write', async () => {
  const { repo, sql, env, cli } = await setup();
  expect(cli('plan').code).toBe(0);
  for (const path of ['input', 'untracked']) {
    repo.write(path, 'dirty');
    for (const staged of [false, true]) {
      if (staged) repo.git('add', path);
      const result = cli('post');
      expect(result.code).toBe(2);
      expect(result.err).toContain('clean tree');
      expect(result.err).toContain(path);
    }
    repo.git('reset', '-q', 'HEAD', '--', path);
    if (path === 'input') repo.git('checkout', '--', path);
    else rmSync(join(repo.path, path));
  }
  const old = repo.git('rev-parse', 'HEAD');
  repo.commit({ extra: 'unpushed' });
  expect(cli('post').err).toContain('remote-tracking branch');
  expect(cli('post').code).toBe(2);
  repo.git('update-ref', 'refs/remotes/origin/future', 'HEAD');
  repo.git('checkout', '--detach', old);
  const missing = repo.cli(['post'], { PROOF_STATE_DIR: directory() });
  expect(missing.code).toBe(2);
  expect(missing.err).toContain('shared store');
  const config = directory();
  mkdirSync(join(config, 'proof'));
  writeFileSync(join(config, 'proof/store'), `${env.PROOF_STORE}\nother-project\n`);
  const excluded = repo.cli(['post'], { PROOF_STATE_DIR: directory(), XDG_CONFIG_HOME: config });
  expect(excluded.code).toBe(2);
  expect(excluded.err).toContain("project 'post' is not listed");
  const offline = repo.cli(['post'], { ...env, PROOF_STORE: 'postgres://127.0.0.1:1/missing' });
  expect(offline.code).toBe(2);
  expect(offline.err).toContain('Postgres store');
  expect(offline.err).not.toContain('using this machine');
  expect(await sql`SELECT * FROM jobs`).toEqual([]);
  expect(cli('post').code).toBe(0); // HEAD is an ancestor, not the remote tip.
});

test('preflights every selected key and refuses unchanged reds unless a reason is posted', async () => {
  const { repo, sql, cli } = await setup({
    a: task(['linux']),
    z: { ...task(['linux']), inputs: ['missing'] },
  });
  const result = cli('post');
  expect(result.code).toBe(2);
  expect(result.err).toContain('z');
  expect(result.err).toContain('missing');
  expect(await sql`SELECT * FROM jobs`).toEqual([]);
  repo.commit({ missing: 'now exists' });
  repo.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  expect(cli('record', 'a', '--outcome', 'red').code).toBe(0);
  expect(cli('plan').out).toContain('REFUSED a');
  const refused = cli('post', '--tasks', 'a');
  expect(refused.code).toBe(1);
  expect(refused.out).toContain('REFUSED a');
  expect(await sql`SELECT * FROM jobs`).toHaveLength(0);
  expect(cli('post', '--rerun-red', 'retry after service recovery', '--tasks', 'a').code).toBe(0);
  expect(await sql`SELECT task, rerun_reason FROM jobs`).toEqual([
    { task: 'a', rerun_reason: 'retry after service recovery' },
  ]);
});

test('post validates reasons, posts eligible siblings, upgrades open reasons and refuses claimed upgrades', async () => {
  const { sql, cli } = await setup({ a: task(['linux']), b: task(['linux']) });
  expect(cli('record', 'a', '--outcome', 'red').code).toBe(0);
  for (const reason of ['', '  ', 'a\nb', 'a\rb', '😀'.repeat(201)]) {
    expect(cli('post', '--rerun-red', reason).code).toBe(2);
    expect(await sql`SELECT * FROM jobs`).toHaveLength(0);
  }
  const mixed = cli('post');
  expect(mixed.code).toBe(1);
  expect(mixed.out).toContain('REFUSED a');
  expect(await sql`SELECT task FROM jobs`).toEqual([{ task: 'b' }]);
  expect(cli('post', '--rerun-red', 'not red, so not applied', '--tasks', 'b').code).toBe(0);
  expect(await sql`SELECT rerun_reason FROM jobs`).toEqual([{ rerun_reason: null }]);
  expect(cli('record', 'b', '--outcome', 'red').code).toBe(0);
  expect(cli('post', '--rerun-red', '😀'.repeat(200), '--tasks', 'b').code).toBe(0);
  expect(await sql`SELECT rerun_reason FROM jobs`).toEqual([{ rerun_reason: '😀'.repeat(200) }]);
  await sql`UPDATE jobs SET claim_host = 'busy', claim_token = 'other-invocation', claimed_at = 'now'`;
  const claimed = cli('post', '--rerun-red', 'new reason', '--tasks', 'b');
  expect(claimed.code).toBe(1);
  expect(claimed.out).toContain('already claimed job');
  expect(claimed.out).toContain('rerun reason not applied');
  expect(await sql`SELECT rerun_reason FROM jobs`).toEqual([{ rerun_reason: '😀'.repeat(200) }]);
});

test('simultaneous posters share one open identity, scoped to project and key, and may retry terminal jobs', async () => {
  const { repo, sql, env, cli } = await setup();
  cli('plan');
  const blocked: ReturnType<Repo['spawnCli']>[] = [];
  try {
    await sql.begin(async (tx) => {
      await tx`LOCK TABLE jobs IN EXCLUSIVE MODE`;
      blocked.push(repo.spawnCli(['post'], env), repo.spawnCli(['post'], env));
      const observer = postgres.connect(env.PROOF_STORE);
      await waitFor(
        async () =>
          (
            await observer`SELECT pid FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'`
          ).length === 2,
      );
    });
    const results = await Promise.all(blocked.map(output));
    expect(results.map((result) => result.code)).toEqual([0, 0]);
    expect(results.filter((result) => result.out.includes('already posted job'))).toHaveLength(1);
    const [job] = await sql`SELECT id::text AS id FROM jobs`;
    for (const result of results) expect(result.out).toContain(`job ${job.id}`);
    expect(await sql`SELECT * FROM jobs`).toHaveLength(1);
    await sql`UPDATE jobs SET outcome = 'red', finishing_host = 'worker', finished_at = 'now'`;
    expect(cli('post').out).toContain('posted job');
    expect(await sql`SELECT * FROM jobs`).toHaveLength(2);
    repo.commit({ input: 'new key' });
    repo.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    expect(cli('post').code).toBe(0);
    repo.commit({ 'proof.yaml': document(['linux']).replace('"post"', '"another-project"') });
    repo.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    expect(cli('post').code).toBe(0);
    expect(await sql`SELECT * FROM jobs WHERE outcome IS NULL`).toHaveLength(3);
  } finally {
    for (const child of blocked) {
      child.kill('SIGKILL');
      await child.exited;
    }
  }
});

function watch(repo: Repo, args: string[], env: Record<string, string>) {
  const child = repo.spawnCli(args, env);
  let out = '';
  const read = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout) out += decoder.decode(chunk, { stream: true });
    out += decoder.decode();
  })();
  const done = Promise.all([child.exited, read, new Response(child.stderr).text()]).then(
    ([code, , err]) => ({ code, out, err }),
  );
  return {
    child,
    done,
    finish: async () => {
      await waitFor(async () => child.exitCode !== null);
      return done;
    },
    text: () => out,
    close: async () => {
      child.kill('SIGKILL');
      await done;
    },
  };
}

test('wait streams each outcome once with finishing hosts, including existing jobs, and never publishes proof', async () => {
  for (const outcome of ['green', 'red', 'incomplete']) {
    const { repo, sql, env, cli } = await setup({ a: task(['linux']), b: task(['darwin']) });
    if (outcome === 'green') expect(cli('post').code).toBe(0);
    const waiter = watch(repo, ['post', '--tasks', 'a', 'b', '--wait'], env);
    try {
      await waitFor(
        async () => waiter.text().includes('job') && (await sql`SELECT * FROM jobs`).length === 2,
      );
      const [a] = await sql`SELECT id::text AS id FROM jobs WHERE task = 'a'`;
      if (outcome === 'green') expect(waiter.text()).toContain(`already posted job ${a.id}`);
      await sql`UPDATE jobs SET outcome = 'green', finishing_host = 'linux-worker', finished_at = 'now' WHERE task = 'a'`;
      await waitFor(async () => waiter.text().includes(`finished job ${a.id}`));
      expect(waiter.text()).toContain('a green on linux-worker');
      expect(waiter.child.exitCode).toBeNull();
      await sql`UPDATE jobs SET outcome = ${outcome}, finishing_host = 'darwin-worker', finished_at = 'now' WHERE task = 'b'`;
      const result = await waiter.finish();
      expect(result.code).toBe(outcome === 'green' ? 0 : 1);
      expect(result.err).toBe('');
      expect(result.out).toContain(`b ${outcome} on darwin-worker`);
      expect(result.out.split(`finished job ${a.id}:`)).toHaveLength(2);
      expect(await sql`SELECT * FROM jobs`).toHaveLength(2);
      expect(cli('status', '--ref', 'HEAD').out).not.toContain('PROVEN');
      expect(cli('post', '--wait', '--tasks', 'local').err).toContain("undeclared task 'local'");
    } finally {
      await waiter.close();
    }
  }
});

test('wait reports each minute unclaimed platform groups and interruption preserves available jobs', async () => {
  const { repo, sql, env, cli } = await setup({
    linux: task(['linux']),
    darwin: task(['darwin']),
    both: task(['linux', 'darwin']),
    claimed: task(['linux']),
    done: task(['darwin']),
    local: task(),
  });
  const clock = { FAST_CLOCK_MINUTE: join(repo.path, '.git/a-minute-passed') };
  const waiter = watch(repo, ['post', '--wait'], { ...env, ...clock });
  let id = '';
  try {
    await waitFor(
      async () =>
        waiter.text().includes('local: no platforms') &&
        (await sql`SELECT * FROM jobs`).length === 5,
    );
    id = (await sql`SELECT id::text AS id FROM jobs WHERE task = 'linux'`)[0].id;
    await sql`UPDATE jobs SET claim_host = 'busy-worker', claimed_at = 'now' WHERE task = 'claimed'`;
    await sql`UPDATE jobs SET outcome = 'green', finishing_host = 'done-worker', finished_at = 'now' WHERE task = 'done'`;
    // A report made from rows read before these updates would count them as unclaimed.
    await waitFor(async () => waiter.text().includes('done green on done-worker'));
    expect(waiter.text()).not.toContain('waiting: unclaimed');
    writeFileSync(clock.FAST_CLOCK_MINUTE, '');
    await waitFor(async () => waiter.text().includes('waiting: unclaimed'));
    const progress = waiter
      .text()
      .split('\n')
      .find((line) => line.startsWith('waiting:'));
    expect(progress).toContain('1 [linux]');
    expect(progress).toContain('1 [darwin]');
    expect(progress).toContain('1 [darwin, linux]');
    expect(progress?.match(/1 \[/g)).toHaveLength(3);
    expect(progress).toContain('no live worker takes [linux]');
    expect(progress).toContain('no live worker takes [darwin]');
    expect(progress).toContain('no live worker takes [darwin, linux]');
    expect(waiter.text().match(/^no live worker takes/gm)).toHaveLength(3);
    expect(progress).not.toContain('2 [');
    waiter.child.kill('SIGINT');
    expect((await waiter.finish()).code).toBe(130);
    expect((await sql`SELECT claim_host, outcome FROM jobs WHERE task = 'linux'`)[0]).toEqual({
      claim_host: null,
      outcome: null,
    });
  } finally {
    await waiter.close();
  }
  const next = watch(repo, ['post', '--wait', '--tasks', 'linux'], env);
  try {
    await waitFor(async () => next.text().includes(`already posted job ${id}`));
    await sql`UPDATE jobs SET outcome = 'green', finishing_host = 'next-worker', finished_at = 'now' WHERE task = 'linux'`;
    const result = await next.finish();
    expect(result.code).toBe(0);
    expect(result.out).toContain('linux green on next-worker');
    expect(await sql`SELECT * FROM jobs WHERE task = 'linux'`).toHaveLength(1);
  } finally {
    await next.close();
  }
  expect(cli('post', '--wait', '--tasks', 'local').code).toBe(0);
});

test('wait fails loudly on a disappeared job or registry read failure', async () => {
  for (const failure of ['missing', 'query']) {
    const { repo, sql, env } = await setup();
    const waiter = watch(repo, ['post', '--wait'], env);
    try {
      await waitFor(async () => waiter.text().includes('posted job'));
      if (failure === 'missing') await sql`DELETE FROM jobs`;
      else await sql`DROP TABLE jobs`;
      const result = await waiter.finish();
      expect(result.code).toBe(2);
      expect(result.err).toContain(failure === 'missing' ? 'watched job' : 'jobs');
      expect(result.out).not.toContain('finished job');
    } finally {
      await waiter.close();
    }
  }
});

test.each([
  'finishing host',
  'finishing time',
])('a completion missing its %s cannot produce a successful wait', async (missing) => {
  const { repo, sql, env } = await setup({ a: task(['linux']), b: task(['linux']) });
  const waiter = watch(repo, ['post', '--wait'], env);
  try {
    await waitFor(
      async () =>
        waiter.text().includes('posted job') && (await sql`SELECT * FROM jobs`).length === 2,
    );
    await expect(
      sql`UPDATE jobs SET outcome = 'green',
        finishing_host = ${missing === 'finishing host' ? null : 'worker'},
        finished_at = ${missing === 'finishing time' ? null : 'now'} WHERE task = 'a'`,
    ).rejects.toThrow('jobs_check');
    await sql`UPDATE jobs SET outcome = 'green', finishing_host = 'worker', finished_at = 'now' WHERE task = 'b'`;
    await waitFor(async () => waiter.text().includes('b green on worker'));
    expect(waiter.text()).not.toContain('a green');
    expect(waiter.child.exitCode).toBeNull();
    await sql`UPDATE jobs SET outcome = 'green', finishing_host = 'worker', finished_at = 'now' WHERE task = 'a'`;
    expect((await waiter.finish()).code).toBe(0);
  } finally {
    await waiter.close();
  }
});
