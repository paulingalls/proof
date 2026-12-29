import { expect, test } from 'bun:test';
import { claims } from './support/budget';
import {
  alive,
  family,
  fixture,
  killGroup,
  preloaded,
  spawn,
  stop,
  task,
  until,
  wait,
} from './support/jobs';

const worker = `import { existsSync, writeFileSync } from 'node:fs';
const [id, barrier, delay] = process.argv.slice(2);
const start = Date.now();
writeFileSync('scratch/' + id, String(start));
writeFileSync('scratch/slot-' + id, process.env.PROOF_LANE_SLOT ?? '');
const deadline = Date.now() + 5000;
while (barrier && !existsSync('scratch/' + barrier) && Date.now() < deadline) await Bun.sleep(10);
await Bun.sleep(Number(delay ?? 0));
writeFileSync('scratch/end-' + id, String(Date.now()));`;
const command = (id: string, barrier = '', delay = 0, needs: string[] = []) => ({
  ...task(`'${process.execPath}' worker.ts ${id} '${barrier}' ${delay}`, needs),
  inputs: ['input', 'worker.ts'],
});
const files = { 'worker.ts': worker };
async function finish(running: ReturnType<typeof spawn>, code = 0) {
  await until(() => running.child.exitCode !== null);
  const [out, err] = await running.output;
  expect(await running.child.exited, out + err).toBe(code);
  return out;
}

test('independent commands overlap and finish during provider startup', async () => {
  const f = fixture(
    { a: command('a', '', 0, ['p']), b: command('b', 'c', 1000), c: command('c', 'b', 1000) },
    { p: { start: 'sleep 3' } },
    files,
  );
  const running = spawn(f, '--jobs', '2');
  try {
    const out = await finish(running);
    const ready = out.indexOf("provider 'p' start ready");
    for (const id of ['b', 'c']) {
      const progress = out.search(new RegExp(`^progress: .*; task ${id}$`, 'm'));
      expect(progress).toBeGreaterThan(-1);
      expect(progress).toBeLessThan(ready);
    }
    expect(out.search(/^progress: .*; task a$/m)).toBeGreaterThan(ready);
    expect(out).toContain('summary: green 3');
  } finally {
    await stop(running.child);
  }
}, 15000);

for (const interrupt of [false, true]) {
  test(`ready dependents wait for command capacity; interrupt=${interrupt}`, async () => {
    const f = fixture(
      {
        a: command('a', '', 0, ['p']),
        b: command('b', '', 0, ['p']),
        c: command('c', 'release'),
        d: command('d', 'release'),
      },
      {
        p: {
          start: `touch scratch/starting; ${wait('start-ready')}; '${process.execPath}' worker.ts ready`,
          stop: 'echo stop >> scratch/stops',
        },
      },
      files,
    );
    const running = spawn(f, '--jobs', '2');
    try {
      await until(() => f.has('starting') && f.has('c') && f.has('d'));
      expect(claims(f)).toEqual(['a', 'c', 'd'].map((task) => ({ task, price: 1 })));
      f.mark('start-ready');
      await until(() => f.has('ready'));
      await Bun.sleep(200);
      expect(['c', 'd'].filter(f.has)).toEqual(['c', 'd']);
      for (const id of ['c', 'd']) expect(Number(f.read(id))).toBeLessThan(Number(f.read('ready')));
      expect(f.has('a') || f.has('b')).toBe(false);
      if (interrupt) running.child.kill('SIGINT');
      else f.mark('release');
      const out = await finish(running, interrupt ? 130 : 0);
      expect(out.match(/^provider 'p' start ready/gm)).toHaveLength(1);
      expect(f.read('stops')).toBe('stop\n');
      if (interrupt) {
        expect(f.has('a') || f.has('b')).toBe(false);
        expect(out).toContain('summary: green 0, red 0, incomplete 4');
      } else {
        const events = ['a', 'b', 'c', 'd']
          .flatMap((id) => [
            { time: Number(f.read(id)), delta: 1 },
            { time: Number(f.read(`end-${id}`)), delta: -1 },
          ])
          .sort((a, b) => a.time - b.time || a.delta - b.delta);
        let active = 0;
        for (const event of events) {
          active += event.delta;
          expect(active).toBeLessThanOrEqual(2);
        }
        expect(active).toBe(0);
        expect(out).toContain('summary: green 4');
      }
    } finally {
      f.mark('release');
      f.mark('start-ready');
      await stop(running.child);
    }
  }, 15000);
}

