import { afterAll, beforeAll, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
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
    env: { TOKEN: secret, PATH: '/usr/local/bin:/usr/bin:/bin' },
  },
  fresh: { repo: 'ssh://git@localhost/srv/candidate.git', fresh: true },
};
const extra = { samehost: { repo: 'git@localhost:/srv/second.git' } };
const proof = '/home/proof/proof-host';
const hostfile = '/home/proof/.config/proof/host.yaml';
const events = '/run/fixture-service.events';
let publicKey = '';
beforeAll(async () => {
  await Machine.prepare();
  await fixture.start();
  fixture.github();
}, 180_000);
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
async function until(check: () => boolean | Promise<boolean>) {
  const end = Date.now() + 8000;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('machine observation deadline');
    await Bun.sleep(100);
  }
}

test('an unreachable machine fails at connect before provisioning', async () => {
  const offline = new Machine(mkdtempSync(join(tmpdir(), 'linux-host-')));
  offline.settings({});
  writeFileSync(join(offline.scratch, 'config/proof/store-owner'), fixture.pg.url);
  writeFileSync(
    join(offline.scratch, '.ssh/config'),
    'Host machine\n  HostName 127.0.0.1\n  Port 1\n',
  );
  const result = await offline.run();
  expect(result.code).not.toBe(0);
  expect(result.err).toContain('connect');
});

test.each(['https', 'ssh'])('%s credentials are rejected before SSH', async (scheme) => {
  const offline = new Machine(mkdtempSync(join(tmpdir(), 'linux-host-')));
  offline.settings({ bad: { repo: `${scheme}://git:url-marker@example.invalid/repo` } });
  writeFileSync(
    join(offline.scratch, '.ssh/config'),
    'Host machine\n  HostName 127.0.0.1\n  Port 1\n',
  );
  const result = await offline.run();
  expect(result.err).toContain("worker 'bad': credential-bearing repository refused");
  expect(result.out + result.err).not.toContain('url-marker');
});

test('two workers that would share one store row are refused before SSH', async () => {
  const offline = new Machine(mkdtempSync(join(tmpdir(), 'linux-host-')));
  const repo = 'git@github.com:fixture/second.git';
  offline.settings({ one: { repo }, two: { repo: `ssh://${repo.replace(':', '/')}` } });
  const result = await offline.run();
  expect(result.err).toContain("worker 'two': same repository and kind as 'one'");
});

test('remote key requests cannot spend GitHub authority outside configured registrations', async () => {
  const remote = new Machine(mkdtempSync(join(tmpdir(), 'linux-host-')));
  remote.settings(
    { allowed: { repo: 'git@github.com:fixture/second.git' } },
    'store.invalid:5432',
    'authcheck',
  );
  writeFileSync(join(remote.scratch, 'config/proof/store-owner'), fixture.pg.url);
  mkdirSync(join(remote.scratch, 'bin'));
  remote.env.PATH = `${remote.scratch}/bin:${process.env.PATH}`;
  const key = machine.exec(['cat', '/etc/ssh/ssh_host_ed25519_key.pub']);
  for (const request of [
    { host: 'github.com', path: 'fixture/unconfigured', publicKey: key },
    { host: 'github.com', path: 'fixture/second.git' },
    { host: 'github.com', path: 'fixture/second.git', publicKey: '' },
    { host: 'github.com', path: 'fixture/second.git', publicKey: 'invalid' },
  ]) {
    writeFileSync(
      join(remote.scratch, 'bin/ssh'),
      `#!${process.execPath}
const command = process.argv.at(-1);
if (command.includes('/etc/os-release')) { console.log('absent'); process.exit(0); }
console.log('key: ' + ${JSON.stringify(JSON.stringify(request))}); process.exit(75);
`,
    );
    writeFileSync(
      join(remote.scratch, 'bin/gh'),
      `#!/bin/sh\necho called >> '${remote.scratch}/github-called'\necho '[]'\n`,
    );
    for (const tool of ['ssh', 'gh']) chmodSync(join(remote.scratch, 'bin', tool), 0o755);
    const refused = await remote.run([], 'add', 'authcheck');
    expect(refused.code, JSON.stringify(refused)).not.toBe(0);
    expect(refused.err).toContain('repository access: invalid registration request');
    expect(existsSync(join(remote.scratch, 'github-called'))).toBe(false);
  }
});

