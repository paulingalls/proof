import { fileURLToPath } from 'node:url';
import { flakesUsage } from './flakes';
import { hostUsage } from './host';
import { invalidateUsage } from './invalidate';
import { postUsage } from './post';
import { recordUsage } from './record';
import { rekeyUsage } from './rekey';
import { runUsage } from './run';
import { statsUsage } from './stats';
import { whyUsage } from './why';
import { workUsage } from './work';

export const checkUsage = 'usage: proof check <cases.yaml>';
export const planUsage = 'usage: proof plan [--since <ref>] [--set <name>] [--json]';
export const statusUsage = 'usage: proof status --ref <ref> [--set <name>] [--json]';
export const lintUsage = 'usage: proof lint';
export const doctorUsage = 'usage: proof doctor';

export const helpUsage = 'usage: proof help [<command>]';

const commands: Record<string, [string, string]> = {
  check: [checkUsage, 'Check exact task selection against a requirement suite.'],
  plan: [
    planUsage,
    'Show which tests and gates must run and why, ending with totals and estimated minutes.',
  ],
  post: [
    postUsage,
    'Post unproven platform tasks, or --fresh to execute even proven tasks; --fresh and --rerun-red are incompatible; --priority normal|background defaults to normal; immediate is refused. A normal repost promotes an unclaimed background job; claimed jobs keep their class. Warn once per platform list when no live worker takes it. Ordinary unchanged reds require --rerun-red <reason>. --wait exits 1 for any non-green job.',
  ],
  work: [
    workUsage,
    'Run ordinary posted jobs for this project and host, or --fresh for fresh jobs only; register capacity and host use even while idle. Each job carries its own class; background jobs yield to normal work on this host and age to normal ten minutes after posting. Older jobs run as normal. --once drains eligible jobs. Run worker.setup before generated declarations when preparation changes; retry after failure on the next start.',
  ],
  host: [
    hostUsage,
    'Keep one worker running per host.yaml entry. --drain finishes running jobs, then starts the workers again; with no names the host exits too. --stop keeps them stopped until --start. See proof host --help.',
  ],
  status: [statusUsage, 'Show proof state at a committed ref.'],
  lint: [lintUsage, 'Check declarations and coverage against the staged tree.'],
  doctor: [
    doctorUsage,
    "Check store health, declared dimension values and this project's live or lost workers and job kind.",
  ],
  run: [
    runUsage,
    'Run selected tasks with machine parallelism by default; --jobs 1 streams live. A shared core budget uses PROOF_CPUS capacity, including --jobs 1. --priority immediate|normal|background selects local admission; --staged defaults to immediate, other calls to normal. Immediate tasks start without budget holds and retain counted claims and container reservations; the first line names immediate. Background waits behind normal work for cores and unheld container reservations; after ten minutes it joins the end of the normal line. Running tasks and held reservations continue. --fresh does not change priority. Immediate rejects --offer; post and offer accept normal or background and store it with each job. --strict-inputs audits undeclared reads. --offer shares platform tasks with workers and waits for claimed tasks while running here. Unchanged reds are REFUSED; --rerun-red <reason> overrides, and --fresh is exempt. Offering posts only keyed RUN tasks declaring platforms; keyless tasks explain why they run here. Dirty tracked/untracked files, HEAD on no remote-tracking branch, missing/excluded shared storage or unreachable storage explain a plain-run fallback. Mid-run store loss runs outstanding work here and names claims left to lease expiry. Claimed jobs name their host, count green/red/incomplete, and print private red tails; released/expired jobs return to local admission. --offer rejects --staged and --strict-inputs (exit 2).',
  ],
  record: [recordUsage, 'Record an externally obtained task result.'],
  rekey: [
    rekeyUsage,
    'Carry env-move proofs or unchanged historical inputs with carry: true; dry run by default.',
  ],
  invalidate: [invalidateUsage, 'Delete proofs with a manual audit record.'],
  flakes: [flakesUsage, 'Report tasks ranked by contradictions.'],
  stats: [
    statsUsage,
    'Report timings, recent peak cores, --never-green inventory, optional dimension splits, the RUN estimate and time saved; held time is task time, not elapsed; supports JSON. Generation hits, runs and median are local to this machine, independent of --set/--by; failed runs count.',
  ],
  why: [whyUsage, 'Explain current key parts and changes since the newest proof.'],
  help: [helpUsage, 'Show general help or help for one command.'],
};

export function commandHelp(name: string) {
  const entry = Object.hasOwn(commands, name) ? commands[name] : undefined;
  if (!entry) throw new Error(`help unavailable for command '${name}'`);
  return entry.join('\n') + (name === 'host' ? hostHelp : '');
}

