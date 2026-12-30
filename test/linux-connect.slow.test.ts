import { afterAll, beforeAll, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Machine } from './support/machine';
import { MachineRepository } from './support/machine-repository';
import { Postgres, waitFor } from './support/postgres';

const fixture = new MachineRepository();
const machine = fixture.machine;
const mac = test.skipIf(process.platform !== 'darwin');
beforeAll(async () => {
  if (process.platform !== 'darwin') return;
  await Machine.prepare();
  await fixture.start();
}, 180_000);
afterAll(() => fixture.close());
test('machine names cannot be truncated into a shared Postgres login', async () => {
  const offline = new Machine(mkdtempSync(join(tmpdir(), 'linux-connect-name-')));
  const result = await offline.run([], 'add', 'a'.repeat(58));
  expect(result.err).toContain('63-byte proof_<name> store role');
});
mac(
  'remove without an answering machine preserves access; gone revokes it and repeats cleanly',
  async () => {
    const offline = new Machine(mkdtempSync(join(tmpdir(), 'linux-connect-gone-')));
    offline.settings({ github: { repo: 'git@github.com:fixture/second.git' } });
    fixture.github();
    fixture.tunnels();
    offline.env.PATH = machine.env.PATH;
    const keys = join(machine.scratch, 'gh-keys');
    writeFileSync(
      keys,
      JSON.stringify({
        'repos/fixture/second/keys': [{ id: 8, title: 'proof test', key: 'owned' }],
      }),
    );
    const state = join(offline.scratch, 'state/proof/machines/test');
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, 'login'), 'pending credential');
    writeFileSync(join(state, 'known_hosts'), 'saved pin');
    writeFileSync(join(state, 'tunnel'), 'private key sentinel');
    const agents = join(offline.scratch, 'Library/LaunchAgents');
    mkdirSync(agents, { recursive: true });
    const plist = join(agents, 'dev.proof.tunnel.test.plist');
    writeFileSync(plist, 'plist sentinel');
    writeFileSync(join(offline.scratch, 'config/proof/store-owner'), fixture.pg.url);
    writeFileSync(
      join(offline.scratch, '.ssh/config'),
      'Host machine\n HostName 127.0.0.1\n Port 1\n',
    );
    const sql = fixture.pg.connect(fixture.pg.url);
    await sql.unsafe('CREATE ROLE proof_test LOGIN');
    const handmade = await offline.run(['--gone'], 'remove');
    expect(handmade.err).toContain('proof_test was not made by this command');
    expect(readFileSync(keys, 'utf8')).toContain('proof test');
    await sql.unsafe("COMMENT ON ROLE proof_test IS 'made by scripts/linux-host'");
    const refused = await offline.run([], 'remove');
    expect(refused.err).toContain('--gone');
    expect(readFileSync(keys, 'utf8')).toContain('proof test');
    expect(readFileSync(plist, 'utf8')).toBe('plist sentinel');
    expect(readFileSync(join(state, 'login'), 'utf8')).toBe('pending credential');
    expect(await sql`SELECT 1 FROM pg_roles WHERE rolname = 'proof_test'`).toHaveLength(1);
    const bin = join(offline.scratch, 'bin');
    mkdirSync(bin);
    const ssh = join(bin, 'ssh');
    writeFileSync(ssh, `#!/bin/sh\necho contacted > '${offline.scratch}/ssh-contacted'\nexit 99\n`);
    chmodSync(ssh, 0o755);
    offline.env.PATH = `${bin}:${machine.env.PATH}`;
    const gone = await offline.run(['--gone'], 'remove');
    expect(gone.code, JSON.stringify(gone)).toBe(0);
    expect(existsSync(join(offline.scratch, 'ssh-contacted'))).toBe(false);
    expect(existsSync(plist)).toBe(false);
    expect(JSON.parse(readFileSync(keys, 'utf8'))['repos/fixture/second/keys']).toEqual([]);
    expect(await sql`SELECT 1 FROM pg_roles WHERE rolname = 'proof_test'`).toHaveLength(0);
    expect(existsSync(join(offline.scratch, 'state/proof/machines/test'))).toBe(false);
    const repeated = await offline.run(['--gone'], 'remove');
    expect(repeated.code, JSON.stringify(repeated)).toBe(0);
    expect(repeated.out).toContain('nothing to do');
  },
);
mac(
  'two tunnels use their own restricted keys and pinned transport, and doctor reaches each store',
  async () => {
    const secondFixture = new MachineRepository();
    const second = secondFixture.machine;
    fixture.tunnels();
    const agents = join(machine.scratch, 'Library/LaunchAgents');
    mkdirSync(agents, { recursive: true });
    const handwritten = join(agents, 'dev.proof.tunnel.plist');
    writeFileSync(handwritten, 'handwritten sentinel');
    try {
      await secondFixture.start();
      const config = readFileSync(join(machine.scratch, '.ssh/config'), 'utf8');
      const other = readFileSync(join(second.scratch, '.ssh/config'), 'utf8').replace(
        'Host machine',
        'Host second',
      );
      writeFileSync(join(machine.scratch, '.ssh/config'), `${config}\n${other}`);
      second.env.HOME = machine.env.HOME;
      second.env.XDG_CONFIG_HOME = machine.env.XDG_CONFIG_HOME;
      second.env.XDG_STATE_HOME = machine.env.XDG_STATE_HOME;
      second.env.PATH = machine.env.PATH;
      machine.settings({}, 'tunnel', 'one');
      machine.settings({}, 'tunnel', 'two', 'second');
      for (const [name, host] of [
        ['one', machine],
        ['two', second],
      ] as const) {
        const added = await host.run([], 'add', name);
        const diagnostics = added.code
          ? host.exec([
              'sh',
              '-c',
              'cat /var/log/proof-linux-host/* /var/log/fixture-service.log 2>/dev/null || true',
            ])
          : '';
        expect(added.code, JSON.stringify({ ...added, diagnostics })).toBe(0);
        await waitFor(async () => {
          const doctor = host.exec([
            'runuser',
            '-u',
            'proof',
            '--',
            'sh',
            '-c',
            'cd /home/proof/proof-host; exec /usr/local/bin/bun --no-env-file src/cli.ts doctor',
          ]);
          return doctor.includes('Reachability: reachable') && doctor.includes('127.0.0.1:15432');
        });
        const key = readFileSync(
          join(machine.scratch, `state/proof/machines/${name}/tunnel.pub`),
          'utf8',
        ).trim();
        const shell = Bun.spawnSync([
          '/usr/bin/ssh',
          '-F',
          '/dev/null',
          '-p',
          String(host.port),
          '-i',
          join(machine.scratch, `state/proof/machines/${name}/tunnel`),
          '-o',
          'IdentitiesOnly=yes',
          '-o',
          'BatchMode=yes',
          '-o',
          `UserKnownHostsFile=${join(machine.scratch, `state/proof/machines/${name}/known_hosts`)}`,
          'root@127.0.0.1',
          'echo shell-access',
        ]);
        expect(shell.exitCode).not.toBe(0);
        expect(shell.stdout.toString()).not.toContain('shell-access');
        expect(host.exec(['cat', '/root/.ssh/authorized_keys'])).toContain(
          `restrict,command="/bin/false",port-forwarding,permitlisten="127.0.0.1:15432" ${key}`,
        );
        expect(existsSync(join(machine.scratch, `state/proof/machines/${name}/known_hosts`))).toBe(
          true,
        );
      }
      expect(readFileSync(join(agents, 'dev.proof.tunnel.one.plist'), 'utf8')).not.toBe(
        readFileSync(join(agents, 'dev.proof.tunnel.two.plist'), 'utf8'),
      );
      expect(
        readFileSync(join(machine.scratch, 'state/proof/machines/one/tunnel.pub'), 'utf8'),
      ).not.toBe(
        readFileSync(join(machine.scratch, 'state/proof/machines/two/tunnel.pub'), 'utf8'),
      );
      expect(readFileSync(handwritten, 'utf8')).toBe('handwritten sentinel');
      const removed = await machine.run([], 'remove', 'one');
      expect(removed.code, JSON.stringify(removed)).toBe(0);
      expect(existsSync(join(agents, 'dev.proof.tunnel.one.plist'))).toBe(false);
      expect(second.exec(['cat', '/root/.ssh/authorized_keys'])).toContain('proof-tunnel two');
      const otherDoctor = second.exec([
        'runuser',
        '-u',
        'proof',
        '--',
        'sh',
        '-c',
        'cd /home/proof/proof-host; exec /usr/local/bin/bun --no-env-file src/cli.ts doctor',
      ]);
      expect(otherDoctor).toContain('Reachability: reachable');
      const removedTwo = await second.run([], 'remove', 'two');
      expect(removedTwo.code, JSON.stringify(removedTwo)).toBe(0);
      expect(second.exec(['cat', '/root/.ssh/authorized_keys'])).not.toContain('proof-tunnel two');
      expect(readFileSync(handwritten, 'utf8')).toBe('handwritten sentinel');
    } finally {
      for (const name of ['one', 'two']) {
        const plist = join(agents, `dev.proof.tunnel.${name}.plist`);
        if (existsSync(plist))
          Bun.spawnSync([join(machine.scratch, 'bin/launchctl'), 'bootout', 'gui/fixture', plist]);
      }
      await secondFixture.close();
      machine.exec(['rm', '-f', '/home/proof/.config/proof/store']);
    }
  },
);
test('missing owner refuses before contacting the machine and names the store setup', async () => {
  const machine = new Machine(mkdtempSync(join(tmpdir(), 'linux-connect-owner-')));
  machine.settings({});
  writeFileSync(
    join(machine.scratch, '.ssh/config'),
    'Host machine\n HostName 127.0.0.1\n Port 1\n',
  );
  const result = await machine.run();
  expect(result.code).toBe(1);
  expect(result.err).toContain('docs/store.md#two-roles-an-owner-and-everyday-logins');
  expect(result.err).toContain('store-owner');
});

