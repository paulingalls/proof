import { type ContainerSnapshot, containerFits } from './container-memory';
import { backgroundPromotionMs, type jobPriority } from './core-budget';
import { type CoreUsage, shortages } from './host-room';
import type { Job } from './jobs';

export function chooseJobs(
  jobs: (Job & { own: boolean })[],
  priority: ReturnType<typeof jobPriority>,
  usage: CoreUsage,
  containers: () => ContainerSnapshot | undefined,
) {
  let room: ContainerSnapshot | undefined;
  let read = false;
  const fitting = (job: Job) => {
    if (job.container_gb !== null && !read) {
      room = containers();
      read = true;
    }
    return !jobShortages(job, usage, room).length;
  };
  const normal = jobs.filter((job) => priority(job) === 'normal');
  const preferred = normal.length ? normal : jobs;
  const old = normal.find((job) => Date.now() - Date.parse(job.posted_at) >= backgroundPromotionMs);
  const commits = [...new Set(preferred.map((job) => job.commit))];
  const commit =
    commits.find((commit) =>
      preferred.some((job) => job.commit === commit && job.own && fitting(job)),
    ) ?? commits.find((commit) => preferred.some((job) => job.commit === commit && fitting(job)));
  const first = old ?? preferred.find((job) => job.commit === commit) ?? preferred[0];
  return {
    jobs: first ? jobs.filter((job) => job.commit === first.commit) : [],
    intent: old?.id,
    priority,
  };
}

export function jobShortages(
  job: Pick<Job, 'price' | 'peak_gb' | 'container_gb'>,
  usage: CoreUsage,
  room?: ContainerSnapshot,
) {
  const reasons = shortages(usage, job.price, job.peak_gb);
  if (job.container_gb !== null && (!room || !containerFits(room, job.container_gb)))
    reasons.push('containers');
  return reasons;
}
