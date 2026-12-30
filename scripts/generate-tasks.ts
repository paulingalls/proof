// Keep slow files independently provable; platform-sensitive placement needs both hosts.
import { join } from 'node:path';

const out = process.env.PROOF_DECLARATIONS;
if (!out) throw new Error('PROOF_DECLARATIONS is unset: run through proof');

// Files a test reads without importing them.
const clock = 'test/support/fast-clock.ts';
const machineInputs = [
  'scripts/linux-host-tunnel.ts',
  'scripts/linux-host-login.ts',
  'scripts/linux-host.ts',
  'scripts/linux-host-setup.sh',
  'scripts/linux-host-settings.ts',
  'docs/store.md',
];
const reads: Record<string, string[]> = {
  'linux-connect': machineInputs,
  'linux-host': machineInputs,
  'provider-limits': [clock],
  'provider-records': [clock],
  timeout: [clock],
  doctor: ['docs/store.md'],
  post: [clock],
  workers: [clock],
  'worker-beats': [clock],
  'previous-release': [clock, 'bun.lock'],
  'work-load': [clock],
  'work-setup': [clock],
  'work-recovery': [clock],
};

for (const name of 'artifacts closure-manifests declarations dimensions generate generated-input imports import-types maestro providers python-imports sandbox unkeyed version-key workspaces'.split(
  ' ',
))
  reads[name] = ['test/support/check.ts'];

// A green on Linux counts on the Macs too, so these stay on a Mac: files with cases that
// Linux skips, and files that test each platform's process code, which test-linux repeats.
const macCases = /process\.platform [!=]== 'darwin'/;
const bothPlatforms = ['jobs', 'linux-unreaped', 'orphan', 'task-cores', 'task-memory', 'timeout'];

// The slow tests that rerun when a source file changes: those that check what it does. Every
// slow test runs the CLI, which loads all of src, so keying them on what they load reran all of
// them for any edit. test-fast, lint and typecheck still rerun for every file, and the fresh run
// executes everything. Calls to run, plan and record are often setup or observation; name their
// representatives here, along with relationships the other command calls below cannot show.
const represents: Record<string, string> = {
  admission:
    'overload-order admission task-cores work-room job-needs provider-wait provider-cores host-core-budget build-wait start-room previous-release jobs provider-revision',
  'blob-pool': 'sandbox-pool sandbox-memory',
  cli: 'sets jobs',
  'container-memory':
    'worker-beats workers work-load work-fit work-intent background-runs container-memory container-workers work-room job-needs offer-recovery',
  config: 'postgres host-workers store-list host-add linux-host linux-connect',
  'host-load': 'work-load worker-beats workers previous-release',
  'host-usage': 'worker-beats workers previous-release stats',
  'core-budget':
    'worker-beats workers worker-books start-room overload-order work-fit work-intent background-runs immediate-runs core-budget-lock core-budget-turns host-core-budget provider-cores work-room job-needs provider-wait build-wait previous-release work-load jobs provider-revision',
  'host-room':
    'worker-beats workers work-load start-room overload-order work-fit work-intent background-runs immediate-runs core-budget-lock core-budget-turns host-core-budget provider-cores work-room job-needs',
  declarations:
    'provider-limits provider-cores container-memory container-workers declarations generate lanes providers sets unkeyed jobs provider-revision',
  dimensions: 'dimensions',
  doctor: 'linux-host linux-connect',
  flags: 'stats sets',
  flakes: '',
  generate: 'generate generate-refusals generated-input',
  'shared-generation': 'shared-generation',
  git: 'staged since run-overhead why offer offer-recovery',
  heartbeat: 'worker-beats workers previous-release work-load',
  'heartbeat-thread': 'worker-books worker-beats workers previous-release work-load',
  help: '',
  'held-claims':
    'silent-worker offer offer-recovery work work-room work-recovery work-setup work-fresh worker-beats workers previous-release job-logs',
  offer: 'run-on-platform offer offer-recovery offer-fresh',
  host: 'previous-release linux-host linux-connect',
  'host-add': 'host-add host-workers host-drain previous-release linux-host linux-connect',
  'host-control': 'host-drain linux-host linux-connect',
  imports: 'imports import-types workspaces closure-manifests',
  'job-logs': 'job-logs offer offer-recovery',
  'job-choice': 'worker-beats workers work-load work-fit work-intent background-runs',
  'job-needs': 'job-needs offer offer-fresh',
  'jobs-schema':
    'work-load background-runs job-needs worker-beats workers previous-release work post offer stats store-round-trips job-logs',
  jobs: 'silent-worker stats run-on-platform work-fit work-intent background-runs job-needs worker-beats workers previous-release work-load work post work-recovery work-fresh work-room offer offer-recovery store-round-trips job-logs',
  'key-parts': 'version-key closure-manifests why unkeyed dimensions',
  key: 'generated-input version-key imports delivered generate unkeyed',
  lanes: 'lanes lane-providers',
  lint: '',
  logs: 'red-logs artifacts not-delivered provider-logs',
  maestro: 'maestro',
  memory: 'sandbox-memory',
  plan: 'since sets store-round-trips plan-links run-overhead post why rerun-red generate-refusals',
  post: 'run-on-platform job-needs worker-beats workers previous-release work-load job-logs rerun-red offer offer-recovery store-round-trips',
  postgres: 'postgres doctor replica silent-store silent-worker',
  'process-signal': 'orphan interrupt host-workers',
  'process-table-linux': 'linux-unreaped task-memory',
  'process-table': 'task-memory orphan reap',
  'provider-inputs': 'providers build-wait',
  'provider-records': 'provider-records',
  providers:
    'container-memory container-workers provider-limits providers provider-records provider-wait provider-logs provider-env provider-times lane-providers build-wait offer offer-stop offer-recovery provider-cores host-core-budget start-room previous-release jobs provider-revision',
  python: 'python-imports',
  record: 'contested rerun-red generate-refusals',
  'run-admission':
    'worker-beats workers work-load start-room overload-order work-fit work-intent immediate-runs admission container-memory container-workers core-budget-lock core-budget-turns lanes provider-wait provider-cores work-room job-needs work-load work-drain offer offer-stop offer-recovery host-core-budget build-wait previous-release jobs provider-revision',
  'run-attempt': 'artifacts fresh-run interrupt not-delivered red-logs strict-inputs work',
  'run-options':
    'run-on-platform background-runs immediate-runs jobs sets post job-needs offer offer-recovery offer-fresh',
  'run-process': 'provider-limits interrupt jobs-interrupt orphan reap task-memory timeout',
  'run-task':
    'start-room run-on-platform contested delivered job-logs rerun-red fresh-run provider-wait strict-inputs offer offer-recovery provider-cores host-core-budget build-wait previous-release jobs provider-revision',
  run: 'silent-worker worker-books provider-limits provider-wait offer-stop start-room run-on-platform job-needs work-room background-runs immediate-runs contested container-memory container-workers fresh-run host-core-budget jobs provider-records providers rerun-red since strict-inputs offer offer-recovery store-round-trips provider-cores build-wait previous-release provider-revision',
  sandbox: 'sandbox sandbox-cleanup sandbox-pool workspace-sandbox symlinked-links delivered',
  scan: 'imports import-types',
  scratch: 'provider-records reap sandbox-cleanup',
  sqlite: 'core-budget-lock contested',
  stats: 'store-round-trips',
  status: '',
  'store-proof': 'contested replica rerun-red run-on-platform',
  'store-schema':
    'replica rerun-red stats why why-postgres store-round-trips postgres doctor job-needs worker-beats workers previous-release',
  store: 'contested replica fresh-run stats store-list offer offer-recovery flakes why',
  'task-prices':
    'worker-beats workers work-load start-room overload-order work-fit work-intent background-runs immediate-runs core-budget-lock core-budget-turns host-core-budget provider-cores work-room job-needs offer offer-fresh provider-wait build-wait previous-release jobs provider-revision',
  'task-memory': 'task-memory',
  'task-options': 'run-on-platform container-memory container-workers declarations jobs',
  timing: 'provider-times provider-cores task-cores work-room',
  unkeyed: 'unkeyed super-only delivered',
  why: '',
  'worker-setup': 'work-setup host-add',
  work: 'silent-worker worker-books work-fit work-intent background-runs work-recovery work-drain job-needs container-memory container-workers',
  workspaces: 'workspaces workspace-sandbox',
  'yaml-keys': 'declarations host-workers',
};
const keyed = new Map<string, string[]>();
for (const [name, tests] of Object.entries(represents))
  for (const test of tests.split(' ').filter(Boolean))
    keyed.set(test, [...(keyed.get(test) ?? []), `src/${name}.ts`]);
