import { Capture, type LogIdentity } from './logs';
import { TaskMemories } from './task-memory';

const originalParent = process.ppid;

function signalGroup(pid: number, signal: NodeJS.Signals | 0) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // macOS answers EPERM while the group's only members are zombies awaiting their reaper.
    if (code === 'EPERM') return true;
    if (code !== 'ESRCH') throw error;
    return false;
  }
}

async function killMarkedProcesses(marker: string) {
  const table = Bun.spawn(['ps', '-axEww', '-o', 'pid=,command='], {
    stdout: 'pipe',
    stderr: 'inherit',
  });
  const rows = await new Response(table.stdout).text();
  if ((await table.exited) !== 0) throw new Error('failed to read task process table');
  const killed: number[] = [];
  for (const row of rows.split('\n')) {
    if (!row.split(/\s+/).includes(`PROOF_TASK_ID=${marker}`)) continue;
    const pid = Number(row.trim().split(/\s+/)[0]);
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
  aborted = false;
  private parentLost = false;
  private hangupAt: number | undefined;
  private hangupTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly parentTimer: ReturnType<typeof setInterval>;
  private readonly active = new Map<ReturnType<typeof Bun.spawn>, boolean>();
  get cancelled() {
    return this.aborted || this.interrupted !== undefined;
  }
  abort() {
    this.aborted = true;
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
  constructor() {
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
  ) {
    if (this.cancelled && !stopping) return { code: 1, signal: 'SIGKILL' as const };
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
      const pid = child.pid;
      const killBudget = (reason: 'timeout' | 'memory') => {
        if (this.cancelled || budgetKilled) return;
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
      const peak = finishMemory
        ? Math.max(finishMemory(), child.resourceUsage()?.maxRSS ?? 0)
        : undefined;
      finishMemory = undefined;
      // A shell may exit before its foreground child has finished handling the signal.
      if (budgetKilled || (this.cancelled && (!stopping || this.hangupAt !== undefined)))
        while (signalGroup(child.pid, 0)) await Bun.sleep(10);
      if (marker) {
        const count = await killMarkedProcesses(marker);
        if (count) console.log(`killed ${count} processes left by ${identity?.task}`);
      }
      completed = true;
      return { code, signal: child.signalCode, capture, budgetKilled, peak };
    } finally {
      finishMemory?.();
      clearTimeout(timer);
      if (child) this.active.delete(child);
      capture?.display();
      if (!completed) capture?.finish(child ? 'incomplete' : 'green');
    }
  }
}
