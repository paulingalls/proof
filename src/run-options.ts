import { availableParallelism } from 'node:os';

export const runUsage =
  'usage: proof run [--fresh | --staged | --since <ref>] [--rerun-red <reason>] [--strict-inputs] [--jobs N] [--tasks <id> ... | --set <name>] [--offer]';

export function runOptions(args: string[]) {
  const offer = args.includes('--offer');
  if (args.filter((arg) => arg === '--offer').length > 1) throw new Error(runUsage);
  args = args.filter((arg) => arg !== '--offer');
  const strictInputs = args.includes('--strict-inputs');
  if (args.filter((arg) => arg === '--strict-inputs').length > 1) throw new Error(runUsage);
  args = args.filter((arg) => arg !== '--strict-inputs');
  let mode: string | undefined;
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
  if (offer && ((mode !== undefined && mode !== '--fresh') || strictInputs))
    throw new Error(runUsage);
  return { offer, strictInputs, mode, sinceRef, rerunReason, jobs, set, requested };
}

export function validateRerunReason(value: string, usage: string) {
  if (!value.trim() || /[\r\n]/.test(value) || [...value].length > 200) throw new Error(usage);
}
