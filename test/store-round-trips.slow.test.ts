import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { Socket } from 'bun';
import { output, Postgres, watchOutput } from './support/postgres';
import { setup, task } from './support/work';

const postgres = new Postgres();
beforeAll(async () => {
  await postgres.start();
}, 180_000);
afterAll(async () => {
  await postgres.close();
});

/** Forwards to the store and counts how often the client waited for an answer before asking on. */
function counted(store: string) {
  const { hostname, port } = new URL(store);
  type Peer = { peer: Promise<Socket<undefined>> };
  let trips = 0;
  let asking = false;
  const listener = Bun.listen<Peer>({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open(client) {
        // A store far away delivers a burst's answers together. Passed on one by one, a busy
        // host's answers each look like a wait of their own, though no question waited for them.
        const held: Buffer[] = [];
        let release: ReturnType<typeof setTimeout> | undefined;
        client.data = {
          peer: Bun.connect({
            hostname,
            port: Number(port),
            socket: {
              data(_, bytes) {
                held.push(Buffer.from(bytes));
                release ??= setTimeout(() => {
                  release = undefined;
                  asking = false;
                  client.write(Buffer.concat(held.splice(0)));
                }, 20);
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

const count = 60;
const ids = Array.from({ length: count }, (_, i) => `t${i}`);

test('deciding many tasks does not wait on the store once per task', async () => {
  const f = await setup(postgres, Object.fromEntries(ids.map((id) => [id, task()])));
  f.poster.git('push', 'origin', 'HEAD:refs/heads/posted');
  // The last run finds every task proven by the one before it.
  const run = ['run', '--jobs', '1'];
  for (const args of [['plan'], ['stats'], ['post'], run, run]) {
    const store = counted(f.env.PROOF_STORE);
    let decided: number | undefined;
    try {
      const env = { ...f.env, PROOF_STORE: store.url };
      const child = f.poster.spawnCli(args, env);
      const result = await (args[0] === 'run'
        ? watchOutput(child, (out) => {
            if (out.includes(`RUN ${ids.at(-1)}:`)) decided ??= store.trips();
          })
        : output(child));
      expect(result.err).toBe('');
      expect(result.code).toBe(0);
      if ((decided ?? store.trips()) >= count)
        throw new Error(`${args[0]} waited on the store ${decided ?? store.trips()} times`);
    } finally {
      store.stop();
    }
  }
}, 60_000);
