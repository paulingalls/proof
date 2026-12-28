import { expect, test } from 'bun:test';
import { fixture, task } from './support/jobs';

for (const args of [
  ['--priority', 'background', '--tasks', 'a'],
  ['--tasks', 'a', '--priority', 'background'],
  ['--fresh', '--priority', 'background', '--tasks', 'a'],
  ['--fresh', '--tasks', 'a'],
]) {
  test(`local priority executes a task: ${args.join(' ')}`, () => {
    const f = fixture({ a: task('touch scratch/a') });
    const result = f.run(...args);
    expect(result.code).toBe(0);
    expect(f.has('a')).toBe(true);
    expect(result.out.split('\n')[0]).toContain(
      args.includes('background') ? '; priority background' : 'tasks, jobs',
    );
    if (!args.includes('background')) expect(result.out).not.toContain('priority background');
  });
}
