import { expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  alive,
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
      // Report first: the cap can kill both as soon as the second allocates.
      await Bun.write('scratch/' + (process.argv[2] || 'leader'), String(process.pid));
      const b = Buffer.alloc(700 * 1024 * 1024, 1);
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
    await until(() => !alive(Number(f.read('leader'))) && !alive(Number(f.read('escaped'))));
    f.mark('release');
    await until(() => child.exitCode !== null);
    expect(await child.exited).toBe(1);
    const [out, err] = await output;
    expect(err).toBe('');
    expect(out).toContain('killed 1 processes left by over');
    expect(out).toMatch(/red over; killed at 1 GB cap; peak \d+\.\d GB/);
    const load = out.match(/red over;.*; (host load \d+\.\d -> \d+\.\d on \d+ CPUs); log: (.*)\n/);
    expect(load, out).not.toBeNull();
    const retained = readFileSync(load?.[2] as string, 'utf8');
    expect(retained, out).toEndWith(`killed at 1 GB cap\n${load?.[1]}\n`);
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
      const mapped = Bun.mmap('scratch/pages');
      let sum = 0;
      for (let i = 0; i < mapped.length; i += 4096) sum += mapped[i];
      const children = !process.argv[2] ? [1, 2, 3].map(n =>
        Bun.spawn([process.execPath, 'hold.ts', 'child' + n])) : [];
      await Bun.write('scratch/' + (process.argv[2] || 'leader'), String(process.pid));
      while (!(await Bun.file('scratch/release').exists())) {
        if (allocation[0] !== 1 || mapped[0] !== 1 || !sum) process.exit(3);
        await Bun.sleep(10);
      }
      await Promise.all(children.map(child => child.exited));
    `,
    },
  );
  writeFileSync(join(f.repo.path, 'scratch/pages'), Buffer.alloc(64 * 1024 * 1024, 1));
  const { child, output, text } = preloaded(
    f,
    `
    import { mock } from 'bun:test';
    import { appendFileSync, existsSync, readFileSync } from 'node:fs';
    const path = ${JSON.stringify(new URL('../src/process-table.ts', import.meta.url).pathname)};
    const real = { ...(await import(path)) };
    mock.module(path, () => ({ ...real, memoryRows() {
      const start = performance.now();
      return real.memoryRows().map(row => {
        const names = ['leader', 'child1', 'child2', 'child3'];
        const root = ${JSON.stringify(`${f.repo.path}/scratch/`)};
        if (!names.every(name => existsSync(root + name)) ||
            !names.some(name => Number(readFileSync(root + name, 'utf8')) === row.pid)) return row;
        const descriptor = Object.getOwnPropertyDescriptor(row, 'bytes');
        return { pid: row.pid, parent: row.parent, group: row.group, get bytes() {
          const bytes = descriptor.get ? descriptor.get.call(row) : descriptor.value;
          appendFileSync(root + 'samples', JSON.stringify({ pid: row.pid, ms: performance.now() - start }) + '\\n');
          return bytes;
        } };
      });
    } }));
  `,
  );
  try {
    const names = ['leader', 'child1', 'child2', 'child3'];
    await until(() => names.every((name) => f.has(name)));
    const pids = names.map((name) => Number(f.read(name)));
    await until(() => {
      if (child.exitCode !== null) throw new Error(text());
      return f.has('samples') && pids.every((pid) => f.read('samples').includes(`"pid":${pid},`));
    });
    const { memoryRows } = await import('../src/process-table');
    const native = memoryRows().filter((row) => pids.includes(row.pid));
    const ps = Bun.spawnSync(['/bin/ps', '-p', pids.join(','), '-o', 'pid=,ppid=,pgid=,rss=']);
    expect(ps.exitCode).toBe(0);
    const rows = ps.stdout
      .toString()
      .trim()
      .split('\n')
      .map((line) => line.trim().split(/\s+/).map(Number));
    expect(native).toHaveLength(4);
    expect(rows).toHaveLength(4);
    const footprint = (pid: number) => {
      const result = Bun.spawnSync(['/usr/bin/footprint', '-f', 'bytes', '-p', String(pid)]);
      const bytes = result.stdout.toString().match(/phys_footprint: (\d+) B/)?.[1];
      if (!bytes) throw new Error(`footprint: ${result.stdout}${result.stderr}`);
      return Number(bytes);
    };
    const proportional = (rollup: string) => {
      return ['Pss', 'SwapPss'].reduce(
        (sum, field) =>
          sum + Number(rollup.match(new RegExp(`^${field}:\\s+(\\d+) kB$`, 'm'))?.[1]) * 1024,
        0,
      );
    };
    for (const [pid, parent, group] of rows) {
      const row = native.find((row) => row.pid === pid);
      expect(row).toMatchObject({ pid, parent, group });
      if (!row) throw new Error(`native process table omitted task pid ${pid}`);
      expect(row.bytes).toBeGreaterThan(0);
      // A steady Bun runtime can still move memory between snapshots.
      if (process.platform === 'darwin')
        expect(Math.abs(row.bytes - footprint(pid as number))).toBeLessThan(8 * 1024 * 1024);
    }
    const rollups =
      process.platform === 'linux'
        ? pids.map((pid) => readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8'))
        : [];
    const expected = rollups.reduce((sum, rollup) => sum + proportional(rollup), 0);
    f.mark('release');
    await until(() => child.exitCode !== null);
    const [out, err] = await output;
    expect(await child.exited, err + out).toBe(0);
    if (process.platform === 'linux') {
      const peak = Number((f.rows() as unknown as { peak_gb: number }[])[0]?.peak_gb) * 2 ** 30;
      const rss = rows.reduce((sum, row) => sum + Number(row[3]) * 1024, 0);
      const detail = JSON.stringify({
        pids,
        rows,
        rollups,
        expected,
        peak,
        samples: f.read('samples'),
        out,
        err,
      });
      expect(peak, detail).toBeGreaterThan(
        Number(rows.find((row) => row[0] === pids[0])?.[3]) * 1024,
      );
      expect(Math.abs(peak - expected), detail).toBeLessThan(32 * 1024 * 1024);
      expect(peak, detail).toBeLessThan(rss - 64 * 1024 * 1024);
      console.log(`Linux task sample (4 mappers): ${f.read('samples')}`);
    }
  } finally {
    f.mark('release');
    await stop(child);
  }
}, 20000);
