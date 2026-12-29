import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Provider, Task } from '../src/declarations';
import { cleanupGroup, command, launch, share } from './support/budget';
import { fixture, stop, task, until } from './support/jobs';
import { waitFile } from './support/wait-file';
import { loaded } from './support/work';

type Run = ReturnType<typeof launch>;
type Fixture = ReturnType<typeof fixture>;

const provider = (gb: number, start = 'true', stopped = 'true') =>
  ({ start, stop: stopped, 'container-gb': gb }) as Provider;
const own = (run: string, gb: number, needs: string[] = []) =>
  ({ ...task(run, needs), 'container-gb': gb }) as Task;
/** Both fixtures on one host with eight cores and 10 GB for containers. */
function host(a: Fixture, b: Fixture) {
  share(a, b, '8');
  Object.assign(a.env, { PROOF_CPUS: '8', PROOF_CONTAINER_GB: '10' });
  Object.assign(b.env, { PROOF_CPUS: '8', PROOF_CONTAINER_GB: '10' });
}
async function finish(f: Fixture, run: Run | undefined, ...ids: string[]) {
  for (const id of ids) f.mark(`release-${id}`);
  // A killed child has a signal and never an exit code, which `stop` waits for.
  if (run && run.child.signalCode === null) await stop(run.child);
}

test('a run waits, before its first provider, until another run’s containers have stopped', async () => {
  const tasks = {
    a: own(command('a'), 1, ['p']),
    last: own(command('last'), 1, ['q']),
    tail: task(command('tail')),
  };
  const a = fixture(tasks);
  const up = join(a.directory(), 'up');
  const only = provider(
    3,
    `mkdir '${up}'`,
    `touch '${up}/stopping'; ${waitFile(up, 'release-stop', 0.05)}; rm '${up}/stopping' '${up}/release-stop'; rmdir '${up}'`,
  );
  a.repo.commit({
    'proof.yaml': JSON.stringify({
      version: 1,
      project: 'jobs',
      providers: {
        p: only,
        q: provider(3, 'true', `${command('stopping-last')}; touch scratch/stopped-last`),
      },
      tasks,
    }),
  });
  const b = fixture(
    { b: task(command('b'), ['p']), free: task(command('free')) },
    { p: provider(6, `mkdir '${up}'`, `rmdir '${up}'`) },
  );
  host(a, b);
  const first = launch(a, a.env, '--jobs', '3', '--priority', 'background');
  let second: Run | undefined;
  try {
    await until(() => a.has('a') && a.has('last') && a.has('tail'));
    second = launch(b, b.env, '--jobs', '2');
    await until(() => b.has('free') && Boolean(second?.text().includes('container memory:')));
    expect(second.text()).toContain(
      `container memory: holding b; needs 6.0 of 10.0 GB; reserved: jobs pid ${first.child.pid} 8.0 GB\n`,
    );
    await Bun.sleep(700);
    expect(b.has('b')).toBe(false);
    a.mark('release-a');
    await until(() => existsSync(join(up, 'stopping')));
    a.mark('release-last');
    await until(() => a.has('stopping-last'));
    using ledger = new Database(join(a.env.PROOF_STATE_DIR, 'container-memory.db'));
    ledger.exec('PRAGMA busy_timeout = 5000');
    expect(
      ledger.query('SELECT gb FROM reservations WHERE owner = ?').get(first.child.pid),
    ).toEqual({ gb: 6 });
    writeFileSync(join(up, 'release-stop'), '');
    await until(() => !existsSync(up));
    await until(() => b.has('b'));
    expect(
      ledger.query('SELECT gb FROM reservations WHERE owner = ?').get(first.child.pid),
    ).toEqual({ gb: 3 });
    a.mark('release-stopping-last');
    await until(() => a.has('stopped-last'));
    // The share comes back when the provider stops, while the first run still has work.
    await until(
      () =>
        ledger.query('SELECT gb FROM reservations WHERE owner = ?').get(first.child.pid) === null,
    );
    expect(a.has('release-tail')).toBe(false);
    a.mark('release-tail');
    b.mark('release-b');
    b.mark('release-free');
    await first.green();
    await second.green();
  } finally {
    if (existsSync(up)) writeFileSync(join(up, 'release-stop'), '');
    await finish(a, first, 'a', 'last', 'tail', 'stopping-last');
    await finish(b, second, 'b', 'free');
  }
});

