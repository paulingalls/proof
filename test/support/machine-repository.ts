import { chmodSync, cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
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
    machine.put('/home/proof/.config/proof/store', login);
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
      'scripts/tools':
        '#!/bin/sh\nset -eu\nid -u > /home/proof/tools-uid\nsudo -n sh -c "id -u > /var/lib/proof-tools-root"\necho tools >> /home/proof/tools-count\ntouch /home/proof/tools-started\nwhile [ -f /home/proof/tools-pause ]; do sleep 0.1; done\nif [ -f /home/proof/dirty-workers ]; then touch untracked-blocker; fi\nif [ -f /home/proof/tools-fail ]; then printf "%s\\n" "$TOKEN"; exit 17; fi\n',
    });
    chmodSync(join(source.path, 'scripts/tools'), 0o755);
    source.git('add', 'scripts/tools');
    source.git('commit', '-qm', 'tools executable');
    this.head = source.git('rev-parse', 'HEAD');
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
      'Host localhost\n  IdentityFile /home/proof/.ssh/bootstrap\nHost *\n  HostKeyAlias fixture\n  StrictHostKeyChecking yes\n',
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
  authorize(key: string) {
    this.machine.exec(['sh', '-c', 'cat >> /home/git/.ssh/authorized_keys'], `\n${key}\n`);
  }
  second() {
    const { machine } = this;
    machine.exec(['sh', '-c', 'cp -a /srv/candidate.git /srv/second.git']);
    machine.put(
      '/srv/second.git/proof.yaml',
      JSON.stringify({
        version: 1,
        project: 'machine-two',
        tasks: { check: { run: 'true', inputs: ['input'] } },
      }),
    );
    machine.exec(['chown', '-R', 'git:git', '/srv/second.git']);
    machine.exec([
      'runuser',
      '-u',
      'git',
      '--',
      'git',
      '-C',
      '/srv/second.git',
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-qam',
      'second project',
    ]);
  }
  github() {
    const { machine } = this;
    machine.exec([
      'sh',
      '-c',
      'echo "127.0.0.1 github.com" >> /etc/hosts; mkdir -p /home/git/fixture; cp -a /srv/candidate.git /home/git/fixture/second.git; chown -R git:git /home/git/fixture',
    ]);
    machine.exec([
      'runuser',
      '-u',
      'git',
      '--',
      'git',
      '-C',
      '/home/git/fixture/second.git',
      'config',
      'user.name',
      'Fixture',
    ]);
    machine.exec([
      'runuser',
      '-u',
      'git',
      '--',
      'git',
      '-C',
      '/home/git/fixture/second.git',
      'config',
      'user.email',
      'fixture@example.invalid',
    ]);
    machine.put(
      '/home/git/fixture/second.git/proof.yaml',
      JSON.stringify({
        version: 1,
        project: 'machine-three',
        tasks: { check: { run: 'true', inputs: ['input'] } },
      }),
    );
    machine.exec(['chown', 'git:git', '/home/git/fixture/second.git/proof.yaml']);
    machine.exec([
      'runuser',
      '-u',
      'git',
      '--',
      'git',
      '-C',
      '/home/git/fixture/second.git',
      'commit',
      '-qam',
      'second project',
    ]);
    mkdirSync(join(machine.scratch, 'bin'));
    const gh = join(machine.scratch, 'bin/gh');
    writeFileSync(
      gh,
      `#!${process.execPath}\nimport {appendFileSync} from 'node:fs';
const args=process.argv.slice(2); const input=args.includes('--input') ? await Bun.stdin.json() : undefined;
appendFileSync(${JSON.stringify(join(machine.scratch, 'gh-calls'))}, JSON.stringify({args,input})+'\\n');
if(input) { const child=Bun.spawn(['docker','--config',${JSON.stringify(process.env.DOCKER_CONFIG || join(process.env.HOME || '', '.docker'))},'exec','-i',${JSON.stringify(machine.id)},'sh','-c','cat >> /home/git/.ssh/authorized_keys'],{stdin:new Blob(['\\n'+input.key+'\\n'])}); process.exit(await child.exited); }
console.log('[]');\n`,
    );
    chmodSync(gh, 0o755);
    machine.env.PATH = `${machine.scratch}/bin:${process.env.PATH}`;
  }
  next() {
    const next = this.source.commit({ input: 'next' });
    this.machine.exec(['mkdir', '-p', '/srv/updated']);
    const result = Bun.spawnSync([
      'docker',
      'cp',
      `${this.source.path}/.`,
      `${this.machine.id}:/srv/updated`,
    ]);
    if (result.exitCode) throw new Error('candidate update copy failed');
    this.machine.exec(['chown', '-R', 'git:git', '/srv/updated']);
    this.machine.exec([
      'runuser',
      '-u',
      'git',
      '--',
      'git',
      '-C',
      '/srv/candidate.git',
      'fetch',
      '/srv/updated',
      next,
    ]);
    this.machine.exec([
      'runuser',
      '-u',
      'git',
      '--',
      'git',
      '-C',
      '/srv/candidate.git',
      'update-ref',
      'refs/heads/candidate',
      next,
    ]);
    return next;
  }
  async close() {
    this.machine.close();
    await this.pg.close();
    this.source.close();
  }
}
