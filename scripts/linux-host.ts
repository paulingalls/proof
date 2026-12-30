#!/usr/bin/env -S bun --no-env-file
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import pkg from '../package.json';
import { exists, installed, login, owner, revoke } from './linux-host-login';
import { name, settings, storeEndpoint } from './linux-host-settings';
import { eligible, Tunnel } from './linux-host-tunnel';

const usage =
  'usage: scripts/linux-host.ts add <name> [--proof-ref <ref>] | remove <name> [--gone]';
const githubPath = (path: string) =>
  path
    .replace(/^\//, '')
    .replace(/\.git$/, '')
    .toLowerCase();
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
async function main() {
  const [verb, machine, ...options] = process.argv.slice(2);
  if (
    !machine ||
    !(
      (verb === 'add' &&
        (options.length === 0 || (options.length === 2 && options[0] === '--proof-ref'))) ||
      (verb === 'remove' &&
        (options.length === 0 || (options.length === 1 && options[0] === '--gone')))
    )
  )
    throw new Error(usage);
  name(machine);
  const ref = verb === 'add' ? (options[1] ?? `v${pkg.version}`) : `v${pkg.version}`;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(ref)) throw new Error('invalid proof ref');
  const version = /^>=([0-9]+\.[0-9]+\.[0-9]+)$/.exec(pkg.engines.bun)?.[1];
  if (!version) throw new Error('engines.bun must be exactly >=X.Y.Z');
  const base = process.env.XDG_CONFIG_HOME || join(process.env.HOME || '', '.config');
  const file = join(base, 'proof/machines', `${machine}.yaml`);
  let source: string;
  let config: ReturnType<typeof settings>;
  try {
    source = readFileSync(file, 'utf8');
  } catch {
    throw new Error(`settings: cannot read ${file}`);
  }
  try {
    config = settings(source);
  } catch (error) {
    throw new Error(`settings: ${file}: ${(error as Error).message}`);
  }
  const sshConfig = join(process.env.HOME || '', '.ssh/config');
  if (verb === 'add' && config.store === 'tunnel') eligible();
  const store = await owner(base);
  try {
    if (verb === 'add' && config.store === 'tunnel') eligible(store.url);
    const state = join(
      process.env.XDG_STATE_HOME || join(process.env.HOME || '', '.local/state'),
      'proof/machines',
      machine,
    );
    if (!options.includes('--gone')) mkdirSync(state, { recursive: true, mode: 0o700 });
    const ssh = [
      'ssh',
      ...(existsSync(sshConfig) ? ['-F', sshConfig] : []),
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=5',
      '-o',
      'ForwardAgent=no',
      '-o',
      `UserKnownHostsFile=${join(state, 'known_hosts')}`,
      '-o',
      'StrictHostKeyChecking=accept-new',
      '-l',
      'root',
      config.ssh,
    ];
    async function remote(command: string, input?: string) {
      const child = Bun.spawn([...ssh, command], {
        stdin: input === undefined ? 'ignore' : new Blob([input]),
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [code, out, err] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      if (code === 255) {
        if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed/i.test(err))
          throw new Error(
            `connect: changed host key; verify the machine, then replace its pin in ${join(state, 'known_hosts')}`,
          );
        if (/Permission denied/i.test(err)) throw new Error('connect: SSH authentication failed');
        if (
          /Connection refused|Connection timed out|Operation timed out|No route to host|Network is unreachable|Could not resolve hostname/i.test(
            err,
          )
        )
          throw new Error(
            `connect: machine did not answer${verb === 'remove' ? '; use --gone only when the machine is gone' : ''}`,
          );
        throw new Error('connect: SSH connection failed');
      }
      return { code, out };
    }
    const payload = readFileSync(new URL('./linux-host-setup.sh', import.meta.url), 'utf8');
    async function github(path: string, publicKey?: string) {
      const title = `proof ${machine}`;
      const repository = githubPath(path);
      if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repository))
        throw new Error('github: invalid repository');
      const endpoint = `repos/${repository}/keys`;
      let diagnostic = '';
      async function gh(args: string[], input?: string, resource = endpoint) {
        const child = Bun.spawn(['gh', 'api', resource, ...args], {
          stdin: input === undefined ? 'ignore' : new Blob([input]),
          stdout: 'pipe',
          stderr: 'pipe',
        });
        const [code, out, err] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        diagnostic += err;
        if (code !== 0) throw new Error('GitHub request failed');
        return out;
      }
      try {
        const keys = JSON.parse(await gh(['--paginate', '--slurp'])) as {
          id: number;
          key: string;
          title: string;
        }[][];
        if (!publicKey) {
          let changed = false;
          for (const key of keys.flat().filter((key) => key.title === title)) {
            if (!Number.isSafeInteger(key.id) || key.id < 1) throw new Error('invalid key id');
            await gh(['--method', 'DELETE'], undefined, `${endpoint}/${key.id}`);
            changed = true;
          }
          console.log(`github: checked ${repository}`);
          return changed;
        }
        const identity = publicKey.split(' ').slice(0, 2).join(' ');
        if (!keys.flat().some((key) => key.key.split(' ').slice(0, 2).join(' ') === identity)) {
          await gh(
            ['--method', 'POST', '--input', '-'],
            JSON.stringify({ title, key: publicKey, read_only: true }),
          );
        }
        return false;
      } catch {
        const directory = join(
          process.env.XDG_STATE_HOME || join(process.env.HOME || '', '.local/state'),
          'proof/linux-host',
        );
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        const log = join(directory, `gh-${crypto.randomUUID()}.log`);
        writeFileSync(log, diagnostic || 'GitHub request or response failed', {
          mode: 0o600,
          flag: 'wx',
        });
        throw new Error(
          `github ${publicKey ? 'registration' : 'removal'}: ${repository} failed; check local gh authentication and repository administration rights; log: ${log}`,
        );
      }
    }
    if (verb === 'remove') {
      await exists(store.sql, machine);
      let changed = false;
      if (!options.includes('--gone')) {
        await remote('true');
        const result = await remote(`bash -c ${quote(payload)} -- remove ${quote(machine)}`, '\n');
        for (const line of result.out.trim().split('\n').filter(Boolean)) console.log(line);
        if (result.code) throw new Error('remove: remote step failed; access has not been revoked');
        changed = result.out.includes('removed: remote');
      }
      const paths = new Set(
        config.workers
          .filter((worker) => worker.repo.host === 'github.com')
          .map((worker) => worker.repo.path ?? ''),
      );
      for (const path of paths) changed = (await github(path)) || changed;
      changed = new Tunnel(machine, state).remove() || changed;
      changed = (await revoke(store.sql, machine)) || changed;
      if (existsSync(join(state, 'login'))) {
        installed(state);
        changed = true;
      }
      if (options.includes('--gone') && existsSync(state)) {
        rmSync(state, { recursive: true });
        changed = true;
      }
      console.log(changed ? `removed: ${machine}` : `remove: ${machine}: nothing to do`);
      return;
    }
    const preflight = await remote(`set -eu
[ -r /etc/os-release ] || { echo os; exit 1; }
. /etc/os-release
[ "\${ID:-}" = ubuntu ] && [ "\${VERSION_ID:-}" = 24.04 ] || { echo os; exit 1; }
[ -r /home/proof/.config/proof/store ] || { echo absent; exit 0; }
IFS= read -r login < /home/proof/.config/proof/store || [ -n "$login" ]
case "$login" in postgres://*|postgresql://*) ;; *) echo login; exit 1;; esac
endpoint=\${login#*://}; endpoint=\${endpoint##*@}; endpoint=\${endpoint%%/*}; endpoint=\${endpoint%%\\?*}
[ "$endpoint" = ${quote(storeEndpoint(config.store))} ] || { echo login; exit 1; }
user=\${login#*://}; user=\${user%%:*}
[ "$user" = ${quote(`proof_${machine}`)} ] || { echo login; exit 1; }`);
    if (preflight.code !== 0) {
      if (preflight.out.trim() === 'os') throw new Error('os: machine must be Ubuntu 24.04');
      throw new Error('login: missing or mismatched /home/proof/.config/proof/store');
    }
    const credential = await login(
      store.sql,
      store.url,
      machine,
      storeEndpoint(config.store),
      state,
      preflight.out.trim() !== 'absent',
    );
    if (config.store === 'tunnel') await new Tunnel(machine, state).install(ssh, store.url, remote);
    for (let attempt = 0; attempt <= config.workers.length; attempt++) {
      const result = await remote(
        `bash -c ${quote(payload)} -- ${quote(version)} ${quote(ref)}`,
        `${credential}\n${source}`,
      );
      for (const line of result.out.trim().split('\n').filter(Boolean)) console.log(line);
      if (result.out.includes('login: installed')) installed(state);
      if (result.code === 75) {
        const request = JSON.parse(
          result.out
            .split('\n')
            .find((line) => line.startsWith('key: '))
            ?.slice(5) ?? '{}',
        );
        if (request.host !== 'github.com')
          throw new Error(
            'repository access: register the printed public key for that repository, then run again',
          );
        const repository = config.workers.find(
          (worker) =>
            worker.repo.host === 'github.com' &&
            typeof request.path === 'string' &&
            githubPath(worker.repo.path ?? '') === githubPath(request.path),
        )?.repo;
        if (
          !repository ||
          typeof request.publicKey !== 'string' ||
          !request.publicKey.trim() ||
          Bun.spawnSync(['ssh-keygen', '-l', '-f', '-'], {
            stdin: Buffer.from(request.publicKey),
          }).exitCode !== 0
        )
          throw new Error('repository access: invalid registration request');
        await github(repository.path ?? '', request.publicKey);
        continue;
      }
      if (result.code !== 0) throw new Error('setup: remote step failed');
      installed(state);
      return;
    }
    throw new Error('repository access: still unreadable after deploy-key registration');
  } finally {
    await store.sql.close();
  }
}
try {
  await main();
} catch (error) {
  console.error(`linux-host: ${(error as Error).message}`);
  process.exitCode = 1;
}
