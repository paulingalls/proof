import { fileURLToPath } from 'node:url';
import { flakesUsage } from './flakes';
import { hostUsage } from './host';
import { postUsage } from './post';
import { recordUsage } from './record';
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
    'Post unproven platform tasks, or --fresh to execute even proven tasks; --on darwin|linux posts selected tasks for ordinary workers of that platform, proven or not; --on and --fresh are incompatible; --fresh and --rerun-red are incompatible; --priority normal|background defaults to normal; immediate is refused. A normal repost promotes an unclaimed background job; claimed jobs keep their class. Warn once per platform list when no live worker takes it. Ordinary unchanged reds require --rerun-red <reason>. --wait exits 1 for any non-green job.',
  ],
  work: [
    workUsage,
    'Run ordinary posted jobs for this project and host, or --fresh for fresh jobs only; register capacity and host use even while idle. Each job carries its own class; background jobs yield to normal work on this host. Only the oldest eligible background job ranks as normal after ten minutes since the later of its posting and the last retained background start for this project. Older null-class jobs run as normal. --once drains eligible jobs. Run worker.setup before generated declarations when preparation changes; retry after failure in ten minutes.',
  ],
  host: [
    hostUsage,
    'Keep one worker running per host.yaml entry. --drain finishes running jobs, then starts the workers again; with no names the host exits too. --stop keeps them stopped until --start. proof host --help names the manual.',
  ],
  status: [statusUsage, 'Show proof state at a committed ref.'],
  lint: [lintUsage, 'Check declarations and coverage against the staged tree.'],
  doctor: [
    doctorUsage,
    "Check store health, declared dimension values and this project's live or lost workers and job kind.",
  ],
  run: [
    runUsage,
    'Run selected tasks with machine parallelism by default; --jobs 1 streams live. A shared core budget uses PROOF_CPUS capacity, including --jobs 1. --priority immediate|normal|background selects local admission; --staged defaults to immediate, other calls to normal. Immediate tasks start without budget holds and retain counted claims and container reservations; the first line names immediate. Background waits behind normal work for cores and unheld container reservations; after ten minutes it joins the end of the normal line. Running tasks and held reservations continue. --fresh does not change priority. --on darwin|linux executes selected tasks even when proven: here on that platform, otherwise through ordinary workers with no local fallback. Every selected task must declare the target. --on rejects --fresh, --staged, --since, --strict-inputs and immediate (exit 2). Immediate rejects --offer; post and offer accept normal or background and store it with each job. --strict-inputs audits undeclared reads. --offer shares platform tasks with workers and waits for claimed tasks while running here. Unchanged reds are REFUSED; --rerun-red <reason> overrides, and --fresh is exempt. Offering posts only keyed RUN tasks declaring platforms; keyless tasks explain why they run here. Dirty tracked/untracked files, HEAD on no remote-tracking branch, missing/excluded shared storage or unreachable storage explain a plain-run fallback. Mid-run store loss runs outstanding work here and names claims left to lease expiry. Claimed jobs name their host, count green/red/incomplete, and print private red tails; released/expired jobs return to local admission. --offer rejects --staged and --strict-inputs (exit 2).',
  ],
  record: [recordUsage, 'Record an externally obtained task result.'],
  flakes: [flakesUsage, 'Report tasks ranked by contradictions.'],
  stats: [
    statsUsage,
    'Report timings, recent peak cores, host utilization, sampled queue depth and time saved; held time is task time, not elapsed; supports JSON. Generation hits, runs and median are local to this machine, independent of --set; failed runs count.',
  ],
  why: [whyUsage, 'Explain current key parts and changes since the newest proof.'],
  help: [helpUsage, 'Show general help or help for one command.'],
};

