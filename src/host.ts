import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import pkg from '../package.json';
import { configPath } from './config';
import { ask, type HostAction, listen, refuseSecondHost } from './host-control';
import { refuseDuplicateKeys } from './yaml-keys';

export const hostUsage = 'usage: proof host [--drain | --stop | --start [<worker>...]]';
/** SIGUSR2 kills an older worker outright, orphaning its tasks. */
const drainsFrom = '0.71.0';
type Quiet = { from: number; to: number; until: string };
type Worker = {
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
function quietNow(entry: Worker) {
  const date = new Date();
  const now = date.getHours() * 60 + date.getMinutes();
  return entry.quiet.find(({ from, to }) =>
    from < to ? now >= from && now < to : now >= from || now < to,
  );
}
function launch(path: string) {
  let identity: { name?: unknown; version?: unknown } = {};
  try {
    identity = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw new Error('cannot read package identity');
  }
  if (identity.name === pkg.name) {
    const cli = join(path, 'src/cli.ts');
    if (!statSync(cli).isFile()) throw new Error('missing source CLI');
    return {
      command: [process.execPath, '--no-env-file', cli, 'work'],
      version: identity.version,
    };
  }
  const bin = join(path, 'node_modules/.bin/proof');
  try {
    if (!statSync(bin).isFile()) throw new Error('not a file');
    accessSync(bin, constants.X_OK);
  } catch {
    throw new Error('missing executable installed proof at node_modules/.bin/proof');
  }
  let version: unknown;
  try {
    version = JSON.parse(
      readFileSync(join(path, 'node_modules', pkg.name, 'package.json'), 'utf8'),
    ).version;
  } catch {
    // Only a drain needs the version, and it refuses a worker without one.
  }
  return { command: [bin, 'work'], version };
}
/** Checked at every launch, for one worker: a clone changes after the host starts. */
function checkClone(path: string) {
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
function workers(): Worker[] {
  const file = configPath('host.yaml');
  if (!file) throw new Error('host.yaml: set XDG_CONFIG_HOME or HOME');
  try {
    let source: string;
    try {
      source = readFileSync(file, 'utf8');
    } catch {
      throw new Error('cannot read host file');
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

async function lines(stream: ReadableStream<Uint8Array>, name: string, output: NodeJS.WriteStream) {
  let pending = '';
  const decoder = new TextDecoder();
  for await (const chunk of stream) {
    pending += decoder.decode(chunk, { stream: true });
    let end = pending.indexOf('\n');
    while (end >= 0) {
      output.write(`[${name}] ${pending.slice(0, end)}\n`);
      pending = pending.slice(end + 1);
      end = pending.indexOf('\n');
    }
  }
  pending += decoder.decode();
  if (pending) output.write(`[${name}] ${pending}\n`);
}

type Running = { child: ReturnType<typeof Bun.spawn>; version: unknown };
export async function host(args: string[]) {
  if (args.length) {
    const action = /^--(drain|stop|start)$/.exec(args[0] as string)?.[1] as HostAction | undefined;
    const names = args.slice(1);
    if (!action || names.some((name) => name.startsWith('-'))) throw new Error(hostUsage);
    console.log(await ask(action, names));
    return 0;
  }
  await refuseSecondHost();
  const entries = workers();
  let interrupted = 0;
  let leaving = false;
  const live = new Set<ReturnType<typeof Bun.spawn>>();
  const running = new Map<string, Running>();
  const draining = new Set<ReturnType<typeof Bun.spawn>>();
  const stopped = new Set<string>();
  const waits = new Set<() => void>();
  function stop(code: number) {
    if (interrupted) return;
    interrupted = code;
    for (const wake of waits) wake();
    for (const child of live) child.kill('SIGTERM');
  }
  const onTerm = () => stop(143);
  const onInt = () => stop(130);
  process.on('SIGTERM', onTerm);
  process.on('SIGINT', onInt);
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        waits.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      waits.add(wake);
    });
  async function act(action: HostAction, names: string[]) {
    const known = entries.map(({ name }) => name);
    const unknown = names.filter((name) => !known.includes(name));
    if (unknown.length)
      throw new Error(`unknown worker '${unknown.join("', '")}'; workers: ${known.join(', ')}`);
    const chosen = names.length ? [...new Set(names)] : known;
    if (action === 'start') {
      const started = chosen.filter((name) => stopped.delete(name));
      for (const wake of waits) wake();
      return started.length ? `started: ${started.join(', ')}` : 'no stopped worker to start';
    }
    const old = chosen.filter((name) => {
      const version = running.get(name)?.version;
      return (
        running.has(name) &&
        (typeof version !== 'string' || Bun.semver.order(version, drainsFrom) < 0)
      );
    });
    if (old.length)
      throw new Error(
        `cannot drain ${old.join(', ')}: needs proof ${drainsFrom} there; nothing was drained. Update the clone, then restart the host with SIGTERM while that worker is idle: a busy one returns its jobs unfinished`,
      );
    if (action === 'stop') for (const name of chosen) stopped.add(name);
    if (action === 'drain' && !names.length) {
      leaving = true;
      for (const wake of waits) wake();
    }
    await Promise.all(
      chosen.map(async (name) => {
        const child = running.get(name)?.child;
        if (!child) return;
        // One signal is enough, however many callers wait for it.
        if (!draining.has(child)) {
          draining.add(child);
          child.kill('SIGUSR2');
          console.error(`[${name}] draining`);
        }
        await child.exited;
      }),
    );
    const after = leaving
      ? 'the host is exiting'
      : action === 'stop'
        ? 'stopped until proof host --start or a host restart'
        : 'starting again';
    return `drained: ${chosen.join(', ')}; ${after}`;
  }
  async function supervise(entry: Worker) {
    let failures = 0;
    const startsQuiet = quietNow(entry);
    if (startsQuiet) console.error(`[${entry.name}] quiet until ${startsQuiet.until}`);
    while (!interrupted && !leaving) {
      // The clock is read again each time: one long timer would drift over sleep and clock changes.
      if (quietNow(entry) || stopped.has(entry.name)) {
        await pause(5000);
        continue;
      }
      const started = performance.now();
      let status: string;
      let drained = false;
      let problem = '';
      try {
        let launcher: ReturnType<typeof launch>;
        try {
          checkClone(entry.path);
          launcher = launch(entry.path);
        } catch (error) {
          problem = (error as Error).message;
          throw error;
        }
        const { command, version } = launcher;
        const child = Bun.spawn([...command, ...(entry.fresh ? ['--fresh'] : [])], {
          cwd: entry.path,
          env: { ...process.env, ...entry.env, PROOF_HOST_PID: String(process.pid) },
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
        });
        live.add(child);
        running.set(entry.name, { child, version });
        const watch = setInterval(() => {
          // Leaving `live` keeps a host stop from sending a second signal, which kills tasks.
          if (quietNow(entry) && live.delete(child)) child.kill('SIGTERM');
        }, 5000);
        try {
          await Promise.all([
            lines(child.stdout, entry.name, process.stdout),
            lines(child.stderr, entry.name, process.stderr),
            child.exited,
          ]);
          status = child.signalCode ? `signal ${child.signalCode}` : `exit ${child.exitCode}`;
        } finally {
          clearInterval(watch);
          live.delete(child);
          running.delete(entry.name);
          drained = draining.delete(child);
        }
      } catch {
        // Spawn errors can contain environment values; report only the worker and operation.
        status = `launch failed: ${problem || 'check clone and installed proof'}`;
      }
      if (drained && !interrupted) {
        failures = 0;
        const next = leaving || stopped.has(entry.name) ? 'stopped' : 'starting again';
        console.error(`[${entry.name}] ${status}; drained, ${next}`);
        continue;
      }
      const quiet = quietNow(entry);
      if (quiet && !interrupted) {
        failures = 0;
        console.error(`[${entry.name}] ${status}; quiet until ${quiet.until}`);
        continue;
      }
      const sustained = performance.now() - started >= 30_000;
      failures = sustained ? 0 : failures + 1;
      const delay = sustained ? 0 : Math.min(30, 2 ** Math.min(failures - 1, 5));
      console.error(
        `[${entry.name}] ${status}; ${interrupted || leaving ? 'stopped' : `restart in ${delay} seconds`}`,
      );
      if (!interrupted && !leaving && delay) await pause(delay * 1000);
    }
  }
  const close = listen(act);
  try {
    await Promise.all(entries.map(supervise));
  } finally {
    await close();
    process.off('SIGTERM', onTerm);
    process.off('SIGINT', onInt);
  }
  return interrupted;
}
