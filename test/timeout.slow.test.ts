import { expect, test } from 'bun:test';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import {
  alive,
  family,
  fixture,
  killGroup,
  preloaded,
  processTable,
  spawn,
  stop,
  task,
  until,
  wait,
} from './support/jobs';
import { withoutResources } from './support/repo';

const escapedFiles = {
  'escape.ts': `
    const child = Bun.spawn([process.execPath, 'linger.ts'], {
      detached: true, stdio: ['ignore', 'ignore', 'ignore'],
    });
    child.unref();
    while (!(await Bun.file('scratch/escaped').exists())) await Bun.sleep(10);
  `,
  'linger.ts': `
    await Bun.write('scratch/escaped', String(process.pid));
    setInterval(() => {}, 1000);
  `,
};
const launchEscaped = `'${process.execPath}' escape.ts`;
function killEscaped(f: ReturnType<typeof fixture>) {
  if (f.has('escaped')) killGroup(Number(f.read('escaped')));
}

for (const budget of [true, false]) {
  test(`escaped task child dies after ${budget ? 'budget' : 'green exit'}`, async () => {
    const f = fixture(
      {
        escaped: {
          ...task(`${launchEscaped}; ${budget ? wait('never') : 'true'}`),
          inputs: ['input', '*.ts'],
          ...(budget ? { timeout: 1 } : {}),
        },
      },
      {},
      escapedFiles,
    );
    const { child, output } = spawn(f);
    try {
      await until(() => child.exitCode !== null);
      expect(await child.exited).toBe(budget ? 1 : 0);
      expect(alive(Number(f.read('escaped')))).toBe(false);
      expect((await output)[0]).toContain('killed 1 processes left by escaped');
      expect(f.rows()).toMatchObject([{ outcome: budget ? 'red' : 'green' }]);
    } finally {
      await stop(child).finally(() => killEscaped(f));
    }
  });
}

test('provider detached child survives until stop', async () => {
  const f = fixture(
    { observe: task('kill -0 $(cat scratch/escaped)', ['stack']) },
    {
      stack: {
        start: launchEscaped,
        stop: 'kill -0 $(cat scratch/escaped) && kill -KILL $(cat scratch/escaped)',
      },
    },
    escapedFiles,
  );
  const { child, output } = spawn(f);
  try {
    await until(() => child.exitCode !== null);
    expect(await child.exited).toBe(0);
    await until(() => !alive(Number(f.read('escaped'))));
    expect((await output)[0]).not.toContain('processes left by');
  } finally {
    await stop(child).finally(() => killEscaped(f));
  }
});

test('budgets kill entire groups as red without cancelling other tasks', async () => {
  const f = fixture({
    over: {
      ...task(
        `echo $$ > scratch/leader; trap '' TERM; sh -c 'trap "" TERM; touch scratch/ready; while :; do sleep 1; done' & echo $! > scratch/child; wait`,
      ),
      timeout: 1,
    },
    untimed: task(wait('release')),
    within: { ...task('true'), timeout: 2147483 },
    failing: { ...task('false'), timeout: 2147483 },
  });
  const { child, output } = spawn(f, '--jobs', '2');
  try {
    await until(() => f.has('ready') && f.has('child'));
    await until(() => !alive(Number(f.read('leader'))) && !alive(Number(f.read('child'))));
    f.mark('release');
    await until(() => child.exitCode !== null);
    expect(await child.exited).toBe(1);
    const [out, err] = await output;
    expect(err).toBe('');
    expect(out.match(/killed at budget/g)).toHaveLength(1);
    const load = withoutResources(out).match(
      /red over; killed at budget after 1 seconds; (host load \d+\.\d -> \d+\.\d on \d+ CPUs); log: (.*)\n/,
    );
    expect(load, out).not.toBeNull();
    const retained = readFileSync(load?.[2] as string, 'utf8');
    expect(retained, out).toBe(`killed at budget after 1 seconds\n${load?.[1]}\n`);
    expect(out).toMatch(
      /^progress: [12]\/4 done; green [01], red 1, incomplete 0, proven 0, unreached 0; task over$/m,
    );
    expect(out).toContain('progress: 4/4 done;');
    expect(out).toEndWith('summary: green 2, red 2, incomplete 0, proven 0, unreached 0\n');
    expect(f.rows().sort((a, b) => a.task.localeCompare(b.task))).toMatchObject([
      { task: 'failing', outcome: 'red' },
      { task: 'over', outcome: 'red' },
      { task: 'untimed', outcome: 'green' },
      { task: 'within', outcome: 'green' },
    ]);
    expect(
      (f.rows().find((r) => r.task === 'over') as unknown as { seconds: number }).seconds,
    ).toBeGreaterThanOrEqual(1);
    expect(readdirSync(f.env.TMPDIR)).toEqual([]);
  } finally {
    killEscaped(f);
    if (f.has('leader')) killGroup(Number(f.read('leader')));
    await stop(child).finally(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
    });
  }
});