for (const file of new Bun.Glob('src/**').scanSync('.')) {
  const name = file.slice('src/'.length, -'.ts'.length);
  if (represents[name] === undefined)
    throw new Error(`${file}: name the slow tests that check it in scripts/generate-tasks.ts`);
}

const tasks: Record<string, unknown> = {};
for (const file of [...new Bun.Glob('test/*.slow.test.ts').scanSync('.')].sort()) {
  const name = file.slice('test/'.length, -'.slow.test.ts'.length);
  // Local runs do not enforce platforms; test-linux owns this suite's execution.
  if (name === 'linux') continue;
  const text = await Bun.file(file).text();
  const sources = new Set(keyed.get(name) ?? []);
  for (const call of text.matchAll(/\b(?:cli|spawnCli)\s*\(\s*\[\s*['"]([^'"]+)['"]/g)) {
    const command = call[1];
    if (
      command &&
      !['run', 'plan', 'record'].includes(command) &&
      (await Bun.file(`src/${command}.ts`).exists())
    )
      sources.add(`src/${command}.ts`);
  }
  const split = ['work-fit', 'work-intent', 'linux-connect'].includes(name);
  const mac = split || macCases.test(text) || bothPlatforms.includes(name);
  const declaration = {
    run: `scripts/guarded --timeout 600 --max-gb 8 -- bun test --timeout=60000 ${file}`,
    links: ['node_modules'],
    keyed: [...sources],
    inputs: [
      { 'imports-of': file },
      // Tests run the CLI as a child process, which no import shows.
      'src/**',
      'scripts/guarded',
      'package.json',
      'tsconfig.json',
      ...(reads[name] ?? []),
    ],
    sets: ['merge'],
    platforms: mac ? ['darwin'] : ['darwin', 'linux'],
    ...(split ? { dimensions: ['work-fit-mac'] } : {}),
  };
  tasks[`slow:${name}`] = declaration;
  if (split)
    tasks[`slow:${name}-linux`] = {
      ...declaration,
      platforms: ['linux'],
      dimensions: ['work-fit-linux'],
    };
}
for (const name of [...Object.keys(reads), ...bothPlatforms, ...keyed.keys()])
  if (!tasks[`slow:${name}`]) throw new Error(`no slow test file for '${name}'`);
await Bun.write(join(out, 'slow.yaml'), JSON.stringify({ unkeyed: ['src/**'], tasks }, null, 2));
