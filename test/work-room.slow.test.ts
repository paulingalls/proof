import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { output, Postgres, waitFor, watchOutput } from './support/postgres';
import { clone, directory, setup, task } from './support/work';

const postgres = new Postgres();
beforeAll(async () => {
  await postgres.start();
}, 180_000);
afterAll(async () => {
  await postgres.close();
});

test('two hosts share a commit in grants of two, counting a legacy price as one', async () => {
  const control = directory();
  const f = await setup(
    postgres,
    Object.fromEntries(
      ['a', 'b', 'c'].map((id) => [
        id,
        task(`touch '${control}/${id}'; while [ ! -f '${control}/release' ]; do sleep 0.05; done`),
      ]),
    ),
  );
  expect(f.post().code).toBe(0);
  await f.sql`UPDATE jobs SET price = NULL WHERE task = 'c'`;
  const env = { ...f.workerEnv, PROOF_CPUS: '2' };
  const first = f.worker.spawnCli(['work', '--once'], env);
  const firstDone = output(first);
  const other = clone(f.source);
  const otherEnv = { ...env, PROOF_STATE_DIR: directory() };
  let second: ReturnType<typeof other.spawnCli> | undefined;
  let secondDone: ReturnType<typeof output> | undefined;
  try {
    await waitFor(async () => existsSync(join(control, 'a')) && existsSync(join(control, 'b')));
    expect(await f.sql`SELECT task, claim_host IS NOT NULL AS held FROM jobs ORDER BY id`).toEqual([
      { task: 'a', held: true },
      { task: 'b', held: true },
      { task: 'c', held: false },
    ]);
    second = other.spawnCli(['work', '--once'], otherEnv);
    secondDone = output(second);
    await waitFor(async () => existsSync(join(control, 'c')));
    writeFileSync(join(control, 'release'), '');
    const [one, two] = await Promise.all([firstDone, secondDone]);
    expect(one.code).toBe(0);
    expect(two.code).toBe(0);
    expect(one.err + two.err).toBe('');
    expect(one.out.match(/finished job /g)).toHaveLength(2);
    expect(two.out.match(/finished job /g)).toHaveLength(1);
    expect(await f.sql`SELECT outcome FROM jobs`).toEqual(Array(3).fill({ outcome: 'green' }));
    for (const [state, count] of [
      [env.PROOF_STATE_DIR, 2],
      [otherEnv.PROOF_STATE_DIR, 1],
    ] as const) {
      using db = new Database(join(state, 'proof.db'));
      expect(db.query("SELECT task FROM results WHERE outcome = 'green'").all()).toHaveLength(
        count,
      );
    }
  } finally {
    writeFileSync(join(control, 'release'), '');
    first.kill('SIGTERM');
    second?.kill('SIGTERM');
    await Promise.all([firstDone, secondDone]);
  }
});

test('once waits for host room, reports it once, and claims after an ordinary run releases it', async () => {
  const control = directory();
  const f = await setup(postgres, {
    a: task(),
    local: task(
      `touch '${control}/ready'; while [ ! -f '${control}/release' ]; do sleep 0.05; done`,
      { platforms: undefined },
    ),
  });
  expect(f.post().code).toBe(0);
  const env = { ...f.workerEnv, PROOF_CPUS: '1' };
  const local = f.poster.spawnCli(['run', '--tasks', 'local'], env);
  const localDone = output(local);
  let child: ReturnType<typeof f.worker.spawnCli> | undefined;
  let done: ReturnType<typeof output> | undefined;
  let text = '';
  try {
    await waitFor(async () => existsSync(join(control, 'ready')));
    child = f.worker.spawnCli(['work', '--once'], env);
    done = watchOutput(child, (out) => {
      text = out;
    });
    await waitFor(async () => text.includes('waiting for room') || text.includes('holding a'));
    expect(text).toContain('work: waiting for room; required 1.0 cores; claimed 1.0 of 1 cores');
    await Bun.sleep(700);
    expect(text.match(/work: waiting for room/g)).toHaveLength(1);
    expect(child.exitCode).toBe(null);
    expect(await f.sql`SELECT claim_host, outcome FROM jobs`).toEqual([
      { claim_host: null, outcome: null },
    ]);
    writeFileSync(join(control, 'release'), '');
    expect((await localDone).code).toBe(0);
    const result = await done;
    expect(result.code).toBe(0);
    expect(result.err).toBe('');
    expect(result.out).toContain('finished job');
    expect(await f.sql`SELECT outcome FROM jobs`).toEqual([{ outcome: 'green' }]);
  } finally {
    writeFileSync(join(control, 'release'), '');
    local.kill('SIGTERM');
    child?.kill('SIGTERM');
    await Promise.all([localDone, done]);
  }
});

