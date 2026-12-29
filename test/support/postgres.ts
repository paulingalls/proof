import { SQL } from 'bun';
import { family } from './jobs';

const image =
  'postgres:17-alpine@sha256:266d3c257594e195b309ae9d1805e54c788f1d7b375f56bf6c367aac6c917e7b';

function docker(args: string[], timeout = 30_000) {
  const result = Bun.spawnSync(['docker', ...args], { timeout });
  if (result.exitCode !== 0) throw new Error(`docker ${args[0]}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

// Every fixture container ends itself 900 s after it starts and a test file is killed after 600,
// so whatever is unused and older than this has no living owner to remove it.
const ABANDONED_MS = 900_000;

function sweep(kind: 'container' | 'volume', unused: string[], remove: string[]) {
  const ids = docker([kind, 'ls', '-q', '--filter', 'label=proof.test', ...unused], 5_000);
  for (const id of ids.split('\n').filter(Boolean)) {
    try {
      const [info] = JSON.parse(docker([kind, 'inspect', id], 5_000));
      if (Date.parse(info.Created ?? info.CreatedAt) < Date.now() - ABANDONED_MS)
        docker([kind, ...remove, id], 5_000);
    } catch (error) {
      // Another fixture is sweeping it, or has just started to use it.
      if (!/no such|removal .*in progress|volume is in use/i.test(String(error))) throw error;
    }
  }
}

function prepare() {
  try {
    sweep(
      'container',
      ['-a', '--filter', 'status=exited', '--filter', 'status=created'],
      ['rm', '-v'],
    );
    sweep('volume', ['--filter', 'dangling=true'], ['rm']);
  } catch (error) {
    console.error(`docker test sweep did not finish; continuing: ${(error as Error).message}`);
  }
  // Pinned by digest, so a present image is the right one. Concurrent pulls can fail.
  const present = Bun.spawnSync(['docker', 'image', 'inspect', image], { timeout: 30_000 });
  if (present.exitCode !== 0) docker(['pull', image], 120_000);
}

export class Postgres {
  private readonly owner = crypto.randomUUID();
  private id = '';
  private volume = '';
  private unfinished = false;
  private clients: SQL[] = [];
  url = '';
  private static readonly active = new Set<Postgres>();
  private static readonly onInt = () => Postgres.interrupt(130);
  private static readonly onTerm = () => Postgres.interrupt(143);

  private static interrupt(code: number) {
    for (const owned of Postgres.active) {
      try {
        owned.remove();
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        code = 2;
      }
    }
    process.exit(code);
  }

  constructor(private readonly restartable = false) {}

  async start() {
    prepare();
    const endpoint = this.restartable
      ? Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
      : undefined;
    const binding = `127.0.0.1:${endpoint?.port ?? ''}:5432`;
    endpoint?.stop(true);
    this.id = docker([
      'create',
      '--name',
      `proof-test-${this.owner}`,
      '--label',
      `proof.test=${this.owner}`,
      ...(this.restartable ? [] : ['--rm']),
      '-e',
      'POSTGRES_PASSWORD=proof-test',
      '-p',
      binding,
      '--entrypoint',
      'timeout',
      image,
      '900',
      'docker-entrypoint.sh',
      'postgres',
    ]);
    this.register();
    try {
      this.verify();
      docker(['start', this.id]);
      const info = this.inspect();
      const port = info.NetworkSettings.Ports['5432/tcp'][0].HostPort;
      this.url = `postgres://postgres:proof-test@127.0.0.1:${port}/postgres`;
      await this.ready();
      return this;
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  private register() {
    if (!Postgres.active.size) {
      process.on('SIGINT', Postgres.onInt);
      process.on('SIGTERM', Postgres.onTerm);
    }
    Postgres.active.add(this);
  }

  async startGuide(block: string) {
    prepare();
    const endpoint = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
    const port = endpoint.port;
    endpoint.stop(true);
    this.id = `proof-test-${this.owner}`;
    this.volume = `${this.id}-data`;
    this.url = `postgres://postgres:proof-test@127.0.0.1:${port}/postgres`;
    this.register();
    try {
      const result = Bun.spawnSync(['sh', '-eu', '-c', block], {
        env: {
          ...process.env,
          PROOF_CONTAINER: this.id,
          PROOF_LABEL: `proof.test=${this.owner}`,
          PROOF_VOLUME: this.volume,
          POSTGRES_USER: 'postgres',
          POSTGRES_DB: 'postgres',
          POSTGRES_PASSWORD: 'proof-test',
          PROOF_PORT: String(port),
        },
        timeout: 60_000,
      });
      if (result.exitCode !== 0) throw new Error(`guide startup: ${result.stderr.toString()}`);
      this.verify();
      docker(['update', '--restart', 'no', this.id]);
      this.exec(['-d', '-u', 'postgres'], ['sh', '-c', 'sleep 900; pg_ctl stop -m fast']);
      await this.ready();
      return this;
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  exec(options: string[], command: string[]) {
    this.verify();
    const result = Bun.spawnSync(['docker', 'exec', ...options, this.id, ...command], {
      timeout: 30_000,
    });
    if (result.exitCode !== 0) throw new Error(`docker exec: ${result.stderr.toString()}`);
    return result.stdout;
  }

  stop() {
    if (!this.restartable) throw new Error('container is not restartable');
    this.verify();
    docker(['stop', this.id]);
  }

  async restart() {
    if (!this.restartable) throw new Error('container is not restartable');
    this.verify();
    docker(['start', this.id]);
    await this.ready();
  }

  private async ready() {
    const deadline = Date.now() + 30_000;
    while (true) {
      const sql = new SQL(this.url, { max: 1, connectionTimeout: 1 });
      try {
        await sql`SELECT 1`;
        await sql.close();
        break;
      } catch (error) {
        await sql.close();
        if (Date.now() >= deadline) throw error;
        await Bun.sleep(100);
      }
    }
  }

  private inspect() {
    const result = Bun.spawnSync(['docker', 'inspect', this.id], { timeout: 10_000 });
    if (result.exitCode !== 0) {
      if (result.stderr.toString().toLowerCase().includes('no such object')) return undefined;
      throw new Error(`docker inspect: ${result.stderr.toString()}`);
    }
    return JSON.parse(result.stdout.toString())[0];
  }

  private verify() {
    const info = this.inspect();
    if (
      info &&
      (info.Config.Labels?.['proof.test'] !== this.owner ||
        info.Config.Labels?.['com.docker.compose.project'] !== undefined)
    )
      throw new Error(`refusing to touch unowned or Compose container ${this.id}`);
    return info;
  }

  private remove() {
    if (!this.id) return;
    if (this.verify()) {
      const kill = Bun.spawnSync(['docker', 'kill', this.id], { timeout: 10_000 });
      const stopped = /is not running|no such container/i.test(kill.stderr.toString());
      // Other projects' builds and cache clears block every kill and removal on the host, and even
      // an inspect of a container being removed, for minutes. Docker finishes what it was asked.
      if (kill.exitCode !== 0 && !stopped && !kill.exitedDueToTimeout)
        throw new Error(`docker kill: ${kill.stderr.toString()}`);
      const deadline = Date.now() + 10_000;
      do {
        const rm = Bun.spawnSync(['docker', 'rm', '-f', '-v', this.id], {
          timeout: Math.max(1, deadline - Date.now()),
        });
        // A container started with --rm is already being removed after the kill.
        this.unfinished = rm.exitedDueToTimeout || /in progress/.test(rm.stderr.toString());
        if (this.unfinished) Bun.sleepSync(50);
      } while (this.unfinished && Date.now() < deadline);
      if (this.unfinished)
        console.error(`docker has not finished removing container proof-test-${this.owner}`);
    }
    if (this.volume) {
      const info = this.inspectVolume();
      if (info) {
        if (
          info.Labels?.['proof.test'] !== this.owner ||
          info.Labels?.['com.docker.compose.project'] !== undefined
        )
          throw new Error(`refusing to remove unowned or Compose volume ${this.volume}`);
        docker(['volume', 'rm', this.volume]);
      }
    }
    this.assertAbsent();
  }

  private inspectVolume() {
    const result = Bun.spawnSync(['docker', 'volume', 'inspect', this.volume]);
    if (result.exitCode === 0) return JSON.parse(result.stdout.toString())[0];
    if (result.stderr.toString().toLowerCase().includes('no such volume')) return undefined;
    throw new Error(`docker volume inspect: ${result.stderr.toString()}`);
  }

  assertAbsent() {
    if (this.id && !this.unfinished && this.inspect())
      throw new Error(`container remains: ${this.id}`);
    if (this.volume && this.inspectVolume()) throw new Error(`volume remains: ${this.volume}`);
  }

  async database() {
    // A test killed between stop and restart must not fail every later test in its file.
    if (this.restartable) await this.restart();
    const admin = this.connect(this.url);
    const name = `proof_${crypto.randomUUID().replaceAll('-', '')}`;
    await admin.unsafe(`CREATE DATABASE ${name}`);
    const url = new URL(this.url);
    url.pathname = `/${name}`;
    return { PROOF_STORE: url.href, sql: this.connect(url.href) };
  }

  connect(url: string) {
    const sql = new SQL(url, { max: 1, connectionTimeout: 2 });
    this.clients.push(sql);
    return sql;
  }

  async close() {
    try {
      for (const sql of this.clients.splice(0)) await sql.close();
    } finally {
      try {
        this.remove();
      } finally {
        Postgres.active.delete(this);
        if (!Postgres.active.size) {
          process.off('SIGINT', Postgres.onInt);
          process.off('SIGTERM', Postgres.onTerm);
        }
      }
    }
  }
}

export async function waitFor(check: () => Promise<boolean>, seconds = 10) {
  const deadline = Date.now() + seconds * 1000;
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for blocked database operation');
    await Bun.sleep(10);
  }
}

export function output(child: ReturnType<typeof Bun.spawn>) {
  return watchOutput(child);
}

export function watchOutput(
  child: ReturnType<typeof Bun.spawn>,
  onStdout?: (text: string) => void,
  onStderr?: (text: string) => void,
) {
  const read = async (stream: ReadableStream, seen?: (text: string) => void) => {
    let text = '';
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      text += decoder.decode(chunk, { stream: true });
      seen?.(text);
    }
    return text + decoder.decode();
  };
  return Promise.all([
    child.exited,
    read(child.stdout as ReadableStream, onStdout),
    read(child.stderr as ReadableStream, onStderr),
  ]).then(([code, out, err]) => ({ code, out, err }));
}

// A worker that outlives its signal is waiting on something; say what was still alive and
// what it had printed. Its dead task's group can linger as zombies under launchd.
export async function exited(
  child: { pid: number; exitCode: number | null; kill(signal: 'SIGKILL'): void },
  done: Promise<{ out: string; err: string }>,
) {
  try {
    await waitFor(async () => child.exitCode !== null);
  } catch (error) {
    const alive = family(child.pid);
    const zombies = Bun.spawnSync(['/bin/ps', '-axo', 'pid=,ppid=,pgid=,stat=,etime=,command='])
      .stdout.toString()
      .split('\n')
      .filter((line) => /^\s*\d+\s+1\s+\d+\s+\S*Z/.test(line));
    child.kill('SIGKILL');
    const { out, err } = await done;
    throw new Error(
      `${(error as Error).message}; ${alive}\nzombies under launchd:\n${zombies.join('\n')}\nstdout:\n${out}\nstderr:\n${err}`,
    );
  }
}
