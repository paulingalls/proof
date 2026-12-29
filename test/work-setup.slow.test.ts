import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import pkg from '../package.json';
import { exited, output, Postgres, waitFor, watchOutput } from './support/postgres';
import { Repo } from './support/repo';
import { document, setupCommand, task, workerSetupFixture } from './support/worker-setup';

const repos: Repo[] = [];
afterEach(() => {
  for (const repo of repos.splice(0)) repo.close();
});
function clone(source?: Repo) {
  const repo = new Repo(source);
  repos.push(repo);
  return repo;
}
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

const bytes = (repo: Repo, path: string) => readFileSync(join(repo.path, path), 'utf8');

describe('worker preparation', () => {
  const postgres = new Postgres();
  beforeAll(() => postgres.start(), 180_000);
  afterAll(() => postgres.close());
  const fixture = (extra = {}, files = {}) => workerSetupFixture(postgres, clone, extra, files);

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
        { setup: `: > '${control}/setup-ready'; exec sleep 100`, inputs: ['dependency'] },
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
    const flag = '.git/fail';
    const markers = ['generator', 'provider', 'a', 'b'].map((name) => join(control, name));
    const worker = {
      setup: `${setupCommand}; echo setup-out; echo setup-err >&2; ! { test -f '${flag}' && grep -q broken dependency; }`,
      inputs: ['dependency'],
    };
    const extra = {
      tasks: Object.fromEntries(
        ['a', 'b'].map((id) => [
          id,
          {
            ...task(`if grep -q broken dependency; then touch '${control}/${id}'; fi`),
            needs: ['service'],
          },
        ]),
      ),
      providers: {
        service: { start: `if grep -q broken dependency; then touch '${control}/provider'; fi` },
      },
      generate: {
        run: `if grep -q broken dependency; then touch '${control}/generator'; fi; echo '{}' > "$PROOF_DECLARATIONS/empty.yaml"`,
        inputs: ['input'],
      },
    };
    f.poster.commit({ 'proof.yaml': document(worker, extra) });
    f.post('--tasks', 'a');
    expect(f.work().code).toBe(0);
    f.worker.write(flag, 'fail');
    const failedCommit = f.poster.commit({ dependency: 'broken', input: 'Y' });
    f.post();
    const newerCommit = f.poster.commit({ dependency: 'old', input: 'X-again' });
    f.post();
    for (const marker of markers) rmSync(marker, { force: true });
    const failed = f.work();
    expect(failed.code, failed.out + failed.err).toBe(1);
    expect(failed.err.match(/work: declined commit/g)).toHaveLength(1);
    expect(failed.err).toContain(
      `work: declined commit ${failedCommit} for 10 minutes: worker setup exit 1; log:`,
    );
    expect(await f.sql`SELECT outcome FROM jobs WHERE "commit" = ${newerCommit}`).toEqual([
      { outcome: 'green' },
      { outcome: 'green' },
    ]);
    expect(bytes(f.worker, '.prepared/count')).toBe('setup\n'.repeat(3));
    const log = failed.err.match(/; log: (.+)/)?.[1] as string;
    expect(existsSync(log)).toBe(true);
    expect(readFileSync(log, 'utf8')).toContain('setup-out');
    expect(readFileSync(log, 'utf8')).toContain('setup-err');
    expect(
      await f.sql`SELECT claim_host, claim_token, claimed_at, lease_lapses, outcome FROM jobs WHERE "commit" = ${failedCommit}`,
    ).toEqual([
      { claim_host: null, claim_token: null, claimed_at: null, lease_lapses: 0, outcome: null },
      { claim_host: null, claim_token: null, claimed_at: null, lease_lapses: 0, outcome: null },
    ]);
    expect(await f.sql`SELECT * FROM results WHERE "commit" = ${failedCommit}`).toEqual([]);
    for (const marker of markers) expect(existsSync(marker)).toBe(false);
    expect(
      await f.sql`SELECT p.* FROM proofs p JOIN jobs j ON p.project = j.project AND p.task = j.task AND p.key = j.key WHERE j."commit" = ${failedCommit}`,
    ).toEqual([]);
    const elsewhere = clone(f.source);
    const retry = f.work(elsewhere);
    expect(retry.code, retry.err + retry.out).toBe(0);
    expect(await f.sql`SELECT outcome FROM jobs WHERE outcome IS DISTINCT FROM 'green'`).toEqual(
      [],
    );
  });

  test('setup declines expire every ten minutes while key declines survive in the same worker', async () => {
    const f = await fixture();
    const control = join(f.source.path, '.git');
    const steps = join(control, 'steps');
    const flag = join(control, 'fail');
    f.source.write('.git/steps', '');
    f.source.write('.git/fail', '');
    const worker = {
      setup: `if grep -q broken dependency; then echo attempt >> '${control}/attempts'; echo setup-err >&2; test ! -f '${flag}'; fi`,
      inputs: ['dependency'],
    };
    const keyCommit = f.poster.commit({
      'proof.yaml': document(worker, {
        dimensions: { tool: 'printf "%s" "$TOOL"' },
        tasks: { key: { ...task(`touch '${control}/key'`), dimensions: ['tool'] } },
      }),
    });
    f.poster.git('push', '-q', 'origin', 'HEAD:refs/heads/posted');
    expect(f.poster.cli(['post'], { ...f.env, TOOL: 'posted' }).code).toBe(0);
    const [keyJob] = await f.sql`SELECT id FROM jobs WHERE "commit" = ${keyCommit}`;
    let out = '';
    let err = '';
    const child = f.worker.spawnCli(['work'], {
      ...f.workerEnv,
      TOOL: 'different',
      FAST_CLOCK_MS: '20000',
      FAST_CLOCK_TIMEOUT_MS: '600000',
      FAST_CLOCK_STEPS: steps,
    });
    const done = watchOutput(
      child,
      (text) => {
        out = text;
      },
      (text) => {
        err = text;
      },
    );
    const alive = () => expect(child.exitCode, out + err).toBeNull();
    const idle = async () => {
      const [initial] = await f.sql`SELECT seen_at::text AS seen_at FROM workers`;
      await waitFor(async () => {
        alive();
        const [next] = await f.sql`SELECT seen_at::text AS seen_at FROM workers`;
        return next?.seen_at !== initial.seen_at;
      });
    };
    try {
      await waitFor(async () => out.includes('key: key differs from posted key'));
      const commit = f.poster.commit({
        'proof.yaml': document(worker, { tasks: { a: task() } }),
        dependency: 'broken',
      });
      f.post();
      const original = await f.sql`SELECT id, outcome FROM jobs WHERE "commit" = ${commit}`;
      await waitFor(async () => err.includes(`declined commit ${commit}`));
      for (let sample = 0; sample < 2; sample++) await idle();
      expect(bytes(f.source, '.git/attempts')).toBe('attempt\n');
      expect(await f.sql`SELECT id, outcome FROM jobs WHERE "commit" = ${commit}`).toEqual(
        original,
      );
      const doctor = f.poster.cli(['doctor'], f.env);
      expect(doctor.code, doctor.err).toBe(0);
      expect(doctor.out).toContain('project setup');
      expect(doctor.out).toContain('live; last seen');
      expect(bytes(f.source, '.git/steps.armed')).toBe('600000\n');
      appendFileSync(steps, '\n');
      await waitFor(async () => (err.match(/declined commit/g) ?? []).length === 2);
      await idle();
      expect(bytes(f.source, '.git/attempts')).toBe('attempt\n'.repeat(2));
      const healthy = f.poster.commit({ dependency: 'healthy', input: 'healthy' });
      f.post();
      await waitFor(async () => {
        alive();
        const rows = await f.sql`SELECT outcome FROM jobs WHERE "commit" = ${healthy}`;
        return rows.length === 1 && rows[0].outcome === 'green';
      });
      expect(bytes(f.source, '.git/attempts')).toBe('attempt\n'.repeat(2));
      expect(await f.sql`SELECT id, outcome FROM jobs WHERE "commit" = ${commit}`).toEqual(
        original,
      );
      const failures = err.split('\n').filter((line) => line.includes(`declined commit ${commit}`));
      expect(failures).toHaveLength(2);
      for (const line of failures) {
        expect(line).toContain('for 10 minutes: worker setup exit 1; log:');
        expect(readFileSync(line.match(/; log: (.+)/)?.[1] as string, 'utf8')).toContain(
          'setup-err',
        );
      }
      expect(bytes(f.source, '.git/steps.armed')).toBe('600000\n'.repeat(2));
      rmSync(flag);
      appendFileSync(steps, '\n');
      await waitFor(async () => {
        alive();
        const rows = await f.sql<
          { id: string; outcome: string | null }[]
        >`SELECT id, outcome FROM jobs WHERE "commit" = ${commit}`;
        return rows.length === original.length && rows.every((row) => row.outcome === 'green');
      });
      expect(bytes(f.source, '.git/attempts')).toBe('attempt\n'.repeat(3));
      expect(out.match(/key: key differs from posted key/g)).toHaveLength(1);
      expect(await f.sql`SELECT id, outcome FROM jobs WHERE id = ${keyJob.id}`).toEqual([
        { id: keyJob.id, outcome: null },
      ]);
      expect(existsSync(join(control, 'key'))).toBe(false);
      child.kill('SIGTERM');
      await exited(child, done);
      expect((await done).code).toBe(143);
    } catch (error) {
      throw new Error(
        `${error}\nstdout: ${out}\nstderr: ${err}\nattempts: ${existsSync(join(control, 'attempts')) ? bytes(f.source, '.git/attempts') : 'none'}`,
        { cause: error },
      );
    } finally {
      child.kill('SIGKILL');
      await done;
    }
  });
});
