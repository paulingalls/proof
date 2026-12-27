import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, task } from './support/jobs';

function declare(f: ReturnType<typeof fixture>, providers: Record<string, unknown>, lanes = {}) {
  const root = Bun.YAML.parse(readFileSync(join(f.repo.path, 'proof.yaml'), 'utf8')) as object;
  f.repo.commit({ 'proof.yaml': JSON.stringify({ ...root, providers, lanes }) });
}

test('provider cores accepts positive fractions and refuses invalid costs naming the provider', () => {
  const f = fixture({ a: task('true', ['device']) });
  declare(f, { device: { start: 'true', cores: 0.25 } });
  expect(f.run().code).toBe(0);
  for (const cores of [0, -1, '2', null, true]) {
    declare(f, { device: { start: 'true', cores } });
    const result = f.repo.cli(['plan'], f.env);
    expect(result.code).toBe(2);
    expect(result.err).toContain("provider 'device'");
    expect(result.err).toContain('cores: expected a positive finite number');
  }
  for (const cores of ['.inf', '-.inf', '.nan']) {
    f.repo.commit({
      'proof.yaml': `version: 1\nproject: jobs\nproviders:\n  device:\n    start: 'true'\n    cores: ${cores}\ntasks: {}\n`,
    });
    const result = f.repo.cli(['plan'], f.env);
    expect(result.code).toBe(2);
    expect(result.err).toContain("provider 'device'");
    expect(result.err).toContain('cores: expected a positive finite number');
  }
  declare(f, { device: { start: 'true', unknown: 2 } });
  const result = f.repo.cli(['plan'], f.env);
  expect(result.code).toBe(2);
  expect(result.err).toContain("provider 'device'");
  expect(result.err).toContain('unknown');
});
