import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import pkg from '../package.json';
import { exited, output, Postgres, waitFor } from './support/postgres';
import { Repo } from './support/repo';

const repos: Repo[] = [];
afterEach(() => {
  for (const repo of repos.splice(0)) repo.close();
});
function clone(source?: Repo) {
  const repo = new Repo(source);
  repos.push(repo);
  return repo;
}
const document = (worker: unknown, extra = {}) =>
  JSON.stringify({ version: 1, project: 'setup', worker, tasks: {}, ...extra });

const valid = { setup: 'true', inputs: ['input'] };
test.each([
  [{ ...valid, extra: true }, "unknown field 'extra'"],
  [{ ...valid, setup: 1 }, 'setup: expected a nonempty string'],
  [{ ...valid, setup: '' }, 'setup: expected a nonempty string'],
  [{ setup: 'true' }, 'inputs must be a nonempty list'],
  [{ ...valid, inputs: 'input' }, 'inputs must be a nonempty list'],
  [{ ...valid, inputs: [] }, 'inputs must be a nonempty list'],
  [{ ...valid, inputs: [{ path: 'input', json: ['x'] }] }, 'expected a nonempty string'],
  [{ ...valid, inputs: ['$named'] }, 'plain patterns'],
  [{ ...valid, inputs: ['missing'] }, "missing input 'missing'"],
  [{ ...valid, inputs: ['missing*'] }, "unmatched input 'missing*'"],
  [{ ...valid, inputs: ['input', '!missing'] }, "unmatched input '!missing'"],
  [{ ...valid, inputs: ['input', '!input'] }, 'inputs match no files'],
] as const)('lint refuses worker %j before generation (%s)', (worker, diagnostic) => {
  const repo = clone();
  repo.commit({ 'proof.yaml': 'version: 1\nproject: setup\n', input: 'bytes' });
  repo.write(
    'proof.yaml',
    document(worker, { generate: { run: 'echo SENTINEL >&2; exit 1', inputs: ['input'] } }),
  );
  repo.git('add', 'proof.yaml');
  const result = repo.cli(['lint']);
  expect(result.code).toBe(2);
  expect(result.err).toContain(`worker`);
  expect(result.err).toContain(diagnostic);
  expect(result.out + result.err).not.toContain('SENTINEL');
});

test('work validates worker at HEAD before claims', () => {
  const repo = clone();
  repo.commit({ 'proof.yaml': document({ ...valid, setup: false }), input: 'bytes' });
  const result = repo.cli(['work', '--once']);
  expect(result.code).toBe(2);
  expect(result.err).toContain('worker setup: expected a nonempty string');
});

const setupCommand =
  'mkdir -p .prepared; cat dependency > .prepared/value; echo setup >> .prepared/count';
const task = (run = 'true', inputs = ['input']) => ({ run, inputs, platforms: [process.platform] });
const bytes = (repo: Repo, path: string) => readFileSync(join(repo.path, path), 'utf8');

