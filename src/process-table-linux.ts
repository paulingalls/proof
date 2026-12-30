import { readdirSync, readFileSync } from 'node:fs';

export type MemoryRow = { pid: number; parent: number; group: number; bytes: number };
export function ownRowPlausible(rows: MemoryRow[], parent: number) {
  const own = rows.find((row) => row.pid === process.pid);
  return (
    own !== undefined &&
    (own.parent === parent || own.parent === process.ppid) &&
    own.group > 0 &&
    own.bytes > 0
  );
}
function failure(path: string, error: unknown): never {
  throw new Error(
    `native process table ${path}: ${error instanceof Error ? error.message : error}`,
  );
}
function pids() {
  try {
    const result = readdirSync('/proc')
      .filter((name) => /^[1-9]\d*$/.test(name))
      .map(Number);
    if (!result.includes(process.pid)) throw new Error('enumeration omitted own process');
    return result;
  } catch (error) {
    return failure('/proc enumeration', error);
  }
}
function read(pid: number, file: 'stat' | 'status' | 'environ') {
  const path = `/proc/${pid}/${file}`;
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const own = pid === process.pid;
    if (!own && (code === 'ENOENT' || code === 'ESRCH')) return;
    if (!own && file === 'environ' && (code === 'EACCES' || code === 'EPERM')) return;
    return failure(own && file === 'environ' ? `${path} own process environment` : path, error);
  }
}
function integer(value: string | undefined, path: string) {
  if (value === undefined || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
    return failure(path, 'invalid integer');
  return Number(value);
}
function stat(pid: number) {
  const contents = read(pid, 'stat');
  if (contents === undefined) return;
  // comm may contain spaces and parentheses, including a closing parenthesis.
  const match = contents.match(/^(\d+) \(.*\) (\S) (\d+) (-1|\d+)(?:\s|$)/s);
  const path = `/proc/${pid}/stat`;
  if (!match || integer(match[1], path) !== pid) failure(path, 'malformed process stat');
  const parent = integer(match[3], path);
  if (match[4] === '-1') return;
  return { state: match[2], parent, group: integer(match[4], path) };
}
// Signal 0 still reaches dead but unreaped processes; a PID 1 that is not an init
// never reaps them.
export function linuxProcessAlive(pid: number) {
  const row = stat(pid);
  return row !== undefined && row.state !== 'Z';
}
export function linuxGroupHasLiveMember(group: number) {
  for (const pid of pids()) {
    const row = stat(pid);
    if (row && row.group === group && row.state !== 'Z') return true;
  }
  return false;
}
function residentBytes(pid: number) {
  const status = read(pid, 'status');
  if (status === undefined) return 0;
  const rss = status.match(/^VmRSS:\s+(\d+) kB$/m);
  if (!rss) {
    // Kernel threads and zombies have no resident address space.
    if (!/^VmRSS:/m.test(status) && pid !== process.pid) return 0;
    failure(`/proc/${pid}/status`, 'cannot read resident bytes');
  }
  // Swapped pages leave VmRSS but still belong to the task. Kernels without swap omit the line.
  const swap = status.match(/^VmSwap:\s+(\d+) kB$/m)?.[1] ?? '0';
  const bytes =
    (integer(rss[1], `/proc/${pid}/status`) + integer(swap, `/proc/${pid}/status`)) * 1024;
  if (!Number.isSafeInteger(bytes)) failure(`/proc/${pid}/status`, 'invalid resident bytes');
  return bytes;
}
function proportionalBytes(pid: number) {
  try {
    const rollup = readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
    const pss = Number(rollup.match(/^Pss:\s+(\d+) kB$/m)?.[1]);
    const swap = Number(rollup.match(/^SwapPss:\s+(\d+) kB$/m)?.[1]);
    const bytes = (pss + swap) * 1024;
    if ([pss, swap, bytes].every(Number.isSafeInteger)) return bytes;
  } catch {
    // Resident accounting is a conservative fallback when rollup is unavailable.
  }
  return residentBytes(pid);
}
export function linuxMemoryRows(): MemoryRow[] {
  const rows: MemoryRow[] = [];
  const parent = process.ppid;
  for (const pid of pids()) {
    const row = stat(pid);
    if (row === undefined) continue;
    if (row.state === 'Z') continue;
    // Bytes are evaluated only after the sampler selects task members.
    rows.push(
      pid === process.pid
        ? { pid, parent: row.parent, group: row.group, bytes: residentBytes(pid) }
        : {
            pid,
            parent: row.parent,
            group: row.group,
            get bytes() {
              return proportionalBytes(pid);
            },
          },
    );
  }
  if (!ownRowPlausible(rows, parent))
    failure(`/proc/${process.pid}`, 'cannot read plausible own process');
  return rows;
}
export function linuxMarkedProcesses(marker: string): number[] {
  const matches: number[] = [];
  let ownReadable = false;
  for (const pid of pids()) {
    const contents = read(pid, 'environ');
    if (contents === undefined) continue;
    const entries = contents.split('\0').filter(Boolean);
    if (pid === process.pid && entries.length > 0) ownReadable = true;
    if (entries.includes(`PROOF_TASK_ID=${marker}`)) matches.push(pid);
  }
  if (!ownReadable) failure(`/proc/${process.pid}/environ`, 'cannot read own process environment');
  return matches;
}
