import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { Repo } from './support/repo';

const snapshot = 384 * 128 * 1024;

// Returns the runner's peak RSS growth when `change` rewrites the declaration of four tasks
// that otherwise select only one small file beside a snapshot of 384 distinct payload files.
function growth(jobs: number, sleep: number, change: (doc: Record<string, unknown>) => void) {
  const r = new Repo();
  try {
    for (let i = 0; i < 384; i++) {
      r.write(
        `payload/${i}`,
        String(i)
          .padStart(8, '0')
          .repeat(16 * 1024),
      );
    }
    const tasks = Object.fromEntries(
      Array.from({ length: 4 }, (_, i) => [
        `task-${i}`,
        { run: `test "$(cat source)" = selected && sleep ${sleep}`, inputs: ['source'] },
      ]),
    );
    const doc: Record<string, unknown> = { version: 1, project: 'sandbox-memory', tasks };
    r.commit({ source: 'selected', 'proof.yaml': JSON.stringify(doc) });
    const run = (state: string) => {
      const result = r.cli(['run', '--jobs', String(jobs)], {
        PROOF_STATE_DIR: join(r.path, '.git', state),
      });
      expect(result.code, result.err + result.out).toBe(0);
      for (const name of Object.keys(tasks)) {
        expect(result.out).toContain(`green ${name}; proof published`);
      }
      if (typeof result.maxRSS !== 'number') throw new Error('missing runner max RSS');
      return result.maxRSS;
    };
    const baseline = run('baseline');
    change(doc);
    r.commit({ 'proof.yaml': JSON.stringify(doc) });
    const changed = run('changed');
    const measurements = `baseline=${baseline}, changed=${changed} bytes`;
    for (const rss of [baseline, changed]) {
      expect(Number.isFinite(rss), measurements).toBe(true);
      expect(rss, measurements).toBeGreaterThan(8 * 1024 * 1024);
    }
    return { delta: changed - baseline, measurements };
  } finally {
    r.close();
  }
}

test('root delivery keeps runner peak RSS within three snapshots of selection only', () => {
  const { delta, measurements } = growth(2, 1, (doc) => {
    doc.delivered = ['**'];
  });
  // Main measured about six snapshots here (280 MB); batching leaves about one plus allocator slack.
  expect(delta, measurements).toBeLessThan(3 * snapshot);
}, 60_000);

test('selected inputs keep runner peak RSS within five snapshots of one small file', () => {
  const { delta, measurements } = growth(4, 3, (doc) => {
    for (const task of Object.values(doc.tasks as Record<string, { inputs: string[] }>))
      task.inputs.push('payload/**');
  });
  // Retained bytes measured about nine snapshots (415 MiB); digests about two serially and under
  // three in the parallel slow suite. Five sits between with room on both sides.
  expect(delta, measurements).toBeLessThan(5 * snapshot);
}, 60_000);
