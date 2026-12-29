import type { Socket } from 'bun';

/** Forwards to the store and counts how often the client waited for an answer before asking on. */
export function counted(store: string) {
  const { hostname, port } = new URL(store);
  type Peer = { peer: Promise<Socket<undefined>>; silent: boolean };
  const clients = new Set<Socket<Peer>>();
  const peers = new Set<Socket<undefined>>();
  let trips = 0;
  let asking = false;
  let silenceNew = false;
  let swallowed = 0;
  let afterQuery: (() => void) | undefined;
  let delay = 0;
  let delayedAt = 0;
  let stopped = false;
  const listener = Bun.listen<Peer>({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open(client) {
        clients.add(client);
        let messages = Buffer.alloc(0);
        let ready = 0;
        let ordered = Promise.resolve();
        client.data = {
          silent: silenceNew,
          peer: Bun.connect<undefined>({
            hostname,
            port: Number(port),
            socket: {
              open(peer) {
                peers.add(peer);
                if (stopped) peer.terminate();
              },
              data(_, bytes) {
                if (client.data.silent) {
                  swallowed++;
                  return;
                }
                asking = false;
                const copy = Buffer.from(bytes);
                messages = Buffer.concat([messages, copy]);
                let query = false;
                while (messages.length >= 5) {
                  const length = messages.readUInt32BE(1) + 1;
                  if (messages.length < length) break;
                  if (messages[0] === 90 && ++ready > 1) query = true;
                  messages = messages.subarray(length);
                }
                if (delay && ready > 1 && !delayedAt) delayedAt = Date.now();
                const remaining = delayedAt ? Math.max(0, delayedAt + delay - Date.now()) : 0;
                ordered = ordered.then(async () => {
                  if (remaining) await Bun.sleep(remaining);
                  if (!stopped && !client.data.silent) client.write(copy);
                  if (query) afterQuery?.();
                });
              },
              close(peer) {
                peers.delete(peer);
                client.end();
              },
              error: () => void client.end(),
            },
          }),
        };
      },
      async data(client, bytes) {
        if (client.data.silent) {
          swallowed++;
          return;
        }
        if (!asking) trips++;
        asking = true;
        const copy = Buffer.from(bytes);
        (await client.data.peer).write(copy);
      },
      async close(client) {
        clients.delete(client);
        (await client.data.peer).end();
      },
    },
  });
  // A listener that forwards to itself takes every free port on the machine within seconds.
  if (Number(port) === listener.port) throw new Error('the proxy would forward to itself');
  const proxied = new URL(store);
  proxied.port = String(listener.port);
  return {
    url: proxied.href,
    trips: () => trips,
    swallowed: () => swallowed,
    delayedAt: () => delayedAt,
    afterQuery(callback: () => void) {
      afterQuery = callback;
    },
    silence(all = false) {
      for (const client of clients) client.data.silent = true;
      silenceNew = all;
    },
    resume() {
      for (const client of clients) client.data.silent = false;
      silenceNew = false;
    },
    delay(ms: number) {
      delay = ms;
    },
    stop() {
      stopped = true;
      listener.stop(true);
      for (const peer of peers) peer.terminate();
    },
  };
}

/** Restates the silence limit in src/postgres.ts. */
export const limit = 45_000;

/** Ends only this child when it outlives its bound, and fails with what it printed. */
export async function bounded<T>(
  run: ReturnType<typeof import('./work').launch>,
  work: () => Promise<T>,
  ms: number,
) {
  const deadline = setTimeout(() => run.child.kill('SIGKILL'), ms);
  try {
    return await work();
  } catch (error) {
    throw new Error(`${error}\nstdout: ${run.out()}\nstderr: ${run.err()}`);
  } finally {
    clearTimeout(deadline);
    if (run.child.exitCode === null) run.child.kill('SIGKILL');
    await run.done;
  }
}