export function generalHelp() {
  return `proof selects necessary tests and gates, and reuses/shares proof across clones and machines.

Commands:
${Object.entries(commands)
  .map(([name, [, description]]) => `  ${name.padEnd(12)} ${description}`)
  .join('\n')}
  help [<command>]   Show general help or one command's usage.
  --version          Print the installed version.

proof.yaml root fields:
  version: 1 (required); project: nonempty project name (required).
  inputs: map of named input lists; tasks: map of task declarations.
  include: glob of declaration files (inputs, tasks, unkeyed, super-only, delivered, exempt only).
  worker: {setup, inputs}; prepare worker checkouts from tracked patterns before generation.
  generate: {run, inputs, links?}; runs repo code in a sandbox to produce declaration YAML.
  coverage: list of globs requiring ownership; exempt: map of exact paths to reasons.
  providers: map of provider declarations; lanes: map of names to positive limits.
  dimensions: map of names to commands whose output enters keys and is stored; must not print secrets.
  delivered: tracked snapshot patterns added to task sandboxes, never to keys.
  super-only: file patterns excluded from every key, without representatives.
  unkeyed: ordered file patterns excluding shared files from nonrepresentative keys.

Task fields:
  run: command (required); inputs: nonempty input list (required).
  env: pass-through allowlist of caller environment names; links: list of trusted checkout paths.
  timeout: optional whole seconds from 1 to 2147483; no default budget; does not enter keys.
  max-gb: optional positive whole binary GB of task RSS; no default; does not enter keys.
  artifacts: sandbox-relative file globs retained beside red/incomplete logs; never enter keys.
  carry: boolean opt-in to rekey across input declaration changes; does not enter keys.
  platforms: nonempty list of darwin/linux without repeats; scheduling only, never enters keys.
  logs: optional local; disables posted-job tails; does not enter keys.
  needs: list of provider names; sets: list of task selection groups.
  lane: declared lane name, or reserved solo (no root declaration needed).
  dimensions: list of root dimension names; keyed: file patterns restoring key contribution.

Provider fields:
  start: command (required); stop: teardown command (optional).
  lane: declared lane name (optional); one instance per used slot when laned.
  cores: positive finite number (optional); added to each dependent task's core price.

Input forms:
  Strings/globs, ordered quoted '!' negation, and $name references to named inputs.
  {generated: glob} keys whole generated YAML files, delivered through $PROOF_DECLARATIONS.
    Task-only; requires root generate; each glob must match. Named sets are supported.
  {path, json: [members]}, {path, dotenv-keys: true}, {dotenv, exclude?: [names]},
  {imports-of: entry}, {imports-of: entry, types: true}, {maestro: flow}.
  JS/TS closures omit whole-statement import type/export type forms by default.
  Inline-only import { type T } / export { type T } forms keep their target because
  some runtimes still load the module. types must be
  literal true when present and is refused on .py entries. Type-checking tasks need it.
  Type-position import('./x').T stays followed in both modes.
  Python also accepts {imports-of: entry.py, python-path: [directories]}.
  python-path is only for .py entries; ordered roots default to the entry directory.
  Python follows tracked modules and package initializers; unresolved local/relative
  imports and computed dynamic imports are undecidable. External imports are ignored.
  {dotenv} is deprecated and ignored; use links.

Configuration environment:
  PROOF_STORE: Postgres URL; overrides the store configuration file.
  XDG_CONFIG_HOME: config base, otherwise HOME/.config; files: proof/store and proof/host.yaml.
    First line is the URL; optional remaining project names restrict sharing.
    Without a URL, proof uses the local SQLite store only.
  PROOF_STATE_DIR: state directory; otherwise XDG_STATE_HOME/proof,
    otherwise HOME/.local/state/proof. Contains proof.db, core-budget.db, retained logs, job-logs/private.pem (owner-only posting identity) and generate-events.jsonl.
    Deleting generate-events.jsonl resets local generation figures.
  HOME: fallback base for configuration and state paths.
  PROOF_CPUS: shared core budget capacity; positive safe integer, default os.availableParallelism().
  PROOF_MEMORY_GB: memory that budget may claim; positive decimal, default three quarters of the host's.
  PROOF_MAX_LOAD: load per CPU at which a host with under 10% of its CPU idle starts no new work beside a running task; positive decimal, default 1.5.
  PROOF_LANES=name=N,...: override declared lane limits for a run.

Supplied environment (not configuration switches):
  PROOF_TASK_ID: reserved random task-only cleanup marker; never keyed or stored.
    When a task ends, proof kills marked processes macOS or Linux lets it see; outcomes unchanged.
    Linux reads /proc; macOS uses native FFI. Other platforms refuse before execution (exit 2).
    Prints killed <n> processes left by <task>; hidden environments can escape.
    Providers are unmarked and their detached resources live until stop.
  PROOF_RUN_PID: proof process pid for provider start/stop; unavailable to tasks.
  PROOF_LANE_SLOT: zero-based slot for laned tasks and provider start/stop.
  PROOF_PROVIDER_ENV: start-only path to the provider environment export file.
  PROOF_DECLARATIONS: empty generator output directory; selected exact YAML for requesting tasks.
    Outside checkout paths; whole-file keyed for tasks; reserved in task env/provider exports.

Exit codes:
  0: successful operation/help; plan may report RUN or REFUSED and still exit 0.
  1: run red/incomplete/refused/provider failure, status with RUN or REFUSED, failed check/lint/doctor, post refusals or --wait with any non-green job, work with any non-green/unconfirmed outcome.
  2: usage/configuration/declaration/store/log error.
  129: SIGHUP or lost parent during run; SIGHUP during work.
  130: SIGINT during run/work/host/post --wait; 143: SIGTERM during run/work/host/post --wait.

Installed references:
  README: ${fileURLToPath(new URL('../README.md', import.meta.url))}
  Commands: ${fileURLToPath(new URL('../docs/commands.md', import.meta.url))}`;
}

