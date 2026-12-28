import { afterEach, expect, test } from 'bun:test';
import { chmodSync, cpSync, existsSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { signalProcess } from '../src/process-signal';
import { Repo } from './support/repo';

const repos: Repo[] = [];
const children: ReturnType<typeof Bun.spawn>[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) {
    child.kill('SIGKILL');
    await child.exited;
  }
  for (const repo of repos.splice(0)) {
    const pids = join(repo.path, '.git/host-pids');
    if (existsSync(pids))
      for (const pid of readFileSync(pids, 'utf8').trim().split('\n'))
        signalProcess(Number(pid), 'SIGKILL');
    repo.close();
  }
});
function repo() {
  const r = new Repo();
  repos.push(r);
  r.commit({ input: 'bytes' });
  return r;
}
const recordPid = `require('node:fs').appendFileSync('.git/host-pids', process.pid + '\\n');`;
const cli = new URL('../src/cli.ts', import.meta.url).pathname;
async function until(check: () => boolean, diagnostic = () => '') {
  const deadline = Date.now() + 8000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`host deadline: ${diagnostic()}`);
    await Bun.sleep(10);
  }
}
function worker(r: Repo, source: string) {
  r.write(
    'node_modules/.bin/proof',
    `#!${process.execPath} --no-env-file\n${recordPid}\n${source}`,
  );
  chmodSync(join(r.path, 'node_modules/.bin/proof'), 0o755);
}
function config(r: Repo, workers: unknown) {
  r.write('.git/config-home/proof/host.yaml', JSON.stringify({ workers }));
  return { XDG_CONFIG_HOME: join(r.path, '.git/config-home'), INHERITED: 'host' };
}
function start(r: Repo, env: Record<string, string>, command = cli, preload?: string) {
  const child = Bun.spawn(
    [
      process.execPath,
      '--no-env-file',
      ...(preload ? ['--preload', preload] : []),
      command,
      'host',
    ],
    { cwd: join(r.path, '.git'), env: r.cliEnv(env), stdout: 'pipe', stderr: 'pipe' },
  );
  children.push(child);
  const text = { out: '', err: '' };
  async function collect(stream: ReadableStream<Uint8Array>, field: 'out' | 'err') {
    const decoder = new TextDecoder();
    for await (const part of stream) text[field] += decoder.decode(part, { stream: true });
    text[field] += decoder.decode();
  }
  const done = Promise.all([
    collect(child.stdout, 'out'),
    collect(child.stderr, 'err'),
    child.exited,
  ]);
  return { child, text, done };
}
function clocked(clock: string) {
  const runtime = repo();
  cpSync(new URL('../src', import.meta.url), join(runtime.path, 'src'), { recursive: true });
  cpSync(new URL('../package.json', import.meta.url), join(runtime.path, 'package.json'));
  runtime.write('clock.ts', clock);
  return runtime;
}
const idle = `console.log('ready ' + process.pid); setInterval(() => {}, 1000);`;

