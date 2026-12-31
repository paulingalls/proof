# Commands

`proof`, `proof --help`, `proof -h` and `proof help` print general help: commands,
`proof.yaml` fields, environment variables, exit codes and absolute paths to the installed
README and this command reference. Help exits 0, needs no `proof.yaml` or store configuration,
and works outside a git repository.

```sh
proof run --help
proof help run
```

These print identical usage and description text. Every command accepts `--help` or `-h`,
and `proof help <command>` is equivalent. Help recognizes these exact forms; extra arguments
retain the command's normal errors. An unknown command exits 2 and lists valid commands.
Repository commands require Git's `sha1` object format; other formats are refused by name.

```
proof host                  keep configured workers running
proof host --drain|--stop|--start [<worker>...]  let running jobs finish, then restart or stop workers
proof help [<command>]       general help or one command's usage
proof post [--set <name> | --tasks <id> ...] [--wait]  ask workers to run unproven platform tasks
proof plan [--since <ref>] [--set <name>] [--json]  what must run, and why
proof why <task>            current key parts and changes since the newest proof
proof status --ref <ref> [--set <name>] [--json]  proof state at a committed ref
proof run [--fresh | --staged | --since <ref> | --on <platform>] [--rerun-red <reason>] [--strict-inputs] [--jobs N] [--tasks <id> ... | --set <name>] [--offer] [--priority immediate|normal|background]  run tasks and record each result
proof record <task> --outcome green|red|incomplete [--seconds N]
proof flakes [--since Nd]    tasks ranked by ordinary contradictions
proof lint                   check declarations against the staged tree
proof doctor                 store health and all declared dimension values
proof stats [--since Nd] [--set <name>] [--json]  timings, host usage and sampled queues
```

`run` exits 0 when every task is proven or green, 1 when a task is red/incomplete/refused or a provider
fails, 129 on SIGHUP or loss of its original parent, 130/143 on SIGINT/SIGTERM;
any command exits 2 on a usage, declaration, store or log error. Interrupt exits take precedence
over log errors, and log errors take precedence over task failures without changing recorded outcomes.
Unknown-field errors retain their context and field name, then name the running proof version
and suggest checking `proof --version` against the proof dependency pin in `package.json`
and running `bun install` if they differ.

When no proof remains and the newest clean green/red result at the current key is red,
`plan`, `status` and `run` print:

```text
REFUSED check: no input changed since red at <commit> on <host> (<platform>) <time>
```

`(<platform>)` is `darwin` or `linux`, where the red ran; a contested proof names it the same way
(`contested: red at <commit> on <host> (<platform>) after green`). To run the task there again,
use `proof run --on <platform> --tasks <id>`. A red stored before platforms were recorded has none
and prints the host alone.

A red counts only if it ran on this host's platform or on one the task's `platforms` list here, so
a red from trying a task on Linux does not refuse it in a checkout that keeps it on a Mac. Reds
recorded before 0.65.1 name no platform and always count.

If this machine retains a matching red log, the line ends `; log: <path>` with the newest
matching path. A refused task starts no provider, device or sandbox, records nothing and
counts separately from red. Other selected tasks continue; run exits 1. Progress and final
run tallies include `refused N` after red when nonzero; plan always includes `REFUSED N`.
Refused tasks contribute neither RUN time estimates nor unpriced RUN counts.

Change selected inputs to act on the failure, or supply an explicit reason:

```sh
proof run --rerun-red "stack stall" --tasks check
```

The reason is stored verbatim in `results.rerun_reason` locally and in the shared store.
The result line ends `; rerun of red: stack stall`, after any log or artifact path. Reasons
must be nonblank, single-line text of at most 200 Unicode code points; CR, LF, a leading
`-`, missing values and duplicate flags exit 2 before anything starts. The flag only
annotates a RUN whose newest eligible result is red; it does not force PROVEN or UNREACHED
work. `--fresh --rerun-red` is a usage error.

R9's first contested execution remains exempt: the retained proof wins over refusal until
a second red deletes it. `--fresh` always runs and stores the fixed reason
`fresh: scheduled fresh run` when rerunning a red key. Incomplete, manual and dirty results
never count as eligible history: incomplete-only or dirty-red-only history runs, while a
clean red followed only by incomplete results remains REFUSED. Dirty selected inputs,
dirty declarations and undecidable keys still run. With `--since`, an UNREACHED decision
wins over red history. Ordinary run logs remain local; only the explicit reason is new shared
result metadata. Posted-job encrypted tails are described under `post`.

### Offering a run

`proof run --offer` posts the selection's keyed RUN tasks declaring `platforms`, then uses the
ordinary local scheduler over the entire selection. For example:

```sh
proof run --offer --jobs 2
```

This host reserves cores before claiming an exact job and starts it as soon as it has room,
even when that job's platforms exclude this host. Workers retain their platform filter. Tasks
without `platforms` run here alongside offered work. PROVEN and REFUSED tasks are not posted;
`--rerun-red <reason>` carries only each decision's rerun reason. A keyless RUN prints
`<task>: not offered: <reason>` and runs locally. Invalid declarations and missing required
inputs still fail. An already open job is joined rather than posted twice. If its claimed rerun
reason cannot be upgraded, the existing post diagnostic prints and the run still joins it.

A task this host has no room for stays open, and any live worker with room may claim it.

A job claimed by any worker, including one on this host, leaves local admission and prints
`waiting for job <id>: <task> on <host>`. It remains in the selection. The run polls without
needing a free local core, counts each terminal green, red or incomplete once, and waits until
all selected work is done. A red prints the same bounded encrypted tail as `post --wait`, with
the same access and unavailable-tail explanations. No second result is
inserted for remote completion. A remote green needs a shared proof for the current selected
key; an obsolete outcome causes local execution instead. Released or expired claims reenter
ordinary local admission. Providers are retained only by local dependents; returning remote
work can start a new provider lifetime after the earlier one stopped.

Offering prints `offer: nothing offered: ...` and proceeds as a plain run for tracked or untracked
dirt, HEAD on no remote-tracking branch, no shared store, a store configuration excluding this
project, or an unreachable store. Existing Store diagnostics are separate. An unacknowledged
post explains that jobs may remain open. The flag does not push a commit or change the default.

Store loss after posting prints one `offer: store unavailable; ...` line. All outstanding tasks,
including remotely claimed ones, run locally or reuse genuine proofs; late remote outcomes are
not accepted for tasks returned to local admission. Held or unacknowledged claims are named
and left to lease expiry, without a reconnect/release delay. R17 permits duplicate execution
during a partition. A local result closes its job green only with a matching key and confirmed
shared proof; changed keys leave the original posted job open for its original commit.

SIGINT/SIGTERM drain local tasks and providers, stop renewal, and return only this run's claims
when the store is healthy; jobs remain posted. The exit codes are 130/143. During an outage,
claims remain for lease expiry and the same signal status wins. Remote red/incomplete outcomes
exit 1 as local ones do, and repeat after the run as `<outcome> <task>; ran on <host>; job <id>`.
`--offer` with `--staged`, `--strict-inputs`, `--priority immediate`, or a duplicate `--offer`, is a usage error
(exit 2). With `--since <ref>` only the tasks it would run are posted; UNREACHED ones are not.

`proof run --on darwin|linux` forces execution of the selection on that named platform.
Every selected task must declare it in `platforms`; a mismatch or absent declaration exits 2
naming the task and its declarations, before any task runs or job is posted.

```sh
proof run --on darwin --tasks a
proof post --on darwin --tasks a
```

On the matching host, run executes here even if proven; explicit `--offer` posts nothing.
On another host, run implies offering and waits without starting local admission or providers.
Only ordinary workers of the target platform take the jobs; fresh workers leave them alone.
No live eligible worker prints `no live worker takes [<platform>]` and the run keeps waiting.
Released or expired jobs stay remote. Store loss, changed identity or a green without a shared
proof fails loudly (exit 2), with no local fallback. Interruption leaves the posted jobs open.
`post --on` always posts, including on the matching host; add `--wait` to wait for results.

Targeted jobs use normal priority by default or `--priority background`. They execute even if
the key is proven, without forcing an ordinary sibling in the same worker batch. Their results
are ordinary: green proves the same key on every platform; red contests or refuses as usual,
with its executing platform stored. No keys change and no automatic routing follows a red.
`--rerun-red <reason>` supplies the recorded reason over a red; otherwise the reason names the
targeted execution. Run refuses `--on` with `--fresh`, `--staged`, `--since`, `--strict-inputs`
or immediate priority (exit 2). Post refuses `--on` with `--fresh`. Unknown platforms, repeated
or missing targets are usage errors; `--on` is also accepted after `--tasks`.

`proof run --fresh --offer` is a shared nightly: every selected task executes, proven or not.
Tasks declaring `platforms` are posted as fresh jobs, which only `proof work --fresh` takes; the
rest, and whatever no fresh worker claims, run here. A fresh job already open for the same content
is joined. An ordinary job never stands in for a fresh one.

`proof run` defaults to `os.availableParallelism()` concurrent tasks on this machine.
`proof run --jobs 2` overrides that limit to two; resource lane limits still apply within it.
A task takes its lane slot and one core claim before starting providers. The claim covers the
larger of the task price and the highest `start-cores` it must start, through the last start's
end, then shrinks to the task price in place. Above one job, startup releases only its job slot;
the task retains its lane slot, core claim and solo role. Before its command it waits only for
this run's command capacity. A dependent of the same starting or still-stopping instance stays
unclaimed. After teardown ends, admission resumes and the provider can restart.
Independent starts can overlap. At most N task commands run concurrently with `--jobs N`.
`--jobs 1` preserves serial execution and live output. An explicit `start-cores: 0` starts before
task admission, holds no job slot, core or memory claim, solo turn or store claim, and retains
only its run-local lane allocation. Other tasks can run while it waits.
`--jobs` accepts a positive safe integer. The mode (`--fresh`, `--staged`, `--since <ref>` or `--on <platform>`),
`--strict-inputs`, `--jobs N` and `--set <name>` may appear in any order.
`--tasks <id> ...` consumes the remaining task IDs and must come last;
`--strict-inputs`, `--offer` and `--priority` are also accepted after it. Repeated flags, conflicting modes, both selectors, missing values
and unknown arguments exit 2 with usage. For example, with a declared `commit` set:

```sh
proof run --fresh --set commit --jobs 1
```

`--priority immediate|normal|background` selects local admission. The default is `normal`, except
`--staged` defaults to `immediate`. An explicit value overrides that default:

```sh
proof run --staged
proof run --priority immediate --tasks lint
proof run --staged --priority normal
```

Immediate tasks enter the host ledger at once, without waiting for overload, claimed cores,
task memory or earlier waiting runs. They join no waiter line and leave other runs' order
unchanged. Their ordinary core and memory claims remain visible until cleanup, so normal
runs count this ambient load. The first line appends `; priority immediate`. Jobs, lanes
and `lane: solo` still apply inside the run. Declared containers still reserve memory;
a commit hook starting containers is outside the intent of checks lasting at most 60 seconds.
Proven tasks claim nothing and sample no host load.

Background tasks wait behind normal work in the core line and for container reservations
that are still waiting. Held reservations remain held, and running tasks continue.
Within either class, arrival order is preserved. After ten minutes from its first request,
a background waiter joins the end of the normal line; normal runs already waiting stay ahead,
and later arrivals go behind it. Retries refresh liveness without resetting age. Admission
gives up the place and age. Background workers never queue for container memory, so container
promotion covers waiting local runs only. With room for both classes, neither waits.
The first line appends `; priority background`; background hold lines append `; behind normal work`.
`--fresh` does not change priority. With a declared task `a`:

```sh
proof run --priority background --tasks a
proof run --fresh --priority background --tasks a
```

Unknown values (including numbers), missing values and duplicate flags exit 2 naming
`immediate|normal|background`. Immediate with `--offer` or on `post` also exits 2.
Post and offer accept normal (the default) or background and store that class per job.
A normal post or offer promotes a shared unclaimed background job; background never demotes,
and a claimed job keeps its class. The accepting host uses each job's class for cores and
unheld container reservations. Only the oldest eligible background job ranks as normal
after ten minutes since the later of its posting and the project's last retained background
start, including completed jobs. All its siblings stay background; without normal contention
they still start as fast as room permits. Older null-class jobs run as normal with unknown
needs. Mixed jobs retain one worker run, provider lifetime and container reservation. `scripts/nightly` uses background:

```sh
proof run --fresh --offer --priority background
```

