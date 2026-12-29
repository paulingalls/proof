import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { fixture, stop, task, until, wait } from './support/jobs';
import { Postgres } from './support/postgres';
import { withoutResources } from './support/repo';

function logPath(out: string, id: string, outcome = 'red') {
  const line = out
    .split('\n')
    .find((line) => line.startsWith(`${outcome} ${id};`) && line.includes('; log: '));
  expect(line, out).toMatch(/; peak \d+\.\d GB/);
  const path = line?.split('; log: ')[1]?.split('; artifacts: ')[0]?.split('; rerun of red: ')[0];
  if (!path) throw new Error(`missing log path: ${out}`);
  expect(isAbsolute(path)).toBe(true);
  expect(path).toMatch(new RegExp(`-${outcome}\\.log$`));
  return path;
}

function commandBytes(bytes: string) {
  expect(bytes).toMatch(/\nhost load \d+\.\d -> \d+\.\d on \d+ CPUs\n$/);
  return bytes.replace(/(\nexit \d+)?\nhost load .*\n$/, '');
}

function reading(out: string, id: string, outcome = 'red', capacity = '64') {
  const line = out.split('\n').find((line) => line.startsWith(`${outcome} ${id};`));
  const match = line?.match(
    new RegExp(`; (host load \\d+\\.\\d -> \\d+\\.\\d on ${capacity} CPUs); log: `),
  );
  expect(match, out).not.toBeNull();
  return match?.[1] as string;
}

test('red bytes survive sandbox and worktree removal; green leaves no file', () => {
  const f = fixture({
    red: {
      run: 'printf "out\\n"; printf "err\\n" >&2; pwd; printf tail; exit 1',
      inputs: ['input'],
    },
    green: {
      run: `"${process.execPath}" -e 'const b = Buffer.alloc(128 * 1024 * 1024, 1); console.log(b[0])'`,
      inputs: ['input'],
    },
  });
  const worktree = join(f.directory(), 'checkout');
  f.repo.git('worktree', 'add', '--detach', worktree, 'HEAD');
  const result = f.repo.cli(['run', '--jobs', '1'], { ...f.env, PROOF_CPUS: '64' }, worktree);
  expect(result.code, result.err).toBe(1);
  expect(result.err).toBe('');
  expect(result.out).toMatch(/green green; proof published; peak 0\.[1-9] GB/);
  const path = logPath(result.out, 'red');
  expect(path.startsWith(`${f.env.PROOF_STATE_DIR}/logs/jobs/tasks/red/`)).toBe(true);
  expect(path).toContain(
    `-${f
      .rows()
      .find((r) => r.task === 'red')
      ?.key.slice(0, 8)}-red.log`,
  );
  const bytes = readFileSync(path, 'utf8');
  const sandbox = bytes.split('\n')[2] as string;
  expect(bytes).toBe(`out\nerr\n${sandbox}\ntail\nexit 1\n${reading(result.out, 'red')}\n`);
  expect(result.out.split(`out\nerr\n${sandbox}\ntail`)).toHaveLength(2);
  expect(withoutResources(result.out)).toContain('green green; proof published\n');
  expect(existsSync(sandbox)).toBe(false);
  expect(existsSync(join(f.env.PROOF_STATE_DIR, 'logs/jobs/tasks/green'))).toBe(false);
  expect(readdirSync(join(f.env.PROOF_STATE_DIR, 'logs'))).toEqual(['jobs']);
  expect(
    f
      .rows()
      .map((r) => [r.task, r.outcome])
      .sort(),
  ).toEqual([
    ['green', 'green'],
    ['red', 'red'],
  ]);
  f.repo.git('worktree', 'remove', '--force', worktree);
  expect(readFileSync(path, 'utf8')).toBe(bytes);
});

