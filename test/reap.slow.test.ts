import { expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { alive, fixture, task } from './support/jobs';

test('scratch allocation reaps dead owners and old unmarked folders, warning and continuing', async () => {
  const f = fixture({
    target: task('pwd > scratch/path; cat "$PWD.owner" > scratch/owner'),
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
      name: true,
      owner: String(child.pid),
      closed: [false, false],
    });
  } finally {
    chmodSync(join(stuck, 'nested'), 0o755);
  }
});
