import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Provider, Task } from '../src/declarations';
import { claimedMemory, command, share } from './support/budget';
import { alive, fixture, killGroup, preloaded, stop, task, until, wait } from './support/jobs';

if (process.platform !== 'linux') throw new Error('Linux suite requires Linux; run test-linux');

for (const args of [[], ['--jobs', '1']])
  test(`Linux summaries and reuse: ${args.join(' ') || 'default jobs'}`, () => {
    const f = fixture({ a: task('sleep 0.1'), b: task('sleep 0.1') });
    const first = f.run(...args);
    expect(first.code, first.err + first.out).toBe(0);
    for (const id of ['a', 'b'])
      expect(first.out).toMatch(
        new RegExp(`green ${id}; proof published; peak \\d+\\.\\d GB; cores \\d+\\.\\d`),
      );
    expect(f.rows().map((row) => row.outcome)).toEqual(['green', 'green']);
    const stats = f.repo.cli(['stats'], f.env);
    expect(stats.code, stats.err).toBe(0);
    for (const id of ['a', 'b'])
      expect(stats.out).toMatch(new RegExp(`${id}: .*; cores \\d+\\.\\d`));
    const second = f.run(...args);
    expect(second.code, second.err).toBe(0);
    for (const id of ['a', 'b']) expect(second.out).toContain(`PROVEN ${id}:`);
    expect(f.rows()).toHaveLength(2);
  });

test('unreadable own environment aborts after task without green', async () => {
  const f = fixture({ a: task('echo yes > scratch/started') });
  const { child, output } = preloaded(
    f,
    `
    import { mock } from 'bun:test';
    const real = { ...(await import('node:fs')) };
    mock.module('node:fs', () => ({ ...real, readFileSync(path, ...args) {
      if (path === '/proc/' + process.pid + '/environ')
        throw Object.assign(new Error('own environment denied'), { code: 'EACCES' });
      return real.readFileSync(path, ...args);
    } }));
  `,
  );
  const code = await child.exited;
  const [out, err] = await output;
  expect(out).not.toContain('green a;');
  expect(code).toBe(2);
  expect(f.has('started')).toBe(true);
  expect(err).toContain('process table');
  expect(err).toContain('own process environment');
  expect(f.rows().some((row) => row.outcome === 'green')).toBe(false);
  expect(f.rows('proofs')).toHaveLength(0);
});

const fake = {
  rollupDenied: 2147483637,
  rollupMissing: 2147483638,
  rollupMalformed: 2147483639,
  rollupReadable: 2147483640,
  vanishedMember: 2147483641,
  zombieMember: 2147483642,
  unrelated: 2147483643,
  exiting: 2147483644,
  exitingZombie: 2147483645,
  protectedZombie: 2147483646,
  vanished: 2147483647,
};
// Unreadable rollups count VmRSS + VmSwap; the readable one counts Pss + SwapPss.
const residentKb = {
  [fake.rollupDenied]: [131072, 32768],
  [fake.rollupMissing]: [262144, 65536],
  [fake.rollupMalformed]: [524288, 131072],
  [fake.rollupReadable]: [4194304, 262144],
};
const expectedMb = {
  rollupDenied: 160,
  rollupMissing: 320,
  rollupMalformed: 640,
  rollupReadable: 1280,
};