Every run, including `--jobs 1`, records claims in an atomic core budget with runs using the same
state directory. The resource rules below apply to normal and background priority. A task's estimated price
is the highest cores of its last ten timed green results across hosts, or of all it has when fewer,
with one core for missing history and a minimum of 0.1 cores,
plus the declared `cores` of every provider it needs, each added once. Provider `cores`
is optional and accepts positive finite numbers, including fractions. A provider shared by
tasks running at once declares each task's share. Without `cores`, its added cost is zero.
A provider whose start costs more than its running, such as a phone simulator that boots at eight
cores and then idles near one, may also declare `start-cores`, a nonnegative finite number.
The task claims the larger of its own price and the highest `start-cores` among providers it
must start, before starting any of them. It keeps that same ledger row through all starts,
then shrinks its price to the task price until the task ends. Startup does not rejoin the host's
line. Memory is the task's recorded peak plus all needed providers' `memory-gb`, throughout.
Without `start-cores`, startup retains the task's running claim. Explicit `start-cores: 0`
declares a start that only waits: proof starts it before claiming anything for the task.
Its lane allocation stays reserved within this run. It cannot declare `container-gb`.
For mixed needs, zero starts finish before the task claims room for the other starts.
A start that waits without this declaration keeps its claim until it ends or reaches its limit.
A posted job's price is the larger of its task's price and its providers' highest `start-cores`,
on every host. Before a worker or offering run claims a shared job, it takes the actual host
claim at the startup price. A job that cannot fit stays unclaimed for another host. Once claimed,
it never waits for host room again. A ready instance avoids the startup floor only in an available
lane slot the task can take. An empty host still takes one oversized task.
A start line ends `; cores <n.n>, host <n.n>`: the average cores of the start command's own
processes, and of everything on the host meanwhile. A simulator runs outside the command's
processes and shows only in the host figure, which also counts everything else running then. Compare
starts with the host's use just before them, over several starts, to choose `start-cores`.
These costs are read at run entry with history. They never enter proof keys, except when
a task selects the declaration's changed bytes (for example, `proof.yaml`) as input.
Capacity is `PROOF_CPUS` (a positive safe integer in decimal notation, without leading
zeros, whitespace or exponent notation) or `os.availableParallelism()`.
Setting `PROOF_CPUS` fixes the budget and disables CPU measurement and overload detection.
Runs sharing a state directory should use the same `PROOF_CPUS`.
The budget also counts memory: a task claims the highest `peak_gb` of its last ten green results, or
of all it has when fewer, zero without history. A task made smaller claims less after ten greens, and
one unusually large green raises the claim for as long. The task waits while the claims would exceed three quarters of the host's memory or
`PROOF_MEMORY_GB` (a positive decimal number, else exit 2). The rest is for the system and for
containers, which no task's peak includes. Every needed provider's `memory-gb` (optional, a positive
finite number, never in a key) adds to that peak once, as `cores` adds to the price; a posted job's
`peak_gb` includes it. A hold for memory appends
`; needs <n> GB with <m> of <M> GB claimed`. A task needing more than that runs alone.
On Linux the peak must also fit in what the kernel reports available, less a sixteenth of the
host's memory, so containers and other programs count; the hold then ends ` and <f> GB free`.
Declared containers reserve memory separately from process claims on every platform: three eighths
of host memory on Linux, three quarters of Docker's memory on a Mac, or `PROOF_CONTAINER_GB`.
A shared provider reserves once per instance, and its share returns after its stop command ends.
A task's own `container-gb` is reserved once in that same container ledger, until the task ends.
A run reserves only what is up or about to start, and asks for more as its tasks need it. While
another run waits in line, a run holding a reservation is refused more. It never waits while it
holds: once no other task of the run can start and none of its running tasks uses containers, it
stops its providers that declare `container-gb`, whatever still needs them, gives the reservation
back and joins the line. So tasks that share a provider that is up run before a refused one, and a
provider may start more than once in a run. An idle worker gives its reservation back the same way,
by returning its jobs.
An invalid value exits 2 before work starts, even with an empty selection.

A refused run joins its priority line in arrival order. Retries refresh liveness, not order; each
successful task admission gives up that place. A later
refusal joins the back. Earlier live waiters block other runs even when a later task would
fit: free cores accumulate for the oldest waiter. Within that run, a cheaper eligible task
may consume its turn; a held `solo` task still blocks non-solo work. A waiter lapses when
its run dies or has not asked for two seconds, including after cancellation. Outstanding
claims keep their separate process-liveness rules below. Ordering holds among v0.45.1+
runs only; v0.45.0 runs ignore the queue.

A task starts when no earlier run is waiting and its price fits beside the larger of
claimed cores and (measured busy cores plus the unseen fraction of claims younger than ten seconds), within capacity. A task larger than capacity starts when there are no claims and no earlier
waiters, and runs alone.
Jobs and lanes remain upper bounds. PROVEN tasks claim nothing.
A task's startup claim follows the same admission rule and includes its providers' memory.
The claim shrinks after its last required start; command-slot waits retain it. Container
reservations are separate and cover Docker resources. Stop and idle time are uncounted. Claims last through task cleanup.
If a run dies, its claim remains until every process in the task's detached group has exited.

Measured busy cores are `(1 - idle share) × CPU count`, sampled over the existing rolling
ten-second window (a quarter second on the first reading or after a gap). Claims cover work
that has not started yet; measured use includes work outside proof. Each claim adds only its
unseen part: `price × max(0, 1 - age / ten seconds)`, using the fixed ten-second divisor even
when the sampler has a shorter history. A new claim contributes its full price; at ten seconds
it contributes zero beside the measurement. A task that uses no CPU for its first seconds and
then bursts is under-counted for the rest of its window, so a short overload is possible.
Older binaries write claims without a time; those read as old. Older versions sharing the
ledger keep their own calculation. A task that takes more than ten seconds to begin using CPU
outlives its stamp. Taking the larger can under-count when claimed tasks use less than their
price while outside work is heavy.
No per-claim CPU attribution is attempted.
An empty ledger admits one task whatever the measurement. Immediate tasks bypass admission
holds and retain claims. With `PROOF_CPUS` set, only the ledger counts.
A host is overloaded when under 10% of its CPU is measured idle. It prefers the shortest
eligible task (unknown durations last), within its priority class and after solo precedence.
Tasks already running continue, and posted jobs that do not fit stay open for other hosts.
Load average does not control admission.

