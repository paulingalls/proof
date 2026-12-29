import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Provider } from '../src/declarations';
import { claims, command, hold, launch, seed, share } from './support/budget';
import { fixture, stop, task, until, wait } from './support/jobs';

function declare(f: ReturnType<typeof fixture>, providers: Record<string, unknown>, lanes = {}) {
  const root = Bun.YAML.parse(readFileSync(join(f.repo.path, 'proof.yaml'), 'utf8')) as object;
  f.repo.commit({ 'proof.yaml': JSON.stringify({ ...root, providers, lanes }) });
}

test('provider number fields accept positive fractions and refuse invalid values naming the provider', () => {
  const f = fixture({ a: task('true', ['device']) });
  declare(f, {
    device: {
      start: 'true',
      cores: 0.25,
      'start-cores': 1.5,
      'memory-gb': 0.5,
      'start-timeout': 7.5,
    },
  });
  expect(f.run().code).toBe(0);
  const refused = (message: string) => {
    const result = f.repo.cli(['plan'], f.env);
    expect(result.code).toBe(2);
    expect(result.err).toContain("provider 'device'");
    expect(result.err).toContain(message);
  };
  for (const field of ['cores', 'start-cores', 'memory-gb', 'start-timeout']) {
    for (const cost of [...(field === 'start-cores' ? [] : [0]), -1, '2', null, true]) {
      declare(f, { device: { start: 'true', [field]: cost } });
      refused(
        `${field}: expected a ${field === 'start-cores' ? 'nonnegative' : 'positive'} finite number`,
      );
    }
    for (const cost of ['.inf', '-.inf', '.nan']) {
      f.repo.commit({
        'proof.yaml': `version: 1\nproject: jobs\nproviders:\n  device:\n    start: 'true'\n    ${field}: ${cost}\ntasks: {}\n`,
      });
      refused(
        `${field}: expected a ${field === 'start-cores' ? 'nonnegative' : 'positive'} finite number`,
      );
    }
  }
  declare(f, { device: { start: 'true', 'start-cores': 0 } });
  expect(f.run().code).toBe(0);
  declare(f, { device: { start: 'true', 'start-cores': 0, 'container-gb': 1 } });
  refused('start-cores: 0 cannot reserve container-gb');
  declare(f, { device: { start: 'true', unknown: 2 } });
  refused('unknown');
});

test('provider memory-gb counts in each dependent task’s claim on the host', async () => {
  const f = fixture(
    { a: task(command('a'), ['device']), b: task(command('b'), ['device']) },
    { device: { start: 'true', cores: 1, 'memory-gb': 3 } as Provider },
  );
  const run = launch(f, { ...f.env, PROOF_CPUS: '8', PROOF_MEMORY_GB: '5' }, '--jobs', '2');
  try {
    await until(() => f.has('a'));
    await until(() => run.text().includes('; needs 3.0 GB with 3.0 of 5.0 GB claimed'));
    expect(f.has('b')).toBe(false);
    f.mark('release-a');
    await until(() => f.has('b'));
    f.mark('release-b');
    await run.green();
  } finally {
    f.mark('release-a');
    f.mark('release-b');
    await stop(run.child);
  }
}, 20000);

test('an omitted startup price retains the task price throughout startup', async () => {
  const f = fixture(
    { a: task(command('a'), ['device']), b: task(command('b')) },
    { device: { start: `touch scratch/provider; ${wait('ready')}`, cores: 2 } },
  );
  const run = launch(f, { ...f.env, PROOF_CPUS: '4' }, '--jobs', '2');
  try {
    await until(() => f.has('provider') && f.has('b'));
    expect(claims(f)).toEqual([
      { task: 'a', price: 3 },
      { task: 'b', price: 1 },
    ]);
    f.mark('ready');
    await until(() => f.has('a'));
    expect(claims(f)).toEqual([
      { task: 'a', price: 3 },
      { task: 'b', price: 1 },
    ]);
    f.mark('release-a');
    f.mark('release-b');
    await run.green();
  } finally {
    for (const id of ['ready', 'release-a', 'release-b']) f.mark(id);
    await stop(run.child);
  }
}, 20000);

