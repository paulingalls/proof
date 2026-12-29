import type { Task } from './declarations';
import { type RefTree, WorkingTree } from './git';
import { source, walker } from './imports';
import { keyParts } from './key-parts';
import { maestro } from './maestro';
import { reclaim } from './memory';

type Key =
  | { key: string; env: [string, string][]; dimensionValues: [string, string][]; reason?: never }
  | { key?: never; reason: string };

const inventories = new WeakMap<RefTree, string[]>();

function inventory(tree: RefTree) {
  if (tree instanceof WorkingTree) return [...tree.files.keys()].sort();
  let paths = inventories.get(tree);
  if (!paths) {
    paths = [...tree.files.keys()].sort();
    inventories.set(tree, paths);
  }
  return paths;
}

function* candidates(available: string[], pattern: string, dirty: string[]) {
  const start = literalDirectory(pattern);
  let low = 0;
  let high = available.length;
  if (start !== undefined) {
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if ((available[mid] as string) < start) low = mid + 1;
      else high = mid;
    }
  }
  for (let i = low; i < available.length; i++) {
    const path = available[i] as string;
    if (start !== undefined && !path.startsWith(start)) break;
    yield path;
  }
  yield* dirty;
}

export function selectionIdentity(
  declared: unknown[],
  paths: Set<string>,
  tree: { entry(path: string): { mode?: string; blob?: string } },
) {
  return new Bun.CryptoHasher('sha256')
    .update(
      JSON.stringify([
        1,
        ...declared,
        [...paths].sort().map((path) => [path, tree.entry(path).mode, tree.entry(path).blob]),
      ]),
    )
    .digest('hex');
}

export function select(
  task: Task,
  tree: RefTree,
  dirty: string[] = [],
  working = false,
  committed: RefTree = tree,
) {
  reclaim();
  const linked = new Set(
    dirty.filter(
      (path) =>
        !committed.files.has(path) &&
        task.links?.some((link) => path === link || path.startsWith(`${link}/`)),
    ),
  );
  const view = source(tree, working ? dirty : undefined);
  const paths = new Set<string>();
  const manifests = new Set<string>();
  // Asked only of manifests, so only package.json paths are kept.
  const whole = new Set<string>();
  const traces: { label: string; paths: Set<string> }[] = [];
  const absent = new Set<string>();
  const walk = () => [false, true].map((types) => walker(view, types, manifests, whole));
  let walkers = walk();
  const removed = new Map<string, { negation: string; trace: string }>();
  let reason: string | undefined;
  for (const pattern of task.inputs) {
    if (typeof pattern !== 'string') {
      if ('imports-of' in pattern) {
        const follow = walkers[pattern.types ? 1 : 0] as (typeof walkers)[number];
        const found = follow(pattern['imports-of'], pattern['python-path']);
        traces.push({ label: `imports-of '${pattern['imports-of']}'`, paths: found.paths });
        for (const path of found.paths) {
          paths.add(path);
          if (!tree.files.has(path)) absent.add(path);
        }
        reason ??= found.reason;
      }
      if ('maestro' in pattern) {
        const found = maestro(pattern.maestro, view);
        traces.push({ label: `maestro '${pattern.maestro}'`, paths: found.paths });
        for (const path of found.paths) {
          paths.add(path);
          if (path.endsWith('package.json')) whole.add(path);
          if (!tree.files.has(path)) absent.add(path);
        }
        reason ??= found.reason;
      }
      continue;
    }
    // Nearly every input of a large project is an exact path; with nothing dirty it can only
    // select itself, so it skips the glob path, which dominated selection time there.
    if (!dirty.length && literalDirectory(pattern) === pattern) {
      if (tree.files.has(pattern)) {
        paths.add(pattern);
        if (pattern.endsWith('package.json')) whole.add(pattern);
      } else reason ??= `missing input '${pattern}'`;
      continue;
    }
    const negative = pattern.startsWith('!');
    const positive = negative ? pattern.slice(1) : pattern;
    const glob = new Bun.Glob(positive);
    let matched = false;
    let removal = false;
    for (const path of [
      ...matching(tree, positive),
      // A tree path that matches is already in matching's list; an import may name one outside it.
      ...(negative
        ? [...dirty.filter((path) => !tree.files.has(path)), ...absent.intersection(paths)]
        : dirty
      ).filter((path) => glob.match(path)),
    ]) {
      if (linked.has(path)) continue;
      matched = true;
      if (negative) {
        if (paths.delete(path)) {
          removal = true;
          const trace = traces.find((trace) => trace.paths.has(path));
          if (trace) removed.set(path, { negation: pattern, trace: trace.label });
        }
        whole.delete(path);
      } else {
        paths.add(path);
        if (path.endsWith('package.json')) whole.add(path);
      }
    }
    // What a negation removed, a later entry may reach again.
    if (removal) walkers = walk();
    if (!matched) {
      const absence = !negative && literalDirectory(pattern) === pattern ? 'missing' : 'unmatched';
      reason ??= `${absence} input '${pattern}'`;
    }
  }
  return {
    paths,
    removed,
    manifests: [...manifests].filter((path) => paths.has(path) && !whole.has(path)),
    reason,
  };
}

