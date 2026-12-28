import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { BlobPool, Files } from './blob-pool';
import { type RefTree, readBlobs } from './git';
import { reclaim } from './memory';
import { Scratch } from './scratch';

type File = { bytes: Buffer; executable: boolean };

function digest(bytes: Buffer): string {
  return new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
}

export function workingFile(path: string, candidate = false): File | undefined {
  // Refuse links in parent directories too: a working-tree read must never follow a link.
  const parts = path.split('/');
  for (let i = 1; i <= parts.length; i++) {
    const part = parts.slice(0, i).join('/');
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(part);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    if (stat.isSymbolicLink()) throw new Error(`selected path '${part}': symlink`);
    if (
      candidate &&
      ((i < parts.length && !stat.isDirectory()) || (i === parts.length && !stat.isFile()))
    )
      return undefined;
    if (i < parts.length && !stat.isDirectory())
      throw new Error(`selected path '${part}': not a directory`);
    if (i === parts.length) {
      if (!stat.isFile()) throw new Error(`selected path '${path}': not a regular file`);
      return { bytes: readFileSync(path), executable: Boolean(stat.mode & 0o111) };
    }
  }
}

function within(root: string, path: string) {
  const part = relative(root, path);
  return part === '' || (!isAbsolute(part) && part !== '..' && !part.startsWith('../'));
}

