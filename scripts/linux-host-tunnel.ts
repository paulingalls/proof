import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function eligible(url?: URL) {
  if (process.platform !== 'darwin' || (url && url.hostname !== '127.0.0.1'))
    throw new Error('tunnel: requires a Mac with store-owner at 127.0.0.1; use store: host:port');
}

type Remote = (command: string, input?: string) => Promise<{ code: number; out: string }>;
const xml = (value: string) =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');

export class Tunnel {
  private readonly label: string;
  private readonly plist: string;
  private readonly key: string;
  private readonly domain = `gui/${process.getuid?.()}`;
  constructor(
    private readonly machine: string,
    state: string,
  ) {
    this.label = `dev.proof.tunnel.${machine}`;
    this.plist = join(process.env.HOME || '', 'Library/LaunchAgents', `${this.label}.plist`);
    this.key = join(state, 'tunnel');
  }
  private command(args: string[]) {
    const result = Bun.spawnSync(args);
    if (result.exitCode !== 0) throw new Error(`tunnel: ${args[0]} ${args[1]} failed`);
    return result;
  }
  async install(ssh: string[], url: URL, remote: Remote) {
    eligible(url);
    if (!existsSync(this.key))
      this.command([
        'ssh-keygen',
        '-q',
        '-t',
        'ed25519',
        '-N',
        '',
        '-C',
        `proof-tunnel ${this.machine}`,
        '-f',
        this.key,
      ]);
    const publicKey = readFileSync(`${this.key}.pub`, 'utf8').trim();
    const line = `restrict,command="/bin/false",port-forwarding,permitlisten="127.0.0.1:15432" ${publicKey}`;
    const authorized = await remote(
      `set -eu
umask 077
mkdir -p /root/.ssh
IFS= read -r key
touch /root/.ssh/authorized_keys
grep -qxF "$key" /root/.ssh/authorized_keys || printf '%s\\n' "$key" >> /root/.ssh/authorized_keys`,
      `${line}\n`,
    );
    if (authorized.code) throw new Error('tunnel: could not authorize its restricted key');
    const active = Bun.spawnSync(['launchctl', 'print', `${this.domain}/${this.label}`]);
    if (!active.exitCode) return;
    if (!active.stderr.toString().includes('Could not find service'))
      throw new Error('tunnel: cannot inspect launchd service');
    const args = [
      ...ssh.slice(0, -1),
      '-i',
      this.key,
      '-o',
      'IdentitiesOnly=yes',
      '-o',
      'ExitOnForwardFailure=yes',
      '-o',
      'ServerAliveInterval=15',
      '-o',
      'ServerAliveCountMax=3',
      '-N',
      '-R',
      `127.0.0.1:15432:127.0.0.1:${url.port || '5432'}`,
      ssh.at(-1) ?? '',
    ];
    // launchd has no shell PATH and must execute the same transport the initial contact pinned.
    args[0] = '/usr/bin/ssh';
    mkdirSync(join(process.env.HOME || '', 'Library/LaunchAgents'), {
      recursive: true,
      mode: 0o700,
    });
    const plist = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>Label</key><string>${this.label}</string><key>ProgramArguments</key><array>${args.map((arg) => `<string>${xml(arg)}</string>`).join('')}</array><key>RunAtLoad</key><true/><key>KeepAlive</key><true/></dict></plist>\n`;
    writeFileSync(this.plist, plist, { mode: 0o600 });
    this.command(['launchctl', 'bootstrap', this.domain, this.plist]);
  }
  remove() {
    let changed = false;
    if (existsSync(this.plist)) {
      const active = Bun.spawnSync(['launchctl', 'print', `${this.domain}/${this.label}`]);
      if (!active.exitCode) this.command(['launchctl', 'bootout', this.domain, this.plist]);
      else if (!active.stderr.toString().includes('Could not find service'))
        throw new Error('tunnel: cannot inspect launchd service');
      rmSync(this.plist);
      changed = true;
    }
    for (const path of [this.key, `${this.key}.pub`])
      if (existsSync(path)) {
        rmSync(path);
        changed = true;
      }
    return changed;
  }
}
