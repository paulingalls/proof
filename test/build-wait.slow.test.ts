import { expect, test } from 'bun:test';
import type { Provider, Task } from '../src/declarations';
import { alive, fixture, killGroup, spawn, stop, task, until, wait } from './support/jobs';

const laned = (id: string, needs: string[] = [], lane = 'l') => ({
  ...task(`echo "$PROOF_LANE_SLOT" > scratch/${id}`, needs),
  lane,
});
function setup(tasks: Record<string, Task>, providers: Record<string, Provider>) {
  return fixture(tasks, providers, {
    'proof.yaml': JSON.stringify({
      version: 1,
      project: 'jobs',
      lanes: { l: 1, m: 1 },
      tasks,
      providers,
    }),
  });
}
async function finish(r: ReturnType<typeof spawn>, code = 0) {
  await until(() => r.child.exitCode !== null);
  const [out, err] = await r.output;
  expect(await r.child.exited, out + err).toBe(code);
  return out + err;
}
const build = {
  start: `echo start >> scratch/starting; ${wait('release')}; touch scratch/ready`,
  stop: 'echo stop >> scratch/stopped',
};

for (const jobs of [1, 2]) {
  test(`unlaned build waits outside lane only above one job: jobs=${jobs}`, async () => {
    const f = setup(
      {
        ...(jobs === 2 ? { z: task(wait('release-z')) } : {}),
        a: laned('a', ['build']),
        b: { ...laned('b'), run: 'echo b >> scratch/order; echo "$PROOF_LANE_SLOT" > scratch/b' },
        u: task('echo u >> scratch/order'),
      },
      { build },
    );
    for (const [id, seconds] of Object.entries({
      a: '100',
      b: '1',
      u: '20',
      ...(jobs === 2 ? { z: '1000' } : {}),
    }))
      expect(
        f.repo.cli(['record', id, '--outcome', 'green', '--seconds', seconds], f.env).code,
      ).toBe(0);
    const r = spawn(f, '--jobs', String(jobs), '--fresh');
    try {
      await until(() => f.has('starting'));
      if (jobs === 2) {
        await until(() => f.rows().at(-1)?.task === 'b');
        expect(f.rows().at(-1)?.outcome).toBe('green');
        expect(f.has('ready') || f.has('a')).toBe(false);
        expect(f.read('b').trim()).toBe('0');
        f.mark('release-z');
        await until(() => f.rows().length === 7);
        expect(f.read('order')).toBe('b\nu\n');
      } else {
        await Bun.sleep(100);
        expect(f.has('b') || f.has('order')).toBe(false);
      }
      f.mark('release');
      await finish(r);
      expect(f.read('a').trim()).toBe('0');
      expect(f.rows()).toHaveLength(jobs === 2 ? 8 : 6);
      expect(
        f
          .rows()
          .slice(jobs === 2 ? 4 : 3)
          .every((row) => row.outcome === 'green'),
      ).toBe(true);
      expect(f.read('starting')).toBe('start\n');
      expect(f.read('stopped')).toBe('stop\n');
    } finally {
      await stop(r.child);
    }
  }, 15000);
}

