import { expect, test } from 'bun:test';
import { claims, command, hold, launch, openLedger, seed, share } from './support/budget';
import { fixture, stop, task, until, wait } from './support/jobs';

test('a provider-free revised PROVEN acquires its first claim with a serial command slot', async () => {
  const a = fixture(
    {
      first: task(command('first')),
      revised: { ...task(command('revised')), inputs: ['later'] },
    },
    {},
    { later: 'old' },
  );
  const b = fixture({ b: task(command('b')) });
  const env = share(a, b, '2');
  seed(a, 'first', [1], 3);
  seed(a, 'revised', [2], 2);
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
    await until(
      () =>
        first.text().includes(hold('revised', '2.0', '1.0', 2)) ||
        a.has('revised') ||
        first.child.exitCode !== null,
    );
    expect(first.text()).toContain(hold('revised', '2.0', '1.0', 2));
    expect(a.has('revised')).toBe(false);
    b.mark('release-b');
    await until(() => a.has('revised'));
    a.mark('release-revised');
    await first.green();
    await second.green();
  } finally {
    for (const id of ['first', 'revised']) a.mark(`release-${id}`);
    b.mark('release-b');
    await stop(first.child);
    if (second) await stop(second.child);
  }
}, 20000);

for (const [solo, independent] of [
  [false, false],
  [true, true],
  [false, true],
]) {
  test(`a revised PROVEN waits unclaimed for a zero start, then its own turn; solo=${solo}, independent=${independent}`, async () => {
    const lane = solo ? 'solo' : undefined;
    const capacity = independent ? '3' : '2';
    const a = fixture(
      {
        first: { ...task(command('first')), lane },
        revised: { ...task(command('revised'), ['compute', 'waiter']), inputs: ['later'], lane },
        ...(independent ? { independent: task(command('independent')) } : {}),
      },
      {
        waiter: { ...{ start: `touch scratch/zero; ${wait('ready-zero')}`, 'start-cores': 0 } },
        compute: { start: 'touch scratch/compute' },
      },
      { later: 'old' },
    );
    const b = fixture({ b: task(command('b')) });
    const env = share(a, b, capacity);
    seed(a, 'first', [1], 3);
    seed(a, 'revised', [2], 2);
    if (independent) seed(a, 'independent', [1]);
    seed(b, 'b', [1]);
    expect(a.repo.cli(['record', 'revised', '--outcome', 'green'], a.env).code).toBe(0);
    const first = launch(a, env, '--jobs', solo ? '2' : '1');
    let second: ReturnType<typeof launch> | undefined;
    try {
      await until(() => a.has('first'));
      second = launch(b, { ...b.env, PROOF_CPUS: capacity });
      await until(() => b.has('b'));
      a.repo.write('later', 'changed');
      a.mark('release-first');
      await until(
        () =>
          a.has('zero') ||
          first.text().includes('holding revised') ||
          first.child.exitCode !== null,
      );
      expect(a.has('zero'), first.text()).toBe(true);
      if (independent) await until(() => a.has('independent'));
      expect(claims(a)).toEqual([
        { task: 'b', price: 1 },
        ...(independent ? [{ task: 'independent', price: 1 }] : []),
      ]);
      a.mark('ready-zero');
      if (independent) {
        b.mark('release-b');
        await second.green();
        await until(() => first.text().includes("provider 'waiter' start ready"));
        await Bun.sleep(600);
        expect(a.has('revised'), first.text()).toBe(false);
        expect(a.has('compute'), first.text()).toBe(false);
        using ledger = openLedger(env.PROOF_STATE_DIR);
        expect(ledger.query('SELECT * FROM solos').all()).toEqual([]);
        expect(claims(a)).toEqual([{ task: 'independent', price: 1 }]);
        a.mark('release-independent');
      } else {
        await until(() => first.text().includes(hold('revised', '2.0', '1.0', 2)));
        expect(a.has('revised')).toBe(false);
        b.mark('release-b');
      }
      await until(() => a.has('revised'));
      a.mark('release-revised');
      expect(await first.green()).toContain("RUN revised: undecidable: dirty input 'later'");
      await second.green();
    } finally {
      for (const id of ['ready-zero', 'release-first', 'release-revised', 'release-independent'])
        a.mark(id);
      b.mark('release-b');
      await stop(first.child);
      if (second) await stop(second.child);
    }
  }, 20000);
}

test('a revised PROVEN waits for a start another task is making without cores or a command slot', async () => {
  const a = fixture(
    {
      starter: task(command('starter'), ['p']),
      first: task(command('first')),
      other: task(command('other')),
      revised: { ...task(command('revised'), ['own', 'p']), inputs: ['later'] },
      next: task(command('next')),
    },
    {
      own: { start: 'touch scratch/own' },
      p: { start: `touch scratch/start-p; ${wait('ready-p')}`, 'start-cores': 3 } as never,
    },
    { later: 'old' },
  );
  const env = { ...a.env, PROOF_CPUS: '12' };
  for (const [id, seconds] of [
    ['starter', 9],
    ['first', 5],
    ['other', 4],
    ['revised', 3],
    ['next', 2],
  ] as const)
    seed(a, id, [1], seconds);
  expect(a.repo.cli(['record', 'revised', '--outcome', 'green'], a.env).code).toBe(0);
  const run = launch(a, env, '--jobs', '2');
  try {
    await until(() => a.has('start-p') && a.has('first') && a.has('other'));
    a.repo.write('later', 'changed');
    a.mark('release-first');
    await until(() => run.text().includes('RUN revised: undecidable'));
    await until(() => a.has('next') || a.has('own') || run.child.exitCode !== null);
    expect(a.has('next'), run.text()).toBe(true);
    expect(a.has('own'), run.text()).toBe(false);
    expect(claims(a)).toEqual([
      { task: 'next', price: 1 },
      { task: 'other', price: 1 },
      { task: 'starter', price: 3 },
    ]);
    for (const id of ['ready-p', 'release-starter', 'release-other', 'release-next']) a.mark(id);
    await until(() => a.has('revised'));
    a.mark('release-revised');
    await run.green();
  } finally {
    for (const id of ['ready-p', 'starter', 'first', 'other', 'revised', 'next'])
      a.mark(id === 'ready-p' ? id : `release-${id}`);
    await stop(run.child);
  }
}, 20000);
