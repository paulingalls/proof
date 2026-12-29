import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { statePath } from './config';
import { logSuffix } from './logs';
import { signalProcess } from './process-signal';
import type { RunProcesses } from './run-process';

type ProviderRecord = { cwd: string; pid: number; name: string; slot?: number; stop: string };
const filename = /^([a-f0-9-]+)(?:\.claim-([1-9][0-9]*)-[a-f0-9-]+)?\.json$/;

export const STOP_TIMEOUT = 300;

export function providerProcessEnv(pid: number, slot?: number) {
  const env = { ...process.env };
  env.PROOF_RUN_PID = String(pid);
  delete env.PROOF_LANE_SLOT;
  delete env.PROOF_PROVIDER_ENV;
  if (slot !== undefined) env.PROOF_LANE_SLOT = String(slot);
  return env;
}

function directory() {
  const path = resolve(statePath(), 'provider-records');
  mkdirSync(path, { recursive: true, mode: 0o700 });
  return path;
}

export function recordProvider(name: string, stop: string, slot?: number) {
  const path = join(directory(), `${crypto.randomUUID()}.json`);
  const temporary = `${path}.tmp`;
  const record: ProviderRecord = {
    cwd: realpathSync(process.cwd()),
    pid: process.pid,
    name,
    slot,
    stop,
  };
  try {
    writeFileSync(temporary, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
    renameSync(temporary, path);
    return path;
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function removeProviderRecord(path: string | undefined) {
  // A record may already be gone: recovery discards one whose checkout was removed.
  if (path) rmSync(path, { force: true });
}

function readRecord(path: string): ProviderRecord | undefined {
  let value: ProviderRecord;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new Error(`cannot read provider record ${path}`, { cause: error });
  }
  if (
    !value ||
    typeof value.cwd !== 'string' ||
    !isAbsolute(value.cwd) ||
    !Number.isSafeInteger(value.pid) ||
    value.pid <= 0 ||
    typeof value.name !== 'string' ||
    !value.name ||
    typeof value.stop !== 'string' ||
    !value.stop ||
    (value.slot !== undefined && (!Number.isSafeInteger(value.slot) || value.slot < 0))
  )
    throw new Error(`invalid provider record ${path}`);
  return value;
}

function missingCheckout(cwd: string) {
  try {
    return !statSync(cwd).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  }
}

export async function recoverProviders(processes: RunProcesses, project: string, cwd: string) {
  const root = directory();
  cwd = realpathSync(cwd);
  // Snapshot once: restoring a failed stop must not retry it within this entry.
  for (const name of readdirSync(root)) {
    const match = filename.exec(name);
    if (!match || (match[2] && signalProcess(Number(match[2]), 0))) continue;
    const path = join(root, name);
    const record = readRecord(path);
    if (!record) continue;
    if (signalProcess(record.pid, 0)) continue;
    const missing = missingCheckout(record.cwd);
    if (!missing && record.cwd !== cwd) continue;
    const claimed = join(root, `${match[1]}.claim-${process.pid}-${crypto.randomUUID()}.json`);
    try {
      renameSync(path, claimed);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (missing) {
      console.log(
        `provider '${record.name}': checkout missing ${record.cwd}; discarding stop record`,
      );
      removeProviderRecord(claimed);
      continue;
    }
    let removed = false;
    try {
      const result = await processes.execute(
        record.stop,
        record.cwd,
        providerProcessEnv(record.pid, record.slot),
        true,
        { project, kind: 'providers', task: record.name, live: true },
        STOP_TIMEOUT,
      );
      const ready = result.code === 0 && !result.signal;
      const log =
        result.capture?.finish(ready ? 'green' : result.signal ? 'incomplete' : 'red') ?? {};
      console.log(
        `provider '${record.name}' dead run ${record.pid} stop ${ready ? 'done' : 'failed'}${logSuffix(log)}`,
      );
      if (ready) {
        removeProviderRecord(claimed);
        removed = true;
      }
    } finally {
      // A killed claimant leaves this name behind; the next dead-claimant check reclaims it.
      if (!removed) renameSync(claimed, join(root, `${match[1]}.json`));
    }
  }
}