test('normal container reservations pass waiting background runs', async () => {
  const a = fixture({ a: own(command('a'), 6) });
  const b = fixture({ b: own(command('b'), 6) });
  const c = fixture({ c: own(command('c'), 6) });
  host(a, b);
  share(a, c, '8', 'third');
  Object.assign(c.env, { PROOF_CPUS: '8', PROOF_CONTAINER_GB: '10' });
  const first = launch(a, a.env);
  let second: Run | undefined;
  let normal: Run | undefined;
  try {
    await until(() => a.has('a'));
    second = launch(b, b.env, '--priority', 'background');
    await until(() => Boolean(second?.text().includes('container memory: holding b')));
    normal = launch(c, c.env);
    await until(() => Boolean(normal?.text().includes('container memory: holding c')));
    a.mark('release-a');
    await until(() => b.has('b') || c.has('c'));
    expect(c.has('c')).toBe(true);
    expect(b.has('b')).toBe(false);
    expect(second.text()).toContain('behind normal work');
    c.mark('release-c');
    await until(() => b.has('b'));
    b.mark('release-b');
    await Promise.all([first.green(), second.green(), normal.green()]);
  } finally {
    await finish(a, first, 'a');
    await finish(b, second, 'b');
    await finish(c, normal, 'c');
  }
});

test('a background container waiter keeps its age across retries and joins the normal line', async () => {
  const a = fixture({ a: own(command('a'), 6) });
  const b = fixture({ b: own(command('b'), 6) });
  const c = fixture({ c: own(command('c'), 6) });
  host(a, b);
  share(a, c, '8', 'third');
  Object.assign(c.env, { PROOF_CPUS: '8', PROOF_CONTAINER_GB: '10' });
  const first = launch(a, a.env);
  let second: Run | undefined;
  let normal: Run | undefined;
  try {
    await until(() => a.has('a'));
    second = launch(b, b.env, '--priority', 'background');
    await until(() => Boolean(second?.text().includes('container memory: holding b')));
    using db = new Database(join(a.env.PROOF_STATE_DIR, 'container-memory.db'));
    db.exec('PRAGMA busy_timeout = 5000');
    const count = (table: string) => db.query(`SELECT * FROM ${table} WHERE held = 0`).all().length;
    expect(db.query('SELECT * FROM background_reservations').all()).toHaveLength(1);
    db.query('UPDATE background_reservations SET asked = ?').run(Date.now() - 597_000);
    expect(count('reservations')).toBe(0);
    await until(() => count('reservations') === 1);
    expect(db.query('SELECT * FROM background_reservations').all()).toHaveLength(0);
    normal = launch(c, c.env);
    await until(() => Boolean(normal?.text().includes('container memory: holding c')));
    a.mark('release-a');
    await until(() => b.has('b') || c.has('c'));
    expect(b.has('b')).toBe(true);
    expect(c.has('c')).toBe(false);
    b.mark('release-b');
    await until(() => c.has('c'));
    c.mark('release-c');
    await Promise.all([first.green(), second.green(), normal.green()]);
  } finally {
    await finish(a, first, 'a');
    await finish(b, second, 'b');
    await finish(c, normal, 'c');
  }
});

