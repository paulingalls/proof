import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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
    const doc = readFileSync(new URL('../../docs/store.md', import.meta.url), 'utf8');
    const grants = /<!-- proof-client -->\s*```sql\n([\s\S]*?)```/.exec(doc)?.[1];
    if (!grants) throw new Error('missing proof-client SQL block');
    await sql.unsafe('CREATE ROLE proof');
    await sql.unsafe(grants);
    writeFileSync(join(machine.scratch, 'config/proof/store-owner'), pg.url, { mode: 0o600 });
    const address = pg.exec([], ['hostname', '-i']).toString().trim();
    this.address = address;
    cpSync(new URL('../../src', import.meta.url), join(source.path, 'src'), { recursive: true });
    cpSync(new URL('../../package.json', import.meta.url), join(source.path, 'package.json'));
    cpSync(new URL('../../scripts', import.meta.url), join(source.path, 'scripts'), {
      recursive: true,
    });
    this.head = source.commit({
      'proof.yaml': JSON.stringify({
        version: 1,
        project: 'machine-one',
        tasks: { check: { run: 'true', inputs: ['input'] } },
      }),
      input: 'one',
      'scripts/tools':
        '#!/bin/sh\nset -eu\nid -u > /home/proof/tools-uid\numask > /home/proof/tools-umask\nsudo -n sh -c "id -u > /var/lib/proof-tools-root"\necho tools >> /home/proof/tools-count\ntouch /home/proof/tools-started\nwhile [ -f /home/proof/tools-pause ]; do sleep 0.1; done\nif [ -f /home/proof/dirty-workers ]; then touch untracked-blocker; fi\nif [ -f /home/proof/tools-fail ]; then printf "%s\\n" "$TOKEN"; exit 17; fi\n',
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
  tunnels() {
    const { machine } = this;
    mkdirSync(join(machine.scratch, 'bin'), { recursive: true });
    const path = join(machine.scratch, 'bin/launchctl');
    writeFileSync(
      path,
      `#!${process.execPath}
import {appendFileSync, readFileSync, writeFileSync, existsSync, rmSync, openSync} from 'node:fs';
const [verb, domain, plist] = process.argv.slice(2);
const base = ${JSON.stringify(machine.scratch)};
appendFileSync(base + '/launchctl-calls', JSON.stringify(process.argv.slice(2)) + '\\n');
if(verb === 'print') {
  const name = domain.split('/').at(-1), file = base + '/' + name + '.pid';
  if(existsSync(file)) { try { process.kill(Number(readFileSync(file, 'utf8')), 0); process.exit(0); } catch {} }
  console.error('Could not find service'); process.exit(113);
}
const xml = readFileSync(plist, 'utf8');
const strings = text => [...text.matchAll(/<string>(.*?)<\\/string>/gs)].map(m => m[1].replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&apos;', "'").replaceAll('&amp;', '&'));
const label = strings(xml)[0], pidfile = base + '/' + label + '.pid';
if(verb === 'bootstrap') {
  const args = strings(/<array>(.*?)<\\/array>/s.exec(xml)[1]);
  const log = openSync(base + '/tunnel.log', 'a', 0o600);
  const child = Bun.spawn(args, {stdin:'ignore', stdout:log, stderr:log, detached:true}); child.unref();
  writeFileSync(pidfile, String(child.pid));
} else if(verb === 'bootout') { process.kill(Number(readFileSync(pidfile, 'utf8')), 'SIGTERM'); rmSync(pidfile); }
else { console.error('unexpected launchctl command'); process.exit(1); }
`,
    );
    chmodSync(path, 0o755);
    machine.env.PATH = `${machine.scratch}/bin:${process.env.PATH}`;
  }
  second() {
    const { machine } = this;
    machine.exec(['sh', '-c', 'cp -a /srv/candidate.git /srv/second.git']);
    machine.put(
      '/srv/second.git/proof.yaml',
      JSON.stringify({
        version: 1,
        dimensions: { simulator: 'exit 1' },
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
        tasks: { check: { run: 'true', inputs: ['input'], platforms: ['linux'] } },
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
    const second = '/home/git/fixture/second.git';
    machine.exec(['runuser', '-u', 'git', '--', 'git', '-C', second, 'branch', 'work']);
    mkdirSync(join(machine.scratch, 'bin'), { recursive: true });
    const gh = join(machine.scratch, 'bin/gh');
    writeFileSync(
      gh,
      `#!${process.execPath}\nimport {appendFileSync,existsSync,readFileSync,writeFileSync} from 'node:fs';
const args=process.argv.slice(2); const input=args.includes('--input') ? await Bun.stdin.json() : undefined;
appendFileSync(${JSON.stringify(join(machine.scratch, 'gh-calls'))}, JSON.stringify({args,input})+'\\n');
const file=${JSON.stringify(join(machine.scratch, 'gh-keys'))};
const state=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):{};
const endpoint=args[1];
if(args.includes('DELETE')) {
  const base=endpoint.slice(0,endpoint.lastIndexOf('/')), id=Number(endpoint.split('/').at(-1));
  const removed=(state[base]||[]).find(key=>key.id===id);
  state[base]=(state[base]||[]).filter(key=>key.id!==id); writeFileSync(file,JSON.stringify(state));
  if(removed) {
    const script="import {readFileSync,writeFileSync} from 'node:fs'; const key=await Bun.stdin.text(); const file='/home/git/.ssh/authorized_keys'; const identity=line=>line.trim().split(/ +/).slice(0,2).join(' '); writeFileSync(file,readFileSync(file,'utf8').split('\\\\n').filter(line=>identity(line)!==identity(key)).join('\\\\n'));";
    const child=Bun.spawn(['docker','--config',${JSON.stringify(process.env.DOCKER_CONFIG || join(process.env.HOME || '', '.docker'))},'exec','-i',${JSON.stringify(machine.id)},'bun','-e',script],{stdin:new Blob([removed.key])});
    process.exit(await child.exited);
  }
  process.exit(0);
}
if(input) { (state[endpoint]??=[]).push({id:1+Math.max(0,...Object.values(state).flat().map(key=>key.id)),...input}); writeFileSync(file,JSON.stringify(state)); const child=Bun.spawn(['docker','--config',${JSON.stringify(process.env.DOCKER_CONFIG || join(process.env.HOME || '', '.docker'))},'exec','-i',${JSON.stringify(machine.id)},'sh','-c','cat >> /home/git/.ssh/authorized_keys'],{stdin:new Blob(['\\n'+input.key+'\\n'])}); process.exit(await child.exited); }
const keys=state[endpoint]||[], pages=args.includes('--paginate') ? [keys.slice(0,1),keys.slice(1)] : [keys.slice(0,1)];
console.log(args.includes('--slurp') ? JSON.stringify(pages) : pages.map(page=>JSON.stringify(page)).join('\\n'));\n`,
    );
    chmodSync(gh, 0o755);
    machine.env.PATH = `${machine.scratch}/bin:${process.env.PATH}`;
  }
  next(files: Record<string, string> = { input: 'next' }) {
    const next = this.source.commit(files);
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
