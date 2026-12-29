import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, killGroup, spawn, task, until } from './support/jobs';
import { waitFile } from './support/wait-file';

test.skipIf(process.platform !== 'linux')(
  'a killed group member that nobody reaps does not hold the run',
  async () => {
    const f = fixture({ a: task('sleep 60 & echo $! > scratch/pid') });
    const { child, output } = spawn(f);
    const bound = setTimeout(() => child.kill('SIGKILL'), 20000);
    const code = await child.exited;
    clearTimeout(bound);
    const [out, err] = await output;
    expect(code, err + out).toBe(0);
    expect(out).toContain('killed 1 processes left by a');
    expect(out).toContain('green a; proof published');
    expect(f.rows()).toMatchObject([{ outcome: 'green' }]);
    // Under a reaping PID 1 the member vanishes and this case would prove nothing.
    expect(readFileSync(`/proc/${f.read('pid').trim()}/stat`, 'utf8')).toMatch(/\) Z /);
  },
);

test.skipIf(process.platform !== 'linux')(
  'a zombie run owner releases dead task core reservations to a replacement',
  async () => {
    const f = fixture({
      a: task(`touch scratch/ready; ${waitFile('scratch', 'release', 0.05)}`),
    });
    const env = { ...f.env, PROOF_CPUS: '1' };
    const cli = new URL('../src/cli.ts', import.meta.url).pathname;
    const parent = Bun.spawn(
      [
        process.execPath,
        '-e',
        `
      import { writeFileSync } from 'node:fs';
      const child = Bun.spawn([process.execPath, ${JSON.stringify(cli)}, 'run'], {
        detached: true, stdio: ['ignore', 'ignore', 'ignore'],
      });
      writeFileSync('scratch/owner', String(child.pid));
      setInterval(() => {}, 1000);
    `,
      ],
      { cwd: f.repo.path, env: f.repo.cliEnv(env), stdio: ['ignore', 'ignore', 'ignore'] },
    );
    let owner: number | undefined;
    let group: number | undefined;
    let replacement: ReturnType<typeof f.repo.spawnCli> | undefined;
    try {
      await until(() => f.has('owner') && f.has('ready'));
      owner = Number(f.read('owner'));
      using db = new Database(join(env.PROOF_STATE_DIR, 'core-budget.db'));
      db.exec('PRAGMA busy_timeout = 5000');
      const read = () =>
        db
          .query<{ owner: number; pgid: number | null; price: number }, []>(
            'SELECT owner, pgid, price FROM claims',
          )
          .get();
      // The task can touch its marker before the run records the group it started.
      await until(() => read()?.pgid != null);
      const claim = read();
      expect(claim).toEqual({ owner, pgid: expect.any(Number), price: 1 });
      group = claim?.pgid ?? undefined;
      process.kill(owner, 'SIGSTOP');
      parent.kill('SIGKILL');
      await parent.exited;
      process.kill(owner, 'SIGKILL');
      if (group) killGroup(group);
      await until(() => /\) Z /.test(readFileSync(`/proc/${owner}/stat`, 'utf8')));
      f.mark('release');
      replacement = f.repo.spawnCli(['run'], env);
      const output = Promise.all([
        new Response(replacement.stdout).text(),
        new Response(replacement.stderr).text(),
      ]);
      const bound = setTimeout(() => replacement?.kill('SIGKILL'), 8000);
      const code = await replacement.exited;
      clearTimeout(bound);
      const [out, err] = await output;
      expect(code, out + err).toBe(0);
      expect(out).toContain('green a; proof published');
      expect(f.rows()).toMatchObject([{ outcome: 'green' }]);
      expect(db.query('SELECT * FROM claims').all()).toHaveLength(0);
    } finally {
      parent.kill('SIGKILL');
      await parent.exited;
      if (owner) process.kill(owner, 'SIGKILL');
      if (group) killGroup(group);
      replacement?.kill('SIGKILL');
      await replacement?.exited;
    }
  },
);
