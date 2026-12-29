import { cpus, hostname } from 'node:os';
import pkg from '../package.json';
import { CoreBudget } from './core-budget';
import type { Beat, BeatEvent } from './heartbeat';
import { hostBusySeconds } from './host-load';
import { Jobs } from './jobs';
import { postgres, UnreachableStore } from './postgres';

const send = (event: BeatEvent) => postMessage(event);

async function run({ url, project, capacity, kind, every }: Beat, stopped: Promise<void>) {
  const backend = postgres(url);
  const budget = new CoreBudget(capacity);
  const jobs = new Jobs(backend);
  let previous = { busy: hostBusySeconds(), at: performance.now(), waiting: [] as string[] };
  let warned = false;
  let beating: Promise<void> | undefined;
  async function beat() {
    const current = { busy: hostBusySeconds(), at: performance.now(), waiting: [] as string[] };
    const figure = {
      busy: (current.busy - previous.busy) / ((current.at - previous.at) / 1000),
      cpus: cpus().length,
      waiting: previous.waiting,
    };
    // A failed write leaves a gap; recovery must not average across it.
    previous = current;
    try {
      const usage = budget.placement();
      current.waiting = await jobs.registerWorker(
        project,
        hostname(),
        process.platform,
        pkg.version,
        usage,
        kind,
        budget.figures(usage, true),
        figure,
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
