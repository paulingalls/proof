import { cpSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pkg from '../../package.json';
import { postgres } from '../../src/postgres';
import { initialize } from '../../src/store-schema';
import { Machine } from './machine';
import { Postgres } from './postgres';
import { Repo } from './repo';

export class MachineRepository {
  readonly machine = new Machine(mkdtempSync(join(tmpdir(), 'linux-host-')));
  readonly pg = new Postgres();
  readonly source = new Repo();
  address = '';
  head = '';
  async start() {
    const { machine, pg, source } = this;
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
    this.address = address;
    const login = `postgres://machine:synthetic-login-marker@${address}:5432/postgres`;
    machine.put('/home/proof/.config/proof/store', `${login}\n`);
    cpSync(new URL('../../src', import.meta.url), join(source.path, 'src'), { recursive: true });
    cpSync(new URL('../../package.json', import.meta.url), join(source.path, 'package.json'));
    mkdirSync(join(source.path, 'scripts'));
    cpSync(
      new URL('../../scripts/linux-host-settings.ts', import.meta.url),
      join(source.path, 'scripts/linux-host-settings.ts'),
    );
    this.head = source.commit({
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
    if (copy.exitCode) throw new Error(`candidate copy: ${copy.stderr}`);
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
  }
  async close() {
    this.machine.close();
    await this.pg.close();
    this.source.close();
  }
}