test('unsupported OS and mismatched login refuse before provisioning', async () => {
  const other = new Machine(mkdtempSync(join(tmpdir(), 'linux-host-')));
  try {
    await other.start();
    other.settings({});
    writeFileSync(join(other.scratch, 'config/proof/store-owner'), fixture.pg.url);
    const original = other.exec(['cat', '/etc/os-release']);
    for (const [id, version] of [
      ['ubuntu', '24.10'],
      ['debian', '24.04'],
    ]) {
      other.put('/etc/os-release', `ID=${id}\nVERSION_ID=${version}\n`);
      const refused = await other.run();
      expect(refused.code, JSON.stringify(refused)).not.toBe(0);
      expect(refused.err).toContain('os: machine must be Ubuntu 24.04');
      expect(other.exec(['sh', '-c', 'getent passwd proof || true'])).toBe('');
    }
    other.put('/etc/os-release', original);
    for (const [user, endpoint] of [
      ['proof_test', 'wrong:5432'],
      ['wrong', 'store.invalid:5432'],
    ]) {
      const store = `postgres://${user}:synthetic-login-marker@${endpoint}/database\n`;
      other.put('/home/proof/.config/proof/store', store);
      const mismatch = await other.run();
      expect(mismatch.code, JSON.stringify(mismatch)).not.toBe(0);
      expect(mismatch.err).toContain(
        'login: missing or mismatched /home/proof/.config/proof/store',
      );
      expect(mismatch.err + mismatch.out).not.toContain('synthetic-login-marker');
      expect(other.exec(['cat', '/home/proof/.config/proof/store'])).toBe(store.trim());
      expect(other.exec(['sh', '-c', 'getent passwd proof || true'])).toBe('');
    }
  } finally {
    other.close();
  }
});

test('an SSH repository stops with its machine-made public key and resumes with that identity', async () => {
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
  try {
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
      expect(argv).not.toContain(new URL(read('/home/proof/.config/proof/store')).password);
      expect(argv).not.toContain('BEGIN OPENSSH PRIVATE KEY');
    }
  } finally {
    machine.exec(['unlink', '/home/proof/tools-pause']);
  }
  const failed = await pending;
  expect(failed.code).not.toBe(0);
  expect(failed.out).toContain('worker ordinary tools/setup failed');
  expect(failed.out).toContain('/var/log/proof-linux-host/');
  expect(failed.out + failed.err).not.toContain(secret);
  expect(machine.exec(['sh', '-c', `test ! -f ${hostfile} && echo absent`])).toBe('absent');
  noSudo();
});

test('readiness refuses foreign live workers when this machine cannot start its own', async () => {
  machine.exec(['unlink', '/home/proof/tools-fail']);
  machine.put('/home/proof/dirty-workers', 'yes');
  const sql = fixture.pg.connect(fixture.pg.url);
  for (const host of ['elsewhere', 'fresh:elsewhere'])
    await sql`INSERT INTO workers (project, host, platform, capacity, claimed, proof_version, seen_at)
      VALUES ('machine-one', ${host}, 'linux', 1, 0, '0.0.0', clock_timestamp())`;
  let result: Awaited<ReturnType<typeof machine.run>>;
  try {
    result = await machine.run();
  } finally {
    machine.exec(['unlink', '/home/proof/workers/ordinary/untracked-blocker']);
    machine.exec(['unlink', '/home/proof/dirty-workers']);
  }
  expect(result.code).not.toBe(0);
  expect(result.out).toContain('readiness failed');
});

