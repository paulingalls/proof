# Changelog

## 0.83.3

- Retained task logs and posted log tails now name a timeout or memory cap kill before host load,
  so the cause is visible away from the worker. Result wording and cancellation are unchanged.

## 0.83.2

- Linux task peaks and `max-gb` count proportional resident and swapped memory, splitting shared pages
  among mapping processes. Only task members read `smaps_rollup`; unavailable or unusable rollups fall
  back to resident plus swapped bytes. macOS physical footprint accounting is unchanged.
- Linux admission prices fall as older, higher green peaks age out of the last ten results.

## 0.83.1

- `scripts/linux-host.ts add` made clones and tools that only the `proof` user could read, so a container
  running as another user failed on files mounted from them ("Permission denied"). New ones are readable.
  On a machine set up by 0.83.0, run once as `proof`:
  `chmod -R go+rX ~/workers ~/proof-host ~/tools`, and rebuild images made from those files.

## 0.83.0

- `proof host add <worker> <repo-url> <absolute-path>` puts one project's worker on this machine: it
  clones (`--branch` picks the branch), runs an optional tools script and the project's `worker.setup`,
  adds the project to the store's project list and the worker to `host.yaml`. An interrupted add
  continues when repeated.
  A running host reads the new entry after `proof host --drain`.
- `scripts/linux-host.ts add <name>` turns a clean Ubuntu 24.04 machine, reached over SSH as root, into a
  host with its workers: Docker, Bun, an SSH-only firewall that also covers ports containers publish, a
  service, read-only deploy keys, and its own restricted store login. `store: tunnel` reaches a store
  that listens only on this Mac. `remove <name>` finishes running jobs and revokes the access.
  See `docs/machines.md`.
- `examples/digitalocean/create-host.ts` creates a droplet after showing its price and asking, then runs
  the same command.
- `docs/store.md`: the grants for `proof_client` no longer name two tables that are gone.
- Nothing changes for existing hosts, and the store needs no schema change.

## 0.82.2

- Workers prefer fitting jobs no live worker of the same project and kind on another
  platform can run, both when choosing a commit and admitting jobs within it. Shared work
  still starts when own work cannot fit. Ten-minute intent, background trickle, classes and
  pending solos keep precedence. Running commits are not interrupted; Macs may still take
  shared work, prices are unchanged, and older workers keep their existing choice.

## 0.82.1

- `young claims` now means only the unseen part of each claim: its price times
  `max(0, 1 - age / ten seconds)`. New claims count in full; expired claims add zero beside
  measured CPU. The fixed window, total claimed cores and other admission rules stay the same.
  A task that starts idle and then bursts can be under-counted for the rest of its window,
  allowing a short overload. Older versions sharing the ledger keep their own calculation.

## 0.82.0

- `proof stats` and `stats --json` report idle-while-waiting minutes per host for `reserved`,
  `busy`, `memory`, `containers`, `line`, `unexplained` and `solo`. Reasons are judged from the
  ledger at the later beat for jobs eligible at both beats, and only when that interval had at
  least 40% CPU free. Counts overlap; older rows without reasons are left out. Solo projects and
  start room are not reported. JSON adds `reasons` and `reasonMinutes`.
- A worker's first beat, and its first after a failed write, now writes a null idle verdict.
  Merging null preserves an existing verdict. `judgedMinutes` and `judgedWaitingMinutes` exclude
  these unjudged readings. The nullable additive column keeps older workers compatible.

## 0.81.3

- `plan --json` and `status --json` rows include `run`, the declared command string,
  regardless of state. Status reads the requested ref's declarations.

## 0.81.2

- No change to proof itself. In this repository, an edit to `src/plan.ts` or `src/record.ts` reruns the
  slow tests that check it, 9 and 3, instead of every slow test that calls the command, 48 and 36.

## 0.81.1

- `plan --json` and `status --json` rows include declared `platforms` in declared order,
  regardless of state, and omit the field when undeclared. Status reads the requested ref's
  declarations.

## 0.81.0

- **A `proof.yaml` setting `logs:` now fails as an unknown field; `stats --json` no longer
  has `held` on task rows or top-level `saved`.** Every task now sends ordinary failure tails.
- Removed held and saved figures from `proof stats`, and stopped creating or writing skip records.
  Existing `skips` tables and their rows stay untouched.
- Removed `proof check` from the product. Proof's key-selection oracle lives in test support.

## 0.80.7

- Internal cleanup, 30 `src` lines fewer. A core budget ledger made by a proof older than 0.78 is no
  longer upgraded: the run fails by file, and deleting `core-budget.db` while no run is active fixes it.

## 0.80.6

- A task whose provider is still stopping waits without holding cores, a job slot or a lane slot, and
  starts the provider again once the stop has ended. Before, it held them through the stop, and ready
  tasks waited behind it.

## 0.80.5

- A run that cannot clear its rows from the core budget's ledger, because the file stays locked for
  about a minute, now ends with exit 2 and names the file. Before, a worker carried on, and its solo
  turn could keep every worker on the host from taking jobs until it restarted.
- A worker or offering run retries a failed claim renewal whatever the error. Before, any error but an
  unreachable store stopped renewals while the tasks ran on, so another worker could take the jobs.

## 0.80.4

- Removed the note about workers older than 0.76.0. Import assignments such as
  `import type X = require()` are now followed conservatively; sha256 repositories are refused.
  Env and dimension names may contain colons, and some error wordings changed.

## 0.80.3

- A run reserves container memory for what it has up, not for every task it has left. So a long run
  no longer waits for an empty host before its first container, and short runs fit beside it.
- A run that needs more while others wait first finishes the tasks that fit. Then it stops its
  providers that declare `container-gb`, gives their memory back and joins the line. **A provider can
  now start more than once in a run**, so its start must work again after its own stop.
- `container memory: holding` lines now ask for what the next task needs, not the run's total.

## 0.80.2

- Retained logs and their artifacts older than two days are deleted on the next failure
  or incomplete log retained in that project. The newest-ten limit per label still applies.

## 0.80.1

- `proof stats --json` gives each task `cpu`: for each platform, how many attempts in the window have
  a CPU reading and their total CPU seconds, red and incomplete ones included. It is `null` when
  there are none. Use it to size what a test costs: `cores` is a peak, chosen so that a price never
  overloads a host, so runs times median times `cores` overstates. It leaves out containers,
  simulators, emulators and provider starts. Readings are complete from 2026-12-28.

## 0.80.0

- A task that must start a provider now claims once, before the start: the larger of its own cores
  and the highest `start-cores` among the providers it must start. When the last start ends the
  claim falls to the task's own cores. It no longer gives its cores back and queues again.
  While a task waits, for room or for a start another task is making, it holds nothing.
- `start-cores: 0` is new, for a start that only waits, such as one that takes a turn on a phone.
  Proof starts it before the task claims anything. It cannot be combined with `container-gb`.
  **Add it to any provider whose start waits for another run**: without it, that wait now holds
  the task's cores.
- A provider's start is killed after 45 minutes, and its stop after five. `start-timeout: <seconds>`
  on the provider changes the start's limit. Time a start spends waiting inside its command counts.
- A start that no task here needs any more, because another host took the job, is ended at once and
  its provider stopped. Before, its stop could run first and leave behind what the start then took.
- A task's `timeout` and `max-gb` still apply after the run is interrupted.
- On Linux, declared containers are now reserved in the container ledger, as on a Mac, within three
  eighths of the host's memory (6 GB on 16). `PROOF_CONTAINER_GB` still overrides it. A task's own
  `container-gb` no longer adds to its process memory there.
- Older versions refuse a `proof.yaml` that uses `start-cores: 0` or `start-timeout`: move every
  clone and worker of a project to 0.80.0 before adding them.
- On a Linux host, versions before 0.80.0 do not count containers without `PROOF_CONTAINER_GB`.
  Until every project there is on 0.80.0, their containers are missing from the limit.

## 0.79.21

- Nothing changes for projects. proof's own test databases, and their volumes, are removed by the
  next test when the test that made them died.

## 0.79.20

- `proof why` explains unreadable historical declarations and exits 0 without version-pin advice.

## 0.79.19

- `proof host --drain` and `--stop` no longer refuse workers older than 0.71.0. The signal
  ends such a worker with its jobs unfinished; every project's workers are newer.
- Since 0.79.6, when a project declares `generate`, a failed write of proof's own generate
  statistics ends every command that loads declarations: lint, plan, run, status, post,
  record, stats, why, flakes, check, work and doctor.

## 0.79.18

- A worker that finds changed files at job completion reports the commit, paths, completed job,
  still-running jobs and their declared providers once. A tree already changed before the first job
  is put down to worker setup or an earlier provider stop. These are possible causes; the worker
  leaves files intact and still refuses the next checkout or start with a dirty tree.

## 0.79.17