function observe(f: Fixture, run: Run, other: () => Run | undefined) {
  const db = new Database(join(f.env.PROOF_STATE_DIR, 'container-memory.db'));
  db.exec(`PRAGMA busy_timeout = 5000;
    CREATE TABLE audit (owner INTEGER, gb REAL, total REAL);
    INSERT INTO audit SELECT owner, gb, (SELECT SUM(gb) FROM reservations WHERE held) FROM reservations WHERE held;
    CREATE TRIGGER added AFTER INSERT ON reservations WHEN NEW.held BEGIN
      INSERT INTO audit SELECT NEW.owner, NEW.gb, SUM(gb) FROM reservations WHERE held; END;
    CREATE TRIGGER changed AFTER UPDATE ON reservations WHEN NEW.held BEGIN
      INSERT INTO audit SELECT NEW.owner, NEW.gb, SUM(gb) FROM reservations WHERE held; END;`);
  const rows = () =>
    db.query<{ owner: number; gb: number; total: number }, []>('SELECT * FROM audit').all();
  return {
    db,
    rows,
    gb: () =>
      db
        .query<{ gb: number }, [number]>('SELECT gb FROM reservations WHERE owner = ? AND held')
        .get(run.child.pid)?.gb ?? 0,
    wait: async (check: () => boolean) => {
      try {
        await until(check);
      } catch (error) {
        throw new Error(
          `${error}\n${run.text()}\nother run ${other()?.child.pid}, exit ${other()?.child.exitCode}:\n${other()?.text()}\nmarkers: ${readdirSync(join(f.repo.path, 'scratch'))}\nledger: ${JSON.stringify(rows())}\nnow: ${JSON.stringify(db.query('SELECT * FROM reservations').all())}`,
        );
      }
    },
  };
}

for (const together of [false, true]) {
  test(`opposite stacks finish without over-reserving; second run=${together}`, async () => {
    const stacks = {
      p: provider(6, 'echo p >> scratch/starts'),
      q: provider(6, 'echo q >> scratch/starts'),
      free: { start: 'echo free >> scratch/starts', stop: 'echo stopped >> scratch/free-stops' },
    };
    const make = (reverse: boolean) =>
      fixture(
        {
          first: task(command('first'), [reverse ? 'q' : 'p', 'free']),
          second: task(command('second'), [reverse ? 'p' : 'q', 'free']),
          third: task(command('third'), [reverse ? 'q' : 'p', 'free']),
          fourth: task(command('fourth'), [reverse ? 'p' : 'q', 'free']),
        },
        stacks,
      );
    const a = make(false),
      b = together ? make(true) : fixture({ beside: own(command('beside'), 4) });
    host(a, b);
    const first = launch(a, a.env, '--jobs', '1');
    let second: Run | undefined;
    try {
      await until(() => a.has('first'));
      const audit = observe(a, first, () => second);
      using _db = audit.db;
      expect(audit.gb()).toBe(6);
      second = launch(b, b.env, '--jobs', '1');
      if (together)
        await audit.wait(() => Boolean(second?.text().includes('container memory: holding')));
      else await audit.wait(() => b.has('beside'));
      a.mark('release-first');
      await audit.wait(() => a.has('third'));
      expect(a.has('second')).toBe(false);
      if (together) expect(b.has('first')).toBe(false);
      a.mark('release-third');
      if (together) {
        // It gave its stack back and joined the line behind the run that was waiting.
        await audit.wait(() => b.has('first'));
        expect(a.has('second')).toBe(false);
        b.mark('release-first');
        b.mark('release-third');
      }
      await audit.wait(() => a.has('second'));
      expect(a.has('free-stops')).toBe(false);
      a.mark('release-second');
      a.mark('release-fourth');
      for (const id of ['first', 'second', 'third', 'fourth', 'beside']) b.mark(`release-${id}`);
      await first.green();
      await second.green();
      expect(a.read('starts').trim().split('\n').sort()).toEqual(['free', 'p', 'q']);
      expect(audit.rows().every(({ total }) => total <= 10)).toBe(true);
      expect(
        audit
          .rows()
          .filter(({ owner }) => owner === first.child.pid)
          .every(({ gb }) => gb <= 6),
      ).toBe(true);
    } finally {
      await finish(a, first, 'first', 'second', 'third', 'fourth');
      await finish(b, second, 'first', 'second', 'third', 'fourth', 'beside');
    }
  });
}