test('serial stdout and stderr arrive live exactly once', async () => {
  const f = fixture({ a: task(`echo live-out; echo live-err >&2; ${wait('release')}`) });
  const child = f.repo.spawnCli(['run', '--jobs', '1'], f.env);
  let out = '';
  const reading = (async () => {
    for await (const chunk of child.stdout) out += Buffer.from(chunk).toString();
  })();
  const err = new Response(child.stderr).text();
  try {
    await until(() => out.includes('live-out\n') && out.includes('live-err\n'));
    f.mark('release');
    expect(await child.exited).toBe(0);
    await reading;
    expect(await err).toBe('');
    expect(out).not.toContain('host load ');
    expect(withoutResources(out)).toContain('green a; proof published\n');
    expect(existsSync(join(f.env.PROOF_STATE_DIR, 'logs/jobs/tasks/a'))).toBe(false);
    for (const marker of ['live-out\n', 'live-err\n']) expect(out.split(marker)).toHaveLength(2);
  } finally {
    f.mark('release');
    await stop(child);
    await reading;
  }
});

test('SIGTERM reaches a task while the live tail is behind a slow stdout', async () => {
  const f = fixture({
    a: task(
      `trap 'touch scratch/stopped; exit 0' TERM; touch scratch/started; i=0; while [ $i -lt 500000 ]; do echo ${'x'.repeat(99)}; i=$((i+1)); done`,
    ),
  });
  const child = f.repo.spawnCli(['run', '--jobs', '1'], f.env);
  const reader = child.stdout.getReader();
  const reading = (async () => {
    while (!(await reader.read()).done) if (!f.has('stopped')) await Bun.sleep(200);
  })();
  try {
    await until(() => f.has('started'));
    await Bun.sleep(200);
    child.kill('SIGTERM');
    await until(() => f.has('stopped'));
    expect(await child.exited).toBe(143);
  } finally {
    child.kill('SIGKILL');
    await reading;
  }
});

test('SIGTERM keeps incomplete bytes after the handler and skips unstarted tasks', async () => {
  const f = fixture(
    {
      a: {
        ...task(`exec '${process.execPath}' signal.ts`),
        ...{ artifacts: ['diagnostic'] },
        inputs: ['input', 'signal.ts'],
      },
      later: task('echo should-not-run'),
    },
    {},
    {
      'signal.ts': `import { writeFileSync } from 'node:fs';
process.on('SIGTERM', () => { writeFileSync('diagnostic', 'handled'); console.log('handled'); process.exit(0); });
console.log(process.cwd());
console.log('cat: omitted: No such file or directory');
console.log('ready');
writeFileSync('scratch/ready', 'yes');
setInterval(() => {}, 100);`,
      omitted: 'yes',
    },
  );
  const child = f.repo.spawnCli(['run', '--jobs', '1'], { ...f.env, PROOF_CPUS: '64' });
  const output = Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  try {
    await until(() => f.has('ready'));
    child.kill('SIGTERM');
    expect(await child.exited).toBe(143);
    const [out, err] = await output;
    expect(err).toBe('');
    const path = logPath(out, 'a', 'incomplete');
    expect(readFileSync(join(path.slice(0, -4), 'diagnostic'), 'utf8')).toBe('handled');
    expect(out).toContain(`; log: ${path}; artifacts: ${path.slice(0, -4)}`);
    const bytes = readFileSync(path, 'utf8');
    const sandbox = bytes.split('\n')[0] as string;
    expect(bytes).toBe(
      `${sandbox}\ncat: omitted: No such file or directory\nready\nhandled\n${reading(out, 'a', 'incomplete')}\n`,
    );
    expect(existsSync(sandbox)).toBe(false);
    expect(out.split('\n').find((line) => line.startsWith('incomplete a;'))).not.toContain(
      'not delivered',
    );
    expect(out.match(/^progress:/gm)).toHaveLength(1);
    expect(out).toContain(
      'progress: 0/2 done; green 0, red 0, incomplete 1, proven 0, unreached 0; task a\n',
    );
    expect(out).toEndWith('summary: green 0, red 0, incomplete 1, proven 0, unreached 0\n');
    expect(f.rows().map((r) => r.outcome)).toEqual(['incomplete']);
    expect(existsSync(join(f.env.PROOF_STATE_DIR, 'logs/jobs/tasks/later'))).toBe(false);
  } finally {
    await stop(child);
  }
});

