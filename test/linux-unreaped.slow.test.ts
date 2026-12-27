import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fixture, spawn, task } from './support/jobs';

test.skipIf(process.platform !== 'linux')(
  'a killed group member that nobody reaps does not hold the run',
  async () => {
    const f = fixture({ a: task('sleep 60 & echo $! > scratch/pid') });
    const { child, output } = spawn(f);
    const bound = setTimeout(() => child.kill('SIGKILL'), 20000);
    const code = await child.exited;
    clearTimeout(bound);
    const [out, err] = await output;
    expect(code, err + out).toBe(0);
    expect(out).toContain('killed 1 processes left by a');
    expect(out).toContain('green a; proof published');
    expect(f.rows()).toMatchObject([{ outcome: 'green' }]);
    // Under a reaping PID 1 the member vanishes and this case would prove nothing.
    expect(readFileSync(`/proc/${f.read('pid').trim()}/stat`, 'utf8')).toMatch(/\) Z /);
  },
);
