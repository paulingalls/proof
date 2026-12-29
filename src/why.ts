import pkg from '../package.json';
import { declarations } from './declarations';
import { hasCommit, RefTree, WorkingTree } from './git';
import { keyParts } from './key-parts';
import { currentTree, decide, renderDecision, STAGED_SUFFIX } from './plan';
import { Store } from './store';

export const whyUsage = 'usage: proof why <task>';

export async function why(args: string[]) {
  const [id] = args;
  if (args.length !== 1 || !id || id.startsWith('-')) throw new Error(whyUsage);
  const view = currentTree();
  const task = view.tasks.get(id);
  if (!task) throw new Error(`undeclared task '${id}'`);
  await Store.use(view.project, async (store) => {
    console.log(
      renderDecision(
        await decide(id, task, view.tree, view.dirty, view.declaration, view.project, store),
      ),
    );
    for (const [pattern, paths] of task.delivered ?? [])
      console.log(`delivered pattern ${pattern}: ${paths.length} files`);
    const parts = keyParts(task, new WorkingTree(view.tree, view.dirty));
    for (const [path, hash] of parts.generated)
      console.log(`delivered keyed generated file ${path} ${hash}`);
    for (const [path, mode, blob] of parts.files)
      console.log(`delivered keyed file ${path} ${mode} ${blob}`);
    for (const [path, mode, member, hash] of parts.members)
      console.log(`delivered keyed member ${path} ${member} ${mode} ${hash}`);
    for (const path of parts.unkeyed)
      console.log(
        `delivered not keyed ${parts.superOnly.includes(path) ? 'super-only' : 'unkeyed'} ${path}`,
      );
    for (const [name] of parts.env) console.log(`env ${name}`);
    console.log(`declaration ${parts.declarationHash}`);
    for (const reason of parts.reasons) console.log(`undecidable: ${reason}`);
    const history = await store.proofHistory(view.project, id);
    let proof = history[0];
    if (!proof) {
      console.log('no proof for this task');
      return;
    }
    if (task.dimensions?.length) {
      const dimensions = (env: [string, string][]) =>
        JSON.stringify(env.filter(([name]) => name.startsWith('dimension:')));
      const current = dimensions(parts.env);
      const matching = history.find(
        (row) => row.env_hashes !== null && dimensions(JSON.parse(row.env_hashes)) === current,
      );
      if (matching) proof = matching;
      else
        console.log(
          'no proof has these dimension values; dimensions differ; comparing with newest proof',
        );
    }
    console.log(`comparison: ${proof.commit} on ${proof.host} ${proof.finished_at}`);
    if (proof.commit.endsWith(STAGED_SUFFIX)) {
      console.log('historical comparison unavailable: staged proof');
      return;
    }
    if (!hasCommit(proof.commit)) {
      console.log(`proof commit unavailable: ${proof.commit}`);
      return;
    }
    const tree = new RefTree(proof.commit);
    let historical: ReturnType<typeof declarations>;
    try {
      historical = declarations(tree);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const firstSentence = message.split(/(?<=\.)(?:\s|$)/)[0];
      console.log(
        `historical comparison unavailable: proof ${pkg.version} cannot read that commit's declarations: ${firstSentence}`,
      );
      return;
    }
    const previous = historical.tasks.get(id);
    if (!previous) throw new Error(`proof commit: undeclared task '${id}'`);
    const before = keyParts(previous, tree, true);
    if (proof.env_hashes === null) console.log('env comparison unavailable');
    else
      before.env = (JSON.parse(proof.env_hashes) as [string, string][]).filter(([name]) =>
        name.startsWith('dimension:'),
      );
    for (const reason of before.reasons) console.log(`proof undecidable: ${reason}`);
    const differences = compareParts(before, parts, proof.env_hashes !== null);
    console.log(
      differences.length
        ? differences.join('\n')
        : before.reasons.length || parts.reasons.length || proof.env_hashes === null
          ? 'no comparable inputs changed'
          : 'no inputs changed',
    );
  });
}

type Parts = ReturnType<typeof keyParts>;
function compareParts(before: Parts, after: Parts, compareEnv: boolean) {
  const differences: string[] = [];
  for (const [old, current, label] of [
    [before, after, 'unkeyed'],
    [after, before, 'keyed'],
  ] as const)
    for (const path of current.unkeyed)
      if (
        !old.unkeyed.includes(path) &&
        old.tree.files.has(path) &&
        current.tree.files.has(path) &&
        (old.files.some(([p]) => p === path) || old.members.some(([p]) => p === path))
      )
        differences.push(
          `now ${label === 'unkeyed' && current.superOnly.includes(path) ? 'super-only' : label} ${path}`,
        );
  function differ(
    label: string,
    entries: (parts: Parts) => Iterable<readonly [string, unknown]>,
    name = (id: string) => id,
    outside = (_parts: Parts, _id: string) => true,
  ) {
    const old = new Map(entries(before));
    const current = new Map(entries(after));
    for (const id of [...new Set([...old.keys(), ...current.keys()])].sort()) {
      const [was, is] = [old.get(id), current.get(id)];
      if (!was && outside(before, id)) differences.push(`added ${label} ${name(id)}`);
      else if (!is && outside(after, id)) differences.push(`removed ${label} ${name(id)}`);
      else if (was && is && JSON.stringify(was) !== JSON.stringify(is))
        differences.push(`changed ${label} ${name(id)}`);
    }
  }
  const outside = (parts: Parts, path: string, selected: boolean) =>
    (!parts.selection.reason && !selected) || !parts.tree.files.has(path);
  differ('generated file', (parts) => parts.generated);
  differ(
    'file',
    (parts) => parts.files.map(([path, mode, hash]) => [path, [mode, hash]] as const),
    undefined,
    (parts, path) => outside(parts, path, parts.selection.paths.has(path)),
  );
  differ(
    'member',
    (parts) =>
      parts.members.map(
        ([path, mode, member, hash]) => [JSON.stringify([path, member]), [mode, hash]] as const,
      ),
    (id) => (JSON.parse(id) as string[]).join(' '),
    (parts, id) => outside(parts, JSON.parse(id)[0], parts.projections.has(id)),
  );
  const oldEnv = new Map(before.env);
  const newEnv = new Map(after.env);
  for (const name of [...new Set([...oldEnv.keys(), ...newEnv.keys()])].sort())
    if (compareEnv && oldEnv.get(name) !== newEnv.get(name))
      differences.push(`changed env ${name}`);
  if (before.declarationHash !== after.declarationHash) differences.push('declaration changed');
  return differences;
}