test('a refused run gives back a stack it still needs, once no running task uses it', async () => {
  const log = (name: string, gb?: number) => ({
    start: `echo ${name} >> scratch/starts`,
    stop: `echo ${name} >> scratch/stops`,
    ...(gb ? { 'container-gb': gb } : {}),
  });
  const a = fixture(
    {
      one: task(command('one'), ['p', 'free']),
      also: task(command('also'), ['p']),
      two: task(command('two'), ['q']),
      three: own(command('three'), 4, ['p', 'free']),
    },
    { p: log('p', 6), q: log('q', 6), free: log('free') } as never,
  );
  const b = fixture({ b: own(command('b'), 1) });
  host(a, b);
  const second = launch(b, b.env);
  let first: Run | undefined;
  try {
    await until(() => b.has('b'));
    first = launch(a, a.env, '--jobs', '2');
    await until(() => a.has('one') && a.has('also'));
    const audit = observe(a, first, () => second);
    using _db = audit.db;
    a.mark('release-one');
    await audit.wait(() => Boolean(first?.text().includes('container memory: holding')));
    await Bun.sleep(700);
    expect(a.has('stops')).toBe(false);
    a.mark('release-also');
    await audit.wait(() => a.has('two'));
    expect(a.read('stops')).toBe('p\n');
    expect(a.has('three')).toBe(false);
    a.mark('release-two');
    b.mark('release-b');
    await audit.wait(() => a.has('three'));
    expect(a.read('starts').trim().split('\n').sort()).toEqual(['free', 'p', 'p', 'q']);
    a.mark('release-three');
    await first.green();
    await second.green();
    expect(audit.rows().every(({ total }) => total <= 10)).toBe(true);
  } finally {
    await finish(a, first, 'one', 'also', 'two', 'three');
    await finish(b, second, 'b');
  }
});

test('a stack taken up again while another one stops is not stopped under its task', async () => {
  const log = (name: string, gb: number, end = 'true') => ({
    ...provider(gb, `echo ${name} up >> scratch/log`, `${end}; echo ${name} down >> scratch/log`),
  });
  const turn = (start: string) => ({ start, 'start-cores': 0 }) as never;
  const a = fixture(
    {
      one: task(command('one'), ['p', 'q']),
      // Its turn comes just after the refusal below has begun to stop `p`.
      two: task(command('two'), ['q', 'soon']),
      big: task(command('big'), ['r']),
      later: task(command('later'), ['p', 'late']),
    },
    {
      p: log('p', 3, command('stopping')),
      q: log('q', 3),
      r: log('r', 6),
      soon: turn('true'),
      late: turn(command('late')),
    },
  );
  Object.assign(a.env, { PROOF_CPUS: '8', PROOF_CONTAINER_GB: '10' });
  const run = launch(a, a.env, '--jobs', '1');
  try {
    await until(() => a.has('one'));
    const audit = observe(a, run, () => undefined);
    using _db = audit.db;
    a.mark('release-one');
    await audit.wait(() => a.has('stopping') && a.has('two'));
    a.mark('release-stopping');
    await audit.wait(() => a.read('log').includes('p down'));
    await Bun.sleep(500);
    // On a slow host `q` may stop first and start again: either way it is up under its task.
    expect(a.read('log').match(/q \w+/g)?.at(-1), a.read('log')).toBe('q up');
    for (const id of ['two', 'big', 'late', 'later']) a.mark(`release-${id}`);
    await run.green();
  } finally {
    await finish(a, run, 'one', 'two', 'big', 'late', 'later', 'stopping');
  }
});

test('a run holding containers takes no more while another run waits in line', async () => {
  const a = fixture(
    {
      first: task(command('first'), ['p']),
      // One lane, so that `next` asks only after the other run has joined the line.
      tail: { ...task(command('tail')), lane: 'one' },
      next: { ...task(command('next'), ['q']), lane: 'one' },
    },
    { p: provider(4), q: provider(4) },
    {},
    { one: 1 },
  );
  const b = fixture({ b: own(command('b'), 7) });
  host(a, b);
  const holder = launch(a, a.env, '--jobs', '2');
  let waiter: Run | undefined;
  try {
    await until(() => a.has('first') && a.has('tail'));
    const audit = observe(a, holder, () => waiter);
    using _db = audit.db;
    waiter = launch(b, b.env);
    await audit.wait(() => Boolean(waiter?.text().includes('container memory: holding')));
    a.mark('release-tail');
    await audit.wait(() => holder.text().includes('container memory: holding next'));
    expect(audit.gb()).toBe(4);
    a.mark('release-first');
    await audit.wait(() => b.has('b'));
    expect(a.has('next')).toBe(false);
    b.mark('release-b');
    await audit.wait(() => a.has('next'));
    a.mark('release-next');
    await holder.green();
    await waiter.green();
  } finally {
    await finish(a, holder, 'first', 'tail', 'next');
    await finish(b, waiter, 'b');
  }
});

