import { expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  alive,
  family,
  fixture,
  killGroup,
  preloaded,
  spawn,
  stop,
  task,
  until,
  wait,
} from './support/jobs';

test('memory cap kills the leader and escaped child while a sibling finishes', async () => {
  const f = fixture(
    {
      over: {
        ...task(`'${process.execPath}' hold.ts`),
        inputs: ['input', '*.ts'],
        ...{ 'max-gb': 1 },
      },
      sibling: task(wait('release')),
    },
    {},
    {
      'hold.ts': `
      const b = Buffer.alloc(700 * 1024 * 1024, 1);
      await Bun.write('scratch/' + (process.argv[2] || 'leader'), String(process.pid));
      if (!process.argv[2]) Bun.spawn([process.execPath, 'hold.ts', 'escaped'], {
        detached: true, stdio: ['ignore', 'ignore', 'ignore'],
      });
      setInterval(() => { if (b[0] !== 1) process.exit(3); }, 100);
      setTimeout(() => process.exit(2), 15000);
    `,
    },
  );
  const { child, output } = spawn(f, '--jobs', '2');
  try {
    await until(() => f.has('leader') && f.has('escaped'));
    try {
      await until(() => !alive(Number(f.read('leader'))) && !alive(Number(f.read('escaped'))));
    } catch (error) {
      // Seen once in 28 runs on a busy Mac, cause unknown: say what the sampler could see.
      const { memoryRows } = await import('../src/process-table');
      const pids = [f.read('leader'), f.read('escaped')].map(Number);
      const rows = JSON.stringify(memoryRows().filter((row) => pids.includes(row.pid)));
      throw new Error(`${(error as Error).message}; ${rows}; ${family(child.pid)}`);
    }
    f.mark('release');
    await until(() => child.exitCode !== null);
    expect(await child.exited).toBe(1);
    const [out, err] = await output;
    expect(err).toBe('');
    expect(out).toContain('killed 1 processes left by over');
    expect(out).toMatch(/red over; killed at 1 GB cap; peak \d+\.\d GB/);
    expect(out).toMatch(/green sibling; proof published; peak \d+\.\d GB/);
    expect(
      f
        .rows()
        .map((r) => [r.task, r.outcome])
        .sort(),
    ).toEqual([
      ['over', 'red'],
      ['sibling', 'green'],
    ]);
  } finally {
    f.mark('release');
    for (const name of ['leader', 'escaped']) if (f.has(name)) killGroup(Number(f.read(name)));
    await stop(child);
  }
}, 20000);

for (const [operation, args] of [
  ['proc_pidinfo', ['run']],
  ['sysctl', ['run']],
  ['sysctl', ['run', '--jobs', '1']],
  ['proc_listallpids', ['run']],
] as const) {
  test.skipIf(process.platform !== 'darwin')(
    `failed native ${operation} ${args.join(' ')} aborts loudly without publishing green`,
    async () => {
      const sampling = operation === 'proc_pidinfo';
      const f = fixture({
        a: task(`echo $$ > scratch/leader; ${sampling ? wait('release') : 'true'}`),
      });
      const { child, output } = preloaded(
        f,
        `
      import { mock } from 'bun:test';
      const real = { ...(await import('bun:ffi')) };
      mock.module('bun:ffi', () => ({ ...real, dlopen(...args) {
        const library = real.dlopen(...args);
        const symbols = { ...library.symbols };
        if (symbols.proc_pidinfo && ${sampling}) symbols.proc_pidinfo = () => 1;
        if (symbols.sysctl && ${operation === 'sysctl'}) {
          const original = symbols.sysctl;
          symbols.sysctl = (...args) => {
            // argc 1, executable, argv[0], no environment: what macOS returns when it hides one.
            if (args[1] === 3) {
              args[2].set([1, 0, 0, 0, 120, 0, 120, 0]);
              args[3][0] = 8n;
              return 0;
            }
            return original(...args);
          };
        }
        if (symbols.proc_listallpids && ${operation === 'proc_listallpids'})
          symbols.proc_listallpids = () => 0;
        return { ...library, symbols };
      } }));
    `,
        [...args],
      );
      try {
        await until(() => child.exitCode !== null);
        expect(await child.exited).toBe(2);
        const [out, err] = await output;
        expect(err).toContain('native process table');
        expect(err).toContain(operation);
        expect(out).not.toContain('green a;');
        expect(f.rows().some((row) => row.outcome === 'green')).toBe(false);
        expect(alive(Number(f.read('leader')))).toBe(false);
      } finally {
        f.mark('release');
        if (child.exitCode === null) child.kill('SIGKILL');
        await child.exited;
        await output;
        if (f.has('leader')) killGroup(Number(f.read('leader')));
      }
    },
    20000,
  );
}

