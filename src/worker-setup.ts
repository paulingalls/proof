import { fields, mapping, text } from './declarations';
import type { RefTree } from './git';
import { select } from './key';
import { logSuffix } from './logs';
import { RunProcesses } from './run-process';

export type WorkerSetup = { setup: string; inputs: string[] };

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
  return { setup, inputs };
}

export async function prepareWorker(worker: WorkerSetup | undefined, project: string) {
  if (!worker) return;
  const processes = new RunProcesses();
  try {
    const result = await processes.execute(worker.setup, process.cwd(), process.env, false, {
      project,
      kind: 'generators',
      task: 'worker-setup',
      live: false,
    });
    const green = result.code === 0 && !processes.cancelled;
    const log = result.capture?.finish(green ? 'green' : 'red');
    if (!green || log?.error)
      throw new Error(`proof.yaml worker setup: exit ${result.code}${log ? logSuffix(log) : ''}`);
  } finally {
    processes.close();
  }
}
