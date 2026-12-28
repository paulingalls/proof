import { hostname } from 'node:os';
import { HostLoad } from './host-load';
import type { Job, Jobs, Worker } from './jobs';
import { matchingWorkers } from './post';

const patience = 60_000;

export function offerLoad(jobs: Jobs, project: string, maximum: number, posted: Job[]) {
  const load = new HostLoad(maximum);
  const ownHost = hostname();
  const tokens = new Map(posted.map((job) => [job.id, job.claim_token]));
  const progress = new Map<string, number>();
  const since = new Map<string, number>();
  const held = new Set<string>();
  const floor = new Set<string>();
  let workers: Worker[] = [];
  let nextWorkers = 0;
  let reportedAt = -Infinity;
  return {
    async observe(rows: Job[]) {
      const now = Date.now();
      for (const job of rows) {
        if (job.claim_token && tokens.get(job.id) !== job.claim_token && job.claim_host !== ownHost)
          progress.set(job.claim_host as string, now);
        tokens.set(job.id, job.claim_token);
        if (job.outcome && job.finishing_host && job.finishing_host !== ownHost)
          progress.set(job.finishing_host, now);
      }
      held.clear();
      floor.clear();
      const reason = load.reason();
      if (reason && now >= nextWorkers) {
        workers = await jobs.workers(project);
        nextWorkers = now + 3_000;
      }
      const pending = new Set<string>();
      if (reason) {
        for (const job of rows) {
          if (job.outcome || job.claim_host) continue;
          const matching = matchingWorkers(workers, job.kind, JSON.parse(job.platforms)).filter(
            (worker) => worker.host !== ownHost,
          );
          if (!matching.some((worker) => worker.no_room === null)) continue;
          pending.add(job.task);
          const started = since.get(job.task) ?? now;
          since.set(job.task, started);
          const lastProgress = Math.max(
            started,
            ...matching.map((worker) => progress.get(worker.host) ?? started),
          );
          if (now - lastProgress < patience) held.add(job.task);
          else floor.add(job.task);
        }
      }
      for (const id of since.keys()) if (!pending.has(id)) since.delete(id);
      if (!held.size) reportedAt = -Infinity;
      else if (now - reportedAt >= patience) {
        console.log(`offer: leaving ${held.size} tasks to hosts with room; ${reason}`);
        reportedAt = now;
      }
    },
    room: (id: string) => !held.has(id),
    claimed(id: string) {
      if (floor.has(id))
        console.log(`offer: starting ${id} here after 60s without remote progress`);
    },
  };
}
