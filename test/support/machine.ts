import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import pkg from '../../package.json';

const label = 'dev.proof.machine';
const service = `#!/usr/local/bin/bun
import { readFileSync, writeFileSync, openSync, appendFileSync, existsSync, rmSync } from 'node:fs';
const pidfile = '/run/fixture-service.pid';
function running() { try { process.kill(Number(readFileSync(pidfile, 'utf8')), 0); return true; } catch { return false; } }
if (process.argv[2] === 'supervise') {
  let stopping = false, child;
  process.on('SIGTERM', () => { stopping = true; child?.kill('SIGTERM'); });
  writeFileSync(pidfile, String(process.pid));
  for (;;) {
    const unit = readFileSync('/etc/systemd/system/proof-host.service', 'utf8');
    const get = (key) => unit.split('\\n').find(line => line.startsWith(key + '='))?.slice(key.length + 1);
    const environment = Object.fromEntries(unit.split('\\n').filter(line => line.startsWith('Environment=')).map(line => {
      const text = line.slice(12); const at = text.indexOf('='); return [text.slice(0, at), text.slice(at + 1)];
    }));
    const log = openSync('/var/log/fixture-service.log', 'a', 0o600);
    child = Bun.spawn(['/usr/sbin/runuser', '-u', get('User'), '--', ...get('ExecStartPre').split(' ')], {
      env: { ...process.env, ...environment }, stdout: log, stderr: log,
    });
    if (await child.exited) { if(stopping) break; throw new Error('unit ExecStartPre failed'); }
    child = Bun.spawn(['/usr/sbin/runuser', '-u', get('User'), '--', ...get('ExecStart').split(' ')], {
      env: { ...process.env, ...environment }, cwd: get('WorkingDirectory'), stdout: log, stderr: log,
    });
    appendFileSync('/run/fixture-service.events', child.pid + '\\n');
    await child.exited;
    if (stopping || get('Restart') !== 'always') break;
    await Bun.sleep(50);
  }
  rmSync(pidfile, {force:true});
} else if (process.argv.includes('proof-host')) {
  if (process.argv.includes('is-active')) process.exit(running() ? 0 : 3);
  if (process.argv.includes('is-enabled')) process.exit(existsSync('/run/fixture-service.disabled') ? 1 : 0);
  if (process.argv.includes('disable')) writeFileSync('/run/fixture-service.disabled', 'disabled');
  if (process.argv.includes('stop') || process.argv.includes('disable')) {
    if(running()) process.kill(Number(readFileSync(pidfile, 'utf8')), 'SIGTERM');
    while(running()) await Bun.sleep(10);
    process.exit(0);
  }
  if (process.argv.includes('enable')) rmSync('/run/fixture-service.disabled', {force:true});
  if (!running() && (process.argv.includes('--now') || process.argv.includes('start'))) {
    const log = openSync('/var/log/fixture-service.log', 'a', 0o600);
    Bun.spawn([process.execPath, import.meta.path, 'supervise'], { detached: true, stdio: ['ignore', log, log] }).unref();
  }
}
`;
const version = /^>=([0-9]+\.[0-9]+\.[0-9]+)$/.exec(pkg.engines.bun)?.[1];
if (!version) throw new Error('engines.bun must be exactly >=X.Y.Z');
const recipe = `FROM ubuntu:24.04
COPY --from=oven/bun:${version} /usr/local/bin/bun /usr/local/bin/bun
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends openssh-server openssh-client git curl unzip ca-certificates build-essential procps sudo docker.io docker-compose-v2 docker-buildx ufw util-linux && rm -rf /var/lib/apt/lists/*
RUN mkdir -p /run/sshd && ssh-keygen -A && useradd -m -s /bin/bash git && passwd -d git && printf 'PermitRootLogin prohibit-password\\nPasswordAuthentication no\\n' > /etc/ssh/sshd_config.d/fixture.conf
`;
const image = `proof-machine:${Bun.hash(recipe).toString(16)}`;
function checked(args: string[], input?: string) {
  const result = Bun.spawnSync(args, {
    stdin: input === undefined ? 'ignore' : Buffer.from(input),
    timeout: 30000,
  });
  if (result.exitCode !== 0) throw new Error(`${args.slice(0, 2).join(' ')}: ${result.stderr}`);
  return result.stdout.toString().trim();
}
function inspect(id: string) {
  return JSON.parse(checked(['docker', 'inspect', id]))[0];
}
function owned(id: string, owner?: string) {
  const info = inspect(id);
  const labels = info.Config.Labels ?? {};
  if (
    !labels[label] ||
    (owner && labels[label] !== owner) ||
    'com.docker.compose.project' in labels
  )
    throw new Error('refusing unowned or Compose machine');
  return info;
}
function remove(id: string, owner?: string) {
  owned(id, owner);
  checked(['docker', 'rm', '-f', id]);
  if (checked(['docker', 'ps', '-aq', '--filter', `id=${id}`]))
    throw new Error('machine remains after removal');
}
export class Machine {
  private static readonly active = new Set<Machine>();
  private static readonly interrupt = () => {
    for (const machine of Machine.active) machine.close();
    process.exit(1);
  };
  id = '';
  port = 0;
  readonly owner = crypto.randomUUID();
  readonly env: Record<string, string | undefined>;
  constructor(readonly scratch: string) {
    mkdirSync(join(scratch, '.ssh'), { recursive: true });
    mkdirSync(join(scratch, 'config/proof/machines'), { recursive: true });
    this.env = {
      ...process.env,
      HOME: scratch,
      XDG_CONFIG_HOME: join(scratch, 'config'),
      XDG_STATE_HOME: join(scratch, 'state'),
      PROOF_STORE: undefined,
      PROOF_STATE_DIR: undefined,
    };
  }
  /** Downloads packages once per recipe and machine, so it runs outside a test's deadline. */
  static async prepare() {
    for (const tag of checked([
      'docker',
      'image',
      'ls',
      '--format',
      '{{.Repository}}:{{.Tag}}',
      'proof-machine',
    ])
      .split('\n')
      .filter(Boolean)) {
      if (tag !== image) Bun.spawnSync(['docker', 'image', 'rm', tag], { timeout: 10000 });
    }
    if (Bun.spawnSync(['docker', 'image', 'inspect', image]).exitCode) {
      const begin = Date.now();
      const build = Bun.spawn(['docker', 'build', '-t', image, '-'], {
        stdin: new Blob([recipe]),
        stdout: 'inherit',
        stderr: 'inherit',
      });
      if (await build.exited) throw new Error('machine image build failed');
      console.log(`machine image build: ${Date.now() - begin} ms`);
    }
  }
  async start() {
    for (const id of checked(['docker', 'ps', '-aq', '--filter', `label=${label}`])
      .split('\n')
      .filter(Boolean)) {
      const info = owned(id);
      if (Date.parse(info.Created) < Date.now() - 900000) remove(id);
    }
    const ephemeral =
      process.platform === 'darwin'
        ? Number(checked(['sysctl', '-n', 'net.inet.ip.portrange.first']))
        : Number(readFileSync('/proc/sys/net/ipv4/ip_local_port_range', 'utf8').split(/\s+/)[0]);
    for (let attempt = 0; attempt < 20; attempt++) {
      const port = 1024 + Math.floor(Math.random() * (Math.min(ephemeral, 30000) - 1024));
      try {
        const listener = Bun.listen({ hostname: '127.0.0.1', port, socket: { data() {} } });
        listener.stop(true);
      } catch {
        continue;
      }
      this.id = checked([
        'docker',
        'create',
        '--init',
        '--label',
        `${label}=${this.owner}`,
        '-p',
        `127.0.0.1:${port}:22`,
        image,
        'sh',
        '-c',
        '/usr/sbin/sshd; sleep 900',
      ]);
      const started = Bun.spawnSync(['docker', 'start', this.id]);
      if (started.exitCode) {
        remove(this.id, this.owner);
        this.id = '';
        if (/port is already allocated|address already in use/i.test(started.stderr.toString()))
          continue;
        throw new Error(`machine start: ${started.stderr}`);
      }
      this.port = port;
      break;
    }
    if (!this.id) throw new Error('no free machine SSH port');
    if (!Machine.active.size)
      for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, Machine.interrupt);
    Machine.active.add(this);
    checked(['ssh-keygen', '-t', 'ed25519', '-N', '', '-f', join(this.scratch, '.ssh/id_ed25519')]);
    this.put(
      '/root/.ssh/authorized_keys',
      readFileSync(join(this.scratch, '.ssh/id_ed25519.pub'), 'utf8'),
    );
    const hostkey = this.exec(['cat', '/etc/ssh/ssh_host_ed25519_key.pub']);
    writeFileSync(join(this.scratch, '.ssh/known_hosts'), `[127.0.0.1]:${this.port} ${hostkey}\n`);
    writeFileSync(
      join(this.scratch, '.ssh/config'),
      `Host machine\n  HostName 127.0.0.1\n  Port ${this.port}\n  IdentityFile ${this.scratch}/.ssh/id_ed25519\n  UserKnownHostsFile ${this.scratch}/.ssh/known_hosts\n  StrictHostKeyChecking yes\n`,
    );
    chmodSync(join(this.scratch, '.ssh/config'), 0o600);
    const deadline = Date.now() + 8000;
    while (true) {
      const probe = Bun.spawnSync([
        'ssh',
        '-F',
        join(this.scratch, '.ssh/config'),
        '-o',
        'BatchMode=yes',
        '-o',
        'ConnectTimeout=1',
        'root@machine',
        'true',
      ]);
      if (!probe.exitCode) break;
      if (Date.now() > deadline)
        throw new Error(
          `machine SSH readiness: ${probe.stderr}; state ${inspect(this.id).State.Status}`,
        );
      await Bun.sleep(100);
    }
    this.put('/usr/local/bin/systemctl', service);
    this.put('/usr/local/bin/ufw', '#!/bin/sh\nprintf "%s\\n" "$*" >> /run/fixture-firewall\n');
    this.put('/usr/local/bin/sysctl', '#!/bin/sh\nexit 0\n');
    this.exec([
      'chmod',
      '+x',
      '/usr/local/bin/systemctl',
      '/usr/local/bin/ufw',
      '/usr/local/bin/sysctl',
    ]);
    return this;
  }
  exec(command: string[], input?: string) {
    owned(this.id, this.owner);
    return checked(
      ['docker', 'exec', ...(input === undefined ? [] : ['-i']), this.id, ...command],
      input,
    );
  }
  put(path: string, content: string) {
    this.exec(
      ['sh', '-c', 'umask 077; mkdir -p "$(dirname "$1")"; cat > "$1"', '--', path],
      content,
    );
  }
  settings(workers: unknown, store = 'store.invalid:5432', machine = 'test', ssh = 'machine') {
    writeFileSync(
      join(this.scratch, 'config/proof/machines', `${machine}.yaml`),
      JSON.stringify({ ssh, store, workers }),
    );
  }
  async run(args: string[] = [], verb = 'add', machine = 'test', signal?: AbortSignal) {
    const child = Bun.spawn(
      [
        process.execPath,
        '--no-env-file',
        new URL('../../scripts/linux-host.ts', import.meta.url).pathname,
        verb,
        machine,
        ...args,
      ],
      {
        cwd: this.scratch,
        env: this.env,
        signal,
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code, out, err };
  }
  close() {
    if (this.id) {
      remove(this.id, this.owner);
      this.id = '';
    }
    Machine.active.delete(this);
    if (!Machine.active.size)
      for (const signal of ['SIGINT', 'SIGTERM'] as const) process.off(signal, Machine.interrupt);
  }
}
