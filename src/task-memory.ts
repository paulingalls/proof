const GB = 2 ** 30;
type Reading = { pid: number; parent: number; group: number; bytes: number };
type TaskMemory = {
  pid: number;
  tracked: Set<number>;
  peak: number;
  enforce: (gb: number) => void;
};

function parse(source: string): Reading[] {
  if (!source.trim()) throw new Error('empty process table');
  return source
    .trim()
    .split('\n')
    .map((line) => {
      const values = line.trim().split(/\s+/).map(Number);
      if (
        values.length !== 4 ||
        values.some((n) => !Number.isFinite(n) || n < 0 || !Number.isInteger(n))
      )
        throw new Error('invalid process table counters');
      const [pid, parent, group, rss] = values as [number, number, number, number];
      const bytes = rss * 1024;
      if (!Number.isFinite(bytes)) throw new Error('non-finite process RSS');
      return { pid, parent, group, bytes };
    });
}

export class TaskMemories {
  private tasks = new Set<TaskMemory>();
  private timer?: ReturnType<typeof setTimeout>;
  private child?: ReturnType<typeof Bun.spawn>;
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
        this.child?.kill();
      }
      return task.peak;
    };
  }

  private schedule() {
    if (this.timer || this.child || this.closed || this.error || !this.tasks.size) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.sample();
    }, 1000);
  }

  private async sample() {
    const tasks = [...this.tasks];
    try {
      const child = Bun.spawn(['ps', '-axo', 'pid=,ppid=,pgid=,rss='], {
        stdout: 'pipe',
        stderr: 'pipe',
      });
      this.child = child;
      const [source, diagnostic, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      if (this.closed || !tasks.some((task) => this.tasks.has(task))) return;
      if (code !== 0) throw new Error(`ps exited ${code}: ${diagnostic.trim()}`);
      const rows = parse(source);
      const live = new Set(rows.map((row) => row.pid));
      for (const task of tasks) {
        if (!this.tasks.has(task)) continue;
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
      this.child = undefined;
      this.schedule();
    }
  }

  check() {
    if (this.error) throw this.error;
  }
  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.child?.kill();
  }
}

export function peakMemory(bytes: number) {
  return `; peak ${(bytes / GB).toFixed(1)} GB`;
}
