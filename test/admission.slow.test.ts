import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { fixture, task } from './support/jobs';

test('admission uses frozen plan medians and recomputes pending lane pressure', () => {
  const cases: {
    ids: string[];
    seconds: Record<string, number | number[]>;
    expected: string[];
    ios?: number;
    jobs?: number;
  }[] = [
    { ids: ['x', 'y', 'z'], seconds: { x: [1, 1, 9], y: 5, z: 3 }, expected: ['y', 'z', 'x'] },
    {
      ids: ['i1', 'i2', 'u1', 'u2', 'u3'],
      seconds: { i1: 10, i2: 10, u1: 6, u2: 6, u3: 6 },
      expected: ['i1', 'u1', 'u2', 'i2', 'u3'],
      ios: 1,
    },
    {
      ids: ['i1', 'i2', 'u1'],
      seconds: { i1: 10, i2: 10, u1: 15 },
      expected: ['u1', 'i1', 'i2'],
      ios: 2,
    },
    {
      ids: ['i1', 'u1', 'u2', 'u3'],
      seconds: { i1: 10, u1: 9, u2: 9, u3: 9 },
      expected: ['i1', 'u1'],
      ios: 1,
      jobs: 2,
    },
    { ids: ['p', 'r', 'q'], seconds: { p: 1, r: 4 }, expected: ['r', 'q', 'p'] },
    { ids: ['q', 'r', 'p'], seconds: { p: 1, r: 4 }, expected: ['q', 'r', 'p'] },
    { ids: ['z', 'x', 'y'], seconds: {}, expected: ['z', 'x', 'y'] },
  ];
  for (const { ids, seconds, expected, ios, jobs = 1 } of cases) {
    const tasks = Object.fromEntries(
      ids.map((id) => [
        id,
        {
          ...task(`echo ${id} >> scratch/starts`),
          lane: ios && id.startsWith('i') ? 'ios' : undefined,
        },
      ]),
    );
    const f = fixture(tasks);
    if (ios)
      f.repo.commit({
        'proof.yaml': JSON.stringify({ version: 1, project: 'jobs', lanes: { ios }, tasks }),
      });
    const samples = Object.entries(seconds).flatMap(([id, value]) =>
      [value].flat().map((sample) => ({ id, sample })),
    );
    if (samples.length) {
      const recorded = f.repo.cli(
        ['record', ids[0] as string, '--outcome', 'green', '--seconds', '1'],
        f.env,
      );
      expect(recorded.code, recorded.err).toBe(0);
      const { id: _, ...row } = f.rows()[0] as { id: number };
      const names = Object.keys(row);
      using db = new Database(join(f.env.PROOF_STATE_DIR, 'proof.db'));
      db.exec('PRAGMA foreign_keys = OFF; DELETE FROM proofs; DELETE FROM results');
      const insert = db.query(
        `INSERT INTO results (${names.map((name) => `"${name}"`)}) VALUES (${names.map(() => '?')})`,
      );
      for (const { id, sample } of samples)
        insert.run(...(Object.values({ ...row, task: id, seconds: sample }) as string[]));
    }
    const result = f.run(
      '--jobs',
      String(jobs),
      ...(Object.keys(seconds).length ? ['--fresh'] : []),
    );
    expect(result.code, result.out + result.err).toBe(0);
    const starts = f.read('starts').trim().split('\n');
    // With jobs > 1 the first admissions start together; only their set is ordered.
    expect(jobs === 1 ? starts : starts.slice(0, jobs).sort(), ids.join(',')).toEqual(expected);
    expect(
      result.out
        .split('\n')
        .filter((line) => line.startsWith('RUN '))
        .map((line) => line.split(':')[0]),
    ).toEqual(ids.map((id) => `RUN ${id}`));
  }
  // Seven sequential CLI runs take about 3 s alone; under host load they exceed the 5 s default.
}, 20000);
