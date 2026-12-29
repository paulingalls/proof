import { availableParallelism } from 'node:os';
import type { RunPriority } from './core-budget';
import type { Task } from './declarations';
import { supportedPlatforms } from './task-options';

export const runUsage =
  'usage: proof run [--fresh | --staged | --since <ref> | --on <platform>] [--rerun-red <reason>] [--strict-inputs] [--jobs N] [--tasks <id> ... | --set <name>] [--offer] [--priority immediate|normal|background]';

const priorityUsage =
  '--priority: run accepts immediate|normal|background; post and offer accept normal|background';

export function takePriority<P extends RunPriority>(args: string[], allowed: readonly P[]) {
  const at = args.indexOf('--priority');
  if (at < 0) return { rest: args, priority: undefined };
  const priority = allowed.find((value) => value === args[at + 1]);
  if (args.lastIndexOf('--priority') !== at || priority === undefined)
    throw new Error(priorityUsage);
  return { rest: args.toSpliced(at, 2), priority };
}

export function runOptions(input: string[]) {
  const taken = takePriority(input, ['immediate', 'normal', 'background']);
  const explicitPriority = taken.priority;
  const targeted = takeTarget(taken.rest, runUsage);
  const target = targeted.target;
  let args = targeted.rest;
  const offer = args.includes('--offer');
  if (args.filter((arg) => arg === '--offer').length > 1) throw new Error(runUsage);
  args = args.filter((arg) => arg !== '--offer');
  const strictInputs = args.includes('--strict-inputs');
  if (args.filter((arg) => arg === '--strict-inputs').length > 1) throw new Error(runUsage);
  args = args.filter((arg) => arg !== '--strict-inputs');
  let mode: string | undefined = target ? '--on' : undefined;
  let sinceRef: string | undefined;
  let rerunReason: string | undefined;
  let jobs = availableParallelism();
  let set: string | undefined;
  let requested: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (seen.has(arg)) throw new Error(runUsage);
    seen.add(arg);
    if (arg === '--fresh' || arg === '--staged' || arg === '--since') {
      if (mode !== undefined) throw new Error(runUsage);
      mode = arg;
      if (arg !== '--since') continue;
    }
    if (arg === '--since' || arg === '--jobs' || arg === '--set' || arg === '--rerun-red') {
      const value = args[++i];
      if (!value || value.startsWith('-')) throw new Error(runUsage);
      if (arg === '--since') sinceRef = value;
      else if (arg === '--set') set = value;
      else if (arg === '--rerun-red') {
        validateRerunReason(value, runUsage);
        rerunReason = value;
      } else {
        jobs = Number(value);
        if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(jobs)) throw new Error(runUsage);
      }
    } else if (arg === '--tasks' && set === undefined) {
      requested = args.slice(i + 1);
      if (!requested.length || requested.some((id) => id.startsWith('--')))
        throw new Error(runUsage);
      break;
    } else throw new Error(runUsage);
  }
  if (mode === '--fresh' && rerunReason !== undefined) throw new Error(runUsage);
  const priority = explicitPriority ?? (mode === '--staged' ? 'immediate' : 'normal');
  if ((offer || target) && explicitPriority === 'immediate') throw new Error(priorityUsage);
  if ((offer && (mode === '--staged' || strictInputs)) || (target && strictInputs))
    throw new Error(runUsage);
  return {
    priority,
    offer,
    strictInputs,
    mode,
    sinceRef,
    rerunReason,
    jobs,
    set,
    requested,
    target,
  };
}

export function validateRerunReason(value: string, usage: string) {
  if (!value.trim() || /[\r\n]/.test(value) || [...value].length > 200) throw new Error(usage);
}

export function takeTarget(args: string[], usage: string) {
  const at = args.indexOf('--on');
  if (at < 0) return { rest: args, target: undefined };
  const target = args[at + 1];
  if (args.lastIndexOf('--on') !== at || !target || target.startsWith('-')) throw new Error(usage);
  if (!supportedPlatforms.includes(target))
    throw new Error(`--on: expected ${supportedPlatforms.join(' or ')}, got '${target}'`);
  return { rest: args.toSpliced(at, 2), target };
}

export function validateTarget(tasks: Map<string, Task>, target?: string) {
  if (!target) return;
  for (const [id, task] of tasks)
    if (!task.platforms?.some((platform) => platform === target))
      throw new Error(
        `${id}: --on ${target} requires a declared platform; declares [${task.platforms?.join(', ') ?? 'none'}]`,
      );
}
