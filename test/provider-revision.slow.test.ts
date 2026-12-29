import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { claims, command, hold, launch, seed, share } from './support/budget';
import { fixture, stop, task, until, wait } from './support/jobs';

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
        revised: { ...task(command('revised'), ['waiter', 'compute']), inputs: ['later'], lane },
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
      await until(() => a.has('zero') || first.text().includes('holding revised'));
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
        using ledger = new Database(join(env.PROOF_STATE_DIR, 'core-budget.db'));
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
