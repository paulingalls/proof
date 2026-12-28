import { afterEach } from 'bun:test';
import { chmodSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { signalProcess } from '../../src/process-signal';
import { Repo } from './repo';

const repos: Repo[] = [];
const children: ReturnType<typeof Bun.spawn>[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) {
    child.kill('SIGKILL');
    await child.exited;
  }
  for (const repo of repos.splice(0)) {
    const pids = join(repo.path, '.git/host-pids');
    if (existsSync(pids))
      for (const pid of readFileSync(pids, 'utf8').trim().split('\n'))
        signalProcess(Number(pid), 'SIGKILL');
    repo.close();
  }
});
export function repo() {
  const r = new Repo();
  repos.push(r);
  r.commit({ input: 'bytes' });
  return r;
}
export const recordPid = `require('node:fs').appendFileSync('.git/host-pids', process.pid + '\\n');`;
const cli = new URL('../../src/cli.ts', import.meta.url).pathname;
export async function until(check: () => boolean, diagnostic = () => '') {
  const deadline = Date.now() + 8000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`host deadline: ${diagnostic()}`);
    await Bun.sleep(10);
  }
}
export function worker(r: Repo, source: string) {
  r.write(
    'node_modules/.bin/proof',
    `#!${process.execPath} --no-env-file\n${recordPid}\n${source}`,
  );
  chmodSync(join(r.path, 'node_modules/.bin/proof'), 0o755);
}
export function config(r: Repo, workers: unknown) {
  r.write('.git/config-home/proof/host.yaml', JSON.stringify({ workers }));
  return { XDG_CONFIG_HOME: join(r.path, '.git/config-home'), INHERITED: 'host' };
}
export function start(r: Repo, env: Record<string, string>, command = cli, preload?: string) {
  const child = Bun.spawn(
    [
      process.execPath,
      '--no-env-file',
      ...(preload ? ['--preload', preload] : []),
      command,
      'host',
    ],
    {
      cwd: join(r.path, '.git'),
      env: r.cliEnv({ PROOF_STATE_DIR: join(r.path, '.git/state'), ...env }),
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  children.push(child);
  const text = { out: '', err: '' };
  async function collect(stream: ReadableStream<Uint8Array>, field: 'out' | 'err') {
    const decoder = new TextDecoder();
    for await (const part of stream) text[field] += decoder.decode(part, { stream: true });
    text[field] += decoder.decode();
  }
  const done = Promise.all([
    collect(child.stdout, 'out'),
    collect(child.stderr, 'err'),
    child.exited,
  ]);
  return { child, text, done };
}
