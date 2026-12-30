import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Machine } from './support/machine';
import { MachineRepository } from './support/machine-repository';

const fixture = new MachineRepository();
const machine = fixture.machine;
const secret = `env-marker spaces 'quotes' "double"\nnext-line`;
const workers = {
  ordinary: {
    repo: 'git@localhost:/srv/candidate.git',
    tools: 'scripts/tools',
    env: { TOKEN: secret },
  },
  fresh: { repo: 'git@localhost:/srv/candidate.git', fresh: true },
};
const proof = '/home/proof/proof-host';
const hostfile = '/home/proof/.config/proof/host.yaml';
const events = '/run/fixture-service.events';
let publicKey = '';
afterAll(() => fixture.close());
const read = (path: string) => machine.exec(['cat', path]);
const asproof = (args: string[]) => machine.exec(['runuser', '-u', 'proof', '--', ...args]);
const configure = (value: unknown = workers) => machine.settings(value, `${fixture.address}:5432`);
function green(result: { code: number; out: string; err: string }) {
  const localLog = /log: (.+)\n/.exec(result.err)?.[1];
  const local = localLog?.startsWith(machine.scratch) ? readFileSync(localLog, 'utf8') : '';
  const diagnostic = result.code
    ? machine
        .exec([
          'sh',
          '-c',
          'cat /var/log/proof-linux-host/* /var/log/fixture-service.log 2>/dev/null || true',
        ])
        .replaceAll('synthetic-login-marker', '[redacted]')
        .replaceAll(secret, '[redacted]')
    : '';
  expect(result.code, JSON.stringify({ ...result, diagnostic, local })).toBe(0);
}
function noSudo() {
  expect(
    machine.exec([
      'sh',
      '-c',
      'if runuser -u proof -- sudo -n true 2>/dev/null; then echo allowed; else echo refused; fi',
    ]),
  ).toBe('refused');
}
async function until(check: () => boolean) {
  const end = Date.now() + 8000;
  while (!check()) {
    if (Date.now() > end) throw new Error('machine observation deadline');
    await Bun.sleep(100);
  }
}

test('an unreachable machine fails at connect before provisioning', async () => {
  const offline = new Machine(mkdtempSync(join(tmpdir(), 'linux-host-')));
  offline.settings({});
  writeFileSync(
    join(offline.scratch, '.ssh/config'),
    'Host machine\n  HostName 127.0.0.1\n  Port 1\n',
  );
  const result = await offline.run();
  expect(result.code).not.toBe(0);
  expect(result.err).toContain('connect');
});

test('unsupported OS and absent or mismatched login refuse before provisioning', async () => {
  const other = new Machine(mkdtempSync(join(tmpdir(), 'linux-host-')));
  try {
    await other.start();
    other.settings({});
    const original = other.exec(['cat', '/etc/os-release']);
    other.put('/etc/os-release', 'ID=debian\nVERSION_ID=12\n');
    expect((await other.run()).err).toContain('os: machine must be Ubuntu 24.04');
    other.put('/etc/os-release', original);
    expect((await other.run()).err).toContain('/home/proof/.config/proof/store');
    other.put(
      '/home/proof/.config/proof/store',
      'postgres://user:synthetic-login-marker@wrong:5432/database\n',
    );
    const mismatch = await other.run();
    expect(mismatch.err).toContain('/home/proof/.config/proof/store');
    expect(mismatch.err + mismatch.out).not.toContain('synthetic-login-marker');
    expect(other.exec(['sh', '-c', 'getent passwd proof || true'])).toBe('');
  } finally {
    other.close();
  }
});

test('an SSH repository stops with its machine-made public key and resumes with that identity', async () => {
  await fixture.start();
  configure();
  const denied = await machine.run();
  expect(denied.code).not.toBe(0);
  const request = JSON.parse(
    denied.out
      .split('\n')
      .find((line) => line.startsWith('key: '))
      ?.slice(5) ?? '{}',
  );
  expect(request.repo).toBe(workers.ordinary.repo);
  expect(request.publicKey).toStartWith('ssh-ed25519 ');
  publicKey = request.publicKey;
  expect(denied.out + denied.err).not.toContain('PRIVATE KEY');
  fixture.authorize(publicKey);
  expect(machine.exec(['sh', '-c', `test ! -f ${hostfile} && echo absent`])).toBe('absent');
});

