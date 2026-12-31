import { loadavg } from 'node:os';
import type { BlobPool } from './blob-pool';
import type { Task } from './declarations';
import type { RefTree } from './git';
import { hostCapacity } from './host-room';
import { selection } from './key';
import { logSuffix, notDelivered, redDiagnostics } from './logs';
import { BASE_ENV, type Providers } from './providers';
import type { RunProcesses } from './run-process';
import type { inspectLinks, Sandbox } from './sandbox';
import { peakMemory } from './task-memory';

type Context = {
  pool: BlobPool;
  id: string;
  task: Task;
  tree: RefTree;
  visible: string[];
  strict: boolean;
  sandbox?: Sandbox;
  inspection: ReturnType<typeof inspectLinks>;
  fresh: boolean;
  staged: boolean;
  providers: Providers;
  slot?: number;
  processes: RunProcesses;
  project: string;
  key?: string;
  live: boolean;
  logFailed: () => void;
};

export async function runAttempt({
  pool,
  id,
  task,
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
  key,
  live,
  logFailed,
}: Context) {
  let seconds: number | null = null;
  let cpuSeconds: number | null = null;
  let peakGb: number | null = null;
  let outcome: 'incomplete' | 'green' | 'red' = 'incomplete';
  let unbuilt: string | undefined;
  let declarations: string | undefined;
  let log = '';
  let retained: { path?: string; error?: string } = {};
  let omitted: string[] = [];
  let selected = new Set<string>();
  let delivered = new Set<string>();
  let delivery = new Set<string>();
  try {
    if (sandbox) {
      selected = selection(task, tree, visible);
      const links = task.links ?? [];
      delivered = new Set(
        [...(task.delivered?.values() ?? [])]
          .flat()
          .filter(
            (path) =>
              !selected.has(path) &&
              !links.some((link) => path === link || path.startsWith(`${link}/`)),
          ),
      );
      delivery = strict ? new Set() : delivered;
      await sandbox.materializeAsync(pool, selected, tree, visible, staged, delivery);
      sandbox.link(task.links ?? [], inspection);
      if (task.generated) declarations = sandbox.materializeDeclarations(task.generated);
    }
  } catch (error) {
    // Unattended, the backstop finishes every task it can; a person running `run` is told now.
    if (!fresh) throw error;
    unbuilt = error instanceof Error ? error.message : String(error);
    console.log(`sandbox failed ${id}: ${unbuilt}`);
  }
  if (sandbox && !unbuilt) {
    const env: Record<string, string> = Object.create(null);
    for (const name of [...BASE_ENV, ...(task.env ?? [])]) {
      const value = process.env[name];
      if (value !== undefined) env[name] = value;
    }
    Object.assign(env, providers.environment(task.needs ?? [], slot));
    if (declarations !== undefined) env.PROOF_DECLARATIONS = declarations;
    if (slot !== undefined) env.PROOF_LANE_SLOT = String(slot);
    const started = performance.now();
    const capacity = hostCapacity();
    const startLoad = loadavg()[0] as number;
    const result = await processes.execute(
      task.run,
      sandbox.path,
      env,
      false,
      { project, kind: 'tasks', task: id, key, live },
      task.timeout,
      task.maxGb,
    );
    const endLoad = loadavg()[0] as number;
    outcome = processes.cancelled
      ? 'incomplete'
      : result.budgetKilled
        ? 'red'
        : result.signal
          ? 'incomplete'
          : result.code === 0
            ? 'green'
            : 'red';
    seconds = (performance.now() - started) / 1000;
    cpuSeconds = result.cpuSeconds ?? null;
    peakGb = result.peak === undefined ? null : result.peak / 2 ** 30;
    // A command can print a pass and then crash while exiting; only its status tells the two apart.
    const failure = processes.failure;
    const killReason =
      result.budgetKilled && !processes.cancelled
        ? result.budgetKilled === 'memory'
          ? `killed at ${task.maxGb} GB cap`
          : `killed at budget after ${task.timeout} seconds`
        : undefined;
    const ending = failure
      ? `run aborted: ${failure.error instanceof Error ? failure.error.message : String(failure.error)}`
      : processes.cancelled || result.budgetKilled || outcome === 'green'
        ? undefined
        : result.signal
          ? `killed by ${result.signal}`
          : `exit ${result.code}`;
    const reading =
      result.capture && outcome !== 'green'
        ? `host load ${startLoad.toFixed(1)} -> ${endLoad.toFixed(1)} on ${capacity} CPUs`
        : undefined;
    retained =
      result.capture?.finish(
        outcome,
        { root: sandbox.root, patterns: task.artifacts ?? [] },
        [killReason, ending, reading].filter(Boolean).join('\n') || undefined,
      ) ?? {};
    if (retained.error) logFailed();
    const hints =
      outcome === 'red' && retained.path
        ? redDiagnostics(retained.path, sandbox.root, tree, new Set([...selected, ...delivery]))
        : { omitted: [], git: false };
    omitted = hints.omitted;
    log =
      (killReason ? `; ${killReason}` : '') +
      (result.peak === undefined ? '' : peakMemory(result.peak)) +
      (cpuSeconds !== null && seconds > 0 ? `; cores ${(cpuSeconds / seconds).toFixed(1)}` : '') +
      notDelivered(omitted) +
      (hints.git ? '; the sandbox is not a git checkout' : '') +
      (ending ? `; ${ending}` : '') +
      (reading ? `; ${reading}` : '') +
      logSuffix(retained);
  }
  return { outcome, seconds, cpuSeconds, peakGb, unbuilt, log, omitted, delivered, retained };
}