- Failed worker setup holds the listed job IDs aside locally for ten minutes from each failure,
  then makes them eligible again in the same worker. The failure line names the delay and
  retained log. Other commits keep running during the holdoff; key declines still last for
  the worker process. Restart workers running older releases to use this retry rule.

## 0.79.16

- A run whose memory sampler fails now ends with that error. A task waiting for a job slot or for
  cores at that moment was never woken, so the run hung until it was killed.
- A run also ends when the core ledger fails, for example on a full disk, while its only task
  waits for cores. Before, it slept without printing the error.

## 0.79.15

- Each provider stop checks current local demand before marking the provider stopped. A job
  returned during another provider’s stop keeps its provider until it finishes.
- Dispatch failures, including a failed solo-ledger write, abort and drain running tasks before
  provider teardown. Aborted tasks keep incomplete history without publishing a red or proof.

## 0.79.14

- A failed worker setup declines that commit's listed jobs locally and keeps the worker
  available for other commits. Jobs stay open for another worker; restart to retry declined
  IDs. The diagnostic names the commit, exit code and retained log; `work --once` exits 1
  after a setup decline. Restart workers on this release to use the rule.

## 0.79.13

- A provider restarts only after its previous stop ends. Remote demand changes keep
  independent tasks admitting during a stop, and the run waits for every stop before finishing.

## 0.79.12

- Provider stops overlap again, so an offering run keeps starting ready tasks and retains its
  place in the core line during another task’s stop. Container memory stays reserved until all
  overlapping stops finish, then returns for every task completed meanwhile.

## 0.79.11

- Posted background jobs yield between starts: only a worker's oldest eligible background job
  ranks as normal after ten minutes since both posting and the project's last retained
  background start. Completed starts count. Other background jobs keep yielding and cannot
  keep a host by age; a later start also releases an existing wait for that host. Without
  normal contention background jobs still start as fast as room permits. Restart workers
  on this release to use the rule; several hosts may still each start one at the same time.

## 0.79.10

- Linux processes exiting with process group `-1` no longer abort a run during memory sampling.
  Other malformed process stats still fail loudly.
- When proof aborts a run because of its own failure, incomplete task lines and retained logs
  include the cause.

## 0.79.9

- An idle worker gives retained container memory back only when container admission refuses its
  job. Any other refusal keeps the memory and its run's place in line.
- Container memory remains reserved until provider stops finish, including when a worker
  drops jobs or task completions overlap.

## 0.79.8

- Task durations use the median of the last ten timed greens by finish time, or all when fewer,
  so stats, skip savings, plan estimates, admission and posted jobs follow changed tasks.
  `stats --since` still leaves this duration window unchanged.

## 0.79.7

- An idle worker gives back retained provider container memory when its selected job cannot
  start, including a job older than ten minutes. Such a job can now start without restarting
  the worker. Giving memory back may cost the worker its core turn once; a waiter holding no
  container memory keeps its place.

## 0.79.6

- A failed write of proof's own generate statistics or generator log now ends the command with the file-system error; a new store no longer has `dimension_values`.

## 0.79.5

- Nothing changes for a project using proof. In this repository, a slow test now reruns when a
  command it runs changes, read from the test's own text; `run` stays listed by hand.

## 0.79.4

- Takes back 0.79.3's admission rules, so admission is as in 0.79.2. With a provider declaring
  `start-cores`, a 0.79.3 worker could start nothing, even on an empty host: the job held for start
  room kept the others out, while the job the worker had kept the host for was the only one it
  could take. Do not use 0.79.3 with `start-cores`; restarting a stuck worker frees it.
- As before 0.79.3, small jobs can still pass a shared job that waits only for start room.

## 0.79.3

- Workers and offered runs give a shared job room to start after it has waited 10 seconds from
  its first budget refusal, when only startup cores are short. Siblings may pass before then;
  afterward only siblings whose providers are all up or that are already proven pass. A job
  short of running cores or memory does not hold siblings. The job stays unclaimed for other
  hosts, and siblings resume once it is taken or starts.
- In every run, the cores of a provider start still to come are kept free from the moment its task
  is admitted, and the task's own cores from the end of the start until it asks for them. Tasks
  that fit beside them run. Before, others could take that room while inputs were being hashed.
- A task goes ahead of a waiting start only if its provider is up in the lane slot the task
  would take. Any slot's instance counted before.
- Tasks held for a start are considered again every 100 ms. Before, they waited for another
  event, such as a task ending, even after the start had its room.

## 0.79.2

- Idle while waiting is judged within each beat: 40% or more CPU free and the same eligible,
  unclaimed job at both interval endpoints. Host-minutes OR those verdicts, so a quiet CPU
  reading and a later waiting job cannot manufacture an idle minute. A claim and return
  between beats remains invisible to these snapshots.
- `stats` uses judged minutes and judged waiting minutes for idle shares; readings
  from 0.79.0 and 0.79.1 remain in busy, queue, waiting and coverage figures but leave both idle denominators out.
  Existing stores gain the nullable verdict column automatically; older workers keep beating,
  and an upgraded beat can supply a verdict for a minute first written by either.

## 0.79.1

- Workers and offered runs leave shared jobs unclaimed until the host has room for their
  running price and the highest `start-cores` of providers they would start. A ready provider
  in an available lane slot needs only the running price; a busy slot cannot be reused.
  An empty host still admits oversized work. This admission check does not reserve startup
  cores across the store claim; provider startup still acquires its own budget claim.

## 0.79.0

- Worker beats record all-process CPU use averaged over the interval since the previous beat,
  host CPU count, eligible waiting work and unclaimed queue depth. One host-minute keeps the
  first CPU and depth reading across projects and worker kinds; eligible waiting merges by OR.
  Existing stores upgrade automatically and older workers keep registering without readings.
- `stats` reports each host's average busy cores, idle-while-waiting minutes at 40% or more free
  CPU, both covered and waiting denominators, and reading coverage. Queue median, p90 and
  sampled peak use one reading per covered minute across hosts. Missing minutes are excluded;
  offline or absent telemetry is unavailable. Readings expire after 30 days when jobs are posted.
  These are beat samples, not complete queue history, process attribution or reasons for holds.
- `stats` drops its current RUN estimate and planning walk; `plan` retains its estimate.

## 0.78.1

- No change in behaviour. The test of log-tail expiry now uses an offered run, and `docs/store.md`
  says tails expire when jobs are posted.

## 0.78.0

- Normal and background admission counts the larger of claimed cores and measured host CPU use,
  including worker placement and provider starts. Empty ledgers still admit one task; immediate
  runs still bypass holds. Setting `PROOF_CPUS` fixes a ledger-only budget and disables CPU
  measurement. Load average no longer gates admission; `PROOF_MAX_LOAD` is ignored.
  Holds and overloaded workers now report claimed cores, measured busy cores and CPU count.
  Claims younger than ten seconds are added to measured use to cover startup bursts. Claims
  from older binaries read as old, so the burst remains among older workers until they upgrade.

## 0.77.1

- A logged-in Postgres connection with pending work now fails after 45 seconds without a
  statement or operation answer. Proof force-closes it, preserves existing local fallback and
  worker outage handling, and retries on a fresh connection. Unanswered writes remain uncertain;
  completed operations leave no deadline timer behind.
- An offered run whose store connection drops while it posts falls back to local work and exits
  by that work's outcome. Since 0.77.0 it could exit 1 after a green fallback.

## 0.77.0

- A provider may declare `start-cores`, claimed with its `memory-gb` only while it starts; the
  start waits for that room, and a posted job's price is at least that figure. Without it nothing
  changes. A provider's start line now ends `; cores <n.n>, host <n.n>`; a script that matches the
  end of that line must allow for it.
- Tails older than seven days are deleted whenever jobs are posted, by `post` or an offered run.
  Since 0.73.1 only `post` and a worker start did it, so a project that only offers kept tails
  until its workers restarted.
- A red task's result line and the end of its log give the command's exit status, such as `exit 139`.
  A command that printed a pass and then crashed while exiting left no trace of why it was red.
- The error for a damaged declaration list in the shared store names the table, project and identity.
  0.76.0 said it did. Lists stored by 0.75.0 or earlier carry no checksum and are read unchecked
  until they age out.

## 0.76.0

- `proof run --on darwin|linux` validates selected tasks on a declared platform even when
  proven: locally when it matches, otherwise through ordinary workers with no local fallback.
  `post --on` always posts. Fresh and older workers leave targeted jobs alone; results remain
  ordinary proofs reusable on every platform. Normal and background priorities are supported.
- `run --on` and `post --on` count only workers running 0.76.0 or later as able to take the job.
  When the platform's live workers are all older, the `no live worker takes [<platform>]` line
  names them and their versions; the job stays posted and waits.
- A red's refusal and a contested proof name the platform the red ran on beside its host:
  `no input changed since red at <commit> on <host> (linux) <time>` and `contested: red at <commit>
  on <host> (linux) after green`. A red stored without a platform prints the host alone. A script
  that reads the host out of either line must allow for the added word.
