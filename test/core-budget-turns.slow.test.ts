import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { claims, command, hold, launch, observed, seed, share } from './support/budget';
import { fixture, stop, task, until } from './support/jobs';

for (const jobs of ['1', '4']) {
  test(`a refused run gets the next turn behind jobs=${jobs}`, async () => {
    const ids = Array.from({ length: 7 }, (_, i) => `a${i}`);
    const a = fixture(Object.fromEntries(ids.map((id) => [id, task(command(id))])));
    const b = fixture({ b: task(command('b')) });
    const env = share(a, b, '1');
    const first = launch(a, env, '--jobs', jobs);
    let second: ReturnType<typeof launch> | undefined;
    try {
      await until(() => a.has('a0'));
      if (jobs === '4') await until(() => first.text().includes('holding a1'));
      second = launch(b, { ...b.env, PROOF_CPUS: '1' }, '--jobs', '1');
      await until(() => Boolean(second?.text().includes('holding b')));
      second.child.kill('SIGSTOP');
      a.mark('release-a0');
      const next = jobs === '1' ? 'a1' : 'a2';
      if (jobs === '4') await until(() => a.has('a1'));
      await until(() => a.has(next) || first.text().includes(`holding ${next}`));
      expect(a.has(next)).toBe(false);
      second.child.kill('SIGCONT');
      if (jobs === '4') {
        expect(a.has('a1')).toBe(true);
        a.mark('release-a1');
      }
      await until(() => b.has('b') || a.has(next));
      expect(b.has('b')).toBe(true);
      expect(a.has(next)).toBe(false);
      b.mark('release-b');
      for (const id of ids) a.mark(`release-${id}`);
      await first.green();
      await second.green();
    } finally {
      second?.child.kill('SIGCONT');
      for (const id of ids) a.mark(`release-${id}`);
      b.mark('release-b');
      await stop(first.child);
      if (second) await stop(second.child);
    }
  });
}

test('arrival order holds and an admission gives up the turn', async () => {
  const a = fixture({ a: task(command('a')) });
  const b = fixture({ b1: task(command('b1')), b2: task(command('b2')) });
  const c = fixture({ c: task(command('c')) });
  const env = share(a, b, '1');
  share(a, c, '1', 'third');
  const immediate = fixture({ immediate: task(command('immediate')) });
  share(a, immediate, '1', 'immediate');
  const first = launch(a, env);
  let second: ReturnType<typeof launch> | undefined;
  let third: ReturnType<typeof launch> | undefined;
  let urgent: ReturnType<typeof launch> | undefined;
  try {
    await until(() => a.has('a'));
    second = launch(b, { ...b.env, PROOF_CPUS: '1' }, '--jobs', '1');
    await until(() => Boolean(second?.text().includes('holding b1')));
    third = launch(c, { ...c.env, PROOF_CPUS: '1' });
    await until(() => Boolean(third?.text().includes('holding c')));
    using ledger = new Database(join(env.PROOF_STATE_DIR, 'core-budget.db'));
    ledger.exec('PRAGMA busy_timeout = 5000');
    const order = () => ledger.query('SELECT run, sequence FROM waiters ORDER BY sequence').all();
    const before = order();
    expect(before).toHaveLength(2);
    urgent = launch(immediate, { ...immediate.env, PROOF_CPUS: '1' }, '--priority', 'immediate');
    await until(() => immediate.has('immediate'));
    expect(order()).toEqual(before);
    immediate.mark('release-immediate');
    await urgent.green();
    expect(order()).toEqual(before);
    await Bun.sleep(350);
    second.child.kill('SIGSTOP');
    a.mark('release-a');
    await Bun.sleep(500);
    expect(c.has('c')).toBe(false);
    second.child.kill('SIGCONT');
    await until(() => b.has('b1'));
    b.mark('release-b1');
    await until(() => c.has('c'));
    expect(b.has('b2')).toBe(false);
    c.mark('release-c');
    await until(() => b.has('b2'));
    b.mark('release-b2');
    await Promise.all([first.green(), second.green(), third.green()]);
  } finally {
    second?.child.kill('SIGCONT');
    a.mark('release-a');
    b.mark('release-b1');
    b.mark('release-b2');
    c.mark('release-c');
    immediate.mark('release-immediate');
    if (urgent) await stop(urgent.child);
    await stop(first.child);
    if (second) await stop(second.child);
    if (third) await stop(third.child);
  }
});