const hostHelp = `
Read $XDG_CONFIG_HOME/proof/host.yaml, otherwise $HOME/.config/proof/host.yaml:
workers:
  project:
    path: /srv/project
    env: {PATH: /opt/bun/bin:/usr/bin:/bin, TOKEN: ''}
An entry with fresh: true runs work --fresh; give it a clone of its own.
quiet: ["06:15-08:15"] keeps that worker stopped between those local times each day.
Env strings extend the host environment; empty strings are allowed. All entries are
validated before any start. Paths must be absolute git checkout roots with installed
node_modules/.bin/proof; proof's own clone uses bun --no-env-file src/cli.ts instead.
A nonempty .env is refused using its size only. An unusable clone holds back its own worker
until repaired; an invalid host file fails with exit 2.
Each stdout/stderr line is labelled with its worker name. Every exit restarts only
that worker. Runs under 30 seconds wait 1, 2, 4, 8, 16, 30 seconds (maximum 30);
a run of at least 30 seconds restarts immediately and resets the delay.
SIGTERM/SIGINT send SIGTERM once to every child, wait for cleanup, stop restarting,
and exit 143/130; a second signal still waits. Hosted workers from 0.57.0 poll for
host loss each second and stop as on SIGTERM. Workers pinned to older versions do
not notice a killed host; workers started without a host are unaffected.
--drain, --stop and --start talk to the host running as this user on this machine and wait for
running jobs. Draining needs proof 0.71.0 in the worker; older workers are refused, unsignalled.
Clone and install first. No fetching, branch following or service installation.
Run the host from an install no worker checks out. Set HOME and PATH explicitly.
Service managers restart the host; host restarts its workers.

launchd example (save as ~/Library/LaunchAgents/dev.proof.host.plist):
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>dev.proof.host</string>
  <key>ProgramArguments</key><array>
    <string>/opt/bun/bin/bun</string><string>--no-env-file</string>
    <string>/opt/proof/node_modules/@pi-innovations/proof/src/cli.ts</string><string>host</string>
  </array>
  <key>EnvironmentVariables</key><dict>
    <key>HOME</key><string>/Users/worker</string>
    <key>PATH</key><string>/opt/bun/bin:/usr/bin:/bin</string>
  </dict>
  <key>KeepAlive</key><true/>
  <key>ExitTimeOut</key><integer>300</integer>
  <key>StandardOutPath</key><string>/Users/worker/proof-host.log</string>
  <key>StandardErrorPath</key><string>/Users/worker/proof-host.err</string>
</dict></plist>

systemd example (save as ~/.config/systemd/user/proof-host.service):
[Unit]
Description=Proof host workers
[Service]
ExecStart=/opt/bun/bin/bun --no-env-file /opt/proof/node_modules/@pi-innovations/proof/src/cli.ts host
Environment=HOME=/home/worker
Environment=PATH=/opt/bun/bin:/usr/bin:/bin
Restart=always
KillMode=mixed
TimeoutStopSec=infinity
[Install]
WantedBy=default.target
`;
