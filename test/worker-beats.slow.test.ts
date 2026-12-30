import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { exited, Postgres, waitFor } from './support/postgres';
import { waitFile } from './support/wait-file';
import { clone, directory, launch, setup, task } from './support/work';

const postgres = new Postgres(true);
beforeAll(async () => {
  await postgres.start();
}, 180_000);
afterAll(async () => {
  await postgres.close();
});

test('a worker blocked planning a commit still shows as live and stops cleanly', async () => {
  const control = directory();
  const plan = join(control, 'plan');
  writeFileSync(plan, '');
  const f = await setup(postgres, undefined, {
    generate: {
      run: `touch '${control}/planning'; ${waitFile(control, 'plan', 0.05)}; echo '{"tasks":{}}' > "$PROOF_DECLARATIONS/none.yaml"`,
      inputs: ['input'],
    },
  });
  expect(f.post().code).toBe(0);
  await f.sql`DELETE FROM generated`; // The worker has to generate for itself.
  rmSync(plan);
  rmSync(join(control, 'planning'));
  const preload = join(control, 'cpu.ts');
  const readings = join(control, 'readings');
  const burning = join(control, 'burning');
  const tick = join(control, 'tick');
  writeFileSync(tick, '1');
  writeFileSync(burning, '0.4');
  writeFileSync(readings, '');
  writeFileSync(
    preload,
    `import { mock } from 'bun:test';
    import * as os from 'node:os';
    import { isMainThread } from 'node:worker_threads';
    import { appendFileSync, existsSync, readFileSync } from 'node:fs';
    const real = { ...os }, start = performance.now();
    let user = 0, last = start, beat = 0;
    const Thread = globalThis.Worker;
    globalThis.Worker = class extends Thread {
      constructor(url, options) { super(url, { ...options, preload: [import.meta.path] }); }
    };
    const interval = setInterval;
    globalThis.setInterval = (fn, ms, ...args) => interval(ms === 20000 ? () => {
      if (!existsSync(${JSON.stringify(tick)})) return fn();
      const next = Number(readFileSync(${JSON.stringify(tick)}, 'utf8'));
      if (next > beat) { beat = next; fn(); }
    } : fn, ms === 20000 ? 500 : ms, ...args);
    mock.module('node:os', () => ({ ...real, availableParallelism: () => 2, cpus: () => {
      const at = performance.now();
      user += (at - last) * (existsSync(${JSON.stringify(burning)}) ? Number(readFileSync(${JSON.stringify(burning)}, 'utf8')) : 0); last = at;
      if (!isMainThread) appendFileSync(${JSON.stringify(readings)}, JSON.stringify({at, busy: user * 4 / 1000}) + '\\n');
      return Array.from({length: 4}, () => ({times: {user, nice: 0, sys: 0, irq: 0, idle: at - start - user}}));
    }}));`,
  );
  const running = launch(
    f.worker,
    ['work'],
    { ...f.workerEnv, PROOF_CPUS: undefined, PROOF_MEMORY_GB: '4', PROOF_CONTAINER_GB: '4' },
    preload,
  );
  const { child, done } = running;
  try {
    await waitFor(async () => existsSync(join(control, 'planning')));
    await waitFor(async () => (await f.sql`SELECT 1 FROM host_minutes`).length > 0);
    let ticks = 1;
    const beat = async () => {
      const [before] = await f.sql`SELECT seen_at::text AS at FROM workers WHERE project = 'work'`;
      writeFileSync(tick, String(++ticks));
      await waitFor(
        async () =>
          child.exitCode !== null ||
          (await f.sql`SELECT seen_at::text AS at FROM workers WHERE project = 'work'`)[0]?.at !==
            before.at,
      );
      expect(child.exitCode, running.err()).toBeNull();
    };
    const verdicts: { phase: string; idle: unknown[]; waiting: unknown[]; readings: unknown }[] =
      [];
    const verdict = async (phase: string) => {
      const rows =
        await f.sql`SELECT busy, waiting, idle_while_waiting, hold_reasons FROM host_minutes`;
      verdicts.push({
        phase,
        idle: rows.map((row: { idle_while_waiting: boolean | null }) => row.idle_while_waiting),
        waiting: rows.map((row: { waiting: boolean }) => row.waiting),
        readings: rows,
      });
    };
    const [sample] = await f.sql`SELECT * FROM host_minutes`;
    const [first, second] = readFileSync(readings, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(sample.cpus).toBe(4);
    expect(sample.busy, JSON.stringify({ sample, first, second })).toBeCloseTo(
      (second.busy - first.busy) / ((second.at - first.at) / 1000),
      1,
    );
    expect(sample.busy).toBeGreaterThan(0.5);
    expect(sample.waiting).toBe(true);
    await f.sql`CREATE FUNCTION pin_minute() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN NEW.minute := coalesce((SELECT min(minute) FROM host_minutes), NEW.minute); RETURN NEW; END $$`;
    await f.sql`CREATE TRIGGER pin_minute BEFORE INSERT ON host_minutes FOR EACH ROW EXECUTE FUNCTION pin_minute()`;
    await verdict('first observation');
    await beat();
    await verdict('whole quiet interval');
    const unexplained = (await f.sql`SELECT hold_reasons FROM host_minutes`)[0].hold_reasons;
    writeFileSync(burning, '0.9');
    await beat();
    await verdict('later busy beat');
    // Busy, it judged no reason: the one this minute already has stays.
    expect((await f.sql`SELECT hold_reasons FROM host_minutes`)[0].hold_reasons).toEqual({
      unexplained: true,
    });
    writeFileSync(burning, '0.4');
    const other = clone(f.source);
    other.commit({
      'proof.yaml': JSON.stringify({ version: 1, project: 'other', tasks: { a: task() } }),
    });
    const secondWorker = launch(
      other,
      ['work', '--fresh'],
      { ...f.workerEnv, PROOF_CPUS: undefined, PROOF_MEMORY_GB: '4', PROOF_CONTAINER_GB: '4' },
      preload,
    );
    const beaten = () =>
      f.sql`SELECT 1 FROM workers WHERE project = 'other' AND seen_at > 'epoch'::timestamptz`;
    await waitFor(async () => (await beaten()).length > 0);
    // Registration writes no minute; after it, only a beat moves seen_at.
    await f.sql`UPDATE workers SET seen_at = 'epoch' WHERE project = 'other'`;
    await beat();
    await waitFor(async () => (await beaten()).length > 0);
    expect(await f.sql`SELECT busy, cpus, depth, waiting FROM host_minutes`).toEqual([
      { busy: sample.busy, cpus: 4, depth: 1, waiting: true },
    ]);
    const report = f.poster.cli(['stats', '--json'], f.env);
    expect(report.code, report.err).toBe(0);
    secondWorker.child.kill('SIGTERM');
    await exited(secondWorker.child, secondWorker.done);
    writeFileSync(tick, '0');
    await f.sql`UPDATE host_minutes SET idle_while_waiting = false`;
    const restarted = launch(
      other,
      ['work', '--fresh'],
      { ...f.workerEnv, PROOF_CPUS: '2' },
      preload,
    );
    await waitFor(async () => (await beaten()).length > 0);
    await f.sql`UPDATE workers SET seen_at = 'epoch' WHERE project = 'other'`;
    writeFileSync(tick, String(ticks));
    await waitFor(async () => (await beaten()).length > 0);
    expect(await f.sql`SELECT idle_while_waiting FROM host_minutes`).toEqual([
      { idle_while_waiting: false },
    ]);
    restarted.child.kill('SIGTERM');
    await exited(restarted.child, restarted.done);
    writeFileSync(burning, '0');
    await f.sql`UPDATE jobs SET platforms = '["another-platform"]'`;
    await beat();
    await f.sql`DELETE FROM host_minutes`;
    await beat();
    await f.sql`UPDATE jobs SET platforms = ${JSON.stringify([process.platform])}`;
    writeFileSync(burning, '0.9');
    await beat();
    await beat();
    await verdict('busy waiting after quiet sample');
    expect((await f.sql`SELECT hold_reasons FROM host_minutes`)[0].hold_reasons).toBeNull();
    await f.sql`UPDATE jobs SET platforms = '["another-platform"]'`;
    writeFileSync(burning, '0');
    await beat();
    await f.sql`DELETE FROM host_minutes`;
    await f.sql`UPDATE jobs SET platforms = ${JSON.stringify([process.platform])}`;
    await beat();
    await f.sql`UPDATE jobs SET claim_host = 'elsewhere', claim_token = 'held', claimed_at = clock_timestamp()`;
    await beat();
    await verdict('claimed after observation');
    expect((await f.sql`SELECT hold_reasons FROM host_minutes`)[0].hold_reasons).toBeNull();
    expect(
      verdicts.map(({ phase, idle, waiting }) => ({ phase, idle, waiting })),
      JSON.stringify(verdicts),
    ).toEqual([
      { phase: 'first observation', idle: [null], waiting: [true] },
      { phase: 'whole quiet interval', idle: [true], waiting: [true] },
      { phase: 'later busy beat', idle: [true], waiting: [true] },
      { phase: 'busy waiting after quiet sample', idle: [false], waiting: [true] },
      { phase: 'claimed after observation', idle: [false], waiting: [true] },
    ]);
    expect(JSON.parse(report.out).hosts).toMatchObject([
      { coveredMinutes: 1, idleWhileWaitingMinutes: 1 },
    ]);
    await f.sql`UPDATE jobs SET claim_host = NULL, claim_token = NULL, claimed_at = NULL, price = 1, peak_gb = 1`;
    writeFileSync(burning, '0.4');
    await beat();
    using ledger = new Database(join(f.workerEnv.PROOF_STATE_DIR, 'core-budget.db'));
    using containers = new Database(join(f.workerEnv.PROOF_STATE_DIR, 'container-memory.db'));
    containers.exec(
      'CREATE TABLE reservations (run TEXT, owner INTEGER, gb REAL, held INTEGER, sequence INTEGER)',
    );
    containers
      .query('INSERT INTO reservations VALUES (?, ?, 2, 1, 1)')
      .run('container', process.pid);
    const observed: { reason: string; rows: unknown }[] = [];
    for (const [reason, cores, memory] of [
      ['reserved', 2, 0],
      ['busy', 1, 0],
      ['memory', 0, 4],
      ['containers', 0, 0],
      ['line', 0, 0],
      ['solo', 0, 0],
      ['reserved+memory', 2, 4],
      ['own waiter first', 0, 0],
      ['background waiter, normal job', 0, 0],
      ['background waiter, background job', 0, 0],
    ] as const) {
      ledger.exec(
        'DELETE FROM claims; DELETE FROM waiters; DELETE FROM background_waiters; DELETE FROM solos',
      );
      ledger
        .query(
          'INSERT INTO claims (run, task, owner, price, memory, claimed_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run('holder', 'task', process.pid, cores, memory, Date.now());
      const wait = ledger.query('INSERT INTO waiters (run, owner, requested) VALUES (?, ?, ?)');
      if (reason === 'own waiter first') wait.run('own', child.pid as number, Date.now() + 60_000);
      if (reason === 'line' || reason === 'own waiter first')
        wait.run('other', process.pid, Date.now() + 60_000);
      if (reason.startsWith('background'))
        ledger
          .query(
            'INSERT INTO background_waiters (run, owner, requested, asked) VALUES (?, ?, ?, ?)',
          )
          .run('other', process.pid, Date.now() + 60_000, Date.now());
      if (reason === 'solo')
        ledger.query('INSERT INTO solos VALUES (?, ?)').run('solo', process.pid);
      await f.sql`UPDATE jobs SET container_gb = ${reason === 'containers' ? 4 : null},
        class = ${reason.endsWith('background job') ? 'background' : 'normal'}`;
      await beat(); // Read the changed eligible job dimensions.
      await f.sql`UPDATE host_minutes SET hold_reasons = NULL`;
      await beat();
      observed.push({ reason, rows: await f.sql`SELECT hold_reasons FROM host_minutes` });
    }
    expect(unexplained, JSON.stringify(observed)).toEqual({ unexplained: true });
    const expected: Record<string, string[]> = {
      'reserved+memory': ['reserved', 'memory'],
      'own waiter first': ['unexplained'],
      'background waiter, normal job': ['unexplained'],
      'background waiter, background job': ['line'],
    };
    expect(observed).toEqual(
      observed.map(({ reason }) => ({
        reason,
        rows: [
          {
            hold_reasons: Object.fromEntries(
              (expected[reason] ?? [reason]).map((key) => [key, true]),
            ),
          },
        ],
      })),
    );
    ledger.exec(
      'DELETE FROM claims; DELETE FROM waiters; DELETE FROM background_waiters; DELETE FROM solos',
    );
    await f.sql`UPDATE host_minutes SET hold_reasons = '{"reserved": true, "memory": true}'`;
    await beat();
    expect((await f.sql`SELECT hold_reasons FROM host_minutes`)[0].hold_reasons).toEqual({
      reserved: true,
      memory: true,
      unexplained: true,
    });
    rmSync(tick);
    await f.sql`DROP TRIGGER pin_minute ON host_minutes`;
    await f.sql`UPDATE jobs SET platforms = '["another-platform"]'`;
    await f.sql`DELETE FROM host_minutes`;
    await waitFor(
      async () => (await f.sql`SELECT 1 FROM host_minutes WHERE NOT waiting`).length > 0,
    );
    await f.sql`UPDATE jobs SET platforms = ${JSON.stringify([process.platform])}, claim_host = 'elsewhere', claim_token = 'held', claimed_at = clock_timestamp()`;
    await f.sql`DELETE FROM host_minutes`;
    await waitFor(async () => (await f.sql`SELECT 1 FROM host_minutes`).length > 0);
    expect(await f.sql`SELECT DISTINCT depth, waiting FROM host_minutes`).toEqual([
      { depth: 0, waiting: false },
    ]);
    await f.sql`UPDATE jobs SET claim_host = NULL, claim_token = NULL, claimed_at = NULL`;
    await f.sql`UPDATE workers SET seen_at = clock_timestamp() - interval '91 seconds'`;
    await waitFor(async () => f.poster.cli(['doctor'], f.env).out.includes('live; last seen'));
    writeFileSync(plan, '');
    await waitFor(
      async () => (await f.sql`SELECT 1 FROM jobs WHERE outcome = 'green'`).length === 1,
    );
    writeFileSync(burning, '0.9');
    await f.sql`CREATE FUNCTION unavailable() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'sample unavailable' USING ERRCODE = '57P01'; END $$`;
    await f.sql`CREATE TRIGGER unavailable BEFORE INSERT ON host_minutes FOR EACH ROW EXECUTE FUNCTION unavailable()`;
    await f.sql`DELETE FROM host_minutes`;
    await waitFor(async () => running.err().includes('heartbeat unavailable; retrying:'));
    rmSync(burning);
    const reads = readFileSync(readings, 'utf8').split('\n').length;
    await waitFor(async () => readFileSync(readings, 'utf8').split('\n').length >= reads + 6);
    expect(running.err().match(/heartbeat unavailable; retrying:/g)).toHaveLength(1);
    expect(child.exitCode).toBeNull();
    await f.sql`DROP TRIGGER unavailable ON host_minutes`;
    await waitFor(async () => (await f.sql`SELECT 1 FROM host_minutes`).length > 0);
    expect((await f.sql`SELECT busy, idle_while_waiting FROM host_minutes`)[0]).toEqual({
      busy: 0,
      idle_while_waiting: null,
    });
    await f.sql`DELETE FROM host_minutes`;
    await waitFor(
      async () => (await f.sql`SELECT 1 FROM host_minutes WHERE NOT waiting`).length > 0,
    );
    child.kill('SIGTERM');
    await exited(child, done);
    expect((await done).code).toBe(143);
    // A beat after the worker removed itself would bring it back.
    expect(await f.sql`SELECT host FROM workers`).toEqual([]);
  } finally {
    writeFileSync(plan, '');
    child.kill('SIGKILL');
    await done;
  }
}, 30_000);