test('a run larger than the limit runs alone, first come first served', async () => {
  const a = fixture(
    { big: own(`echo $$ > scratch/pid; ${command('big')}`, 7, ['p']) },
    { p: provider(7) },
  );
  const b = fixture({ small: own(command('small'), 1) });
  host(a, b);
  const first = launch(a, a.env);
  let second: Run | undefined;
  try {
    await until(() => a.has('big'));
    second = launch(b, b.env);
    await until(() => Boolean(second?.text().includes('needs 1.0 of 10.0 GB')));
    expect(second.text()).toContain(`jobs pid ${first.child.pid} 10.0 GB`);
    expect(b.has('small')).toBe(false);
    first.child.kill('SIGKILL');
    // A dead run holds nothing.
    await until(() => b.has('small'));
    b.mark('release-small');
    await second.green();
  } finally {
    await finish(a, first, 'big');
    // The killed run's task outlives it.
    if (a.has('pid')) cleanupGroup(Number(a.read('pid')));
    await finish(b, second, 'small');
  }
});

test('one run’s own container tasks take turns when they do not fit together', async () => {
  const f = fixture({ a: own(command('a'), 6), b: own(command('b'), 6) });
  Object.assign(f.env, { PROOF_CPUS: '8', PROOF_CONTAINER_GB: '10' });
  const run = launch(f, f.env, '--jobs', '2');
  try {
    await until(() => f.has('a') || f.has('b'));
    await Bun.sleep(700);
    expect(f.has('a') && f.has('b')).toBe(false);
    f.mark('release-a');
    f.mark('release-b');
    await run.green();
  } finally {
    await finish(f, run, 'a', 'b');
  }
});

test('container-gb changes no key and refuses anything but a positive number', () => {
  const f = fixture({ a: task('true', ['p']) }, { p: { start: 'true' } });
  Object.assign(f.env, { PROOF_CONTAINER_GB: '10' });
  expect(f.run().code).toBe(0);
  const declare = (gb: unknown, where: 'a' | 'p') => {
    const doc = JSON.parse(readFileSync(join(f.repo.path, 'proof.yaml'), 'utf8'));
    (where === 'a' ? doc.tasks.a : doc.providers.p)['container-gb'] = gb;
    f.repo.commit({ 'proof.yaml': JSON.stringify(doc) });
  };
  declare(1.5, 'a');
  declare(2, 'p');
  expect(f.repo.cli(['plan'], f.env).out).toContain('PROVEN a');
  for (const where of ['a', 'p'] as const) {
    for (const bad of [0, -1, '3']) {
      declare(bad, where);
      const refused = f.repo.cli(['plan'], f.env);
      expect(refused.code).toBe(2);
      expect(refused.err).toMatch(
        new RegExp(`'${where}'.*container-gb: expected a positive finite number`),
      );
    }
    declare(1, where);
  }
});

test('on an overloaded host a run with containers keeps its place in line', async () => {
  const load = loaded();
  load.set(9);
  const first = fixture({ held: task(command('held')) });
  const second = fixture({ mine: own(command('mine'), 1) });
  const third = fixture({ later: task(command('later')) });
  for (const f of [first, second, third])
    Object.assign(f.env, load.env, {
      PROOF_STATE_DIR: first.env.PROOF_STATE_DIR,
      PROOF_CONTAINER_GB: '10',
    });
  const runs = [launch(first, first.env)];
  try {
    await until(() => first.has('held'));
    for (const f of [second, third]) {
      const run = launch(f, f.env);
      runs.push(run);
      await until(() => run.text().includes('core budget: holding'));
    }
    first.mark('release-held');
    await until(() => second.has('mine') || third.has('later'));
    expect([second.has('mine'), third.has('later')]).toEqual([true, false]);
    second.mark('release-mine');
    await until(() => third.has('later'));
    third.mark('release-later');
    for (const run of runs) await run.green();
  } finally {
    first.mark('release-held');
    second.mark('release-mine');
    third.mark('release-later');
    for (const run of runs) await stop(run.child);
  }
});
