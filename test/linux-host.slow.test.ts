import { expect, test } from 'bun:test';
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pkg from '../package.json';
import { postgres } from '../src/postgres';
import { initialize } from '../src/store-schema';
import { Machine } from './support/machine';
import { Postgres } from './support/postgres';
import { Repo } from './support/repo';

test('an unreachable machine fails at connect before provisioning', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'linux-host-'));
  mkdirSync(join(scratch, 'proof/machines'), { recursive: true });
  writeFileSync(
    join(scratch, 'proof/machines/offline.yaml'),
    JSON.stringify({
      ssh: '127.0.0.1',
      store: 'store.invalid:5432',
      workers: {},
    }),
  );
  writeFileSync(join(scratch, 'ssh-config'), 'Host *\n  Port 1\n');
  const result = Bun.spawnSync(
    [
      process.execPath,
      '--no-env-file',
      new URL('../scripts/linux-host', import.meta.url).pathname,
      'add',
      'offline',
    ],
    {
      cwd: scratch,
      env: { ...process.env, XDG_CONFIG_HOME: scratch, HOME: scratch },
      timeout: 15000,
    },
  );
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr.toString()).toContain('connect');
});

test('provisions live workers over SSH; real systemd, Docker/firewall and reboot need the sprint droplet', async () => {
  const machine = new Machine(mkdtempSync(join(tmpdir(), 'linux-host-')));
  const pg = new Postgres();
  const source = new Repo();
  try {
    await machine.start();
    await pg.start();
    const backend = postgres(pg.url);
    await initialize(backend);
    await backend.close();
    const sql = pg.connect(pg.url);
    await sql.unsafe(
      "CREATE ROLE machine LOGIN PASSWORD 'synthetic-login-marker'; GRANT USAGE ON SCHEMA public TO machine; GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO machine; GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO machine",
    );
    const address = pg.exec([], ['hostname', '-i']).toString().trim();
    const login = `postgres://machine:synthetic-login-marker@${address}:5432/postgres`;
    machine.put('/home/proof/.config/proof/store', `${login}\n`);
    cpSync(new URL('../src', import.meta.url), join(source.path, 'src'), { recursive: true });
    cpSync(new URL('../package.json', import.meta.url), join(source.path, 'package.json'));
    mkdirSync(join(source.path, 'scripts'));
    cpSync(
      new URL('../scripts/linux-host-settings.ts', import.meta.url),
      join(source.path, 'scripts/linux-host-settings.ts'),
    );
    const head = source.commit({
      'proof.yaml': JSON.stringify({
        version: 1,
        project: 'machine-one',
        tasks: { check: { run: 'true', inputs: ['input'] } },
      }),
      input: 'one',
    });
    source.git('tag', `v${pkg.version}`);
    machine.exec(['mkdir', '-p', '/srv/candidate.git']);
    const copy = Bun.spawnSync([
      'docker',
      'cp',
      `${source.path}/.`,
      `${machine.id}:/srv/candidate.git`,
    ]);
    expect(copy.exitCode, copy.stderr.toString()).toBe(0);
    machine.exec(['chmod', '-R', 'a+rX', '/srv/candidate.git']);
    machine.exec(['chown', '-R', 'git:git', '/srv/candidate.git']);
    machine.exec(['mkdir', '-p', '/home/proof/.ssh']);
    machine.exec(['ssh-keygen', '-t', 'ed25519', '-N', '', '-f', '/home/proof/.ssh/bootstrap']);
    machine.put(
      '/home/git/.ssh/authorized_keys',
      machine.exec(['cat', '/home/proof/.ssh/bootstrap.pub']),
    );
    machine.exec(['chown', '-R', 'git:git', '/home/git/.ssh']);
    machine.put(
      '/home/proof/.ssh/config',
      'Host *\n  IdentityFile /home/proof/.ssh/bootstrap\n  HostKeyAlias fixture\n  StrictHostKeyChecking yes\n',
    );
    machine.put(
      '/home/proof/.ssh/known_hosts',
      `fixture ${machine.exec(['cat', '/etc/ssh/ssh_host_ed25519_key.pub'])}\n`,
    );
    machine.exec([
      'git',
      'config',
      '--system',
      'url.git@localhost:/srv/candidate.git.insteadOf',
      'https://github.com/paulingalls/proof.git',
    ]);
    const workers = {
      ordinary: { repo: 'git@localhost:/srv/candidate.git' },
      fresh: { repo: 'git@localhost:/srv/candidate.git', fresh: true },
    };
    machine.settings(workers, `${address}:5432`);
    const result = await machine.run();
    const diagnostic = result.code
      ? machine
          .exec([
            'sh',
            '-c',
            'cat /var/log/proof-linux-host/* /var/log/fixture-service.log 2>/dev/null || true',
          ])
          .replaceAll('synthetic-login-marker', '[redacted]')
      : '';
    expect(result.code, JSON.stringify({ ...result, diagnostic })).toBe(0);
    expect(
      machine.exec([
        'runuser',
        '-u',
        'proof',
        '--',
        'git',
        '-C',
        '/home/proof/proof-host',
        'rev-parse',
        'HEAD',
      ]),
    ).toBe(head);
    for (const name of ['ordinary', 'fresh']) {
      const doctor = machine.exec([
        'runuser',
        '-u',
        'proof',
        '--',
        'sh',
        '-c',
        `cd /home/proof/workers/${name}; bun --no-env-file src/cli.ts doctor`,
      ]);
      expect(doctor).toContain(`Store: postgres://${address}:5432`);
      expect(doctor).toContain('Reachability: reachable');
      expect(doctor).toMatch(/Worker: .*; live;/);
    }
    expect(await sql`SELECT host FROM workers WHERE project = 'machine-one'`).toHaveLength(2);
  } finally {
    machine.close();
    await pg.close();
    source.close();
  }
});

test('unsupported OS and absent login refuse before any provisioning change', async () => {
  const machine = new Machine(mkdtempSync(join(tmpdir(), 'linux-host-')));
  try {
    await machine.start();
    machine.settings({});
    const original = machine.exec(['cat', '/etc/os-release']);
    machine.put('/etc/os-release', 'ID=debian\nVERSION_ID=12\n');
    const os = await machine.run();
    expect(os.code).not.toBe(0);
    expect(os.err).toContain('os: machine must be Ubuntu 24.04');
    expect(machine.exec(['sh', '-c', 'getent passwd proof || true'])).toBe('');
    machine.put('/etc/os-release', original);
    const login = await machine.run();
    expect(login.code).not.toBe(0);
    expect(login.err).toContain('/home/proof/.config/proof/store');
    expect(machine.exec(['sh', '-c', 'getent passwd proof || true'])).toBe('');
  } finally {
    machine.close();
  }
});
