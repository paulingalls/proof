import { dlopen } from 'bun:ffi';
import { signalProcess } from './process-signal';
import {
  linuxGroupHasLiveMember,
  linuxMarkedProcesses,
  linuxMemoryRows,
  linuxProcessAlive,
} from './process-table-linux';

type MemoryRow = { pid: number; parent: number; group: number; bytes: number };

export function assertProcessTablePlatform() {
  if (process.platform !== 'darwin' && process.platform !== 'linux')
    throw new Error(`native process table: requires macOS or Linux, not ${process.platform}`);
}

export function processAlive(pid: number) {
  if (!signalProcess(pid, 0)) return false;
  return process.platform !== 'linux' || linuxProcessAlive(pid);
}

export function groupAlive(group: number) {
  if (!signalProcess(-group, 0)) return false;
  return process.platform !== 'linux' || linuxGroupHasLiveMember(group);
}

function load() {
  assertProcessTablePlatform();
  const proc = dlopen('/usr/lib/libproc.dylib', {
    proc_listallpids: { args: ['ptr', 'i32'], returns: 'i32' },
    proc_pidinfo: { args: ['i32', 'i32', 'u64', 'ptr', 'i32'], returns: 'i32' },
    proc_pid_rusage: { args: ['i32', 'i32', 'ptr'], returns: 'i32' },
  });
  const system = dlopen('/usr/lib/libSystem.B.dylib', {
    sysctl: { args: ['ptr', 'u32', 'ptr', 'ptr', 'ptr', 'u64'], returns: 'i32' },
  });
  return { ...proc.symbols, ...system.symbols };
}
let bindings: ReturnType<typeof load> | undefined;
function read<T>(operation: string, pass: (native: ReturnType<typeof load>) => T): T {
  try {
    bindings ??= load();
    return pass(bindings);
  } catch (error) {
    throw new Error(
      `native process table ${operation}: ${error instanceof Error ? error.message : error}`,
    );
  }
}

function pids(native: ReturnType<typeof load>) {
  let capacity = native.proc_listallpids(null, 0);
  for (;;) {
    capacity += Math.max(64, capacity);
    const buffer = new Int32Array(capacity);
    const count = native.proc_listallpids(buffer, buffer.byteLength);
    if (count >= capacity) continue;
    const result = buffer.subarray(0, count);
    if (!result.includes(process.pid)) throw new Error('proc_listallpids omitted own process');
    return result;
  }
}

export function memoryRows(): MemoryRow[] {
  if (process.platform === 'linux') return linuxMemoryRows();
  return read('proc_pidinfo', (native) => {
    const rows: MemoryRow[] = [];
    // SDK proc_taskallinfo: identical size/alignment and offsets on arm64 and x86_64.
    const buffer = Buffer.alloc(232);
    // SDK rusage_info_v0.
    const usage = Buffer.alloc(96);
    const parent = process.ppid;
    for (const pid of pids(native)) {
      if (pid <= 0 || native.proc_pidinfo(pid, 2, 0, buffer, buffer.length) !== buffer.length)
        continue;
      if (buffer.readUInt32LE(12) !== pid) continue;
      // Resident size drops to almost nothing once macOS compresses or swaps idle pages, so a
      // cap on it fails exactly when memory is short. The footprint keeps counting them.
      if (native.proc_pid_rusage(pid, 0, usage) !== 0) {
        if (pid === process.pid) throw new Error('proc_pid_rusage failed for own process');
        continue;
      }
      const bytes = Number(usage.readBigUInt64LE(72));
      if (!Number.isSafeInteger(bytes)) continue;
      rows.push({ pid, parent: buffer.readUInt32LE(16), group: buffer.readUInt32LE(100), bytes });
    }
    const own = rows.find((row) => row.pid === process.pid);
    if (
      !own ||
      (own.parent !== parent && own.parent !== process.ppid) ||
      own.group <= 0 ||
      own.bytes <= 0
    )
      throw new Error('cannot read plausible own process');
    return rows;
  });
}

function environment(buffer: Buffer, marker: string) {
  if (buffer.length < 4) return;
  const argc = buffer.readInt32LE(0);
  if (argc < 1 || argc > buffer.length) return;
  let offset = buffer.indexOf(0, 4);
  if (offset < 0) return;
  while (offset < buffer.length && buffer[offset] === 0) offset++;
  for (let i = 0; i < argc; i++) {
    const end = buffer.indexOf(0, offset);
    if (end < 0) return;
    offset = end + 1;
  }
  let entries = 0;
  let matched = false;
  while (offset < buffer.length && buffer[offset] !== 0) {
    const end = buffer.indexOf(0, offset);
    if (end < 0) return;
    entries++;
    if (buffer.toString('utf8', offset, end) === marker) matched = true;
    offset = end + 1;
  }
  return { entries, matched };
}

export function markedProcesses(marker: string): number[] {
  if (process.platform === 'linux') return linuxMarkedProcesses(marker);
  return read('sysctl KERN_PROCARGS2', (native) => {
    const maximum = new Int32Array(1);
    const size = new BigUint64Array([4n]);
    if (
      native.sysctl(new Int32Array([1, 8]), 2, maximum, size, null, 0) !== 0 ||
      size[0] !== 4n ||
      (maximum[0] ?? 0) < 4
    )
      throw new Error('cannot read KERN_ARGMAX');
    const buffer = Buffer.alloc(maximum[0] ?? 0);
    const mib = new Int32Array([1, 49, 0]);
    const matches: number[] = [];
    let ownReadable = false;
    for (const pid of pids(native)) {
      if (pid <= 0) continue;
      mib[2] = pid;
      size[0] = BigInt(buffer.length);
      // Exec/exit races and protected processes are unreadable; errno is not stable through FFI.
      if (
        native.sysctl(mib, 3, buffer, size, null, 0) !== 0 ||
        (size[0] ?? 0n) > BigInt(buffer.length)
      )
        continue;
      const result = environment(buffer.subarray(0, Number(size[0])), `PROOF_TASK_ID=${marker}`);
      if (pid === process.pid && result && result.entries > 0) ownReadable = true;
      if (result?.matched) matches.push(pid);
    }
    if (!ownReadable) throw new Error('cannot read own process environment');
    return matches;
  });
}