While another run on the host sharing its state directory has a `solo` task running, or more to
come after one, a worker claims nothing, its own host's jobs included, and prints
`work: no room; a solo task is running on this host` about once a minute. Jobs it already runs
finish, and other runs are not held. See [before you use `solo`](#before-you-use-solo).

A hold prints `core budget: holding <task>; price <p> cores; claimed <c> of <capacity> cores`,
with the held task's full price (including needed providers) and claimed cores to one decimal.
When measurement applies it appends `; measured busy <b> on <capacity> CPUs`, also to one decimal,
and then `; young claims <y>` for the sum of their unseen parts beside the measurement.
`young claims 0.0` means unseen parts below 0.05 cores, such as a claim in its last moments or a small one.
For example, a five-core task beside one claimed core and twelve measured busy on sixteen CPUs prints:

```text
core budget: holding a; price 5.0 cores; claimed 1.0 of 16 cores; measured busy 12.0 on 16 CPUs
```

When earlier waiters block admission it appends `; behind <n> earlier runs`. A persistent hold repeats about once a minute with
current claimed cores. A successful task admission resets
reporting; provider starts and PROVEN skips do not.

Each pass over the waiting tasks reads the ledger once and asks again only for a task that
reading leaves room for. A ledger that another process keeps locked holds the task, with
`; <file> is locked` in place of the claimed cores. Recording a started or finished task
retries a locked ledger for about a minute, then fails the run by file and operation. Closing
the run uses the same retry and fails by file and operation if the ledger stays locked. Immediate
admission uses that same bounded write retry, fails loudly if it cannot record the claim,
and prints no budget holding line.

A task's held time is wall time from its first refused core claim to admission. Jobs and lanes before the first refusal and
provider starts are excluded. After refusal, time counts even while a cheaper task of
the same run holds the job slot. Simultaneously held tasks each count their own wait;
sums are task time, not elapsed time. Positive waiting appends `; held <n.n>s` immediately
after cores in the result summary, or before diagnostics when cores are unavailable.
The unrounded duration is stored as `held_seconds`; never held is 0. Older clients
and manual `record` leave it NULL. An unfinished refusal is unmeasured.
A verified strict-inputs flake assigns the duration only to its final result row;
the first red row has NULL, so the one admission counts once.

`proof run --jobs 1` streams each task's combined stdout and stderr live to proof's stdout
in declared execution order (also the default on a single-job machine). Task stdout and
stderr see no TTY. Above 1, each task's stdout and stderr appear together on stdout when it finishes, under `--- <task>`; summaries stay in declared
order. Both streams write to one capture file to preserve their write order.

Before the decision preview and any provider or task starts, stdout prints
`run: <n> tasks, jobs <j>`. The count includes every selected task, including PROVEN, REFUSED and
UNREACHED tasks; jobs is the effective limit, even when larger than the selection.
Empty selections print `run: 0 tasks, jobs <j>` before the all-zero summary. For example,
a one-task selection on a 16-core machine starts with `run: 1 tasks, jobs 16`;
`--jobs 1` and `--jobs 2` instead print jobs 1 and 2.

After each task's final disposition, one stdout line reports cumulative progress in completion
order, except when its execution decision is PROVEN and exactly matches its initial plan line.
This applies to one job as well as parallel jobs:

```text
progress: 1/2 done; green 1, red 0, incomplete 0, proven 0, unreached 0; task a
progress: 2/2 done; green 2, red 0, incomplete 0, proven 0, unreached 0; task b
```

The total is the selected task count, including PROVEN and UNREACHED tasks; both count as done.
Green and red count as done too. Interrupted, killed, sandbox-failed and provider-blocked tasks
count as `incomplete`, without increasing done. Unstarted tasks get no progress line or outcome
count, so interruption or incomplete work leaves done below total. Counts use final decisions,
which may differ from the initial preview. Quiet PROVEN tasks still increment done and proven,
so visible progress numerators can skip integers. Changed decisions and UNREACHED tasks
retain their progress and final lines.

The final block keeps task lines in declaration order, omitting unchanged PROVEN decisions,
followed by a tally (and any declaration gaps):

```text
summary: green 2, red 0, incomplete 0, proven 0, unreached 0
```

An all-proven `proof run --jobs 2` prints only the header, plan lines and tally. For example:

```text
run: 2 tasks, jobs 2
PROVEN a: proven at edaa6157ccf769331797be484381bbe692b436d9 on laptop.local 2026-11-03T19:43:21.686Z
PROVEN b: proven at edaa6157ccf769331797be484381bbe692b436d9 on laptop.local 2026-11-03T19:43:21.834Z
summary: green 0, red 0, incomplete 0, proven 2, unreached 0
```

An empty selection prints an all-zero tally and no progress. Both progress and tally append
`, not recorded N` only when above zero: these tasks have no recordable key. This overlaps
an outcome count, rather than adding tasks to done or total. A recorded outcome marked
`no proof published` does not count as `not recorded`. Fatal command errors exit 2 without
a final tally.

Red and incomplete tasks keep that file; their summary prints its absolute path under
`<state directory>/logs/<project>/tasks/<task>/<UTC timestamp>-<capture UUID>-<first 8 of key>-<outcome>.log`.
Keyless tasks and provider starts use `no-key`. Project and task names are encoded as single
path segments (including `/`, `:`, `%`, `.` and `..`). Each task keeps its newest ten logs. Whenever a red or incomplete log is retained,
logs older than 48 hours across that project are also removed, using their filename timestamps.
A green deletes its capture and leaves earlier logs alone. The state directory is the same
one as the local replica, outside checkouts by default. A `PROOF_STATE_DIR` override inside
a checkout also puts logs there, so removing that checkout removes those logs. Ordinary run
logs stay local; failed posted jobs may send the encrypted tail described under `post`.
Readable log text never enters either store: it may contain private data.

A task can declare `artifacts: [test-results/**, debug/**]`. After a red or incomplete
process exits (including its signal handler), matching sandbox files are copied with their
relative paths into the retained log's path without `.log`. Its result appends
`; log: <absolute log path>; artifacts: <absolute directory>`. Green runs and globs matching
nothing create no artifact directory or extra text. `artifacts: []` means none.

Patterns must be a list of nonempty strings, sandbox-relative, without leading `!`,
absolute paths or `..` components. They are file globs, without named input-set expansion.
Files are copied, including hidden files; a bare directory matches nothing, so use
`dir/**` rather than `dir`. `**` does not descend into symlinks, but a pattern naming a
symlink, or a path through a linked directory, copies the target's bytes. The field works in included and generated task
declarations and never changes proof keys or input selection. Artifact paths and bytes
stay local, outside both stores. When an old log is pruned by the ten-log or two-day limit, its artifact
directory is removed too; a later green leaves retained pairs alone.

An artifact scan or copy failure uses the existing `; log failed: <error>` report,
including the artifact directory and affected file when available. The task's actual
outcome is still recorded; the command exits 2, with interruption exits 129/130/143 taking
precedence. Any partial copy remains beside its log for normal pruning.

Displayed task, artifact and provider log paths are shell arguments: safe paths print unchanged;
paths with spaces, parentheses or other shell metacharacters print in single quotes, with
embedded apostrophes escaped as `'"'"'`. Paste the argument after `cat` in sh or zsh.
An unterminated task output gets a display newline so progress starts on its own line;
the original command bytes are preserved in the retained log, followed by a separated
final diagnostic line.

Executed red and incomplete tasks, in serial and parallel modes, append
`; host load <start> -> <end> on <C> CPUs` before `; log:` (or `; log failed:`),
after any budget or diagnostic hints. The readings are the one-minute host load,
with one decimal, sampled just before and after task execution. Capacity is
`PROOF_CPUS` when set, otherwise the host's available parallelism, including at `--jobs 1`.
The retained task log ends with the identical `host load <start> -> <end> on <C> CPUs`
line and a newline; a separator newline is added only if the command's nonempty output
lacks one. This trailer is not displayed as command output. Green output and provider
and generator log contents are unchanged; host load is not stored in either proof store.

When a task's command ends by a signal outside run cancellation or a budget kill,
its incomplete result line adds `; killed by SIGTERM` (or the actual signal name)
before host load. The retained log includes the same words on the line before its
final host-load line. A red command's own exit status appears in the same two places as
`exit 139`: a command can print a pass and then fail while exiting, and an exit such as 143
is the command's own, not a signal proof saw. When proof aborts the run because of its own
failure, active tasks record incomplete and both places include `run aborted: <message>`,
for example `run aborted: task-memory sampler: native process table /proc/2147483647/stat: malformed process stat`.
When a task reaches its timeout or memory cap, its retained log includes the result line's
`killed at budget after N seconds` or `killed at N GB cap` immediately before the final
host-load line. Posted log tails carry that reason too. A cancelled run names neither limit
in its result line nor in its retained log.

A red task's summary can append `; not delivered: omitted` before its log path when
an explicit missing-file diagnostic names a tracked path outside that task's selection.
For example, `cat omitted` with tracked `omitted` absent from the task's inputs prints
that hint. Quoted `Cannot find module` and `Cannot find package` errors also resolve
workspace exports (including subpaths) and root tsconfig aliases against the run's tree.
For example, `Cannot find module '@fixture/db/testing/fixture'` can append
`; not delivered: packages/db/__tests__/fixture.ts`.
Bun's `Could not resolve: "./client.ts"` blocks also name tracked, omitted targets when
a following `at <absolute importer>` line locates the importer inside the sandbox.
Relative specifiers resolve from that file's directory with the import scanner's
extension and index rules (`./client` finds `client.ts`), including importers with
line/column suffixes. For example, an importer at `web/index.html` names `web/client.ts`,
not a root-level `client.ts`. Blocks without an inside importer get no hint.
Bun's `Module not found "a/script.ts"` names that exact tracked, omitted file resolved
from the sandbox root. `Test filter "./missing.test.ts" had no matches in --cwd="<dir>"`
resolves the filter from `<dir>` when that directory is inside the sandbox. The
`The following filters did not match any test files in --cwd="<dir>":` form uses
the next indented line, split on whitespace. These filter hints require Bun's explicit
`--cwd="…"`, printed when `CLAUDECODE` is set; filters without cwd or containing spaces
in the multi-filter form remain unnamed. Filters use exact tracked paths, without expansion.
A red log containing `not a git repository` adds
`; the sandbox is not a git checkout`; tasks needing git metadata must account for that
sandbox boundary.
Import and require export targets are both checked; only tracked, unselected targets
are named. Unresolvable and third-party specifiers get no hint. At most three distinct
paths appear in diagnostic order, followed by `(+N more)` for the remainder.
The retained log stays complete.

Matching uses sandbox-root-relative paths or absolute paths under the sandbox's real
root. Untracked paths, delivered paths (including projections and key exclusions),
directories, outside paths and indirect symptoms such as `Script not found` get no hint.
Relative paths after a task changes directory may remain unrecognized. Green and incomplete
tasks get no hint. If the retained log cannot be read, the red reports as usual.
Without `--strict-inputs`, hints change no outcome, key or proof.

`proof run --strict-inputs` audits executing tasks with selection only on the first
attempt; declared links still install. It preserves PROVEN and UNREACHED skips. To audit
already proven tasks, use:

```sh
proof run --fresh --strict-inputs
```

When that first attempt is red and root delivery supplies tracked paths outside selection
and task links, the task retries once in a fresh sandbox with normal delivery, even when
the log identifies no missing path. The retry determines the final task outcome, progress,
tally and exit status, and supplies its stored seconds and log. A green
retry with a named gap records only that green; no third attempt runs.

A green retry with no eligible named path triggers a third attempt with selection only
in another fresh sandbox:

- A red verification confirms a deterministic gap: print `declaration gap read: unidentified`
  and record only the retry green.
- A green verification identifies the first red as a flake: record the first red with its
  own seconds, then the retry green, with no declaration gap. These use ordinary recording:
  an existing proof is contested, or deleted with a super contradiction under `--fresh`,
  then the green republishes proof.

Providers and lane slots remain held across all attempts, each with its own timeout.
Cancellation before the normal-delivery retry records/counts incomplete with no stored
seconds, so the strict red contests nothing. Cancellation before verification, or an
incomplete verification, keeps the retry green and the unidentified gap, leaving the
first red unrecorded. A verification killed by its timeout counts as red.
Publication still checks checkout changes across all attempts.

After the tally, stdout lists each affected task once in declaration order, with all
eligible detected paths deduplicated in diagnostic order, without the hint's three-path limit:

```text
declaration gap read: assets/a, assets/b
```

A red or incomplete retry adds no unidentified gap; detected named gaps still print.
Gaps add no store state and do not change the exit code. When root `delivered` is absent
or every matched path is already selected or under task links, a strict red records
normally without a retry. The same diagnostic limitations as the hint apply to named gaps;
this does not detect every undeclared read. Without the flag, delivery and outcome
reporting stay unchanged.

When lint prints `exempt 'X': selected by task 'Y'; the task owns it, drop the exemption`,
remove the redundant exemption: task `Y` already owns `X` through its inputs.

`proof lint` also exits 1 when a negation removes a path added by an `imports-of`
or `maestro` trace and the final selection omits it. For example:

```text
task 'verify': '!packages/db/__tests__/**' removes 'packages/db/__tests__/fixture.ts' traced by imports-of 'entry.ts'
```

The finding names the first trace entry that reached the path and the last negation
that removed it. Restore the path with a later positive glob, trace or JSON projection
to clear the finding. Negations before a trace and exclusions of glob-only paths
produce no such finding. Negating traced paths remains supported by `run`; selection
and keys are unchanged.

Providers without `lane` start once; laned providers start once per used slot. Dependents
await their instance’s readiness, and teardown waits for all running and pending users. Starts use the same capture and display rules, with `--- provider-<name>`
blocks above one job. After every task summary and provider teardown, a failed-start block
prints each provider's distinct blocked-task count, followed by each failed instance's exit
code, absolute retained log path and last 20 log lines. A start-limit or environment-channel problem
replaces the exit code when the limit expires, exports are rejected or the channel cannot be created.
Provider-blocked `incomplete` lines name the failed providers, including allocated slots.
Counts include exhausted-lane dependents needing that provider, even keyless tasks, and
exclude PROVEN and unselected tasks. Each task counts once per provider across failed slots.

A provider start has a 2,700-second (45-minute) limit from spawn, including waiting within
the command for another run's resource. An admission wait before spawn consumes none of it.
Optional provider `start-timeout: 120` replaces the default with 120 seconds; positive finite
numbers, including fractions, are accepted. Invalid values refuse the declaration naming the
provider. Changing it preserves task keys unless selected declaration bytes change.
At expiry, proof kills and drains the whole process group, then runs the stop command.
Dependents record incomplete; their lines name the provider and limit. The failed-start block
retains the same limit and log. A start still running when no task here needs it any more, because
another host took the job, is killed the same way and is no failure. Every stop has a 300-second (five-minute) limit, both live and
recovered. Expiry kills and drains its group and reports stop failed. Live failure ends the run
with exit 1, preserving task proofs and removing the record; recovery failure retains its
record for the next entry and continues this run's tasks without retrying within this entry.

Each provider start and each configured stop command prints a timing line to stdout
when it finishes, in every `--jobs` mode, before the final summary:

```text
provider 'p' start ready 1.0s, 2026-11-26T22:00:00.000Z..2026-11-26T22:00:01.000Z; cores 0.0, host 2.1
provider 'p' stop done 0.0s, 2026-11-26T22:00:01.100Z..2026-11-26T22:00:01.103Z
```

Seconds have one decimal place; endpoints are UTC ISO-8601 timestamps with milliseconds.
Start outcomes are `ready`, `failed`, or `incomplete` (cancelled or signalled);
readiness takes precedence over cancellation. Stop outcomes are `done` or `failed`.
Laned instances include their slot, such as `p[0]` and `p[1]`. Providers without a
stop command emit no stop line.

For example, a start that exits 7 after printing diagnostics ends the run with:

```text
incomplete a; blocked by provider 'stack'
incomplete b; blocked by provider 'stack'
green independent; proof published
provider 'stack': 2 tasks blocked
provider 'stack' start failed: exit 7; log: /absolute/state/logs/jobs/providers/stack/<timestamp>-<uuid>-no-key-red.log
  provider-out
  provider-err
summary: green 1, red 0, incomplete 2, proven 0, unreached 0
```

The failure block stays directly above the tally. The tail includes an unterminated final line;
a terminal newline adds no empty line.
An unreadable retained log prints `log tail unavailable: <error>` without changing the
run's exit status or suppressing other summaries. Original startup output is still displayed
in full using the usual streaming or grouped rules. Ready providers add no failure block.
A failed start retains its log under
`logs/<project>/providers/<name>/`, with its own ten-log budget and the same project-wide two-day expiry
on the next retained red or incomplete log. Laned instances use
`stack[0]`, `stack[1]`, etc. in diagnostics, headers and encoded log paths;
a ready start deletes its capture. Background processes left by provider starts no longer
send output to the terminal after startup finishes. Ordinary provider stops keep their inherited
streams. Recovery stops capture output using the same provider log layout and retention;
successful recovery deletes its capture.

### Provider environment

Provider `start` and ordinary `stop` receive `PROOF_RUN_PID`, the invoking proof process's pid,
overriding any inherited value. That process stays alive while the provider is in use.
A recovery stop receives the original dead owner's pid and recorded `PROOF_LANE_SLOT`, using
its recorded checkout and command with the new caller's environment. Tasks do not receive
`PROOF_RUN_PID`.

`stop` may run in a later proof process than `start`, after a start that did not finish,
and must succeed when there is nothing left to stop. Before attempting a start with a stop,
proof writes a private record under `<state>/provider-records/` with the checkout, owner pid,
provider display name, slot and stop command, never provider exports. Ordinary stop removes
its record after it runs, including on failure. At run entry, before starting providers,
proof atomically claims and replays records from dead owners in that checkout. Signal-0
permission errors mean alive; only no-such-process means dead. Other existing checkouts are
left alone. A missing checkout is reported by provider and directory once, then discarded
without executing its stop. Failed recovery prints the provider, dead run and retained log
path, keeps the record for retry at every entry, and continues with this run's tasks; the
tasks determine the exit status. There is no age-based expiry. A killed recovery process's
claim can be taken by a later entry when its claimant is dead.

A provider's `start` receives `PROOF_PROVIDER_ENV`, an absolute path to a precreated mode-600
file in a private mode-700 directory under the state directory. To hand an address to its tasks:

```sh
printf 'URL=%s\n' "$ADDRESS" > "$PROOF_PROVIDER_ENV"
```

Proof reads the file after a successful, unsignalled start and validates it before accepting
readiness. The file and private directory are removed before dependents execute, including
on invalid content, failed startup or interruption. Do not delete the file: a missing or unreadable
file fails startup. Writing nothing leaves the environment unchanged. `stop` keeps the caller's
environment with its own `PROOF_LANE_SLOT` when laned; it receives neither the channel path
nor an implicit merge of exports. Unlaned starts and stops receive no inherited lane slot.

Each LF-separated line is `NAME=value`, split at the first `=`. Names match
`[A-Za-z_][A-Za-z0-9_]*`. Values are literal: spaces, extra `=`, quotes, dollar signs and carriage
returns stay unchanged; empty values are allowed. A final newline is optional. There is no shell
evaluation, interpolation, quote removal or comment syntax. Blank lines, malformed names,
duplicate names and NUL bytes fail startup. `PATH`, `HOME`, `TMPDIR`, `PROOF_PROVIDER_ENV`,
`PROOF_DECLARATIONS`, `PROOF_LANE_SLOT` and `PROOF_RUN_PID` are reserved. An export also fails if its name is in any dependent's declared `env`, including an
unselected dependent, or another provider started in this run exports that name and any declared task needs both.
Equal values still conflict; disjoint providers may export the same name. Different slots of
the same provider may export the same name, and each task receives only its instance’s values. Validation uses the
declarations read after that start returns, including startup edits.

A rejected export fails that provider's start and blocks its dependents with `incomplete`.
Diagnostics name the provider, line and valid name, never the value; a malformed name or a line
without `=` reports only the line number. Independent tasks still run, and teardown still happens.

Only tasks naming the provider in `needs` receive its exports. Keep those names outside task
`env`: export values remain in memory, never in keys, store records, proof-authored output or
logs. Different clones can use different addresses and reuse the same proof. Output deliberately
printed by a provider or task follows the usual display and capture rules; proof does not scrub it.

Resource lanes add a limit within `--jobs`. For example, after creating an `input` file:

```yaml
version: 1
project: lane-example
lanes: {ios: 2}
providers:
  stack:
    lane: ios
    start: printf "ADDRESS=instance-%s\n" "$PROOF_LANE_SLOT" > "$PROOF_PROVIDER_ENV"
    stop: echo stopped-$PROOF_LANE_SLOT
tasks:
  simulator-a: {run: echo "$PROOF_LANE_SLOT $ADDRESS", inputs: [input], lane: ios, needs: [stack]}
  simulator-b: {run: echo "$PROOF_LANE_SLOT $ADDRESS", inputs: [input], lane: ios, needs: [stack]}
  exclusive: {run: echo exclusive, inputs: [input], lane: solo}
```

Commit the declaration and input, then run `proof run --jobs 3`. `exclusive` finishes before
either simulator starts. At most two `ios` tasks can occupy the run at once; a task without
`lane` is bound by `--jobs` and the shared core budget.

Every pending `solo` task runs first, alone, in declared order. Non-solo admission then
recomputes lane pressure at each admission: the sum of the lane's pending task medians
divided by its current capacity. Unlaned tasks form one group divided by `--jobs`.
Highest pressure goes first, then longest task median, then declared order; lanes at
capacity are skipped. Tasks waiting before admission for unlaned providers still count
toward pending lane pressure. Prices are frozen at run start and use the same last-ten
timed-green medians as `plan`, across hosts. A task without a median counts as the longest known median
across the project, or zero with no history. With no history, non-solo tasks retain declared
order. On an overloaded host, non-solo admission instead selects the smallest known median,
then unknown durations, breaking ties in declared order. Normal work still precedes background
work, solo tasks still go first and alone, and saturated lanes are still skipped. This applies to
plain runs and workers alike. After successful admission, the first non-solo start chosen by this
rule prints `admission: overloaded host; shortest eligible task first (unknown last): <task>` once
per run. Solo, proven and held tasks do not consume the explanation. RUN previews remain in
declared order.

`solo` is reserved and needs no declaration. Declaring it in root `lanes`, naming an undeclared lane, or
using a limit other than a positive safe integer is a declaration error (exit 2).

Only RUN tasks take slots: each receives the lowest free nonretired index, starting at 0,
in `PROOF_LANE_SLOT`, even without a provider. A task keeps its slot through all provider starts
and releases it when the task ends. An explicit zero start also retains this run-local allocation
while waiting before task admission. Independent starts need no global serialization.
PROVEN tasks take none. Unlaned and `solo` tasks receive no slot, even if the caller set it.
A laned provider starts at most once per slot used; sequential tasks reuse its instance.
Every instance stops together when no unfinished task needs the provider. A dependent must
use its provider's declared lane; a provider on an unknown lane or `solo` is invalid.
Task `env` cannot declare `PROOF_LANE_SLOT`, `PROOF_RUN_PID` or `PROOF_TASK_ID`.

A failed laned start (including rejected exports) retires its slot and records that task
incomplete. Later RUN tasks use healthy slots; admission capacity drops by one per retired
slot, never below 1. If every slot fails, remaining RUN tasks in that lane record incomplete
with an exhausted-lane reason, including tasks without providers. Existing active tasks finish.
An ordinary red task releases its slot without retiring it.

Override limits up or down for one run:

```sh
PROOF_LANES=ios=1 proof run --fresh --jobs 3
PROOF_LANES=ios=3 proof run --fresh --jobs 3
```

The first example reuses one instance; the second permits up to three slots (this example
has two simulator tasks). Unspecified lanes retain their declared limits. `PROOF_LANES`
accepts comma-separated `name=N` entries with positive safe decimal integers. Empty values,
whitespace, leading zeros, duplicate or unknown names (including `solo`), fractions and extra
`=` signs exit 2 before any task or provider starts, even in an all-PROVEN or empty run.

Task lanes, provider lanes and effective limits are read once when the run starts. Like task sets, they do not enter
proof identity: slots, provider instances and limits do not change keys; changing them preserves proofs, except for a task selecting `proof.yaml`,
whose bytes enter its key. Limits apply per `proof run`; separate invocations do not share
capacity. Per-host locking across clones (design §4.11) remains a milestone Candidate.

On macOS and Linux, after every task command ends, including completion, budget expiry and
interruption, proof enumerates processes and SIGKILLs those carrying that command's
random, reserved `PROOF_TASK_ID` environment marker. It prints
`killed <n> processes left by <task>` on stdout when the count is positive. Cleanup leaves the
task outcome unchanged. The marker never enters keys or stored results. Providers receive no
task marker: their detached resources live until `stop`. Both platforms can hide other users'
and setuid descendants' environments; those processes can escape this cleanup.
macOS uses Bun's built-in FFI: `proc_listallpids` and `sysctl(KERN_PROCARGS2)`. Unreadable or
malformed per-PID replies are skipped for exit/exec races, preserving its native behaviour.
Linux reads `/proc/<pid>/environ` as NUL-delimited entries and matches the entire marker entry.
Processes that vanish mid-read and unreadable non-own environments are skipped. All other Linux
read errors fail loudly. Neither backend runs `ps`. Failed enumeration or failure to read proof's
own process exits 2 with a process table diagnostic; cleanup failure prevents green publication.
Other platforms refuse before starting a command. OS and CPU do not enter keys automatically:
a Linux green is reusable on a Mac unless the task declares a distinguishing dimension.
A host-wide daemon a task starts and other tasks share (an `adb start-server`, say) inherits
the marker and dies with the task that started it: start it from a provider without `stop` instead.

A task's optional `timeout: 1` gives its command one second from spawn. Only whole seconds
from 1 to 2147483 are accepted; any other value is a declaration error for every reader
(exit 2). Without the field, no budget applies. Provider startup, queue and lane waits,
and sandbox construction consume none of the budget. Expiry immediately sends SIGKILL to
the whole task process group, including children that ignore SIGTERM; traps do not run.
The group drains before sandbox cleanup and slot release. The task records red with its
measured elapsed seconds, retains its log, and makes `run` exit 1. Siblings and queued tasks
continue. After an interrupt, the budget still kills a command that outlives it; the task
records incomplete with exit 129/130/143. Timers are cleared on completion.
`timeout` does not enter keys, except that editing a selected declaration file changes its
input bytes as usual.

An optional `max-gb: 1` caps task memory at one binary GB (2^30 bytes). It accepts positive
whole numbers, has no default, and does not enter keys. A shared
sampler runs once a second only while task commands run. On macOS it reads parent and process
group with `proc_pidinfo(PROC_PIDTASKALLINFO)` and the physical footprint with
`proc_pid_rusage`; on Linux, `/proc/<pid>/stat` identifies task members before reading their
`Pss` plus `SwapPss` from `/proc/<pid>/smaps_rollup` (kB converted to bytes). Shared pages, including
pages shared with another task, are split among mapping processes. An unavailable or unusable rollup
falls back to `VmRSS` plus `VmSwap` in `status`, which can overstate shared memory. Physical footprint
includes compressed memory; Linux totals include swapped pages. The sampler spawns no subprocess.
It sums process-group members and descendants and retains
live tracked PIDs even after group changes or reparenting. Exceeding the cap takes the same
SIGKILL, drain and marker cleanup path as timeout. The task records red, siblings continue,
and the result says `; killed at 1 GB cap; peak <n.n> GB`. After an interrupt the cap still kills a command that exceeds it,
while the task records incomplete. Sampling failure aborts and drains active work, then exits 2
with a task-memory sampler diagnostic, also kept in each aborted task's incomplete line and log.
On Linux, a process whose stat reports process group `-1` is already exiting: proof skips it,
as it skips a process that disappears during the read. Other malformed stat lines still fail
and name the `/proc/<pid>/stat` file.

Each executed task's result includes `; peak <n.n> GB; cores <n.n>` before diagnostics and log paths.
It describes the attempt whose log is printed, including on retries. It is the larger of
the highest sampled total memory and the child's `resourceUsage().maxRSS` in bytes (including
waited grandchildren), so commands shorter than a sampling interval still report a peak.
Peaks are printed and stored on every platform; admission uses the highest of the last ten greens.
Proven, unreached and refused tasks have none.
Use the printed peaks to choose caps.
Cores are that attempt's CPU seconds divided by its positive wall seconds, to one decimal.
CPU covers the command and its waited descendants, excluding providers and Docker workloads
outside that process tree. It measures CPU received, which may be below demand on a busy host.
For a task `nap` running `sleep 2`, `proof run --jobs 1` printed:

