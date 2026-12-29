import type { Socket } from 'bun';

/** Forwards to the store and counts how often the client waited for an answer before asking on. */
export function counted(store: string) {
  const { hostname, port } = new URL(store);
  type Peer = { peer: Promise<Socket<undefined>> };
  let trips = 0;
  let asking = false;
  const listener = Bun.listen<Peer>({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open(client) {
        client.data = {
          peer: Bun.connect({
            hostname,
            port: Number(port),
            socket: {
              data(_, bytes) {
                asking = false;
                client.write(bytes);
              },
              close: () => void client.end(),
            },
          }),
        };
      },
      async data(client, bytes) {
        if (!asking) trips++;
        asking = true;
        const copy = Buffer.from(bytes);
        (await client.data.peer).write(copy);
      },
      async close(client) {
        (await client.data.peer).end();
      },
    },
  });
  // A listener that forwards to itself takes every free port on the machine within seconds.
  if (Number(port) === listener.port) throw new Error('the proxy would forward to itself');
  const proxied = new URL(store);
  proxied.port = String(listener.port);
  return { url: proxied.href, trips: () => trips, stop: () => listener.stop(true) };
}