test('an empty ledger takes one oversized job and leaves the next open', async () => {
  const control = directory();
  const f = await setup(postgres, {
    a: task(`touch '${control}/ready'; while [ ! -f '${control}/release' ]; do sleep 0.05; done`),
    b: task(),
  });
  expect(f.post().code).toBe(0);
  await f.sql`UPDATE jobs SET price = 3 WHERE task = 'a'`;
  const child = f.worker.spawnCli(['work', '--once'], { ...f.workerEnv, PROOF_CPUS: '2' });
  const done = output(child);
  try {
    await waitFor(async () => existsSync(join(control, 'ready')));
    expect(await f.sql`SELECT task, claim_host IS NOT NULL AS held FROM jobs ORDER BY id`).toEqual([
      { task: 'a', held: true },
      { task: 'b', held: false },
    ]);
    writeFileSync(join(control, 'release'), '');
    expect((await done).code).toBe(0);
    expect(await f.sql`SELECT outcome FROM jobs`).toEqual(Array(2).fill({ outcome: 'green' }));
  } finally {
    writeFileSync(join(control, 'release'), '');
    child.kill('SIGTERM');
    await done;
  }
});

test('drains consecutive grants of the earliest commit with one checkout and preparation per commit', async () => {
  const control = directory();
  const f = await setup(
    postgres,
    Object.fromEntries(
      ['a', 'b'].map((id) => [
        id,
        task(
          `value=$(cat input); cat input >> '${control}/${id}'; touch "${control}/ready-$value-${id}"; while [ ! -f "${control}/release-$value-${id}" ]; do sleep 0.05; done`,
          { dimensions: ['version'] },
        ),
      ]),
    ),
    {
      dimensions: { version: 'echo hit >> .git/dimensions; cat input' },
      worker: { setup: 'echo hit >> .git/setup', inputs: ['input'] },
    },
  );
  f.worker.write('.git/hooks/post-checkout', '#!/bin/sh\ngit rev-parse HEAD >> .git/checkouts\n');
  chmodSync(join(f.worker.path, '.git/hooks/post-checkout'), 0o755);
  const older = f.poster.git('rev-parse', 'HEAD');
  expect(f.post().code).toBe(0);
  const newer = f.poster.commit({ input: 'new' });
  expect(f.post().code).toBe(0);
  const child = f.worker.spawnCli(['work', '--once'], { ...f.workerEnv, PROOF_CPUS: '1' });
  const done = output(child);
  try {
    for (const value of ['old', 'new']) {
      for (const id of ['a', 'b']) {
        await waitFor(async () => existsSync(join(control, `ready-${value}-${id}`)));
        const commit = value === 'old' ? older : newer;
        expect(f.worker.git('rev-parse', 'HEAD')).toBe(commit);
        if (id === 'a') {
          expect(
            await f.sql`SELECT claim_host FROM jobs WHERE "commit" = ${commit} AND task = 'b'`,
          ).toEqual([{ claim_host: null }]);
        }
        if (value === 'old') {
          expect(
            await f.sql`SELECT claim_host, outcome FROM jobs WHERE "commit" = ${newer}`,
          ).toEqual(Array(2).fill({ claim_host: null, outcome: null }));
        }
        writeFileSync(join(control, `release-${value}-${id}`), '');
      }
    }
    const result = await done;
    expect(result.code).toBe(0);
    expect(result.err).toBe('');
    for (const id of ['a', 'b']) expect(readFileSync(join(control, id), 'utf8')).toBe('oldnew');
    expect(await f.sql`SELECT outcome FROM jobs`).toEqual(Array(4).fill({ outcome: 'green' }));
    expect(readFileSync(join(f.worker.path, '.git/checkouts'), 'utf8')).toBe(
      `${older}\n${newer}\n`,
    );
    expect(readFileSync(join(f.worker.path, '.git/setup'), 'utf8')).toBe('hit\nhit\n');
    expect(readFileSync(join(f.worker.path, '.git/dimensions'), 'utf8')).toBe('hit\nhit\n');
  } finally {
    for (const value of ['old', 'new'])
      for (const id of ['a', 'b']) writeFileSync(join(control, `release-${value}-${id}`), '');
    child.kill('SIGTERM');
    await done;
  }
});
