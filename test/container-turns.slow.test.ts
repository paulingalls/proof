import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import type { Provider } from '../src/declarations';
import { command, launch, share } from './support/budget';
import { fixture, stop, task, until, wait } from './support/jobs';

const provider = (gb: number) => ({ start: 'true', stop: 'true', 'container-gb': gb }) as Provider;
type Fixture = ReturnType<typeof fixture>;
function host(a: Fixture, b: Fixture) {
  share(a, b, '8');
  for (const f of [a, b]) Object.assign(f.env, { PROOF_CPUS: '8', PROOF_CONTAINER_GB: '10' });
}
function held(f: Fixture) {
  using db = new Database(join(f.env.PROOF_STATE_DIR, 'container-memory.db'));
  db.exec('PRAGMA busy_timeout = 5000');
  return db.query<{ gb: number }, []>('SELECT gb FROM reservations WHERE held = 1').all();
}

test('only the current provider is charged, leaving room for a peer', async () => {
  const a = fixture(
    { one: task(command('one'), ['p']), two: task(command('two'), ['q']) },
    { p: provider(6), q: provider(6) },
  );
  const b = fixture({ peer: task(command('peer'), ['r']) }, { r: provider(4) });
  host(a, b);
  const first = launch(a, a.env, '--jobs', '1');
  let second: ReturnType<typeof launch> | undefined;
  try {
    await until(() => a.has('one'));
    expect(held(a)).toEqual([{ gb: 6 }]);
    second = launch(b, b.env);
    await until(() => b.has('peer'));
    expect(held(a).reduce((sum, row) => sum + row.gb, 0)).toBe(10);
    a.mark('release-one');
    await until(() => a.has('two'));
    expect(held(a).reduce((sum, row) => sum + row.gb, 0)).toBe(10);
    a.mark('release-two');
    b.mark('release-peer');
    await first.green();
    await second.green();
  } finally {
    a.mark('release-one');
    a.mark('release-two');
    b.mark('release-peer');
    await stop(first.child);
    if (second) await stop(second.child);
  }
});

test('opposite provider orders stop caches so both runs finish under the limit', async () => {
  const stacks = { p: provider(6), q: provider(6) };
  const a = fixture({ one: task(command('one'), ['p']), two: task(command('two'), ['q']) }, stacks);
  const b = fixture({ one: task(command('one'), ['q']), two: task(command('two'), ['p']) }, stacks);
  host(a, b);
  const first = launch(a, a.env, '--jobs', '1');
  let second: ReturnType<typeof launch> | undefined;
  try {
    await until(() => a.has('one'));
    second = launch(b, b.env, '--jobs', '1');
    await until(() => Boolean(second?.text().includes('container memory:')));
    a.mark('release-one');
    await until(() => b.has('one'));
    expect(a.has('two')).toBe(false);
    expect(held(a).reduce((sum, row) => sum + row.gb, 0)).toBeLessThanOrEqual(10);
    b.mark('release-one');
    await until(() => a.has('two'));
    a.mark('release-two');
    await until(() => b.has('two'));
    b.mark('release-two');
    await first.green();
    await second.green();
  } finally {
    for (const f of [a, b]) {
      f.mark('release-one');
      f.mark('release-two');
    }
    await stop(first.child);
    if (second) await stop(second.child);
  }
});

test('a normal waiter evicts a background cache after its user and stop end', async () => {
  const tasks = Object.fromEntries(
    Array.from({ length: 20 }, (_, i) => [
      `t${i}`,
      task(`touch scratch/t${i}; ${wait(i === 0 ? 'release-first' : 'release-rest')}`, [
        'p',
        'free',
      ]),
    ]),
  );
  const a = fixture(tasks, {
    p: {
      ...provider(6),
      start: 'echo hit >> scratch/starts',
      stop: `if [ ! -f scratch/stopped ]; then ${command('stopping')}; fi; touch scratch/stopped`,
    },
    free: { start: 'echo hit >> scratch/free-starts', stop: 'true' },
  });
  const b = fixture({ peer: task(command('peer'), ['p']) }, { p: provider(6) });
  host(a, b);
  const first = launch(a, a.env, '--jobs', '1', '--priority', 'background');
  let second: ReturnType<typeof launch> | undefined;
  try {
    await until(() => a.has('t0'));
    second = launch(b, b.env);
    await until(() => Boolean(second?.text().includes('container memory:')));
    a.mark('release-first');
    await until(() => a.has('stopping'));
    expect(b.has('peer')).toBe(false);
    expect(a.has('t1')).toBe(false);
    expect(held(a)).toContainEqual({ gb: 6 });
    a.mark('release-stopping');
    await until(() => b.has('peer'));
    expect(a.has('t1')).toBe(false);
    b.mark('release-peer');
    await until(() => a.has('t1'));
    expect(a.read('starts').trim().split('\n')).toHaveLength(2);
    expect(a.read('free-starts').trim().split('\n')).toHaveLength(1);
    a.mark('release-rest');
    await first.green();
    await second.green();
  } catch (error) {
    throw new Error(
      `${error}\nowner:\n${first.text()}\npeer:\n${second?.text()}\nheld: ${JSON.stringify(held(a))}`,
    );
  } finally {
    a.mark('release-first');
    a.mark('release-rest');
    a.mark('release-stopping');
    b.mark('release-peer');
    await stop(first.child);
    if (second) await stop(second.child);
  }
});