export function commandHelp(name: string) {
  const entry = Object.hasOwn(commands, name) ? commands[name] : undefined;
  if (!entry) throw new Error(`help unavailable for command '${name}'`);
  return entry.join('\n') + (name === 'host' ? hostHelp() : '');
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
  dimensions: map of names to commands whose output enters keys; must not print secrets.
  delivered: tracked snapshot patterns added to task sandboxes, never to keys.
  super-only: file patterns excluded from every key, without representatives.
  unkeyed: ordered file patterns excluding shared files from nonrepresentative keys.

Task fields:
  run: command (required); inputs: nonempty input list (required).
  env: pass-through allowlist of caller environment names; links: list of trusted checkout paths.
  timeout: optional whole seconds from 1 to 2147483; no default budget; does not enter keys.
  max-gb: optional positive whole binary GB of task RSS; no default; does not enter keys.
  artifacts: sandbox-relative file globs retained beside red/incomplete logs; never enter keys.
  platforms: nonempty list of darwin/linux without repeats; scheduling only, never enters keys.
  logs: optional local; disables posted-job tails; does not enter keys.
  needs: list of provider names; sets: list of task selection groups.
  lane: declared lane name, or reserved solo (no root declaration needed).
  dimensions: list of root dimension names; keyed: file patterns restoring key contribution.

Provider fields:
  start: command (required); stop: teardown command (optional, five-minute limit).
  start-timeout: positive finite seconds (optional); default 2700, from start spawn; no key effect.
  lane: declared lane name (optional); one instance per used slot when laned.
  cores: positive finite number (optional); added to each dependent task's core price.
  start-cores: nonnegative finite number (optional); task claim covers startup; 0 waits unclaimed.
  memory-gb: positive GB (optional); added to each dependent task's memory claim.

Input forms:
  Strings/globs, ordered quoted '!' negation, and $name references to named inputs.
  {generated: glob} keys whole generated YAML files, delivered through $PROOF_DECLARATIONS.
    Task-only; requires root generate; each glob must match. Named sets are supported.
  {path, json: [members]}, {imports-of: entry}, {imports-of: entry, types: true}, {maestro: flow}.
  JS/TS closures omit whole-statement import type/export type forms by default.
  Inline-only import { type T } / export { type T } forms keep their target because
  some runtimes still load the module. types must be
  literal true when present and is refused on .py entries. Type-checking tasks need it.
  Type-position import('./x').T stays followed in both modes.
  Python also accepts {imports-of: entry.py, python-path: [directories]}.
  python-path is only for .py entries; ordered roots default to the entry directory.
  Python follows tracked modules and package initializers; unresolved local/relative
  imports and computed dynamic imports are undecidable. External imports are ignored.

Configuration environment:
  PROOF_STORE: Postgres URL; overrides the store configuration file.
  XDG_CONFIG_HOME: config base, otherwise HOME/.config; files: proof/store and proof/host.yaml.
    First line is the URL; optional remaining project names restrict sharing.
    Without a URL, proof uses the local SQLite store only.
  PROOF_STATE_DIR: state directory; otherwise XDG_STATE_HOME/proof,
    otherwise HOME/.local/state/proof. Contains proof.db, core-budget.db, retained logs, job-logs/private.pem (owner-only posting identity) and generate-events.jsonl.
    Deleting generate-events.jsonl resets local generation figures.
  HOME: fallback base for configuration and state paths.
  PROOF_CPUS: shared core budget capacity; positive safe integer, default os.availableParallelism(). Setting it disables CPU measurement and overload detection.
    Otherwise a task fits beside the larger of claimed and measured busy cores plus claims younger than ten seconds; an empty ledger admits one.
  PROOF_MEMORY_GB: memory that budget may claim; positive decimal, default three quarters of the host's.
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

// The host file, restart rules and service examples live in the manual; a second copy drifted.
const hostHelp = () => `
  proof host                         keep one worker running per host.yaml entry
  proof host --drain [<worker>...]   finish running jobs, then start again
  proof host --stop [<worker>...]    finish running jobs, then stay stopped
  proof host --start [<worker>...]   start stopped workers
The host file, restart rules, draining and launchd/systemd service examples are in the
installed manual, sections "Keeping a host's workers running" and "Draining workers":
  ${fileURLToPath(new URL('../docs/commands.md', import.meta.url))}
`;
