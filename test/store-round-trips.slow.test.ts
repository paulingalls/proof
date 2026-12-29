import { afterAll, beforeAll, expect, test } from 'bun:test';
import { output, Postgres, watchOutput } from './support/postgres';
import { counted } from './support/postgres-proxy';
import { setup, task } from './support/work';

const postgres = new Postgres();
beforeAll(async () => {
  await postgres.start();
}, 180_000);
afterAll(async () => {
  await postgres.close();
});

const count = 60;
const ids = Array.from({ length: count }, (_, i) => `t${i}`);

test('deciding many tasks does not wait on the store once per task', async () => {
  const f = await setup(postgres, Object.fromEntries(ids.map((id) => [id, task()])));
  f.poster.git('push', 'origin', 'HEAD:refs/heads/posted');
  // The last run finds every task proven by the one before it.
  const run = ['run', '--jobs', '1'];
  // The first plan applies the schema; the second finds it applied.
  for (const [index, args] of [['plan'], ['plan'], ['stats'], ['post'], run, run].entries()) {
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
      if (index === 1) expect(store.trips()).toBeLessThan(30);
    } finally {
      store.stop();
    }
  }
}, 60_000);
