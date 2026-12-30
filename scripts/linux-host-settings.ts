import { existsSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { workers } from '../src/host-add';
import { refuseDuplicateKeys } from '../src/yaml-keys';

export type Repository = {
  url: string;
  host?: string;
  user?: string;
  port?: string;
  path?: string;
  id: string;
};
export type MachineWorker = {
  name: string;
  repo: Repository;
  branch?: string;
  tools?: string;
  fresh: boolean;
  env: Record<string, string>;
};
export type Settings = { ssh: string; store: string; workers: MachineWorker[] };
export const stable = '/home/proof/proof-host';
export const storeEndpoint = (store: string) => (store === 'tunnel' ? '127.0.0.1:15432' : store);
export function name(value: string) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value))
    throw new Error('expected lowercase letters, digits and hyphens');
  if (value.length > 57) throw new Error('machine name must fit a 63-byte proof_<name> store role');
  return value;
}
function mapping(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('expected a mapping');
  return value as Record<string, unknown>;
}
function fields(value: Record<string, unknown>, allowed: string[]) {
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown !== undefined) throw new Error(`unknown field '${unknown}'`);
}
function repository(value: unknown): Repository {
  if (typeof value !== 'string' || [...value].some((c) => /\s/.test(c) || c.charCodeAt(0) < 32))
    throw new Error('invalid repository');
  let host: string | undefined;
  let user: string | undefined;
  let port: string | undefined;
  let path: string | undefined;
  // URL's own error repeats the text it was given, which can hold a password.
  const parsed = URL.parse(value);
  if (value.startsWith('https://')) {
    const url = parsed;
    if (!url) throw new Error('invalid repository');
    if (url.username || url.password || url.search || url.hash)
      throw new Error('credential-bearing repository refused');
  } else if (value.startsWith('ssh://')) {
    const url = parsed;
    if (!url) throw new Error('invalid repository');
    if (url.password || url.search || url.hash)
      throw new Error('credential-bearing repository refused');
    host = url.hostname.toLowerCase();
    user = url.username || 'git';
    port = url.port;
    path = url.pathname;
  } else {
    const match = /^(?:([a-zA-Z0-9_-]+)@)?([a-zA-Z0-9.-]+):([a-zA-Z0-9_./-]+)$/.exec(value);
    if (!match) throw new Error('repository must be https or ssh');
    [, user = 'git', host, path] = match;
    host = host?.toLowerCase();
  }
  if (
    host &&
    (!/^[a-zA-Z0-9.-]+$/.test(host) ||
      !/^[a-zA-Z0-9_-]+$/.test(user ?? '') ||
      !/^[a-zA-Z0-9_./-]+$/.test(path ?? '') ||
      path?.split('/').includes('..'))
  )
    throw new Error('invalid ssh repository');
  if (host === 'github.com') path = path?.replace(/^\//, '');
  const canonical = host ? `${user}@${host}:${port || '22'}/${path?.replace(/\.git$/, '')}` : value;
  return {
    url: value,
    host,
    user,
    port,
    path,
    id: new Bun.CryptoHasher('sha256').update(canonical).digest('hex').slice(0, 24),
  };
}

const alias = (repo: Repository) => `proof-repo-${repo.id}`;
const origin = (repo: Repository) => (repo.host ? `${alias(repo)}:${repo.path}` : repo.url);
function live(entry: MachineWorker, store: string) {
  const result = Bun.spawnSync(
    [
      // Its folder is seldom in a worker's PATH, which this runs with.
      '/usr/sbin/runuser',
      '-u',
      'proof',
      '--',
      process.execPath,
      '--no-env-file',
      `${stable}/src/cli.ts`,
      'doctor',
    ],
    {
      cwd: `/home/proof/workers/${entry.name}`,
      env: { PATH: process.env.PATH, HOME: '/home/proof', ...entry.env },
    },
  );
  const out = result.stdout.toString();
  console.log(out);
  console.error(result.stderr.toString());
  // Not the exit status: doctor also fails for a dimension only a Mac can answer.
  return (
    out.includes(`://${storeEndpoint(store)}`) &&
    out.includes('Reachability: reachable') &&
    out
      .split('\n')
      .some(
        (line) =>
          line.startsWith(`Worker: ${hostname()};`) &&
          line.includes(`; ${entry.fresh ? 'fresh' : 'ordinary'} jobs;`) &&
          line.includes('; live;'),
      )
  );
}
async function command() {
  const [mode, selected] = process.argv.slice(2);
  const config = settings(await Bun.stdin.text());
  if (mode === 'names') {
    for (const worker of config.workers) console.log(worker.name);
    return;
  }
  const worker = config.workers.find((entry) => entry.name === selected);
  if (mode === 'ready') {
    // A worker that failed before this run can be waiting 30 seconds to restart; this wakes it.
    // It fails only while a host is still starting, and that host has no worker waiting.
    const start = ['host', '--start', ...config.workers.map((entry) => entry.name)];
    Bun.spawnSync(
      [
        'runuser',
        '-u',
        'proof',
        '--',
        process.execPath,
        '--no-env-file',
        `${stable}/src/cli.ts`,
        ...start,
      ],
      {
        env: { PATH: process.env.PATH, HOME: '/home/proof' },
        stdio: ['ignore', 'inherit', 'inherit'],
      },
    );
    // One worker at a time, each with its own wait: doctor reads the project's dimensions, which
    // can take seconds.
    for (const entry of config.workers) {
      const deadline = Date.now() + 15000;
      while (!live(entry, config.store)) {
        if (Date.now() > deadline) throw new Error(`worker ${entry.name} did not become live`);
        await Bun.sleep(200);
      }
    }
    return;
  }
  if (!worker) throw new Error('unknown worker');
  const repo = worker.repo;
  const url = origin(repo);
  if (mode === 'spec')
    console.log(
      [url, repo.host ?? '', alias(repo), repo.id, repo.user ?? '', repo.port || '22'].join('\n'),
    );
  else if (mode === 'matches') process.exitCode = existing(worker) ? 0 : 1;
  else if (mode === 'key')
    console.log(
      `key: ${JSON.stringify({ repo: repo.url, host: repo.host, path: repo.path, publicKey: readFileSync(`/home/proof/.ssh/proof-${repo.id}.pub`, 'utf8').trim() })}`,
    );
  else if (mode === 'add') {
    const args = ['host', 'add', worker.name, url, `/home/proof/workers/${worker.name}`];
    if (worker.branch) args.push('--branch', worker.branch);
    if (worker.fresh) args.push('--fresh');
    if (worker.tools) args.push('--tools', worker.tools);
    for (const key of Object.keys(worker.env)) args.push('--env', key);
    const child = Bun.spawn([process.execPath, '--no-env-file', `${stable}/src/cli.ts`, ...args], {
      env: { PATH: process.env.PATH, HOME: '/home/proof', ...worker.env },
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    process.exitCode = await child.exited;
  } else throw new Error('unknown settings command');
}
if (import.meta.main) {
  try {
    await command();
  } catch (error) {
    console.error(`machine settings command failed: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
export function settings(source: string): Settings {
  let document: unknown;
  try {
    document = Bun.YAML.parse(source);
  } catch {
    throw new Error('invalid YAML');
  }
  refuseDuplicateKeys(source);
  const root = mapping(document);
  fields(root, ['ssh', 'store', 'workers']);
  if (typeof root.ssh !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(root.ssh))
    throw new Error('invalid ssh address or alias');
  if (
    typeof root.store !== 'string' ||
    (root.store !== 'tunnel' &&
      (!/^[a-zA-Z0-9.-]+:[0-9]+$/.test(root.store) ||
        Number(root.store.split(':')[1]) < 1 ||
        Number(root.store.split(':')[1]) > 65535))
  )
    throw new Error('store must be tunnel or host:port');
  const entries = Object.entries(mapping(root.workers)).map(([key, value]) => {
    try {
      return machineWorker(key, value);
    } catch (error) {
      throw new Error(`worker '${key}': ${(error as Error).message}`);
    }
  });
  // The store keeps one row per project, host and kind, so one of two such workers would hide the
  // other's absence.
  for (const [index, entry] of entries.entries()) {
    const twin = entries
      .slice(0, index)
      .find((other) => other.repo.id === entry.repo.id && other.fresh === entry.fresh);
    if (twin) throw new Error(`worker '${entry.name}': same repository and kind as '${twin.name}'`);
  }
  return { ssh: root.ssh, store: root.store, workers: entries };
}
function machineWorker(key: string, value: unknown): MachineWorker {
  name(key);
  const entry = mapping(value);
  fields(entry, ['repo', 'branch', 'tools', 'fresh', 'env']);
  if (entry.tools !== undefined && (typeof entry.tools !== 'string' || entry.tools.includes('\0')))
    throw new Error('invalid tools script');
  if (
    entry.branch !== undefined &&
    (typeof entry.branch !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(entry.branch))
  )
    throw new Error('invalid branch');
  const proposed = workers(
    JSON.stringify({
      workers: {
        [key]: {
          path: `/home/proof/workers/${key}`,
          fresh: entry.fresh,
          env: entry.env,
        },
      },
    }),
    'settings',
  )[0];
  if (!proposed) throw new Error('missing worker');
  return {
    name: key,
    repo: repository(entry.repo),
    branch: entry.branch,
    tools: entry.tools as string | undefined,
    fresh: proposed.fresh,
    env: proposed.env,
  };
}
export function existing(worker: MachineWorker) {
  const file = '/home/proof/.config/proof/host.yaml';
  const old = existsSync(file)
    ? workers(readFileSync(file, 'utf8'), file).find((entry) => entry.name === worker.name)
    : undefined;
  if (
    !old ||
    old.path !== `/home/proof/workers/${worker.name}` ||
    old.fresh !== worker.fresh ||
    !Bun.deepEquals(old.env, worker.env)
  )
    return false;
  // The host file does not hold the repository. A different one goes to host add, which refuses it.
  const git = ['git', '-C', old.path, 'config', '--get', 'remote.origin.url'];
  const found = Bun.spawnSync(['runuser', '-u', 'proof', '--', ...git]);
  return found.stdout.toString().trim() === origin(worker.repo);
}
