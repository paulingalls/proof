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
  done: Promise<void>;
  ownsJob: boolean;
  slot?: number;
  startClaim?: boolean;
  resume?: () => void;
};

export class Admissions {
  readonly active = new Map<number, Active>();
  private wake = () => {};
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
  async starting(index: number, claim = true) {
    const entry = this.entry(index);
    entry.startClaim = claim;
    if (!claim) this.budget.releaseSolo();
    if (claim && !this.budget.owns(entry.id)) await this.resume(index, true);
    entry.ownsJob = this.jobs === 1 && claim;
    this.notify();
  }
  async resume(index: number, beforeStart = false) {
    const entry = this.entry(index);
    if (!beforeStart) entry.startClaim = undefined;
    if (entry.ownsJob && this.budget.owns(entry.id)) return;
    await new Promise<void>((resolve) => {
      entry.resume = resolve;
      this.notify();
    });
  }
  resumeReady(
    cancelled: boolean,
    minimum: (id: string, slot?: number) => number,
    priority?: (id: string) => RunPriority,
    worker = false,
  ) {
    let held = false;
    for (const [, entry] of [...this.active].sort(([a], [b]) => a - b)) {
      if (!entry.resume) continue;
      const commandSlot = this.jobs === 1 || entry.startClaim !== true;
      if (!cancelled) {
        if (
          [...this.active.values()].some(
            (other) =>
              other !== entry &&
              (other.ownsJob || this.budget.owns(other.id)) &&
              (entry.lane === 'solo' || other.lane === 'solo'),
          )
        )
          continue;
        if (commandSlot && !entry.ownsJob && this.count() >= this.jobs) continue;
        if (
          !this.budget.claim(entry.id, priority?.(entry.id), minimum(entry.id, entry.slot), {
            worker,
            solo: entry.lane === 'solo',
          })
        ) {
          if (entry.lane === 'solo') this.budget.releaseSolo();
          held = true;
          continue;
        }
      }
      entry.ownsJob = commandSlot;
      const resume = entry.resume;
      entry.resume = undefined;
      resume();
    }
    return held;
  }
}
