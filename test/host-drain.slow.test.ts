import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { config, repo, start, until, worker } from './support/host';
import type { Repo } from './support/repo';

const drainable = `
  console.log('ready ' + process.pid);
  process.on('SIGUSR2', () => {
    console.log('drain');
    const timer = setInterval(() => {
      if (!require('node:fs').existsSync('.git/release')) return;
      clearInterval(timer);
      console.log('done');
      process.exit(0);
    }, 10);
  });
  process.on('SIGTERM', () => process.exit(0));
  setInterval(() => {}, 1000);`;
function install(r: Repo, version: string) {
  worker(r, drainable);
  r.write('node_modules/@pi-innovations/proof/package.json', JSON.stringify({ version }));
}
function fleet(versionB = '0.71.0') {
  const a = repo();
  const b = repo();
  install(a, '0.71.0');
  install(b, versionB);
  const env = { ...config(a, { a: { path: a.path }, b: { path: b.path } }) };
  const f = start(a, env);
  const state = { ...env, PROOF_STATE_DIR: join(a.path, '.git/state') };
  const count = (text: string) => (f.text.out + f.text.err).split(text).length - 1;
  return {
    ...f,
    a,
    b,
    count,
    seen: (check: () => boolean) => until(check, () => JSON.stringify(f.text)),
    ask: (...args: string[]) => a.cli(['host', ...args], state),
    asking: (...args: string[]) => a.spawnCli(['host', ...args], state),
  };
}

test('drains named workers and starts them again, or keeps them stopped until --start', async () => {
  const f = fleet();
  await f.seen(() => f.count('[a] ready') === 1 && f.count('[b] ready') === 1);

  const first = f.asking('--drain', 'a');
  const second = f.asking('--drain', 'a');
  await f.seen(() => f.count('[a] drain') >= 1);
  await Bun.sleep(300);
  expect([first.exitCode, second.exitCode]).toEqual([null, null]);
  f.a.write('.git/release', '');
  expect(await new Response(first.stdout).text()).toBe('drained: a; starting again\n');
  expect([await first.exited, await second.exited]).toEqual([0, 0]);
  await f.seen(() => f.count('[a] ready') === 2);
  expect(f.count('[a] drain\n')).toBe(1);
  expect(f.text.err).toContain('[a] exit 0; drained, starting again');
  expect(f.count('[b] drain')).toBe(0);

  expect(f.ask('--stop', 'a').out).toContain('drained: a; stopped until proof host --start');
  await Bun.sleep(300);
  expect(f.count('[a] ready')).toBe(2);
  expect(f.ask('--start').out).toBe('started: a\n');
  await f.seen(() => f.count('[a] ready') === 3);
  expect(f.count('[b] ready')).toBe(1);
});

test('a second host on the machine is refused and the first keeps its control', async () => {
  const f = fleet();
  await f.seen(() => f.count('[a] ready') === 1 && f.count('[b] ready') === 1);
  const second = f.asking();
  const code = await Promise.race([second.exited, Bun.sleep(5000).then(() => 'still running')]);
  second.kill();
  expect(code).toBe(2);
  expect(await new Response(second.stderr).text()).toContain('a proof host is already running');
  f.a.write('.git/release', '');
  expect(f.ask('--stop', 'a').out).toContain('drained: a; stopped until proof host --start');
  expect(f.count('[b] ready')).toBe(1);
});

test('drains every worker and exits, so its service manager starts the new code', async () => {
  const f = fleet();
  await f.seen(() => f.count('[a] ready') === 1 && f.count('[b] ready') === 1);
  f.a.write('.git/release', '');
  f.b.write('.git/release', '');
  const result = f.ask('--drain');
  expect(result).toMatchObject({ code: 0, out: 'drained: a, b; the host is exiting\n' });
  await f.done;
  expect(f.child.exitCode).toBe(0);
  expect([f.count('[a] done'), f.count('[b] done')]).toEqual([1, 1]);
  expect(existsSync(join(f.a.path, '.git/state/host-control.json'))).toBe(false);
  const none = f.ask('--drain');
  expect(none.code).toBe(2);
  expect(none.err).toContain('no proof host with this command is running');
});

test('refuses to signal a worker that the signal would kill', async () => {
  const f = fleet('0.70.0');
  await f.seen(() => f.count('[a] ready') === 1 && f.count('[b] ready') === 1);
  for (const args of [['--drain'], ['--stop', 'a', 'b']]) {
    const result = f.ask(...args);
    expect(result.code).toBe(2);
    expect(result.err).toContain('cannot drain b: needs proof 0.71.0 there; nothing was drained');
  }
  expect(f.ask('--drain', 'c').err).toContain("unknown worker 'c'; workers: a, b");
  expect(f.ask('--drain', '--now').err).toContain('usage: proof host');
  expect(f.count('drain')).toBe(0);
  expect(f.child.exitCode).toBeNull();
});
