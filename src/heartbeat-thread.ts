import { hostname } from 'node:os';
import pkg from '../package.json';
import { CoreBudget } from './core-budget';
import type { Beat, BeatEvent } from './heartbeat';
import { maximumLoad, overload } from './host-load';
import { Jobs } from './jobs';
import { postgres, UnreachableStore } from './postgres';

const send = (event: BeatEvent) => postMessage(event);

async function run({ url, project, capacity, kind, every }: Beat, stopped: Promise<void>) {
  const backend = postgres(url);
  const budget = new CoreBudget(capacity);
  const jobs = new Jobs(backend);
  let warned = false;
  let beating: Promise<void> | undefined;
  async function beat() {
    try {
      await jobs.registerWorker(
        project,
        hostname(),
        process.platform,
        pkg.version,
        budget.snapshot(),
        kind,
        // For people to read: beats are so far apart that each measures only a quarter second.
        overload(maximumLoad()),
      );
      warned = false;
    } catch (error) {
      if (!(error instanceof UnreachableStore)) throw error;
      if (!warned) send({ warning: error.message });
      warned = true;
    }
  }
  const broken = Promise.withResolvers<void>();
  const timer = setInterval(() => {
    beating ??= beat()
      .catch(broken.reject)
      .finally(() => {
        beating = undefined;
      });
  }, every);
  try {
    await Promise.race([stopped, broken.promise]);
  } finally {
    clearInterval(timer);
    await beating;
    budget.close();
    await backend.close();
  }
}

declare const self: Worker;
const stop = Promise.withResolvers<void>();
self.onmessage = ({ data }: MessageEvent<Beat | 'stop'>) => {
  if (data === 'stop') return stop.resolve();
  run(data, stop.promise)
    .catch((error) => send({ failure: error instanceof Error ? error.message : String(error) }))
    .finally(() => send({ stopped: true }));
};
