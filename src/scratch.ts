import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let root: string | undefined;

function selectRoot() {
  const temporary = tmpdir();
  if (process.platform !== 'darwin') return temporary;
  const folder = (name: string) => {
    const result = Bun.spawnSync(['/usr/bin/getconf', name]);
    const path = result.stdout.toString().trim();
    if (result.exitCode !== 0 || !path)
      throw new Error(
        `getconf ${name} failed: ${result.stderr.toString().trim() || 'empty output'}`,
      );
    return path;
  };
  const managed = folder('DARWIN_USER_TEMP_DIR');
  const cache = folder('DARWIN_USER_CACHE_DIR');
  return [managed, '/tmp'].some((path) => realpathSync(path) === realpathSync(temporary))
    ? cache
    : temporary;
}

function remove(path: string) {
  rmSync(path, { recursive: true, force: true });
  rmSync(`${path}.owner`, { force: true });
}

function dead(path: string) {
  let marker = '';
  try {
    marker = readFileSync(`${path}.owner`, 'utf8');
  } catch {
    // Unreadable markers use the same age bound as an interrupted marker write.
  }
  const pid = Number(marker);
  if (!/^[0-9]+$/.test(marker) || !Number.isSafeInteger(pid) || pid <= 0)
    return statSync(path).mtimeMs < Date.now() - 24 * 60 * 60 * 1000;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return true;
    if (code === 'EPERM') return false;
    throw error;
  }
}

export function warn(path: string, error: unknown) {
  console.error(`warning: scratch cleanup failed for ${path}; ${error}`);
}

function reap(directory: string) {
  try {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^proof-(sandbox|declarations)-[a-zA-Z0-9]{6}$/.test(entry.name))
        continue;
      const path = join(directory, entry.name);
      try {
        if (dead(path)) remove(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') warn(path, error);
      }
    }
  } catch (error) {
    warn(directory, error);
  }
}

export class Scratch {
  readonly path: string;

  constructor(prefix: 'proof-sandbox-' | 'proof-declarations-') {
    if (root === undefined) {
      root = selectRoot();
      for (const directory of new Set([root, tmpdir()])) reap(directory);
    }
    this.path = mkdtempSync(join(root, prefix));
    writeFileSync(`${this.path}.owner`, String(process.pid));
  }

  async closeAsync() {
    await rm(this.path, { recursive: true, force: true });
    await rm(`${this.path}.owner`, { force: true });
  }

  close() {
    remove(this.path);
  }
}