test('a task retains one startup claim through all starts and shrinks it in place', async () => {
  const f = fixture({ a: task(command('a'), ['first', 'last']) });
  declare(f, {
    first: { start: `touch scratch/first; ${wait('ready-first')}`, 'start-cores': 3 },
    last: {
      start: `touch scratch/last; ${wait('ready-last')}`,
      'start-cores': 6,
      'memory-gb': 0.5,
    },
  });
  seed(f, 'a', [2]);
  const blocker = fixture({ blocker: task(command('blocker')) });
  share(f, blocker, '8');
  seed(blocker, 'blocker', [4]);
  const first = launch(blocker, { ...blocker.env, PROOF_CPUS: '8' });
  let run: ReturnType<typeof launch> | undefined;
  const row = () => {
    using db = new Database(join(f.env.PROOF_STATE_DIR, 'core-budget.db'));
    return db
      .query('SELECT task, price, memory, claimed_at FROM claims WHERE task = ?')
      .get('a') as { task: string; price: number; memory: number; claimed_at: number } | null;
  };
  try {
    await until(() => blocker.has('blocker'));
    run = launch(f, { ...f.env, PROOF_CPUS: '8' });
    await until(() => f.has('first') || run?.text().includes('core budget: holding') === true);
    expect(f.has('first'), run.text()).toBe(false);
    expect(claims(f)).toEqual([{ task: 'blocker', price: 4 }]);
    expect(f.has('first')).toBe(false);
    blocker.mark('release-blocker');
    await until(() => f.has('first'));
    const initial = row();
    if (!initial) throw new Error(run.text());
    expect(initial).toMatchObject({ task: 'a', price: 6, memory: 0.5 });
    f.mark('ready-first');
    await until(() => f.has('last'));
    expect(row()).toEqual(initial);
    f.mark('ready-last');
    await until(() => f.has('a'));
    expect(row()).toEqual({ ...initial, price: 2 });
    f.mark('release-a');
    await first.green();
    await run.green();
    expect(claims(f)).toEqual([]);
  } finally {
    for (const id of ['ready-first', 'ready-last', 'release-a']) f.mark(id);
    blocker.mark('release-blocker');
    await stop(first.child);
    if (run) await stop(run.child);
  }
}, 20000);

test('a zero start holds nothing while tasks in this run and another run release it', async () => {
  const f = fixture({
    a: { ...task(command('a'), ['waiter', 'compute']), lane: 'devices' },
    b: task('touch scratch/b'),
  });
  declare(
    f,
    {
      waiter: {
        start: `touch scratch/waiting; ${wait('b')}; ${wait('other')}`,
        'start-cores': 0,
        'memory-gb': 2,
        lane: 'devices',
      },
      compute: { start: 'touch scratch/compute', 'start-cores': 2 },
    },
    { devices: 1 },
  );
  const other = fixture({ other: task(command('other')) });
  share(f, other, '2');
  const run = launch(f, { ...f.env, PROOF_CPUS: '2' }, '--jobs', '1');
  let second: ReturnType<typeof launch> | undefined;
  try {
    await until(() => f.has('waiting') || run.child.exitCode !== null);
    expect(f.has('waiting'), run.text()).toBe(true);
    await until(() => f.rows().some((row) => row.task === 'b' && row.outcome === 'green'));
    expect(claims(f)).toEqual([]);
    second = launch(other, { ...other.env, PROOF_CPUS: '2' });
    await until(() => other.has('other'));
    expect(claims(f)).toEqual([{ task: 'other', price: 1 }]);
    f.mark('other');
    await until(() => f.has('compute') || run.text().includes('holding a'));
    expect(f.has('compute')).toBe(false);
    other.mark('release-other');
    await until(() => f.has('a'));
    expect(claims(f)).toEqual([{ task: 'a', price: 1 }]);
    f.mark('release-a');
    await run.green();
    await second.green();
  } finally {
    for (const id of ['b', 'other', 'release-a']) f.mark(id);
    other.mark('release-other');
    await stop(run.child);
    if (second) await stop(second.child);
  }
}, 20000);

