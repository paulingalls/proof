import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { fixture, task } from './support/jobs';
import { loaded } from './support/work';

test('admission uses frozen plan medians and recomputes pending lane pressure', () => {
  type Case = {
    ids: string[];
    seconds: Record<string, number | number[]>;
    expected: string[];
    ios?: number;
    jobs?: number;
    idle?: number;
    solos?: string[];
  };
  const cases: Case[] = [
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
    ...[0, 0.9].flatMap((idle): Case[] => [
      {
        ids: ['q', 'r', 'p', 'z'],
        seconds: { p: 1, r: 4, z: 0 },
        expected: idle ? ['q', 'r', 'p', 'z'] : ['z', 'p', 'r', 'q'],
        idle,
      },
      {
        ids: ['i1', 'i2', 'u1'],
        seconds: { i1: 10, i2: 10, u1: 1 },
        ios: 1,
        expected: idle ? ['i1', 'i2', 'u1'] : ['u1', 'i1', 'i2'],
        idle,
      },
      { ids: ['z', 'x', 'y'], seconds: {}, expected: ['z', 'x', 'y'], idle },
    ]),
    {
      ids: ['long', 'short', 's1', 's2'],
      seconds: { long: 8, short: 1, s1: 20, s2: 30 },
      expected: ['s1', 's2', 'short', 'long'],
      solos: ['s1', 's2'],
      idle: 0,
    },
  ];
  for (const { ids, seconds, expected, ios, jobs = 1, idle, solos } of cases) {
    const tasks = Object.fromEntries(
      ids.map((id) => [
        id,
        {
          ...task(`echo ${id} >> scratch/starts`),
          lane: solos?.includes(id) ? 'solo' : ios && id.startsWith('i') ? 'ios' : undefined,
        },
      ]),
    );
    const f = fixture(tasks);
    if (idle !== undefined) {
      const host = loaded();
      host.set(9, 0, idle);
      Object.assign(f.env, host.env);
    }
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
      result.out.match(/admission: overloaded host; shortest eligible task first/g) ?? [],
    ).toHaveLength(idle === 0 ? 1 : 0);
    expect(
      result.out
        .split('\n')
        .filter((line) => line.startsWith('RUN '))
        .map((line) => line.split(':')[0]),
    ).toEqual(ids.map((id) => `RUN ${id}`));
  }
  // Fourteen sequential CLI runs take about 6 s alone, past the 5 s default: twice the cases, so
  // twice the limit the seven had.
}, 40000);