- Stored generated declarations carry a checksum, on the host and in the shared store. A damaged
  entry is refused and named; before, it could be read as different declarations.

## 0.75.0

- An exclusion restarts a task's import walk only when it removed a file an import had reached. 0.74.0
  restarted it at every exclusion that removed anything, which made tasks with several slower.
- A host keeps the newest 1,000 generated declarations, compressed, instead of 32 uncompressed. One
  large project's list is 69 MB as text and 1 MB packed, and a busy host's oldest of 32 was 25
  minutes old. The old `.json` files under the state directory's `generated` are neither read nor
  deleted; remove them once no older version runs on the host.
- `proof invalidate` is gone and is refused as an unknown command. To run a proven task again use
  `proof run --fresh --tasks <t>`: its green replaces the proof and its red deletes it. The
  `manual` rows it left in a store stay out of `stats` and `flakes`.
- `stats --by` and `stats --never-green` are gone; each is refused with usage (exit 2). Results no
  longer store dimension values; `doctor` still prints this machine's. Nothing replaces the
  never-green list: in `stats --json` a task whose `median` is `null` has no timed green.
- `proof host --help` prints the forms of the command and the path of the installed
  `docs/commands.md`; the host file, restart rules and service examples are in its sections
  "Keeping a host's workers running" and "Draining workers", no longer in the help text.
- A Python `import_module("...")` or `__import__("...")` name written with a backslash escape is no
  longer decoded: the task is undecidable, as for a computed name, and runs every time. Write the
  module name plainly or in a raw string.
- A `{dotenv: path, exclude: [names]}` input is refused as an unknown field, naming the task, input
  set or `generate`; it was accepted and ignored. Take it out, and use `links` when a task needs an
  ignored file.
- A store is no longer migrated when opened. One last opened by 0.72.0 or later has every column
  and is unaffected. One last opened by an earlier version lacks some: commands fail (exit 2)
  naming the missing column, and a schema-1 store is refused by version. Open such a store once
  with a version from 0.72.0 through 0.73.1 first, or start a new one.

## 0.74.0

- Working out what each task's inputs select costs less in a large project: a task's `imports-of`
  entries share one walk of the imports instead of one each, and an exclusion no longer rescans every
  selected file. Planning a project of 571 tasks and 17,000 files took 4.2 CPU seconds instead of 7.
  Keys do not change.
- `proof host` refuses to start while another host on the machine answers. A second one used to
  take the control file and remove it on exit, leaving the first unreachable by `--drain`,
  `--stop` and `--start`.
- A `proof.yaml` that still declares `carry` on a task is now refused as an unknown field, naming
  the task and the field; 0.72.0 accepted and ignored it. Take the field out.

## 0.73.1

- Opening a store whose schema is current is one query. Every command used to re-apply the whole
  schema on each open, about thirty waits on the shared store under one store-wide lock.
- Tails older than seven days are deleted by a post or a worker start, no longer by every open.

## 0.73.0

- A provider may declare `memory-gb`, the memory it uses outside its tasks' process trees. Each task
  that needs it claims that much more, and its posted job says so. Phone simulators run under the
  system, so proof recorded almost none of their memory or CPU; declare both `cores` and `memory-gb`.

## 0.72.1

- A laned task's shared provider no longer starts while that task is held for cores or memory.
  Services booted into a full host and slowed the work already there. Other provider starts
  already waited for room.

## 0.72.0

- `run --priority background` waits behind normal work for cores and for container memory, alone or
  with `--offer`; after ten minutes waiting it joins the end of the normal line. A nightly is the
  intended use, and `scripts/nightly` here passes it.
- A posted job carries its class, expected seconds, peak GB and container GB. A normal post or
  offer of a job that waits unclaimed as background makes it normal; nothing makes a job background
  again. A background job counts as normal ten minutes after it was posted.
- A worker chooses from the jobs open now: normal before background, then the oldest commit with a
  job that fits what its host has free. With nothing running and nothing listed that fits, it gives
  its list back and looks again. A job posted over ten minutes ago is taken oldest-first by a
  worker whose host could run it alone. Before, a worker kept one commit's list until it had worked
  through it, and sat behind a job that did not fit.
- An overloaded host spends its next start on its shortest eligible task, with unknown durations
  last and ties in declared order. Plain runs and workers share this rule and print it once at
  the first non-solo start. Normal work still precedes background work; solo precedence and lane
  limits still apply. Hosts with CPU room keep their existing lane-pressure and longest-first order.
- Removed `proof rekey` and the `dotenv-keys` input form; no project used either. `carry` is
  accepted and ignored, and will be refused later: take it out. No keys change.

## 0.71.1

- `proof host` starts the other workers when one clone is unusable (a nonempty `.env`, no installed
  proof, not a checkout root). That worker says why and starts once the clone is repaired. Before,
  one such clone kept every worker on the machine from starting.

## 0.71.0

- `proof host --drain [<worker>...]` lets workers finish their running jobs and starts them again;
  with no names the host then exits, for its service manager to restart. `--stop` keeps them stopped
  until `--start`. `proof work` drains on SIGUSR2. Workers older than 0.71.0 are refused, because
  that signal kills them.
- A task claims the highest peak memory and the highest cores of its last ten greens (all of them
  when fewer), not the 90th percentile of every green ever. A task made smaller claims less after
  ten greens; one unusually large green raises its claim for ten. `proof stats` prints those cores.

## 0.70.0

- Commit checks (`run --staged`) default to immediate admission: host overload, claimed cores,
  task memory and waiting runs no longer hold them. Their claims still count as ambient load,
  and waiting runs keep their places. Container reservations still apply.
- `run --priority immediate|normal` selects local admission explicitly; `--staged --priority normal`
  restores ordinary turns. Immediate runs name their class on the first line. Immediate with
  `--offer`, and priority on `post`, are refused; workers and plain runs retain normal admission.
- On Linux a task's own `container-gb` is added to the memory it claims, because its recorded
  peak leaves containers out. A provider's number is still not charged there: its running
  containers lower the free memory that every start checks.

## 0.69.0

- On a Mac a sandbox is cloned as one folder and corrected for the task's own files, not copied file
  by file. For 2,722 files that took a third of the CPU time.
- On an overloaded host, a run with containers no longer loses its place in line to the runs behind it.
  0.68.0 has this fault and was never tagged.

## 0.68.0

- One load rule for every run and worker, wherever a job was posted: an overloaded host starts nothing
  new while any proof task runs there, and one task at a time otherwise. Before, load held only other
  hosts' work, so one run's tasks piled on another's. The worker's five-minute wait and the offered
  run's one-minute wait are gone.
- A host is overloaded when its load is at `PROOF_MAX_LOAD` and less than a tenth of its CPU was idle
  over the last seconds. Load alone closed hosts that had CPU to spare.

## 0.67.0

- New `container-gb` on a provider or a task: the most memory its containers use at once. Where
  Docker runs in a VM, a run reserves all its containers need before it starts the first, within
  three quarters of Docker's memory, and otherwise waits in line. Tasks without containers do not wait.
  `PROOF_CONTAINER_GB` overrides the limit. Older versions refuse the new key, so update first.

## 0.66.0

- Every machine that posts or works for the store can read the end of a failed job's log, still
  encrypted. Before, only the posting machine could.
- `run` and `post` print that log when a red from another machine refuses a task.

## 0.65.1

- An unchanged red refuses a run only if it failed on this host's platform or on one the task's
  `platforms` list in this checkout. Trying a Mac-only task on Linux no longer blocks other clones.
  Each result now records its platform; reds from older versions still refuse everywhere.

## 0.65.0

- An overloaded `run --offer` leaves unclaimed platform tasks to live workers on other hosts
  with room and the matching job kind. Local-only tasks still start. After a minute without
  matching remote progress, held tasks start here; store loss also releases the hold.
- `PROOF_MAX_LOAD` governs offered admission as well as workers. Help now lists the supported
  `--offer` combinations correctly.

## 0.64.5

- Plans of projects with many `keyed` lists are faster: the check that every `unkeyed` file has a
  representative no longer selects a task's inputs when its files are already covered. A 563-task
  plan went from 7.1 s to 6.1 s, with the same output.

## 0.64.4

- On Linux a task starts beside others only if its past peak also fits in the memory the kernel
  reports available, less a sixteenth of the host's. Containers are in no task's peak: one group of
  tests had 2.5 GB of them, and a 16 GB host got down to 1.5 GB free.
- Fixes 0.64.1: a proven task that an edit during the run sends back to RUN is again held for its
  recorded cores and memory, not for one core.

## 0.64.3

- A worker told to stop while it reads a commit starts none of that commit's jobs. It used to run
  the whole batch first.

## 0.64.2

- A worker told to stop returns the job it was running to the queue, so another host can take it.
  It used to finish that job as incomplete, which failed the waiting post.

## 0.64.1

- A worker keeps one copy of a commit's declarations instead of two, and stores each repeated path
  once. For a project with 57 MB of generated declarations that is about 310 MB instead of 740 MB.