export function selection(task: Task, tree: RefTree, dirty: string[] = []) {
  // A clean tree publishes under the committed key: an ignored file must not win resolution.
  const selected = select(task, tree, dirty, dirty.length > 0);
  return new Set([
    ...selected.paths,
    ...jsonPaths(task.inputs).filter((path) => tree.files.has(path) || dirty.includes(path)),
  ]);
}

export function jsonPaths(inputs: Task['inputs']) {
  return inputs.flatMap((input) =>
    typeof input !== 'string' && 'path' in input ? [input.path] : [],
  );
}

const matches = new WeakMap<RefTree, Map<string, string[]>>();
export function* matching(tree: RefTree, pattern: string) {
  let cached = matches.get(tree);
  if (!cached) {
    cached = new Map();
    if (!(tree instanceof WorkingTree)) matches.set(tree, cached);
  }
  let paths = cached.get(pattern);
  if (!paths) {
    const glob = new Bun.Glob(pattern);
    paths = [...candidates(inventory(tree), pattern, [])].filter((path) => glob.match(path));
    cached.set(pattern, paths);
  }
  yield* paths;
}

function literalDirectory(pattern: string) {
  const glob = pattern.search(/[(!*?[{\\]/);
  if (glob === -1) return pattern;
  return pattern.slice(0, pattern.lastIndexOf('/', glob) + 1) || undefined;
}

export function key(id: string, task: Task, tree: RefTree, dirty: string[] = []): Key {
  if (dirty.length) {
    const selection = select(task, tree, dirty);
    const projected = jsonPaths(task.inputs);
    const path = dirty.find((path) => selection.paths.has(path) || projected.includes(path));
    if (path && !selection.reason) return { reason: `dirty input '${path}'` };
    if (
      !selection.reason &&
      dirty.some(
        (path) =>
          !tree.files.has(path) || path === 'package.json' || path.endsWith('/package.json'),
      )
    ) {
      try {
        const working = select(task, tree, dirty, true);
        const added = dirty.find((path) => working.paths.has(path));
        if (added) return { reason: `dirty input '${added}'` };
        if (working.reason) return { reason: working.reason };
      } catch (error) {
        return { reason: `working inputs: ${error}` };
      }
    }
  }
  const parts = keyParts(task, tree);
  if (parts.reasons.length) return { reason: parts.reasons[0] as string };
  return {
    key: serializeKey(id, parts, parts.env),
    env: parts.env,
    dimensionValues: parts.dimensionValues,
  };
}

function serializeKey(
  id: string,
  parts: Pick<ReturnType<typeof keyParts>, 'declaration' | 'files' | 'members' | 'generated'>,
  identities: [string, string][],
) {
  const tuple: unknown[] = [
    4,
    id,
    parts.declaration,
    [
      ...parts.files,
      ...parts.members,
      ...parts.generated.map(([path, hash]) => ['generated', path, hash]),
    ],
  ];
  if (identities.length) tuple.push(identities.map(([name, hash]) => ['env', name, hash]));
  return new Bun.CryptoHasher('sha256').update(JSON.stringify(tuple)).digest('hex');
}
