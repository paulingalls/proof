import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { alive, fixture, killGroup, preloaded, task, until, wait } from './support/jobs';

for (const args of [[], ['--jobs', '1']])
  test.skipIf(process.platform !== 'linux')(
    `Linux summaries and reuse: ${args.join(' ') || 'default jobs'}`,
    () => {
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
    },
  );

test.skipIf(process.platform !== 'linux')(
  'unreadable own environment aborts after task without green',
  async () => {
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
  },
);

test.skipIf(process.platform !== 'linux')(
  'proc exit races, protected environments and command delimiters allow execution',
  async () => {
    const f = fixture({ a: task(`echo yes > scratch/started; ${wait('sampled')}`) });
    const { child, output } = preloaded(
      f,
      `
    import { mock } from 'bun:test';
    const real = { ...(await import('node:fs')) };
    mock.module('node:fs', () => ({ ...real,
      readdirSync(path, ...args) {
        const entries = real.readdirSync(path, ...args);
        return path === '/proc' ? [...entries, '2147483644', '2147483645', '2147483646', '2147483647'] : entries;
      },
      readFileSync(path, ...args) {
        if (path === '/proc/2147483644/stat') return '2147483644 (exiting) X 0 -1';
        if (path === '/proc/2147483645/stat') return '2147483645 (zombie) Z 0 -1';
        if (/^\\/proc\\/214748364[45]\\/status$/.test(path))
          throw new Error('exiting process reached memory accounting');
        if (/^\\/proc\\/\\d+\\/status$/.test(path))
          real.writeFileSync(${JSON.stringify(`${f.repo.path}/scratch/sampled`)}, 'yes');
        if (path === '/proc/2147483646/environ')
          throw Object.assign(new Error('protected'), { code: 'EACCES' });
        if (path.startsWith('/proc/2147483647/'))
          throw Object.assign(new Error('exited'), { code: 'ENOENT' });
        if (path === '/proc/2147483646/stat') return '2147483646 (kernel) Z 0 1';
        if (path === '/proc/2147483646/status') return 'Name: kernel\\n';
        const value = real.readFileSync(path, ...args);
        if (/^\\/proc\\/\\d+\\/stat$/.test(path))
          return value.replace(/\\(.*\\)/, '(a command ) with ( spaces)');
        return value;
      },
    }));
  `,
    );
    const code = await child.exited;
    const [out, err] = await output;
    expect(code, err + out).toBe(0);
    expect(err).toBe('');
    expect(f.has('started')).toBe(true);
    expect(out).toContain('green a; proof published; peak');
    expect(f.rows()).toMatchObject([{ outcome: 'green' }]);
  },
);

test.skipIf(process.platform !== 'linux')(
  'malformed process stat aborts with its cause in the incomplete line and kept log',
  async () => {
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
  },
);

test.skipIf(process.platform !== 'linux')(
  'tasks run one at a time while the kernel reports no memory to spare',
  async () => {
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
  },
);

test.skipIf(process.platform !== 'linux')(
  'a task’s own containers count in the host’s memory',
  async () => {
    const step = 'echo start >> scratch/steps; sleep 0.5; echo end >> scratch/steps';
    const own = { ...task(step), 'container-gb': 3 };
    const f = fixture({ a: own, b: own });
    const child = f.repo.spawnCli(['run', '--jobs', '2'], {
      ...f.env,
      PROOF_CPUS: '8',
      PROOF_MEMORY_GB: '5',
    });
    const out = await new Response(child.stdout).text();
    expect(await child.exited, out).toBe(0);
    expect(f.read('steps').trim().split('\n')).toEqual(['start', 'end', 'start', 'end']);
    expect(out).toContain('; needs 3.0 GB with 3.0 of 5.0 GB claimed');
  },
);
