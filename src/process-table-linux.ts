import { readdirSync, readFileSync } from 'node:fs';

type MemoryRow = { pid: number; parent: number; group: number; bytes: number };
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
export function linuxMemoryRows(): MemoryRow[] {
  const rows: MemoryRow[] = [];
  const parent = process.ppid;
  for (const pid of pids()) {
    const stat = read(pid, 'stat');
    if (stat === undefined) continue;
    // comm may contain spaces and parentheses, including a closing parenthesis.
    const match = stat.match(/^(\d+) \(.*\) (\S) (\d+) (\d+)(?:\s|$)/s);
    const path = `/proc/${pid}/stat`;
    if (!match || integer(match[1], path) !== pid) failure(path, 'malformed process stat');
    const ppid = integer(match[3], path);
    const group = integer(match[4], path);
    const status = read(pid, 'status');
    if (status === undefined) continue;
    const rss = status.match(/^VmRSS:\s+(\d+) kB$/m);
    if (!rss) {
      // Kernel threads and zombies have no resident address space.
      if (!/^VmRSS:/m.test(status) && pid !== process.pid) continue;
      failure(`/proc/${pid}/status`, 'cannot read resident bytes');
    }
    const bytes = integer(rss[1], `/proc/${pid}/status`) * 1024;
    if (!Number.isSafeInteger(bytes)) failure(`/proc/${pid}/status`, 'invalid resident bytes');
    rows.push({ pid, parent: ppid, group, bytes });
  }
  const own = rows.find((row) => row.pid === process.pid);
  if (
    !own ||
    (own.parent !== parent && own.parent !== process.ppid) ||
    own.group <= 0 ||
    own.bytes <= 0
  )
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