for (const budget of ['timeout', 'memory']) {
  test(`interrupt retains the ${budget} cap and records incomplete`, async () => {
    const f = fixture(
      {
        active: {
          ...task(
            `${launchEscaped}; echo $$ > scratch/leader; trap 'touch scratch/received; ${wait('release')}; touch scratch/finished; exit 0' INT; touch scratch/ready; while :; do sleep 0.01; done`,
          ),
          inputs: ['input', '*.ts'],
          ...(budget === 'timeout' ? { timeout: 7 } : { 'max-gb': 1 }),
        },
        queued: task('touch scratch/queued'),
      },
      {},
      escapedFiles,
    );
    const steps = `${f.directory()}/steps`;
    writeFileSync(steps, '');
    f.env.FAST_CLOCK_TIMEOUT_MS = '7000';
    f.env.FAST_CLOCK_STEPS = steps;
    const { child, output, text } = preloaded(
      f,
      `
    await import(${JSON.stringify(new URL('./support/fast-clock.ts', import.meta.url).pathname)});
    import { mock } from 'bun:test';
    import { existsSync, readFileSync, appendFileSync } from 'node:fs';
    const path = ${JSON.stringify(processTable)};
    const real = { ...(await import(path)) };
    mock.module(path, () => ({ ...real, memoryRows() {
      const rows = real.memoryRows();
      if (!existsSync('scratch/received')) return rows;
      const pid = Number(readFileSync('scratch/leader', 'utf8'));
      appendFileSync('scratch/sampled', '\\n');
      return rows.map(row => row.pid === pid ? { ...row, bytes: 2 ** 31 } : row);
    } }));
  `,
      ['run', '--jobs', '1'],
    );
    try {
      await until(() => f.has('ready'));
      child.kill('SIGINT');
      await until(() => f.has('received'));
      if (budget === 'timeout') {
        await until(() => existsSync(`${steps}.armed`));
        appendFileSync(steps, '\n');
      }
      await until(() => child.exitCode !== null);
      expect(await child.exited).toBe(130);
      expect(alive(Number(f.read('escaped')))).toBe(false);
      expect((await output)[0]).toContain('killed 1 processes left by active');
      expect(f.has('finished')).toBe(false);
      expect(alive(Number(f.read('leader')))).toBe(false);
      expect(f.rows('proofs')).toEqual([]);
      expect(f.has('queued')).toBe(false);
      expect(f.rows()).toMatchObject([{ task: 'active', outcome: 'incomplete' }]);
      expect((await output).join('')).not.toContain('killed at budget');
      expect((await output).join('')).not.toContain('GB cap');
      const log = (await output)[0].match(/incomplete active;.*; log: (.*)\n/);
      expect(log, text()).not.toBeNull();
      const retained = readFileSync(log?.[1] as string, 'utf8');
      expect(retained).not.toContain('killed at budget');
      expect(retained).not.toContain('GB cap');
      expect(readdirSync(f.env.TMPDIR)).toEqual([]);
    } catch (error) {
      throw new Error(`${error}\n${text()}\n${family(child.pid)}`);
    } finally {
      killEscaped(f);
      if (f.has('leader')) killGroup(Number(f.read('leader')));
      await stop(child).finally(() => {
        if (child.exitCode === null) child.kill('SIGKILL');
      });
    }
  });
}

test('tasks finish and record with a hanging ps on PATH', async () => {
  const f = fixture({ a: task('sleep 1.5') });
  const bin = f.directory();
  writeFileSync(
    `${bin}/ps`,
    `#!/bin/sh
 echo $$ > '${f.repo.path}/scratch/ps'
 exec /bin/sleep 600
`,
  );
  chmodSync(`${bin}/ps`, 0o755);
  const child = f.repo.spawnCli(['run'], { ...f.env, PATH: `${bin}:${process.env.PATH}` });
  const output = Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  try {
    await until(() => child.exitCode !== null);
    expect(await child.exited).toBe(0);
    expect((await output)[0]).toMatch(/green a; proof published; peak \d+\.\d GB/);
    expect(f.rows()).toMatchObject([{ outcome: 'green' }]);
    expect(f.has('ps')).toBe(false);
  } finally {
    if (f.has('ps')) process.kill(Number(f.read('ps')), 'SIGKILL');
    await stop(child);
  }
}, 20000);