test('a failed instance blocks only its dependents and frees its task claim', async () => {
  const f = fixture({
    a: task('touch scratch/a', ['device']),
    b: task('touch scratch/b', ['device']),
    c: task('touch scratch/c'),
  });
  declare(f, {
    device: { start: `touch scratch/starting; ${wait('ready')}; exit 1`, 'start-cores': 2 },
  });
  const run = launch(f, { ...f.env, PROOF_CPUS: '4' }, '--jobs', '2');
  try {
    await until(() => f.has('starting') && f.rows().some((row) => row.task === 'c'));
    expect(claims(f)).toEqual([{ task: 'a', price: 2 }]);
    f.mark('ready');
    expect(await run.child.exited).toBe(1);
    const out = run.text() + (await run.errors);
    for (const id of ['a', 'b']) {
      expect(out).toContain(`incomplete ${id}; blocked by provider 'device'`);
      expect(f.has(id)).toBe(false);
    }
    expect(f.has('c')).toBe(true);
    expect(claims(f)).toEqual([]);
  } finally {
    f.mark('ready');
    await stop(run.child);
  }
}, 20000);

test('an interrupt ends a waiting provider start, and an immediate run starts it without waiting', async () => {
  const blocker = fixture({ blocker: task(command('blocker')) });
  const f = fixture({ a: task(command('a'), ['device']) });
  declare(f, { device: { start: `touch scratch/starting; ${wait('ready')}`, 'start-cores': 2 } });
  share(blocker, f, '2');
  const first = launch(blocker, { ...blocker.env, PROOF_CPUS: '2' });
  let run: ReturnType<typeof launch> | undefined;
  try {
    await until(() => blocker.has('blocker'));
    run = launch(f, { ...f.env, PROOF_CPUS: '2' });
    await until(() => Boolean(run?.text().includes(hold('a', '2.0', '1.0', 2))));
    run.child.kill('SIGINT');
    expect(await run.child.exited).not.toBe(0);
    expect(f.has('starting')).toBe(false);
    expect(claims(f)).toEqual([{ task: 'blocker', price: 1 }]);
    run = launch(f, { ...f.env, PROOF_CPUS: '2' }, '--priority', 'immediate');
    await until(() => f.has('starting'));
    expect(claims(f)).toContainEqual({ task: 'a', price: 2 });
    f.mark('ready');
    f.mark('release-a');
    await run.green();
    blocker.mark('release-blocker');
    await first.green();
  } finally {
    f.mark('ready');
    f.mark('release-a');
    blocker.mark('release-blocker');
    await stop(first.child);
    if (run) await stop(run.child);
  }
}, 20000);

test('two provider slots serialize dependents without provider-owned claims or deadlock', async () => {
  const exclusive = (id: string) =>
    `mkdir scratch/occupied || touch scratch/overlap; ${command(id)}; rmdir scratch/occupied`;
  const f = fixture({
    a: { ...task(exclusive('a'), ['device']), lane: 'devices' },
    b: { ...task(exclusive('b'), ['device']), lane: 'devices' },
  });
  declare(f, { device: { start: 'true', lane: 'devices', cores: 2 } }, { devices: 2 });
  const run = launch(f, { ...f.env, PROOF_CPUS: '4' }, '--jobs', '2');
  try {
    await until(() => f.has('a') || f.has('b'));
    const first = f.has('a') ? 'a' : 'b';
    const second = first === 'a' ? 'b' : 'a';
    await until(() => run.text().includes(hold(second, '3.0', '3.0', 4)));
    expect(f.has(second)).toBe(false);
    expect(claims(f)).toEqual([{ task: first, price: 3 }]);
    f.mark(`release-${first}`);
    await until(() => f.has(second));
    f.mark(`release-${second}`);
    await run.green();
    expect(f.has('overlap')).toBe(false);
    expect(claims(f)).toEqual([]);
  } finally {
    f.mark('release-a');
    f.mark('release-b');
    await stop(run.child);
  }
}, 20000);

