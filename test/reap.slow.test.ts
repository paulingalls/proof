import { expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { alive, fixture, task } from './support/jobs';

test('scratch allocation reaps dead owners and old unmarked folders, warning and continuing', async () => {
  const f = fixture({
    target: task(
      'pwd > scratch/path; cat "$PWD.owner" > scratch/owner; printf %s "$TMPDIR" > scratch/tmp',
    ),
  });
  const dead = Bun.spawn(['true']);
  await dead.exited;
  expect(alive(dead.pid)).toBe(false);
  const plant = (name: string, hours: number, owner?: number) => {
    const path = join(f.env.TMPDIR, name);
    mkdirSync(join(path, 'nested'), { recursive: true });
    writeFileSync(join(path, 'nested', 'payload'), 'data');
    if (owner !== undefined) writeFileSync(`${path}.owner`, String(owner));
    const time = new Date(Date.now() - hours * 60 * 60 * 1000);
    utimesSync(path, time, time);
    return path;
  };
  const removed: string[] = [];
  const kept: string[] = [];
  for (const prefix of ['proof-sandbox-', 'proof-declarations-']) {
    removed.push(plant(`${prefix}dead00`, 0, dead.pid), plant(`${prefix}old000`, 25));
    kept.push(plant(`${prefix}live00`, 25, process.pid), plant(`${prefix}young0`, 23));
  }
  kept.push(plant('unrelated-old000', 25));
  const stuck = plant('proof-sandbox-stuck0', 0, dead.pid);
  chmodSync(join(stuck, 'nested'), 0o555);
  try {
    const child = f.repo.spawnCli(['run'], f.env);
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const path = f.read('path').trim();
    const byName = (paths: string[], value: (path: string) => boolean[]) =>
      Object.fromEntries(paths.map((path) => [basename(path), value(path)]));
    const state = (path: string) => [existsSync(path), existsSync(`${path}.owner`)];
    expect(
      {
        code,
        removed: byName(removed, state),
        kept: byName(kept, state),
        warning: err.includes(`warning: scratch cleanup failed for ${stuck};`),
        cause: /EACCES|EPERM|ENOTEMPTY/.test(err),
        stuck: [existsSync(stuck), existsSync(`${stuck}.owner`)],
        parent: dirname(path),
        tmp: f.read('tmp'),
        name: /^proof-sandbox-[a-zA-Z0-9]{6}$/.test(basename(path)),
        owner: f.read('owner').trim(),
        closed: [existsSync(path), existsSync(`${path}.owner`)],
      },
      out + err,
    ).toEqual({
      code: 0,
      removed: byName(removed, () => [false, false]),
      kept: byName(kept, (path) => [true, path.includes('live00')]),
      warning: true,
      cause: true,
      stuck: [true, true],
      parent: realpathSync(f.env.TMPDIR),
      tmp: f.env.TMPDIR,
      name: true,
      owner: String(child.pid),
      closed: [false, false],
    });
  } finally {
    chmodSync(join(stuck, 'nested'), 0o755);
  }
});

const darwin = process.platform === 'darwin';
const folder = (name: string) => Bun.spawnSync(['/usr/bin/getconf', name]).stdout.toString().trim();

for (const unset of [false, true]) {
  test.skipIf(!darwin)(`managed macOS scratch redirects to cache; unset=${unset}`, async () => {
    const temp = folder('DARWIN_USER_TEMP_DIR');
    const cache = folder('DARWIN_USER_CACHE_DIR');
    const f = fixture({
      target: task(
        `bun -e 'require("fs").writeFileSync("scratch/location", JSON.stringify([process.cwd(), process.env.TMPDIR ?? null, require("fs").readFileSync(process.cwd()+".owner", "utf8")]))'`,
      ),
    });
    const dead = Bun.spawn(['true']);
    await dead.exited;
    const planted: { path: string; live: boolean }[] = [];
    try {
      if (!unset)
        for (const root of [temp, cache]) {
          for (const prefix of ['proof-sandbox-', 'proof-declarations-']) {
            for (const live of [false, true]) {
              const path = mkdtempSync(join(root, prefix));
              planted.push({ path, live });
              writeFileSync(`${path}.owner`, String(live ? process.pid : dead.pid));
            }
          }
        }
      const child = f.repo.spawnCli(['run'], {
        ...f.env,
        TMPDIR: unset ? undefined : temp,
        TMP: undefined,
        TEMP: undefined,
      });
      const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(code, out + err).toBe(0);
      const [path, tmp, owner] = JSON.parse(f.read('location'));
      expect(dirname(path)).toBe(realpathSync(cache));
      expect(basename(path)).toMatch(/^proof-sandbox-[a-zA-Z0-9]{6}$/);
      expect(tmp).toBe(unset ? null : temp);
      expect(owner).toBe(String(child.pid));
      expect([existsSync(path), existsSync(`${path}.owner`)]).toEqual([false, false]);
      for (const { path, live } of planted)
        expect([existsSync(path), existsSync(`${path}.owner`)], path).toEqual([live, live]);
    } finally {
      for (const { path } of planted) {
        rmSync(path, { recursive: true, force: true });
        rmSync(`${path}.owner`, { force: true });
      }
    }
  });
}

test.skipIf(!darwin)('failed getconf aborts before executing a task', () => {
  const f = fixture({ target: task('touch scratch/ran') });
  f.repo.write(
    'scratch/preload.ts',
    `
const spawn = Bun.spawnSync;
Bun.spawnSync = function(command, ...args) {
  if (Array.isArray(command) && command[0] === '/usr/bin/getconf') {
    console.error('injected getconf failure');
    return { exitCode: 1, stdout: Buffer.from(''), stderr: Buffer.from('lookup failed') };
  }
  return spawn.call(this, command, ...args);
};
`,
  );
  const result = f.repo.cli(['run'], {
    ...f.env,
    BUN_OPTIONS: `--preload=${join(f.repo.path, 'scratch/preload.ts')}`,
  });
  expect(result.err).toContain('injected getconf failure');
  expect(result.code).not.toBe(0);
  expect(result.err).toContain('getconf DARWIN_USER_TEMP_DIR failed: lookup failed');
  expect(f.has('ran')).toBe(false);
});
