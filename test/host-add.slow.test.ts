import { expect, test } from 'bun:test';
import { chmodSync, existsSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { repo, start, until, worker } from './support/host';

function fixture() {
  const remote = repo();
  const r = repo();
  const path = join(r.path, 'clone');
  const home = join(r.path, '.git/config-home');
  const file = join(home, 'proof/host.yaml');
  const store = join(home, 'proof/store');
  const env = {
    XDG_CONFIG_HOME: home,
    PROOF_STATE_DIR: join(r.path, '.git/state'),
    TOKEN: 'from-environment',
  };
  const bin = `#!${process.execPath} --no-env-file\nconsole.log('added-worker');
process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000);`;
  remote.commit({
    'proof.yaml': JSON.stringify({
      version: 1,
      project: 'declared-project',
      worker: { setup: `${process.execPath} --no-env-file setup.ts`, inputs: ['setup.ts'] },
    }),
    'setup.ts': `import {mkdirSync,writeFileSync,appendFileSync} from 'node:fs';
mkdirSync('node_modules/.bin', {recursive:true});
writeFileSync('node_modules/.bin/proof', ${JSON.stringify(bin)}, {mode:0o755});
appendFileSync('order', 'setup\\n');
writeFileSync('prepared', JSON.stringify([process.cwd(), process.env.TOKEN, process.env.EMPTY]));
if (require('node:fs').existsSync('fail-setup')) process.exit(23);
if (require('node:fs').existsSync('pause-setup')) setInterval(() => {}, 1000);`,
    'scripts/worker-tools': '#!/bin/sh\necho tools >> order\n[ ! -f fail-tools ] || exit 17\n',
  });
  chmodSync(join(remote.path, 'scripts/worker-tools'), 0o755);
  remote.git('commit', '-qam', 'executable tools');
  const args = ['host', 'add', 'new', remote.path, path];
  const add = (extra: string[] = []) => r.cli([...args, ...extra], env, join(r.path, '.git'));
  const read = (name: string) => readFileSync(name, 'utf8');
  return { remote, r, path, file, store, env, args, add, read };
}

test('provisions from outside a checkout, preserves bytes, reuses success, and leaves a host running', async () => {
  const f = fixture();
  worker(f.r, "console.log('old-worker'); setInterval(() => {}, 1000);");
  const original = `# host comments\nworkers:\n      # comment uses its own indentation\n    old: {path: ${JSON.stringify(f.r.path)}} # keep`;
  f.r.write('.git/config-home/proof/host.yaml', original);
  f.r.write('.git/config-home/proof/store', 'postgres://localhost/proof\nother');
  const host = start(f.r, f.env);
  await until(
    () => host.text.out.includes('old-worker'),
    () => JSON.stringify(host.text),
  );
  const pid = host.child.pid;
  const extra = ['--tools', 'scripts/worker-tools', '--fresh', '--env', 'TOKEN', '--env', 'EMPTY='];
  const result = f.add(extra);
  expect(result.code, result.err).toBe(0);
  expect(result.out).toContain('proof host --drain');
  expect(result.out).toContain('declared-project');
  expect(result.out).not.toContain(f.env.TOKEN);
  expect(f.read(join(f.path, 'order'))).toBe('tools\nsetup\n');
  expect(JSON.parse(f.read(join(f.path, 'prepared')))).toEqual([
    realpathSync(f.path),
    f.env.TOKEN,
    '',
  ]);
  expect(f.read(f.file).startsWith(`${original}\n`)).toBe(true);
  expect(f.read(f.store)).toBe('postgres://localhost/proof\nother\ndeclared-project\n');
  expect(statSync(f.file).mode & 0o777).toBe(0o600);
  expect(
    Bun.spawnSync(['git', '-C', f.path, 'remote', 'get-url', 'origin']).stdout.toString().trim(),
  ).toBe(f.remote.path);
  const published = f.read(f.file);
  expect(f.add(extra).code).toBe(0);
  expect(f.read(f.file)).toBe(published);
  expect(f.read(join(f.path, 'order'))).toBe('tools\nsetup\ntools\n');
  expect(host.child.pid).toBe(pid);
  expect(host.child.exitCode).toBeNull();
  expect(host.text.out).not.toContain('drain');
  host.child.kill('SIGTERM');
  await host.done;
  const next = start(f.r, f.env);
  await until(
    () => next.text.out.includes('[new] added-worker'),
    () => JSON.stringify(next.text),
  );
  next.child.kill('SIGTERM');
  await next.done;
});

test('creates a missing host file and refuses other forms with a usable hand entry', () => {
  for (const source of [undefined, '{"workers":{}}', 'workers: {}\n']) {
    const f = fixture();
    if (source !== undefined) f.r.write('.git/config-home/proof/host.yaml', source);
    const result = f.add(['--env', 'TOKEN']);
    expect(result.err).not.toContain(f.env.TOKEN);
    if (source === undefined) {
      expect(result.code, result.err).toBe(0);
      expect(Bun.YAML.parse(f.read(f.file))).toEqual({
        workers: { new: { path: f.path, fresh: false, env: { TOKEN: f.env.TOKEN } } },
      });
    } else {
      expect(result.code).not.toBe(0);
      expect(result.err).toContain('by hand');
      expect(result.err).toContain('Set env locally for: TOKEN');
      expect(f.add().err).not.toContain('Set env locally');
      expect(result.err).toContain(f.path);
      expect(f.read(f.file)).toBe(source);
      expect(existsSync(join(f.path, 'prepared'))).toBe(true);
    }
  }
});

test('tools and setup failures resume without cloning again or publishing early', () => {
  for (const step of ['tools', 'setup']) {
    const f = fixture();
    f.r.git('clone', '-q', f.remote.path, f.path);
    f.r.write(`clone/fail-${step}`, 'yes');
    const extra = ['--tools', 'scripts/worker-tools'];
    const result = f.add(extra);
    expect(result.code).not.toBe(0);
    expect(result.err).toContain(step === 'tools' ? 'scripts/worker-tools' : 'setup');
    expect(result.err).toContain(step === 'tools' ? '17' : '23');
    expect(existsSync(f.file)).toBe(false);
    expect(existsSync(join(f.path, 'prepared'))).toBe(step === 'setup');
    require('node:fs').unlinkSync(join(f.path, `fail-${step}`));
    f.r.write('clone/keep', 'keep');
    expect(f.add(extra).code).toBe(0);
    expect(f.read(join(f.path, 'keep'))).toBe('keep');
  }
});

test('refuses destination, origin and entry conflicts before changing files', () => {
  for (const conflict of ['path', 'origin', 'name', 'fresh', 'env']) {
    const f = fixture();
    const entry = {
      path: f.path,
      fresh: conflict === 'fresh',
      env: conflict === 'env' ? { A: 'x' } : {},
    };
    if (conflict === 'path') f.r.write('clone/other', 'untouched');
    if (conflict === 'origin') f.r.git('clone', '-q', f.r.path, f.path);
    if (conflict === 'name') entry.path = f.r.path;
    const source = JSON.stringify({
      workers: conflict === 'path' || conflict === 'origin' ? {} : { new: entry },
    });
    f.r.write('.git/config-home/proof/host.yaml', source);
    f.r.write('.git/config-home/proof/store', 'postgres://localhost/proof\nother\n');
    const result = f.add();
    expect(result.code).not.toBe(0);
    expect(result.err).toContain(conflict === 'name' ? 'path' : conflict);
    expect(f.read(f.file)).toBe(source);
    expect(f.read(f.store)).toBe('postgres://localhost/proof\nother\n');
    expect(existsSync(join(f.path, 'prepared'))).toBe(false);
    if (conflict === 'path') {
      expect(f.read(join(f.path, 'other'))).toBe('untouched');
      expect(result.err).toContain(f.path);
    }
  }
});

test('a deleted clone is rebuilt with its tools, and a trailing slash names the same folder', () => {
  const f = fixture();
  const tools = ['--tools', 'scripts/worker-tools'];
  const slashed = () => f.r.cli([...f.args.slice(0, -1), `${f.path}/`, ...tools], f.env);
  const first = slashed();
  expect(first.code, first.err).toBe(0);
  const published = f.read(f.file);
  expect(Bun.YAML.parse(published)).toMatchObject({ workers: { new: { path: f.path } } });
  rmSync(f.path, { recursive: true });
  f.remote.commit({ 'fail-tools': 'yes' });
  expect(slashed().err).toContain('exit 17');
  rmSync(join(f.path, 'fail-tools'));
  const again = slashed();
  expect(again.code, again.err).toBe(0);
  expect(f.read(join(f.path, 'order'))).toBe('tools\ntools\nsetup\n');
  expect(f.read(f.file)).toBe(published);
});

test('a named branch is cloned when the default branch declares no worker', () => {
  const f = fixture();
  const main = f.remote.git('branch', '--show-current').trim();
  f.remote.git('checkout', '-qb', 'develop');
  f.remote.git('checkout', '-q', main);
  f.remote.git('rm', '-q', 'proof.yaml', 'setup.ts');
  f.remote.git('commit', '-qm', 'no worker here');
  expect(f.add(['--branch', 'absent']).err).toContain('absent');
  expect(existsSync(f.path)).toBe(false);
  expect(f.add().err).toContain('proof.yaml');
  const result = f.add(['--branch', 'develop']);
  expect(result.code, result.err).toBe(0);
  expect(existsSync(join(f.path, 'prepared'))).toBe(true);
});

test('requires a declaration and an installed proof before publishing', () => {
  for (const missing of ['declaration', 'installed']) {
    const f = fixture();
    if (missing === 'declaration') {
      f.remote.git('rm', 'proof.yaml');
      f.remote.git('commit', '-qm', 'no declaration');
    } else f.remote.commit({ 'setup.ts': 'console.log("no install");' });
    const result = f.add();
    expect(result.code).not.toBe(0);
    expect(result.err).toContain(missing === 'declaration' ? 'proof.yaml' : 'worker.setup');
    expect(existsSync(f.file)).toBe(false);
  }
});

test('store lists keep their bytes and url-only, absent and already listed files stay untouched', () => {
  for (const source of [
    undefined,
    'postgres://localhost/proof\n',
    'postgres://localhost/proof\ndeclared-project\n',
  ]) {
    const f = fixture();
    if (source !== undefined) f.r.write('.git/config-home/proof/store', source);
    expect(f.add().code).toBe(0);
    expect(existsSync(f.store)).toBe(source !== undefined);
    if (source !== undefined) expect(f.read(f.store)).toBe(source);
  }
});

test('worker env cannot redirect the invoking host file or store list', () => {
  const f = fixture();
  f.r.write('.git/config-home/proof/store', 'postgres://localhost/proof\nother\n');
  const result = f.add([
    '--env',
    'HOME=',
    '--env',
    'XDG_CONFIG_HOME=',
    '--env',
    'PROOF_STORE=postgres://localhost/other',
  ]);
  expect(result.code, result.err).toBe(0);
  expect(f.read(f.store)).toBe('postgres://localhost/proof\nother\ndeclared-project\n');
  expect(existsSync(f.file)).toBe(true);
});

test('a killed clone resumes from its command-owned sibling', async () => {
  const f = fixture();
  const git = Bun.spawnSync(['which', 'git']).stdout.toString().trim();
  f.r.write(
    '.git/bin/git',
    `#!/bin/sh\nif [ "$1" = clone ]; then shift; '${git}' clone --no-checkout "$@" || exit $?; kill -9 "$PPID"; exit 0; fi\nexec '${git}' "$@"\n`,
  );
  chmodSync(join(f.r.path, '.git/bin/git'), 0o755);
  const child = f.r.spawnCli(f.args, {
    ...f.env,
    PATH: `${join(f.r.path, '.git/bin')}:${process.env.PATH}`,
  });
  await child.exited;
  expect(child.signalCode).toBe('SIGKILL');
  expect(existsSync(f.path)).toBe(false);
  expect(existsSync(`${f.path}.proof-add`), await new Response(child.stderr).text()).toBe(true);
  expect(f.add().code).toBe(0);
  expect(existsSync(`${f.path}.proof-add`)).toBe(false);
});

test('SIGTERM during setup cannot publish a successful entry', async () => {
  const f = fixture();
  f.r.git('clone', '-q', f.remote.path, f.path);
  f.r.write('clone/pause-setup', 'yes');
  const child = f.r.spawnCli(f.args, f.env);
  try {
    await until(
      () => existsSync(join(f.path, 'prepared')),
      () => `setup child exit ${child.exitCode}`,
    );
    child.kill('SIGTERM');
    expect(await child.exited).toBe(143);
    expect(existsSync(f.file)).toBe(false);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    await child.exited;
  }
});