mac('a store without proof_client refuses before SSH or role creation', async () => {
  const pg = new Postgres();
  try {
    await pg.start();
    const offline = new Machine(mkdtempSync(join(tmpdir(), 'linux-connect-client-')));
    offline.settings({});
    writeFileSync(join(offline.scratch, 'config/proof/store-owner'), pg.url);
    const result = await offline.run();
    expect(result.err).toContain('proof_client');
    expect(result.err).toContain('docs/store.md#two-roles-an-owner-and-everyday-logins');
    expect(
      await pg.connect(pg.url)`SELECT 1 FROM pg_roles WHERE rolname = 'proof_test'`,
    ).toHaveLength(0);
    expect(existsSync(join(offline.scratch, 'state/proof/machines/test'))).toBe(false);
  } finally {
    await pg.close();
  }
});

test('tunnel refuses an ineligible host before SSH and names the direct setting', async () => {
  const offline = new Machine(mkdtempSync(join(tmpdir(), 'linux-connect-tunnel-refusal-')));
  offline.settings({}, 'tunnel');
  if (process.platform === 'darwin') {
    const url = new URL(fixture.pg.url);
    url.hostname = 'localhost';
    writeFileSync(join(offline.scratch, 'config/proof/store-owner'), url.href);
  }
  const result = await offline.run();
  expect(result.code).toBe(1);
  expect(result.err).toContain(
    'tunnel: requires a Mac with store-owner at 127.0.0.1; use store: host:port',
  );
  expect(existsSync(join(offline.scratch, 'state/proof/machines/test'))).toBe(false);
});

