import { expect, test } from 'bun:test';
import { alive, fixture, killGroup, spawn, stop, task, until, wait } from './support/jobs';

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
    await until(() => !alive(Number(f.read('leader'))) && !alive(Number(f.read('escaped'))));
    f.mark('release');
    await until(() => child.exitCode !== null);
    expect(await child.exited).toBe(1);
    const [out, err] = await output;
    expect(err).toBe('');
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

test('failed memory sampling aborts loudly and cleans active tasks', async () => {
  const f = fixture({ a: task(`echo $$ > scratch/leader; ${wait('release')}; true`) });
  const bin = f.directory();
  await Bun.write(
    `${bin}/ps`,
    '#!/bin/sh\nif [ "$1" = "-axo" ]; then exit 7; fi\nexec /bin/ps "$@"\n',
  );
  const { chmodSync } = await import('node:fs');
  chmodSync(`${bin}/ps`, 0o755);
  const child = f.repo.spawnCli(['run'], { ...f.env, PATH: `${bin}:${process.env.PATH}` });
  const output = Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  try {
    await until(() => f.has('leader'));
    await until(() => child.exitCode !== null);
    expect(await child.exited).toBe(2);
    const [out, err] = await output;
    expect(err).toContain('task-memory sampler: ps exited 7');
    expect(out).not.toContain('green a;');
    expect(f.rows().some((row) => row.outcome === 'green')).toBe(false);
    expect(alive(Number(f.read('leader')))).toBe(false);
  } finally {
    f.mark('release');
    await stop(child);
    if (f.has('leader')) killGroup(Number(f.read('leader')));
  }
}, 20000);
