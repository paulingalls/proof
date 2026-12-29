import { afterAll, beforeAll, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Postgres } from './support/postgres';
import { directory, setup, task } from './support/work';

const postgres = new Postgres();
beforeAll(async () => {
  await postgres.start();
}, 180_000);
afterAll(async () => {
  await postgres.close();
});

async function fixture() {
  const control = directory();
  const extra = `tasks:\n  made: {run: 'true', inputs: [input], platforms: [${process.platform}]}\n`;
  const f = await setup(
    postgres,
    { a: task('true', { platforms: undefined }) },
    {
      generate: {
        run: `echo hit >> '${control}/generated'; printf '${extra.replaceAll("'", `'"'"'`).replaceAll('\n', '\\n')}' > "$PROOF_DECLARATIONS/made.yaml"`,
        inputs: ['input'],
      },
    },
  );
  const generations = () => readFileSync(join(control, 'generated'), 'utf8').match(/hit/g)?.length;
  return { ...f, generations };
}
const said = 'work: using the declarations its poster generated';

test('a worker runs posted jobs from the poster’s generated declarations', async () => {
  const f = await fixture();
  expect(f.post().code).toBe(0);
  const worked = f.work();
  expect(worked.code, worked.err).toBe(0);
  expect(worked.out).toContain(said);
  expect(await f.sql`SELECT task, outcome FROM jobs`).toEqual([{ task: 'made', outcome: 'green' }]);
  expect(f.generations()).toBe(1);
});

test('a worker generates for itself when the store no longer has them', async () => {
  const f = await fixture();
  expect(f.post().code).toBe(0);
  await f.sql`DELETE FROM generated`;
  const worked = f.work();
  expect(worked.code, worked.err).toBe(0);
  expect(worked.out).not.toContain(said);
  expect(await f.sql`SELECT task, outcome FROM jobs`).toEqual([{ task: 'made', outcome: 'green' }]);
  expect(f.generations()).toBe(2);
});

test('a damaged shared list stops the worker and is named', async () => {
  const f = await fixture();
  expect(f.post().code).toBe(0);
  const [{ identity, payload }] = await f.sql`SELECT identity, payload FROM generated`;
  const bytes = Buffer.from(payload, 'base64');
  bytes[bytes.length - 1] = (bytes.at(-1) as number) ^ 1;
  await f.sql`UPDATE generated SET payload = ${bytes.toString('base64')}`;
  const worked = f.work();
  expect(worked.code).not.toBe(0);
  expect(worked.err).toContain(
    `shared store: table 'generated', project 'work', identity '${identity}'`,
  );
});

test('an offered run shares its declarations and the store keeps the newest 32', async () => {
  const f = await fixture();
  expect(f.poster.cli(['plan'], f.env).code).toBe(0);
  await f.sql`INSERT INTO generated SELECT 'work', i::text, '', clock_timestamp() - i * interval '1 minute'
    FROM generate_series(1, 40) i`;
  f.poster.git('push', 'origin', 'HEAD:refs/heads/posted');
  const offered = f.poster.cli(['run', '--offer'], f.env);
  expect(offered.code, offered.err).toBe(0);
  const [{ generated }] = await f.sql`SELECT generated FROM jobs`;
  const rows = await f.sql`SELECT identity FROM generated ORDER BY used_at DESC`;
  expect(rows).toHaveLength(32);
  expect(rows[0].identity).toBe(generated);
});