```text
green nap; proof published; peak 0.0 GB; cores 0.0
```

Sampling can miss brief peaks. Providers and Docker containers are excluded, as is a
process that leaves the group and loses its parent between two samples.

After a red at an unchanged key, increasing either `timeout` or `max-gb` needs an explicit
rerun, for example `proof run --rerun-red "raised task budget"`. Budget metadata alone does
not change keys; selected declaration-file bytes still do.

For example, a timed `over` task beside an untimed task and two quick tasks,
run with `PROOF_CPUS=16`, produced:

```text
progress: 1/4 done; green 0, red 1, incomplete 0, proven 0, unreached 0; task over
red over; killed at budget after 1 seconds; peak 0.0 GB; host load 14.7 -> 14.6 on 16 CPUs; log: /absolute/state/logs/jobs/tasks/over/<timestamp>-<uuid>-<key>-red.log
summary: green 2, red 2, incomplete 0, proven 0, unreached 0
```

Budget reds increase both done and red in `progress:` and the final tally.

The first interrupt signals every active task and provider-start process group; a second
kills every active group, including teardown. SIGHUP forwards SIGTERM for task cleanup and
exits 129. A run checks its original parent's PID at startup and once a second; losing that
parent is a hangup with the same behavior. A detached caller must keep a parent alive.
Ten seconds after a hangup, even one following SIGINT or SIGTERM, remaining active groups are
killed. Provider teardown still runs;
a stop command begun after that escalation is killed by 60 seconds after the hangup at the
latest. SIGINT and SIGTERM impose no additional deadline; declared task budgets and provider
command limits still apply.
Interrupted tasks record incomplete. After printing the preview, an ordinary run stops with
exit 2 naming every missing or dangling link and its tasks, before starting any task or provider.
This check covers RUN tasks with no `needs`; providers may create links for their dependents.
It exempts `--fresh`, PROVEN, UNREACHED and REFUSED tasks. Construction still refuses missing
links for provider dependents, fresh runs and links removed after preview.
A sandbox construction failure cancels and drains siblings
before returning the error; `--fresh` instead
records that task incomplete and finishes the remaining tasks. A sandbox that cannot be removed
adds a warning naming the task and the path left behind to the summary; it preserves
task outcomes, earlier errors and the task-derived exit status, and other tasks continue.

`proof run --staged` captures the index once and defaults to immediate priority. Use
`proof run --staged --priority normal` to wait for ordinary host admission. Declarations, includes, task selection, keys,
workspace resolution and sandbox inputs all use that snapshot. Unstaged and untracked files
neither enter the sandbox nor block publication, with one exception: a provider runs in the
checkout and can see unstaged bytes, so a task with `needs` publishes nothing when a selected
input differs from the snapshot (including untracked, unignored glob matches), and its red
contests no proof. This comparison runs before provider startup for every selected dependent,
including later tasks sharing that provider, and again after execution. A startup mismatch still
blocks publication and contests after the checkout is restored. Provider edits, including
changes to the index, cannot replace the captured task view. Existing link
escape checks still apply. Proofs keep the parent commit with a ` (staged)` marker.

For the quickstart's `text` task, stage the desired edit before running the hook:

```sh
git add src/text.ts
# Further edits to src/text.ts can remain unstaged.
bunx proof run --staged
# With sets: [commit] declared on the task:
bunx proof run --staged --set commit
git commit -m "Proven staged change"
bunx proof plan
bunx proof run
bunx proof why text
```

After commit, `plan` and `run` report PROVEN for the committed inputs without executing again.
If an unstaged input edit remains, plain `plan` reports `dirty input`; restore or commit it
before expecting PROVEN. A different committed input gets its own key.

A missing indexed input stays absent even if a file exists on disk. For example, with
`{path: absent.json, json: [value]}` declared but absent from the index, `proof run --staged`
reports the missing input and `not recorded`; a task reading it fails. An unmerged index exits 2
and names the unmerged paths. Stage the resolution to run before completing the merge commit.
`proof run --staged --fresh` and `proof run --fresh --staged` both exit 2 with usage.
`why` prints current parts and staged provenance, then
`historical comparison unavailable: staged proof`: the parent is not the proven tree.

`proof run --fresh` executes every task even when its key is already proven, in the same
sandboxes and with the same providers as an ordinary run. Select a subset with
`proof run --fresh --tasks first second` or `proof run --fresh --set commit`.
Only selected tasks execute, even when other sets have proofs. Providers start once for selected dependents,
including proven ones. A red does not stop later tasks; each result is recorded independently.

Task `sets` are arbitrary names owned by the repository, separate from the named `$input` sets.
A task can belong to several sets; a selected run considers it once. A task with missing or
empty `sets` belongs to no set. Plain `plan` and `run` include every task, including unassigned tasks.
`plan` and `run` select membership from the current working declarations; `status` selects it
from the requested ref. For the declaration above:

```sh
bunx proof plan --set push --json
bunx proof run --set commit
bunx proof run --fresh --set commit
bunx proof status --set push --ref HEAD --json
```

An ordinary selected run skips PROVEN tasks. An unknown set exits 2 and names the known sets
(or `none`). Combining `--set` and `--tasks` also exits 2 before executing anything.
Membership itself does not enter proof identity: moving a task between sets preserves its proof.
If a declaration file is explicitly selected as a task input, its bytes still enter that task's key.

Root `delivered: [globs]` supplies tracked snapshot files to every executing task, ignoring
input negations. Delivery alone never changes keys or PROVEN decisions; `--fresh` runs
new committed bytes. Ordinary runs ignore delivered-only working dirt, missing checkout
files and untracked matches. `--staged` delivers index snapshot bytes. Selected paths retain
selection's byte, key and publication rules. Delivery skips paths at or under task links.
Provider input mismatch checks remain selection-only; providers run in the checkout.
Included/generated lists accumulate, and every reader rejects negations and patterns with
no tracked match in its judged tree. Delivered configuration files such as `bunfig.toml`,
`pytest.ini` or `conftest.py` can change what a task does, not only what it can read: a
preload that a task never saw before now runs.

A fresh red over unchanged selected inputs immediately deletes that key's stored green and
records a `super` contradiction. The summary lists every red and each confirmed deletion as
`deleted proof local <task> <key>` or `deleted proof shared <task> <key>`. Ordinary runs still
contest a green on the first red and delete it on the second. A fresh green with clean selected
inputs publishes proof, including for a contested key and with unrelated dirt present. Incomplete
results and interrupts delete nothing. A task whose sandbox can't be built records
`incomplete` and the rest still run, so a scheduled run finishes; the run exits 1 and names it.
It prints `sandbox failed <task>: <reason>` as soon as construction fails, before later task output
when running with one job. Tasks without a key also print this diagnostic; their summary retains
the existing `not recorded` reason.

Ordinary globs consider tracked paths and untracked paths that Git does not ignore. An ignored literal
input is missing: it stays outside the sandbox and prevents recording, with its path reported.
Use `links` for ignored file access. A `{dotenv: path}` input is refused as an unknown field.

A dirty tree still executes and records results. Dirt blocks publication only for tasks selecting
that path, including selected `unkeyed` and `super-only` files. A blocked task says
`no proof published: dirty input '<path>'`; unrelated dirt permits publication and later PROVEN.
`record <task> --outcome green` follows the same rule. A dirty declaration blocks every task:
`run` prints `not recorded`, while `record` retains the result without publishing.
HEAD movement and changed sandbox inputs also prevent publication.

Before execution or provider startup, `run` prints one warning when initial dirt blocks requested
tasks. For example, with `all` selecting `src/**` and `filtered` excluding `src/dirty`, running
`proof run --jobs 2` after editing `src/dirty` prints:

```text
warning: 1 task cannot publish: dirty input 'src/dirty'
```

The `filtered` green publishes. `proof run --jobs 2 --tasks filtered` prints no warning.
Dirt introduced during execution is reported on the affected task's result line.
A red over dirty selected inputs cannot delete proof of the committed bytes; unrelated dirt
does not prevent deletion. Offline deletions apply locally and say `not shared`; an attempted
share whose commit is uncertain says `sharing uncertain` and claims no shared deletion.
Reconnection does not replay results. Schedule fresh runs in the repository using cron or
launchd; proof provides no scheduler.

`run --since <ref>` narrows the current roster by comparing complete task keys with a
branch, tag or commit, without checking it out. It changes only the ordinary `no proof for key`
decision: equal keys read `UNREACHED task: unreached since <ref>`; different keys run with
`key changed since <ref>`. This also leaves a key whose only result is red unreached.
Valid current proofs remain PROVEN, even if the task was absent or undecidable at the ref;
contested keys still run. Current dirty declarations, dirty selected inputs, undecidable keys
and untrusted links still run with their existing reasons. An absent historical task runs with
`task absent at <ref>`; undecidable historical inputs or unreadable declarations (including a
missing `proof.yaml` or failing generator) run with `undecidable at <ref>: <reason>`.

Both keys use dimensions computed now from each declaration, without recorded historical
values, and the comparison is the key alone. Changes to `run`, `links` or a dimension's value differ. A tool update
alone with the same dimension command leaves work unreached: environment does not drive this
selection. Unreached unproven work waits for the fresh super, which never uses `--since`.

The flag composes with `--set` or `--tasks` and preserves `--jobs` scheduling. Options may
appear in any order, with `--tasks` last in `run`. Unknown refs fail
with exit 2 even when every task is proven. Missing/repeated refs and combinations with
`--fresh` or `--staged` are usage errors. Unreached tasks start no providers, execute nothing,
record no result and count no savings in `stats`; an all-unreached run exits 0.

