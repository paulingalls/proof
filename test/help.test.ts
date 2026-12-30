import { afterAll, expect, test } from 'bun:test';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { Repo } from './support/repo';

const repo = new Repo();
const outside = mkdtempSync(join(tmpdir(), 'proof-help-outside-'));
afterAll(() => {
  repo.close();
  rmSync(outside, { recursive: true, force: true });
});

const usages: Record<string, string> = {
  post: 'usage: proof post [--set <name> | --tasks <id> ...] [--wait] [--priority normal|background] [--fresh | --on <platform>] [--rerun-red <reason>]',
  work: 'usage: proof work [--once] [--fresh]',
  host: 'usage: proof host [--drain | --stop | --start [<worker>...]]',
  plan: 'usage: proof plan [--since <ref>] [--set <name>] [--json]',
  record: 'usage: proof record <task> --outcome green|red|incomplete [--seconds N]',
  lint: 'usage: proof lint',
  run: 'usage: proof run [--fresh | --staged | --since <ref> | --on <platform>] [--rerun-red <reason>] [--strict-inputs] [--jobs N] [--tasks <id> ... | --set <name>] [--offer] [--priority immediate|normal|background]',
  doctor: 'usage: proof doctor',
  status: 'usage: proof status --ref <ref> [--set <name>] [--json]',
  why: 'usage: proof why <task>',
  stats: 'usage: proof stats [--since Nd] [--set <name>] [--json]',
  flakes: 'usage: proof flakes [--since Nd]',
  help: 'usage: proof help [<command>]',
};

const declared = {
  'proof.yaml root fields': [
    'version',
    'project',
    'inputs',
    'tasks',
    'include',
    'generate',
    'worker',
    'coverage',
    'exempt',
    'providers',
    'lanes',
    'dimensions',
    'unkeyed',
    'super-only',
  ],
  'Task fields': [
    'run',
    'inputs',
    'env',
    'links',
    'needs',
    'sets',
    'platforms',
    'lane',
    'dimensions',
    'keyed',
    'timeout',
  ],
  'Provider fields': ['start', 'stop', 'lane', 'cores', 'memory-gb'],
};

for (const args of [
  ['work', '--priority', 'background'],
  ['record'],
  ['plan', '--json', '--help'],
  ['doctor', '--help', 'x'],
  ['run', '--tasks', '--help'],
  ['run', '--offer', '--offer'],
  ['run', '--offer', '--staged'],
  ['run', '--offer', '--strict-inputs'],
  ...['run', 'post'].flatMap((command) => [
    [command, '--on'],
    [command, '--on', 'darwin', '--on', 'linux'],
    [command, '--on', 'darwin', '--fresh'],
  ]),
  ...['--staged', '--strict-inputs'].map((flag) => ['run', '--on', 'linux', flag]),
  ['run', '--on', 'linux', '--since', 'HEAD'],
]) {
  test(`preserves usage error: ${args.join(' ')}`, () => {
    expect(repo.cli(args)).toEqual({ code: 2, out: '', err: `proof: ${usages[args[0] ?? '']}\n` });
  });
}

for (const args of [
  ['run', '--priority'],
  ['run', '--priority', 'immediate', '--priority', 'normal'],
  ...['1', 'urgent'].map((value) => ['run', '--priority', value]),
  ['run', '--priority', 'immediate', '--offer'],
  ['run', '--offer', '--priority', 'immediate'],
  ['post', '--priority', 'immediate'],
]) {
  test(`priority error before task work: ${args.join(' ')}`, () => {
    const result = repo.cli(args);
    expect(result.code).toBe(2);
    expect(result.out).toBe('');
    expect(result.err).toBe(
      'proof: --priority: run accepts immediate|normal|background; post and offer accept normal|background\n',
    );
  });
}

