import { expect } from 'bun:test';
import { join } from 'node:path';
import type { Postgres } from './postgres';
import type { Repo } from './repo';

export const document = (worker: unknown, extra = {}) =>
  JSON.stringify({ version: 1, project: 'setup', worker, tasks: {}, ...extra });

export const setupCommand =
  'mkdir -p .prepared; cat dependency > .prepared/value; echo setup >> .prepared/count';
export const task = (run = 'true', inputs = ['input']) => ({
  run,
  inputs,
  platforms: [process.platform],
});

export async function workerSetupFixture(
  postgres: Postgres,
  clone: (source?: Repo) => Repo,
  extra = {},
  files = {},
) {
  const source = clone();
  source.commit({
    'proof.yaml': document(
      { setup: setupCommand, inputs: ['dependency'] },
      { tasks: { a: task() }, ...extra },
    ),
    '.gitignore': '.prepared/\n',
    dependency: 'old',
    input: 'old',
    ...files,
  });
  const poster = clone(source);
  const worker = clone(source);
  const { PROOF_STORE, sql } = await postgres.database();
  const env = { PROOF_STORE, PROOF_STATE_DIR: join(poster.path, '.git/state') };
  const workerEnv = { PROOF_STORE, PROOF_STATE_DIR: join(worker.path, '.git/state') };
  const post = (...args: string[]) => {
    poster.git('push', '-q', 'origin', 'HEAD:refs/heads/posted');
    const result = poster.cli(['post', ...args], env);
    expect(result.code, result.err).toBe(0);
  };
  const work = (checkout = worker, cli?: string) => {
    if (!cli) return checkout.cli(['work', '--once'], workerEnv);
    const result = Bun.spawnSync([process.execPath, '--no-env-file', cli, 'work', '--once'], {
      cwd: join(checkout.path, 'node_modules'),
      env: checkout.cliEnv(workerEnv),
    });
    return {
      code: result.exitCode,
      out: result.stdout.toString(),
      err: result.stderr.toString(),
    };
  };
  return { source, poster, worker, sql, env, workerEnv, post, work };
}