test('proc exit races, protected environments and command delimiters allow execution', async () => {
  const f = fixture({ a: task(`echo $$ > scratch/leader; ${wait('sampled')}`) });
  const root = JSON.stringify(`${f.repo.path}/scratch/`);
  const { child, output } = preloaded(
    f,
    `
    import { mock } from 'bun:test';
    const real = { ...(await import('node:fs')) };
    const root = ${root}, fake = ${JSON.stringify(fake)}, residentKb = ${JSON.stringify(residentKb)};
    real.writeFileSync(root + 'own', String(process.pid));
    const gone = () => { throw Object.assign(new Error('exited'), { code: 'ENOENT' }); };
    mock.module('node:fs', () => ({ ...real,
      readdirSync(path, ...args) {
        const entries = real.readdirSync(path, ...args);
        return path === '/proc' ? [...entries, ...Object.values(fake).map(String)] : entries;
      },
      readFileSync(path, ...args) {
        const match = /^\\/proc\\/(\\d+)\\/(.*)$/.exec(path);
        const pid = Number(match?.[1]), file = match?.[2];
        if (file === 'smaps_rollup') real.appendFileSync(root + 'reads', pid + '\\n');
        if (Object.values(fake).includes(pid)) {
          if (file === 'environ') {
            if (pid === fake.protectedZombie) throw Object.assign(new Error('protected'), { code: 'EACCES' });
            return gone();
          }
          if (!real.existsSync(root + 'leader') || pid === fake.vanished) return gone();
          const leader = Number(real.readFileSync(root + 'leader', 'utf8'));
          if (file === 'stat') return pid + ' (a command ) with ( spaces) ' +
            ([fake.zombieMember, fake.exitingZombie, fake.protectedZombie].includes(pid) ? 'Z' : 'S') +
            ' ' + (pid === fake.unrelated ? 0 : leader) + ' ' +
            ([fake.exiting, fake.exitingZombie].includes(pid) ? -1 : pid === fake.unrelated ? 1 : leader);
          if (pid === fake.vanishedMember) return gone();
          if (!residentKb[pid]) throw new Error('unselected process reached memory accounting: ' + path);
          if (file === 'smaps_rollup') {
            if (pid === fake.rollupDenied) throw Object.assign(new Error('rollup denied'), { code: 'EACCES' });
            if (pid === fake.rollupMissing) return gone();
            if (pid === fake.rollupMalformed) return 'Pss: invalid kB\\nSwapPss: 0 kB\\n';
            real.writeFileSync(root + 'sampled', 'yes');
            return 'Pss: 1048576 kB\\nSwapPss: 262144 kB\\n';
          }
          if (file === 'status') {
            if (pid === fake.rollupReadable) real.writeFileSync(root + 'sampled', 'yes');
            return 'VmRSS: ' + residentKb[pid][0] + ' kB\\nVmSwap: ' + residentKb[pid][1] + ' kB\\n';
          }
        }
        const value = real.readFileSync(path, ...args);
        return file === 'stat' ? value.replace(/\\(.*\\)/, '(a command ) with ( spaces)') : value;
      },
    }));
  `,
  );
  try {
    await until(() => child.exitCode !== null);
    const [out, err] = await output;
    expect(await child.exited, err + out).toBe(0);
    expect(err).toBe('');
    expect(out).toContain('green a; proof published; peak');
    const results = f.rows() as unknown as { outcome: string; peak_gb: number }[];
    expect(results).toMatchObject([{ outcome: 'green' }]);
    const peak = Number(results[0]?.peak_gb) * 1024;
    const detail = JSON.stringify({ expectedMb, peak, results, out, err });
    expect(peak, detail).toBeGreaterThanOrEqual(2400);
    expect(peak, detail).toBeLessThan(2480);
    const reads = f.has('reads') ? f.read('reads').trim().split('\n').map(Number) : [];
    const read = Object.entries({ ...fake, own: Number(f.read('own')) })
      .filter(([, pid]) => reads.includes(pid))
      .map(([role]) => role);
    expect(read).toEqual([
      'rollupDenied',
      'rollupMissing',
      'rollupMalformed',
      'rollupReadable',
      'vanishedMember',
    ]);
  } finally {
    f.mark('sampled');
    await stop(child);
  }
});

test('unreadable own status aborts sampling and drains without green', async () => {
  const f = fixture({ a: task(`echo $$ > scratch/leader; ${wait('sampled')}`) });
  const { child, output } = preloaded(
    f,
    `
    import { mock } from 'bun:test';
    const real = { ...(await import('node:fs')) };
    const root = ${JSON.stringify(`${f.repo.path}/scratch/`)};
    mock.module('node:fs', () => ({ ...real, readFileSync(path, ...args) {
      if (path === '/proc/' + process.pid + '/stat' && real.existsSync(root + 'leader'))
        real.writeFileSync(root + 'sampled', 'yes');
      if (path === '/proc/' + process.pid + '/status')
        throw Object.assign(new Error('own status denied'), { code: 'EACCES' });
      return real.readFileSync(path, ...args);
    } }));
  `,
  );
  try {
    await until(() => child.exitCode !== null);
    const [out, err] = await output;
    expect(await child.exited, err + out).toBe(2);
    expect(err).toContain('task-memory sampler: native process table');
    expect(err).toContain('own status denied');
    expect(out).not.toContain('green a;');
    expect(f.rows('proofs')).toHaveLength(0);
    expect(alive(Number(f.read('leader')))).toBe(false);
  } finally {
    f.mark('sampled');
    await stop(child);
  }
});

