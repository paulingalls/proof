import { expect, test } from 'bun:test';
import { closeSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { alive, fixture, killGroup, spawn, task } from './support/jobs';
import { isolatedEnv } from './support/repo';

const cli = new URL('../src/cli.ts', import.meta.url).pathname;
const sleeping = 'echo $$ > scratch/pid; sleep 120; :';

function groupAlive(pid: number) {
  try {
    return alive(-pid);
  } catch (error) {
    // macOS can report EPERM while only zombies remain in a process group.
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return true;
    throw error;
  }
}

function assertIncomplete(f: ReturnType<typeof fixture>) {
  expect(f.rows()).toMatchObject([{ task: 'work', outcome: 'incomplete' }]);
  expect(f.rows('proofs')).toEqual([]);
}

test('SIGHUP drains the task group and records incomplete with exit 129', async () => {
  const f = fixture({ work: task(sleeping) });
  const { child, output } = spawn(f);
  let pid: number | undefined;
  try {
    // Under the parallel slow suite the run can take longer than until's 8 s to start.
    await eventually(() => f.has('pid'), Date.now() + 20000).catch(async (error) => {
      child.kill('SIGKILL');
      throw new Error(`${error.message}: ${(await output).join('')}`);
    });
    pid = Number(f.read('pid'));
    child.kill('SIGHUP');
    // Groups alive 10 s after a hangup are SIGKILLed; wait past that bound, not until's 8 s.
    await eventually(() => child.exitCode !== null, Date.now() + 15000).catch(async (error) => {
      child.kill('SIGKILL');
      throw new Error(`${error.message}: ${(await output).join('')}`);
    });
    expect(await child.exited).toBe(129);
    // A survivor seen once at land (2026-12-12) left no trace; name what is still in the group.
    const survivors = () =>
      Bun.spawnSync(['ps', '-axo', 'pid=,pgid=,stat=,command='])
        .stdout.toString()
        .split('\n')
        .filter((line) => line.trim().split(/\s+/)[1] === String(pid));
    expect(groupAlive(pid), survivors().join('\n')).toBe(false);
    assertIncomplete(f);
  } finally {
    if (pid) killGroup(pid);
    if (child.exitCode === null) child.kill('SIGKILL');
    await child.exited;
    await output;
  }
}, 30000);

async function eventually(check: () => boolean, deadline: number) {
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('orphan did not stop before deadline');
    await Bun.sleep(20);
  }
}