describe('worker preparation', () => {
  const postgres = new Postgres();
  beforeAll(() => postgres.start(), 180_000);
  afterAll(() => postgres.close());
  async function fixture(extra = {}, files = {}) {
    const source = clone();
    source.commit({
      'proof.yaml': document(
        { setup: setupCommand, inputs: ['dependency'] },
        { tasks: { a: task() }, ...extra },
      ),
      '.gitignore': '.prepared/\n',
      dependency: 'old',
      input: 'old',
      ...files,
    });
    const poster = clone(source);
    const worker = clone(source);
    const { PROOF_STORE, sql } = await postgres.database();
    const env = { PROOF_STORE, PROOF_STATE_DIR: join(poster.path, '.git/state') };
    const workerEnv = { PROOF_STORE, PROOF_STATE_DIR: join(worker.path, '.git/state') };
    const post = (...args: string[]) => {
      poster.git('push', '-q', 'origin', 'HEAD:refs/heads/posted');
      const result = poster.cli(['post', ...args], env);
      expect(result.code, result.err).toBe(0);
    };
    const work = (checkout = worker, cli?: string) => {
      if (!cli) return checkout.cli(['work', '--once'], workerEnv);
      const result = Bun.spawnSync([process.execPath, '--no-env-file', cli, 'work', '--once'], {
        cwd: join(checkout.path, 'node_modules'),
        env: checkout.cliEnv(workerEnv),
      });
      return {
        code: result.exitCode,
        out: result.stdout.toString(),
        err: result.stderr.toString(),
      };
    };
    return { source, poster, worker, sql, env, workerEnv, post, work };
  }

  test.each([
    'installed',
    'source',
  ])('restarts a checkout-%s worker after preparation changes its version', async (mode) => {
    const f = await fixture();
    const control = join(f.source.path, '.git');
    const markers = ['generator', 'provider', 'a', 'b'].map((name) => join(control, name));
    const install = join(f.worker.path, 'node_modules', pkg.name);
    const versions = ['0.0.1', '0.0.2'];
    for (const version of versions) {
      const root = join(f.worker.path, 'node_modules', `proof-${version}`);
      cpSync(new URL('../src', import.meta.url), join(root, 'src'), { recursive: true });
      f.worker.write(
        `node_modules/proof-${version}/package.json`,
        JSON.stringify({ ...pkg, version }),
      );
    }
    mkdirSync(dirname(install), { recursive: true });
    symlinkSync(join(f.worker.path, 'node_modules/proof-0.0.1'), install);
    const sourceMode = mode === 'source';
    if (sourceMode) {
      cpSync(new URL('../src', import.meta.url), join(f.poster.path, 'src'), { recursive: true });
      f.poster.commit({ 'package.json': JSON.stringify({ ...pkg, version: versions[0] }) });
      f.poster.git('push', 'origin', 'HEAD:refs/heads/initial');
      f.worker.git('fetch', 'origin');
      f.worker.git('checkout', '--detach', 'origin/initial');
    }
    const cli = sourceMode ? join(f.worker.path, 'src/cli.ts') : join(install, 'src/cli.ts');
    const worker = { setup: 'sh setup.sh', inputs: ['setup.sh', 'pin'] };
    const extra = {
      tasks: Object.fromEntries(
        ['a', 'b'].map((id) => [id, { ...task(`touch '${control}/${id}'`), needs: ['service'] }]),
      ),
      providers: { service: { start: `touch '${control}/provider'` } },
      generate: {
        run: `touch '${control}/generator'; echo '{}' > "$PROOF_DECLARATIONS/empty.yaml"`,
        inputs: ['input'],
      },
    };
    f.poster.commit({
      'proof.yaml': document(worker, extra),
      pin: versions[0] as string,
      'setup.sh': `mkdir -p .prepared
echo setup >> .prepared/count
rm -f node_modules/${pkg.name}
ln -s "../proof-$(cat pin)" node_modules/${pkg.name}
`,
    });
    f.post();
    const unchanged = f.work(f.worker, cli);
    expect(unchanged.code, unchanged.err + unchanged.out).toBe(0);
    expect(bytes(f.worker, '.prepared/count')).toBe('setup\n');
    expect(await f.sql`SELECT outcome FROM jobs`).toEqual(Array(2).fill({ outcome: 'green' }));

    const changedCommit = f.poster.commit({
      pin: versions[1] as string,
      input: 'changed',
      ...(sourceMode ? { 'package.json': JSON.stringify({ ...pkg, version: versions[1] }) } : {}),
    });
    f.post();
    await f.sql`DELETE FROM generated`; // The worker has to generate for itself.
    const ids = await f.sql`SELECT id FROM jobs WHERE "commit" = ${changedCommit} ORDER BY id`;
    expect(ids).toHaveLength(2);
    for (const marker of markers) rmSync(marker, { force: true });
    const changed = f.work(f.worker, cli);
    expect(changed.code, changed.err + changed.out).toBe(2);
    for (const version of versions) expect(changed.err).toContain(version);
    expect(changed.err).toContain('start the worker again');
    expect(await f.sql`SELECT id FROM jobs WHERE outcome IS NULL ORDER BY id`).toEqual(ids);
    expect(
      await f.sql`SELECT claim_host, claim_token, claimed_at, renewed_at, lease_lapses
        FROM jobs WHERE outcome IS NULL`,
    ).toEqual(
      Array(2).fill({
        claim_host: null,
        claim_token: null,
        claimed_at: null,
        renewed_at: null,
        lease_lapses: 0,
      }),
    );
    expect(await f.sql`SELECT * FROM results WHERE "commit" = ${changedCommit}`).toEqual([]);
    expect(
      await f.sql`SELECT * FROM proofs WHERE key IN
      (SELECT key FROM jobs WHERE "commit" = ${changedCommit})`,
    ).toEqual([]);
    for (const marker of markers) expect(existsSync(marker)).toBe(false);
    expect(bytes(f.worker, '.git/proof-worker-setup')).toMatch(/^[a-f0-9]{64}\n$/);
    expect(bytes(f.worker, '.prepared/count')).toBe('setup\nsetup\n');

    const restarted = f.work(f.worker, cli);
    expect(restarted.code, restarted.err + restarted.out).toBe(0);
    expect(
      await f.sql`SELECT id FROM jobs WHERE "commit" = ${changedCommit} AND outcome = 'green'
      ORDER BY id`,
    ).toEqual(ids);
    expect(bytes(f.worker, '.prepared/count')).toBe('setup\nsetup\n');
    for (const marker of markers) expect(existsSync(marker)).toBe(true);

    f.poster.commit({ pin: versions[0] as string, input: 'external' });
    f.post();
    const external = f.work();
    expect(external.code, external.err + external.out).toBe(0);
    expect(bytes(f.worker, '.prepared/count')).toBe('setup\n'.repeat(3));
    expect(await f.sql`SELECT outcome FROM jobs WHERE outcome IS DISTINCT FROM 'green'`).toEqual(
      [],
    );
  });

  test('prepares the posted bytes before cold generation, independently in each checkout', async () => {
    const f = await fixture(
      {
        generate: {
          run: 'sh generator.sh',
          inputs: ['generator.sh', 'dependency'],
          links: ['.prepared'],
        },
        tasks: {},
      },
      { 'generator.sh': 'cat .prepared/value > /dev/null; exit 9' },
    );
    const marker = join(f.source.path, '.git/task-bytes');
    f.poster.commit({
      dependency: 'posted',
      'generator.sh': `test "$(cat .prepared/value)" = "$(cat dependency)" || exit 9
cat > "$PROOF_DECLARATIONS/tasks.yaml" <<'YAML'
${JSON.stringify({ tasks: { a: { ...task(`cat .prepared/value > '${marker}'`, ['dependency']), links: ['.prepared'] } } })}
YAML
`,
    });
    // The poster already has its dependencies; only the fresh worker must prepare them.
    f.poster.write('.prepared/value', 'posted');
    f.post();
    const first = f.work();
    expect(first.code, first.err + first.out).toBe(0);
    expect(bytes(f.worker, '.prepared/count')).toBe('setup\n');
    expect(readFileSync(marker, 'utf8')).toBe('posted');
    expect(await f.sql`SELECT outcome FROM jobs`).toEqual([{ outcome: 'green' }]);
    const fresh = clone(f.source);
    // Remove proof so the same posted task actually gets claimed in the second checkout.
    await f.sql`DELETE FROM proofs`;
    rmSync(f.env.PROOF_STATE_DIR, { recursive: true });
    f.post();
    const second = f.work(fresh);
    expect(second.code, second.err + second.out).toBe(0);
    expect(bytes(fresh, '.prepared/count')).toBe('setup\n');
    expect(await f.sql`SELECT outcome FROM jobs`).toEqual([
      { outcome: 'green' },
      { outcome: 'green' },
    ]);
  });
  test('remembers only the latest setup identity: tracked bytes, ordered patterns and negations', async () => {
    const worker = { setup: setupCommand, inputs: ['dep*', '!dep-excluded'] };
    const tasks = { a: task('true', ['input', 'dep-excluded']) };
    const f = await fixture({ worker, tasks }, { 'dep-excluded': 'first' });
    async function run(files: Record<string, string>, count: number) {
      f.poster.commit(files);
      f.post();
      const result = f.work();
      expect(result.code, result.err + result.out).toBe(0);
      expect(bytes(f.worker, '.prepared/count')).toBe('setup\n'.repeat(count));
      expect(await f.sql`SELECT outcome FROM jobs WHERE outcome IS DISTINCT FROM 'green'`).toEqual(
        [],
      );
    }
    await run({ input: 'A' }, 1);
    await run({ dependency: 'new', input: 'B' }, 2);
    await run({ 'dep-excluded': 'second' }, 2);
    await run({ dependency: 'old', input: 'D' }, 3);
    await run(
      { 'proof.yaml': document({ ...worker, inputs: ['dependency'] }, { tasks }), input: 'E' },
      4,
    );
  });

  test('a command-only edit prepares again for a previously unproven task', async () => {
    const tasks = {
      a: task(),
      b: { ...task('test "$(cat .prepared/value)" = replacement'), links: ['.prepared'] },
    };
    const f = await fixture({ tasks });
    f.post('--tasks', 'a');
    expect(f.work().code).toBe(0);
    f.poster.commit({
      'proof.yaml': document(
        { setup: `${setupCommand}; echo replacement > .prepared/value`, inputs: ['dependency'] },
        { tasks },
      ),
    });
    f.post('--tasks', 'b');
    const result = f.work();
    expect(result.code, result.err + result.out).toBe(0);
    expect(bytes(f.worker, '.prepared/count')).toBe('setup\nsetup\n');
    expect(bytes(f.worker, '.prepared/value')).toBe('replacement\n');
    expect(await f.sql`SELECT outcome FROM jobs`).toEqual([
      { outcome: 'green' },
      { outcome: 'green' },
    ]);
  });

  test('SIGTERM during setup leaves jobs unclaimed and exits with the signal', async () => {
    const f = await fixture();
    const control = join(f.source.path, '.git');
    f.poster.commit({
      'proof.yaml': document(
        // exec: a signal sent as the marker appears would otherwise race the shell's fork of
        // sleep, and a member the group signal missed keeps the run draining for 100 s.
        { setup: `touch '${control}/setup-ready'; exec sleep 100`, inputs: ['dependency'] },
        { tasks: { a: task(`touch '${control}/task-ran'`) } },
      ),
    });
    f.post();
    const child = f.worker.spawnCli(['work', '--once'], f.workerEnv);
    const done = output(child);
    try {
      await waitFor(async () => existsSync(join(control, 'setup-ready')));
      child.kill('SIGTERM');
      await exited(child, done);
      const result = await done;
      expect(result.code, result.err + result.out).toBe(143);
      expect(await f.sql`SELECT claim_host, claim_token, outcome FROM jobs`).toEqual([
        { claim_host: null, claim_token: null, outcome: null },
      ]);
      expect(await f.sql`SELECT * FROM results`).toHaveLength(0);
      expect(existsSync(join(control, 'task-ran'))).toBe(false);
      expect(existsSync(join(f.worker.path, '.git/proof-worker-setup'))).toBe(false);
    } finally {
      child.kill('SIGKILL');
      await done;
    }
  });

  test('failed setup retains its log, leaves jobs open and invalidates old preparation before retry', async () => {
    const f = await fixture();
    const control = join(f.source.path, '.git');
    const flag = join(control, 'fail');
    const markers = ['generator', 'provider', 'a', 'b'].map((name) => join(control, name));
    const worker = {
      setup: `${setupCommand}; echo setup-out; echo setup-err >&2; test ! -f '${flag}'`,
      inputs: ['dependency'],
    };
    const extra = {
      tasks: Object.fromEntries(
        ['a', 'b'].map((id) => [id, { ...task(`touch '${control}/${id}'`), needs: ['service'] }]),
      ),
      providers: { service: { start: `touch '${control}/provider'` } },
      generate: {
        run: `touch '${control}/generator'; echo '{}' > "$PROOF_DECLARATIONS/empty.yaml"`,
        inputs: ['input'],
      },
    };
    f.poster.commit({ 'proof.yaml': document(worker, extra) });
    f.post('--tasks', 'a');
    expect(f.work().code).toBe(0);
    f.source.write('.git/fail', 'fail');
    const failedCommit = f.poster.commit({ dependency: 'broken', input: 'Y' });
    f.post();
    for (const marker of markers) rmSync(marker, { force: true });
    const failed = f.work();
    expect(failed.code).toBe(2);
    expect(failed.err).toContain('worker setup');
    const log = failed.err.match(/; log: (.+)/)?.[1] as string;
    expect(existsSync(log)).toBe(true);
    expect(readFileSync(log, 'utf8')).toContain('setup-out');
    expect(readFileSync(log, 'utf8')).toContain('setup-err');
    expect(
      await f.sql`SELECT claim_host, claim_token, claimed_at, outcome FROM jobs WHERE outcome IS NULL`,
    ).toEqual([
      { claim_host: null, claim_token: null, claimed_at: null, outcome: null },
      { claim_host: null, claim_token: null, claimed_at: null, outcome: null },
    ]);
    expect(await f.sql`SELECT * FROM results WHERE "commit" = ${failedCommit}`).toEqual([]);
    for (const marker of markers) expect(existsSync(marker)).toBe(false);
    // Hold Y out of eligibility so the next attempt must visit the old X identity.
    const foreign = process.platform === 'darwin' ? 'linux' : 'darwin';
    await f.sql`UPDATE jobs SET platforms = ${JSON.stringify([foreign])} WHERE outcome IS NULL`;
    f.poster.commit({ dependency: 'old', input: 'X-again' });
    f.post();
    for (const marker of markers) rmSync(marker, { force: true });
    const old = f.work();
    expect(old.code, old.out + old.err).toBe(2);
    for (const marker of markers) expect(existsSync(marker)).toBe(false);
    rmSync(flag);
    const retry = f.work();
    expect(retry.code, retry.err + retry.out).toBe(0);
    expect(bytes(f.worker, '.prepared/count')).toBe('setup\n'.repeat(4));
    await f.sql`UPDATE jobs SET platforms = ${JSON.stringify([process.platform])} WHERE outcome IS NULL`;
    expect(f.work().code).toBe(0);
    expect(await f.sql`SELECT outcome FROM jobs WHERE outcome IS DISTINCT FROM 'green'`).toEqual(
      [],
    );
  });
});
