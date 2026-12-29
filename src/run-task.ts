import { hostname } from 'node:os';
import type { BlobPool } from './blob-pool';
import type { PostedLog } from './job-logs';
import { key } from './key';
import type { Lanes } from './lanes';
import {
  type currentTree,
  decide,
  inspectTaskLinks,
  renderDecision,
  type Since,
  STAGED_SUFFIX,
} from './plan';
import { printRefusingLog } from './post';
import { providerMismatch } from './provider-inputs';
import type { Providers } from './providers';
import { runAttempt } from './run-attempt';
import type { RunProcesses } from './run-process';
import { Sandbox } from './sandbox';
import type { Sharing, Store } from './store';

export type TaskResult = {
  outcome: 'green' | 'red' | 'incomplete' | 'proven' | 'unreached' | 'refused' | 'declined';
  notRecorded: boolean;
  key?: string;
  sharing?: Sharing;
  proofHost?: string;
  ranElsewhere?: string;
  quiet?: boolean;
  retained?: PostedLog;
  gaps?: string[];
};

type Context = {
  pool: BlobPool;
  lanes: Lanes;
  lane?: string;
  allocation: ReturnType<Lanes['allocate']>;
  view: () => ReturnType<typeof currentTree>;
  refresh: () => ReturnType<typeof currentTree>;
  fresh: boolean;
  forceReason?: string;
  strictInputs: boolean;
  since?: Since;
  rerunReason?: string;
  expectedKey?: string;
  decided?: Awaited<ReturnType<typeof decide>>;
  posted?: boolean;
  live: boolean;
  logFailed: () => void;
  staged: boolean;
  parent?: string;
  startProvider: Providers['start'];
  heldSeconds: () => number | null;
  store: Store;
  summary: string[];
  preview: Map<string, string>;
  providerMismatches: Map<string, string>;
  processes: RunProcesses;
  providers: Providers;
  fail: () => void;
  skipped: (id: string) => void;
  retain: (needs: string[]) => void;
  starting: (claim?: boolean) => Promise<void>;
  running: () => void;
  resume: () => Promise<void>;
};
export async function runTask(
  id: string,
  {
    pool,
    lanes,
    lane,
    allocation: { slot, exhausted },
    view: currentView,
    refresh,
    fresh,
    forceReason,
    strictInputs,
    since,
    rerunReason,
    expectedKey,
    decided,
    posted,
    live,
    logFailed,
    staged,
    parent,
    startProvider,
    heldSeconds,
    store,
    summary,
    preview,
    providerMismatches,
    processes,
    providers,
    fail,
    skipped,
    retain,
    starting,
    running,
    resume,
  }: Context,
): Promise<TaskResult | undefined> {
  try {
    const initialPreview = preview.get(id);
    const baseline = currentView();
    let view = baseline;
    let task = view.tasks.get(id);
    if (!task) throw new Error(`undeclared task '${id}'`);
    retain(task.needs ?? []);
    if (processes.cancelled && !providers.attempted(task.needs ?? [])) return;
    const proven = async (reason: string, quiet: boolean, key?: string): Promise<TaskResult> => {
      skipped(id);
      if (!quiet) summary.push(`PROVEN ${id}: ${reason}`);
      const proof = posted && key ? await store.sharedProof(view.project, id, key) : undefined;
      return { outcome: 'proven', notRecorded: false, quiet, key, proofHost: proof?.host };
    };
    if (
      decided?.state === 'PROVEN' &&
      'key' in decided &&
      (expectedKey === undefined || decided.key === expectedKey)
    )
      return proven(decided.reason, true, decided.key);
    let inspection = inspectTaskLinks(task, view.tree, view.dirty);
    let decision = await decide(
      id,
      task,
      view.tree,
      view.dirty,
      view.declaration,
      view.project,
      store,
      inspection,
      forceReason,
      since,
      rerunReason,
    );
    const declined = () =>
      expectedKey !== undefined && (!('key' in decision) || decision.key !== expectedKey);
    const decline = (): TaskResult => {
      console.log(`${id}: key differs from posted key; returning job`);
      return { outcome: 'declined', notRecorded: true };
    };
    if (declined()) return decline();
    if (processes.cancelled && !providers.attempted(task.needs ?? [])) return;
    const printRevision = () => {
      const rendered = renderDecision(decision);
      if (preview.get(id) !== rendered) console.log(rendered);
      preview.set(id, rendered);
    };
    printRevision();
    let started = false;
    if (decision.state === 'RUN' && !processes.cancelled) {
      const needs = exhausted ? [] : (task.needs ?? []);
      // Waits come before starts of its own, so that none of them is spent holding cores.
      const waits = (name: string) =>
        providers.attemptedInstance(name, slot) || view.providers.get(name)?.startCores === 0;
      for (const name of [...needs.filter(waits), ...needs.filter((name) => !waits(name))]) {
        if (processes.cancelled) break;
        const provider = view.providers.get(name);
        if (!provider) throw new Error(`unknown provider '${name}'`);
        if (!providers.settled(name, slot)) await starting(!waits(name));
        started = true;
        const ready = await startProvider(name, provider, slot);
        const providerLane = providers.lane(name);
        if (!ready && providerLane !== undefined && slot !== undefined)
          lanes.retire(providerLane, slot);
      }
    }
    running();
    if (started) {
      view = currentView();
      task = view.tasks.get(id);
      if (!task) throw new Error(`undeclared task '${id}'`);
      retain(task.needs ?? []);
      inspection = inspectTaskLinks(task, view.tree, view.dirty);
      decision = await decide(
        id,
        task,
        view.tree,
        view.dirty,
        view.declaration,
        view.project,
        store,
        inspection,
        forceReason,
        since,
        rerunReason,
      );
      if (declined()) return decline();
      printRevision();
    }
    const { tree, project, dirty, declaration } = view;
    const decisionKey = 'key' in decision ? decision.key : undefined;
    if (decision.state === 'REFUSED') {
      summary.push(renderDecision(decision));
      await printRefusingLog(store, project, decision);
      fail();
      return { outcome: 'refused', notRecorded: false, key: decisionKey };
    }
    if (decision.state === 'UNREACHED') {
      summary.push(renderDecision(decision));
      return { outcome: 'unreached', notRecorded: false };
    }
    if (decision.state === 'PROVEN') {
      return proven(decision.reason, renderDecision(decision) === initialPreview, decisionKey);
    }
    let blocked =
      processes.cancelled ||
      exhausted !== undefined ||
      (task.needs ?? []).map((name) => providers.ready(name, slot)).some((ready) => !ready);
    if (!blocked) {
      await resume();
      blocked = processes.cancelled;
    }
    const blocker = blocked
      ? providers.blockedBy(id, task.needs ?? [], slot, exhausted !== undefined)
      : undefined;
    const providerReason = blocker?.reason ?? '';
    const current = declaration
      ? { reason: `dirty declaration '${declaration}'`, key: undefined }
      : key(id, task, tree);
    const input = key(id, task, tree, dirty);
    const dirtyInputs = fresh && input.key === undefined;
    const sandbox = blocked ? undefined : new Sandbox();
    const sandboxes = sandbox ? [sandbox] : [];
    try {
      // Dirt that reaches no input must not change what runs: the proof names the committed bytes.
      const visible = input.key === undefined ? dirty : [];
      const attemptTask = task;
      const attempt = (sandbox: Sandbox | undefined, strict: boolean) =>
        runAttempt({
          pool,
          id,
          task: attemptTask,
          tree,
          visible,
          strict,
          sandbox,
          inspection,
          fresh,
          staged,
          providers,
          slot,
          processes,
          project,
          key: current.key,
          live,
          logFailed,
        });
      const first = await attempt(sandbox, strictInputs);
      let result = first;
      let flake: typeof first | undefined;
      const gaps =
        strictInputs && result.outcome === 'red'
          ? result.omitted.filter((path) => result.delivered.has(path))
          : [];
      if (strictInputs && result.outcome === 'red' && result.delivered.size > 0) {
        if (processes.cancelled) {
          result.outcome = 'incomplete';
          result.seconds = null;
          result.cpuSeconds = null;
          result.peakGb = null;
        } else {
          const retry = new Sandbox();
          sandboxes.push(retry);
          result = await attempt(retry, false);
          if (result.outcome === 'green' && !gaps.length) {
            if (!processes.cancelled) {
              const verification = new Sandbox();
              sandboxes.push(verification);
              const checked = await attempt(verification, true);
              if (checked.outcome === 'green') flake = first;
            }
            if (!flake) gaps.push('unidentified');
          }
        }
      }
      const { outcome, unbuilt } = result;
      const held = heldSeconds();
      const suffix = held !== null && held > 0 ? `; held ${held.toFixed(1)}s` : '';
      const log = /; cores [0-9.]+/.test(result.log)
        ? result.log.replace(/; cores [0-9.]+/, `$&${suffix}`)
        : suffix + result.log;
      if (outcome !== 'green') fail();
      const after = refresh();
      let unpublished = input.reason;
      if (!staged && !unpublished) {
        if (after.tree.commit !== baseline.tree.commit) unpublished = 'HEAD changed';
        else {
          // The first sandbox's baseline already spans all attempts' net checkout changes.
          const changed = sandbox?.changed();
          if (changed) unpublished = `selected path changed '${changed}'`;
          else if (after.declaration) unpublished = `dirty declaration '${after.declaration}'`;
          else unpublished = key(id, task, after.tree, after.dirty).reason;
        }
      }
      // Providers run in the checkout, so one can serve bytes this snapshot doesn't hold.
      const unstaged =
        staged && task.needs?.length
          ? (providerMismatches.get(id) ?? providerMismatch(task, tree))
          : undefined;
      if (unstaged) unpublished = `provider can see unstaged '${unstaged}'`;
      // The command may have changed bytes without changing the dirty path names.
      const afterDirty = [...dirty];
      const escapes = [
        ...new Set([
          ...inspection.escapes,
          ...inspectTaskLinks(task, tree, afterDirty, inspection).escapes,
        ]),
      ];
      if (escapes.length) unpublished = [unpublished, ...escapes].filter(Boolean).join('; ');
      let sharing: Sharing = 'local';
      let proofHost: string | undefined;
      if (current.key !== undefined) {
        for (const recorded of flake ? [flake, result] : [result]) {
          const stored = await store.record(
            project,
            id,
            current.key,
            recorded.outcome,
            recorded.seconds,
            hostname(),
            staged ? `${parent}${STAGED_SUFFIX}` : tree.commit,
            unpublished !== undefined,
            dirtyInputs ||
              unstaged !== undefined ||
              key(id, task, tree, afterDirty).key === undefined,
            current.env,
            fresh ? 'super' : 'ordinary',
            decision.rerunReason,
            recorded.cpuSeconds,
            recorded === flake ? null : held,
            recorded.peakGb,
          );
          sharing = stored.sharing;
          if (stored.deletedLocal) summary.push(`deleted proof local ${id} ${current.key}`);
          if (stored.deletedShared) summary.push(`deleted proof shared ${id} ${current.key}`);
        }
        if (outcome === 'green' && !unpublished && sharing === 'shared')
          proofHost = (await store.sharedProof(project, id, current.key))?.host;
        summary.push(
          `${outcome} ${id}${exhausted ? `; ${exhausted}` : unbuilt ? `; sandbox failed: ${unbuilt}` : unpublished ? `; no proof published: ${unpublished}` : outcome === 'green' ? '; proof published' : ''}${providerReason}${sharing === 'local' ? '' : `; ${sharing}`}${log}${decision.rerunReason === undefined ? '' : `; rerun of red: ${decision.rerunReason}`}`,
        );
      } else
        summary.push(
          `${outcome} ${id}; not recorded: ${current.reason}${exhausted ? `; ${exhausted}` : ''}${providerReason}${escapes.length ? `; ${escapes.join('; ')}` : ''}${log}${decision.rerunReason === undefined ? '' : `; rerun of red: ${decision.rerunReason}`}`,
        );
      return {
        outcome,
        notRecorded: current.key === undefined,
        gaps,
        key: current.key,
        sharing,
        proofHost,
        retained: blocker?.retained ?? result.retained,
      };
    } finally {
      for (const sandbox of sandboxes) {
        try {
          await sandbox.closeAsync();
        } catch (error) {
          summary.push(
            `warning: sandbox cleanup failed for ${id}; left behind: ${sandbox.path}; ${error}`,
          );
        }
      }
    }
  } finally {
    lanes.release(lane, slot);
  }
}