function entries(path: string) {
  try {
    return readdirSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

type ModuleEntry = { path: string; redirect?: string };
type ModuleDirectory = { scopes: string[]; entries: ModuleEntry[] };

export function inspectLinks(
  paths: string[],
  tracked: Iterable<string>,
  workspaceNames: () => Map<string, string>,
  materialized?: Map<string, ModuleDirectory>,
) {
  const missing: string[] = [];
  const trusted: string[] = [];
  const escapes: string[] = [];
  const modules = new Map<string, ModuleDirectory>();
  if (!paths.length) return { trusted, escapes, modules, missing };
  const trackedPaths = [...tracked];
  const repo = realpathSync('.');
  const roots = new Map(
    paths.map((path) => {
      try {
        return [path, realpathSync(path)] as const;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [path, undefined] as const;
        throw new Error(`link '${path}': ${error}`);
      }
    }),
  );
  const inRoots = (target: string) =>
    [...roots.values()].some((root) => root !== undefined && within(root, target));
  for (const [path, root] of roots) {
    try {
      if (root === undefined) {
        missing.push(path);
        trusted.push(path);
        continue;
      }
      // Bytes reached through a link are not in the key, so a link may not reach tracked files.
      const base = within(repo, root) ? relative(repo, root) : undefined;
      const reached =
        base === undefined
          ? undefined
          : trackedPaths.find((file) => !base || file === base || file.startsWith(`${base}/`));
      if (reached) {
        escapes.push(`link '${path}' reaches tracked '${reached}'`);
        continue;
      }
      if (!lstatSync(root).isDirectory()) {
        trusted.push(path);
        continue;
      }
      const before = escapes.length;
      const layout: ModuleDirectory = { scopes: [], entries: [] };
      const nodeModules = basename(path) === 'node_modules';
      if (nodeModules) modules.set(path, layout);
      const names = (file: string) => {
        try {
          return workspaceNames();
        } catch (error) {
          escapes.push(`link escape '${file}': workspace discovery: ${error}`);
        }
      };
      const check = (file: string, packageName?: string) => {
        let target: string;
        try {
          target = realpathSync(file);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
          throw error;
        }
        if (!inRoots(target)) {
          const mapped = packageName ? names(file)?.get(packageName) : undefined;
          // A node_modules shared with another checkout resolves workspaces into that checkout.
          if (mapped !== undefined && (target === resolve(repo, mapped) || !within(repo, target))) {
            const entry = layout.entries.find((entry) => entry.path === file);
            if (entry) entry.redirect = mapped;
            if (
              materialized &&
              materialized.get(path)?.entries.find((entry) => entry.path === file)?.redirect !==
                mapped
            )
              escapes.push(`workspace redirect changed '${file}'`);
            return;
          }
          if (within(repo, target)) {
            escapes.push(`link escape '${file}' -> '${target}'`);
            return;
          }
        }
        if (!packageName) return;
        const manifest = join(file, 'package.json');
        let text: string;
        try {
          text = readFileSync(manifest, 'utf8');
        } catch (error) {
          if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return;
          throw error;
        }
        try {
          const doc = JSON.parse(text);
          const dependencies = new Set<string>();
          for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
            if (doc[field] !== undefined) {
              if (!doc[field] || typeof doc[field] !== 'object' || Array.isArray(doc[field]))
                throw new Error(`invalid ${field}`);
              for (const name of Object.keys(doc[field])) dependencies.add(name);
            }
          }
          if (dependencies.size) {
            const packages = names(file);
            for (const name of dependencies) {
              if (packages?.has(name))
                escapes.push(
                  `link escape installed package '${packageName}' declares workspace '${name}'`,
                );
            }
          }
        } catch (error) {
          escapes.push(`link escape '${manifest}': ${error}`);
        }
      };
      for (const child of readdirSync(root)) {
        const file = join(path, child);
        const stat = lstatSync(file);
        let scope = false;
        if (nodeModules && child.startsWith('@')) {
          try {
            scope = lstatSync(realpathSync(file)).isDirectory();
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
        }
        if (scope) {
          layout.scopes.push(file);
          for (const entry of readdirSync(file)) {
            const nested = join(file, entry);
            layout.entries.push({ path: nested });
            check(nested, `${child}/${entry}`);
          }
        } else {
          if (nodeModules) layout.entries.push({ path: file });
          if (nodeModules && !child.startsWith('.')) check(file, child);
          else if (stat.isSymbolicLink()) check(file);
          if (stat.isDirectory()) {
            for (const entry of readdirSync(file)) {
              const nested = join(file, entry);
              if (lstatSync(nested).isSymbolicLink()) check(nested);
            }
          }
        }
      }
      for (const python of entries(join(path, 'lib')).filter((name) => name.startsWith('python'))) {
        const site = join(path, 'lib', python, 'site-packages');
        for (const name of entries(site).filter((name) => name.endsWith('.pth'))) {
          const file = join(site, name);
          for (const line of readFileSync(file, 'utf8').split(/\r\n|\n|\r/)) {
            const entry = line.trimEnd();
            if (!entry || entry.startsWith('#') || /^import[ \t]/.test(entry)) continue;
            let target: string;
            try {
              target = realpathSync(resolve(site, entry));
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
              throw error;
            }
            if (within(repo, target) && !inRoots(target))
              escapes.push(`link escape '${file}' -> '${target}'`);
          }
        }
      }
      if (escapes.length === before) trusted.push(path);
    } catch (error) {
      throw new Error(`link '${path}': ${error}`);
    }
  }
  return { trusted, escapes, modules, missing };
}

export class Sandbox {
  private readonly scratch = new Scratch('proof-sandbox-');
  private declarations?: Scratch;
  readonly path = this.scratch.path;
  readonly root = realpathSync(this.path);
  private readonly files = new Map<string, { digest: string; executable: boolean } | undefined>();

  materializeDeclarations(files: [string, string][]) {
    this.declarations ??= new Scratch('proof-declarations-');
    for (const [path, text] of files) {
      if (isAbsolute(path) || path.split('/').some((part) => ['', '.', '..'].includes(part)))
        throw new Error(`unsafe generated path '${path}'`);
      const target = join(this.declarations.path, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, text);
    }
    return this.declarations.path;
  }

  materialize(
    selected: Set<string>,
    tree: RefTree,
    dirty: string[],
    snapshotOnly = false,
    delivered = new Set<string>(),
  ) {
    const paths = new Set([...selected, ...delivered]);
    const ordered = [...paths];
    for (let offset = 0; offset < ordered.length; offset += 64) {
      reclaim();
      const batch = ordered.slice(offset, offset + 64);
      const ids = new Set<string>();
      for (const path of batch) {
        const { mode, blob } = tree.entry(path);
        if (
          blob &&
          (mode === '100644' || mode === '100755' || mode === '120000') &&
          this.source(path, selected, tree, dirty, snapshotOnly) === 'committed'
        )
          ids.add(blob);
      }
      const blobs = ids.size ? new Map(readBlobs(ids)) : new Map<string, Buffer>();
      for (const path of batch) {
        const target = this.target(path);
        const mode = tree.modes.get(path);
        const source = this.source(path, selected, tree, dirty, snapshotOnly);
        const file =
          source === 'working'
            ? workingFile(path)
            : source === 'missing'
              ? undefined
              : this.committedFile(
                  path,
                  mode as string,
                  blobs.get(tree.files.get(path) ?? ''),
                  paths,
                );
        if (file && 'link' in file) {
          mkdirSync(dirname(target), { recursive: true });
          symlinkSync(file.link, target);
          continue;
        }
        if (selected.has(path))
          this.files.set(
            path,
            file ? { digest: digest(file.bytes), executable: file.executable } : undefined,
          );
        if (!file) continue;
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, file.bytes);
        chmodSync(target, file.executable ? 0o755 : 0o644);
      }
    }
  }

  async materializeAsync(
    pool: BlobPool,
    selected: Set<string>,
    tree: RefTree,
    dirty: string[],
    snapshotOnly = false,
    delivered = new Set<string>(),
  ) {
    const paths = new Set([...selected, ...delivered]);
    const ordered = [...paths];
    const source = (path: string) => this.source(path, selected, tree, dirty, snapshotOnly);
    await pool.ensure(
      ordered.flatMap((path) => {
        const { mode, blob } = tree.entry(path);
        if (mode === undefined || source(path) !== 'committed') return [];
        this.validateMode(path, mode);
        return blob ? [blob] : [];
      }),
    );
    const regular: Files = new Map();
    for (const path of ordered) {
      const { mode, blob } = tree.entry(path);
      if (blob && mode !== '120000' && source(path) === 'committed')
        regular.set(path, { blob, executable: mode === '100755' });
    }
    for (const path of regular.keys()) this.target(path);
    await pool.fill(this.path, regular);
    const failures: unknown[] = [];
    let next = 0;
    const copy = async () => {
      while (!failures.length && next < ordered.length) {
        const path = ordered[next++] as string;
        try {
          const target = this.target(path);
          const mode = tree.modes.get(path);
          if (mode !== undefined && source(path) === 'committed') {
            const blob = pool.get(tree.files.get(path) ?? '');
            const executable = mode === '100755';
            if (selected.has(path) && mode !== '120000')
              this.files.set(path, { digest: blob.digest, executable });
            if (mode !== '120000') continue;
            mkdirSync(dirname(target), { recursive: true });
            const file = this.committedFile(path, mode, readFileSync(blob.path), paths);
            if ('link' in file) symlinkSync(file.link, target);
            continue;
          }
          const file = source(path) === 'working' ? workingFile(path) : undefined;
          if (selected.has(path))
            this.files.set(
              path,
              file ? { digest: digest(file.bytes), executable: file.executable } : undefined,
            );
          if (!file) continue;
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(target, file.bytes);
          chmodSync(target, file.executable ? 0o755 : 0o644);
        } catch (error) {
          failures.push(error);
        }
      }
    };
    await Promise.all(Array.from({ length: 8 }, copy));
    if (failures.length) throw failures[0];
  }

  link(paths: string[], inspection: ReturnType<typeof inspectLinks>) {
    for (const path of paths) {
      try {
        const source = realpathSync(resolve(path));
        const parts = path.split('/');
        for (let i = 1; i <= parts.length; i++) {
          const target = join(this.path, ...parts.slice(0, i));
          let stat: ReturnType<typeof lstatSync> | undefined;
          try {
            stat = lstatSync(target);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
          if (stat && (i === parts.length || !stat.isDirectory() || stat.isSymbolicLink()))
            throw new Error(`destination overlaps selected content or another link`);
          if (i < parts.length && !stat) mkdirSync(target);
        }
        const layout = inspection.modules.get(path);
        if (layout) {
          mkdirSync(join(this.path, path));
          for (const scope of layout.scopes) mkdirSync(join(this.path, scope));
          for (const entry of layout.entries) {
            symlinkSync(
              entry.redirect === undefined ? resolve(entry.path) : join(this.root, entry.redirect),
              join(this.path, entry.path),
            );
          }
        } else symlinkSync(source, join(this.path, path));
      } catch (error) {
        throw new Error(`link '${path}': ${error}`);
      }
    }
  }

  private source(
    path: string,
    selected: Set<string>,
    tree: RefTree,
    dirty: string[],
    snapshotOnly: boolean,
  ) {
    if (!snapshotOnly && selected.has(path) && (dirty.includes(path) || !tree.modes.has(path)))
      return 'working';
    return tree.modes.has(path) ? 'committed' : 'missing';
  }

  private target(path: string) {
    const target = join(this.path, path);
    if (relative(this.path, target).startsWith('..') || path.split('/').includes('.git'))
      throw new Error(`unsafe selected path '${path}'`);
    return target;
  }

  private validateMode(path: string, mode: string) {
    if (mode !== '100644' && mode !== '100755' && mode !== '120000')
      throw new Error(`selected path '${path}': ${mode === '160000' ? 'gitlink' : mode}`);
  }

  private committedFile(
    path: string,
    mode: string,
    bytes: Buffer | undefined,
    paths: Set<string>,
  ): File | { link: string } {
    this.validateMode(path, mode);
    if (!bytes) throw new Error(`selected path '${path}': missing committed blob`);
    if (mode === '120000') {
      const link = bytes.toString();
      const target = isAbsolute(link) ? link : join(dirname(path), link);
      if (isAbsolute(link) || !paths.has(target))
        throw new Error(
          `selected path '${path}': symlink target '${target}' must be relative and selected`,
        );
      return { link };
    }
    return { bytes, executable: mode === '100755' };
  }

  changed() {
    for (const [path, before] of this.files) {
      const after = workingFile(path);
      if (
        before?.executable !== after?.executable ||
        (before && after && before.digest !== digest(after.bytes))
      )
        return path;
    }
  }

  async closeAsync() {
    try {
      await this.scratch.closeAsync();
    } finally {
      await this.declarations?.closeAsync();
    }
  }

  close() {
    try {
      this.scratch.close();
    } finally {
      this.declarations?.close();
    }
  }
}
