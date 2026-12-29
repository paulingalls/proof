import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Provider } from '../src/declarations';
import {
  auditClaims,
  claimedMemory,
  claims,
  command,
  hold,
  launch,
  seed,
  share,
} from './support/budget';
import { fixture, stop, task, until, wait } from './support/jobs';
import { waitFile } from './support/wait-file';

function declare(f: ReturnType<typeof fixture>, providers: Record<string, unknown>, lanes = {}) {
  const root = Bun.YAML.parse(readFileSync(join(f.repo.path, 'proof.yaml'), 'utf8')) as object;
  f.repo.commit({ 'proof.yaml': JSON.stringify({ ...root, providers, lanes }) });
}

test('provider cores, start-cores and memory-gb accept positive fractions and refuse invalid costs naming the provider', () => {
  const f = fixture({ a: task('true', ['device']) });
  declare(f, { device: { start: 'true', cores: 0.25, 'start-cores': 1.5, 'memory-gb': 0.5 } });
  expect(f.run().code).toBe(0);
  const refused = (message: string) => {
    const result = f.repo.cli(['plan'], f.env);
    expect(result.code).toBe(2);
    expect(result.err).toContain("provider 'device'");
    expect(result.err).toContain(message);
  };
  for (const field of ['cores', 'start-cores', 'memory-gb']) {
    for (const cost of [0, -1, '2', null, true]) {
      declare(f, { device: { start: 'true', [field]: cost } });
      refused(`${field}: expected a positive finite number`);
    }
    for (const cost of ['.inf', '-.inf', '.nan']) {
      f.repo.commit({
        'proof.yaml': `version: 1\nproject: jobs\nproviders:\n  device:\n    start: 'true'\n    ${field}: ${cost}\ntasks: {}\n`,
      });
      refused(`${field}: expected a positive finite number`);
    }
  }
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

test('startup releases cores and final RUN reserves the full provider price', async () => {
  const f = fixture(
    {
      a: task(command('a'), ['device']),
      b: task(command('b')),
      c: task(command('c')),
      d: task(command('d')),
    },
    { device: { start: `touch scratch/provider; ${wait('ready')}`, cores: 2 } },
  );
  const run = launch(f, { ...f.env, PROOF_CPUS: '4' }, '--jobs', '4');
  try {
    await until(() => ['provider', 'b', 'c', 'd'].every(f.has));
    expect(claims(f)).toEqual(['b', 'c', 'd'].map((task) => ({ task, price: 1 })));
    f.mark('ready');
    await until(() => run.text().includes(hold('a', '3.0', '3.0', 4)));
    expect(f.has('a')).toBe(false);
    f.mark('release-b');
    f.mark('release-c');
    await until(() => f.has('a'));
    expect(claims(f)).toEqual([
      { task: 'a', price: 3 },
      { task: 'd', price: 1 },
    ]);
    f.mark('release-a');
    f.mark('release-d');
    await run.green();
    expect(claims(f)).toEqual([]);
  } finally {
    for (const id of ['ready', 'release-a', 'release-b', 'release-c', 'release-d']) f.mark(id);
    await stop(run.child);
  }
}, 20000);

test('start-cores hold the budget while each provider slot starts, then give way to the running price', async () => {
  const start = `touch scratch/started-$PROOF_LANE_SLOT; ${waitFile('scratch', 'ready-$PROOF_LANE_SLOT', 0.02)}`;
  const f = fixture({
    a: { ...task(command('a'), ['device']), lane: 'devices' },
    b: { ...task(command('b'), ['device']), lane: 'devices' },
    warm: { ...task('true', ['device']), lane: 'devices' },
    small: task('touch scratch/small'),
  });
  declare(
    f,
    { device: { start, lane: 'devices', cores: 1, 'start-cores': 3, 'memory-gb': 0.5 } },
    { devices: 2 },
  );
  const blocker = fixture({ blocker: task(command('blocker')) });
  share(f, blocker, '4');
  seed(blocker, 'blocker', [2]);
  const env = { ...f.env, PROOF_CPUS: '4' };
  const first = launch(blocker, { ...blocker.env, PROOF_CPUS: '4' });
  let run: ReturnType<typeof launch> | undefined;
  const started = () => ['0', '1'].filter((slot) => f.has(`started-${slot}`));
  try {
    await until(() => blocker.has('blocker'));
    const events = auditClaims(f);
    run = launch(f, env, '--jobs', '2');
    await until(
      () => run?.text().includes('core budget: holding') === true && claims(f).length === 1,
    );
    await Bun.sleep(300);
    expect(claims(f)).toEqual([{ task: 'blocker', price: 2 }]);
    expect(started()).toEqual([]);
    expect(f.has('small')).toBe(false);
    blocker.mark('release-blocker');
    await until(() => started().length === 1);
    const [slot] = started() as [string];
    const other = slot === '0' ? '1' : '0';
    // Nothing ends or arrives here, so only looking again finds the core beside the start.
    await until(() => f.has('small') && claims(f).length === 1);
    const payer = (claims(f)[0] as { task: string }).task;
    expect(['a', 'b']).toContain(payer);
    expect(claims(f)).toEqual([{ task: payer, price: 3 }]);
    expect(claimedMemory(f)).toEqual([{ task: payer, memory: 0.5 }]);
    await Bun.sleep(500);
    expect(started()).toEqual([slot]);
    f.mark(`ready-${slot}`);
    await until(() => f.has('a') || f.has('b'));
    const running = f.has('a') ? 'a' : 'b';
    const waiting = running === 'a' ? 'b' : 'a';
    expect(claims(f)).toEqual([{ task: running, price: 2 }]);
    f.mark(`ready-${other}`);
    f.mark(`release-${running}`);
    await until(() => f.has(waiting));
    f.mark(`release-${waiting}`);
    await first.green();
    const out = await run.green();
    for (const task of ['a', 'b']) {
      const history = events(task);
      expect(history).toHaveLength(3);
      const identity = history[0] as object;
      expect(history).toEqual([
        { ...identity, op: 'insert', price: 3 },
        { ...identity, op: 'resize', price: 2 },
        { ...identity, op: 'delete', price: 2 },
      ]);
    }
    expect(out.match(/start ready/g)).toHaveLength(2);
    expect(out).toMatch(/provider 'device\[[01]\]' start ready .*; cores \d+\.\d, host \d+\.\d/);
    expect(claims(f)).toEqual([]);
  } finally {
    for (const id of ['ready-0', 'ready-1', 'release-a', 'release-b']) f.mark(id);
    blocker.mark('release-blocker');
    await stop(first.child);
    if (run) await stop(run.child);
  }
}, 20000);

for (const [capacity, beside] of [
  ['4', 1],
  ['16', 3],
] as const) {
  test(`a start still to come keeps only its own cores free: ${beside} of 3 beside it on ${capacity}`, async () => {
    const small = ['s1', 's2', 's3'];
    const f = fixture({
      a: task(command('a'), ['db', 'device']),
      ...Object.fromEntries(small.map((id) => [id, task(command(id))])),
    });
    declare(f, {
      db: { start: `touch scratch/db; ${wait('ready-db')}` },
      device: { start: 'touch scratch/device', 'start-cores': 3 },
    });
    seed(f, 'a', [1], 10);
    const run = launch(f, { ...f.env, PROOF_CPUS: capacity }, '--jobs', '4');
    const running = () => small.filter((id) => f.has(id)).length;
    try {
      await until(() => f.has('db') && running() >= beside);
      await Bun.sleep(500);
      expect(running()).toBe(beside);
      f.mark('ready-db');
      await until(() => f.has('device'));
      for (const id of ['a', ...small]) f.mark(`release-${id}`);
      await run.green();
    } finally {
      for (const id of ['a', ...small]) f.mark(`release-${id}`);
      f.mark('ready-db');
      await stop(run.child);
    }
  }, 20000);
}

test('a pending task whose provider is up goes before a waiting start', async () => {
  const f = fixture({
    a: { ...task(command('a'), ['up', 'device']), lane: 'devices' },
    p: task(command('p'), ['up']),
  });
  declare(
    f,
    {
      up: { start: 'true' },
      device: { start: 'touch scratch/started', lane: 'devices', 'start-cores': 3 },
    },
    { devices: 1 },
  );
  const blocker = fixture({ blocker: task(command('blocker')) });
  share(f, blocker, '4');
  seed(blocker, 'blocker', [2]);
  seed(f, 'p', [3]);
  const first = launch(blocker, { ...blocker.env, PROOF_CPUS: '4' });
  let run: ReturnType<typeof launch> | undefined;
  try {
    await until(() => blocker.has('blocker'));
    run = launch(f, { ...f.env, PROOF_CPUS: '4' }, '--jobs', '3');
    await until(() => Boolean(run?.text().includes("provider 'up' start ready")));
    await Bun.sleep(500);
    expect(claims(f)).toEqual([{ task: 'blocker', price: 2 }]);
    blocker.mark('release-blocker');
    await until(() => f.has('p') || f.has('started'));
    expect(f.has('started')).toBe(false);
    expect(claims(f)).toEqual([{ task: 'p', price: 3 }]);
    f.mark('release-p');
    await until(() => f.has('a'));
    f.mark('release-a');
    await first.green();
    await run.green();
  } finally {
    for (const id of ['release-a', 'release-p']) f.mark(id);
    blocker.mark('release-blocker');
    await stop(first.child);
    if (run) await stop(run.child);
  }
}, 20000);

test('a failed start gives its start-cores back', () => {
  const f = fixture({ a: task('true', ['device']) });
  declare(f, { device: { start: 'exit 1', 'start-cores': 1 } });
  expect(f.run().code).toBe(1);
  expect(claims(f)).toEqual([]);
});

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
    await until(() => Boolean(run?.text().includes(hold("provider 'device'", '2.0', '1.0', 2))));
    run.child.kill('SIGINT');
    expect(await run.child.exited).not.toBe(0);
    expect(f.has('starting')).toBe(false);
    expect(claims(f)).toEqual([{ task: 'blocker', price: 1 }]);
    run = launch(f, { ...f.env, PROOF_CPUS: '2' }, '--priority', 'immediate');
    await until(() => f.has('starting'));
    expect(claims(f)).toContainEqual({ task: "provider 'device'", price: 2 });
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