- `run`, `post` and `plan` read the past results of only the tasks they may run.

## 0.64.0

- A worker in `host.yaml` can name daily quiet hours, `quiet: ['06:15-08:15']`. The host stops it
  when they start and brings it back when they end, so a nightly that needs the machine to itself
  no longer needs someone to take the worker down.

## 0.63.1

- `run`, `plan`, `post` and `stats` read a long history once instead of once per task. With 102,000
  results and 563 tasks, pricing a run took 1.4 s and now takes 0.06 s.

## 0.63.0

- The shared core budget also counts memory. Each result stores its task's peak, and a task waits
  while past peaks would exceed three quarters of the host's memory (`PROOF_MEMORY_GB` overrides).

## 0.62.3

- `doctor` prints `Proof: <version>` and names a newer version when a live worker of any project
  in the store runs one, so a pin that has fallen behind shows in the project's own output.

## 0.62.2

- `post --wait` explains unclaimed platform groups each minute: which matching workers
  have no room and why, or that no live worker takes them. `doctor` shows the same reason,
  refreshed with the worker heartbeat. Ordinary and fresh workers remain separate.
- Existing workers and posters keep working against the additive worker-reason column.

## 0.62.1

- `run --offer` accepts `--since <ref>` and posts only the tasks that run would execute.

## 0.62.0

- A worker uses the declarations its poster generated instead of generating them again. On one
  project that took 88 s on a slower host, longer than another host needed for the whole batch.

## 0.61.1

- A worker claims nothing while another run on its host has a `solo` task running or more to come.
  `solo` held only inside one run, so a worker could load a host under a task that must run alone.

## 0.61.0

- `run --fresh --offer` reruns a whole set, proven or not, and shares it with `work --fresh` workers:
  one command for a nightly. What no worker takes runs here.
  `scripts/nightly` uses it.
- A red or incomplete that ran on another host also prints after the run, as
  `red <task>; ran on <host>; job <id>`.

## 0.60.2

- Posting a job that is still waiting gives it the new commit's `platforms`. It kept the old
  ones, so tests newly allowed on Linux went on waiting for a Mac.

## 0.60.1

- `run` walks each set of linked folders once for all its tasks, and a task found proven at its
  start is not decided again. `post` and `stats` walk them once too.
- `work` never holds a job its own host posted, so a loaded host's nightly still runs.

## 0.60.0

- `proof work` claims no posted job while its host's load is 1.5 per CPU or more, set by
  `PROOF_MAX_LOAD`. Recorded prices alone let a worker take jobs at eleven times that. A host's
  own runs are never held, and a worker without room for five minutes takes one job.

## 0.59.2

- A posted job blocked by a provider returns the provider's failure and log tail to its poster,
  who used to see only `incomplete`.

## 0.59.1

- Commands ask the store about all their tasks together instead of one after another. On a
  machine 73 ms from the store, a worker spent about two minutes deciding 390 tasks before it
  started the first.

## 0.59.0

- `run --offer` posts selected runnable platform tasks and runs the whole selection here,
  sharing available work with workers. It watches claimed jobs, includes their outcomes and
  private red tails, and takes released or expired jobs when local room is available.
- Offering is opt-in. Dirty or unpushed trees and missing, excluded or unavailable shared
  stores explain the plain-run fallback. Store loss during a run returns outstanding tasks
  to local admission and leaves uncertain claims to lease expiry.
- `scripts/merge-proven` uses one offered run. Providers stop when local demand ends and can
  restart when remote work returns. `--offer` rejects fresh, staged, since and strict-input modes.

## 0.58.1

- A worker's registration refreshes from a thread of its own. Planning a commit no longer
  makes a healthy worker show as lost.

## 0.58.0

- Runs record attempted provider instances before startup and recover dead owners' stops
  at the next run in that checkout, preserving the original pid and lane slot. Failed
  recovery retains a diagnostic log and retries on the next entry. Missing checkouts are
  reported once and discarded; provider exports are never recorded.

## 0.57.1

- `max-gb` and printed peaks count memory the system has compressed or swapped out: physical
  footprint on macOS, `VmRSS` plus `VmSwap` on Linux. Resident size alone falls as memory runs
  short (a 700 MB process read as 9 MB), so a cap could fail to fire. Peaks can read higher
  than before; a cap set close to an old peak may need another look.
- proof needs Bun 1.5.0 or later.

## 0.57.0

- `proof host` reads `host.yaml` beside the store file and keeps each clone's pinned
  worker running (`fresh: true` for a fresh worker), with named
  output, capped restart delays and graceful host shutdown.
  Startup validates every entry before starting any worker; nonempty clone `.env` files
  are refused by metadata only. README and command help include launchd and systemd examples.
- Hosted workers notice a lost host each second and stop as on SIGTERM. Older pinned
  workers do not have this protection. Workers started by hand are unaffected.
- Workers running from proof's own source checkout also stop before claiming jobs when
  preparation changes their package version, so the host starts the checked-out release.

## 0.56.0

- `post --fresh` sends even proven platform tasks through the existing jobs and lease system.
  `work --fresh` takes only fresh jobs and executes them with existing fresh publication;
  ordinary workers keep taking only ordinary jobs. Each kind deduplicates its own open jobs.
- Registration and doctor show worker kind; two clones on one host can serve both kinds
  through the shared core budget. Fresh waits and encrypted failure tails use the same path.

## 0.55.0

- Failed posted jobs send encrypted tails readable by the original posting state directory.
  `post --wait` prints up to 200 lines and 65,536 UTF-8 bytes; shared-store opens delete tails
  older than seven days. Green jobs and ordinary run results keep no tails in either store.
  Tasks can declare `logs: local` to keep their log only on the worker without changing keys.

## 0.54.1

- A run waiting for cores no longer ends with `database is locked` when other runs keep the
  core budget busy: it holds its tasks and asks again. Recording a started or finished task
  retries for about a minute, and a failure names the file and the operation.
- A waiting run reads the core budget once per pass instead of writing it once per waiting
  task. With 40 waiting tasks that is about 10 writes a second instead of 343.

## 0.54.0

- Workers reserve cores and claim one job when it can start, leaving queued jobs available
  to other workers and refilling room while long siblings run. Current run history replaces
  posted-price snapshots; posting still writes prices for 0.52 workers.
- A commit's listed jobs share one run and provider lifetime. During shared provider startup
  only the initiating job is held, and each completed job updates the registry immediately.
  Lost claims start nothing; an unreachable store ends claiming for
  that run, active work continues, and the worker lists again with a new connection.
- Each post publishes its eligible jobs in one transaction. Checkout and setup precede job
  claims; one checkout still serves one commit at a time, and later posts wait for the current
  run to end before its commit is listed again.

## 0.53.1

- Selecting inputs is faster for tasks that list exact paths. With a clean tree, an input
  without glob characters is looked up directly. Selections, keys and messages are unchanged:
  on one project with 3.0 million input strings, a pass over 563 tasks went from about 8 s to
  under 3 s; on another with 2.2 million, from about 1.1 s to 0.85 s.

## 0.53.0

- Workers register host, project, platform, capacity, installed proof version and sampled
  host claimed cores, even while idle, using the existing 20-second renewal tick. Doctor
  lists this project's live and lost workers with last seen times. Clean stop removes the row.
- Post warns once per unsupported platform list when no live same-project worker takes it;
  jobs remain posted and the advisory does not change exit status.
- Opening a shared store adds the Postgres-only `workers` table in place at schema version 2.
  Older workers remain operational without registering. A row is live for less than the
  existing 90-second lease lifetime by store time. Each project/host shares one row.

## 0.52.1

- A worker started from its checkout's installed proof exits 2 when setup changes that
  version, naming both versions and asking for a restart. It returns held jobs without
  results or lease lapses and retains successful preparation for the next start.
- Worker host instructions require a service manager to restart on exit and explain
  posting before a manual `work --once`, which exits immediately on an empty queue.

## 0.52.0

- Workers claim only the jobs that fit their host's current core budget, leaving the rest
  available to another worker. Posting stores the ordinary task-plus-provider core price;
  older jobs without a price count as one. An empty ledger admits one oversized job.
- `work --once` waits for room when eligible work remains, reporting required and claimed
  cores once per wait. Consecutive grants of one commit reuse checkout and preparation,
  and dimensions reset once per commit. Claim sizing uses a snapshot; ordinary execution
  still controls task admission.
- Release step: the first 0.52.0 command that opens a shared store adds a nullable `price`
  column to the `jobs` table. Older clients ignore it.

## 0.51.0

- Executed results store core-budget waiting in nullable `held_seconds`, from first
  refused claim to admission, summed over reacquisitions. Positive waits appear after
  cores in run summaries. Never held is 0; older and manually recorded rows remain NULL.
  Verified strict-inputs flakes count waiting only on the final row.
