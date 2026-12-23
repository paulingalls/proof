import { memoryRows } from './process-table';

const GB = 2 ** 30;
type TaskMemory = {
  pid: number;
  tracked: Set<number>;
  peak: number;
  enforce: (gb: number) => void;
};

export class TaskMemories {
  private tasks = new Set<TaskMemory>();
  private timer?: ReturnType<typeof setTimeout>;
  private error?: Error;
  private closed = false;
  private fail!: () => void;
  readonly failure = new Promise<void>((resolve) => {
    this.fail = resolve;
  });

  add(pid: number, enforce: (gb: number) => void) {
    const task = { pid, tracked: new Set([pid]), peak: 0, enforce };
    this.tasks.add(task);
    this.schedule();
    return () => {
      this.tasks.delete(task);
      if (!this.tasks.size) {
        clearTimeout(this.timer);
        this.timer = undefined;
      }
      return task.peak;
    };
  }

  private schedule() {
    if (this.timer || this.closed || this.error || !this.tasks.size) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.sample();
    }, 1000);
  }

  private sample() {
    if (this.closed || this.error) return;
    try {
      const rows = memoryRows();
      const live = new Set(rows.map((row) => row.pid));
      for (const task of this.tasks) {
        for (const pid of task.tracked) if (!live.has(pid)) task.tracked.delete(pid);
        for (const row of rows) if (row.group === task.pid) task.tracked.add(row.pid);
        let size: number;
        do {
          size = task.tracked.size;
          for (const row of rows) if (task.tracked.has(row.parent)) task.tracked.add(row.pid);
        } while (size !== task.tracked.size);
        const bytes = rows.reduce(
          (sum, row) => sum + (task.tracked.has(row.pid) ? row.bytes : 0),
          0,
        );
        if (!Number.isFinite(bytes)) throw new Error('non-finite task RSS');
        task.peak = Math.max(task.peak, bytes);
        task.enforce(bytes / GB);
      }
    } catch (error) {
      if (!this.closed) {
        this.error = new Error(
          `task-memory sampler: ${error instanceof Error ? error.message : error}`,
        );
        this.fail();
      }
    } finally {
      this.schedule();
    }
  }

  check() {
    if (this.error) throw this.error;
  }
  close() {
    this.closed = true;
    clearTimeout(this.timer);
  }
}

export function peakMemory(bytes: number) {
  return `; peak ${(bytes / GB).toFixed(1)} GB`;
}