test('launches each installed worker in its clone, inherits env and labels complete lines', async () => {
  const a = repo();
  const b = repo();
  for (const [r, name] of [
    [a, 'alpha'],
    [b, 'beta'],
  ] as const)
    worker(
      r,
      `
      console.log(JSON.stringify([${JSON.stringify(name)}, process.cwd(), process.argv.slice(2),
        process.env.INHERITED, process.env.VALUE, process.env.PROOF_HOST_PID]));
      process.stdout.write('frag');
      setTimeout(() => { process.stdout.write('ment\n雪\nlast'); process.stderr.write('err\ntail'); }, 20);
      process.on('SIGTERM', () => process.exit(0));
      setInterval(() => {}, 1000);
    `
        .replace("'ment\n雪\nlast'", "'ment\\n雪\\nlast'")
        .replace("'err\ntail'", "'err\\ntail'"),
    );
  const f = start(
    a,
    config(a, {
      alpha: { path: a.path, env: { VALUE: '' } },
      beta: { path: b.path, fresh: true, env: { VALUE: 'beta' } },
    }),
  );
  await until(
    () =>
      ['alpha', 'beta'].every(
        (name) => f.text.out.includes(`[${name}] 雪`) && f.text.err.includes(`[${name}] err`),
      ),
    () => JSON.stringify(f.text),
  );
  f.child.kill('SIGTERM');
  await f.done;
  expect(f.child.exitCode).toBe(143);
  for (const [r, name, value, args] of [
    [a, 'alpha', '', ['work']],
    [b, 'beta', 'beta', ['work', '--fresh']],
  ] as const) {
    expect(f.text.out).toContain(
      `[${name}] ${JSON.stringify([name, realpathSync(r.path), args, 'host', value, String(f.child.pid)])}`,
    );
    for (const line of ['fragment', '雪', 'last'])
      expect(f.text.out).toContain(`[${name}] ${line}\n`);
    for (const line of ['err', 'tail']) expect(f.text.err).toContain(`[${name}] ${line}\n`);
  }
  for (const line of (f.text.out + f.text.err).trim().split('\n'))
    expect(line).toMatch(/^\[(alpha|beta)\] /);
});

test('validates the entire file before starting any worker', () => {
  const a = repo();
  const b = repo();
  worker(a, `require('node:fs').writeFileSync('started', 'yes');`);
  worker(b, idle);
  const env = config(a, {});
  const path = '.git/config-home/proof/host.yaml';
  const valid = { path: a.path };
  const bad: [unknown, string][] = [
    [[], 'mapping'],
    [{ workers: {}, extra: true }, 'extra'],
    [{ workers: [] }, 'mapping'],
    [{ workers: { bad: null } }, 'bad'],
    [{ workers: { good: valid, bad: { path: 'relative' } } }, 'absolute'],
    [{ workers: { good: valid, bad: { path: join(b.path, 'node_modules') } } }, 'checkout'],
    [{ workers: { good: valid, bad: { path: b.path, extra: 1 } } }, 'extra'],
    [{ workers: { good: valid, bad: { path: b.path, env: { KEY: 2 } } } }, 'string'],
    [{ workers: { good: valid, bad: { path: b.path, env: [] } } }, 'mapping'],
    [{ workers: { good: valid, bad: { path: b.path, fresh: 'yes' } } }, 'fresh'],
    [{ workers: { good: valid, bad: { path: b.path, env: { 'BAD=KEY': '' } } } }, 'name'],
    [{ workers: { good: valid, bad: { path: b.path, quiet: '06:15-08:15' } } }, 'quiet'],
    [{ workers: { good: valid, bad: { path: b.path, quiet: ['6:15-24:00'] } } }, 'quiet'],
    [{ workers: { good: valid, bad: { path: b.path, quiet: ['06:15-06:15'] } } }, 'quiet'],
  ];
  for (const [value, reason] of bad) {
    a.write(path, JSON.stringify(value));
    const result = a.cli(['host'], env, join(a.path, '.git'));
    expect(result.code, result.err).toBe(2);
    expect(result.err).toContain('host.yaml');
    expect(result.err).toContain(reason);
    expect(existsSync(join(a.path, 'started'))).toBe(false);
  }
  for (const [text, reason] of [
    ['workers: [', 'YAML'],
    ['workers:\n  bad: {}\n  bad: {}', 'duplicate'],
  ]) {
    a.write(path, text as string);
    expect(a.cli(['host'], env).err).toContain(reason as string);
  }
  a.write(path, JSON.stringify({ workers: { good: valid, bad: { path: b.path } } }));
  b.write('.env', 'synthetic');
  expect(a.cli(['host'], env).err).toContain('bad: .env');
  expect(existsSync(join(a.path, 'started'))).toBe(false);
  b.write('.env', '');
  rmSync(join(b.path, 'node_modules/.bin/proof'));
  expect(a.cli(['host'], env).err).toContain('bad:');
  expect(a.cli(['host'], env).err).toContain('installed proof');
  rmSync(join(a.path, path));
  expect(a.cli(['host'], env).err).toContain('host.yaml');
  expect(a.cli(['host', '--bad'], env).err).toContain('usage: proof host');
});

