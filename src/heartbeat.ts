import type { JobKind } from './jobs';

export type Beat = {
  url: string;
  project: string;
  capacity: number;
  kind: JobKind;
  every: number;
};
export type RoomUpdate = { noRoom: string | undefined };
export type BeatEvent = { stopped: true } | { warning: string } | { failure: string };

/**
 * Keeps a worker's registration fresh from a thread of its own: planning a commit runs
 * generators and reads git without yielding, for longer than the lease on a busy host.
 */
export function startHeartbeat(beat: Beat, failed: (error: Error) => void) {
  const thread = new Worker(new URL('./heartbeat-thread.ts', import.meta.url).href);
  const ended = Promise.withResolvers<void>();
  thread.onmessage = ({ data }: MessageEvent<BeatEvent>) => {
    if ('warning' in data) console.error(`heartbeat unavailable; retrying: ${data.warning}`);
    else if ('failure' in data) failed(new Error(`heartbeat failed: ${data.failure}`));
    else ended.resolve();
  };
  thread.onerror = (event) => {
    failed(new Error(`heartbeat failed: ${event.message}`));
    ended.resolve();
  };
  thread.postMessage(beat);
  return {
    room(noRoom: string | undefined) {
      thread.postMessage({ noRoom } satisfies RoomUpdate);
    },
    /** Resolves once no further beat can arrive, so the registration can be removed. */
    async stop() {
      thread.postMessage('stop');
      await ended.promise;
      thread.terminate();
    },
  };
}