test('provider wait retains the lane slot and reuses its instance', async () => {
  const tasks = {
    a: { ...command('a', 'release-a', 0, ['p']), lane: 'ios' },
    b: { ...command('b', '', 0, ['p']), lane: 'ios' },
    c: command('c', 'release'),
    d: command('d', 'release'),
  };
  const providers = {
    p: {
      lane: 'ios',
      start: `${wait('start')}; echo start >> scratch/starts`,
      stop: 'touch scratch/stopped',
    },
  };
  const f = fixture(tasks, providers, {
    ...files,
    'proof.yaml': JSON.stringify({
      version: 1,
      project: 'jobs',
      tasks,
      providers,
      lanes: { ios: 1 },
    }),
  });
  const running = spawn(f, '--jobs', '2');
  try {
    await until(() => f.has('c') && f.has('d'));
    expect(f.has('a') || f.has('b')).toBe(false);
    f.mark('release');
    f.mark('start');
    await until(() => f.has('a'));
    expect(f.has('b') || f.has('stopped')).toBe(false);
    f.mark('release-a');
    const out = await finish(running);
    expect(f.read('slot-a')).toBe('0');
    expect(f.read('slot-b')).toBe('0');
    expect(Number(f.read('b'))).toBeGreaterThanOrEqual(Number(f.read('end-a')));
    expect(f.read('starts')).toBe('start\n');
    expect(f.has('stopped')).toBe(true);
    expect(out).toContain('summary: green 4');
  } finally {
    for (const marker of ['release', 'start', 'release-a']) f.mark(marker);
    await stop(running.child);
  }
}, 15000);

test('a task whose provider is already ready keeps its job slot', async () => {
  const f = fixture(
    {
      a: command('a', '', 0, ['p']),
      b: command('b', 'release'),
      c: command('c', 'release-c'),
      d: command('d', '', 0, ['p']),
      e: command('e', 'release'),
    },
    { p: { start: 'true' } },
    files,
  );
  const running = spawn(f, '--jobs', '2');
  try {
    await until(() => f.has('b') && f.has('c'));
    f.mark('release-c');
    await until(() => f.has('end-a'));
    await until(() => f.has('d'));
    expect(f.has('end-b')).toBe(false);
    f.mark('release');
    expect(await finish(running)).toContain('summary: green 5');
  } finally {
    for (const marker of ['release', 'release-c']) f.mark(marker);
    await stop(running.child);
  }
}, 15000);

test('a run ends when its memory sampler fails while a task waits for a job slot', async () => {
  const f = fixture(
    { a: command('a', '', 0, ['p']), c: command('c', 'release'), d: command('d', 'release') },
    { p: { start: `sleep 1; '${process.execPath}' worker.ts ready` } },
    files,
  );
  // The sampler keeps its error, so every later check throws again.
  const running = preloaded(
    f,
    `
    import { existsSync } from 'node:fs';
    import { TaskMemories } from ${JSON.stringify(new URL('../src/task-memory.ts', import.meta.url).pathname)};
    TaskMemories.prototype.check = () => {
      if (existsSync('scratch/fail')) throw new Error('task-memory sampler: injected');
    };
  `,
    ['run', '--jobs', '2'],
  );
  try {
    await until(() => f.has('ready') && f.has('c') && f.has('d'));
    await Bun.sleep(200);
    expect(f.has('a')).toBe(false);
    f.mark('fail');
    f.mark('release');
    const out = await finish(running, 2);
    expect(out).toContain('incomplete a');
    expect(f.has('a')).toBe(false);
  } finally {
    f.mark('release');
    running.child.kill('SIGKILL');
    await running.child.exited;
  }
}, 15000);