test('provider-priced task claims hold another repository until the task ends', async () => {
  const a = fixture({ a: task(command('a'), ['device']) }, { device: { start: 'true', cores: 2 } });
  const b = fixture({ b: task(command('b')) });
  const env = share(a, b, '4');
  seed(b, 'b', [2]);
  const first = launch(a, env);
  let second: ReturnType<typeof launch> | undefined;
  try {
    await until(() => a.has('a'));
    second = launch(b, { ...b.env, PROOF_CPUS: '4' });
    await until(() => Boolean(second?.text().includes(hold('b', '2.0', '3.0', 4))));
    expect(b.has('b')).toBe(false);
    expect(claims(a)).toEqual([{ task: 'a', price: 3 }]);
    a.mark('release-a');
    await until(() => b.has('b'));
    b.mark('release-b');
    await first.green();
    await second.green();
    expect(claims(a)).toEqual([]);
  } finally {
    a.mark('release-a');
    b.mark('release-b');
    await stop(first.child);
    if (second) await stop(second.child);
  }
}, 20000);

test('a laned task held for cores leaves its unlaned provider unstarted', async () => {
  const blocker = fixture({ blocker: task(command('blocker')) });
  const f = fixture({ a: { ...task(command('a'), ['stack']), lane: 'devices' } });
  declare(f, { stack: { start: 'touch scratch/provider' } }, { devices: 2 });
  const env = share(blocker, f, '2');
  seed(blocker, 'blocker', [2]);
  const first = launch(blocker, env);
  let second: ReturnType<typeof launch> | undefined;
  try {
    await until(() => blocker.has('blocker'));
    second = launch(f, { ...f.env, PROOF_CPUS: '2' }, '--jobs', '2');
    await until(() => Boolean(second?.text().includes(hold('a', '1.0', '2.0', 2))));
    expect(f.has('provider')).toBe(false);
    blocker.mark('release-blocker');
    await until(() => f.has('a'));
    expect(f.has('provider')).toBe(true);
    f.mark('release-a');
    await first.green();
    await second.green();
    expect(claims(f)).toEqual([]);
  } finally {
    blocker.mark('release-blocker');
    f.mark('release-a');
    await stop(first.child);
    if (second) await stop(second.child);
  }
}, 20000);

for (const base of [undefined, 2]) {
  test(`adds every needed provider once to base=${base ?? 'missing history'}, including oversized admission`, async () => {
    const blocker = fixture({ blocker: task(command('blocker')) });
    const f = fixture(
      { a: task(command('a'), ['one', 'two', 'one']) },
      {
        one: { start: 'true', cores: 0.5 },
        two: { start: 'true', cores: 1.5 },
        unused: { start: 'false', cores: 100 },
      },
    );
    const capacity = 2;
    const price = (base ?? 1) + 2;
    const env = share(blocker, f, String(capacity));
    const follower = fixture({ b: task(command('b')) });
    share(blocker, follower, String(capacity), 'follower');
    seed(blocker, 'blocker', [capacity]);
    if (base !== undefined) seed(f, 'a', [1, 2, 1, 1, 1, 1, 1, 1, 1, 1]);
    const first = launch(blocker, env);
    let second: ReturnType<typeof launch> | undefined;
    let third: ReturnType<typeof launch> | undefined;
    try {
      await until(() => blocker.has('blocker'));
      second = launch(f, { ...f.env, PROOF_CPUS: String(capacity) }, '--jobs', '2');
      await until(() =>
        Boolean(
          second?.text().includes(hold('a', price.toFixed(1), capacity.toFixed(1), capacity)),
        ),
      );
      expect(f.has('a')).toBe(false);
      blocker.mark('release-blocker');
      await until(() => f.has('a'));
      third = launch(follower, { ...follower.env, PROOF_CPUS: String(capacity) });
      await until(() =>
        Boolean(third?.text().includes(hold('b', '1.0', price.toFixed(1), capacity))),
      );
      expect(follower.has('b')).toBe(false);
      expect(claims(f)).toEqual([{ task: 'a', price }]);
      f.mark('release-a');
      await until(() => follower.has('b'));
      follower.mark('release-b');
      await first.green();
      await second.green();
      await third.green();
      expect(claims(f)).toEqual([]);
    } finally {
      blocker.mark('release-blocker');
      f.mark('release-a');
      follower.mark('release-b');
      await stop(first.child);
      if (second) await stop(second.child);
      if (third) await stop(third.child);
    }
  }, 20000);
}