test('unsupported platform refuses before any task starts', async () => {
  const f = fixture({ a: task('echo started > scratch/started') });
  const { child, output } = preloaded(
    f,
    "Object.defineProperty(process, 'platform', { value: 'freebsd' });",
    ['run', '--jobs', '1'],
  );
  try {
    await until(() => child.exitCode !== null);
    expect(await child.exited).toBe(2);
    const [out, err] = await output;
    expect(f.has('started')).toBe(false);
    expect(err).toContain('native process table');
    expect(err).toContain('freebsd');
    expect(err).toContain('macOS');
    expect(out).not.toContain('green a;');
    expect(f.rows().some((row) => row.outcome === 'green')).toBe(false);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    await child.exited;
    await output;
  }
}, 20000);

test('native memory agrees with ps and footprint for a stable task tree', async () => {
  const f = fixture(
    { a: { ...task(`'${process.execPath}' hold.ts`), inputs: ['input', '*.ts'] } },
    {},
    {
      'hold.ts': `
      const allocation = Buffer.alloc(16 * 1024 * 1024, 1);
      // Resident, but not this process's own memory: only resident size counts these pages.
      const mapped = Bun.mmap('scratch/pages');
      let sum = 0;
      for (let i = 0; i < mapped.length; i += 4096) sum += mapped[i];
      if (!process.argv[2]) Bun.spawn([process.execPath, 'hold.ts', 'child']);
      await Bun.write('scratch/' + (process.argv[2] || 'leader'), String(process.pid));
      setInterval(() => { if (allocation[0] !== 1 || mapped[0] !== 1 || !sum) process.exit(3); }, 1000);
    `,
    },
  );
  writeFileSync(join(f.repo.path, 'scratch/pages'), Buffer.alloc(64 * 1024 * 1024, 1));
  const { child } = spawn(f);
  try {
    await until(() => f.has('leader') && f.has('child'));
    const pids = ['leader', 'child'].map((name) => Number(f.read(name)));
    const { memoryRows } = await import('../src/process-table');
    const native = memoryRows().filter((row) => pids.includes(row.pid));
    const ps = Bun.spawnSync(['/bin/ps', '-p', pids.join(','), '-o', 'pid=,ppid=,pgid=,rss=']);
    expect(ps.exitCode).toBe(0);
    const rows = ps.stdout
      .toString()
      .trim()
      .split('\n')
      .map((line) => line.trim().split(/\s+/).map(Number));
    expect(native).toHaveLength(2);
    expect(rows).toHaveLength(2);
    const footprint = (pid: number) => {
      const result = Bun.spawnSync(['/usr/bin/footprint', '-f', 'bytes', '-p', String(pid)]);
      const bytes = result.stdout.toString().match(/phys_footprint: (\d+) B/)?.[1];
      if (!bytes) throw new Error(`footprint: ${result.stdout}${result.stderr}`);
      return Number(bytes);
    };
    for (const [pid, parent, group, rss] of rows) {
      const row = native.find((row) => row.pid === pid);
      expect(row).toMatchObject({ pid, parent, group });
      if (!row) throw new Error(`native process table omitted task pid ${pid}`);
      expect(row.bytes).toBeGreaterThan(0);
      const expected =
        process.platform === 'darwin' ? footprint(pid as number) : (rss as number) * 1024;
      // A steady Bun runtime can still move its memory between the two snapshots.
      expect(Math.abs(row.bytes - expected)).toBeLessThan(8 * 1024 * 1024);
    }
  } finally {
    await stop(child);
  }
}, 20000);