for (const interrupt of [false, true]) {
  test(`an active start drains its group and stops after cancellation; interrupt=${interrupt}`, async () => {
    const f = fixture(
      { a: task('touch scratch/a', ['p']), pending: task('true') },
      {
        p: {
          start: `trap 'kill $kid; wait $kid; exit 130' INT TERM; echo $$ > scratch/pid; sleep 60 & kid=$!; echo $kid > scratch/child; wait $kid`,
          stop: 'touch scratch/stopped',
          cores: 1,
        },
      },
    );
    f.env.PROOF_CPUS = '2';
    const running = preloaded(
      f,
      `
      import { existsSync } from 'node:fs';
      import { Database } from 'bun:sqlite';
      const exec = Database.prototype.exec;
      let fired = false;
      Database.prototype.exec = function(sql, ...args) {
        if (${!interrupt} && !fired && this.filename === process.env.PROOF_STATE_DIR + '/core-budget.db'
            && sql === 'BEGIN IMMEDIATE' && existsSync('scratch/child')) {
          fired = true;
          throw new Error('injected ledger failure');
        }
        return exec.call(this, sql, ...args);
      };
    `,
      ['run', '--jobs', '2'],
    );
    try {
      await until(() => f.has('child'));
      if (interrupt) {
        expect(claims(f)).toContainEqual({ task: 'a', price: 2 });
        running.child.kill('SIGINT');
      }
      await finish(running, interrupt ? 130 : 2);
      expect(f.has('stopped')).toBe(true);
      expect(f.has('a')).toBe(false);
      expect(alive(Number(f.read('pid')))).toBe(false);
      expect(alive(Number(f.read('child')))).toBe(false);
      expect(claims(f)).toEqual([]);
      if (!interrupt) expect((await running.output)[1]).toContain('injected ledger failure');
    } catch (error) {
      throw new Error(
        `${error}\n${running.text()}\n${family(running.child.pid)}\n${JSON.stringify(claims(f))}`,
      );
    } finally {
      await stop(running.child);
    }
  }, 15000);
}

test('dispatch failure ends a task before stopping its provider', async () => {
  const f = fixture(
    {
      a: task(`echo $$ > scratch/pid; ${wait('release')}`, ['p']),
      b: task(`touch scratch/b; ${wait('release-b')}`),
      pending: task('true'),
    },
    {
      p: {
        start: 'true',
        // Abort's SIGKILL ends the process before a stop that does not wait can spawn; the run's
        // recorded result is what ends the task.
        stop: `bun -e "import { Database } from 'bun:sqlite'; const db = new Database(process.env.PROOF_STATE_DIR + '/proof.db', { readonly: true }); console.log(db.query(\\"SELECT 1 FROM results WHERE task = 'a'\\").get() ? 'ended' : 'alive')" >> scratch/stops`,
      },
    },
  );
  f.env.PROOF_CPUS = '2';
  const running = preloaded(
    f,
    `
    import { existsSync, writeFileSync } from 'node:fs';
    import { Database } from 'bun:sqlite';
    const exec = Database.prototype.exec;
    let fired = false;
    Database.prototype.exec = function(sql, ...args) {
      if (!fired && this.filename === process.env.PROOF_STATE_DIR + '/core-budget.db'
          && sql === 'BEGIN IMMEDIATE' && existsSync('scratch/pid') && existsSync('scratch/wake')) {
        fired = true;
        writeFileSync('scratch/injected', 'yes');
        throw new Error('injected dispatch failure');
      }
      return exec.call(this, sql, ...args);
    };
  `,
    ['run', '--jobs', '3'],
  );
  try {
    await until(() => f.has('pid') && f.has('b'));
    f.mark('wake');
    await until(() => f.has('stops'));
  } finally {
    f.mark('release');
    f.mark('release-b');
    f.mark('wake');
    if (f.has('pid')) killGroup(Number(f.read('pid')));
    await running.child.exited;
  }
  const [out, err] = await running.output;
  expect(f.has('injected'), out + err).toBe(true);
  expect([1, 2], out + err).toContain(await running.child.exited);
  expect(out + err).toContain('injected dispatch failure');
  expect(f.read('stops'), out + err).toBe('ended\n');
  expect(
    f
      .rows()
      .filter((row) => row.task === 'a')
      .map((row) => row.outcome),
  ).toEqual(['incomplete']);
  expect(f.rows('proofs').filter((row) => row.task === 'a')).toEqual([]);
});
