import { expect, test } from 'bun:test';
import type { Provider, Task } from '../src/declarations';
import { fixture, spawn, stop, task, until, wait } from './support/jobs';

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
      { a: laned('a', ['build']), b: laned('b'), u: task('echo u >> scratch/order') },
      { build },
    );
    for (const [id, seconds] of [
      ['a', '100'],
      ['b', '1'],
      ['u', '20'],
    ] as const)
      expect(
        f.repo.cli(['record', id, '--outcome', 'green', '--seconds', seconds], f.env).code,
      ).toBe(0);
    const r = spawn(f, '--jobs', String(jobs), '--fresh');
    try {
      await until(() => f.has('starting'));
      if (jobs === 2) {
        await until(() =>
          f
            .rows()
            .slice(3)
            .some((row) => row.task === 'b' && row.outcome === 'green'),
        );
        expect(f.has('ready') || f.has('a')).toBe(false);
        expect(f.read('b').trim()).toBe('0');
      } else {
        await Bun.sleep(100);
        expect(f.has('b') || f.has('u')).toBe(false);
      }
      f.mark('release');
      await finish(r);
      expect(f.read('a').trim()).toBe('0');
      expect(
        f
          .rows()
          .slice(-3)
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
        ...(mode === 'shared' ? {} : { b: laned('b', ['b2'], 'm') }),
      },
      {
        b1: build,
        b2: {
          start: 'test -f scratch/ready || touch scratch/overlap; echo start >> scratch/second',
          stop: 'touch scratch/stop2',
        },
      },
    );
    const r = spawn(f, '--jobs', '3');
    try {
      await until(() => f.has('starting'));
      await Bun.sleep(150);
      expect(f.has('second')).toBe(false);
      if (mode === 'interrupt') {
        r.child.kill('SIGINT');
        await finish(r, 130);
        expect(f.has('second') || f.has('a') || f.has('b')).toBe(false);
      } else {
        f.mark('release');
        await finish(r);
        expect(f.has('overlap')).toBe(false);
        expect(f.read('second')).toBe('start\n');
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

test('a background refresh error aborts and drains before cleanup', async () => {
  const f = setup(
    { a: laned('a', ['build']), b: laned('b', ['next'], 'm') },
    {
      build: { start: 'echo invalid > proof.yaml', stop: build.stop },
      next: { start: 'touch scratch/second' },
    },
  );
  const r = spawn(f, '--jobs', '2');
  const out = await finish(r, 2);
  expect(out).not.toContain('summary:');
  expect(f.has('a') || f.has('b') || f.has('second')).toBe(false);
  expect(f.read('stopped')).toBe('stop\n');
});