test('malformed process stat aborts with its cause in the incomplete line and kept log', async () => {
  const f = fixture({ a: task(`echo $$ > scratch/leader; ${wait('release')}`) });
  const { child, output } = preloaded(
    f,
    `
    import { mock } from 'bun:test';
    const real = { ...(await import('node:fs')) };
    let injected = false;
    mock.module('node:fs', () => ({ ...real,
      readdirSync(path, ...args) {
        const entries = real.readdirSync(path, ...args);
        return path === '/proc' ? [...entries, '2147483647'] : entries;
      },
      readFileSync(path, ...args) {
        if (path.startsWith('/proc/2147483647/')) {
          if (path.endsWith('/stat') && !injected &&
              real.existsSync(${JSON.stringify(`${f.repo.path}/scratch/leader`)})) {
            injected = true;
            return '2147483647 (malformed) S 0 -2';
          }
          throw Object.assign(new Error('exited'), { code: 'ENOENT' });
        }
        return real.readFileSync(path, ...args);
      },
    }));
  `,
  );
  try {
    await until(() => child.exitCode !== null);
    const [out, err] = await output;
    expect(await child.exited, err + out).toBe(2);
    const reason =
      'task-memory sampler: native process table /proc/2147483647/stat: malformed process stat';
    expect(err, out).toContain(reason);
    expect(out, err).not.toContain('green a;');
    expect(f.rows(), err + out).toMatchObject([{ outcome: 'incomplete' }]);
    expect(f.rows('proofs'), err + out).toHaveLength(0);
    expect(alive(Number(f.read('leader'))), err + out).toBe(false);
    const line = out.split('\n').find((line) => line.startsWith('incomplete a;'));
    const path = line?.match(/; log: (.*)$/)?.[1];
    expect(path, err + out).toBeDefined();
    if (!path) throw new Error(`missing retained log path: ${err}${out}`);
    const log = readFileSync(path, 'utf8');
    expect(line, err + out).toContain(`run aborted: ${reason}`);
    expect(log, err + out).toContain(`run aborted: ${reason}`);
  } finally {
    f.mark('release');
    if (child.exitCode === null) child.kill('SIGKILL');
    await child.exited;
    await output;
    if (f.has('leader')) killGroup(Number(f.read('leader')));
  }
});

test('tasks run one at a time while the kernel reports no memory to spare', async () => {
  const step = 'echo start >> scratch/steps; sleep 0.5; echo end >> scratch/steps';
  const f = fixture({ a: task(step), b: task(step) });
  const { child, output } = preloaded(
    f,
    `
    import { mock } from 'bun:test';
    const real = { ...(await import('node:fs')) };
    mock.module('node:fs', () => ({ ...real, readFileSync(path, ...args) {
      return path === '/proc/meminfo'
        ? 'MemTotal:       16000000 kB\\nMemAvailable:     900000 kB\\n'
        : real.readFileSync(path, ...args);
    } }));
  `,
  );
  const code = await child.exited;
  const [out, err] = await output;
  expect(code, err).toBe(0);
  expect(f.read('steps').trim().split('\n')).toEqual(['start', 'end', 'start', 'end']);
  expect(out).toContain('GB claimed and 0.0 GB free');
});

const linuxMemory = `
  import { mock } from 'bun:test';
  delete process.env.PROOF_CONTAINER_GB;
  const os = { ...(await import('node:os')) };
  mock.module('node:os', () => ({ ...os, totalmem: () => 16 * 2 ** 30 }));
  const fs = { ...(await import('node:fs')) };
  mock.module('node:fs', () => ({ ...fs, readFileSync(path, ...args) {
    return path === '/proc/meminfo'
      ? 'MemTotal: 16777216 kB\\nMemAvailable: 15728640 kB\\n'
      : fs.readFileSync(path, ...args);
  } }));
`;

test('a task’s own containers reserve once, separately from process memory', async () => {
  const f = fixture({
    a: { ...task(command('a')), 'container-gb': 3 } as Task,
    b: { ...task(command('b')), 'container-gb': 3 } as Task,
  });
  Object.assign(f.env, { PROOF_CPUS: '8', PROOF_MEMORY_GB: '5' });
  const run = preloaded(f, linuxMemory, ['run', '--jobs', '2']);
  try {
    await until(() => f.has('a') && f.has('b'));
    using db = new Database(join(f.env.PROOF_STATE_DIR, 'container-memory.db'));
    expect(db.query('SELECT gb FROM reservations WHERE held = 1').all()).toEqual([{ gb: 6 }]);
    expect(claimedMemory(f)).toEqual([
      { task: 'a', memory: 0 },
      { task: 'b', memory: 0 },
    ]);
    f.mark('release-a');
    f.mark('release-b');
    expect(await run.child.exited, run.text()).toBe(0);
    expect(f.rows().map((row) => row.outcome)).toEqual(['green', 'green']);
  } catch (error) {
    throw new Error(`${error}; markers a=${f.has('a')} b=${f.has('b')}; ${run.text()}`);
  } finally {
    f.mark('release-a');
    f.mark('release-b');
    await stop(run.child);
    await run.output;
  }
});