On a two-commit repository with `reached` changed and `unreached` unchanged:

```sh
proof plan --since HEAD~1 --json
proof run --jobs 2 --since HEAD~1 --set push
proof run --since HEAD~1 --tasks reached unreached
```

The first run executes only `reached`; repeating it reads PROVEN for `reached` and UNREACHED
for `unreached`. `plan --since` (plain or JSON) previews those same decisions with the distinct
UNREACHED state. `status --ref` is unchanged: without proof it still reads RUN. Unlike this Git
ref flag, `stats --since` and `flakes --since` accept a day window such as `7d`.

`plan --json` and `status --ref <ref> --json` return arrays of task decisions.
Each row has `task`, `state`, `reason` and `run`, the declared command string.
Status reads `run` from the requested ref's declarations. A decidable row also has `key`, the
64-character lowercase hexadecimal key that `proof run` records, even when no proof exists.
An undecidable row omits `key` and explains the cause in `reason`.
RUN rows with `needs` also include `providers`, the names a run would start;
PROVEN, REFUSED and UNREACHED rows and tasks without needs omit `providers`.
Rows with declared `platforms` include that list in declared order, regardless of state;
tasks without it omit the field. Status reads `platforms` from the requested ref's declarations.

Plain `plan` ends with RUN, PROVEN, UNREACHED and REFUSED counts and an estimate for only the
selected RUN tasks. It uses the same medians as `stats`: the last ten timed greens by finish
time (all when fewer), across keys and hosts, including zero-second and dirty results.
It sums unrounded task seconds, then prints minutes rounded
to two decimal places. These are summed task minutes, not a prediction of parallel elapsed
time. `unpriced` always counts RUN tasks without a timed green; their time is omitted.
`plan --json` remains the decision array, without summary or timing fields.

For `text` with a historical 20-second green, changed inputs and an unrecorded `audit` task:

```sh
proof plan
```

```text
RUN text: no proof for key
RUN audit: no proof for key
summary: RUN 2, PROVEN 0, UNREACHED 0, REFUSED 0; estimated 0.33m; unpriced 1
```

For a committed `text` task selecting `src/text.ts`, using a fresh store with no proofs:

```sh
bunx proof plan --json
bunx proof status --ref HEAD --json
printf 'unrelated\n' > notes.txt
bunx proof plan --json
git tag release
bunx proof plan --json
printf 'export const text = 2;\n' > src/text.ts
bunx proof plan --json
bunx proof status --ref HEAD --json
```

The first two commands print identical RUN rows with `reason: "no proof for key"`
and the same `key`. The untracked note and tag leave the plan row unchanged.
The input edit makes plan omit `key` and report
`undecidable: dirty input 'src/text.ts'`; status still prints the original committed row.
Committing the input edit gives plan a different key. Plan exits 0 throughout;
status exits 1 here because the task has no proof.

`proof why <task>` starts with the task's `plan` decision, then prints its current key
parts: current declared sandbox inputs labeled `delivered` and `keyed`, with file identities
and modes, JSON member identities, declared dimension names
(without values), and the declaration hash. These parts use the files on disk, including staged
and unstaged edits, deletions and untracked additions that Git does not ignore. Git decides whether a
tracked path is clean, so a line-ending or LFS filter never reads as a change; blob ids of
dirty paths hash their raw bytes. Whole-selected object manifests instead print a SHA-256 identity
of their bytes with the version value blanked, rather than a Git blob id.
Every `package.json` and `bun.lock` at any depth also blanks every exact
`"@pi-innovations/proof"` member's string or one-line array value before keying, including
JSON projections. There is no projection opt-in for this pin. All other bytes and member
presence stay keyed; repository aliases such as `proof-last` stay keyed. Locks containing
pins print SHA-256 identities; locks without pins retain Git blob ids. A committed pin-only
upgrade reports `no inputs changed` and stays PROVEN. Dirty pin edits RUN without publishing;
`run --staged` retains the committed key. Sandboxes, and generator identity stay exact. Adoption invalidates pin readers once. Accepted
risk: a release changing execution semantics keeps greens until the fresh super.
Plan's dirty-input eligibility stays the same. Resolver-only manifests print
`delivered keyed member package.json <member> <mode> <hash>` lines instead of a `delivered keyed file package.json` line.
A version-only edit reports `no inputs changed` in the comparison even when the dirty rule
requires RUN; a resolution-member edit reports, for example, `changed member package.json name`.

Root delivery prints one summary per distinct pattern, such as
`delivered pattern assets/**: 2 files`, counting every tracked match before task selection
and link exclusions. Delivered-only paths are not enumerated or included in input comparisons,
including when no previous proof exists.

For the README's shared-file example, `proof why reader` includes these lines after a
committed edit to `shared.txt`:

```text
delivered not keyed unkeyed shared.txt
no inputs changed
```

Each received unkeyed file appears once, sorted, instead of its file or member identity.
The representative still prints `delivered keyed file shared.txt <mode> <hash>`. A policy change lists
`now unkeyed shared.txt` when adopting the exclusion, or `now keyed shared.txt` when restoring
its contribution, rather than claiming no inputs changed. These lines compare against the
selected comparison baseline, just like other differences.

For the README's test-script example, `proof why test` prints `delivered not keyed super-only test.sh`
and, after a committed script edit, `no inputs changed`. Received exclusions appear once,
sorted by path, with `delivered not keyed` and `super-only` or `unkeyed` labels instead of
file/member identities. Delivery describes current declared inputs, not a receipt from a previous run.
Adoption prints `now super-only test.sh`; restoring its contribution prints
`now keyed test.sh`. These transitions use the comparison proof's result commit.
`run --fresh` executes the current exact bytes even when the key retains a proof.
Dirty received super-only paths still prevent publication. An unproven unchanged key
under `--since` is UNREACHED and waits for the fresh super run.

For example, after proving `text`, edit its input and explain it:

```sh
bunx proof record text --outcome green
# Edit src/text.ts.
bunx proof why text
```

The decision says `RUN text: undecidable: dirty input 'src/text.ts'`, and the comparison
includes `changed file src/text.ts`. Explanation never executes tasks or starts providers.

The baseline is the newest surviving proof for this project and task whose stored dimension
identities match this machine's current dimension identities, including contested proofs.
Legacy proofs with NULL env identities cannot match dimensions. If none matches, `why` uses the
newest proof overall and prints one line before `comparison:`:

```text
no proof has these dimension values; dimensions differ; comparing with newest proof
```

For tasks without dimensions, the baseline remains the newest surviving proof across all keys.
Newest means greatest finish time, then result id; the comparison names its commit, host and time.
Historical inputs and declarations come from that commit's Git blobs.
Changes list added, removed and changed paths or JSON members, changed dimensions, and
`declaration changed` when the command or links changed. Dimension comparisons use stored hashes; historical env and dotenv identities are ignored. Mode changes count too.

With no differences it says `no inputs changed`, or `no comparable inputs changed` when something
couldn't be compared; unresolved inputs print their reasons and available parts. Older proofs say
`env comparison unavailable` while files still compare. A pruned proof commit says
`proof commit unavailable: <commit>` and leaves the current parts visible. A task never proven
says `no proof for this task`. Why exits 0 for these explanations and 2 for an unknown task,
invalid arguments, current declarations or store errors. If the comparison commit's declarations
cannot be read, it keeps the current parts and comparison header, then exits 0 with
`historical comparison unavailable: proof <version> cannot read that commit's declarations: <first sentence of the error>`.
For example, a removed `dotenv` input field is named without version-pin advice. An undeclared
task at that commit or a later comparison error still exits 2. The shared store
is authoritative while online; an unreachable store announces fallback once and uses only this
machine's own proofs.

A Postgres backend with work pending allows **45 seconds without a statement or operation
answer**. Each answer restarts that silence limit, so a transaction may take longer in total.
At the limit proof force-closes the connection and reports the existing unreachable-store
failure. Ordinary proof commands announce local fallback; shared-only commands and workers
follow their existing failure, retry and release paths. A write whose answer was lost remains
`sharing uncertain`, even if the server committed it. A retry uses a fresh connection rather
than queuing behind the abandoned operation. Closing the backend has the same bound when
work is pending; completed operations leave no timer keeping the process alive.

The longest built-in silence is waiting for a project or schema advisory lock: transactions
ahead do database work, without task execution or deliberate sleeps. A one-shot 230-candidate
post transaction against the test Postgres container took **48.6 ms on Bun 1.5.0** (2026-12-28).
Lock queues and host scheduling have no finite maximum; 45 seconds allows substantial margin
over that measured hold while keeping renewal recovery inside its lease: renewals tick every
20 seconds and leases last 90 seconds, requiring a silence limit below 50 seconds to leave a
retry tick before expiry. An answering store restarts the timer on each completed statement;
a single lock wait or answer delay below 45 seconds is allowed. This is separate from the
**2-second connection-establishment timeout** and the worker's **30-second release-retry
window**, which is checked between calls. Several bounded calls can therefore make a worker's
shutdown take longer than either window.

`proof status --ref <ref> [--set <name>] [--json]` judges selected tasks using that ref's committed
`proof.yaml`, included declarations and input bytes, plus this machine's declared dimension values.
It resolves branches, commit ids, lightweight tags and annotated tags without checking out the
ref, running tasks or starting providers. Input bytes come from the ref; dimension values come from this invocation. Env does not enter keys. For example:

```sh
bunx proof status --ref HEAD --json
bunx proof status --ref release --json
```

Rows use the same format as `plan`: PROVEN names the proof's commit, host and time; RUN explains
`no proof for key`, a contested proof or an undecidable key. JSON has the same row shape as
`plan --json`. Status exits 0 when every selected task is PROVEN (including a ref with no tasks), 1 when
any selected task is RUN or REFUSED, and 2 for an unknown ref, invalid declarations, usage or store error. An
unreachable store uses the local replica and reports the fallback on stderr, keeping JSON
stdout parseable.

Status reads the ref's committed files and declarations, plus dimension commands evaluated on the current machine. `plan` also looks at this checkout,
so `status --ref HEAD` can say PROVEN where
`plan` says RUN when the checkout has something the commit doesn't: an uncommitted, unignored file
a task selects, a file hidden by `assume-unchanged` or
`skip-worktree`, or a linked `node_modules` escaping into tracked files. Status's `trusted links`
suffix restates the declaration rather than reporting an inspection.

`proof stats [--since Nd] [--set <name>] [--json]` reports the current declaration roster in
its declared order. `--set` scopes task rows to that set;
an unknown set exits 2 as in `plan`. Removed or renamed tasks leave all figures.
Each task's median uses its last ten timed green results by finish time (all when fewer),
across keys and hosts, including dirty results, independently of `--since`.
An even sample averages its middle two values; untimed
and non-green results do not enter the median. Run counts include green, red and incomplete results,
timed or untimed, in the current window; the `manual` rows that the removed `invalidate`
command left in a store are excluded.

Task rows also show `; cores <n.n>` when CPU history is available. This is the
highest of each result's CPU seconds divided by its own wall seconds, over the last ten greens
with a CPU figure and positive wall seconds, across keys and hosts.
It includes zero CPU; rows without an eligible sample omit the text suffix. For the `nap` run above, `proof stats` printed
`nap: median 4.32s; 1 runs in 30d; cores 0.0` on a contended host.
`proof stats --json` reported unrounded `cores: 0.008114789114065712` for that run.

`--since` defaults to `30d` and accepts positive whole days with representable calendar
boundaries. The current window includes today and the preceding N−1 local calendar days;
it uses the reading machine's timezone, with inclusive start and exclusive end midnights.
Invalid, missing, repeated or unknown flags exit 2 with usage.

When the project declares `generate`, a local generation line appears before host usage.
For two cache hits and one 1.25-second run:

```text
generate: 2 hits, 1 runs, median 1.25s in 30d (local to this machine)
```

These figures cover the declaration's project across clones sharing this machine's state
directory, independently of `--set`. Hits count validated cache reads; every other
generator call counts as a run, including failures. The median includes all timed runs in the
window, unlike task medians, and is `unavailable` when there are none. JSON adds
`generate: {"hits":2,"runs":1,"median":1.25,"local":true}`; `median` is unrounded seconds or
`null`, and top-level `days` supplies the window. Projects without `generate` omit both forms.

Generation uses the same local calendar start as `--since`, ending just before `stats` began.
Each generator call records one event, including dirty comparisons and post-task refreshes;
in-process reuse of declarations adds none. `stats` records its own declaration read for the
next report, so consecutive reports can differ by a hit.

Events stay in `generate-events.jsonl` under `PROOF_STATE_DIR` (otherwise
`XDG_STATE_HOME/proof` or `HOME/.local/state/proof`). Deleting that file resets the figures.
An append failure ends the command with exit 2 and the file-system error on stderr.
An unreadable history or invalid JSON makes `stats` exit 2.

For a committed `text` task in `sets: [push]`, with no earlier history:

```sh
proof record text --outcome green --seconds 20
proof run
proof run
proof run
proof stats
proof stats --set push --since 2d
```

The last command prints:

```text
text: median 20s; 1 runs in 2d
hosts: unavailable
queue: unavailable
```

`--json` emits one JSON document; diagnostics stay on stderr.
It works with or without `--set`, in any flag order. The shape is:

```text
{days, tasks: [{task, median, cores, runs, cpu}], hosts: [...], queue}
```

Durations and medians are unrounded seconds; host and queue percentages are unrounded numbers
on a 0–100 scale. Unavailable medians and percentages are `null`. Task `cores` is an unrounded
number or `null` when unavailable. Zero remains numeric zero.

Task `cpu` groups measured attempts in the current window by platform. Each platform has
`{runs, seconds}`: the count of attempts with a CPU reading and their unrounded total CPU
seconds, including red and incomplete attempts regardless of wall-time availability.
Divide `seconds` by `runs` for a mean. Platforms stay separate; a missing platform is `unknown`.
Missing readings and attempts outside the window contribute nothing. No readings means `cpu`
is `null`; a measured zero counts as a run with zero seconds. For example, the synthetic CLI
fixture reports `darwin: {runs: 2, seconds: 3.75}`, `linux: {runs: 1, seconds: 4}` and
`unknown: {runs: 1, seconds: 0}`. CPU covers the command and its waited descendants; container,
simulator and emulator workloads outside that process tree, and provider starts, are excluded.
CPU appears only in JSON; text output is unchanged.