for (const abandoned of ['killed', 'cancelled']) {
  test(`a ${abandoned} waiter stops blocking a fitting request`, async () => {
    const a = fixture({ a: task(command('a')) });
    const b = fixture({
      ...(abandoned === 'cancelled' ? { b1: task(`trap '' INT; ${command('b1')}`) } : {}),
      b2: task(command('b2')),
    });
    const c = fixture({ c: task(command('c')) });
    const capacity = abandoned === 'cancelled' ? '3' : '2';
    const env = share(a, b, capacity);
    share(a, c, capacity, 'third');
    seed(b, 'b2', [2]);
    const first = launch(a, env);
    let second: ReturnType<typeof launch> | undefined;
    let third: ReturnType<typeof observed> | undefined;
    let killed = false;
    try {
      await until(() => a.has('a'));
      second = launch(b, { ...b.env, PROOF_CPUS: capacity }, '--jobs', '2');
      await until(() => Boolean(second?.text().includes('holding b2')));
      if (abandoned === 'cancelled') await until(() => b.has('b1'));
      third = observed(c, capacity);
      await until(() => c.has('c') || (third?.calls().length ?? 0) >= 3);
      expect(c.has('c')).toBe(false);
      const start = Date.now();
      second.child.kill(abandoned === 'killed' ? 'SIGKILL' : 'SIGINT');
      if (abandoned === 'killed') {
        await second.child.exited;
        killed = true;
      } else {
        await Bun.sleep(750);
        expect(second.child.exitCode).toBe(null);
        expect(c.has('c')).toBe(false);
      }
      await until(() => c.has('c'));
      if (abandoned === 'killed') expect(Date.now() - start).toBeLessThan(1800);
      if (abandoned === 'cancelled') {
        expect(Date.now() - start).toBeGreaterThanOrEqual(1800);
        expect(Date.now() - start).toBeLessThan(3000);
        expect(second.child.exitCode).toBe(null);
      }
      c.mark('release-c');
      expect(await third.child.exited).toBe(0);
      expect((await third.output)[1]).toBe('');
    } finally {
      a.mark('release-a');
      b.mark('release-b1');
      b.mark('release-b2');
      c.mark('release-c');
      await stop(first.child);
      if (second && !killed) await stop(second.child);
      if (third) await stop(third.child);
    }
  });
}

test('free cores accumulate for a live expensive waiter across repeated requests', async () => {
  const a = fixture({ a0: task(command('a0')), a1: task(command('a1')), a2: task(command('a2')) });
  const b = fixture({ b: task(command('b')) });
  const c = fixture({ c: task(command('c')) });
  const env = share(a, b, '3');
  share(a, c, '3', 'third');
  seed(b, 'b', [2]);
  const first = launch(a, env, '--jobs', '3');
  let second: ReturnType<typeof launch> | undefined;
  let third: ReturnType<typeof observed> | undefined;
  try {
    await until(() => ['a0', 'a1', 'a2'].every(a.has));
    second = launch(b, { ...b.env, PROOF_CPUS: '3' });
    await until(() => Boolean(second?.text().includes('holding b')));
    a.mark('release-a0');
    await until(() => a.rows().some((row) => row.task === 'a0' && row.outcome === 'green'));
    third = observed(c, '3');
    await until(() => c.has('c') || (third?.calls().length ?? 0) >= 3);
    expect(c.has('c')).toBe(false);
    await Bun.sleep(2200);
    expect(c.has('c')).toBe(false);
    a.mark('release-a1');
    await until(() => b.has('b'));
    expect(c.has('c')).toBe(false);
    b.mark('release-b');
    await until(() => c.has('c'));
    c.mark('release-c');
    a.mark('release-a2');
    expect(await third.child.exited).toBe(0);
    const [out, err] = await third.output;
    expect(err).toBe('');
    expect(out).toContain(`${hold('c', '1.0', '2.0', 3)}; behind 1 earlier runs`);
    await Promise.all([first.green(), second.green()]);
  } finally {
    for (const id of ['a0', 'a1', 'a2']) a.mark(`release-${id}`);
    b.mark('release-b');
    c.mark('release-c');
    await stop(first.child);
    if (second) await stop(second.child);
    if (third) await stop(third.child);
  }
});

test('a long hold repeats each minute with the current claimed cores', async () => {
  const a = fixture({ a0: task(command('a0')), a1: task(command('a1')) });
  const b = fixture({ b: task(command('b')) });
  const env = share(a, b, '2');
  seed(b, 'b', [2]);
  const first = launch(a, env, '--jobs', '2');
  let second: ReturnType<typeof observed> | undefined;
  try {
    await until(() => a.has('a0') && a.has('a1'));
    second = observed(b, '2');
    await until(() => Boolean(second?.calls().includes('0:false')));
    second.offset(30000);
    await until(() => (second?.calls().filter((line) => line === '30000:false').length ?? 0) >= 3);
    a.mark('release-a0');
    // The green row is written before the claim is released; the next line reads the ledger.
    await until(() => claims(a).length === 1);
    second.offset(61000);
    await until(() => (second?.calls().filter((line) => line === '61000:false').length ?? 0) >= 3);
    second.offset(122000);
    await until(() => (second?.calls().filter((line) => line === '122000:false').length ?? 0) >= 3);
    a.mark('release-a1');
    await until(() => b.has('b'));
    b.mark('release-b');
    expect(await second.child.exited).toBe(0);
    const [out, err] = await second.output;
    expect(err).toBe('');
    expect(out.split('\n').filter((line) => line.startsWith('core budget:'))).toEqual([
      hold('b', '2.0', '2.0', 2),
      hold('b', '2.0', '1.0', 2),
      hold('b', '2.0', '1.0', 2),
    ]);
    await first.green();
  } finally {
    a.mark('release-a0');
    a.mark('release-a1');
    b.mark('release-b');
    await stop(first.child);
    if (second) await stop(second.child);
  }
});
