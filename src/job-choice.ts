import { type ContainerSnapshot, containerFits } from './container-memory';
import {
  backgroundPromotionMs,
  type CoreUsage,
  fits,
  jobPriority,
  taskMemory,
} from './core-budget';
import type { Job } from './jobs';

/** Jobs arrive in posting order, with numeric IDs breaking ties at the registry. */
export function chooseJobs(
  jobs: Job[],
  usage: CoreUsage,
  containers: () => ContainerSnapshot | undefined,
) {
  let room: ContainerSnapshot | undefined;
  let read = false;
  const fitting = (job: Job) => {
    if (!fits(usage, job.price, taskMemory(job.peak_gb, job.task_container_gb))) return false;
    if (job.container_gb === null) return true;
    if (!read) {
      room = containers();
      read = true;
    }
    return room !== undefined && containerFits(room, job.container_gb);
  };
  const normal = jobs.filter((job) => jobPriority(job) === 'normal');
  const preferred = normal.length ? normal : jobs;
  const old = jobs.find((job) => Date.now() - Date.parse(job.posted_at) >= backgroundPromotionMs);
  const commits = [...new Set(preferred.map((job) => job.commit))];
  const commit = commits.find((commit) =>
    preferred.some((job) => job.commit === commit && fitting(job)),
  );
  const first = old ?? preferred.find((job) => job.commit === commit) ?? preferred[0];
  return { jobs: first ? jobs.filter((job) => job.commit === first.commit) : [], intent: old?.id };
}