mac(
  'interrupted add recovers its credential; installed login has row privileges and repeat keeps it',
  async () => {
    machine.settings({}, `${fixture.address}:5432`);
    const bin = join(machine.scratch, 'bin');
    mkdirSync(bin, { recursive: true });
    const ssh = join(bin, 'ssh');
    writeFileSync(
      ssh,
      '#!/bin/sh\nfor arg do case "$arg" in "bash -c "*) exit 70;; esac; done\nexec /usr/bin/ssh "$@"\n',
    );
    chmodSync(ssh, 0o755);
    machine.env.PATH = `${bin}:${process.env.PATH}`;
    const failed = await machine.run();
    expect(failed.err).toContain('setup: remote step failed');
    const pending = join(machine.scratch, 'state/proof/machines/test/login');
    expect(statSync(pending).mode & 0o777).toBe(0o600);
    const url = readFileSync(pending, 'utf8').trim();
    const admin = fixture.pg.connect(fixture.pg.url);
    const verifier = async () =>
      (await admin`SELECT rolpassword FROM pg_authid WHERE rolname = 'proof_test'`)[0]?.rolpassword;
    const password = await verifier();
    writeFileSync(ssh, '#!/bin/sh\nexec /usr/bin/ssh "$@"\n');
    const added = await machine.run();
    const setupLog = added.code
      ? machine.exec([
          'sh',
          '-c',
          'cat /var/log/proof-linux-host/* /var/log/fixture-service.log 2>/dev/null || true',
        ])
      : '';
    expect(added.code, JSON.stringify({ ...added, setupLog })).toBe(0);
    expect(machine.exec(['cat', '/home/proof/.config/proof/store'])).toBe(url);
    expect(machine.exec(['stat', '-c', '%a %U', '/home/proof/.config/proof/store'])).toBe(
      '600 proof',
    );
    expect(existsSync(pending)).toBe(false);
    const local = new URL(url);
    const host = new URL(fixture.pg.url);
    local.host = host.host;
    const sql = fixture.pg.connect(local.href);
    await sql`INSERT INTO log_readers (public_key, host) VALUES ('fixture', 'one')`;
    await sql`UPDATE log_readers SET host = 'two' WHERE public_key = 'fixture'`;
    expect((await sql`SELECT host FROM log_readers WHERE public_key = 'fixture'`)[0]?.host).toBe(
      'two',
    );
    await expect(sql.unsafe('CREATE TABLE forbidden (id int)')).rejects.toThrow(
      'permission denied',
    );
    await expect(sql.unsafe('DROP TABLE log_readers')).rejects.toThrow();
    const repeated = await machine.run();
    expect(repeated.code, JSON.stringify(repeated)).toBe(0);
    expect(await verifier()).toBe(password);
    expect(machine.exec(['cat', '/home/proof/.config/proof/store'])).toBe(url);
    expect(added.out + added.err + failed.out + failed.err).not.toContain(local.password);
  },
);
mac(
  'changed host keys refuse add and remove without suggesting gone or changing access',
  async () => {
    const pin = join(machine.scratch, 'state/proof/machines/test/known_hosts');
    const original = readFileSync(pin, 'utf8');
    const verifier = await fixture.pg.connect(
      fixture.pg.url,
    )`SELECT rolpassword FROM pg_authid WHERE rolname = 'proof_test'`;
    const key = readFileSync(join(machine.scratch, '.ssh/id_ed25519.pub'), 'utf8').trim();
    writeFileSync(pin, `[127.0.0.1]:${machine.port} ${key}\n`);
    try {
      for (const verb of ['add', 'remove']) {
        const result = await machine.run([], verb);
        expect(result.code).toBe(1);
        expect(result.err).toContain(`replace its pin in ${pin}`);
        expect(result.err).not.toContain('--gone');
        expect(result.out).toBe('');
      }
      expect(
        await fixture.pg.connect(
          fixture.pg.url,
        )`SELECT rolpassword FROM pg_authid WHERE rolname = 'proof_test'`,
      ).toEqual(verifier);
    } finally {
      writeFileSync(pin, original);
    }
  },
);
mac(
  'remove stops workers after their running job, disables the service, and permits an empty repeat',
  async () => {
    const first = {
      run: 'touch /home/proof/job-started; while [ ! -f /home/proof/job-release ]; do sleep 0.05; done; touch /home/proof/job-finished',
      inputs: ['input'],
      lane: 'solo',
      platforms: ['linux'],
    };
    fixture.next({
      'proof.yaml': JSON.stringify({
        version: 1,
        project: 'machine-one',
        tasks: {
          first,
          second: {
            run: 'touch /home/proof/second-started',
            inputs: ['input'],
            lane: 'solo',
            platforms: ['linux'],
          },
        },
      }),
      input: 'jobs',
    });
    machine.settings(
      { ordinary: { repo: 'git@localhost:/srv/candidate.git' } },
      `${fixture.address}:5432`,
    );
    let added = await machine.run();
    if (added.code) {
      const key = JSON.parse(
        added.out
          .split('\n')
          .find((line) => line.startsWith('key: '))
          ?.slice(5) ?? '{}',
      );
      expect(key.publicKey, JSON.stringify(added)).toStartWith('ssh-ed25519 ');
      fixture.authorize(key.publicKey);
      added = await machine.run();
    }
    const setupLog = added.code
      ? machine.exec([
          'sh',
          '-c',
          'cat /var/log/proof-linux-host/* /var/log/fixture-service.log 2>/dev/null || true',
        ])
      : '';
    expect(added.code, JSON.stringify({ ...added, setupLog })).toBe(0);
    fixture.source.git('remote', 'add', 'origin', fixture.source.path);
    fixture.source.git('fetch', '-q', 'origin');
    const env = {
      PROOF_STORE: fixture.pg.url,
      PROOF_STATE_DIR: join(machine.scratch, 'poster-state'),
    };
    const firstPost = fixture.source.cli(['post', '--tasks', 'first'], env);
    expect(firstPost.code, JSON.stringify(firstPost)).toBe(0);
    await waitFor(
      async () =>
        machine.exec(['sh', '-c', 'test -f /home/proof/job-started && echo yes || true']) === 'yes',
    );
    const secondPost = fixture.source.cli(['post', '--tasks', 'second'], env);
    expect(secondPost.code, JSON.stringify(secondPost)).toBe(0);
    const events = machine.exec(['cat', '/run/fixture-service.events']);
    const serviceLog = machine.exec(['cat', '/var/log/fixture-service.log']);
    const control = new AbortController();
    let finished = false;
    let removalLog = '';
    const removing = machine.run([], 'remove', 'test', control.signal).then((result) => {
      finished = true;
      return result;
    });
    try {
      try {
        await waitFor(async () =>
          machine
            .exec(['cat', '/var/log/fixture-service.log'])
            .slice(serviceLog.length)
            .includes('[ordinary] draining'),
        );
        removalLog = machine.exec([
          'sh',
          '-c',
          'ls -t /var/log/proof-linux-host/run.* | head -n 1',
        ]);
        expect(finished).toBe(false);
        expect(
          await fixture.pg.connect(
            fixture.pg.url,
          )`SELECT 1 FROM pg_roles WHERE rolname = 'proof_test'`,
        ).toHaveLength(1);
        expect(
          machine.exec(['sh', '-c', 'test -f /home/proof/.config/proof/store && echo present']),
        ).toBe('present');
      } finally {
        machine.put('/home/proof/job-release', 'release');
      }
      await waitFor(async () => machine.exec(['cat', removalLog]).includes('drained:'));
      const reply = machine
        .exec(['cat', removalLog])
        .split('\n')
        .find((line) => line.startsWith('drained:'));
      expect(reply).toContain('stopped until proof host --start or a host restart');
      const removed = await removing;
      const diagnostics = removed.code
        ? machine.exec([
            'sh',
            '-c',
            'cat /var/log/proof-linux-host/* /var/log/fixture-service.log 2>/dev/null || true',
          ])
        : '';
      expect(removed.code, JSON.stringify({ ...removed, diagnostics })).toBe(0);
      const files = machine.exec([
        'sh',
        '-c',
        'for file; do if test -f "$file"; then state=present; else state=absent; fi; printf "%s: %s\\n" "$file" "$state"; done',
        '--',
        '/home/proof/job-finished',
        '/home/proof/second-started',
        '/run/fixture-service.disabled',
        '/home/proof/.config/proof/store',
      ]);
      expect(files.split('\n')).toEqual([
        '/home/proof/job-finished: present',
        '/home/proof/second-started: absent',
        '/run/fixture-service.disabled: present',
        '/home/proof/.config/proof/store: absent',
      ]);
      expect(machine.exec(['cat', '/run/fixture-service.events'])).toBe(events);
      const sql = fixture.pg.connect(fixture.pg.url);
      expect((await sql`SELECT outcome FROM jobs WHERE task = 'first'`)[0]?.outcome).toBe('green');
      expect((await sql`SELECT outcome FROM jobs WHERE task = 'second'`)[0]?.outcome).toBeNull();
      expect(await sql`SELECT 1 FROM pg_roles WHERE rolname = 'proof_test'`).toHaveLength(0);
      const repeated = await machine.run([], 'remove');
      expect(repeated.code, JSON.stringify(repeated)).toBe(0);
      expect(repeated.out).toContain('nothing to do');
    } finally {
      machine.put('/home/proof/job-release', 'release');
      control.abort();
      await Promise.race([removing.catch(() => {}), Bun.sleep(1000)]);
    }
  },
);