test('Linux reserves three eighths of host memory until provider stop ends', async () => {
  const provider = {
    'container-gb': 4,
    start: 'touch scratch/provider',
    stop: `${command('stopping')}; touch scratch/stopped`,
  };
  const a = fixture({ a: task(command('a'), ['p']) }, { p: provider });
  const b = fixture({ b: task(command('b'), ['p']) }, { p: provider });
  share(a, b, '8');
  for (const f of [a, b]) Object.assign(f.env, { PROOF_CPUS: '8', PROOF_MEMORY_GB: '12' });
  const first = preloaded(a, linuxMemory);
  let second: ReturnType<typeof preloaded> | undefined;
  try {
    await until(() => a.has('a'));
    second = preloaded(b, linuxMemory);
    await until(() => Boolean(second?.text().includes('container memory: holding')));
    expect(second.text()).toContain('needs 4.0 of 6.0 GB');
    using db = new Database(join(a.env.PROOF_STATE_DIR, 'container-memory.db'));
    const held = () => db.query('SELECT gb FROM reservations WHERE held = 1').all();
    expect(held()).toEqual([{ gb: 4 }]);
    expect(b.has('provider')).toBe(false);
    a.mark('release-a');
    await until(() => a.has('stopping'));
    await Bun.sleep(300);
    expect(held()).toEqual([{ gb: 4 }]);
    expect(b.has('provider')).toBe(false);
    a.mark('release-stopping');
    await until(() => a.has('stopped') && b.has('b'));
    b.mark('release-b');
    b.mark('release-stopping');
    expect(await first.child.exited, first.text()).toBe(0);
    expect(await second.child.exited, second.text()).toBe(0);
    expect(held()).toEqual([]);
    expect(a.rows()).toMatchObject([
      { task: 'a', outcome: 'green' },
      { task: 'b', outcome: 'green' },
    ]);
  } catch (error) {
    throw new Error(
      `${error}; a=${a.has('a')}, stop=${a.has('stopping')}, b=${b.has('b')}; ${first.text()} ${second?.text()}`,
    );
  } finally {
    for (const f of [a, b]) {
      for (const id of ['a', 'b', 'stopping']) f.mark(`release-${id}`);
    }
    await stop(first.child);
    if (second) await stop(second.child);
    await first.output;
    await second?.output;
  }
});

for (const laned of [false, true])
  test(`Linux reserves shared providers once per instance; laned=${laned}`, async () => {
    const lane = laned ? 'slots' : undefined;
    const tasks = Object.fromEntries(
      ['a', 'b', 'c'].map((id) => [
        id,
        {
          ...task(command(id), ['p']),
          lane,
        },
      ]),
    );
    const f = fixture(
      tasks,
      {
        p: {
          lane,
          'container-gb': 2,
          start: 'echo start >> scratch/starts',
          stop: 'echo stop >> scratch/stops',
        } as Provider,
      },
      {},
      { slots: 2 },
    );
    Object.assign(f.env, { PROOF_CPUS: '8', PROOF_MEMORY_GB: '12' });
    const run = preloaded(f, linuxMemory, ['run', '--jobs', '2']);
    try {
      await until(() => f.has('a') && f.has('b'));
      using db = new Database(join(f.env.PROOF_STATE_DIR, 'container-memory.db'));
      const held = () => db.query('SELECT gb FROM reservations WHERE held = 1').all();
      expect(held()).toEqual([{ gb: laned ? 4 : 2 }]);
      expect(f.read('starts').trim().split('\n')).toHaveLength(laned ? 2 : 1);
      f.mark('release-a');
      await until(() => f.has('c'));
      expect(held()).toEqual([{ gb: laned ? 4 : 2 }]);
      expect(f.read('starts').trim().split('\n')).toHaveLength(laned ? 2 : 1);
      f.mark('release-b');
      f.mark('release-c');
      expect(await run.child.exited, run.text()).toBe(0);
      expect(f.read('stops').trim().split('\n')).toHaveLength(laned ? 2 : 1);
      expect(held()).toEqual([]);
      expect(f.rows().map((row) => row.outcome)).toEqual(['green', 'green', 'green']);
    } catch (error) {
      throw new Error(
        `${error}; starts=${f.has('starts') ? f.read('starts') : 'none'}; ${run.text()}`,
      );
    } finally {
      for (const id of ['a', 'b', 'c']) f.mark(`release-${id}`);
      await stop(run.child);
      await run.output;
    }
  });
