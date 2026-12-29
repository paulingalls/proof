import type { CoreBudget, RunPriority } from './core-budget';
import type { Lanes } from './lanes';

type Pending = { index: number; id: string; lane?: string };

export function admission(
  pending: Pending[],
  active: { lane?: string }[],
  jobs: number,
  lanes: Lanes,
  prices: Map<string, number>,
  longest: number,
  excluded: Set<string> = new Set(),
  overloaded = false,
) {
  if (active.some(({ lane }) => lane === 'solo')) return -1;
  const solo = pending.findIndex(({ lane }) => lane === 'solo');
  if (solo >= 0) return active.length || excluded.has((pending[solo] as Pending).id) ? -1 : solo;
  const seconds = (entry: Pending) => prices.get(entry.id) ?? longest;
  const work = new Map<string | undefined, number>();
  for (const entry of pending) {
    work.set(entry.lane, (work.get(entry.lane) ?? 0) + seconds(entry));
  }
  const pressure = ({ lane }: Pending) =>
    (work.get(lane) as number) / (lane === undefined ? jobs : lanes.capacity(lane));
  let next = -1;
  for (const [index, entry] of pending.entries()) {
    if (excluded.has(entry.id)) continue;
    if (
      entry.lane !== undefined &&
      active.filter(({ lane }) => lane === entry.lane).length >= lanes.capacity(entry.lane)
    )
      continue;
    const previous = pending[next];
    if (overloaded) {
      const time = prices.get(entry.id) ?? Infinity;
      const prior = previous ? (prices.get(previous.id) ?? Infinity) : Infinity;
      if (!previous || time < prior || (time === prior && entry.index < previous.index))
        next = index;
      continue;
    }
    const difference = previous ? pressure(entry) - pressure(previous) : 0;
    if (
      !previous ||
      difference > 0 ||
      (difference === 0 &&
        (seconds(entry) > seconds(previous) ||
          (seconds(entry) === seconds(previous) && entry.index < previous.index)))
    )
      next = index;
  }
  return next;
}

type Active = {
  id: string;
  lane?: string;
  allocation: ReturnType<Lanes['allocate']>;
  done: Promise<void>;
  ownsJob: boolean;
  resume?: () => void;
};

export class Admissions {
  readonly active = new Map<number, Active>();
  private wake = () => {};
  private readonly starts = new Map<string, { tasks: string[]; resume: () => void }>();
  changed = Promise.resolve();
  constructor(
    readonly jobs: number,
    private readonly budget: CoreBudget,
  ) {}
  count() {
    return [...this.active.values()].filter((entry) => entry.ownsJob).length;
  }
  listen() {
    this.changed = new Promise<void>((resolve) => {
      this.wake = resolve;
    });
  }
  notify = () => this.wake();
  entry(index: number) {
    const entry = this.active.get(index);
    if (!entry) throw new Error(`missing active task at ${index}`);
    return entry;
  }
  suspend(index: number) {
    this.budget.release(this.entry(index).id);
    if (this.jobs === 1) return;
    this.entry(index).ownsJob = false;
    this.notify();
  }
  async resume(index: number) {
    const entry = this.entry(index);
    if (entry.ownsJob && this.budget.owns(entry.id)) return;
    await new Promise<void>((resolve) => {
      entry.resume = resolve;
      this.notify();
    });
  }
  /** Resolves once `id`, a provider start needed by `tasks`, holds its claim, or on cancellation. */
  async claimStart(id: string, tasks: string[]) {
    await new Promise<void>((resume) => {
      this.starts.set(id, { tasks, resume });
      this.notify();
    });
  }
  resumeReady(cancelled: boolean, priority?: (id: string) => RunPriority) {
    let held = false;
    for (const [, entry] of [...this.active].sort(([a], [b]) => a - b)) {
      if (!entry.resume) continue;
      if (!cancelled) {
        if (!entry.ownsJob && this.count() >= this.jobs) continue;
        if (!this.budget.claim(entry.id, priority?.(entry.id))) {
          held = true;
          continue;
        }
      }
      entry.ownsJob = true;
      const resume = entry.resume;
      entry.resume = undefined;
      resume();
    }
    return held;
  }
  get startsWaiting() {
    return this.starts.size > 0;
  }
  resumeStarts(cancelled: boolean, priority?: (id: string) => RunPriority) {
    let held = false;
    for (const [id, { tasks, resume }] of this.starts) {
      const classes = tasks.map((task) => priority?.(task));
      const urgent = classes.find((jobClass) => jobClass !== 'background');
      const background = classes.length > 0 && classes.every((value) => value === 'background');
      if (!cancelled && !this.budget.claim(id, background ? 'background' : urgent)) {
        held = true;
        continue;
      }
      this.starts.delete(id);
      resume();
    }
    return held;
  }
}
