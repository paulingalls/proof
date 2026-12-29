import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { constants, zstdCompressSync } from 'node:zlib';
import { statePath } from './config';
import type { Task } from './declarations';
import { type RefTree, WorkingTree } from './git';
import { source } from './imports';
import { jsonPaths, select, selectionIdentity } from './key';
import { Capture, logSuffix } from './logs';
import { BASE_ENV } from './providers';
import { inspectLinks, Sandbox } from './sandbox';
import { Scratch } from './scratch';
import { workspaces } from './workspaces';
import { refuseDuplicateKeys } from './yaml-keys';

export type Generator = Pick<Task, 'run' | 'inputs' | 'links'>;
export type Generated = { identity: string; files: [string, string][] };

// A large project's output is about 70 MB as text and 1 MB packed, and its hosts make hundreds a day.
const suffix = '.json.zst';
const kept = 1000;

function cachePath(identity: string) {
  if (!/^[0-9a-f]{64}$/.test(identity)) throw new Error(`invalid generated identity '${identity}'`);
  return join(statePath(), 'generated', `${identity}${suffix}`);
}

export const hasGenerated = (identity: string) => existsSync(cachePath(identity));

/** Checksummed, which `Bun.zstdCompressSync` cannot do: without it half of all flipped bits read back
 * as different declarations, and a task missing from them would silently not run. */
export const pack = (content: string) =>
  zstdCompressSync(content, {
    params: { [constants.ZSTD_c_checksumFlag]: 1, [constants.ZSTD_c_compressionLevel]: 9 },
  });

