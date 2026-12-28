import { constants, mkdirSync, rmdirSync, writeFileSync } from 'node:fs';
import { chmod, copyFile, cp, rm, rmdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { readBlobs } from './git';
import { reclaim } from './memory';
import { Scratch, warn } from './scratch';

type Blob = { path: string; digest: string };
export type RegularFiles = Map<string, { blob: string; executable: boolean }>;
type Base = { files: RegularFiles; scratch: Scratch; ready: Promise<void>; users: number };

const maximumBases = 8;

async function each<T>(items: Iterable<T>, work: (item: T) => Promise<unknown>) {
  const queue = [...items];
  let next = 0;
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      while (next < queue.length) await work(queue[next++] as T);
    }),
  );
}

export class BlobPool {
  private scratch?: Scratch;
  private readonly blobs = new Map<string, Blob>();
  private pending: Promise<void> = Promise.resolve();
  private basesByLastUse: Base[] = [];

  ensure(ids: Iterable<string>) {
    const requested = [...new Set(ids)];
    const extraction = this.pending.then(async () => {
      const missing = requested.filter((id) => !this.blobs.has(id));
      if (missing.length && !this.scratch) this.scratch = new Scratch('proof-sandbox-');
      for (let offset = 0; offset < missing.length; offset += 64) {
        reclaim();
        for (const [id, bytes] of readBlobs(missing.slice(offset, offset + 64))) {
          const path = join((this.scratch as Scratch).path, id);
          writeFileSync(path, bytes, { mode: 0o444 });
          this.blobs.set(id, {
            path,
            digest: new Bun.CryptoHasher('sha256').update(bytes).digest('hex'),
          });
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    });
    this.pending = extraction.catch(() => {});
    return extraction;
  }

  get(id: string) {
    const blob = this.blobs.get(id);
    if (!blob) throw new Error(`missing committed blob '${id}'`);
    return blob;
  }

  private async place(files: RegularFiles, directory: string, paths: Iterable<string>) {
    const made = new Set<string>();
    await each(paths, async (path) => {
      const { blob, executable } = files.get(path) as { blob: string; executable: boolean };
      const target = join(directory, path);
      const parent = dirname(target);
      if (!made.has(parent)) {
        mkdirSync(parent, { recursive: true });
        made.add(parent);
      }
      // Never a hard link: a task's write must not reach the pool that later tasks copy.
      await copyFile(this.get(blob).path, target, constants.COPYFILE_FICLONE);
      await chmod(target, executable ? 0o755 : 0o644);
    });
  }

  private base(files: RegularFiles) {
    let best: { base: Base; stale: string[]; missing: string[] } | undefined;
    for (const base of this.basesByLastUse) {
      const same = (path: string) => {
        const [a, b] = [files.get(path), base.files.get(path)];
        return a !== undefined && a.blob === b?.blob && a.executable === b.executable;
      };
      const stale = [...base.files.keys()].filter((path) => !same(path));
      const missing = [...files.keys()].filter((path) => !same(path));
      const differences = stale.length + missing.length;
      if (differences > files.size / 4) continue;
      if (!best || differences < best.stale.length + best.missing.length)
        best = { base, stale, missing };
    }
    if (!best) {
      const scratch = new Scratch('proof-sandbox-');
      const ready = this.place(files, scratch.path, files.keys());
      best = { base: { files, scratch, ready, users: 0 }, stale: [], missing: [] };
    }
    const { base } = best;
    this.basesByLastUse = [...this.basesByLastUse.filter((other) => other !== base), base];
    return best;
  }

  /**
   * Fills an empty directory. macOS clones a whole folder for a twentieth of the CPU that its files
   * cost one by one, and most tasks of a project select nearly the same files.
   */
  async fill(directory: string, files: RegularFiles) {
    if (!files.size) return;
    const { base, stale, missing } = this.base(files);
    base.users++;
    try {
      await base.ready;
      rmdirSync(directory);
      await cp(base.scratch.path, directory, { recursive: true });
      await each(stale, (path) => rm(join(directory, path)));
      for (const parent of new Set(stale.map((path) => dirname(path))))
        for (let folder = parent; folder !== '.'; folder = dirname(folder))
          try {
            await rmdir(join(directory, folder));
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
            if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error;
            break;
          }
      await this.place(files, directory, missing);
    } catch (error) {
      // A folder that could not be built must not fail the tasks after this one.
      this.basesByLastUse = this.basesByLastUse.filter((other) => other !== base);
      throw error;
    } finally {
      base.users--;
      while (this.basesByLastUse.length > maximumBases) {
        const idle = this.basesByLastUse.find(({ users }) => !users);
        if (!idle) break;
        this.basesByLastUse = this.basesByLastUse.filter((other) => other !== idle);
        await this.discard(idle.scratch);
      }
    }
  }

  private async discard(scratch: Scratch) {
    try {
      await scratch.closeAsync();
    } catch (error) {
      warn(scratch.path, error);
    }
  }

  async close() {
    await this.pending.catch(() => {});
    for (const { scratch, ready } of this.basesByLastUse.splice(0)) {
      await ready.catch(() => {});
      await this.discard(scratch);
    }
    if (this.scratch) await this.discard(this.scratch);
  }
}