- `stats` reports selected-window task waits and a selected-task total before generation
  and savings; JSON adds unrounded task `held` aggregates. Concurrent waits sum as task
  time, not elapsed time. Waiting changes no prices, cores, keys or savings.
- Any command from this version that opens a store adds the nullable column in place
  to SQLite and Postgres under the schema lock. Schema version stays 2, nothing is
  backfilled, and older clients keep writing by named columns.

## 0.50.1

- Incomplete tasks name the signal that ended their command in the result line and
  retained log, for example `killed by SIGTERM`. Run cancellation and budget kills
  keep their existing diagnostics; a numeric exit code alone does not imply a signal.

## 0.50.0

- proof runs on Linux. The process table reads `/proc` there; a process group whose only
  members are unreaped zombies counts as gone, so a run in a container without an init
  process finishes. `scripts/test-linux` runs proof's Linux tests in bounded containers.
- Tasks may declare `platforms: [darwin, linux]`. The field is not part of the key.
- `proof post [--set <name> | --tasks <ids>] [--wait] [--rerun-red <reason>]` posts one job
  to the shared Postgres store for each selected, unproven task that declares platforms. It
  refuses a dirty tree, a commit on no remote-tracking branch, and a missing shared store;
  it has no local fallback. An unchanged red is posted only with a rerun reason, stored on
  that job alone. `--wait` exits 0 only when every posted or already open job finishes green.
- `proof work [--once]` claims the open jobs of one commit that its host's platform and
  project can run, earliest posting first, checks the commit out in its own checkout,
  recomputes each key and runs the tasks through the ordinary run path. A job finishes green
  only when its result is confirmed shared; a key mismatch or an unshared result returns the
  claim.
- Root `worker: {setup, inputs}` names a command the worker runs after checkout, before
  generated declarations are read, whenever the command text or the listed tracked files
  differ from its last successful setup. A failed setup returns the claims.
- A claim is a 90-second lease the worker renews. A lost worker's jobs are offered again
  when the lease expires; a job whose lease lapses three times finishes `incomplete`.
- Release step: the first 0.50.0 command that opens a shared store adds the `jobs` table.
  Existing results and keys are unchanged.

## 0.49.0

- Removed `{names: glob}` inputs from tasks, generators and named sets. The sole consumer
  dropped the form after tracing byte reads; no consumer remains, and reading those bytes
  could retain false greens after committed changes. Existing proofs for tasks without the
  form keep their keys.

## 0.48.0

- Tasks accept `{generated: glob}` inputs to read selected YAML files from the run's cached
  generator output through `$PROOF_DECLARATIONS`, outside checkout paths. Exact text and
  relative names are keyed; unrelated output and source-only edits preserve proofs.
- Staged and historical readers use their selected tree's output. `why` names changed generated
  files; carry refuses changed selected text or deleted historical names. Dirty output still
  blocks publication. Task env and provider exports reserve `PROOF_DECLARATIONS`.

## 0.47.0

- Tasks, generators and named input sets accept `{names: glob}` to key sorted file paths
  while delivering real contents. Committed byte edits preserve identity; additions, deletions
  and renames invalidate it. Plain overlapping inputs retain content identity; ordered `!`
  negations exclude both delivery and identity. `why` names added and removed paths.
- A task reading names-only bytes can retain green after committed edits until the fresh super.
  Dirty selected inputs still run and block publication.

## 0.46.0

- Providers may declare positive fractional `cores`. Each dependent task adds every needed
  provider's declared cost to its own historical core price in the shared budget. Providers
  hold no claims; their start, stop and idle time remain uncounted. Cost edits preserve
  proofs unless the task selects the changed declaration bytes as input.

## 0.45.3

- On macOS, scratch folders use the per-user cache folder when the system temporary
  directory is the per-user temp folder or /tmp, protecting live files from the temp
  cleaner. Custom temporary directories and task TMPDIR are preserved.
- Scripts looking for live `proof-sandbox-*` folders in the temp folder must also
  look in the cache folder (`getconf DARWIN_USER_CACHE_DIR`). Cleanup scans both.

## 0.45.2

- A failed native process-table read during cleanup ends the run with exit 2, including
  with `--jobs 1`, without publishing green.
- On platforms other than macOS, runs refuse with exit 2 before starting any command.
  Runs with nothing to execute still report proofs.

## 0.45.1

- Refused runs take turns in arrival order for the shared core budget. Each admission
  consumes a turn; dead runs and requests idle for two seconds stop blocking others.
  Ordering applies among v0.45.1+ runs; v0.45.0 runs ignore the queue.
- Long core-budget holds repeat about once a minute with current claimed cores and
  identify when earlier runs are blocking admission.

## 0.45.0

- Runs on one state directory atomically share estimated p90 task cores, including at
  one job. Claims survive a killed run while its task group lives. This replaces host
  CPU sampling; provider waits release claims and final RUN decisions reacquire them.

- Executed attempts record CPU seconds, including waited descendants, and print observed cores.
  Both stores migrate compatibly; historical and manual records retain no CPU figure.
  `stats` reports p90 cores in text and JSON from timed greens with positive wall time.

## 0.44.2

- Ordinary runs report all missing or dangling links after preview, before starting tasks,
  for RUN tasks without providers. Fresh runs report sandbox failures immediately,
  including tasks without a key, and continue with remaining tasks.

## 0.44.1

- Fix a false green in 0.43.0 and 0.44.0: runtime `imports-of` closures omitted
  all-inline type imports and exports even though some runtimes still load their
  targets. Those targets now stay in the key, so tasks whose closure reaches such
  an edge rerun once. Whole-statement `import type` / `export type` forms remain
  omitted by default; `types: true` selections and keys are unchanged.

## 0.44.0

- Runs extract each committed blob once into a private pool, then copy regular files into
  task sandboxes asynchronously with bounded concurrency and explicit modes. Copies use
  filesystem clones where supported and ordinary copies otherwise. Sandboxes never hard-link
  pool files. First-use git extraction still blocks briefly in batches of at most 64 blobs,
  yielding between batches; generator materialization stays synchronous.
- Run teardown removes sandboxes and the pool asynchronously, including after failures and
  interruption. Cleanup failures retain the existing warnings and exit status.

## 0.43.0

- JavaScript and TypeScript `imports-of` inputs now omit explicit type-only imports and
  exports by default. Mixed value imports still select their targets; type-position
  `import('./x').T` remains conservatively followed. Python closures are unchanged.
- Type-checking tasks using `imports-of` must add `types: true` to each such input before
  upgrading. The opt-in follows type-only edges transitively and retains 0.42.0's selection
  and key meaning. Deploy the declaration and dependency upgrade together: 0.42.0 refuses
  the new field. Only literal `true` is accepted; `.py` entries refuse `types`.
- Keys narrow where type-only targets drop out. Unchanged selected bytes retain keys;
  narrowed selections produce new keys and normally run. Carry is never automatic.
  Eligible `carry: true` tasks may inspect `proof rekey`, then use `proof rekey --apply`
  under its existing checks; not every narrowed task is eligible.

## 0.42.0

- A proof upgrade no longer reruns the tasks that read `package.json` or `bun.lock`: proof ignores
  the value of its own `@pi-innovations/proof` pin in both files, at any depth. Every other byte
  stays keyed, including adding or removing the pin and aliases such as `proof-last`. Tasks that
  read a pinned file rerun once when you adopt this release. If a proof release changes how tasks
  run, earlier greens stay until the next `--fresh` run.

## 0.41.1

- Task cleanup and memory sampling read the macOS process table through Bun native FFI,
  replacing host-wide `ps` subprocesses. Finished tasks no longer wait for `ps`.
- Failed enumeration or an unreadable proof process fails loudly without publishing green.
  macOS still hides other users and some system or setuid descendants from cleanup.

## 0.41.0

- Tasks accept optional `max-gb` caps in positive whole binary GB. Exceeding sampled RSS
  kills the task and its escaped descendants, records red, and leaves siblings running.
- Every executed task reports its peak memory; short commands use child resource usage.
  A shared one-second sampler fails loudly and excludes providers and containers.
- Raising `timeout` or `max-gb` after red at an unchanged key requires `--rerun-red`.

## 0.40.0

