import { Database } from 'bun:sqlite';
import { afterEach } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Provider, Task } from '../../src/declarations';
import { Repo } from './repo';
import { waitFile } from './wait-file';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});
export function fixture(
  tasks: Record<string, Task>,
  providers: Record<string, Provider> = {},
  files = {},
  lanes = {},
) {
  const repo = new Repo();
  const directory = () => {
    const path = mkdtempSync(join(tmpdir(), 'proof-jobs-'));
    cleanups.push(() => rmSync(path, { recursive: true, force: true }));
    return path;
  };
  cleanups.push(() => repo.close());
  const env: Record<string, string> & { PROOF_STATE_DIR: string; TMPDIR: string } = {
    PROOF_STATE_DIR: directory(),
    TMPDIR: directory(),
  };
  repo.commit({
    '.gitignore': '/scratch/\n',
    input: 'original',
    'proof.yaml': JSON.stringify({ version: 1, project: 'jobs', providers, tasks, lanes }),
    ...files,
  });
  mkdirSync(join(repo.path, 'scratch'));
  const rows = (table = 'results') => {
    const db = new Database(join(env.PROOF_STATE_DIR, 'proof.db'));
    // Polling reads race the CLI's commits; a reader without a timeout fails SQLITE_BUSY.
    db.exec('PRAGMA busy_timeout = 5000');
    try {
      return db.query(`SELECT * FROM ${table} ORDER BY rowid`).all() as {
        id: number;
        task: string;
        outcome: string;
        key: string;
        result_id: number;
      }[];
    } finally {
      db.close();
    }
  };
  return {
    repo,
    env,
    rows,
    directory,
    run: (...args: string[]) => repo.cli(['run', ...args], env),
    has: (name: string) => existsSync(join(repo.path, 'scratch', name)),
    read: (name: string) => readFileSync(join(repo.path, 'scratch', name), 'utf8'),
    mark: (name: string) => repo.write(`scratch/${name}`, 'yes'),
  };
}
export const task = (run: string, needs: string[] = []): Task => ({
  run,
  inputs: ['input'],
  links: ['scratch'],
  needs,
});
export const wait = (name: string) => waitFile('scratch', name, 0.01);
export async function until(check: () => boolean) {
  const deadline = Date.now() + 8000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for fixture');
    await Bun.sleep(10);
  }
}
export function spawn(f: ReturnType<typeof fixture>, ...args: string[]) {
  const child = f.repo.spawnCli(['run', ...args], f.env);
  const output = Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { child, output };
}
export function family(pid: number) {
  const table = Bun.spawnSync(['/bin/ps', '-axo', 'pid=,ppid=,pgid=,stat=,etime=,command='])
    .stdout.toString()
    .split('\n')
    .map((line) => line.trim().split(/\s+/));
  const members = new Set([String(pid)]);
  for (let size = 0; size !== members.size; ) {
    size = members.size;
    for (const row of table)
      if (members.has(row[1] ?? '') || members.has(row[2] ?? '')) members.add(row[0] ?? '');
  }
  const alive = table.filter((row) => members.has(row[0] ?? '')).map((row) => row.join(' '));
  return `run ${pid} still alive with:\n${alive.join('\n')}`;
}

export async function stop(child: ReturnType<Repo['spawnCli']>) {
  // The second interrupt can land once a finishing run has dropped its handler: then the signal ends
  // it, and Bun leaves `exitCode` null.
  const ended = () => child.exitCode !== null || child.signalCode !== null;
  if (ended()) return;
  child.kill('SIGINT');
  await Bun.sleep(50);
  if (!ended()) child.kill('SIGINT');
  try {
    await until(ended);
  } catch (error) {
    // A run that outlives two interrupts is waiting on something; say what was still alive.
    throw new Error(`${(error as Error).message}; ${family(child.pid)}`);
  }
  await child.exited;
}
export function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    return false;
  }
}
export function killGroup(pid: number) {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    // macOS answers EPERM for a group whose remaining members have exited and wait to be reaped.
    if (!['ESRCH', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}

export const processTable = new URL('../../src/process-table.ts', import.meta.url).pathname;
export function preloaded(f: ReturnType<typeof fixture>, source: string, args = ['run']) {
  const preload = `${f.directory()}/preload.ts`;
  writeFileSync(preload, source);
  const child = Bun.spawn(
    [
      process.execPath,
      '--preload',
      preload,
      new URL('../../src/cli.ts', import.meta.url).pathname,
      ...args,
    ],
    { cwd: f.repo.path, env: f.repo.cliEnv(f.env), stdout: 'pipe', stderr: 'pipe' },
  );
  const texts = ['', ''];
  const collect = async (stream: ReadableStream<Uint8Array>, index: number) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) texts[index] += decoder.decode(chunk, { stream: true });
    texts[index] += decoder.decode();
    return texts[index] ?? '';
  };
  const output = Promise.all([collect(child.stdout, 0), collect(child.stderr, 1)]);
  return { child, output, text: () => texts.join('\n') };
}
