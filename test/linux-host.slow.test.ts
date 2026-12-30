import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Machine } from './support/machine';
import { MachineRepository } from './support/machine-repository';

const fixture = new MachineRepository();
afterAll(() => fixture.close());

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
  await fixture.start();
  const { machine, pg, address, head } = fixture;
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
  expect(
    await pg.connect(pg.url)`SELECT host FROM workers WHERE project = 'machine-one'`,
  ).toHaveLength(2);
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