test('parallel captures separate a red from a green', () => {
  const f = fixture(
    Object.fromEntries(
      ['red', 'green'].map((id) => [
        id,
        task(
          `printf '${id}-out'; printf '${id}-err' >&2; touch scratch/${id}; ${wait(id === 'red' ? 'green' : 'red')}; ${id === 'red' ? 'false' : 'true'}`,
        ),
      ]),
    ),
  );
  const result = f.repo.cli(['run', '--jobs', '2'], { ...f.env, PROOF_CPUS: '64' });
  expect(result.code, result.err + result.out).toBe(1);
  expect(result.err).toBe('');
  expect(readFileSync(logPath(result.out, 'red'), 'utf8')).toBe(
    `red-outred-err\nexit 1\n${reading(result.out, 'red')}\n`,
  );
  expect(withoutResources(result.out)).toContain('green green; proof published\n');
  for (const id of ['red', 'green'])
    expect(result.out.split(`--- ${id}\n${id}-out${id}-err\n`)).toHaveLength(2);
  expect(existsSync(join(f.env.PROOF_STATE_DIR, 'logs/jobs/tasks/green'))).toBe(false);
  expect(readdirSync(join(f.env.PROOF_STATE_DIR, 'logs'))).toEqual(['jobs']);
});

test('each task keeps its newest ten reds and a later green preserves them', () => {
  const f = fixture({
    a: {
      ...task('cat scratch/control; cp scratch/control diagnostic; test -f scratch/succeed'),
      ...{ artifacts: ['diagnostic'] },
    },
    other: { ...task('echo other > diagnostic; false'), ...{ artifacts: ['diagnostic'] } },
  });
  const stamp = (days: number) =>
    new Date(Date.now() - days * 86400000).toISOString().replace(/[-:.]/g, '');
  const seeds = [
    [`jobs/tasks/seeded/${stamp(3)}-old.log`, false],
    [`jobs/tasks/seeded/${stamp(1)}-recent.log`, true],
    [`jobs/providers/stack/${stamp(3)}-old.log`, false],
    [`elsewhere/tasks/seeded/${stamp(3)}-old.log`, true],
    ['jobs/tasks/seeded/00-notes.log', true],
  ] as const;
  for (const [name] of seeds) {
    const path = join(f.env.PROOF_STATE_DIR, 'logs', name);
    mkdirSync(path.slice(0, -4), { recursive: true });
    writeFileSync(path, 'retained');
    writeFileSync(join(path.slice(0, -4), 'diagnostic'), 'artifact');
  }
  const other = logPath(f.run('--tasks', 'other').out, 'other');
  for (const [name, remains] of seeds) {
    const path = join(f.env.PROOF_STATE_DIR, 'logs', name);
    expect(existsSync(path), name).toBe(remains);
    expect(existsSync(path.slice(0, -4)), name).toBe(remains);
  }
  expect(existsSync(join(f.env.PROOF_STATE_DIR, 'logs/jobs/providers/stack'))).toBe(true);
  expect(commandBytes(readFileSync(other, 'utf8'))).toBe('exit 1');
  const paths: string[] = [];
  for (let n = 1; n <= 11; n++) {
    f.repo.write('scratch/control', `run-${n}\n`);
    const result = f.run(...(n > 1 ? ['--rerun-red', 'inspect retention'] : []), '--tasks', 'a');
    expect(result.code).toBe(1);
    paths.push(logPath(result.out, 'a'));
  }
  expect(new Set(paths).size).toBe(11);
  expect(existsSync(paths[0] as string)).toBe(false);
  expect(existsSync((paths[0] as string).slice(0, -4))).toBe(false);
  for (let n = 1; n < paths.length; n++) {
    expect(`${commandBytes(readFileSync(paths[n] as string, 'utf8'))}\n`).toBe(`run-${n + 1}\n`);
    expect(readFileSync(join((paths[n] as string).slice(0, -4), 'diagnostic'), 'utf8')).toBe(
      `run-${n + 1}\n`,
    );
  }
  expect(readdirSync(join(f.env.PROOF_STATE_DIR, 'logs/jobs/tasks/a'))).toHaveLength(20);
  expect(existsSync(other)).toBe(true);
  expect(readFileSync(join(other.slice(0, -4), 'diagnostic'), 'utf8')).toBe('other\n');
  expect(
    new Set(
      f
        .rows()
        .filter((r) => r.task === 'a')
        .map((r) => r.key),
    ).size,
  ).toBe(1);
  f.mark('succeed');
  expect(f.run('--rerun-red', 'verify recovery', '--tasks', 'a').code).toBe(0);
  expect(readdirSync(join(f.env.PROOF_STATE_DIR, 'logs/jobs/tasks/a'))).toHaveLength(20);
});