async function orphan({ ignores = false, teardown = false, termFirst = false } = {}) {
  // Teardown begun after the ten-second escalation gets a timer for the rest of its 60 s; run a
  // tenth of it and assert what was asked for.
  const lateTeardown = teardown && !termFirst;
  const f = fixture(
    { work: task(`${ignores ? "trap '' TERM HUP; " : ''}${sleeping}`, teardown ? ['stack'] : []) },
    teardown
      ? {
          stack: {
            start: 'true',
            stop: "trap '' TERM HUP; echo $$ > scratch/stop-pid; sleep 120 &",
          },
        }
      : {},
  );
  f.repo.write(
    'scratch/exit.ts',
    "import { writeFileSync } from 'node:fs'; process.on('exit', c => writeFileSync(process.env.EXIT_FILE!, String(c)));" +
      (lateTeardown
        ? `const real = setTimeout;
globalThis.setTimeout = (run, ms, ...args) => {
  if (ms > 20000) writeFileSync('scratch/budget', String(ms));
  return real(run, ms > 20000 ? ms / 10 : ms, ...args);
};`
        : ''),
  );
  const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
  const out = openSync(join(f.repo.path, 'scratch/stdout'), 'w');
  const err = openSync(join(f.repo.path, 'scratch/stderr'), 'w');
  const parent = Bun.spawn(
    [
      'sh',
      '-c',
      `${quote(process.execPath)} --no-env-file --preload ./scratch/exit.ts ${quote(cli)} run & echo $! > scratch/cli-pid; while ! test -f scratch/pid; do kill -0 $! || exit 1; sleep 0.01; done; ${termFirst ? 'kill -TERM $!; sleep 1; ' : ''}exit 0`,
    ],
    {
      cwd: f.repo.path,
      env: {
        ...isolatedEnv(),
        ...f.env,
        PROOF_STORE: undefined,
        HOME: undefined,
        XDG_CONFIG_HOME: undefined,
        EXIT_FILE: join(f.repo.path, 'scratch/exit'),
      },
      stdout: out,
      stderr: err,
    },
  );
  closeSync(out);
  closeSync(err);
  try {
    expect(await parent.exited).toBe(0);
    const lostAt = Date.now();
    if (!f.has('pid')) throw new Error(`task not ready: ${f.read('stdout')} ${f.read('stderr')}`);
    const pid = Number(f.read('pid'));
    const runPid = Number(f.read('cli-pid'));
    if (ignores && !termFirst) {
      await Bun.sleep(2500);
      expect(groupAlive(pid)).toBe(true);
      expect(alive(runPid)).toBe(true);
    }
    await eventually(() => !groupAlive(pid), lostAt + 15000);
    if (teardown) {
      await eventually(() => f.has('stop-pid'), lostAt + 15000);
      await eventually(() => !groupAlive(Number(f.read('stop-pid'))), lostAt + 30000);
    }
    if (lateTeardown) {
      expect(Number(f.read('budget'))).toBeGreaterThan(40000);
      expect(Number(f.read('budget'))).toBeLessThanOrEqual(50000);
    }
    await eventually(() => !alive(runPid), lostAt + (teardown ? 30000 : 15000));
    expect(f.read('exit')).toBe(termFirst ? '143' : '129');
    assertIncomplete(f);
  } finally {
    for (const name of ['pid', 'stop-pid']) if (f.has(name)) killGroup(Number(f.read(name)));
    if (f.has('cli-pid') && alive(Number(f.read('cli-pid'))))
      process.kill(Number(f.read('cli-pid')), 'SIGKILL');
    if (parent.exitCode === null) parent.kill('SIGKILL');
    await parent.exited;
    if (f.has('cli-pid'))
      await eventually(() => !alive(Number(f.read('cli-pid'))), Date.now() + 5000);
  }
}

test('lost parent drains the task and records incomplete with exit 129', () => orphan(), 30000);

test(
  'lost parent escalates once after ten seconds for a task ignoring TERM and HUP',
  () => orphan({ ignores: true }),
  30000,
);
test(
  'lost parent budgets hanging teardown even when it begins after escalation',
  () => orphan({ ignores: true, teardown: true }),
  45000,
);
test(
  'lost parent after SIGTERM still budgets teardown begun after the hangup',
  () => orphan({ ignores: true, teardown: true, termFirst: true }),
  45000,
);

test('a background process that dropped the task marker dies with its task', async () => {
  const f = fixture({
    work: task('env -i /bin/sleep 60 >/dev/null 2>&1 & echo $! > scratch/bg; echo started'),
  });
  const { child, output } = spawn(f);
  try {
    // The sleep outlasts this deadline threefold: a run that waits it out is red here.
    await eventually(() => child.exitCode !== null, Date.now() + 20000).catch(async (error) => {
      child.kill('SIGKILL');
      throw new Error(`${error.message}: ${(await output).join('')}`);
    });
    expect(await child.exited).toBe(0);
    expect(alive(Number(f.read('bg')))).toBe(false);
    expect(f.rows()).toMatchObject([{ task: 'work', outcome: 'green' }]);
  } finally {
    if (f.has('bg') && alive(Number(f.read('bg')))) process.kill(Number(f.read('bg')), 'SIGKILL');
    if (child.exitCode === null) child.kill('SIGKILL');
    await child.exited;
    await output;
  }
}, 30000);