test('adding and changing provider cores, start-cores and memory-gb preserves proof except for selected declaration bytes', () => {
  const f = fixture(
    { a: task('true', ['device']), yaml: { ...task('true', ['device']), inputs: ['proof.yaml'] } },
    { device: { start: 'true' } },
  );
  expect(f.run().code).toBe(0);
  const plan = () => {
    const result = f.repo.cli(['plan', '--json'], f.env);
    expect(result.code).toBe(0);
    return JSON.parse(result.out) as { task: string; key: string; state: string }[];
  };
  const before = plan();
  expect(before.map((row) => row.state)).toEqual(['PROVEN', 'PROVEN']);
  for (const cores of [0.5, 2]) {
    declare(f, { device: { start: 'true', cores, 'start-cores': cores, 'memory-gb': cores } });
    const after = plan();
    expect(after[0]?.key).toBe(before[0]?.key);
    expect(after[0]?.state).toBe('PROVEN');
    expect(after[1]?.key).not.toBe(before[1]?.key);
    expect(after[1]?.state).toBe('RUN');
    expect(f.run().code).toBe(0);
    before.splice(0, before.length, ...plan());
  }
});

test('a queued PROVEN revised to RUN must acquire a claim even with its serial job slot', async () => {
  const a = fixture(
    {
      first: task(command('first')),
      revised: { ...task(command('revised'), ['waiter']), inputs: ['later'] },
    },
    { waiter: { ...{ start: `touch scratch/zero; ${wait('ready-zero')}`, 'start-cores': 0 } } },
    { later: 'old' },
  );
  const b = fixture({ b: task(command('b')) });
  const env = share(a, b, '2');
  seed(a, 'first', [1]);
  seed(a, 'revised', [2]);
  seed(b, 'b', [1]);
  expect(a.repo.cli(['record', 'revised', '--outcome', 'green'], a.env).code).toBe(0);
  const first = launch(a, env, '--jobs', '1');
  let second: ReturnType<typeof launch> | undefined;
  try {
    await until(() => a.has('first'));
    second = launch(b, { ...b.env, PROOF_CPUS: '2' });
    await until(() => b.has('b'));
    a.repo.write('later', 'changed');
    a.mark('release-first');
    await until(() => a.has('zero') || first.text().includes('holding revised'));
    expect(a.has('zero'), first.text()).toBe(true);
    expect(claims(a)).toEqual([{ task: 'b', price: 1 }]);
    a.mark('ready-zero');
    await until(() => first.text().includes(hold('revised', '2.0', '1.0', 2)));
    expect(a.has('revised')).toBe(false);
    b.mark('release-b');
    await until(() => a.has('revised'));
    a.mark('release-revised');
    expect(await first.green()).toContain("RUN revised: undecidable: dirty input 'later'");
    await second.green();
  } finally {
    a.mark('ready-zero');
    a.mark('release-first');
    a.mark('release-revised');
    b.mark('release-b');
    await stop(first.child);
    if (second) await stop(second.child);
  }
}, 20000);