test('repository commands refuse sha256 object format', () => {
  const path = mkdtempSync(join(tmpdir(), 'proof-sha256-'));
  try {
    expect(Bun.spawnSync(['git', 'init', '-q', '--object-format=sha256', path]).exitCode).toBe(0);
    writeFileSync(join(path, 'proof.yaml'), 'version: 1\nproject: sha256\ntasks: {}\n');
    expect(Bun.spawnSync(['git', '-C', path, 'add', '.']).exitCode).toBe(0);
    expect(
      Bun.spawnSync([
        'git',
        '-C',
        path,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-qm',
        'fixture',
      ]).exitCode,
    ).toBe(0);
    const result = repo.cli(['plan'], { PROOF_STATE_DIR: join(path, '.git/state') }, path);
    expect(result.code).toBe(2);
    expect(result.err).toContain("unsupported object format 'sha256'");
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

test('non-help calls outside git still fail at git discovery', () => {
  const result = repo.cli(['plan', '--nope'], {}, outside);
  expect(result.code).toBe(2);
  expect(result.out).toBe('');
  expect(result.err).toContain('not a git repository');
  expect(result.err).not.toContain('usage:');
});

for (const cwd of [repo.path, outside]) {
  test(`general help aliases without configuration in ${cwd}`, () => {
    const canonical = repo.cli([], {}, cwd);
    expect(canonical.code).toBe(0);
    expect(canonical.err).toBe('');
    for (const args of [['--help'], ['-h'], ['help']])
      expect(repo.cli(args, {}, cwd)).toEqual(canonical);
    expect(canonical.out).toBe(repo.cli([]).out);
    expect(canonical.out).not.toContain('PROOF_MAX_LOAD');
    for (const name of Object.keys(usages))
      expect(canonical.out.match(new RegExp(`^  ${name} +\\S.+$`, 'gm'))).toHaveLength(1);
    for (const [section, fields] of Object.entries(declared)) {
      const body = canonical.out.split(`${section}:\n`)[1]?.split('\n\n')[0] ?? '';
      for (const field of fields) expect(body).toMatch(new RegExp(`\\b${field}:`));
    }
    for (const text of [
      'version: 1',
      'solo',
      '$name',
      "'!'",
      '{path, json: [members]}',
      '{imports-of: entry}',
      '{maestro: flow}',
      'PROOF_STORE',
      'PROOF_STATE_DIR',
      'XDG_CONFIG_HOME',
      'XDG_STATE_HOME',
      'HOME',
      'PROOF_LANES',
      'PROOF_CPUS',
      'larger of claimed and measured busy cores',
      'disables CPU measurement',
      'PROOF_LANE_SLOT',
      'PROOF_PROVIDER_ENV',
      'PROOF_DECLARATIONS',
      '0: successful',
      '1: run red/incomplete',
      '2: usage/configuration/declaration/store/log error',
      '129: SIGHUP or lost parent',
      '130: SIGINT',
      '143: SIGTERM',
    ])
      expect(canonical.out).toContain(text);
  });

  test(`every dispatch command has help and aliases in ${cwd}`, () => {
    const diagnostic = repo.cli(['nope'], {}, cwd).err;
    const names = diagnostic.match(/^commands: (.+)$/m)?.[1]?.split(', ') ?? [];
    expect([...names].sort()).toEqual(Object.keys(usages).sort());
    for (const name of names) {
      const result = repo.cli([name, '--help'], {}, cwd);
      expect(result.code).toBe(0);
      expect(result.err).toBe('');
      const lines = result.out.trim().split('\n');
      expect(lines[0]).toBe(usages[name]);
      expect(lines[1]?.trim().length).toBeGreaterThan(0);
      expect(result.out.match(/^usage: /gm)).toHaveLength(1);
      expect(repo.cli([name, '-h'], {}, cwd)).toEqual(result);
      expect(repo.cli(['help', name], {}, cwd)).toEqual(result);
    }
  });

  test(`unknown commands name the error and valid dispatch names in ${cwd}`, () => {
    for (const args of [['nope'], ['help', 'nope'], ['check', 'x']]) {
      const result = repo.cli(args, {}, cwd);
      expect(result.code).toBe(2);
      expect(result.out).toBe('');
      expect(result.err).toContain(
        `proof: unknown command '${args[0] === 'help' ? args[1] : args[0]}'\n`,
      );
      const names = result.err.match(/^commands: (.+)$/m)?.[1]?.split(', ') ?? [];
      expect(names).toHaveLength(13);
      expect(names.sort()).toEqual(Object.keys(usages).sort());
    }
    expect(repo.cli(['help', 'run', 'extra'], {}, cwd)).toEqual({
      code: 2,
      out: '',
      err: `proof: ${usages.help}\n`,
    });
  });
}

test('installed reference paths resolve from a relocated module with spaces', () => {
  const copy = mkdtempSync(join(tmpdir(), 'proof help copy '));
  try {
    cpSync(new URL('../src', import.meta.url), join(copy, 'src'), { recursive: true });
    cpSync(new URL('../package.json', import.meta.url), join(copy, 'package.json'));
    mkdirSync(join(copy, 'docs'));
    for (const path of ['README.md', 'docs/commands.md']) writeFileSync(join(copy, path), 'stub');
    const result = Bun.spawnSync([process.execPath, '--no-env-file', join(copy, 'src/cli.ts')], {
      cwd: outside,
      env: { HOME: copy, PROOF_STORE: 'invalid' },
    });
    expect(result.exitCode).toBe(0);
    expect(result.stderr.toString()).toBe('');
    const paths = [...result.stdout.toString().matchAll(/^ {2}(?:README|Commands): (.+)$/gm)].map(
      (match) => match[1] as string,
    );
    expect(paths).toHaveLength(2);
    for (const [i, path] of paths.entries()) {
      expect(isAbsolute(path)).toBe(true);
      expect(existsSync(path)).toBe(true);
      expect(realpathSync(path)).toBe(
        realpathSync(join(copy, i ? 'docs/commands.md' : 'README.md')),
      );
    }
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
});

test('plan and stats help describe retained figures', () => {
  expect(repo.cli(['help', 'plan']).out).toContain('totals');
  const stats = repo.cli(['help', 'stats']).out;
  expect(stats).toContain('timings, recent peak cores, host utilization, sampled queue depth');
  expect(stats).not.toMatch(/held|saved/);
});

test('run help describes shared core admission at every job count', () => {
  const out = repo.cli(['help', 'run']).out;
  expect(out).toContain('shared core budget');
  expect(out).toContain('including --jobs 1');
  expect(out).not.toContain('Above 1, host CPU');
  expect(out).toContain('PROOF_CPUS');
  expect(out).toContain('--offer');
  expect(out).toContain('--priority immediate|normal|background');
  expect(out).toContain('--staged defaults to immediate');
  expect(out).toContain('container reservations');
  expect(out).toContain('waits for claimed tasks');
  expect(out).toContain('--on darwin|linux');
  expect(out).toContain('ordinary workers');
  expect(out).toContain('no local fallback');
});

test('post and doctor help describe worker warnings and listings', () => {
  expect(repo.cli(['post', '--help']).out).toContain('no live worker');
  expect(repo.cli(['post', '--help']).out).toContain('--fresh');
  expect(repo.cli(['post', '--help']).out).toContain('--on darwin|linux');
  expect(repo.cli(['doctor', '--help']).out).toContain('job kind');
  expect(repo.cli(['doctor', '--help']).out).toContain('lost workers');
});

test('work help describes preparation before generation and retry after failure', () => {
  const help = repo.cli(['work', '--help']).out;
  expect(help).toContain('register');
  expect(help).toContain('--fresh');
  expect(help).toContain('ordinary');
  expect(help).toContain('worker.setup');
  expect(help).toContain('before generated declarations');
  expect(help).toContain('retry after failure in ten minutes');
});

test('host help lists its forms and names the installed manual section', () => {
  const result = repo.cli(['host', '--help'], {}, outside);
  expect(result.code).toBe(0);
  for (const text of [
    'usage: proof host',
    '--drain [<worker>...]',
    '--stop',
    '--start',
    'host add',
    '--tools',
    '--env',
  ])
    expect(result.out).toContain(text);
  expect(result.out).not.toContain('launchd example');
  expect(result.out).toContain(`sections "Keeping a host's workers running"`);
  const general = repo.cli(['--help'], {}, outside).out.match(/Commands: (.+)$/m)?.[1];
  expect(result.out).toContain(`\n  ${general}\n`);
});

for (const command of ['run', 'post']) {
  test(`${command} refuses an unknown target even after task selection`, () => {
    const result = repo.cli([command, '--tasks', 'a', '--on', 'windows']);
    expect(result.code).toBe(2);
    expect(result.err).toContain('--on: expected darwin or linux');
  });
}