test('failed tools have scoped sudo, protect output and argv, and publish no worker', async () => {
  machine.put('/home/proof/tools-fail', 'fail');
  machine.put('/home/proof/tools-pause', 'pause');
  const pending = machine.run();
  await until(
    () =>
      machine.exec(['sh', '-c', 'test -f /home/proof/tools-started && echo ready || true']) ===
      'ready',
  );
  noSudo();
  expect(read('/home/proof/tools-uid')).toBe(asproof(['id', '-u']));
  expect(read('/var/lib/proof-tools-root')).toBe('0');
  for (const argv of [
    machine.exec(['ps', '-eo', 'args=']),
    Bun.spawnSync(['ps', '-axo', 'command=']).stdout.toString(),
  ]) {
    expect(argv).not.toContain(secret);
    expect(argv).not.toContain('synthetic-login-marker');
    expect(argv).not.toContain('BEGIN OPENSSH PRIVATE KEY');
  }
  machine.exec(['unlink', '/home/proof/tools-pause']);
  const failed = await pending;
  expect(failed.code).not.toBe(0);
  expect(failed.out).toContain('worker ordinary tools/setup failed');
  expect(failed.out).toContain('/var/log/proof-linux-host/');
  expect(failed.out + failed.err).not.toContain(secret);
  expect(machine.exec(['sh', '-c', `test ! -f ${hostfile} && echo absent`])).toBe('absent');
  noSudo();
});

test('retry provisions live workers; real systemd, Docker/firewall and reboot need the sprint droplet', async () => {
  machine.exec(['unlink', '/home/proof/tools-fail']);
  green(await machine.run());
  expect(asproof(['git', '-C', proof, 'rev-parse', 'HEAD'])).toBe(fixture.head);
  expect(read('/home/proof/tools-count').split('\n')).toHaveLength(2);
  expect(machine.exec(['sh', '-c', 'cat /home/proof/.ssh/proof-*.pub'])).toBe(publicKey);
  expect(asproof(['id', '-Gn']).split(' ')).toContain('docker');
  for (const name of ['ordinary', 'fresh']) {
    const doctor = asproof([
      'sh',
      '-c',
      `cd /home/proof/workers/${name}; bun --no-env-file src/cli.ts doctor`,
    ]);
    expect(doctor).toContain(`Store: postgres://${fixture.address}:5432`);
    expect(doctor).toContain('Reachability: reachable');
    expect(doctor).toMatch(/Worker: .*; live;/);
  }
  expect(
    await fixture.pg.connect(
      fixture.pg.url,
    )`SELECT host FROM workers WHERE project = 'machine-one'`,
  ).toHaveLength(2);
  noSudo();
});

function snapshot() {
  return [
    read(hostfile),
    read('/home/proof/tools-count'),
    read(events),
    machine.exec([
      'sh',
      '-c',
      'find /home/proof/.ssh -maxdepth 1 -type f -name "proof-*" -exec sha256sum {} + | sort',
    ]),
    ...['ordinary', 'fresh'].map((name) =>
      asproof(['git', '-C', `/home/proof/workers/${name}`, 'show', '--format=%H', '--no-patch']),
    ),
  ];
}
test('unchanged settings preserve existing workers, keys, tools and host processes', async () => {
  const before = snapshot();
  green(await machine.run());
  expect(snapshot()).toEqual(before);
});

test('GitHub registration adds only the new repository and requests a read-only deploy key', async () => {
  fixture.github();
  configure({ ...workers, third: { repo: 'git@github.com:fixture/second.git' } });
  const before = snapshot();
  green(await machine.run());
  const calls = readFileSync(join(machine.scratch, 'gh-calls'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const registration = calls.find((call) => call.input?.key);
  expect(registration.args).toContain('repos/fixture/second/keys');
  expect(registration.input.read_only).toBe(true);
  expect(registration.input.key).toStartWith('ssh-ed25519 ');
  expect(calls.flatMap((call) => call.args)).not.toContain('--allow-write');
  expect(snapshot().slice(1, 2)).toEqual(before.slice(1, 2));
  expect(read(hostfile)).toContain('third');
  expect(machine.exec(['sh', '-c', 'ls /home/proof/.ssh/proof-repositories | wc -l'])).toBe('2');
  const registrations = readFileSync(join(machine.scratch, 'gh-calls'), 'utf8');
  green(await machine.run());
  expect(readFileSync(join(machine.scratch, 'gh-calls'), 'utf8')).toBe(registrations);
});

test('the unit restarts the host after drain and a service-manager restart', async () => {
  const before = read(events);
  asproof(['bun', '--no-env-file', `${proof}/src/cli.ts`, 'host', '--drain']);
  await until(() => read(events) !== before);
  green(await machine.run());
  const after = read(events);
  machine.exec(['sh', '-c', 'kill -TERM "$(tail -n 1 /run/fixture-service.events)"']);
  await until(() => read(events) !== after);
  green(await machine.run());
});

test('an explicit proof ref installs that commit and omitting it returns to the version tag', async () => {
  const candidate = fixture.next();
  green(await machine.run(['--proof-ref', candidate]));
  expect(asproof(['git', '-C', proof, 'rev-parse', 'HEAD'])).toBe(candidate);
  green(await machine.run());
  expect(asproof(['git', '-C', proof, 'rev-parse', 'HEAD'])).toBe(fixture.head);
});