- `proof run` refuses a task that has no proof and whose newest clean result at its current
  key is red: `REFUSED <task>: no input changed since red at <commit> on <host> <time>`, plus
  `; log: <path>` when this machine still has that red's log. A refused task starts nothing and
  records nothing. The rest of the selection runs, the summary counts `refused N`, and the run
  exits 1. `plan` and `status` show REFUSED rows too (#107).
- `--rerun-red "<reason>"` overrides a refusal. The reason must be one line of at most 200
  characters. It is stored on the result, in the local and shared stores, and ends the result
  line as `; rerun of red: <reason>`. `--fresh` is exempt: when it reruns a red key, it stores
  `fresh: scheduled fresh run`.
- R9's contested run stays exempt. Incomplete and manual results never trigger a refusal. Dirty
  or undecidable keys run as before.
- The store gains a nullable `results.rerun_reason` column and a `results(project, task, key)`
  index. The schema stays at version 2, so 0.39.x clients keep working against an upgraded store.

## 0.39.10

- A red or incomplete task's result line ends its reasons with
  `; host load <start> -> <end> on <C> CPUs`: the one-minute load average just before and
  just after its command, and the CPU capacity (`PROOF_CPUS` or the host's parallelism).
  The retained log's last line carries the same reading. Green lines are unchanged (#104).

## 0.39.9

- A Python import closure no longer treats a tracked module inside a `python-path` root, such
  as `src/weave/types.py`, as shadowing a top-level import like `import types`; names outside
  every root keep the shadowing hint (#76).
- A strict red whose log reads `Cannot find module '<relative>' from '<importer>'` names the
  omitted file as its declaration gap instead of `unidentified` (#75).

## 0.39.8

- On macOS, when a task command ends (green, red, budget or interrupt), proof kills processes
  it left behind that escaped its process group, such as Playwright's `webServer`, and prints
  `killed <n> processes left by <task>`. Outcomes are unchanged; providers are not swept.
  `PROOF_TASK_ID` is reserved in task `env`.

## 0.39.7

- A template-literal import whose `${…}` appears only after its first `?`, such as
  `` import(`../api?case=${n}`) ``, follows its literal prefix instead of reading ambiguous.

## 0.39.6

- Import closures drop a `?…` suffix before resolving a literal relative or bare
  specifier, as Bun does, so `import('./x?tag')` follows `./x`; `#…` is unchanged.
  A traced file starting with a `#!` line now parses instead of reading undecidable.

## 0.39.5

- Unavailable dimensions report their exit status or signal. A dimension command that hangs
  times out after 60 seconds and its whole process group is killed; dependent tasks run
  without recording results or publishing proofs. Failed command output stays private.

## 0.39.4

- The host CPU gate reports held tasks on stdout, including busy CPUs to one decimal,
  capacity and running task count. Persistent holds print once until the next admission.

## 0.39.3

- Sandboxes and generated-declaration folders record the creating proof pid in a sibling
  `.owner` file. Before its first scratch allocation, proof reaps folders whose owners
  have died and unmarked folders older than 24 hours. Live owners are kept across clones;
  cleanup failures warn and scanning continues. Folder names stay unchanged (#94).

## 0.39.2

- `scripts/guarded` also tracks any process whose environment carries its GUARDED_ID marker,
  so a child whose parent exits between 0.25 s polls is still killed. Before this, the orphan
  falsifier against 0.38.4 left a `proof run` alive under the guard. macOS hides the
  environment of system binaries (/bin/sh, /bin/sleep), so one of those whose parent exits
  within a poll can still escape. The guard is a repo script, not part of the package (#91).

## 0.39.1

- `proof run` treats SIGHUP, or the loss of the parent it started under, as an interruption.
  It signals every task and provider group, records the running tasks incomplete and exits
  129. Groups still alive 10 s after the hangup are SIGKILLed, and provider teardown begun
  after it is killed 60 s after the hangup at the latest. Before this, a run whose caller
  died kept running with its detached groups; on 2026-11-29, runs orphaned by a killed test
  harness grew to about 220 GB and panicked a 64 GB host. A caller that wants a detached run
  must keep a parent alive.
- The `test-fast` and `test-slow` scripts run under `scripts/guarded`, which kills every
  descendant on exit, timeout or memory cap.

## 0.39.0

- Above one job, a laned task that needs an unlaned provider whose start has not settled
  waits for that start before taking its lane slot, so the lane's other tasks keep running
  during a long build. The run starts such providers in the background, one at a time, so
  two heavy builds never overlap. A failed start blocks its dependents as before, a lane
  whose slots are all retired reports exhaustion without starting the build, and solo
  tasks, unlaned tasks and `--jobs 1` are unchanged (#74). In one consumer's 2026-11-29 super run,
  journey slots sat idle for about 66 of 121 slot-minutes behind android-build and
  ios-build starts.

## 0.38.4

- A sandbox keeps a sha256 digest and the executable bit of each selected file for its
  after-run change check, instead of a copy of the file's bytes. One consumer's push run held
  680 MB of such copies across its live sandboxes. With four concurrent sandboxes each
  selecting 50 MB, the runner's peak fell from about 300 MB to 95 MB. The check's outcome is
  unchanged.

## 0.38.3

- The runner runs a full garbage collection whenever it has grown 128 MiB since the last one,
  checked at each selection and before each sandbox blob batch. Under host load the
  concurrent collector fell behind the per-task Sets, and planning's peak reached several
  times its live heap. On a 13,500-file repo with 498 tasks, `plan --json` peaked at
  0.64-0.70 GB against 1.77-1.91 GB, with the same wall time and unchanged keys. Small repos
  never reach the threshold.

## 0.38.2

- Planning holds less memory. Each task's unkeyed set is a view over the shared unkeyed and
  super-only sets instead of its own copy. Cached import closures keep only their
  metadata-only paths instead of a second near-copy of every path. On a 13,500-file repo
  with 498 tasks, live heap after planning fell from about 750 MB to 378 MB. Keys are
  unchanged.

## 0.38.1

- Sandbox materialization reads and writes committed files in batches of 64 paths and
  copies the bytes it keeps, so a sandbox no longer holds the whole delivered snapshot for
  its life. With root `delivered: ['**']`, the runner's peak memory no longer grows with
  `--jobs`; it still grows by about one snapshot of allocator-retained memory.

## 0.38.0

- Above one job, a task waiting on a provider start gives up its job slot until the
  provider is ready, so other tasks run during a long start. It keeps its lane slot, and it
  takes a job slot back before running its command, so at most `--jobs` task commands run
  at once. A task whose providers are already ready keeps its slot. `--jobs 1` is
  unchanged (#74).

## 0.37.1

- Sandbox workspace links now target the sandbox's canonical (realpath) root, not the
  tmpdir path through a symlink such as macOS `/var`. Metro 0.87 could not resolve a
  package-exports subpath through the non-canonical link (#82).

## 0.37.0

- `run` prints one line as each provider start or stop command finishes, in every jobs
  mode: `provider '<name>' start ready|failed|incomplete <s>s, <ISO start>..<ISO end>` and
  `provider '<name>' stop done|failed ...`. Laned instances carry their `[slot]`. Exit codes,
  failure lines and the summary are unchanged (#74).

## 0.36.0

- Above one job, `run` gates admissions on whole-host CPU activity, sampled each second.
  With busy cores B and capacity C (`os.availableParallelism()`, or `PROOF_CPUS`): B >= C
  admits only into an empty run; above C/2 admits one task per fresh reading; at or below
  C/2 admits as before. PROVEN tasks bypass the gate. An invalid `PROOF_CPUS` fails before
  any task starts. The gate reads the whole host, so separate proof runs share it (#74).

## 0.35.1

- A `--strict-inputs` red whose normal-delivery retry is green with no named path now
  runs one more strict attempt. Red again keeps `declaration gap read: unidentified`;
  green records the first red and then the green, so the flake contests the proof and
  reaches `proof flakes` like two ordinary runs (#78).

## 0.35.0

- `run` admits every `solo` task first, alone, in declared order, so a solo no longer
  drains the pipeline at its position. Other tasks then start by lane pressure (pending
  medians divided by lane capacity; unlaned tasks divided by `--jobs`), then longest
  median, then declared order. Medians are `plan`'s; with no history, declared order holds.

## 0.34.1

- Staged provider checks skip individual blob reads for status-clean selected paths
  whose current index blob and mode still match the captured tree. Dirty paths,
  paths absent from the tree, and entries changed after capture retain comparison.

## 0.34.0

- Tasks accept `artifacts: [globs]` to retain post-exit diagnostics beside red and
  incomplete logs. Results name the directory; the existing ten-log policy prunes
  each pair. Green and unmatched runs retain no artifacts. Files stay local and
  declarations do not change keys; copy errors report through log retention.

## 0.33.2

- Unchanged PROVEN tasks print only their plan line during `run`; they still count in
  progress and the summary tally. Changed decisions retain their progress and final lines.

## 0.33.1

- An unlisted project's store notice ends `; using this machine's proofs only`, so it no longer reads as no store at all.

## 0.33.0

- `run` accepts mode, jobs, set and strict-inputs flags in any order; `--tasks` still
  consumes the remaining IDs, with `--strict-inputs` accepted anywhere.
- Lint explains that a task selecting an exempt path already owns it and asks to drop
  the redundant exemption.

## 0.32.0

- `run` defaults to machine parallelism; `--jobs N` still overrides it and `--jobs 1`
  streams live. Resource lane limits continue to apply.
- Runs print `run: <n> tasks, jobs <j>` before the plan and execution, counting every
  selected task, including proven and unreached tasks.

## 0.31.0

- Red summaries name omitted tracked files in Bun's `Module not found` messages and
  unmatched test filters with an explicit sandbox cwd, including strict declaration gaps.

## 0.30.0

- `check` counts tasks undecidable at either ref in the exact RUN set and prints their
  reason, preferring the destination reason when both refs are undecidable.
- Included and generated declarations accept `exempt` entries alongside the root’s.
  Duplicate exempt paths fail naming both declarations, even when reasons match.

## 0.29.0

- Every strict red with effective root delivery retries once before recording, even
  without a recognized missing-path diagnostic. Only the retry outcome and time count;
  a green retry without a named path reports an unidentified declaration gap.
- Red summaries recognize Bun's importer-relative `Could not resolve` blocks and
  explain `not a git repository` failures in sandboxes.
- Python `imports-of` follows literal calls through any `.import_module` receiver;
  computed arguments make the task undecidable.

## 0.28.0

- `imports-of` now follows Python imports, including package initializers, relative
  imports, namespace packages and literal dynamic imports. Optional `python-path`
  declares ordered search roots; the default is the entry directory. Missing local
  roots, unresolved relative imports and computed dynamic calls make tasks undecidable.
  Existing TypeScript keys are unchanged.

## 0.27.0

- `run --strict-inputs` audits selection-only task sandboxes. A red naming an omitted
  delivered path retries once with normal delivery; only the final outcome is recorded
  and counted. Declaration gaps print after the summary without changing the exit code.
  Use `--fresh --strict-inputs` to audit already proven tasks.

## 0.26.0

- Root `delivered: [globs]` adds tracked snapshot files to every task sandbox beyond
  input negations, without changing keys. Includes and generators can add patterns.
  Delivered-only working dirt does not block publication; selected files retain their
  byte and key rules, and task links take precedence. `why` summarizes pattern counts.

## 0.25.0

- `lint` now exits 1 when a negation leaves a traced input out, naming the task, path,
  negation and trace entry. Previously passing declarations may need to restore that path.
  Selection and keys are unchanged.
- Red summaries name tracked, omitted workspace export targets for `Cannot find module`
  and `Cannot find package` errors, including subpaths such as `@fixture/db/testing/fixture`.

## 0.24.1

- Negated inputs reuse matching tree paths across tasks instead of matching selected tree
  paths again. Dirty and untracked paths remain subject to exclusions.

## 0.24.0

- Plain `plan` ends with RUN, PROVEN and UNREACHED totals, estimated RUN minutes and
  the number of tasks without timing. Plan JSON is unchanged.
- `stats --never-green` lists selected tasks with no all-time green result, with optional
  `--set` and `--json` output. Existing timing and savings figures are unchanged.

## 0.23.1

- Plans inspect each distinct link set once, reusing the result across tasks. Execution
  still checks links again after tasks run to prevent publishing proof through an escape.

## 0.23.0

- Provider start and stop receive `PROOF_RUN_PID`, the proof process's pid, alive throughout
  provider use. Tasks cannot declare it and providers cannot export it.
- Unknown-field errors include the running proof version and suggest checking it against
  the dependency pin and running `bun install` if they differ.

## 0.22.0

- Optional task `timeout` budgets kill the entire process group and report a red budget
  failure. Interrupts retain incomplete semantics; timeout metadata does not enter keys.

## 0.21.2

- `run` reports cumulative progress after each task and ends its summary with outcome totals,
  including keyless `not recorded` outcomes. Incomplete tasks do not advance the done count.
- Task and provider log paths print as pasteable shell arguments, quoting metacharacters.

## 0.21.1

- Red task summaries name up to three tracked paths explicitly reported missing outside the
  sandbox selection, with a count of the rest. Unreadable logs leave reds unchanged.
- `why` labels current sandbox inputs as delivered and distinguishes keyed contributions
  from unkeyed and super-only exclusions.

## 0.21.0

- Root and included/generated `super-only` patterns exclude files from all task keys without
  representatives. Sandboxes retain exact bytes; fresh runs execute edits, dirty received inputs
  block publication, and `why` names the exclusions and policy transitions. `keyed` overrides,
  overlap with `unkeyed`, negations and unmatched entries are declaration errors.
- Existing unchanged-byte `carry: true` migration can adopt the policy with `rekey --apply`.
  Key scheme 4 and keys without the new declaration remain unchanged.

## 0.20.0

- `run --since <ref>` and `plan --since <ref>` leave unchanged unproven tasks UNREACHED.
  Reached tasks run; current proofs, contested keys and dirty/undecidable inputs keep their
  decisions. Unreached work starts no provider, records no result and earns no skip savings;
  it waits for the fresh super run.

## 0.19.3

- Dirty paths block publication only for tasks selecting them, including selected `unkeyed` files.
  Unrelated dirt permits proofs from `run`, fresh runs and `record`, including provider dependents.
  Runs warn before execution when initial dirt blocks requested tasks.

## 0.19.2

- A sandbox that cannot be removed no longer aborts the run: it warns with the task and path left
  behind, preserves task outcomes and lets remaining tasks finish.

## 0.19.1

- A failed provider start now ends the run summary, after every task line, with its exit code or
  problem, the number of tasks it blocked, its log path and the tail of that log. Each blocked task's
  `incomplete` line names the provider.

## 0.19.0

- A task can declare `carry: true`. `proof rekey` then carries its green to a changed key when `run`,
  `links` and dimensions match, every current input is byte-identical at the green's commit, no input
  was deleted and nothing contests it. It prints each carry and every added file, and nothing changes
  at plan time. `rekey` is now a permanent command.

## 0.18.0

- A task's key is now its tree-derived inputs plus declared dimensions. `env` only passes values into
  the sandbox, and `{dotenv}` inputs are accepted but ignored; use `links` for ignored files. Make a
  value a dimension if it changes what a task proves.
- Tasks with env or dotenv inputs re-key once. `proof rekey [--apply]` carries proofs that are still
  valid for this tree to their new keys, without running anything.

## 0.17.2

- `proof why` compares with the newest proof holding this machine's dimension values, and says so when
  none does, so one platform's record no longer hides another's cause.

## 0.17.1

- A declared link may be a symlink: an untracked path at or below a task's or generator's `links` is
  no longer an input, which failed generated declarations and left tasks undecidable.
- A `node_modules` shared with another checkout resolves workspace packages to this tree, not that
  checkout's source.

## 0.17.0

- `proof stats` and `--json` report this machine's generator cache hits, runs and median seconds when
  a project declares `generate`. Events stay local in the state directory.

## 0.16.1

- `proof lint` computes each task's selection once rather than per path: a synthetic 439-task repo
  went from 1.5 s to 0.3 s. Findings are unchanged.

## 0.16.0

- Root `generate: {run, inputs, links?}` keeps generated declarations out of git. proof runs the
  generator in a sandbox built from the tree it judges, including a ref or the index, and reads the
  files it writes to `$PROOF_DECLARATIONS` as included declarations. Output is cached by the
  generator's inputs. Failures are fatal, and declarations a dirty tree changes publish no proof.
- A repo should run `proof check` when its generator changes: a bug that drops an input is otherwise
  invisible until the super run.

## 0.15.0

- `proof stats --by <dimension>` splits each task's median and run count by dimension value. Results
  from before this release count under a no-value row. `proof stats --json` prints the report as one
  JSON document.
- Each result now stores its resolved dimension values, so a dimension must never print a secret.
  Task env values are still never stored. Schema stays 2, and older clients keep working.

## 0.14.1

- `proof`, `--help`, `-h` and `help` print the commands, `proof.yaml` fields, environment, exit codes
  and installed docs paths, with no git repo needed. `proof <command> --help` and `proof help <command>`
  describe one command. An unknown command lists the valid ones.

## 0.14.0

- A provider can declare `lane: <name>`. proof starts one instance per lane slot in use, only for
  RUN tasks, so tasks that would wipe each other's stack can run in parallel. Tasks needing it must
  declare that lane. A failed start retires its slot.
- Every RUN task in a declared lane, and a laned provider's `start` and `stop`, receive
  `PROOF_LANE_SLOT`. The name is reserved.
- `PROOF_LANES=name=N,...` replaces declared lane limits for a run. Slots and limits stay out of keys.

## 0.13.3

- Git-ignored files no longer count: globs see what git sees, and proof no longer lists them. An
  ignored literal input is a missing input; use `links` or `{dotenv}` for ignored files a task needs.

## 0.13.2

- `run` scans ignored files once rather than around every task, and builds sandboxes in one git
  batch: on a 414-task repo with 156,000 ignored files, about 50 s per task became under 4 s.

## 0.13.1

- A link from one declared root into another is no longer an escape, which rejected bun workspace
  links. A committed symlink whose relative target is in the same selection now reaches the sandbox.

## 0.13.0

- A provider `start` can write `NAME=value` lines to `$PROOF_PROVIDER_ENV`. Tasks needing that
  provider receive them, unkeyed, so clones with different addresses share proofs.

## 0.12.2

- Lines after the URL in the store file name the projects allowed to use it. Any other project
  stays on SQLite and says so once. A file with only a URL behaves as before.

## 0.12.1

- `plan` and `lint` cost about a third at 413 tasks: glob matches, selectors, resolved imports and
  Maestro flow reads are shared within one process. No key, decision or reason changes.

## 0.12.0

- Root `unkeyed` excludes shared files from task keys while preserving exact sandbox bytes;
  task `keyed` selects representatives. Declarations require a receiving representative for
  every excluded file. Closure traversal and dirty-input rules stay unchanged. `why` lists
  excluded files and explains policy changes. Existing keys stay unchanged without the policy.

## 0.11.2

- `import(...)` and `require(...)` text in strings, templates and comments no longer reads as
  an import; 0.11.1 fixed only statements. A computed call inside a template's `${}` now goes unseen.

## 0.11.1

- `plan --json` and `status --json` rows carry each decidable task's `key`, so a repo can prove a
  change left its keys alone even with no proofs stored. Undecidable rows have no key.
- Text inside strings and templates no longer reads as an import, which made tasks falsely
  undecidable. Type-only imports stay keyed.

## 0.11.0

- `proof run --jobs N` runs tasks concurrently. `lanes:` and a task's `lane:` cap a resource within a
  run, and `lane: solo` runs a task alone. Neither enters a key.
- A red or incomplete task keeps its log under the state directory, outside every worktree, and the
  summary prints the path. Logs stay on the machine. `run` output now reaches stdout from that one
  file: task stderr appears on stdout, and tasks see no terminal.
- `proof stats` reports median seconds, the current plan's estimate and time saved. `run` records
  each skip, in a table a 0.10.0 client ignores.
- `proof flakes` ranks tasks by contradictions. `proof invalidate` deletes proofs and audits it.
- `{path, dotenv-keys: true}` keys a tracked file's names. `{dotenv, exclude}` keys values from a
  checkout file, without ever storing them. A `:` in an `env` name now exits 2.
- `dimensions:` lets a repo key a task on a command's output, such as `xcodebuild -version`.
- The command reference moved to `docs/commands.md`. R15's ledger import, R18's repo adapters and
  R4's provider-key class are dropped from the requirements.

## 0.10.0

- Sets: a task's `sets:` and `--set <name>` for `plan`, `run` and `status`. Names are each repo's own.
- `proof run --staged` runs a commit hook on the exact staged bytes and may publish, so the push finds
  those tasks proven. A task with `needs` publishes nothing if an input differs from the snapshot.
- This repo uses proof for its own commit and push hooks; the README shows how.

## 0.9.0

- A `package.json` `version` value never enters a key, however the file is reached, so version bumps
  re-run nothing. A task that depends on it opts in with `{path: package.json, json: [version]}`.
  Keys change (scheme 4), so existing proofs re-prove once.
- `plan` and `run` are far faster on dirty trees with many closures: 29 s to 0.45 s on a 250-task fixture.
- `proof run --fresh` is the backstop: it runs every task regardless of proofs, one red never stops
  the rest, and a fresh red deletes that green everywhere at once. A task whose sandbox can't be
  built records `incomplete` and the rest continue. Scheduling it is the repo's job.

## 0.8.1

- A `package.json` reached only as resolver metadata keys just the members resolution reads, so a
  version bump no longer re-runs every `imports-of` task. One a source file imports, or a task
  selects by path or glob, still keys whole. Keys change (scheme 3), so existing proofs re-prove once.
- A comment such as `import (x)` no longer counts as a computed import.

## 0.8.0

- `proof status --ref <ref> [--json]`: proof state at any commit or tag, from its committed files
  and your declared env, with no checkout. Exits 0 when every task is proven, 1 otherwise.
- `proof why <task>`: the task's key parts, and exactly what changed since its newest proof, against
  the working tree as it is on disk.
- New proofs store one hash per declared env name, never a value, so `why` can name the variable
  that changed. Stores migrate on first use; older proofs say `env comparison unavailable`.

## 0.7.0

- Providers: `providers: {<name>: {start, stop?}}` and a task's `needs:`. `proof run` starts each
  provider once, only if a task that must run needs it, and runs `stop` once after the last
  dependent, also on failure and interruption. `plan` names the providers a run would start.
  Providers run in the checkout with the caller's environment; dependents keep their sandbox.
  Neither `providers` nor `needs` enters a key (R4). A failed start records its dependents
  `incomplete`, which contests no proof, and `run` exits 1 naming the provider.

## 0.6.0

- `{maestro: <flow.yaml>}` inputs: a journey keys its flow and every file reached through `runFlow`,
  `runScript` and `addMedia`, recursively, from git blobs at any ref. A variable path, a missing
  include, a repeated key or an unparseable flow makes the task undecidable, so it runs and says why.
  `proof lint` resolves Maestro entries and counts their closures as owned.
- `proof check` fails a case when a task is undecidable at its `from` ref, instead of counting the
  task as selected; such a case could pass without testing selection.
- The design's 14 selection cases all have green synthetic analogues. Journeys declare `$stack`, so a
  backend change re-runs them (requirements R4).
- The import, workspace and Maestro resolver tables run at push; the commit hook keeps the CLI suite.

## 0.5.0

- A shared Postgres store: set `PROOF_STORE` (or `~/.config/proof/store`) to a `postgres://` URL and
  every clone and machine sees the same proofs. The publication and contested rules are unchanged and
  run in one transaction per record; concurrent writers keep every result. A malformed store setting
  exits 2. The password never prints.
- A local replica: each machine keeps its own results in its SQLite file. When the store is
  unreachable, `plan` and `run` use them and say so; a contest seen online keeps a key unproven
  offline. Results recorded offline are not uploaded later.
- `proof doctor` reports the store, its reachability and schema version, and the replica path.
  `docs/store.md` is the operator guide: Postgres in Docker on loopback, exposed with
  `tailscale serve`, guarded by the Tailscale ACL and a password.
- The `proof` bin uses `env -S` so Bun never loads a repo's `.env`; BusyBox `env` (Alpine) lacks `-S`.

## 0.4.0

- `{imports-of: <entry>}` inputs: a TypeScript import closure computed from git blobs at any ref,
  following relative imports, workspace packages (`exports` resolved as Bun does), tsconfig `paths`,
  `baseUrl` and `extends`. Every `package.json` and `tsconfig.json` consulted is keyed. Anything it
  cannot follow (a computed import, an unresolved specifier) makes the task undecidable, so it runs.
- A linked `node_modules` (root or per-package) reaches workspace packages inside the sandbox, through
  the task's own keyed files, so tasks importing workspace packages can publish. An installed package
  that declares a workspace dependency still blocks publication.
- The commit hook runs the fast tests; `*.slow.test.ts` run at push and in the release suite.

## 0.3.0

- `proof run [--tasks ...]`: executes each RUN task in a sandbox holding only its selected inputs
  (exact bytes and modes), with the environment cleared to `PATH`, `HOME`, `TMPDIR` and its `env:`
  names, and records the result against the key captured before it ran. A proof is published only
  when the tree was clean and is unchanged after. It exits 1 on any red; an undecidable task alone
  does not fail the run.
- Interrupting `proof run` records the task `incomplete`, starts nothing more, and exits 130/143; a
  second interrupt kills the task's process group.
- `links:` symlinks untracked dependencies (`node_modules`, `.venv`) into the sandbox. A link that
  reaches tracked files, directly or through workspace symlinks or `.pth` entries, never publishes.
- A file's git mode is part of its key (scheme 2): every existing proof re-proves once.
- With a dirty `proof.yaml`, `plan` and `run` use the working-tree declarations and record nothing.
- proof works from any subdirectory of the repo.

## 0.2.0

- `proof check` and `proof plan` at app-a's size: 14 cases in 0.61 s (was 11.5 s) and a plan in
  0.24 s on a 10.8k-file, 230-task repo. Keys are unchanged from 0.1.0.
- JSON projections: `{path, json: [members]}` hashes only the named top-level members, so a
  version-only bump runs nothing.
- `env:` names enter a task's key as value hashes; values are never stored or printed.
- A duplicate key in any declaration or cases file fails loudly, with file, line and key.
- `proof lint` reads the staged index and reports unmatched inputs, unowned paths under the
  repo's `coverage:` globs, and invalid `exempt:` entries.

## 0.1.0

- `proof check <cases.yaml>`: each case's RUN set, computed from two refs' blobs and declarations
  (no checkout, no diff base), against its expectation.
- `proof plan [--json]`: RUN or PROVEN per task at HEAD, with a reason; any dirty input or
  declaration makes a task undecidable.
- `proof record <task> --outcome green|red|incomplete`: results in a local SQLite store outside
  the repo; only a clean tree publishes a proof.
- The contested rule: a red after a green makes the task run once more; a green restores the
  proof, a second red deletes it.
- Submodule pointers are inputs; a `.gitmodules` ignore setting cannot hide one.
