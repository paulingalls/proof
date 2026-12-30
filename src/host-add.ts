import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { constants as osConstants } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import pkg from '../package.json';
import { addStoreProject, configPath } from './config';
import { workerRoot } from './declarations';
import { RefTree, resolveRef } from './git';
import { logSuffix } from './logs';
import { RunProcesses } from './run-process';
import { prepareWorker } from './worker-setup';
import { refuseDuplicateKeys } from './yaml-keys';

type Quiet = { from: number; to: number; until: string };
export type Worker = {
  name: string;
  path: string;
  fresh: boolean;
  quiet: Quiet[];
  env: Record<string, string>;
};

function mapping(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('expected a mapping');
  return value as Record<string, unknown>;
}
function fields(value: Record<string, unknown>, allowed: string[]) {
  for (const name of Object.keys(value))
    if (!allowed.includes(name)) throw new Error(`unknown field '${name}'`);
}
function quietHours(value: unknown): Quiet[] {
  if (!Array.isArray(value)) throw new Error('quiet must be a list of "HH:MM-HH:MM"');
  return value.map((window) => {
    const time = '([01]\\d|2[0-3]):([0-5]\\d)';
    const match = new RegExp(`^${time}-${time}$`).exec(String(window));
    const [from, to] = match
      ? [Number(match[1]) * 60 + Number(match[2]), Number(match[3]) * 60 + Number(match[4])]
      : [0, 0];
    if (from === to) throw new Error(`quiet '${window}': expected "HH:MM-HH:MM", two local times`);
    return { from, to, until: String(window).slice(6) };
  });
}
export function launch(path: string) {
  let identity: { name?: unknown } = {};
  try {
    identity = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw new Error('cannot read package identity');
  }
  if (identity.name === pkg.name) {
    const cli = join(path, 'src/cli.ts');
    if (!statSync(cli).isFile()) throw new Error('missing source CLI');
    return [process.execPath, '--no-env-file', cli, 'work'];
  }
  const bin = join(path, 'node_modules/.bin/proof');
  try {
    if (!statSync(bin).isFile()) throw new Error('not a file');
    accessSync(bin, constants.X_OK);
  } catch {
    throw new Error('missing executable installed proof at node_modules/.bin/proof');
  }
  return [bin, 'work'];
}
/** Checked at every launch, for one worker: a clone changes after the host starts. */
export function checkClone(path: string) {
  const git = Bun.spawnSync(['git', '-C', path, 'rev-parse', '--show-toplevel']);
  if (git.exitCode || realpathSync(git.stdout.toString().trim()) !== realpathSync(path))
    throw new Error('path must be a git checkout root');
  try {
    const metadata = statSync(join(path, '.env'));
    if (!metadata.isFile() || metadata.size > 0) throw new Error('nonempty or non-file');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw new Error('.env must be an empty regular file or absent');
  }
}
export function workers(source?: string, file = configPath('host.yaml')): Worker[] {
  if (!file) throw new Error('host.yaml: set XDG_CONFIG_HOME or HOME');
  try {
    if (source === undefined) {
      try {
        source = readFileSync(file, 'utf8');
      } catch {
        throw new Error('cannot read host file');
      }
    }
    let parsed: unknown;
    try {
      parsed = Bun.YAML.parse(source);
    } catch {
      throw new Error('invalid YAML');
    }
    refuseDuplicateKeys(source);
    const root = mapping(parsed);
    fields(root, ['workers']);
    return Object.entries(mapping(root.workers)).map(([name, value]) => {
      try {
        if (!name.trim() || [...name].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127))
          throw new Error('invalid worker name');
        const entry = mapping(value);
        fields(entry, ['path', 'fresh', 'quiet', 'env']);
        const fresh = entry.fresh ?? false;
        if (typeof fresh !== 'boolean') throw new Error('fresh must be true or false');
        const quiet = quietHours(entry.quiet ?? []);
        const path = entry.path;
        if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0'))
          throw new Error('path must be an absolute clone path');
        const env: Record<string, string> = Object.create(null);
        for (const [key, value] of Object.entries(
          entry.env === undefined ? {} : mapping(entry.env),
        )) {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || key === 'PROOF_HOST_PID')
            throw new Error(`invalid or reserved env name '${key}'`);
          if (typeof value !== 'string' || value.includes('\0'))
            throw new Error(`env '${key}': expected a string without NUL`);
          env[key] = value;
        }
        return { name, path, fresh, quiet, env };
      } catch (error) {
        throw new Error(`${name}: ${(error as Error).message}`);
      }
    });
  } catch (error) {
    throw new Error(`${file}: ${(error as Error).message}`);
  }
}

export const addUsage =
  'proof host add <worker> <repo-url> <absolute-path> [--branch <name>] [--fresh] [--tools <script>] [--env NAME[=VALUE]]...';

