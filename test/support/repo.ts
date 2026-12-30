import {
  appendFileSync,
  constants,
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export function withoutResources(output: string) {
  return output.replace(/; peak \d+\.\d GB(?:; cores \d+\.\d)?/g, '');
}

const cli = new URL('../../src/cli.ts', import.meta.url).pathname;
const fastClock = new URL('./fast-clock.ts', import.meta.url).pathname;

export function isolatedEnv() {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
  );
  // Background maintenance repacks objects while a template's .git is being copied. gc.auto=0 does
  // not stop it: git 2.54 repacks by another task.
  return {
    ...env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'maintenance.auto',
    GIT_CONFIG_VALUE_0: 'false',
  };
}

// A copy-on-write clone costs one directory copy; building a repo costs a dozen git spawns and
// fresh disk writes.
const templates = new Map<string, Repo>();
// For the scripts that build repos. `bun test` never fires this; scripts/guarded removes what
// tests leave.
process.on('exit', () => {
  for (const template of templates.values()) template.close();
});

export function copyDir(source: string, prefix = 'proof-') {
  const path = mkdtempSync(join(tmpdir(), prefix));
  cpSync(source, path, { recursive: true, mode: constants.COPYFILE_FICLONE });
  return path;
}

export class Repo {
  readonly path: string;

  static from(name: string, build: (template: Repo) => void) {
    let template = templates.get(name);
    if (!template) {
      template = new Repo();
      build(template);
      templates.set(name, template);
    }
    return new Repo(undefined, template);
  }

  constructor(source?: Repo, template?: Repo) {
    if (template) {
      this.path = copyDir(template.path);
      return;
    }
    if (!source && templates.has('')) {
      this.path = copyDir((templates.get('') as Repo).path);
      return;
    }
    this.path = mkdtempSync(join(tmpdir(), 'proof-'));
    if (source) this.git('clone', '-q', source.path, '.');
    else this.git('init', '-q');
    this.git('config', 'user.name', 'Proof Test');
    this.git('config', 'user.email', 'proof@example.invalid');
    this.git('config', 'commit.gpgsign', 'false');
    appendFileSync(join(this.path, '.git/info/exclude'), '\n/node_modules/\n');
    this.write('node_modules/example/package.json', '{"name":"example"}');
    this.write('node_modules/example/index.js', 'export default 1;');
    this.write('node_modules/.cache/example', 'cached');
    if (!source && !templates.has('')) templates.set('', new Repo(undefined, this));
  }

  git(...args: string[]) {
    const result = Bun.spawnSync(['git', ...args], { cwd: this.path, env: isolatedEnv() });
    if (result.exitCode !== 0)
      throw new Error(
        `git ${args.join(' ')}: ${result.stderr.toString()}${result.stdout.toString()}`,
      );
    return result.stdout.toString().trim();
  }

  write(path: string, content: string) {
    const target = join(this.path, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }

  commit(files: Record<string, string>) {
    for (const [path, content] of Object.entries(files)) this.write(path, content);
    this.git('add', '.');
    this.git('commit', '-qm', 'fixture');
    return this.git('rev-parse', 'HEAD');
  }

  check(cases: unknown) {
    this.write('.git/cases.yaml', JSON.stringify(cases));
    return this.checkFile('.git/cases.yaml');
  }

  checkFile(path: string, overrides: Record<string, string | undefined> = {}) {
    return this.invoke(new URL('./check.ts', import.meta.url).pathname, [path], overrides);
  }

  cliEnv(overrides: Record<string, string | undefined>) {
    const env: Record<string, string | undefined> = isolatedEnv();
    for (const name of [
      'PROOF_STORE',
      'XDG_CONFIG_HOME',
      'PROOF_STATE_DIR',
      'XDG_STATE_HOME',
      'HOME',
    ])
      delete env[name];
    return {
      ...env,
      PROOF_CPUS: '9007199254740991',
      PROOF_MEMORY_GB: '1000000',
      ...overrides,
    };
  }

  spawnCli(args: string[], overrides: Record<string, string | undefined> = {}, cwd = this.path) {
    const clock =
      overrides.FAST_CLOCK_MS || overrides.FAST_CLOCK_MINUTE ? ['--preload', fastClock] : [];
    return Bun.spawn([process.execPath, ...clock, cli, ...args], {
      cwd,
      env: this.cliEnv(overrides),
      stdout: 'pipe',
      stderr: 'pipe',
    });
  }

  cli(
    args: string[],
    overrides: Record<string, string | undefined> = {},
    cwd = this.path,
  ): { code: number; out: string; err: string; maxRSS?: number } {
    return this.invoke(cli, args, overrides, cwd);
  }

  private invoke(
    script: string,
    args: string[],
    overrides: Record<string, string | undefined>,
    cwd = this.path,
  ): { code: number; out: string; err: string; maxRSS?: number } {
    const result = Bun.spawnSync([process.execPath, '--no-env-file', script, ...args], {
      cwd,
      env: this.cliEnv(overrides),
    });
    if (result.exitCode === null)
      throw new Error(`proof ${args.join(' ')} was killed by ${result.signalCode}`);
    // Non-enumerable so existing toEqual comparisons of cli() results stay exact.
    return Object.defineProperty(
      {
        code: result.exitCode,
        out: result.stdout.toString(),
        err: result.stderr.toString(),
      },
      'maxRSS',
      { value: result.resourceUsage.maxRSS },
    );
  }

  close() {
    rmSync(this.path, { recursive: true, force: true });
  }
}