Dimension values are stored: commands must not print secrets, even from ambient env.

Host utilization and queue figures cover every project sharing the store, independently of
`--set`. For example, `proof stats --set commit --since 2d --json` on this repository returned
`"hosts":[],"queue":null` before upgraded workers supplied readings.
Each worker's 20-second beat differences the host's cumulative busy CPU counter over the
actual elapsed interval. This includes all processes. The host CPU count is independent of
`PROOF_CPUS`. The reading belongs to the store-clock minute in which it is written; it is an
interval average, not a measurement of the entire minute. The first writer across projects
and worker kinds keeps that minute's busy cores, CPU count and store-wide unclaimed depth.
Waiting records whether a worker could claim a job at that beat and merges by OR across
workers on that host. Each beat also judges idle while waiting: at least 40% of CPU was free
through its interval and the same eligible, unclaimed job appeared at both the preceding
successful beat and this one. Eligibility uses project, platform and ordinary/fresh kind.
Declined jobs still count; memory, core fit and checkout health are excluded. The first beat,
and the first after a failed write, cannot qualify without a preceding queue snapshot.
A job claimed and returned between two beats can count as idle: the snapshots miss that hold.
The minute merges these beat verdicts by OR, independently of its first CPU reading and its
instantaneous waiting flag. The first beat, or the first after a failed write, supplies a null
verdict; merging null preserves an existing true or false verdict.

For each idle beat, the heartbeat judges the jobs eligible at both beats against the host ledger
at the later beat. It records `reserved` (claimed cores plus the job's price exceed capacity),
`busy` (measured CPU plus the unseen parts of young claims exceed it when reserved cores do not), `memory`,
`containers`, `line` (a live waiter ahead), `solo`, or `unexplained` (the job would fit).
These observations describe the ledger, rather than a recorded refusal, and do not change admission.
A beat with less than 40% CPU free records no reasons. Waiters owned by the worker process are
excluded from `line`; background waiters count for background jobs, without modelling promotion.
Start room is not judged. Solo minutes do not name the project.

Reasons merge by OR across beats and workers in a host-minute. Counts overlap: a minute can count
under several reasons. Stats sorts them by minutes descending, then by reason name. For example,
`alpha: reasons reserved 2 minutes; memory 1 minutes; counts overlap; minutes without reasons are left out`.
Rows without reasons are left out, including older history; a host with none says `reasons unavailable`.
Existing stores add a nullable `hold_reasons` column automatically and older workers keep beating.

Each host line reports average busy cores and average host CPU count across covered minutes,
then idle-while-waiting minutes divided by judged minutes and its percentage. The waiting
count covers all readings; the idle share among waiting minutes divides by judged waiting
minutes. A zero judged denominator prints `unavailable`. Rows from 0.79.0 and 0.79.1 have no verdict:
they contribute busy cores, queue depth, waiting and coverage, but neither idle denominator.
A later upgraded beat in the same minute supplies the missing verdict. Existing stores add
the nullable verdict column automatically, and those workers can keep beating through the upgrade.

Coverage is covered minutes divided by minutes from the selected local calendar start to
command start, including the current partial store-clock minute. Missing minutes are excluded
from averages and idle counts. JSON `hosts` entries contain
`{host, busyCores, cpus, idleWhileWaitingMinutes, waitingMinutes, judgedMinutes, judgedWaitingMinutes, coveredMinutes, coverage, reasons, reasonMinutes}`;
`reasons` is an array such as `[{"reason":"reserved","minutes":2},{"reason":"memory","minutes":1}]`;
`reasonMinutes` counts host-minutes with any reason, rather than their overlapping sum.
`coverage` is an unrounded percentage. Empty history, no shared store or offline storage gives
`hosts: []` and text `hosts: unavailable`; absent readings are never counted as idle.

Queue figures use the earliest host observation per minute, with hostname breaking ties,
so additional hosts do not weight the distribution. Recorded zero depth counts; unsampled
minutes do not. Median and p90 use continuous interpolation: depths `[0, 0, 2, 10]` give
median 1, p90 7.6 and sampled peak 10. JSON `queue` is
`{median, p90, peak, coveredMinutes, coverage}`, or `null` (text `queue: unavailable`) without
readings. Queues that rise and drain between beats are missed. A claim affects later samples;
it does not rewrite a minute already sampled. Rows expire after 30 days on ordinary posting,
including offered runs, so longer windows can have lower coverage. Workers before 0.79.0 keep working
but supply no readings. A failed beat leaves a gap; recovery does not backfill it.

Stats reads history from the shared store when online, or this machine's replica with
the usual loud fallback, never adding both backends together. It runs no tasks or providers.

`proof flakes [--since Nd]` reports the committed project's contradiction history,
including removed tasks. It prints `ordinary task super` followed by rows ranked by
ordinary count descending, then task name ascending. Super counts are separate;
a super-only task appears with ordinary count 0. Manual deletions never count.
With no rows it prints `no contradictions in 30d` (or the selected window) and exits 0.
The default is `30d`; positive whole days select the last N local calendar days including
today, starting at local midnight, as in `stats`. Missing, repeated, malformed or
unrepresentable windows and unknown flags exit 2 with usage. History comes from one
backend: shared when online, otherwise local with the fallback diagnostic.

```sh
proof flakes
proof flakes --since 7d
```

There is no command that deletes a proof. To run a proven task again use
`proof run --fresh --tasks <t>`: its green replaces the proof and its red deletes it.


## Before you use `solo`

`solo` stops everything else in its run, and stops every worker on the host from taking jobs,
whatever the task's own CPU use. The cost falls on every project that shares the host. It does not
promise a quiet host either: jobs already running finish, and other local runs carry on. Use it
only for a task that gives wrong answers beside other work, after you have seen it do so.

| The task | Declare |
| --- | --- |
| must not run beside others of its kind (one browser, one port, one device) | a lane with a limit of 1, such as `lanes: {browser: 1}` |
| uses many cores or much memory in its own processes | nothing: proof prices it by its recorded use |
| uses many cores or much memory through a service or simulator | `cores` and `memory-gb` on that provider |
| starts containers | `container-gb` |
| fails when the host is busy | fix what it waits for: an event, not a time |
| really measures elapsed time, or compares pictures that change under load | `solo`, for that task alone |

A lane limits one run. Two runs on a host, such as a worker and a push, can still overlap and both
use slot 0, so a fixed port or shared device needs its own lock. A provider names what it creates
after `PROOF_RUN_PID` as well as `PROOF_LANE_SLOT`.

Split a suite so that only the part that needs `solo` has it, and keep that part short. To move a
task off `solo`, change its lane, run it beside other work several times and compare its results.

## Generated declarations

Root `generate: {run, inputs, links?}` runs `run` through `sh -c` in a selection-only sandbox.
Root `delivered` files are not added to generator inputs or sandboxes.
`$PROOF_DECLARATIONS` names a new empty directory outside that sandbox. All nested `*.yaml`
files are read in sorted relative-path order as included declarations
(`inputs`, `tasks`, `unkeyed`, `super-only`, `delivered`). Other regular files are ignored;
output symlinks and zero YAML files fail. An intentionally empty output writes one YAML file
containing `tasks: {}`. Generated and committed includes combine, with
ordinary duplicate, exclusion and representative checks. Generated text has the same task-key meaning as
committed text; adding `generate` alone does not change task keys.

`inputs` uses the task input language, including named sets from the root and committed includes,
ordered patterns, imports-of, maestro and path projections.
`{generated: glob}` is refused, including through named sets. Every selected file is delivered
with its real contents. Ordered plain `!` negations remove paths from delivery and identity.
Selected files are hashed whole, including filenames, executable mode and package versions;
explicit projections also retain whole-byte generator identity.
Missing or unmatched inputs fail.
`links` has the same explicit checkout-path trust and escape checks as task links; installed tools
can be linked. As with tasks, absolute paths remain accessible. The environment contains `PATH`,
`HOME`, `TMPDIR` when present, plus `PROOF_DECLARATIONS`.

Tasks may declare `inputs: [{generated: 'nested/*.yaml'}]`, including through named input sets.
The glob matches relative YAML paths in this same cached output for the judged tree; no second
execution of the generator is needed. Each glob must match at least one file. The resolved union
is delivered once, with original relative names and exact text, in a separate directory outside
all sandbox checkout paths. `$PROOF_DECLARATIONS` names that directory for this task only;
tasks without the form do not receive it. The directory is removed after the task exits.

The sorted names and whole-file text enter the task key, including comments, formatting and
trailing newlines. There is no package-version or declaration-meaning normalization for these
bytes. Changes to unmatched output or generator sources that preserve matched text keep proof.
`why` reports `added generated file`, `removed generated file` and `changed generated file`
with relative paths.

The form requires root `generate`. It is refused in `generate.inputs`, even through nested
named sets: a generator cannot read its own output. Non-string or empty/whitespace globs,
extra mapping members and unmatched globs are declaration errors naming the task or `generate`.
`PROOF_DECLARATIONS` is reserved in task `env` and provider exports. For the generator it retains
its empty output-directory role; for requesting tasks it holds only their selected output files.

All declaration readers use generation: `plan`, `run`, `why`, `lint`, `doctor`, `stats`,
`record`, `flakes`, and `status --ref`. These commands can execute repository code.
`lint` and `run --staged` use the index's bytes even when unstaged edits differ. `status --ref`
runs the chosen ref's generator on its bytes in a temporary sandbox without checking it out.
No ignored declaration output is read from the checkout.

A dirty generator input is generated from working bytes and compared with committed output. Identical
filenames and text preserve ordinary dirty-input decisions for each task. Differing output is a
dirty declaration; `run` publishes no proof and `record red` contests nothing. When generated
output is unchanged, unrelated dirt permits publication.

Output is cached under `PROOF_STATE_DIR/generated` (or the normal state directory), keyed by the
expanded generator declaration and whole-file input identity. Unchanged identities reuse it across
refs; changed inputs or commands generate again. Cache entries are published atomically; concurrent cold
misses may both execute. The newest 1,000 entries are retained, compressed; before 0.75.0,
the newest 32, uncompressed, as `.json` files that newer versions neither read nor delete. Deleting the cache forces regeneration.
Failed runs, missing inputs and unparsable output exit 2 naming `proof.yaml generate` and a retained
local generator log under the state directory's `logs/<project>/generators/generate`. No cached or
committed fallback is used. Merged declaration errors also exit 2 and name the generator; cache hits
need no execution log. Generator logs never reach the stores.

`post` and `run --offer` also store the output, compressed, in the shared store and name it on
each job. A worker without that entry reads it before its first job at a commit and prints
`work: using the declarations its poster generated`. It still computes the identity itself, and
generates when the store has no matching entry. The store keeps each project's 32 most recently used.
Output must therefore not depend on the host that generates it.
Installed packages are not in the identity. A generator that imports from them shares whatever
the posting checkout has installed, and a worker no longer declines by generating something else.
List the lockfile in `generate.inputs`, and install from it before `post` or `run --offer`: a stale
install beside a new lockfile still generates from the old packages.

See the [runnable README example](../README.md). Test generator changes against expected task
selections. Proof cannot detect a generator bug that omits an input; shell and Dockerfile tracing
stay in the repository's generator.


## JavaScript and TypeScript import inputs

`{imports-of: entry}` selects the entry and its transitive runtime import closure.
Whole-statement type imports and exports (`import type` and `export type`), except
`import type X = require()` assignments, do not select their targets. Inline-only forms such as `import { type T } from './leaf'`
and `export { type T } from './leaf'` keep their target because some runtimes still
load the module. Default and namespace type forms
are also omitted. Import assignments such as `import type T = require('./x')` are
followed conservatively. A value, side-effect or dynamic
import keeps the target selected,
including mixed forms such as `import { type T, v }` and `export { type T, v }`.
Type-position `import('./x').T` is conservatively followed in both modes.

A task that type-checks its closure must use `{imports-of: entry, types: true}`.
This follows type-only edges transitively, including unresolved targets: a missing type
import makes that task undecidable and names the importing file and specifier. Without
that opt-in, a missing whole-statement type target leaves the task decidable; a missing inline-only
target makes it undecidable.
`types` must be literal `true` when present; false, null and other values are refused.
It is refused on `.py` entries, with or without `python-path`. Named input sets and
generator inputs accept the same forms.

For an entry at `test/math.test.ts`:

```yaml
version: 1
project: imports-example
tasks:
  runtime:
    run: bun test test/math.test.ts
    inputs: [{imports-of: test/math.test.ts}]
  types:
    run: bun run typecheck
    inputs: [{imports-of: test/math.test.ts, types: true}]
```

Run `proof plan --json` to inspect each task's key. The two modes keep independent
selections even when they share an entry. The `types` task assumes the repository's
`typecheck` script checks that entry.

When upgrading from 0.42.0, add `types: true` to type-checking imports-of inputs before
adopting the new default. Deploy the declaration and dependency upgrade together:
0.42.0 refuses the new field. Unchanged selected bytes keep their keys; narrowed
selections get new keys and normally run. The opt-in retains the old selection and
key meaning.

## Python import inputs

`{imports-of: entry.py, python-path: [src, tests]}` selects the entry and its transitive
tracked Python import closure, including parent package `__init__.py` files within
search roots and the entry directory. Omit `python-path` to search the entry directory.
The ordered, nonempty roots must be repo-relative directories; `.` means repository root.
Absolute paths, empty components, `..` and `.git` are refused. Other entry types reject
`python-path`. Input sets accept the same declaration.

Resolution searches each root in order for a regular package (`m/__init__.py`) before a
module (`m.py`). Namespace portions without an initializer keep searching later roots;
if no regular match exists, submodules can come from any namespace portion. Submodules
of a regular package stay within the winning package. `from p import n` also follows
`p.n` when it resolves; an ordinary attribute need not resolve as a module. Relative
imports start at the importing file's directory, with each additional leading dot
ascending one directory. Ascending above the repository is undecidable.

Unresolved absolute imports are ignored as external packages, unless their top-level
name matches a tracked Python module or package directory elsewhere. That case is
undecidable and reports the import, importing file and tracked path; correct the search
roots. An unresolved relative import is undecidable. Such tasks run with the reason
and cannot publish proof.

Literal absolute `importlib.import_module('m')`, `import_module('m')` and `__import__('m')`
calls follow the same resolution. Any `<expr>.import_module(...)` receiver is treated
the same way, including `loader.import_module('m')`, `obj.loader.import_module('m')`,
`factory().import_module('m')` and `loaders[0].import_module('m')`. A name written with a
backslash in a non-raw string, such as `'\x6d'`, is not decoded: it is undecidable like a
computed name.
Computed arguments and relative calls requiring package context are undecidable.
Call aliases are not inferred. Imports inside functions,
conditionals, parenthesized lists and backslash continuations are followed. Import-looking
text in strings, comments and docstrings is ignored.

Imports do not discover test framework configuration or fixtures. For example:

```yaml
tasks:
  test-widget:
    run: uv run pytest tests/test_widget.py
    inputs:
      - {imports-of: tests/test_widget.py, python-path: [src, tests]}
      - tests/conftest.py
      - tests/fixtures/**
      - pyproject.toml
      - uv.lock
```

Changing a reached `src/widget.py` selects `test-widget`; changing an unrelated module
preserves its key. Root spellings are not separately hashed: the resulting selected
files determine the key. Non-Python closure keys are unchanged.


## Post

```sh
proof post --set s
proof post --tasks a b --wait
```

Without a selector, `post` selects all declared tasks. `--set` and `--tasks` are alternatives;
explicit IDs retain declaration order and repeats collapse. `--wait` may precede or follow
the selector, as may `--fresh` and `--priority normal|background`. The default class is normal;
immediate is refused. Unknown tasks/sets and invalid options exit 2.

Post requires a shared store enabled for the project, a clean tree (including untracked files),
and HEAD contained in a remote-tracking branch. An ancestor is sufficient; no upstream is
inferred and post does not fetch or push. A missing, excluded or unreachable shared store exits
2 naming the cause, with no local fallback. Dirty/unpushed commits also exit 2 before posting.

A task may declare `platforms: [darwin, linux]`: a nonempty, nonrepeating list drawn from those
two names. It only controls worker eligibility. It adds nothing to the key, though selecting
the declaration file still keys its bytes. Local `run` eligibility is unchanged. Each selected
task without `platforms` prints `<task>: no platforms`; a proven platform task prints
`<task>: already PROVEN`. Other tasks use the same keys as `plan --json`. An unchanged red is named as REFUSED
and not posted without `--rerun-red <reason>`; eligible siblings still post, and the command
exits 1 for any refusal. If any eligible task has no key, post exits 2 naming its existing decision
reason before inserting any jobs.

New requests print `posted job <id>: <task> key <key>`. An existing open job prints
`already posted job <id>: <task> key <key>` and retains its original commit, price and poster.
It takes the new post's platforms unless a worker has claimed it. Open includes claimed jobs. At most one job is open per project/key/kind; ordinary
and fresh requests coexist. A terminal attempt permits another post when eligible. Posting never executes a task or provider.
Each invocation makes its eligible jobs visible together in one transaction.
For compatibility with 0.52 workers, each new job stores the ordinary core-budget price from
the committed declarations and shared history available at posting: the highest cores of the task's last ten greens (one
without history, minimum 0.1), plus each needed provider's declared `cores`, or the highest `start-cores` among those
providers when that is larger. History is not filtered to the commit.