for (const signal of ['SIGINT', 'SIGTERM'] as const)
  test(`waits for cleanup on ${signal} and a second signal, cancels restart waits`, async () => {
    const a = repo();
    const b = repo();
    worker(a, `console.log('exit'); process.exit(7);`);
    worker(
      b,
      `${idle}
      process.on('SIGTERM', () => {
        console.log('stopping'); setTimeout(() => { console.log('clean'); process.exit(0); }, 250);
      });`,
    );
    const runtime = clocked(`
      const timer = globalThis.setTimeout;
      globalThis.setTimeout = ((fn, ms, ...args) => timer(fn, ms < 8000 ? ms / 100 : ms, ...args));
    `);
    const f = start(
      a,
      config(a, { a: { path: a.path }, b: { path: b.path } }),
      join(runtime.path, 'src/cli.ts'),
      join(runtime.path, 'clock.ts'),
    );
    await until(
      () => f.text.out.includes('ready') && f.text.err.includes('restart in 8 seconds'),
      () => JSON.stringify(f.text),
    );
    const stopped = performance.now();
    f.child.kill(signal);
    await until(() => f.text.out.includes('stopping'));
    f.child.kill(signal === 'SIGINT' ? 'SIGTERM' : 'SIGINT');
    expect(f.child.exitCode).toBeNull();
    await f.done;
    expect(f.child.exitCode).toBe(signal === 'SIGINT' ? 130 : 143);
    expect(f.text.out).toContain('[b] clean');
    expect(f.text.out.match(/\[a\] exit/g)).toHaveLength(4);
    expect(performance.now() - stopped).toBeLessThan(5000);
  });

test('restarts independently with capped backoff, runs a replaced install, resets after a long run', async () => {
  const a = repo();
  const b = repo();
  const runtime = clocked(`
    const timer = globalThis.setTimeout;
    globalThis.setTimeout = ((fn, ms, ...args) => timer(fn, Number(ms) / 100, ...args));
    const now = performance.now.bind(performance);
    performance.now = () => now() * 100;
  `);
  worker(
    a,
    `
    const fs = require('node:fs');
    fs.appendFileSync('.git/starts', Date.now() + '\\n');
    const n = fs.readFileSync('.git/starts', 'utf8').trim().split('\\n').length;
    console.log('exit');
    if (n % 3 === 1) process.exit(0);
    if (n % 3 === 2) process.exit(7);
    process.kill(process.pid, 'SIGTERM');
  `,
  );
  worker(b, idle);
  const f = start(
    a,
    config(a, { a: { path: a.path }, b: { path: b.path } }),
    join(runtime.path, 'src/cli.ts'),
    join(runtime.path, 'clock.ts'),
  );
  await until(
    () => (f.text.err.match(/restart in 30 seconds/g) ?? []).length >= 3,
    () => JSON.stringify(f.text),
  );
  const delays = [...f.text.err.matchAll(/restart in (\d+) seconds/g)].map((m) => Number(m[1]));
  expect(delays.slice(0, 7)).toEqual([1, 2, 4, 8, 16, 30, 30]);
  expect(f.text.out.match(/\[b\] ready/g)).toHaveLength(1);
  const starts = readFileSync(join(a.path, '.git/starts'), 'utf8').trim().split('\n').map(Number);
  for (let i = 1; i < 8; i++)
    expect((starts[i] as number) - (starts[i - 1] as number)).toBeGreaterThanOrEqual(
      (delays[i - 1] as number) * 10,
    );
  expect(f.text.err).toContain('[a] exit 7');
  expect(f.text.err).toContain('[a] signal SIGTERM');
  worker(a, `console.log('replacement'); setTimeout(() => process.exit(9), 400);`);
  await until(
    () => f.text.err.includes('exit 9; restart in 0 seconds'),
    () => JSON.stringify(f.text),
  );
  rmSync(join(a.path, 'node_modules/.bin/proof'));
  await until(
    () => f.text.err.includes('[a] launch failed'),
    () => JSON.stringify(f.text),
  );
  expect(f.text.out.match(/\[b\] ready/g)).toHaveLength(1);
  f.child.kill('SIGTERM');
  await f.done;
  expect(f.text.out).toContain('[a] replacement');
  expect(f.text.err).toContain('[a] exit 0; restart in 1 seconds');
});