for (const mode of ['distinct', 'shared', 'interrupt', 'already-starting']) {
  test(`unlaned admission starts serialize: ${mode}`, async () => {
    const f = setup(
      {
        a:
          mode === 'already-starting'
            ? task('touch scratch/a', ['b1'])
            : laned('a', mode === 'shared' ? ['b1', 'b2'] : ['b1']),
        ...(mode === 'already-starting' ? { c: laned('c', ['signal'], 'm') } : {}),
        ...(mode === 'shared' ? {} : { b: laned('b', ['b2'], 'm') }),
      },
      {
        // macOS sh can swallow a SIGINT that lands as a loop's child exits; exec leaves no shell.
        b1:
          mode === 'interrupt'
            ? { ...build, start: 'echo start >> scratch/starting; exec sleep 60' }
            : build,
        ...(mode === 'already-starting' ? { signal: { lane: 'm', start: wait('starting') } } : {}),
        b2: {
          start: 'test -f scratch/ready || touch scratch/overlap; echo start >> scratch/second',
          stop: 'touch scratch/stop2',
        },
      },
    );
    const r = spawn(f, '--jobs', '3');
    try {
      await until(() => f.has(mode === 'already-starting' ? 'c' : 'starting'));
      await Bun.sleep(150);
      expect(f.has('second')).toBe(false);
      if (mode === 'interrupt') {
        r.child.kill('SIGINT');
        await finish(r, 130);
        expect(f.has('second') || f.has('a') || f.has('b')).toBe(false);
        expect(f.rows()).toMatchObject([{ task: 'a', outcome: 'incomplete' }]);
      } else {
        f.mark('release');
        await finish(r);
        expect(f.has('overlap')).toBe(false);
        expect(f.read('second')).toBe('start\n');
        expect(f.rows()).toHaveLength(mode === 'shared' ? 1 : mode === 'already-starting' ? 3 : 2);
        expect(f.rows().every((row) => row.outcome === 'green')).toBe(true);
      }
      expect(f.read('starting')).toBe('start\n');
      expect(f.read('stopped')).toBe('stop\n');
    } finally {
      await stop(r.child);
    }
  }, 15000);
}

test('failed background start settles, blocks once, and leaves PROVEN providers untouched', async () => {
  const f = setup(
    { a: laned('a', ['build']), b: laned('b'), proven: laned('proven', ['unused']) },
    {
      build: {
        start: `echo start >> scratch/starting; ${wait('release')}; exit 7`,
        stop: build.stop,
      },
      unused: { start: 'touch scratch/unwanted' },
    },
  );
  expect(f.repo.cli(['record', 'proven', '--outcome', 'green'], f.env).code).toBe(0);
  const r = spawn(f, '--jobs', '2');
  try {
    await until(() => f.has('starting'));
    await until(() => f.rows().some((row) => row.task === 'b' && row.outcome === 'green'));
    f.mark('release');
    const out = await finish(r, 1);
    expect(out).toContain("incomplete a; blocked by provider 'build'");
    expect(out).toContain("provider 'build': 1 tasks blocked");
    expect(f.rows().at(-1)).toMatchObject({ task: 'a', outcome: 'incomplete' });
    expect(f.has('a') || f.has('unwanted')).toBe(false);
    expect(f.read('starting')).toBe('start\n');
    expect(f.read('stopped')).toBe('stop\n');
  } finally {
    await stop(r.child);
  }
}, 15000);

test('background first attempt remembers staged mismatches for every dependent', async () => {
  const f = setup(
    { a: laned('a', ['build']), b: laned('b', ['build']) },
    {
      build: { start: 'cp input scratch/served; git restore input' },
    },
  );
  for (const id of ['a', 'b']) {
    expect(f.repo.cli(['record', id, '--outcome', 'green'], f.env).code).toBe(0);
    expect(f.repo.cli(['record', id, '--outcome', 'red'], f.env).code).toBe(0);
  }
  const proofs = f.rows('proofs');
  const contests = f.rows('contradictions');
  f.repo.write('input', 'unstaged');
  const r = spawn(f, '--staged', '--jobs', '2');
  const out = await finish(r);
  expect(f.read('served')).toBe('unstaged');
  expect(out.match(/no proof published: provider can see unstaged 'input'/g)).toHaveLength(2);
  expect(f.rows('proofs')).toEqual(proofs);
  expect(f.rows('contradictions')).toEqual(contests);
  expect(
    f
      .rows()
      .slice(-2)
      .map((row) => row.outcome),
  ).toEqual(['green', 'green']);
});