`--fresh` selects platform tasks even when PROVEN, using the existing fresh decision path.
It also permits unchanged reds. Fresh jobs carry no posted rerun reason: the worker determines
`fresh: scheduled fresh run` if it meets a red when it executes. `--fresh` and `--rerun-red`
are incompatible in either order and exit 2 before inserts. Repeated `--fresh` is also invalid.
Fresh posters retain the ordinary clean/pushed/shared-store prerequisites. For example:

```sh
proof post --fresh --tasks a
proof post --fresh --wait
```

Fresh wait watches fresh job IDs, reports each outcome and host, and exits 0 only for all green.

`--rerun-red <reason>` uses run's reason validation: one nonblank line, at most 200 Unicode
code points. Invalid reasons exit 2 before inserts. For example:

```sh
proof post --rerun-red "retry after service recovery" --tasks a
```

The reason is stored on the job and supplied only to that task's ordinary eligibility and
result metadata. Reposting with a reason updates an unclaimed open job; a claimed job prints
`already claimed job <id>: <task>; rerun reason not applied` and exits 1 without changing it.

A red posted job, or an incomplete one with a retained task log, sends an encrypted tail. A job
blocked by a provider sends one line naming the provider and how it failed, then that provider's tail.
`post --wait` prints it directly under the finished line, without per-line indentation.
Every host registered in the shared store when the task fails can read it. When `run` or `post`
refuses a task for a red whose log is not on this machine, it prints the newest failed job's tail
under `log of the red from job <id> on <host>:`. A red from a run that posted no job has none. The limit is 200
lines and 65,536 UTF-8 bytes including `[log tail cut]` and its newline and any display
newline. An overlong line retains its suffix without splitting a UTF-8 character. Empty
captures print `[empty task log]`. Green jobs send no tail; ordinary run results and SQLite
never receive log text.

The first posting or `proof work` creates `job-logs/private.pem` in the state directory (mode 600,
parent mode 700) and registers its public key in the store. Later ones reuse it; losing it loses
access to earlier tails. A host registered after the failure gets `no log to show: this host was
not registered when the task failed; ...`. A job posted without a key still has no tail. Each tail has a fresh AES-256-GCM
secret and nonce, with its secret wrapped by RSA-3072 OAEP/SHA-256. Only ciphertext reaches
Postgres. Every posting of jobs, by `post` or an offered run, deletes tail payloads older than seven days by
database time and leaves the jobs. Local worker log retention is unchanged.

Legacy jobs without a key, no retained capture, expired tails and three lapsed leases with no worker result all print explicit no-log
reasons. Encryption does not sanitize output: a tail may carry sensitive test output to
anyone with access to a registered host's private key or displayed output, and anyone who can
write to the store can register a key for later failures.

Without `--wait`, successful posting exits 0. With it, post watches both newly posted and
found-open jobs. Each completion prints once as
`finished job <id>: <task> <green|red|incomplete> on <host>`. It exits 0 only when all watched
jobs are green, 1 for any red/incomplete. An empty watched set exits 0 immediately. Every
minute it prints `waiting: unclaimed <count> [<platforms>]; ...`, grouping by exact stored
platform list. A both-platform job counts once; claimed and completed jobs are excluded.
A worker's local setup declines are invisible to the poster: these jobs remain unclaimed
and `post --wait` keeps waiting. A live matching worker with room contributes no reason;
a worker without room contributes its usual capacity reason. Read the worker's stderr for
the setup failure and retained log path.
Each group names live same-project workers of its kind that support any listed platform
and are holding off, using the reason chosen on that worker's host. Parentheses contain
one worker's reason, including its semicolons; semicolons outside parentheses separate groups:

```text
waiting: unclaimed 1 [darwin]: worker-host (claimed 0.0 of 16 cores; measured busy 16.0 on 16 CPUs)
waiting: unclaimed 1 [linux]: no live worker takes [linux]
waiting: unclaimed 0
```

With room again, a matching worker contributes no reason. The registrations are read again
each minute; their reasons refresh within the worker's 20-second heartbeat. A group with
no live matching worker repeats `no live worker takes [<platforms>]` (or
`no live fresh worker takes [<platforms>]` for fresh jobs).
Missing watched rows or failed reads exit 2. SIGINT/SIGTERM exits 130/143 and leaves jobs
posted, available for another waiter. The third lapsed lease finishes a job `incomplete` on
its last claimant's host, so a waiter exits 1 even if no further worker starts. Voluntary
returns do not count as lapses. Job outcomes do not create result or proof records.

```sh
proof status --ref HEAD
```

This remains the way to read proof state. Store write access is execution authority: whoever
can write jobs can have workers run a repository's commands at a commit. Workers execute these requests through `proof work`.


`post` prints `no live worker takes [linux]` once per distinct unsupported stored platform
list, including reposts, before waiting. Any live same-project worker of the requested kind on a listed platform
suppresses it, even if busy. Fresh posts print `no live fresh worker takes [linux]`. Lost and foreign-project workers do not. This is advisory: jobs
stay posted and exit status is unchanged. Registry read failures remain operational errors.

## Work

For a by-hand run, first post in the poster checkout with the shared store configured:

```sh
proof post
```

Then run in a worker-owned checkout of the project using that store:

```sh
proof work --once
```

`work` takes ordinary jobs only; `work --fresh` takes fresh jobs only. `--fresh` and `--once`
may appear in either order, once each. Each job's posted class controls admission on this
host; `work` takes no priority flag. To post background jobs, then drain them in the worker
checkout:

```sh
proof post --priority background
proof work --once
```

To drain fresh jobs after posting them:

```sh
proof work --fresh --once
```

Use two dedicated clones to serve both kinds on one host, one with `work`, one with
`work --fresh`. Give them and other local runs the same `PROOF_STATE_DIR` so admission turns
share one core budget. Older workers cannot claim fresh jobs. No queue preference rule is used.

Work registers before claiming, including while waiting idle. Capacity is `PROOF_CPUS` or
the host default. The installed proof package supplies the version. Every 20-second renewal
tick samples the host core ledger in the worker's state directory and refreshes registration,
including when no claims are held. Handled signals and clean exit remove registration.

`proof doctor` prints `Proof: <version>`, the version this checkout runs. When a live worker of
any project in the store runs a newer one, it adds `; a live worker in this store runs <version>`:
the pin here is behind a release already at work. The exit status does not change.

Run `proof doctor` in the project to list each worker's host, project, platform, job kind, capacity,
sampled claimed cores, proof version, live/lost status and last seen store time. A worker
holding off appends `; no room: claimed <c> of <C> cores; measured busy <b> on <C> CPUs`; once it has
room again, the next heartbeat clears that suffix. The worker chooses this text using its
own measured idle share and CPU count; doctor does not evaluate it. Claimed cores
include other local runs sharing that state directory and may lag by one tick. The tick runs in a
thread of its own, so planning a commit cannot delay it; claims are still renewed by the worker
itself, so a stuck worker loses its jobs even while it shows live. A worker is
lost at 90 seconds since last seen by store time; its row remains visible until replaced or
removed. Each host/project/kind has one logical row, so stopping a same-kind sibling removes it
until the survivor's next tick. Stopping one kind preserves the other registration.
Releases before registration register nothing and still execute jobs. v0.60.2 workers
register without a reason and read as having room; their posters continue to work against
the migrated store. Doctor's local
SQLite diagnostics are unchanged when no shared store is configured.

The checkout must be clean, including staged and untracked files. At each job's completion,
work checks for changed files. The first change prints one stderr line per worker process naming
its commit, paths, the completed job, still-running jobs and their declared providers as possible
causes. It does not identify a proven culprit or restore files. The next checkout of a different
commit, or the next start, still refuses with `work requires a clean tree`. A tree already
changed before a run's first job is reported as the work of `worker.setup` or an earlier
provider stop, not of those jobs. A change made by the last provider stop before a checkout or
start is refused there without this line. Missing, excluded or
unreachable sharing refuses startup with exit 2 before claiming. Work lists all open jobs
scoped to the project, kind and this host's declared platform. Listing assigns no token.
Selection prefers normal jobs over background. The first background job in this worker's
eligible listing ranks as normal after ten minutes since the later of its posting and the
project's latest retained background start, across commits and hosts, completions included.
Released or lapsed claims cease to count as starts. All other background jobs keep yielding;
without normal contention they start as fast as room allows. Within the preferred class
it first chooses the oldest commit with a fitting own job, then the oldest commit with any
fitting job, otherwise the oldest commit, breaking posting-time ties by numeric job ID. A commit's age comes from its
oldest eligible job in the preferred class; its full eligible list shares providers.

A job is own when no live worker of the same project and kind on another platform can run
it. A registration is live for 90 seconds; ordinary and fresh kinds are independent. Peer
capacity and `no_room` do not affect this classification. Within the selected commit,
admission tries own jobs before shared jobs of the same class, while pending solos retain
precedence. If own work cannot start, shared work that fits can start. Age, background
trickle and class precedence still apply. Prices are unchanged; Macs may take shared work.
A running commit keeps its checkout even when another commit has own work.

