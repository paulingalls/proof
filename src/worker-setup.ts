import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fields, mapping, text } from './declarations';
import { gitDirectory, type RefTree } from './git';
import { select } from './key';
import { logSuffix } from './logs';
import { RunProcesses } from './run-process';

export type WorkerSetup = { setup: string; inputs: string[]; identity: string };

export function workerDeclaration(value: unknown, tree: RefTree, context: string): WorkerSetup {
  const label = `${context} worker`;
  const doc = mapping(value, label);
  fields(doc, ['setup', 'inputs'], label);
  const setup = text(doc.setup, `${label} setup`);
  if (!Array.isArray(doc.inputs) || !doc.inputs.length)
    throw new Error(`${label}: inputs must be a nonempty list`);
  const inputs = doc.inputs.map((entry) => {
    const pattern = text(entry, `${label} input`);
    if (pattern.replace(/^!/, '').startsWith('$'))
      throw new Error(`${label}: inputs allow plain patterns and negations only`);
    return pattern;
  });
  const selected = select({ run: setup, inputs }, tree);
  if (selected.reason) throw new Error(`${label}: ${selected.reason}`);
  if (!selected.paths.size) throw new Error(`${label}: inputs match no files`);
  const identity = new Bun.CryptoHasher('sha256')
    .update(
      JSON.stringify([
        1,
        setup,
        inputs,
        [...selected.paths]
          .sort()
          .map((path) => [path, tree.entry(path).mode, tree.entry(path).blob]),
      ]),
    )
    .digest('hex');
  return { setup, inputs, identity };
}

export async function prepareWorker(worker: WorkerSetup | undefined, project: string) {
  if (!worker) return;
  const processes = new RunProcesses();
  let temporary: string | undefined;
  try {
    const record = join(gitDirectory(), 'proof-worker-setup');
    let previous: string | undefined;
    try {
      previous = readFileSync(record, 'utf8');
      if (!/^[a-f0-9]{64}\n$/.test(previous)) throw new Error(`invalid success record '${record}'`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (previous === `${worker.identity}\n`) return;
    // A failed attempt may have partially replaced the previous preparation.
    if (previous !== undefined) unlinkSync(record);
    const result = await processes.execute(worker.setup, process.cwd(), process.env, false, {
      project,
      kind: 'generators',
      task: 'worker-setup',
      live: false,
    });
    const green = result.code === 0 && !processes.cancelled;
    const log = result.capture?.finish(green ? 'green' : 'red');
    // A stop is not a setup failure: the caller reports the signal.
    if (processes.interrupted) return;
    if (!green || log?.error) throw new Error(`exit ${result.code}${log ? logSuffix(log) : ''}`);
    temporary = `${record}.${crypto.randomUUID()}.tmp`;
    writeFileSync(temporary, `${worker.identity}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, record);
    temporary = undefined;
  } catch (error) {
    throw new Error(`proof.yaml worker setup: ${error}`);
  } finally {
    processes.close();
    if (temporary) unlinkSync(temporary);
  }
}
