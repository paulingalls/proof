import { Capture, type LogIdentity } from './logs';
import { signalProcess } from './process-signal';
import { assertProcessTablePlatform, groupAlive, markedProcesses } from './process-table';
import { TaskMemories } from './task-memory';

const originalParent = process.ppid;

const signalGroup = (pid: number, signal: NodeJS.Signals) => signalProcess(-pid, signal);

function killMarkedProcesses(marker: string) {
  const killed: number[] = [];
  for (const pid of markedProcesses(marker)) {
    try {
      process.kill(pid, 'SIGKILL');
      killed.push(pid);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }
  return killed.length;
}

export class RunProcesses {
  readonly memory = new TaskMemories();
  interrupted: 'SIGINT' | 'SIGTERM' | 'SIGHUP' | undefined;
  failure: { error: unknown } | undefined;
  get aborted() {
    return this.failure !== undefined;
  }
  private parentLost = false;
  private hangupAt: number | undefined;
  private hangupTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly parentTimer: ReturnType<typeof setInterval>;
  private readonly active = new Map<ReturnType<typeof Bun.spawn>, boolean>();
  get cancelled() {
    return this.aborted || this.interrupted !== undefined;
  }
  abort(error: unknown) {
    this.failure ??= { error };
    for (const [child, stopping] of this.active) if (!stopping) signalGroup(child.pid, 'SIGKILL');
  }
  private interrupt(signal: 'SIGINT' | 'SIGTERM' | 'SIGHUP') {
    // A hangup after an earlier interrupt still budgets the teardown that follows it.
    if (signal === 'SIGHUP' && this.hangupAt === undefined) {
      this.hangupAt = Date.now();
      this.hangupTimer = setTimeout(() => this.interrupt('SIGHUP'), 10000);
    }
    // A shell's background jobs may ignore SIGINT; retain groups until they have drained.
    if (this.interrupted) {
      for (const child of this.active.keys()) signalGroup(child.pid, 'SIGKILL');
      return;
    }
    this.interrupted = signal;
    for (const [child, stopping] of this.active)
      if (!stopping) signalGroup(child.pid, signal === 'SIGHUP' ? 'SIGTERM' : signal);
  }
  private readonly onInt = () => this.interrupt('SIGINT');
  private readonly onTerm = () => this.interrupt('SIGTERM');
  private readonly onHup = () => this.interrupt('SIGHUP');
  private readonly checkParent = () => {
    if (!this.parentLost && process.ppid !== originalParent) {
      this.parentLost = true;
      this.onHup();
    }
  };
  constructor(private readonly taskSpawned?: (task: string, pid: number) => void) {
    process.on('SIGHUP', this.onHup);
    process.on('SIGINT', this.onInt);
    process.on('SIGTERM', this.onTerm);
    this.checkParent();
    this.parentTimer = setInterval(this.checkParent, 1000);
  }
  close() {
    this.memory.close();
    clearInterval(this.parentTimer);
    clearTimeout(this.hangupTimer);
    process.off('SIGHUP', this.onHup);
    process.off('SIGINT', this.onInt);
    process.off('SIGTERM', this.onTerm);
  }
  async execute(
    command: string,
    cwd: string,
    env = process.env,
    stopping = false,
    identity?: LogIdentity,
    timeout?: number,
    maxGb?: number,
    abandoned?: AbortSignal,
  ) {
    if ((this.cancelled && !stopping) || abandoned?.aborted)
      return { code: 1, signal: 'SIGKILL' as const };
    assertProcessTablePlatform();
    const capture = identity ? new Capture(identity) : undefined;
    const marker = identity?.kind === 'tasks' ? crypto.randomUUID() : undefined;
    let child: ReturnType<typeof Bun.spawn> | undefined;
    let completed = false;
    let budgetKilled: 'timeout' | 'memory' | undefined;
    let finishMemory: (() => number) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      child = Bun.spawn(['sh', '-c', command], {
        detached: true,
        cwd,
        env: marker ? { ...env, PROOF_TASK_ID: marker } : env,
        stdout: capture?.fd ?? 'inherit',
        stderr: capture?.fd ?? 'inherit',
      });
      if (identity?.kind === 'tasks') this.taskSpawned?.(identity.task, child.pid);
      const pid = child.pid;
      abandoned?.addEventListener('abort', () => signalGroup(pid, 'SIGKILL'));
      const killBudget = (reason: 'timeout' | 'memory') => {
        if (budgetKilled) return;
        budgetKilled = reason;
        signalGroup(pid, 'SIGKILL');
      };
      if (marker)
        finishMemory = this.memory.add(pid, (gb) => {
          if (maxGb !== undefined && gb > maxGb) killBudget('memory');
        });
      // Teardown can begin after the ten-second escalation has already fired.
      if (stopping && this.hangupAt !== undefined)
        timer = setTimeout(
          () => signalGroup(pid, 'SIGKILL'),
          Math.max(0, this.hangupAt + 60000 - Date.now()),
        );
      else if (timeout !== undefined)
        timer = setTimeout(() => {
          killBudget('timeout');
        }, timeout * 1000);
      this.active.set(child, stopping);
      const code = await child.exited;
      const usage = child.resourceUsage();
      const peak = finishMemory ? Math.max(finishMemory(), usage?.maxRSS ?? 0) : undefined;
      finishMemory = undefined;
      // A shell may exit before its foreground child has finished handling the signal.
      if (
        budgetKilled ||
        abandoned?.aborted ||
        (this.cancelled && (!stopping || this.hangupAt !== undefined))
      )
        while (groupAlive(child.pid)) await Bun.sleep(10);
      if (marker) {
        const count = killMarkedProcesses(marker);
        if (count) console.log(`killed ${count} processes left by ${identity?.task}`);
        // A member that dropped the marker would otherwise hold the run until it exits by itself.
        signalGroup(child.pid, 'SIGKILL');
        while (groupAlive(child.pid)) await Bun.sleep(10);
      }
      if (!usage) throw new Error(`resource usage unavailable for ${identity?.task ?? command}`);
      const cpuSeconds = Number(usage.cpuTime.total) / 1_000_000;
      completed = true;
      return { code, signal: child.signalCode, capture, budgetKilled, peak, cpuSeconds };
    } finally {
      try {
        if (child && !completed) {
          signalGroup(child.pid, 'SIGKILL');
          await child.exited;
          if (marker) killMarkedProcesses(marker);
          while (groupAlive(child.pid)) await Bun.sleep(10);
        }
      } finally {
        finishMemory?.();
        clearTimeout(timer);
        if (child) this.active.delete(child);
        capture?.display();
        if (!completed) capture?.finish(child ? 'incomplete' : 'green');
      }
    }
  }
}
