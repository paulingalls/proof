import { expect, test } from 'bun:test';
import { appendFileSync, existsSync, readdirSync, writeFileSync } from 'node:fs';
import { groupAlive } from '../src/process-table';
import { alive, family, fixture, killGroup, preloaded, stop, task, until } from './support/jobs';

const clock = new URL('./support/fast-clock.ts', import.meta.url).pathname;
function timed(f: ReturnType<typeof fixture>, seconds: number) {
  const steps = `${f.directory()}/steps`;
  writeFileSync(steps, '');
  f.env.FAST_CLOCK_TIMEOUT_MS = String(seconds * 1000);
  f.env.FAST_CLOCK_STEPS = steps;
  return {
    ...preloaded(f, `await import(${JSON.stringify(clock)});`),
    armed: () => existsSync(`${steps}.armed`),
    advance: () => appendFileSync(steps, '\n'),
  };
}
const held = (phase: string) =>
  `echo $$ > scratch/${phase}-leader; sh -c 'echo $$ > scratch/${phase}-child; touch scratch/${phase}-ready; while [ ! -f scratch/turn ]; do sleep 0.01; done' & wait`;
async function cleanup(
  f: ReturnType<typeof fixture>,
  run: ReturnType<typeof timed>,
  phase: string,
) {
  if (f.has(`${phase}-leader`)) killGroup(Number(f.read(`${phase}-leader`)));
  await stop(run.child);
  await run.output;
}
function gone(f: ReturnType<typeof fixture>, phase: string) {
  expect(groupAlive(Number(f.read(`${phase}-leader`)))).toBe(false);
  expect(alive(Number(f.read(`${phase}-child`)))).toBe(false);
}

for (const seconds of [2700, 7.5]) {
  test(`a start waiting for a turn past ${seconds}s is killed, stopped and named`, async () => {
    const f = fixture(
      { dependent: task('touch scratch/dependent', ['stack']) },
      { stack: { start: held('start'), stop: 'echo stopped >> scratch/stops' } },
    );
    if (seconds !== 2700) {
      const declaration = JSON.parse(await Bun.file(`${f.repo.path}/proof.yaml`).text());
      declaration.providers.stack['start-timeout'] = seconds;
      f.repo.commit({ 'proof.yaml': JSON.stringify(declaration) });
    }
    const run = timed(f, seconds);
    try {
      await until(() => run.armed() && f.has('start-ready'));
      expect(run.child.exitCode).toBeNull();
      run.advance();
      await until(() => run.child.exitCode !== null);
      expect(await run.child.exited).toBe(1);
      gone(f, 'start');
      expect(f.read('stops')).toBe('stopped\n');
      expect(f.has('dependent')).toBe(false);
      expect(f.rows()).toMatchObject([{ task: 'dependent', outcome: 'incomplete' }]);
      expect(f.rows('proofs')).toEqual([]);
      const out = (await run.output).join('\n');
      expect(out).toMatch(
        new RegExp(`incomplete dependent;.*provider 'stack'.*${seconds} seconds`),
      );
      expect(out).toContain(
        `provider 'stack' start failed: killed at budget after ${seconds} seconds`,
      );
    } catch (error) {
      throw new Error(`${error}\n${run.text()}\n${family(run.child.pid)}`);
    } finally {
      await cleanup(f, run, 'start');
    }
  });
}

test('a stop past five minutes is killed and failed; other stops and task proof survive', async () => {
  const f = fixture(
    { a: task('true', ['first', 'second']) },
    {
      first: { start: 'true', stop: held('stop') },
      second: { start: 'true', stop: 'touch scratch/second-stopped' },
    },
  );
  const run = timed(f, 300);
  try {
    await until(() => run.armed() && f.has('stop-ready'));
    expect(run.child.exitCode).toBeNull();
    run.advance();
    await until(() => run.child.exitCode !== null);
    expect(await run.child.exited).toBe(1);
    gone(f, 'stop');
    expect(f.has('second-stopped')).toBe(true);
    expect((await run.output).join('\n')).toContain("provider 'first' stop failed");
    expect(f.rows()).toMatchObject([{ task: 'a', outcome: 'green' }]);
    expect(f.rows('proofs')).toHaveLength(1);
    expect(f.repo.cli(['plan', '--json'], f.env).out).toContain('PROVEN');
    expect(readdirSync(`${f.env.PROOF_STATE_DIR}/provider-records`)).toEqual([]);
  } catch (error) {
    throw new Error(`${error}\n${run.text()}\n${family(run.child.pid)}`);
  } finally {
    await cleanup(f, run, 'stop');
  }
});