for (const invalid of [true, false]) {
  test(`background ${invalid ? 'refresh' : 'predicate'} error drains active work`, async () => {
    const tasks = {
      a: laned('a', ['build']),
      b: laned('b', ['next'], 'm'),
      c: task('echo $$ > scratch/pid; exec sleep 60'),
      // Refresh: every job held, so only the rejection handler can end the run promptly.
      ...(invalid ? { d: task('echo $$ > scratch/pid2; exec sleep 60') } : {}),
    };
    const providers = {
      build: {
        start: `${wait(invalid ? 'pid2' : 'pid')}; ${wait('pid')}; cp scratch/changed proof.yaml`,
        stop: build.stop,
      },
      next: { start: 'touch scratch/second' },
    };
    const f = setup(tasks, providers);
    f.repo.write(
      'scratch/changed',
      invalid
        ? 'invalid'
        : JSON.stringify({
            version: 1,
            project: 'jobs',
            lanes: { l: 1, m: 1 },
            tasks: { ...tasks, a: laned('a', ['added']) },
            providers: { ...providers, added: { start: 'touch scratch/second' } },
          }),
    );
    const r = spawn(f, '--jobs', '2');
    try {
      const out = await finish(r, 2);
      expect(out).not.toContain('summary:');
      if (!invalid) expect(out).toContain("unknown provider 'added' at run entry");
      expect(f.has('a') || f.has('b') || f.has('second')).toBe(false);
      for (const pid of invalid ? ['pid', 'pid2'] : ['pid'])
        expect(alive(Number(f.read(pid)))).toBe(false);
      expect(f.read('stopped')).toBe('stop\n');
    } finally {
      for (const pid of ['pid', 'pid2']) if (f.has(pid)) killGroup(Number(f.read(pid)));
      await stop(r.child);
    }
  }, 15000);
}

test('an exhausted lane blocks its task without starting the unlaned build', async () => {
  const f = setup(
    { x: laned('x', ['stack']), a: laned('a', ['build']) },
    { stack: { lane: 'l', start: 'exit 1' }, build: { start: 'touch scratch/built' } },
  );
  for (const [id, seconds] of Object.entries({ x: '100', a: '1' }))
    expect(f.repo.cli(['record', id, '--outcome', 'green', '--seconds', seconds], f.env).code).toBe(
      0,
    );
  const out = await finish(spawn(f, '--jobs', '2', '--fresh'), 1);
  expect(out).toContain("lane 'l' exhausted");
  expect(f.has('built') || f.has('a')).toBe(false);
}, 15000);

test('solo and unlaned tasks start their unlaned providers as before', async () => {
  const f = setup(
    {
      s: { ...task('touch scratch/s', ['q']), lane: 'solo' },
      u1: task('touch scratch/u1', ['p1']),
      u2: task('touch scratch/u2', ['p2']),
    },
    { q: { start: 'true' }, p1: { start: wait('release') }, p2: { start: 'touch scratch/p2' } },
  );
  const r = spawn(f, '--jobs', '3');
  try {
    await until(() => f.has('p2'));
    f.mark('release');
    await finish(r);
    expect(['s', 'u1', 'u2'].every((id) => f.has(id))).toBe(true);
  } finally {
    await stop(r.child);
  }
}, 15000);

test('a laned provider still starting does not hold back an unlaned build', async () => {
  const f = setup(
    {
      y: { ...laned('y'), run: wait('signal-started') },
      a: laned('a', ['b1']),
      c: laned('c', ['signal'], 'm'),
    },
    {
      b1: { start: 'touch scratch/starting' },
      signal: { lane: 'm', start: `touch scratch/signal-started; ${wait('starting')}` },
    },
  );
  for (const [id, seconds] of Object.entries({ y: '100', c: '50', a: '1' }))
    expect(f.repo.cli(['record', id, '--outcome', 'green', '--seconds', seconds], f.env).code).toBe(
      0,
    );
  const r = spawn(f, '--jobs', '3', '--fresh');
  try {
    await finish(r);
    expect(f.has('a') && f.has('c')).toBe(true);
  } finally {
    await stop(r.child);
  }
}, 15000);
