import { fields, mapping, text } from './declarations';
import type { RefTree } from './git';
import { select } from './key';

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