Posted core, peak-memory and container needs guide placement using the resource owners'
pruned snapshots, including measured CPU use. NULL dimensions are unconstrained. An empty core ledger
admits one oversized task; oversized container demand clamps to the existing limit and waits
for exclusive capacity. Published `no_room` is diagnostic only. See the
[posted needs definition](store.md#shared-job-registry) for the stored memory figures and accepting-host calculation.
After preparation each task checks room for its running price and the highest `start-cores`
it would trigger, records that larger price and its solo turn in one ledger transaction, then claims its own job under the
project lock. A ready provider avoids the startup threshold only in an available slot the
job can take. Offering runs apply the same check to their own shared claims. Capacity uses `PROOF_CPUS` or the
ordinary host default; posted estimates never size the actual reservation.

Only a job ranking as normal and posted over ten minutes ago wins oldest-first ahead of fit.
Its selecting worker takes nothing else until it starts, is no longer open, or loses its normal
ranking after another background start. An idle worker gives retained container memory back when
container admission refuses its job; the reservation remains until provider stops finish. Any
other refusal keeps the memory and the run's place in line, and the worker uses the container
owner's waiting line. The empty-ledger and oversized-container rules allow the job alone.
This reserves the next available turn with room, not a wall-clock start deadline. Several hosts
may each start one background job at the same time. A local background run's waiter promotion
continues independently of this posted-job rule.

Jobs waiting for room stay open for another worker. When a short task finishes, freed cores
can start another without waiting for a long sibling. If another worker takes a listed job
before reservation, a batched eligibility refresh drops it without reserving room or
losing the worker's waiter turn. This read runs at most every 250 ms, with a fresh first pass.
A takeover after that read is still resolved by the atomic claim: work returns its cores and
drops it without a task, provider, result or exit-code change. Once a run cannot reach the shared store it claims no more jobs, because
their results could not be published; if a claim met the outage, it prints
`claim unavailable; this run claims no more jobs: <message>`. Running jobs finish, and work lists
the remaining jobs again with a new connection. During an unlaned provider's startup, only the job that initiated it is
held; other dependents stay open until startup settles. This includes laned tasks needing an
unlaned provider. Providers start only for held jobs.

One checkout serves one commit. Running jobs or provider startup keep that checkout. With
nothing running and no listed job fitting current execution needs, the worker reconsiders
open jobs every 250 ms. If selection still chooses this commit, the run retains its turn and
holding diagnostic. Admission can also end an idle run to return provider memory when container
admission refuses it, including with old-job intent. Provider stops finish before the
reservation is released. Any other refusal, or a waiter holding no container memory, keeps its
place. If selection chooses another commit, pending jobs stay open and providers stop before
the switch. An old-job intent otherwise keeps waiting instead of yielding. A draining worker never
lists again after giving its list back and exits after held work finishes.

Jobs from a later `post` do not join a running list's provider lifetime. One `post` publishes
all its jobs in one transaction, so a waiting worker lists all of them or none. Each completed
job is finished or returned immediately while siblings continue.
Every claimed job has its own identity. Work renews held claims every 20 seconds during
execution, provider teardown and reporting. After 90 seconds without renewal, a claim is open
again to another worker. The third lapse finishes the job `incomplete`, naming the last claimant's host;
voluntary returns do not count. Renewal uses store time. A failed renewal, whatever
the error, is reported once per outage and retried on the next tick while retaining the claim.

Work fetches the posted SHA from configured remotes in Git order until one supplies it,
checks it out detached without force, and leaves HEAD there. Fetch or checkout failure is
an operational error. Dirt before a subsequent checkout also refuses it. It reloads the
committed declarations and resets dimension evaluations once per commit. Further runs of
the prepared commit reuse its checkout and declarations without another fetch or setup
entry; dirt is still refused before execution. Unavailable or
mismatching keys are named and returned without task/provider execution; execution checks
the posted key again after provider startup. Returned jobs are excluded for this invocation.

At startup, work reads only the root file for the project and worker declaration; it
runs no generator or setup at startup. After checkout it validates that commit's project and
prepares the checkout before reading includes or generated declarations. Configure only in
the root `proof.yaml`:

```yaml
worker:
  setup: bun install --frozen-lockfile
  inputs: [package.json, bun.lock]
```

Setup runs in the checkout with the worker's environment. Its identity includes the command,
the ordered pattern list and sorted selected tracked paths, modes and blob contents. Inputs
must be a nonempty list of plain patterns and `!` negations. Projections and `$set` references
are refused, as are any unmatched patterns or an empty final selection. `lint` validates the
staged declaration through the same reader without executing setup.

Only the latest successful identity is stored in the checkout's own Git directory, including
for linked worktrees. Sharing `PROOF_STATE_DIR` never prepares a different checkout. Commits
with the same identity skip setup; returning to an earlier identity after another preparation
runs it again. Changes to ignored/unselected bytes do not change the identity. Setup outputs
such as `node_modules` must stay ignored; checkout never cleans them. With no `worker`, no
setup runs and the checkout must already supply its linked dependencies.

For example, `setup: 'mkdir -p .prepared; cat dependency > .prepared/value; echo setup >> .prepared/count'`
with `inputs: [dependency]` copies tracked dependency bytes before a generator can link
`.prepared`. Repeated `proof work --once` invocations keep one count line until those bytes
or the worker declaration change; ignore `.prepared/` in Git.

Setup uses generator logging under `logs/<project>/generators/worker-setup` in the state
directory. Success deletes the log. A setup command failure retains combined stdout/stderr
and prints one stderr line naming the commit, retry delay, exit code and log path:
`work: declined commit <sha> for 10 minutes: worker setup exit 1; log: <path>`. Unless the worker itself
is stopping, this includes a setup child killed by a signal. The worker declines all listed
job IDs for that commit locally for ten minutes and goes on to other commits. Those jobs stay open
and unclaimed without a result; no generator, provider or task runs for that attempt.
Declines are local: another worker can take those jobs immediately. An idle worker stays
registered even when it declined every job. Ten minutes after each failure, those same IDs
become eligible again in this process, subject to polling and capacity. A setup that keeps failing
runs once per ten minutes for those IDs, retaining a log and printing the delay each time. The timer
does not keep a `--once` worker alive. Key declines last for the process. A new worker process can
retry setup sooner. A newly posted ID for the same commit is eligible immediately; reposting an
already-open identity reuses its ID and waits for expiry. Operational errors, including log errors,
still exit 2. Restart workers running older releases to use this retry rule.
The previous success record is removed before an attempt, because a failed command may have
partially replaced dependencies. Only successful execution and log finalization publish a
new record atomically. The next eligible attempt retries, including when returning to the old identity.
Malformed or unreadable records fail loudly rather than skipping preparation.

A worker runs the proof version it was started with. At startup it checks whether this
checkout's `node_modules/@pi-innovations/proof` resolves to its running package, or the
checkout itself is the running proof source root. In either case,
after preparation it reads that package version again through the checkout path. A changed
version exits 2 naming both versions and telling the operator to start the worker again,
before reading declarations or running any generator, provider or task. Jobs stay open
without a lease lapse or result. Successful preparation is already recorded: restart through
the checkout's install to claim those jobs, skip setup and run the new version.
A worker started from a global install or a separate source checkout makes no comparison,
because restarting that executable would keep its version. `proof host` restarts the
worker through its current checkout executable on exit. A pin older than this check restarts into a worker without it.

The ordinary run path owns sandboxes, host core budget, lanes, providers, logs and result
publication. It executes only the posted task IDs. For ordinary jobs, ordinary eligibility applies: a newly
PROVEN job finishes green naming its proving host; an unchanged red finishes red without
execution unless its posted job carries a rerun reason. Each task supplies its own result; an aggregate run failure does not turn green
siblings red. Green requires confirmation of an uncontested shared proof of the posted key.
A stored green without a published proof, or any unshared/uncertain result, returns its job.
A fresh worker uses the run path's existing fresh mode for its whole run: PROVEN keys execute,
unchanged reds execute with the fixed fresh reason, and each job finishes from that run's own
outcome on its worker host. A red uses super publication, deletes an existing proof and records
a super contradiction. Another host proving the key during execution does not finish the job.
Shared red and incomplete results finish with this host's name. Failed release retries on
a reopened store within a thirty-second recovery window, then exits 2 naming held jobs if still unavailable.

When another worker takes over, work prints a stderr line naming the job and saying
`another worker took it over; its result stays an ordinary result` (or `a fresh result`
for a fresh worker). It announces no finish
or return for that claim. The late result follows its run's publication semantics, and only the current
claim can finish the job. A takeover does not count toward the worker's exit status; it keeps
working. Other SQL and transport failures remain operational errors.

`--once` exits after no job it can take remains: 0 when all outcomes are green (including
an empty queue, only key declines or takeovers), 1 for setup declines, non-green or
unconfirmed outcomes, 2 for
operational failures. An empty queue exits at once: post before `work --once` for a by-hand
run. A room-blocked job remains eligible: `--once` waits and retries until
there is room. Without it, work polls for more jobs. Finished jobs print
`finished job <id>: <task> <outcome> on <host>`; returned jobs stay open for another worker.


SIGINT, SIGTERM and SIGHUP stop the claim loop and exit 130, 143 and 129 respectively.
Active execution uses ordinary run cancellation and provider teardown before work releases
unfinished claims. An idle worker prints `work: waiting for jobs` once per idle period.
A room-blocked worker uses the ordinary budget diagnostic, for example
`core budget: holding a; price 1.0 cores; claimed 1.0 of 1 cores`.
It follows ordinary admission turns and diagnostic throttling, including repeating each
minute with current claimed cores during a long hold.


### Keeping a host's workers running

Run `proof host` from any directory, using an install no worker checks out. Add a project's
worker with that install, supplying its repository URL and an absolute clone path:

```sh
proof host add new "$REPO_URL" "$CLONE_PATH" --tools scripts/worker-tools --fresh --env TOKEN --env EMPTY=
```

Omit `--fresh` for an ordinary worker and `--tools` when the project needs no tools script.
`--branch <name>` clones that branch when the default one lacks the tools script or `worker.setup`;
it applies until the worker is added; after that, jobs check out their own commits.
`--env TOKEN` takes TOKEN from the command's environment, keeping its value out of the command
line; an unset variable fails. `--env EMPTY=` supplies an empty string. These values are saved
in `host.yaml` (mode 600) and used for tools, setup and the worker. On Ubuntu 24.04,
[linux-host](machines.md) supplies keys and system packages. Otherwise supply them yourself;
git uses your existing git and ssh settings. `linux-host` also supplies the store login and optional
tunnel; for a by-hand `host add`, supply store connectivity yourself. To finish jobs and revoke a
machine's access, use `scripts/linux-host.ts remove <name> [--gone]`; see [machine removal](machines.md#removing-a-machine).

`host add` clones, runs the named tools script in the clone, runs the project's declared
`worker.setup` from `proof.yaml`, checks for installed proof, updates the store's project list,
and appends the host entry last. Declare `worker.setup` to install proof at
`node_modules/.bin/proof`. Proof's own source checkout uses its source CLI.
The tools script runs every time it is named, so it must be safe to run again. Retry the same
command to finish missing steps, including an interrupted clone; `<absolute-path>.proof-add` is
reserved for its temporary clone. Setup reuses its success record. Existing paths must be checkout
roots with the exact requested origin URL. A used worker name with a different path, `fresh` or
`env` fails; edit an existing entry by hand to change its options.

The command adds the declared project name to the store file beside `host.yaml` when that file
already lists projects, and announces the addition. It leaves missing files and URL-only store
files untouched, regardless of `PROOF_STORE`. Existing host bytes and comments are preserved.
Only an indented `workers` block can be appended to: JSON and flow maps stay unchanged, with an
entry printed to add by hand. Env values are never printed; fill those named values locally.
A missing host file is created at `$XDG_CONFIG_HOME/proof/host.yaml`, or
`$HOME/.config/proof/host.yaml` when XDG_CONFIG_HOME is unset or empty.

A running host reads entries only at startup. After adding one, run `proof host --drain`:
it finishes jobs and exits, so its service manager starts it with the new file. Adding does not
signal any worker. The running host neither clones nor installs, fetches or follows branches.
Each worker checks out the posted commit and runs its declared setup.

The host file beside the store file has this shape:

```yaml
workers:
  project:
    path: /srv/project
    env:
      PATH: /opt/bun/bin:/usr/bin:/bin
      TOKEN: ''
```

`workers` maps names to `{path, fresh?, quiet?, env?}`. `fresh: true` runs `proof work --fresh`,
so a clone that takes fresh jobs is a second entry with its own path. Paths are absolute git checkout roots (linked
worktrees work). Env maps names to strings, including empty strings, added to the
host's own environment; PATH is inherited unless overridden. `PROOF_HOST_PID` is
reserved for the host. `quiet: ['06:15-08:15']` lists daily windows, in the host's local time, in
which that worker is stopped; one may cross midnight. A busy worker returns its jobs unfinished
when a window starts, and the host starts it again within five seconds of the end.
A missing or malformed file, duplicate keys, unknown fields
and invalid entries fail with entry context and exit 2 before any worker starts. A clone that is not
a checkout root, lacks its installed proof or has a nonempty `.env` holds back only its own worker,
which says so and tries again at least every 30 seconds. Only `.env` metadata is inspected, never its content.

Each child runs `node_modules/.bin/proof work` in its clone, with `--fresh` when asked. Proof's own clone uses
`bun --no-env-file src/cli.ts`, even when its development dependencies contain a different
proof executable. Every stdout/stderr line carries `[name]`, including a final line
without a newline. Each exit reports the name and code or signal and restarts only that
worker, resolving its executable again. A worker running less than 30 seconds waits
1, 2, 4, 8, 16, then 30 seconds between restarts, capped at 30. A run lasting at least
30 seconds resets that count and restarts immediately. The delay is printed.

SIGINT/SIGTERM to the host sends SIGTERM once to every live child, cancels restart
waits and waits for all workers to return jobs and stop. The host exits 130/143 for
the first signal; another signal still waits. Stop a foreground host with SIGTERM: Ctrl-C also
reaches its workers directly, and a busy worker kills its tasks on a second signal. From 0.57.0, hosted workers check parent
loss every second and stop as on SIGTERM after an outright host kill. Older pinned
workers do not notice host death; service-manager process cleanup remains useful.
Workers started without a host do not poll. The host marker is removed before setup,
generation, providers or tasks run.

### Draining workers

```
proof host --drain [<worker>...]   finish running jobs, then start again
proof host --stop [<worker>...]    finish running jobs, then stay stopped
proof host --start [<worker>...]   start stopped workers
```

Run these on the machine whose host you mean, as the same user. A draining worker claims
nothing more, finishes the jobs it holds and exits; the command waits for that, however long the
longest job takes. With no names, `--drain` drains every worker and the host itself exits 0, so its
service manager starts it on updated code. `--stop` lasts until `--start` or a host restart.

The host listens on a loopback port, recorded with its token in `host-control.json` in the state
directory (mode 600). A worker started without a host drains on SIGUSR2; SIGTERM still returns
its jobs unfinished.

Service managers keep the host running; the host keeps workers running. Adjust all
absolute paths, HOME and PATH below for the machine. The host install must be separate
from the worker checkouts, so their installs and checkouts cannot replace its files.
Use `--no-env-file` so the host does not inherit a working directory's `.env`.
These are examples to install and enable yourself; `proof host` installs no service.

launchd: save as `~/Library/LaunchAgents/dev.proof.host.plist`:

```xml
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
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>/Users/worker/proof-host.log</string>
  <key>StandardErrorPath</key><string>/Users/worker/proof-host.err</string>
</dict></plist>
```

systemd: save as `~/.config/systemd/user/proof-host.service`:

```ini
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
```

`KillMode=mixed` lets the host forward SIGTERM and wait for worker cleanup;
`TimeoutStopSec=infinity` leaves that wait to proof. launchd kills a job 20 seconds after
SIGTERM unless `ExitTimeOut` gives it longer; 0 would let one stop block a shutdown.
Without `ProcessType` Interactive, launchd runs the workers at a lower priority than anything
started from a terminal, and on a busy Mac their tests time out. Enable user lingering if this
Linux user service must survive logout. Logs go to the journal (systemd) or the
explicit output paths (launchd).

When a worker's clone retires, stop its worker and run the project's own teardown there
before deleting it: a container the project keeps per checkout otherwise outlives the clone.
