import { expect, test } from 'bun:test';
import { fixture, task } from './support/jobs';

test('host CPU reports a persistent hold once and reports again after admission', () => {
  const burn = (ms: number) =>
    `bun -e 'const children = Array.from({ length: 2 }, () => Bun.spawn([process.execPath,
      "-e", "const end = Date.now() + ${ms}; while (Date.now() < end) {}"]));
      const codes = await Promise.all(children.map(child => child.exited));
      process.exit(codes.some(code => code !== 0) ? 1 : 0);'`;
  const f = fixture({
    burn: task(burn(4000)),
    short: task('sleep 2'),
    again: task(burn(3000)),
    last: task('true'),
  });
  const result = f.repo.cli(['run', '--jobs', '2'], { ...f.env, PROOF_CPUS: '1' });
  expect(result.code).toBe(0);
  expect(result.out).toContain('summary: green 4, red 0, incomplete 0, proven 0, unreached 0');
  const holds = result.out.split('\n').filter((line) => line.startsWith('host CPU:'));
  expect(holds).toHaveLength(2);
  for (const [index, id] of ['again', 'last'].entries()) {
    const match = holds[index]?.match(
      new RegExp(`^host CPU: holding ${id}; busy (\\d+\\.\\d) of 1 CPUs, 1 running$`),
    );
    expect(match).toBeTruthy();
    expect(Number(match?.[1])).toBeGreaterThanOrEqual(0.5);
  }
}, 30000);

for (const [jobs, values] of [
  ['1', ['0']],
  ['2', ['x', '1.5', '01']],
] as const) {
  for (const value of values) {
    test(`PROOF_CPUS=${JSON.stringify(value)} fails before tasks with jobs ${jobs}`, () => {
      const f = fixture({ a: task('touch scratch/ran') });
      const result = f.repo.cli(['run', '--jobs', jobs], { ...f.env, PROOF_CPUS: value });
      expect(result.code).toBe(2);
      expect(result.err).toContain('PROOF_CPUS');
      expect(f.has('ran')).toBe(false);
    });
  }
}
