import { expect, test } from 'bun:test';
import { alive, fixture, killGroup, spawn, task, until } from './support/jobs';

const sleeping = 'echo $$ > scratch/pid; sleep 120; :';

function assertIncomplete(f: ReturnType<typeof fixture>) {
  expect(f.rows()).toMatchObject([{ task: 'work', outcome: 'incomplete' }]);
  expect(f.rows('proofs')).toEqual([]);
}

test('SIGHUP drains the task group and records incomplete with exit 129', async () => {
  const f = fixture({ work: task(sleeping) });
  const { child, output } = spawn(f);
  let pid: number | undefined;
  try {
    await until(() => f.has('pid'));
    pid = Number(f.read('pid'));
    child.kill('SIGHUP');
    await until(() => child.exitCode !== null);
    expect(await child.exited).toBe(129);
    expect(alive(-pid)).toBe(false);
    assertIncomplete(f);
  } finally {
    if (pid) killGroup(pid);
    if (child.exitCode === null) child.kill('SIGKILL');
    await child.exited;
    await output;
  }
}, 30000);