test('keeps a worker stopped in its quiet hours, signalling it once', async () => {
  const a = repo();
  const b = repo();
  const time = join(a.path, '.git/time');
  const runtime = clocked(`
    const { readFileSync } = require('node:fs');
    let last = '';
    const at = (i) => Number((last = readFileSync(${JSON.stringify(time)}, 'utf8') || last).split(':')[i]);
    Date.prototype.getHours = () => at(0);
    Date.prototype.getMinutes = () => at(1);
    const timeout = globalThis.setTimeout;
    const interval = globalThis.setInterval;
    globalThis.setTimeout = ((fn, ms, ...args) => timeout(fn, Number(ms) / 100, ...args));
    globalThis.setInterval = ((fn, ms, ...args) => interval(fn, Number(ms) / 100, ...args));
  `);
  const stoppable = `${idle}
    process.on('SIGTERM', () => {
      console.log('stopping'); setTimeout(() => { console.log('clean'); process.exit(0); }, 400);
    });`;
  worker(a, stoppable);
  worker(b, stoppable);
  a.write('.git/time', '00:10');
  const f = start(
    a,
    config(a, {
      a: { path: a.path, quiet: ['23:30-00:15', '06:15-08:15'] },
      b: { path: b.path },
    }),
    join(runtime.path, 'src/cli.ts'),
    join(runtime.path, 'clock.ts'),
  );
  const count = (text: string) => f.text.out.split(text).length - 1;
  const seen = (check: () => boolean) => until(check, () => JSON.stringify(f.text));
  await seen(() => f.text.err.includes('[a] quiet until 00:15') && count('[b] ready') === 1);
  expect(count('[a] ready')).toBe(0);
  a.write('.git/time', '00:15');
  await seen(() => count('[a] ready') === 1);
  a.write('.git/time', '06:15');
  await seen(() => f.text.err.includes('[a] exit 0; quiet until 08:15'));
  expect(count('[a] stopping')).toBe(1);
  await Bun.sleep(300);
  expect(count('[a] ready')).toBe(1);
  a.write('.git/time', '08:15');
  await seen(() => count('[a] ready') === 2);
  a.write('.git/time', '23:30');
  await seen(() => count('[a] stopping') === 2);
  f.child.kill('SIGTERM');
  await f.done;
  expect(count('[a] stopping')).toBe(2);
  expect(count('[a] clean')).toBe(2);
  expect(count('[b] ready')).toBe(1);
});

test('uses proof source before a decoy installed bin, with HOME fallback and XDG precedence', async () => {
  const a = repo();
  worker(a, "console.log('decoy'); process.exit(1);");
  a.write('package.json', '{"name":"@pi-innovations/proof"}');
  a.write(
    'src/cli.ts',
    `${recordPid}\nconsole.log('source ' + process.argv.slice(2).join(' '));
    process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000);`,
  );
  a.write(
    '.git/home/.config/proof/host.yaml',
    JSON.stringify({ workers: { own: { path: a.path } } }),
  );
  const f = start(a, { HOME: join(a.path, '.git/home') });
  await until(
    () => f.text.out.includes('[own] source work'),
    () => JSON.stringify(f.text),
  );
  f.child.kill('SIGTERM');
  await f.done;
  expect(f.text.out).not.toContain('decoy');
  const override = a.cli(['host'], {
    HOME: join(a.path, '.git/home'),
    XDG_CONFIG_HOME: join(a.path, '.git/missing'),
  });
  expect(override.code).toBe(2);
  expect(override.err).toContain('.git/missing/proof/host.yaml');
});