test('retry provisions live workers; real systemd, Docker/firewall and reboot need the sprint droplet', async () => {
  green(await machine.run());
  expect(asproof(['git', '-C', proof, 'rev-parse', 'HEAD'])).toBe(fixture.head);
  expect(read('/home/proof/tools-count').split('\n')).toHaveLength(2);
  expect(machine.exec(['sh', '-c', 'cat /home/proof/.ssh/proof-*.pub'])).toBe(publicKey);
  expect(asproof(['id', '-Gn']).split(' ')).toContain('docker');
  expect(asproof(['readlink', '-f', '/usr/local/bin/bunx'])).toBe('/usr/local/bin/bun');
  for (const file of [`${proof}/package.json`, '/home/proof/workers/ordinary/input'])
    expect(machine.exec(['stat', '-c', '%a', file])).toBe('644');
  expect(read('/home/proof/tools-umask')).toBe('0022');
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
  const host = machine.exec(['hostname']);
  expect(
    await fixture.pg.connect(
      fixture.pg.url,
    )`SELECT host FROM workers WHERE project = 'machine-one' AND host IN (${host}, ${`fresh:${host}`})`,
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

test('a second repository on the same SSH host gets its own identity and alias', async () => {
  fixture.second();
  configure({ ...workers, ...extra });
  const before = snapshot();
  const denied = await machine.run();
  expect(denied.code).not.toBe(0);
  const request = JSON.parse(
    denied.out
      .split('\n')
      .find((line) => line.startsWith('key: '))
      ?.slice(5) ?? '{}',
  );
  expect(request.publicKey).not.toBe(publicKey);
  fixture.authorize(request.publicKey);
  const added = await machine.run();
  green(added);
  expect(added.out).toContain('Dimension simulator: unavailable');
  expect(read(hostfile)).toStartWith(before[0] as string);
  expect(snapshot().slice(4)).toEqual(before.slice(4));
  configure({ ...workers, ordinary: { ...workers.ordinary, repo: extra.samehost.repo } });
  const moved = await machine.run();
  expect(moved.code).not.toBe(0);
  expect(moved.out).toContain('worker ordinary tools/setup failed');
  configure({ ...workers, ...extra });
  expect(machine.exec(['sh', '-c', 'ls /home/proof/.ssh/proof-repositories | wc -l'])).toBe('2');
});

test('GitHub registration adds only the new repository and requests a read-only deploy key', async () => {
  configure({
    ...workers,
    ...extra,
    third: { repo: 'git@github.com:fixture/second.git' },
    fourth: { repo: 'ssh://git@github.com/fixture/second.git', branch: 'work', fresh: true },
  });
  const before = snapshot();
  green(await machine.run());
  const calls = readFileSync(join(machine.scratch, 'gh-calls'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const registration = calls.find((call) => call.input?.key);
  expect(calls.filter((call) => call.input?.key)).toHaveLength(1);
  expect(registration.args).toContain('repos/fixture/second/keys');
  expect(registration.input.read_only).toBe(true);
  expect(registration.input.key).toStartWith('ssh-ed25519 ');
  expect(calls.flatMap((call) => call.args)).not.toContain('--allow-write');
  expect(snapshot().slice(1, 2)).toEqual(before.slice(1, 2));
  expect(read(hostfile)).toStartWith(before[0] as string);
  expect(snapshot().slice(4)).toEqual(before.slice(4));
  expect(read(hostfile)).toContain('third');
  expect(asproof(['git', '-C', '/home/proof/workers/fourth', 'config', 'branch.work.remote'])).toBe(
    'origin',
  );
  expect(machine.exec(['sh', '-c', 'ls /home/proof/.ssh/proof-repositories | wc -l'])).toBe('3');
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

test('add after remove restores GitHub access and completes a posted fetch', async () => {
  configure({ third: { repo: 'git@github.com:fixture/second.git' } });
  green(await machine.run());
  const before = read(hostfile);
  const key = read('/home/git/.ssh/authorized_keys');
  green(await machine.run([], 'remove'));
  expect(read('/home/git/.ssh/authorized_keys')).not.toBe(key);
  green(await machine.run());
  expect(read(hostfile)).toBe(before);
  expect(read('/home/git/.ssh/authorized_keys')).toContain(key.trim().split('\n').at(-1) ?? '');
  const post = asproof([
    'sh',
    '-c',
    `cd /home/proof/workers/third && bun --no-env-file ${proof}/src/cli.ts post --on linux --tasks check`,
  ]);
  expect(post).toContain('posted');
  const sql = fixture.pg.connect(fixture.pg.url);
  let outcome: string | null = null;
  await until(async () => {
    outcome = (await sql`SELECT outcome FROM jobs WHERE project = 'machine-three'`)[0]?.outcome;
    return outcome != null;
  });
  expect((await sql`SELECT outcome FROM jobs WHERE project = 'machine-three'`)[0]?.outcome).toBe(
    'green',
  );
});

test('remove deletes GitHub keys by exact title across pages, keeps unrelated keys, and repeats', async () => {
  configure({ ...workers, third: { repo: 'git@github.com:fixture/second.git' } });
  const keys = join(machine.scratch, 'gh-keys');
  writeFileSync(
    keys,
    JSON.stringify({
      'repos/fixture/second/keys': [
        { id: 9, title: 'proof another-machine', key: 'unrelated' },
        { id: 7, title: 'proof test', key: 'owned' },
        { id: 4, title: 'proof test', key: 'also owned' },
      ],
    }),
  );
  const removed = await machine.run([], 'remove');
  green(removed);
  expect(removed.out).toContain('github: checked fixture/second');
  expect(JSON.parse(readFileSync(keys, 'utf8'))['repos/fixture/second/keys']).toEqual([
    { id: 9, title: 'proof another-machine', key: 'unrelated' },
  ]);
  const calls = readFileSync(join(machine.scratch, 'gh-calls'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  for (const call of calls.filter((call) => !call.args.includes('--method'))) {
    expect(call.args).toContain('--paginate');
    expect(call.args).toContain('--slurp');
  }
  const repeated = await machine.run([], 'remove');
  green(repeated);
  expect(repeated.out).toContain('nothing to do');
});
