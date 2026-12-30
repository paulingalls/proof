import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import pkg from '../package.json';
import { configPath } from './config';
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
export function workers(source?: string): Worker[] {
  const file = configPath('host.yaml');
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
