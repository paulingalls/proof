import { expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { runUsage } from '../src/run-options';
import { launch } from './support/budget';
import { family, fixture, spawn, stop, task, until, wait } from './support/jobs';
import { withoutResources } from './support/repo';

test('explicit jobs=1 preserves the serial transcript', () => {
  const f = fixture({
    a: task('echo a-out; echo a-err >&2; exit 1'),
    b: task('echo b-out; printf b-err >&2'),
  });
  const expected = {
    code: 1,
    out: 'run: 2 tasks, jobs 1\nRUN a: no proof for key; trusted links: scratch\nRUN b: no proof for key; trusted links: scratch\na-out\na-err\nprogress: 1/2 done; green 0, red 1, incomplete 0, proven 0, unreached 0; task a\nb-out\nb-err\nprogress: 2/2 done; green 1, red 1, incomplete 0, proven 0, unreached 0; task b\nred a; exit 1; <load>; log: <log>\ngreen b; proof published\nsummary: green 1, red 1, incomplete 0, proven 0, unreached 0\n',
    err: '',
  };
  const result = f.repo.cli(['run', '--jobs', '1'], { ...f.env, PROOF_STATE_DIR: f.directory() });
  const match = withoutResources(result.out).match(
    /red a; exit 1; (host load \d+\.\d -> \d+\.\d on \d+ CPUs); log: (.*)\n/,
  );
  expect(match, result.out).not.toBeNull();
  const load = match?.[1] as string;
  const path = match?.[2];
  expect(path).toMatch(/\/logs\/jobs\/tasks\/a\/\d{8}T\d{9}Z-[a-f0-9-]{36}-[a-f0-9]{8}-red\.log$/);
  expect(readFileSync(path as string, 'utf8')).toBe(`a-out\na-err\nexit 1\n${load}\n`);
  expect({
    ...result,
    out: withoutResources(result.out)
      .replace(path as string, '<log>')
      .replace(load, '<load>'),
  }).toEqual(expected);
});

test('jobs requires one positive safe integer', () => {
  const f = fixture({ a: task('true'), b: task('true') });
  for (const args of [
    ['--strict-inputs', '--strict-inputs'],
    ['--jobs', '0'],
    ['--jobs', 'x'],
    ['--jobs'],
    ['--jobs', '-1'],
    ['--jobs', '1.5'],
    ['--jobs', '9007199254740992'],
    ['--jobs', '1', '--jobs', '2'],
    ['--tasks', 'a', '--jobs', '2'],
  ]) {
    const result = f.run(...args);
    expect(result.code).toBe(2);
    expect(result.err).toContain(runUsage);
  }
  for (let invocation = 0; invocation < 2; invocation++) {
    const selected = f.run('--jobs', '2', '--tasks', 'a');
    expect(selected.code).toBe(0);
    expect(selected.out).toStartWith('run: 1 tasks, jobs 2\n');
    if (invocation) expect(selected.out).toContain('PROVEN a:');
  }
  const empty = fixture({}).run();
  expect(empty.code).toBe(0);
  expect(empty.out).toBe(
    `run: 0 tasks, jobs ${availableParallelism()}\nsummary: green 0, red 0, incomplete 0, proven 0, unreached 0\n`,
  );
});

test('two mutual-marker tasks need two jobs, without timing assertions', () => {
  for (const jobs of [undefined, '1', '2']) {
    const f = fixture(
      Object.fromEntries(
        ['a', 'b'].map((id) => [
          id,
          {
            ...task(`'${process.execPath}' barrier.ts ${id}`),
            inputs: ['input', 'barrier.ts'],
          },
        ]),
      ),
      {},
      {
        'barrier.ts': `import { existsSync, writeFileSync } from 'node:fs';
const id = process.argv[2];
writeFileSync('scratch/' + id, 'yes');
const deadline = Date.now() + 1500;
while (!existsSync('scratch/' + (id === 'a' ? 'b' : 'a'))) {
  if (Date.now() > deadline) { writeFileSync('scratch/failed', 'yes'); break; }
  await Bun.sleep(10);
}
process.exit(existsSync('scratch/failed') ? 1 : 0);`,
      },
    );
    const result = jobs === undefined ? f.run() : f.run('--jobs', jobs);
    const effective = jobs === undefined ? availableParallelism() : Number(jobs);
    expect(result.code, result.err + result.out).toBe(effective > 1 ? 0 : 1);
    expect(f.rows().map((row) => row.outcome)).toEqual(
      effective > 1 ? ['green', 'green'] : ['red', 'red'],
    );
    expect(result.out.match(/^run: /gm)).toHaveLength(1);
    expect(result.out).toStartWith(`run: 2 tasks, jobs ${effective}\n`);
    if (effective > 1) {
      expect(result.out).toContain('--- a\n');
      expect(result.out).toContain('--- b\n');
    }
  }
});

test('dispatch is bounded and a free slot starts the next declared task', async () => {
  const f = fixture(
    Object.fromEntries(
      ['a', 'b', 'c'].map((id) => [id, task(`touch scratch/${id}; ${wait(`release-${id}`)}`)]),
    ),
  );
  const { child, output } = spawn(f, '--jobs', '2');
  try {
    await until(() => f.has('a') && f.has('b'));
    expect(f.has('c')).toBe(false);
    f.mark('release-a');
    await until(() => f.has('c'));
    expect(f.has('release-b')).toBe(false);
    f.mark('release-b');
    f.mark('release-c');
    expect(await child.exited).toBe(0);
    expect((await output)[1]).toBe('');
  } finally {
    for (const id of ['a', 'b', 'c']) f.mark(`release-${id}`);
    await stop(child);
  }
});

test('one awaited provider stays ready for running and pending dependents', async () => {
  const f = fixture(
    {
      a: task(`test -f scratch/ready; touch scratch/a; ${wait('b')}; touch scratch/end-a`, [
        'stack',
      ]),
      b: task(`test -f scratch/ready; touch scratch/b; ${wait('a')}; touch scratch/end-b`, [
        'stack',
      ]),
      c: task('test -f scratch/ready; touch scratch/end-c', ['stack']),
    },
    {
      stack: {
        start: `echo start >> scratch/log; ${wait('release')}; touch scratch/ready`,
        stop: 'test -f scratch/end-a && test -f scratch/end-b && test -f scratch/end-c && echo stop >> scratch/log',
      },
    },
  );
  const { child, output } = spawn(f, '--jobs', '2');
  try {
    await until(() => f.has('log'));
    expect(f.has('a') || f.has('b')).toBe(false);
    f.mark('release');
    await until(() => child.exitCode !== null);
    const [out, err] = await output;
    expect(await child.exited, err + out).toBe(0);
    expect(f.read('log')).toBe('start\nstop\n');
    expect(f.rows().map((r) => r.outcome)).toEqual(['green', 'green', 'green']);
  } finally {
    f.mark('release');
    await stop(child);
  }
});

test('failed shared startup records three incomplete dependents and lets unrelated work finish', async () => {
  const f = fixture(
    {
      a: task('touch scratch/should-not-run', ['stack']),
      b: task('touch scratch/should-not-run', ['stack']),
      c: task('touch scratch/should-not-run', ['stack']),
      other: task(`touch scratch/other; ${wait('failed')}; touch scratch/other-ended`),
    },
    {
      stack: {
        start: `echo start >> scratch/log; ${wait('release')}; touch scratch/failed; exit 1`,
        stop: 'echo stop >> scratch/log',
      },
    },
  );
  for (const id of ['a', 'b', 'c'])
    for (const outcome of ['green', 'red'])
      expect(f.repo.cli(['record', id, '--outcome', outcome], f.env).code).toBe(0);
  const proofs = f.rows('proofs');
  const contests = f.rows('contradictions');
  const { child, output } = spawn(f, '--jobs', '4');
  try {
    await until(() => f.has('other') && f.has('log'));
    f.mark('release');
    await until(() => child.exitCode !== null);
    const [out, err] = await output;
    expect(await child.exited, err + out).toBe(1);
    expect(err).toBe('');
    expect(
      f
        .rows()
        .slice(6)
        .sort((a, b) => a.task.localeCompare(b.task)),
    ).toMatchObject([
      { task: 'a', outcome: 'incomplete' },
      { task: 'b', outcome: 'incomplete' },
      { task: 'c', outcome: 'incomplete' },
      { task: 'other', outcome: 'green' },
    ]);
    expect(f.rows('proofs').filter((r) => r.task !== 'other')).toEqual(proofs);
    expect(f.rows('contradictions')).toEqual(contests);
    expect(f.has('should-not-run')).toBe(false);
    expect(f.read('log')).toBe('start\nstop\n');
  } finally {
    f.mark('release');
    f.mark('failed');
    await stop(child);
  }
});

test('eight simultaneous greens retain every result and matching proof locally', () => {
  const ids = Array.from({ length: 8 }, (_, index) => `task${index}`);
  const f = fixture(
    Object.fromEntries(
      ids.map((id) => [
        id,
        task(
          `touch scratch/${id}; while test "$(find scratch/ -name 'task*' | wc -l)" -lt 8; do sleep 0.01; done`,
        ),
      ]),
    ),
  );
  const result = f.run('--jobs', '8');
  expect(result.code, result.err + result.out).toBe(0);
  expect(result.err).toBe('');
  const results = f.rows();
  const proofs = f.rows('proofs');
  expect(results).toHaveLength(8);
  expect(proofs).toHaveLength(8);
  for (const row of results) {
    expect(row.outcome).toBe('green');
    expect(proofs.find((p) => p.task === row.task)).toMatchObject({
      key: row.key,
      result_id: row.id,
    });
  }
  const plan = f.repo.cli(['plan', '--json'], f.env);
  expect(plan.code).toBe(0);
  expect(JSON.parse(plan.out).map((r: { state: string }) => r.state)).toEqual(
    ids.map(() => 'PROVEN'),
  );
});

test('completed task blocks combine streams without interleaving or storing output', async () => {
  const f = fixture({
    a: task(
      `printf a-private-out; printf a-private-err >&2; touch scratch/a; ${wait('release-a')}; echo a-private-end`,
    ),
    b: task(
      `printf b-private-out; printf b-private-err >&2; touch scratch/b; ${wait('release-b')}; echo b-private-end`,
    ),
  });
  const child = f.repo.spawnCli(['run', '--jobs', '2'], f.env);
  let out = '';
  const reading = (async () => {
    for await (const chunk of child.stdout) out += Buffer.from(chunk).toString();
  })();
  const stderr = new Response(child.stderr).text();
  try {
    await until(() => f.has('a') && f.has('b'));
    f.mark('release-b');
    await until(() => out.includes('unreached 0; task b\n'));
    f.mark('release-a');
    expect(await child.exited).toBe(0);
    await reading;
    const err = await stderr;
    expect(err).toBe('');
    expect(out.match(/^progress:/gm)).toHaveLength(2);
    expect(withoutResources(out)).toContain(
      '--- b\nb-private-outb-private-errb-private-end\nprogress: 1/2 done; green 1, red 0, incomplete 0, proven 0, unreached 0; task b\n--- a\na-private-outa-private-erra-private-end\nprogress: 2/2 done; green 2, red 0, incomplete 0, proven 0, unreached 0; task a\ngreen a; proof published\ngreen b; proof published\nsummary: green 2, red 0, incomplete 0, proven 0, unreached 0\n',
    );
    for (const path of readdirSync(f.env.PROOF_STATE_DIR)) {
      if (!statSync(join(f.env.PROOF_STATE_DIR, path)).isFile()) continue;
      const bytes = readFileSync(join(f.env.PROOF_STATE_DIR, path)).toString();
      expect(bytes).not.toContain('a-private');
      expect(bytes).not.toContain('b-private');
    }
    expect(readdirSync(f.env.TMPDIR)).toEqual([]);
  } finally {
    f.mark('release-a');
    f.mark('release-b');
    await stop(child);
    await reading;
  }
});

for (const committed of [false, true]) {
  test(`both provider waiters refresh after input edit, committed=${committed}`, async () => {
    const f = fixture(
      {
        a: task('test "$(cat input)" = changed', ['stack']),
        b: task('test "$(cat input)" = changed', ['stack']),
      },
      {
        stack: {
          start: `touch scratch/starting; ${wait('release')}; echo changed > input${committed ? '; git add input; git commit -qm provider' : ''}`,
        },
      },
    );
    for (const id of ['a', 'b'])
      for (const outcome of ['green', 'red'])
        expect(f.repo.cli(['record', id, '--outcome', outcome], f.env).code).toBe(0);
    const proofs = f.rows('proofs');
    const contests = f.rows('contradictions');
    const { child, output } = spawn(f, '--jobs', '2');
    try {
      await until(() => f.has('starting'));
      f.mark('release');
      expect(await child.exited).toBe(0);
      const [out, err] = await output;
      expect(err).toBe('');
      for (const id of ['a', 'b']) {
        expect(out).toContain(
          `RUN ${id}: ${committed ? 'no proof for key' : "undecidable: dirty input 'input'"}`,
        );
        const published = committed && id === 'b';
        expect(out).toContain(
          `green ${id}; ${published ? 'proof published' : committed ? 'no proof published: HEAD changed' : "no proof published: dirty input 'input'"}`,
        );
      }
      const after = f.rows('proofs');
      expect(after.slice(0, proofs.length)).toEqual(proofs);
      expect(after.slice(proofs.length)).toMatchObject(committed ? [{ task: 'b' }] : []);
      expect(f.rows('contradictions')).toEqual(contests);
    } finally {
      f.mark('release');
      await stop(child);
    }
  });
}

test('queued PROVEN task refreshes its decision before dispatch', async () => {
  const f = fixture(
    {
      a: task(`touch scratch/a; ${wait('release')}`),
      b: task(`touch scratch/b; ${wait('release-b')}`),
      c: { ...task('test "$(cat later)" = changed; touch scratch/c'), inputs: ['later'] },
    },
    {},
    { later: 'old' },
  );
  expect(f.repo.cli(['record', 'c', '--outcome', 'green'], f.env).code).toBe(0);
  const { child, output } = spawn(f, '--jobs', '2');
  try {
    await until(() => f.has('a') && f.has('b'));
    f.repo.write('later', 'changed');
    f.mark('release');
    await until(() => f.has('c'));
    f.mark('release-b');
    expect(await child.exited).toBe(0);
    const [out, err] = await output;
    expect(err).toBe('');
    expect(out).toContain('PROVEN c:');
    expect(out).toContain("RUN c: undecidable: dirty input 'later'");
    expect(out).toContain("green c; no proof published: dirty input 'later'");
    expect(out).toMatch(
      /^progress: .*green [23], red 0, incomplete 0, proven 0, unreached 0; task c$/m,
    );
    expect(out).toEndWith('summary: green 3, red 0, incomplete 0, proven 0, unreached 0\n');
  } finally {
    f.mark('release');
    f.mark('release-b');
    await stop(child);
  }
});

test('staged startup remembers restored unstaged bytes for concurrent dependents', async () => {
  const f = fixture(
    { a: task('true', ['held', 'stack']), b: task('false', ['gate', 'stack']) },
    {
      held: {
        ...{
          start: `printf unstaged > input; touch scratch/held; ${wait('restored')}`,
          'start-cores': 0,
        },
      },
      gate: { start: wait('held') },
      stack: {
        start: `${wait('held')}; cp input scratch/seen; git show :input > input; touch scratch/restored`,
      },
    },
  );
  for (const id of ['a', 'b'])
    for (const outcome of ['green', 'red'])
      expect(f.repo.cli(['record', id, '--outcome', outcome], f.env).code).toBe(0);
  const proofs = f.rows('proofs');
  const contests = f.rows('contradictions');
  const run = launch(f, f.env, '--staged', '--jobs', '2');
  try {
    await until(() => f.has('restored') || run.child.exitCode !== null);
    expect(await run.child.exited, run.text() + (await run.errors)).toBe(1);
    expect(f.read('seen')).toBe('unstaged');
    for (const id of ['a', 'b'])
      expect(run.text()).toContain(`${id}; no proof published: provider can see unstaged 'input'`);
    expect(f.rows('proofs')).toEqual(proofs);
    expect(f.rows('contradictions')).toEqual(contests);
  } catch (error) {
    throw new Error(
      `${error}\n${run.text()}\n${family(run.child.pid)}\n${JSON.stringify({ held: f.has('held'), restored: f.has('restored'), seen: f.has('seen') })}`,
    );
  } finally {
    f.mark('restored');
    await stop(run.child);
  }
});

test('a declaration edit cannot release a provider still used by a running task', async () => {
  const f = fixture(
    {
      a: task(`touch scratch/a; ${wait('release-a')}; test ! -f scratch/stopped`, ['stack']),
      b: task(`touch scratch/b; ${wait('release-b')}`),
      c: task('touch scratch/c'),
    },
    { stack: { start: 'true', stop: 'touch scratch/stopped' } },
  );
  const { child, output } = spawn(f, '--jobs', '2');
  try {
    await until(() => f.has('a') && f.has('b'));
    const yaml = JSON.parse(readFileSync(join(f.repo.path, 'proof.yaml'), 'utf8'));
    yaml.tasks.a.needs = [];
    f.repo.write('proof.yaml', JSON.stringify(yaml));
    f.mark('release-b');
    await until(() => f.has('c'));
    expect(f.has('stopped')).toBe(false);
    f.mark('release-a');
    const [out, err] = await output;
    expect(await child.exited, err + out).toBe(0);
    expect(f.has('stopped')).toBe(true);
  } finally {
    f.mark('release-a');
    f.mark('release-b');
    await stop(child);
  }
});
