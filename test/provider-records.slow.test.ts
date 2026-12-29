import { expect, test } from 'bun:test';
import {
  appendFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { groupAlive } from '../src/process-table';
import { family, fixture, killGroup, preloaded, spawn, stop, task, until } from './support/jobs';

function setup(laned = false) {
  const f = fixture({});
  const control = f.directory();
  const command = (phase: string) =>
    `echo $$ > "${control}/group-${phase}-$PROOF_LANE_SLOT"; exec '${process.execPath}' lifecycle.ts ${phase}`;
  const dependent = {
    ...task(command('task'), ['stack']),
    inputs: ['input', 'lifecycle.ts'],
    ...(laned ? { lane: 'slots' } : {}),
  };
  const providers = {
    stack: {
      start: command('start'),
      stop: command('stop'),
      ...(laned ? { lane: 'slots' } : {}),
    },
  };
  const tasks = { a: dependent, ...(laned ? { b: dependent } : {}), probe: task('true') };
  const declaration = { version: 1, project: 'jobs', providers, tasks, lanes: { slots: 2 } };
  f.repo.commit({
    'proof.yaml': JSON.stringify(declaration),
    'lifecycle.ts': `import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
const control = ${JSON.stringify(control)};
const phase = process.argv[2];
const slot = process.env.PROOF_LANE_SLOT ?? 'none';
const owner = process.env.PROOF_RUN_PID ?? 'task';
appendFileSync(control + '/events', phase + ':' + owner + ':' + slot + '\\n');
writeFileSync(control + '/' + phase + '-' + slot, 'yes');
if (phase === 'start') writeFileSync(process.env.PROOF_PROVIDER_ENV!, 'SECRET=private_export_value\\n');
if (phase === 'stop' && existsSync(control + '/fail')) {
  console.error('recovery diagnostic'); process.exit(7);
}
while (existsSync(control + '/hold-' + phase)) await Bun.sleep(10);
`,
  });
  const events = () =>
    existsSync(join(control, 'events'))
      ? readFileSync(join(control, 'events'), 'utf8').trim().split('\n')
      : [];
  const mark = (name: string) => writeFileSync(join(control, name), 'yes');
  const clear = (name: string) => rmSync(join(control, name), { force: true });
  const records = () => {
    const directory = join(f.env.PROOF_STATE_DIR, 'provider-records');
    return existsSync(directory)
      ? readdirSync(directory).map((name) => readFileSync(join(directory, name), 'utf8'))
      : [];
  };
  async function held(phase: 'start' | 'task', action: (pid: number) => void = () => {}) {
    mark(`hold-${phase}`);
    const running = spawn(f, '--fresh', '--jobs', '2', '--tasks', ...(laned ? ['a', 'b'] : ['a']));
    let exited = false;
    try {
      await until(
        () =>
          running.child.exitCode !== null ||
          (laned ? ['0', '1'] : ['none']).every((slot) =>
            existsSync(join(control, `${phase}-${slot}`)),
          ),
      );
      if (running.child.exitCode !== null) throw new Error((await running.output).join('\n'));
      action(running.child.pid);
      running.child.kill('SIGKILL');
      await running.child.exited;
      exited = true;
      return running.child.pid;
    } finally {
      clear(`hold-${phase}`);
      if (!exited) {
        running.child.kill('SIGKILL');
        await running.child.exited;
      }
      const groups = readdirSync(control)
        .filter((name) => name.startsWith('group-'))
        .map((name) => ({ name, pid: Number(readFileSync(join(control, name), 'utf8')) }));
      for (const { pid } of groups) killGroup(pid);
      await Promise.all([
        running.output,
        ...groups.map(async ({ name, pid }) => {
          await until(() => !groupAlive(pid));
          clear(name);
        }),
      ]);
    }
  }
  return { ...f, control, events, mark, clear, records, held, declaration, command };
}

function recovered(output: string, pid: number) {
  return output.split('\n').filter((line) => line.includes(`dead run ${pid}`));
}

test('dead run is stopped before this run starts providers; normal and SIGTERM leave no debt', async () => {
  const f = setup();
  expect(f.run('--tasks', 'a').code).toBe(0);
  expect(f.records()).toEqual([]);
  f.mark('hold-task');
  rmSync(join(f.control, 'task-none'));
  const normal = spawn(f, '--fresh', '--tasks', 'a');
  try {
    await until(() => normal.child.exitCode !== null || existsSync(join(f.control, 'task-none')));
    if (normal.child.exitCode !== null) throw new Error((await normal.output).join('\n'));
    normal.child.kill('SIGTERM');
    await normal.child.exited;
    await normal.output;
  } finally {
    f.clear('hold-task');
    await stop(normal.child);
  }
  expect(f.records()).toEqual([]);
  rmSync(join(f.control, 'task-none'));
  let saved: string[] = [];
  const pid = await f.held('task', () => {
    saved = f.records();
    expect(f.run('--tasks', 'probe').code).toBe(0);
    expect(f.events().filter((line) => line.startsWith('stop:'))).toHaveLength(2);
  });
  const other = fixture({ probe: task('true') });
  expect(other.repo.cli(['run'], f.env).code).toBe(0);
  expect(f.events().filter((line) => line.startsWith('stop:'))).toHaveLength(2);
  f.declaration.providers.stack.stop = f.command('new-stop');
  f.repo.commit({ 'proof.yaml': JSON.stringify(f.declaration) });
  const next = f.run('--fresh', '--tasks', 'a');
  expect(next.code, next.out + next.err).toBe(0);
  expect(f.events()).toContain(`stop:${pid}:none`);
  const old = f.events().indexOf(`stop:${pid}:none`);
  expect(f.events()[old + 1]).toStartWith('start:');
  expect(recovered(next.out, pid)).toHaveLength(1);
  expect(recovered(next.out, pid)[0]).toContain("provider 'stack'");
  expect(saved).toHaveLength(1);
  expect(JSON.parse(saved[0] ?? '{}')).toMatchObject({
    cwd: realpathSync(f.repo.path),
    pid,
    name: 'stack',
    stop: f.command('stop'),
  });
  expect(saved.join('')).not.toContain('private_export_value');
  expect(f.records()).toEqual([]);
  const third = f.run('--tasks', 'a');
  expect(third.code).toBe(0);
  expect(recovered(third.out, pid)).toEqual([]);
});

test('a killed start owes a stop even before it is ready', async () => {
  const f = setup();
  const pid = await f.held('start');
  const next = f.run('--tasks', 'probe');
  expect(next.code).toBe(0);
  expect(f.events()).toContain(`stop:${pid}:none`);
  expect(recovered(next.out, pid)).toHaveLength(1);
  expect(f.records()).toEqual([]);
});

test('each killed lane instance is stopped with its own slot', async () => {
  const f = setup(true);
  const pid = await f.held('task');
  const next = f.repo.cli(['run', '--tasks', 'probe'], { ...f.env, PROOF_LANE_SLOT: '99' });
  expect(next.code).toBe(0);
  expect(
    f
      .events()
      .filter((line) => line.startsWith('stop:'))
      .sort(),
  ).toEqual([`stop:${pid}:0`, `stop:${pid}:1`]);
  expect(recovered(next.out, pid)).toHaveLength(2);
  expect(
    recovered(next.out, pid)
      .sort()
      .map((line) => line.split(' dead run')[0]),
  ).toEqual(["provider 'stack[0]'", "provider 'stack[1]'"]);
  expect(f.records()).toEqual([]);
});

test('failed recovery retains its command and diagnostic log for the next entry', async () => {
  const f = setup();
  const pid = await f.held('task');
  f.mark('fail');
  for (let attempt = 1; attempt <= 2; attempt++) {
    const next = f.run('--fresh', '--tasks', 'probe');
    expect(next.code, next.out + next.err).toBe(0);
    expect(next.out).toContain('green probe');
    expect(f.events().filter((line) => line === `stop:${pid}:none`)).toHaveLength(attempt);
    const lines = recovered(next.out, pid);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('failed');
    const path = lines[0]?.match(/log: (.+)$/)?.[1];
    expect(path).toBeDefined();
    expect(readFileSync(path ?? '', 'utf8')).toContain('recovery diagnostic');
    expect(f.records()).toHaveLength(1);
  }
  f.clear('fail');
  expect(f.run('--tasks', 'probe').code).toBe(0);
  expect(f.events().filter((line) => line === `stop:${pid}:none`)).toHaveLength(3);
  expect(f.records()).toEqual([]);
  expect(recovered(f.run('--tasks', 'probe').out, pid)).toEqual([]);
});

test('a recovered stop past five minutes is killed, retained and retried on the next entry', async () => {
  const f = setup();
  const pid = await f.held('task');
  f.mark('hold-stop');
  const steps = join(f.directory(), 'steps');
  writeFileSync(steps, '');
  f.env.FAST_CLOCK_TIMEOUT_MS = '300000';
  f.env.FAST_CLOCK_STEPS = steps;
  const run = preloaded(
    f,
    `await import(${JSON.stringify(new URL('./support/fast-clock.ts', import.meta.url).pathname)});`,
    ['run', '--tasks', 'probe'],
  );
  try {
    await until(() => existsSync(`${steps}.armed`) && existsSync(join(f.control, 'stop-none')));
    expect(run.child.exitCode).toBeNull();
    appendFileSync(steps, '\n');
    await until(() => run.child.exitCode !== null);
    expect(await run.child.exited).toBe(0);
    const group = Number(readFileSync(join(f.control, 'group-stop-'), 'utf8'));
    expect(groupAlive(group)).toBe(false);
    const out = (await run.output).join('\n');
    expect(out).toContain('green probe');
    const lines = recovered(out, pid);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('stop failed');
    const path = lines[0]?.match(/log: (.+)$/)?.[1];
    expect(path).toBeDefined();
    expect(existsSync(path ?? '')).toBe(true);
    expect(f.records()).toHaveLength(1);
    expect(f.events().filter((line) => line === `stop:${pid}:none`)).toHaveLength(1);
  } catch (error) {
    throw new Error(`${error}\n${run.text()}\n${family(run.child.pid)}`);
  } finally {
    f.clear('hold-stop');
    await stop(run.child);
    await run.output;
  }
  expect(f.run('--tasks', 'probe').code).toBe(0);
  expect(f.events().filter((line) => line === `stop:${pid}:none`)).toHaveLength(2);
  expect(f.records()).toEqual([]);
});

test('missing checkout is reported once and discarded without executing its stop', async () => {
  const f = setup();
  await f.held('task');
  f.repo.close();
  const other = fixture({ probe: task('true') });
  const next = other.repo.cli(['run'], f.env);
  expect(next.code).toBe(0);
  expect(next.out).toContain(`provider 'stack'`);
  expect(next.out).toContain(f.repo.path);
  expect(f.events().some((line) => line.startsWith('stop:'))).toBe(false);
  expect(f.records()).toEqual([]);
  expect(other.repo.cli(['run'], f.env).out).not.toContain(f.repo.path);
});
