import { posix } from 'node:path';
import { type RefTree, readBlobs, WorkingTree } from './git';
import { pythonClosure } from './python';
import { workingFile } from './sandbox';
import { type Loader, scan } from './scan';
import { workspaces } from './workspaces';

export type Source = {
  paths: Iterable<string>;
  read(path: string): string | undefined;
  mode(path: string): string | undefined;
};
const sources = new WeakMap<RefTree, Source>();
const workingSources = new WeakMap<RefTree, WeakMap<string[], Source>>();
const blobs = new Map<string, string>();
const prefetched = new WeakSet<RefTree>();
function committed(tree: RefTree, path: string) {
  const blob = tree.files.get(path) as string;
  // A working tree's entries name hashes of working bytes, which have no object to batch.
  if (!blobs.has(blob) && !prefetched.has(tree) && !(tree instanceof WorkingTree)) {
    const ids = new Set<string>();
    for (const [path, id] of tree.files) {
      if (
        ['100644', '100755'].includes(tree.modes.get(path) ?? '') &&
        (/\.(?:[cm]?[jt]s|[jt]sx|py|ya?ml)$/.test(path) ||
          ['package.json', 'tsconfig.json', 'jsconfig.json'].includes(posix.basename(path))) &&
        !blobs.has(id)
      )
        ids.add(id);
    }
    if (ids.size) for (const [id, bytes] of readBlobs(ids)) blobs.set(id, bytes.toString());
    prefetched.add(tree);
  }
  let text = blobs.get(blob);
  if (text === undefined) {
    text = tree.read(path);
    blobs.set(blob, text);
  }
  return text;
}
export function source(tree: RefTree, dirty?: string[]): Source {
  const cached = dirty === undefined ? sources.get(tree) : workingSources.get(tree)?.get(dirty);
  if (cached) return cached;
  const reads = new Map<string, string | undefined>();
  const modes = new Map<string, string | undefined>();
  const view: Source = {
    paths: [...new Set([...tree.files.keys(), ...(dirty ?? [])])],
    read: (path) => {
      if (reads.has(path)) return reads.get(path);
      const text =
        dirty === undefined
          ? tree.entry(path).mode
            ? committed(tree, path)
            : undefined
          : tree.files.has(path) && !dirty.includes(path)
            ? committed(tree, path)
            : workingFile(path, true)?.bytes.toString();
      reads.set(path, text);
      return text;
    },
    mode: (path) => {
      if (modes.has(path)) return modes.get(path);
      const mode =
        dirty === undefined
          ? tree.entry(path).mode
          : tree.files.has(path) && !dirty.includes(path)
            ? tree.modes.get(path)
            : workingFile(path, true)
              ? '100644'
              : undefined;
      modes.set(path, mode);
      return mode;
    },
  };
  if (dirty === undefined) sources.set(tree, view);
  else {
    let views = workingSources.get(tree);
    if (!views) {
      views = new WeakMap();
      workingSources.set(tree, views);
    }
    views.set(dirty, view);
  }
  return view;
}
/** `next` is every path a walk goes to from here, once: a file's imports repeat the same few
 * packages' manifests. `whole` are the manifests it imports as files, not only to resolve. */
type ResolvedFile = { reasons: string[]; next: Set<string>; manifests: string[]; whole: string[] };
const resolved = new WeakMap<Source, [Map<string, ResolvedFile>, Map<string, ResolvedFile>]>();
function resolvedFile(view: Source, path: string, types: boolean): ResolvedFile {
  let byTypes = resolved.get(view);
  if (!byTypes) {
    byTypes = [new Map(), new Map()];
    resolved.set(view, byTypes);
  }
  const cached = byTypes[types ? 1 : 0];
  const prior = cached.get(path);
  if (prior) return prior;
  const result: ResolvedFile = { reasons: [], next: new Set(), manifests: [], whole: [] };
  const mode = view.mode(path);
  if (mode !== '100644' && mode !== '100755') {
    result.reasons.push(`${path}: ${mode ? `unsupported mode ${mode}` : 'missing entry'}`);
  } else {
    const ext = posix.extname(path);
    const loader: Loader | undefined = ['.ts', '.mts', '.cts'].includes(ext)
      ? 'ts'
      : ext === '.tsx'
        ? 'tsx'
        : ['.js', '.jsx'].includes(ext)
          ? 'jsx'
          : ['.mjs', '.cjs'].includes(ext)
            ? 'js'
            : undefined;
    if (loader) {
      const text = view.read(path);
      if (text === undefined) result.reasons.push(`${path}: missing entry`);
      else {
        const scanned = scan(text, loader, types);
        if (scanned.reason) result.reasons.push(`${path}: ${scanned.reason}`);
        const local = workspaces(view);
        for (const edge of scanned.edges) {
          const spec = edge.specifier;
          try {
            const deps = new Set<string>();
            if (spec.startsWith('/') || spec.startsWith('file:'))
              throw new Error('local import not followed');
            const target = spec.startsWith('.')
              ? local.resolve(posix.join(posix.dirname(path), spec.replace(/\?.*$/, '')), deps)
              : local.bare(path, { ...edge, specifier: spec.replace(/\?.*$/, '') }, deps);
            for (const dep of deps) {
              result.next.add(dep);
              if (posix.basename(dep) === 'package.json') result.manifests.push(dep);
            }
            if (target) {
              result.next.add(target);
              if (target.endsWith('package.json')) result.whole.push(target);
            } else if (spec.startsWith('.')) throw new Error('unresolved import');
          } catch (error) {
            result.reasons.push(`${path}: import '${spec}': ${error}`);
          }
        }
      }
    }
  }
  result.manifests = [...new Set(result.manifests)];
  cached.set(path, result);
  return result;
}
const scripts = new WeakMap<Source, Map<string, ReturnType<typeof pythonClosure>>>();
/** Follows entries' imports for one task. Entries share what they reached, so each file is walked
 * once however many entries lead to it, and each answer holds only what its entry added. Package
 * manifests read to resolve an import go to `manifests`; those imported as files go to `whole`. */
export function walker(view: Source, types: boolean, manifests: Set<string>, whole: Set<string>) {
  const reached = new Set<string>();
  const follow = (entry: string, roots?: string[]): { paths: Set<string>; reason?: string } => {
    const paths = new Set<string>();
    if (entry.startsWith('/') || entry.split('/').some((part) => ['..', '.git'].includes(part)))
      return { paths, reason: `unsafe entry '${entry}'` };
    if (entry.endsWith('.py')) {
      const cached = scripts.get(view) ?? new Map();
      scripts.set(view, cached);
      const cacheKey = JSON.stringify([entry, roots]);
      const result = cached.get(cacheKey) ?? pythonClosure(entry, view, roots);
      cached.set(cacheKey, result);
      return result;
    }
    let reason: string | undefined;
    function visit(path: string) {
      if (reached.has(path)) return;
      reached.add(path);
      paths.add(path);
      const file = resolvedFile(view, path, types);
      reason ??= file.reasons[0];
      for (const dep of file.manifests) manifests.add(dep);
      for (const target of file.whole) whole.add(target);
      for (const next of file.next) visit(next);
    }
    if (entry.endsWith('package.json')) whole.add(entry);
    visit(entry);
    return { paths, reason };
  };
  return { follow, reached };
}
