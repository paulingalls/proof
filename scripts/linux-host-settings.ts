import { existsSync, readFileSync } from 'node:fs';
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
  tools?: string;
  fresh: boolean;
  env: Record<string, string>;
};
export type Settings = { ssh: string; store: string; workers: MachineWorker[] };
export const stable = '/home/proof/proof-host';
export const proofUrl = 'https://github.com/paulingalls/proof.git';
export function name(value: string) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value))
    throw new Error('expected lowercase letters, digits and hyphens');
  return value;
}
function mapping(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('expected a mapping');
  return value as Record<string, unknown>;
}
function fields(value: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(value).some((key) => !allowed.includes(key)))
    throw new Error('unknown settings field');
}
function repository(value: unknown): Repository {
  if (typeof value !== 'string' || [...value].some((c) => /\s/.test(c) || c.charCodeAt(0) < 32))
    throw new Error('invalid repository');
  let host: string | undefined;
  let user: string | undefined;
  let port: string | undefined;
  let path: string | undefined;
  if (value.startsWith('https://')) {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash)
      throw new Error('credential-bearing repository refused');
  } else if (value.startsWith('ssh://')) {
    const url = new URL(value);
    if (url.password || url.search || url.hash)
      throw new Error('credential-bearing repository refused');
    host = url.hostname.toLowerCase();
    user = url.username || 'git';
    port = url.port;
    path = url.pathname.replace(/^\//, '');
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
export function settings(source: string): Settings {
  refuseDuplicateKeys(source);
  const root = mapping(Bun.YAML.parse(source));
  fields(root, ['ssh', 'store', 'workers']);
  if (typeof root.ssh !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(root.ssh))
    throw new Error('invalid ssh address or alias');
  if (
    typeof root.store !== 'string' ||
    !/^[a-zA-Z0-9.-]+:[0-9]+$/.test(root.store) ||
    Number(root.store.split(':')[1]) < 1 ||
    Number(root.store.split(':')[1]) > 65535
  )
    throw new Error('store must be host:port');
  const entries = Object.entries(mapping(root.workers)).map(([key, value]) => {
    name(key);
    const entry = mapping(value);
    fields(entry, ['repo', 'tools', 'fresh', 'env']);
    if (
      entry.tools !== undefined &&
      (typeof entry.tools !== 'string' || entry.tools.includes('\0'))
    )
      throw new Error('invalid tools script');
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
    )[0];
    if (!proposed) throw new Error('missing worker');
    return {
      name: key,
      repo: repository(entry.repo),
      tools: entry.tools as string | undefined,
      fresh: proposed.fresh,
      env: proposed.env,
    };
  });
  return { ssh: root.ssh, store: root.store, workers: entries };
}
export function existing(worker: MachineWorker) {
  const file = '/home/proof/.config/proof/host.yaml';
  const old = existsSync(file)
    ? workers(readFileSync(file, 'utf8'), file).find((entry) => entry.name === worker.name)
    : undefined;
  return (
    old &&
    old.path === `/home/proof/workers/${worker.name}` &&
    old.fresh === worker.fresh &&
    Bun.deepEquals(old.env, worker.env)
  );
}