export function cacheGenerated(identity: string, content: string) {
  const entry = cachePath(identity);
  const cache = dirname(entry);
  mkdirSync(cache, { recursive: true });
  const temporary = join(cache, `${identity}-${crypto.randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, pack(content), { mode: 0o600 });
    renameSync(temporary, entry);
  } finally {
    rmSync(temporary, { force: true });
  }
  prune(cache);
}

export function generate(decl: Generator, tree: RefTree, dirty: string[], project: string) {
  const started = performance.now();
  let hit = false;
  try {
    return attempt(decl, tree, dirty, project, () => {
      hit = true;
    });
  } finally {
    const seconds = hit ? null : (performance.now() - started) / 1000;
    try {
      appendFileSync(
        join(statePath(), 'generate-events.jsonl'),
        `${JSON.stringify([project, new Date().toISOString(), seconds])}\n`,
        { mode: 0o600 },
      );
    } catch (error) {
      console.error(`proof: generate event not recorded: ${error}`);
    }
  }
}

export function generateEvents(project: string, start: Date, now: Date) {
  const file = join(statePath(), 'generate-events.jsonl');
  const samples: (number | null)[] = [];
  let content: string;
  try {
    content = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return samples;
    throw error;
  }
  const lines = content.split('\n');
  if (lines.at(-1) === '') lines.pop();
  for (const [index, line] of lines.entries()) {
    try {
      const event = JSON.parse(line);
      if (
        !Array.isArray(event) ||
        event.length !== 3 ||
        typeof event[0] !== 'string' ||
        typeof event[1] !== 'string' ||
        !Number.isFinite(Date.parse(event[1])) ||
        (event[2] !== null &&
          (typeof event[2] !== 'number' || !Number.isFinite(event[2]) || event[2] < 0))
      )
        throw new Error('invalid generate event');
      const finished = Date.parse(event[1]);
      if (event[0] === project && finished >= +start && finished < +now) samples.push(event[2]);
    } catch (error) {
      throw new Error(`${file}:${index + 1}: ${error}`);
    }
  }
  return samples;
}

function attempt(
  decl: Generator,
  tree: RefTree,
  dirty: string[],
  project: string,
  onHit: () => void,
): Generated {
  let capture: Capture;
  try {
    capture = new Capture({ project, kind: 'generators', task: 'generate', live: false });
  } catch (error) {
    throw new Error(`proof.yaml generate: log failed: ${error}`);
  }
  let sandbox: Sandbox | undefined;
  let output: Scratch | undefined;
  let closed = false;
  try {
    if (decl.inputs.some((input) => typeof input !== 'string' && 'generated' in input))
      throw new Error('generated inputs are not supported');
    const view = dirty.length ? new WorkingTree(tree, dirty) : tree;
    const present = dirty.filter((path) => view.files.has(path));
    const selected = select(decl, view, present, dirty.length > 0, tree);
    if (selected.reason) throw new Error(selected.reason);
    for (const path of jsonPaths(decl.inputs)) selected.paths.add(path);
    for (const path of selected.paths) {
      if (!view.entry(path).mode) throw new Error(`missing input '${path}'`);
    }
    const identity = selectionIdentity(
      [decl.run, decl.inputs, decl.links ?? []],
      selected.paths,
      view,
    );
    const entry = cachePath(identity);
    try {
      const cached = JSON.parse(Bun.zstdDecompressSync(readFileSync(entry)).toString());
      if (
        !Array.isArray(cached) ||
        !cached.length ||
        cached.some(
          (item) =>
            !Array.isArray(item) ||
            item.length !== 2 ||
            item.some((part) => typeof part !== 'string'),
        )
      )
        throw new Error('invalid cached declarations');
      capture.close();
      closed = true;
      const log = capture.finish('green');
      if (log.error) throw new Error(`log failed: ${log.error}`);
      onHit();
      return { identity, files: cached };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        throw new Error(`cache '${entry}': ${error}`);
    }
    sandbox = new Sandbox();
    sandbox.materialize(selected.paths, tree, dirty);
    const inspection = inspectLinks(decl.links ?? [], tree.files.keys(), () =>
      workspaces(source(view)).names(),
    );
    if (inspection.escapes.length) throw new Error(inspection.escapes.join('; '));
    sandbox.link(decl.links ?? [], inspection);
    output = new Scratch('proof-declarations-');
    const env: Record<string, string> = { PROOF_DECLARATIONS: output.path };
    for (const name of BASE_ENV) {
      const value = process.env[name];
      if (value !== undefined) env[name] = value;
    }
    const result = Bun.spawnSync(['sh', '-c', decl.run], {
      cwd: sandbox.path,
      env,
      stdout: capture.fd,
      stderr: capture.fd,
    });
    if (result.exitCode !== 0) throw new Error(`command '${decl.run}' exited ${result.exitCode}`);
    const generated: [string, string][] = [];
    function walk(directory: string, prefix = '') {
      for (const name of readdirSync(directory).sort()) {
        const path = join(directory, name);
        const relative = prefix + name;
        const stat = lstatSync(path);
        if (stat.isSymbolicLink()) throw new Error(`output '${relative}': symlink`);
        if (stat.isDirectory()) walk(path, `${relative}/`);
        else if (name.endsWith('.yaml')) {
          if (!stat.isFile()) throw new Error(`output '${relative}': not a regular file`);
          const text = readFileSync(path, 'utf8');
          Bun.YAML.parse(text);
          refuseDuplicateKeys(text);
          generated.push([relative, text]);
        }
      }
    }
    walk(output.path);
    if (!generated.length) throw new Error('no *.yaml output');
    generated.sort(([a], [b]) => a.localeCompare(b));
    cacheGenerated(identity, JSON.stringify(generated));
    capture.close();
    closed = true;
    const log = capture.finish('green');
    if (log.error) throw new Error(`log failed: ${log.error}`);
    return { identity, files: generated };
  } catch (error) {
    if (!closed) {
      try {
        writeSync(capture.fd, `${error}\n`);
      } catch (logging) {
        throw new Error(`proof.yaml generate: ${error}; log failed: ${logging}`);
      } finally {
        capture.close();
      }
    }
    throw new Error(`proof.yaml generate: ${error}${logSuffix(capture.finish('red'))}`);
  } finally {
    sandbox?.close();
    output?.close();
  }
}

function prune(directory: string) {
  try {
    const entries = readdirSync(directory)
      .filter((name) => name.endsWith(suffix))
      .map((name) => ({
        path: join(directory, name),
        time: statSync(join(directory, name)).mtimeMs,
      }))
      .sort((a, b) => b.time - a.time);
    for (const entry of entries.slice(kept)) unlinkSync(entry.path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}
