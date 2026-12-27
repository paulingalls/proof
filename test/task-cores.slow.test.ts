import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { join } from 'node:path';
import { Repo } from './support/repo';

const repos: Repo[] = [];
afterEach(() => {
  for (const repo of repos.splice(0)) repo.close();
});

for (const children of [true, false])
  test(children ? 'CPU includes both waited children' : 'sleep records little CPU', () => {
    const repo = new Repo();
    repos.push(repo);
    repo.commit({
      'worker.ts': `const start = process.cpuUsage();
        while (true) {
          const used = process.cpuUsage(start);
          if (used.user + used.system >= 1_000_000) break;
        }`,
      'proof.yaml': JSON.stringify({
        version: 1,
        project: 'cores',
        tasks: {
          work: {
            run: children
              ? `'${process.execPath}' worker.ts & a=$!; '${process.execPath}' worker.ts & b=$!; wait $a; wait $b`
              : 'sleep 2',
            inputs: ['worker.ts'],
          },
        },
      }),
    });
    const state = join(repo.path, '.git/state');
    const result = repo.cli(['run', '--jobs', '1'], { PROOF_STATE_DIR: state });
    expect(result.code, result.err + result.out).toBe(0);
    using db = new Database(join(state, 'proof.db'));
    const row = db
      .query<{ cpu_seconds: number; seconds: number }, []>(
        'SELECT cpu_seconds, seconds FROM results',
      )
      .get();
    if (!row) throw new Error('missing result');
    expect(typeof row.cpu_seconds).toBe('number');
    expect(Number.isFinite(row.cpu_seconds)).toBe(true);
    expect(row.seconds).toBeGreaterThan(0);
    if (children) expect(row.cpu_seconds).toBeGreaterThanOrEqual(1.8);
    else {
      expect(row.seconds).toBeGreaterThanOrEqual(2);
      expect(row.cpu_seconds).toBeGreaterThanOrEqual(0);
      expect(row.cpu_seconds).toBeLessThan(0.5);
    }
    expect(result.out).toContain(`; cores ${(row.cpu_seconds / row.seconds).toFixed(1)}`);
  }, 120_000);
