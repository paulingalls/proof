import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('an unreachable machine fails at connect before provisioning', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'linux-host-'));
  mkdirSync(join(scratch, 'proof/machines'), { recursive: true });
  writeFileSync(
    join(scratch, 'proof/machines/offline.yaml'),
    JSON.stringify({
      ssh: '127.0.0.1',
      store: 'store.invalid:5432',
      workers: {},
    }),
  );
  writeFileSync(join(scratch, 'ssh-config'), 'Host *\n  Port 1\n');
  const result = Bun.spawnSync(
    [
      process.execPath,
      '--no-env-file',
      new URL('../scripts/linux-host', import.meta.url).pathname,
      'add',
      'offline',
    ],
    {
      cwd: scratch,
      env: { ...process.env, XDG_CONFIG_HOME: scratch, HOME: scratch },
      timeout: 15000,
    },
  );
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr.toString()).toContain('connect');
});