export async function hostAdd(args: string[]) {
  const [name, url, destination, ...options] = args;
  const path = destination?.replace(/(.)\/+$/, '$1');
  if (!name || !url || !path || [name, url, path].some((v) => v.startsWith('-')))
    throw new Error(addUsage);
  const entry = { path, fresh: false, env: Object.create(null) as Record<string, string> };
  let tools: string | undefined;
  let branch: string | undefined;
  for (let i = 0; i < options.length; i++) {
    const flag = options[i];
    if (flag === '--fresh') entry.fresh = true;
    else if (flag === '--tools' && options[i + 1]) tools = options[++i];
    else if (flag === '--branch' && options[i + 1]) branch = options[++i];
    else if (flag === '--env' && options[i + 1]) {
      const [key, ...parts] = (options[++i] as string).split('=');
      const value = parts.length ? parts.join('=') : process.env[key as string];
      if (value === undefined) throw new Error(`env '${key}' is not set`);
      entry.env[key as string] = value;
    } else throw new Error(addUsage);
  }
  const proposed = workers(JSON.stringify({ workers: { [name]: entry } }))[0] as Worker;
  const file = configPath('host.yaml') as string;
  const read = () => (existsSync(file) ? readFileSync(file, 'utf8') : undefined);
  const entries = (source: string | undefined) =>
    source === undefined ? [] : workers(source, file);
  const previous = entries(read()).find((worker) => worker.name === name);
  for (const key of ['path', 'fresh', 'env'] as const)
    if (previous && !Bun.deepEquals(previous[key], proposed[key]))
      throw new Error(`${file}: ${name}: different ${key}`);
  if (existsSync(path)) {
    try {
      checkClone(path);
    } catch (error) {
      throw new Error(`${path}: ${(error as Error).message}`);
    }
    const origin = Bun.spawnSync(['git', '-C', path, 'config', '--get', 'remote.origin.url']);
    if (origin.exitCode || origin.stdout.toString().trim() !== url)
      throw new Error(`${path}: origin '${origin.stdout.toString().trim()}' differs from '${url}'`);
    if (branch && !previous)
      for (const step of [
        ['fetch', '-q', 'origin', `refs/heads/${branch}`],
        ['checkout', '-q', '--detach', 'FETCH_HEAD'],
      ]) {
        const git = Bun.spawnSync(['git', '-C', path, ...step]);
        if (git.exitCode) throw new Error(`${path}: branch '${branch}': ${git.stderr}`);
      }
  } else {
    const temporary = `${path}.proof-add`;
    rmSync(temporary, { recursive: true, force: true });
    const clone = Bun.spawnSync([
      'git',
      'clone',
      ...(branch ? [`--branch=${branch}`] : []),
      '--',
      url,
      temporary,
    ]);
    if (clone.exitCode) throw new Error(`git clone: exit ${clone.exitCode}: ${clone.stderr}`);
    renameSync(temporary, path);
  }
  checkClone(path);
  Object.assign(process.env, entry.env);
  process.chdir(path);
  const root = workerRoot(new RefTree(resolveRef('HEAD')));
  const processes = new RunProcesses();
  try {
    if (tools) {
      const result = await processes.execute(
        `'${tools.replaceAll("'", "'\\''")}'`,
        path,
        process.env,
        false,
        { project: root.project, kind: 'generators', task: 'worker-tools', live: false },
      );
      const log = result.capture?.finish(
        result.code === 0 && !processes.cancelled ? 'green' : 'red',
      );
      if (processes.interrupted) return 128 + osConstants.signals[processes.interrupted];
      if (result.code || log?.error)
        throw new Error(`${tools}: exit ${result.code}${log ? logSuffix(log) : ''}`);
    }
    const failure = await prepareWorker(root.worker, root.project);
    if (processes.interrupted) return 128 + osConstants.signals[processes.interrupted];
    if (failure) throw new Error(`proof.yaml worker setup: ${failure}`);
    try {
      checkClone(path);
      launch(path);
    } catch (error) {
      throw new Error(`${error}; declare worker.setup in proof.yaml to install proof`);
    }
    if (addStoreProject(root.project, join(dirname(file), 'store')))
      console.log(`added project '${root.project}' to store list`);
    if (!previous) {
      const source = read();
      const indent = /^([ ]+)[^ #\r\n]/m.exec(source ?? '')?.[1] ?? '  ';
      const addition = `${indent}${JSON.stringify(name)}: ${JSON.stringify(entry)}\n`;
      const candidate = `${source ?? 'workers:\n'}${source && !source.endsWith('\n') ? '\n' : ''}${addition}`;
      try {
        if (!Bun.deepEquals(workers(candidate, file), [...entries(source), proposed]))
          throw new Error('entry did not append');
      } catch {
        const names = Object.keys(entry.env).join(', ');
        throw new Error(
          `${file}: add this entry by hand under workers:\n${indent}${JSON.stringify(name)}: {path: ${JSON.stringify(path)}, fresh: ${entry.fresh}}${names && `\nSet env locally for: ${names}`}`,
        );
      }
      mkdirSync(dirname(file), { recursive: true });
      const temporary = `${file}.${crypto.randomUUID()}.tmp`;
      writeFileSync(temporary, candidate, { mode: 0o600, flag: 'wx' });
      renameSync(temporary, file);
    }
    console.log(
      `${name}: ${previous ? 'already added' : 'added'}; run proof host --drain so a running host reads the entry on restart`,
    );
    return 0;
  } finally {
    processes.close();
  }
}
