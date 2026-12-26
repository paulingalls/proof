import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readBlobs } from './git';
import { reclaim } from './memory';
import { Scratch, warn } from './scratch';

type Blob = { path: string; digest: string };

export class BlobPool {
  private scratch?: Scratch;
  private readonly blobs = new Map<string, Blob>();
  private pending: Promise<void> = Promise.resolve();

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

  async close() {
    await this.pending.catch(() => {});
    if (!this.scratch) return;
    try {
      await this.scratch.closeAsync();
    } catch (error) {
      warn(this.scratch.path, error);
    }
  }
}