test('provider retention cannot prune a task with the same printed label', () => {
  const f = fixture(
    { 'provider-stack': task('echo task-diagnostic; false'), dependent: task('true', ['stack']) },
    { stack: { start: 'echo provider-diagnostic; false' } },
  );
  const path = logPath(f.run('--tasks', 'provider-stack').out, 'provider-stack');
  for (let n = 0; n < 10; n++) {
    const result = f.run('--tasks', 'dependent');
    expect(result.code, result.err).toBe(1);
    expect(result.out).toContain("provider 'stack' start failed: exit 1; log: ");
  }
  expect(commandBytes(readFileSync(path, 'utf8'))).toBe('task-diagnostic');
});

test('captures finalized in the same millisecond retain distinct bytes', () => {
  const f = fixture({ a: task('cat scratch/control; false') });
  f.repo.write(
    'scratch/clock.ts',
    "Date.prototype.toISOString = () => '2026-10-31T12:00:00.123Z';",
  );
  const paths: string[] = [];
  for (const diagnostic of ['first', 'second']) {
    f.repo.write('scratch/control', `${diagnostic}\n`);
    const result = f.repo.cli(
      ['run', ...(diagnostic === 'second' ? ['--rerun-red', 'inspect capture'] : [])],
      {
        ...f.env,
        BUN_OPTIONS: `--preload=${join(f.repo.path, 'scratch/clock.ts')}`,
      },
    );
    expect(result.code, result.err).toBe(1);
    paths.push(logPath(result.out, 'a'));
  }
  expect(paths.every((path) => path.includes('/20261031T120000123Z-'))).toBe(true);
  expect(paths[0]).not.toBe(paths[1]);
  expect(paths.map((path) => commandBytes(readFileSync(path, 'utf8')))).toEqual([
    'first',
    'second',
  ]);
});

test('project and task ids remain distinct single safe path segments', () => {
  const ids = ['suite/a', 'suite:a', 'suite%2Fa', '..', '.'];
  for (const project of ['project/a', '..']) {
    const f = fixture(
      Object.fromEntries(ids.map((id) => [id, task(`printf '%s' '${id}'; false`)])),
    );
    const declaration = JSON.parse(readFileSync(join(f.repo.path, 'proof.yaml'), 'utf8'));
    f.repo.commit({ 'proof.yaml': JSON.stringify({ ...declaration, project }) });
    const result = f.run('--jobs', '2');
    expect(result.code).toBe(1);
    const paths = ids.map((id) => logPath(result.out, id));
    expect(new Set(paths).size).toBe(ids.length);
    const directory = join(
      f.env.PROOF_STATE_DIR,
      'logs',
      project === '..' ? '%2E%2E' : 'project%2Fa',
    );
    for (let i = 0; i < ids.length; i++) {
      const path = paths[i] as string;
      expect(path.startsWith(`${directory}/`)).toBe(true);
      expect(path.slice(directory.length + 1).split('/')).toHaveLength(3);
      expect(commandBytes(readFileSync(path, 'utf8'))).toBe(ids[i] as string);
    }
  }
});

test('log finalization failure reports exit 2 while recording the actual red', () => {
  const f = fixture({ a: task('echo failure-marker; false') });
  mkdirSync(join(f.env.PROOF_STATE_DIR, 'logs/jobs/tasks'), { recursive: true });
  writeFileSync(join(f.env.PROOF_STATE_DIR, 'logs/jobs/tasks/a'), 'obstruction');
  const result = f.run();
  expect(result.code).toBe(2);
  expect(withoutResources(result.out)).toMatch(
    /red a; exit 1; host load \d+\.\d -> \d+\.\d on \d+ CPUs; log failed: .*EEXIST/,
  );
  expect(result.out).not.toContain('; log:');
  expect(f.rows().map((r) => r.outcome)).toEqual(['red']);
});

test('retained private bytes and paths never enter either store', async () => {
  const pg = await new Postgres().start();
  try {
    const { PROOF_STORE, sql } = await pg.database();
    const f = fixture({ a: task('cat scratch/private; false') });
    const marker = crypto.randomUUID();
    f.repo.write('scratch/private', `${marker}\n`);
    const result = f.repo.cli(['run'], { ...f.env, PROOF_STORE });
    expect(result.code, result.err + result.out).toBe(1);
    const path = logPath(result.out, 'a');
    expect(commandBytes(readFileSync(path, 'utf8'))).toBe(marker);
    expect(f.rows().map((r) => r.outcome)).toEqual(['red']);
    const shared = (await sql`SELECT outcome FROM results`) as { outcome: string }[];
    expect(Array.from(shared, (row) => row.outcome)).toEqual(['red']);
    const db = new Database(join(f.env.PROOF_STATE_DIR, 'proof.db'));
    try {
      const tables = db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
        name: string;
      }[];
      for (const { name } of tables) {
        const rows = JSON.stringify(db.query(`SELECT * FROM "${name}"`).all());
        expect(rows).not.toContain(marker);
        expect(rows).not.toContain(path);
        expect(rows).not.toContain('host load ');
      }
    } finally {
      db.close();
    }
    const tables = await sql`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`;
    for (const { tablename } of tables) {
      const rows = JSON.stringify(await sql.unsafe(`SELECT * FROM "${tablename}"`));
      expect(rows).not.toContain(marker);
      expect(rows).not.toContain(path);
      expect(rows).not.toContain('host load ');
    }
  } finally {
    await pg.close();
  }
});

test('task and provider log arguments round-trip through sh and zsh', () => {
  const f = fixture(
    { '(a)': task('printf task-bytes; false'), blocked: task('true', ['(stack)']) },
    { '(stack)': { start: 'printf provider-bytes; false' } },
  );
  const state = join(f.directory(), "space ' $ ` ; * ? [x]");
  const result = f.repo.cli(['run', '--jobs', '2'], { ...f.env, PROOF_STATE_DIR: state });
  expect(result.code).toBe(1);
  const arguments_ = [...result.out.matchAll(/; log: (.*)\n/g)].map((m) => m[1] as string);
  expect(arguments_).toHaveLength(2);
  for (const argument of arguments_) {
    const kind = argument.includes('/tasks/') ? 'tasks/(a)' : 'providers/(stack)';
    const directory = join(state, 'logs/jobs', kind);
    const path = join(directory, readdirSync(directory)[0] as string);
    expect(argument).toBe(`'${path.replaceAll("'", "'\"'\"'")}'`);
    if (kind.startsWith('tasks'))
      expect(commandBytes(readFileSync(path, 'utf8'))).toBe('task-bytes');
    // zsh is the default shell on a Mac; a Linux host may not have it.
    for (const shell of ['sh', 'zsh'].filter((name) => Bun.which(name))) {
      const read = Bun.spawnSync([shell, '-c', `cat ${argument}`]);
      expect(read.exitCode, read.stderr.toString()).toBe(0);
      expect(read.stdout.toString()).toBe(
        kind.startsWith('tasks') ? readFileSync(path, 'utf8') : 'provider-bytes',
      );
    }
  }
});
