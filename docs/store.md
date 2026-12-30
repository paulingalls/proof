# Store operations

With a Postgres store configured, every result this machine records is committed
first to its local SQLite file, `proof.db` in its state directory, then to
Postgres. Both records carry the same metadata and timestamp, with independent
result IDs. SQLite stores only this machine's own results; reading a shared proof
does not import another machine's results. Online planning uses the shared answer,
even when an unshared green exists locally. An eligible local red whose share is
absent or uncertain vetoes a shared green after reconnect. This per-key veto
survives local proof deletion; incomplete results and dirty greens cannot clear
it. A clean local green clears it, as does confirmation that the red was shared.
Reconnection alone does not.

For `plan`, `run`, `record`, `status`, `why`, `flakes` and `stats`, a connection attempt has a two-second timeout. If
the store is unreachable at startup, during a read, or while publishing, the
command switches to the local replica and prints one line to stderr:

```text
store unreachable (<reason>); using this machine's own proofs
```

A result written after that switch says `not shared`. A result whose shared write
was attempted before connection loss says `sharing uncertain`: the shared
transaction may have committed. The command makes no further remote operations
or application retries. Fallback preserves task exit codes. Authentication,
schema-version and query errors remain errors (exit 2), even with usable local
proofs. The connection timeout does not bound a query on an established session
that silently stops responding.

The replica also remembers shared contests and confirmed proof deletions this
machine has observed through `plan` or `record` (including results published by
`run`). Observations attach to the local proof's result ID and retain the red's
commit and host, without importing its result. A remembered contest survives
reopening, offline use, and removal of the remote configuration. Incomplete
results and dirty greens leave it contested; the next eligible red deletes the
proof, and an eligible local green creates a fresh proof. Reading another
machine's later green does not clear the local marker. Shared absence alone is
not evidence of deletion: an unshared local green survives it. A confirmed
deletion is remembered by key regardless of timestamps across machines, so it
can require one extra run of a newer local green.

A red this machine never saw before going offline cannot be known locally. An
offline proof therefore cannot guarantee that the shared store has no newer red.
`proof run --fresh` is R10's backstop: it executes every selected task regardless of proofs.
An eligible fresh red deletes the proof immediately and writes a `super` contradiction in the
same transaction. A fresh green uses the normal clean-green publication path. Incomplete
results and reds over dirty selected inputs delete nothing. Ordinary reds retain R9's
contest-then-delete rule. Contradiction kind is unconstrained text; `super` needs no schema bump.

Deletion summaries name the task and key separately for local and shared commits. The store
returns confirmed deletion decisions after commit; a pre-run lookup cannot establish that a
proof was deleted. If a remote commit is lost, the summary reports `sharing uncertain` and
any confirmed local deletion, without claiming shared deletion. An offline fresh red's local
veto survives deletion and blocks a still-green remote after reconnect until a clean local
green or confirmed red share clears it.

A store may hold `manual` results and `manual` contradictions (`deleted_proof = 1`) written
by the removed `invalidate` command. `stats` and `flakes` leave them out.

Local result sharing queues, replays and uploads nothing on reconnect. Local proofs are never
copied to Postgres retroactively. A missed share costs another run. Without a
Postgres configuration, `plan`, `run` and `record` print no replica or sharing diagnostics.

New proofs store only `dimension:<name>` identities in `env_hashes`, with SHA-256 of each
selected dimension's trimmed stdout, captured with the key by both `record` and `run`.
Task env contributes no identities. `why` ignores those identities
in historical proofs and compares dimensions only. Scheme 4 and schema 2 remain unchanged.
Nullable `proofs.env_hashes` is JSON name/identity pairs: NULL denotes unavailable historical
metadata; `[]` denotes no dimensions.

Declared dimension values are non-secret facts: `doctor` prints them and their hashes are
stored. A dimension must not print a secret, even if its command reads ambient env. General
command output and logs remain excluded from result metadata; encrypted posted-job tails live
only in the shared jobs registry described below.

Executed attempts store nullable `results.cpu_seconds DOUBLE PRECISION` alongside wall
`seconds` in both Postgres and the local replica. Units are CPU seconds for the command and
its waited descendants; container, simulator and emulator workloads outside that process tree,
and provider starts, are excluded.
Both measurements belong to the same attempt, including strict-input retries and verified
flakes' separate red and green rows. Manual `proof record` rows have no CPU
figure. Rows written before the column existed are NULL, and older clients can still insert
by named columns without supplying CPU.

Every new result stores nullable `results.platform TEXT`, the platform it ran on; NULL means an
older client recorded it. The unchanged-red refusal reads it, and `stats --json` groups measured
attempt counts and CPU totals by it, using `unknown` for NULL platforms.

Executed tasks also store nullable `results.peak_gb DOUBLE PRECISION`, the largest memory their
processes held at once, and `results.held_seconds DOUBLE PRECISION` in Postgres
and the local replica: wall time from the first refused core claim to admission. Jobs and lanes before the first refusal and
provider starts are excluded. Time after refusal still counts while a cheaper task in
the same run holds the job slot. Overlapping tasks each count their wait, so sums are
task time, not elapsed time. Never held is 0; NULL means unmeasured (older clients,
manual `proof record` or a refusal still open when recording).
A verified strict-inputs flake stores NULL on its first row and the duration only on
its final row, counting one admission once. Held time never affects `seconds`, prices,
cores, keys or savings. Nothing is backfilled, and older clients keep inserting by named
columns without supplying it.

A new store is created at schema 2 with every table and column, under the schema
transaction/lock, by whichever command opens it first, `doctor` included. A store that exists
is not migrated: each `CREATE TABLE IF NOT EXISTS` leaves an existing table as it is. A store
last opened by 0.72.0 or later already has every column. One last opened by an earlier version
lacks some, and commands fail (exit 2) naming the missing column; open it once with a version
from 0.72.0 through 0.73.1, which still add them, or start a new store. A schema-1 store and
any other schema version are rejected, naming the stored and supported versions, without
changing history.

`why` reads surviving proofs across keys from the shared store when reachable, ordered by
finish time and result id, newest first. It selects the newest proof whose `dimension:` identities
in `env_hashes` equal this machine's current identities. Contested proofs remain comparison baselines;
legacy proofs with NULL `env_hashes` cannot match dimensions. With no match it uses the newest proof
overall and prints `no proof has these dimension values; dimensions differ; comparing with newest proof`.
Tasks without dimensions still use the newest surviving proof. Shared reads do not import remote
history into SQLite; offline explanations make the same selection from only this machine's proofs,
with the usual loud fallback.

New stores have no `skips` table, and runs write no skip records. Existing stores keep any old
`skips` table and its rows untouched; schema version stays 2.
`stats` reads results from one backend: Postgres while online, otherwise the local replica.
Shared history is not imported into the replica. Authentication, schema and query errors
still exit 2.

## Local generation costs

Generation events are appended to `generate-events.jsonl` in the state directory, one JSON
array per line: `[project, finishedAt, seconds]`. `finishedAt` is an ISO timestamp; `seconds`
is null for a validated cache hit and numeric for every run, successful or failed. Each
completed generator call appends once; concurrent commands append without rewriting history.
These events never reach Postgres or SQLite and are not in `proof.db`. They are not pruned;
deleting the file resets local generation figures. `stats` reads the declared project's events
in its calendar window, excluding its own declaration read.

## Start the host

Use Docker Desktop on the host Mac. Keep the first laptop on power and awake;
the later Mac mini must stay awake too. Arrange for Docker Desktop and Tailscale
to start after login before relying on this cache. A stopped or sleeping host
makes clients use their local proofs.

Set these shell variables first. Choose a fresh container and volume name and a
unique ownership label; keep the password outside the repository and shell history
(for example, `read -r -s POSTGRES_PASSWORD` in zsh). Export the variables.

```sh
export PROOF_CONTAINER=proof-store PROOF_VOLUME=proof-store-data
export PROOF_LABEL=proof.store=operator-owned PROOF_PORT=5432
export POSTGRES_USER=proof POSTGRES_DB=proof
# Set and export POSTGRES_PASSWORD privately before proceeding.
```

The following block is also executed by acceptance with scratch values. It uses
a single database owner: initialization needs CREATE TABLE privileges. The named
volume survives container replacement. The digest pins Postgres 17 Alpine.

<!-- proof-start -->
```sh
set -eu
: "${PROOF_CONTAINER:?}" "${PROOF_VOLUME:?}" "${PROOF_LABEL:?}" "${PROOF_PORT:?}"
: "${POSTGRES_USER:?}" "${POSTGRES_DB:?}" "${POSTGRES_PASSWORD:?}"
owned_docker() {
  actual=$(docker inspect --format '{{range $k, $v := .Config.Labels}}{{$k}}={{$v}} {{end}}' "$PROOF_CONTAINER")
  case " $actual " in *" $PROOF_LABEL "*) ;; *) return 1 ;; esac
  case "$actual" in *com.docker.compose.project=*) return 1 ;; esac
  docker "$@"
}
docker volume create --label "$PROOF_LABEL" "$PROOF_VOLUME"
docker run -d --name "$PROOF_CONTAINER" --label "$PROOF_LABEL" \
  --restart unless-stopped -p "127.0.0.1:${PROOF_PORT}:5432" \
  -e POSTGRES_USER -e POSTGRES_DB -e POSTGRES_PASSWORD \
  -v "$PROOF_VOLUME:/var/lib/postgresql/data" \
  postgres:17-alpine@sha256:266d3c257594e195b309ae9d1805e54c788f1d7b375f56bf6c367aac6c917e7b
attempt=0
until owned_docker exec "$PROOF_CONTAINER" pg_isready -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"; do
  attempt=$((attempt + 1))
  [ "$attempt" -lt 60 ] || exit 1
  sleep 1
done
owned_docker exec -u postgres "$PROOF_CONTAINER" sh -eu -c '
  printf "%s\n" "local all all trust" "host all all samenet scram-sha-256" > "$PGDATA/pg_hba.conf"
  pg_ctl reload
'
```
<!-- proof-end -->

Paste the block into a dedicated shell and keep that shell for the commands
below, which reuse `owned_docker`. It enables error handling with `set -eu`. If
startup fails, inspect and remove only your labelled resources. Never touch a Compose
container. Before subsequent `docker exec`, stop, restart or removal, inspect
`docker inspect "$PROOF_CONTAINER"` and confirm the ownership label and absence
of `com.docker.compose.project`; `owned_docker` above does that for execs.
Inspect a volume's labels with `docker volume inspect "$PROOF_VOLUME"` before
removing it. `docker rm -v` does not remove a named volume.

TCP readiness avoids the image's temporary socket-only initialization server.
The image defaults to `listen_addresses = '*'`; check the effective setting and
HBA after startup:

```sh
owned_docker exec -u postgres "$PROOF_CONTAINER" psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c 'SHOW listen_addresses'
owned_docker exec -u postgres "$PROOF_CONTAINER" psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c 'SELECT type, address, auth_method, error FROM pg_hba_file_rules'
```

The replacement HBA has no broad remote allow rule. Unix-socket administration
inside the container is trusted; TCP always requires a password. `samenet`
admits Docker's directly connected network. Docker Desktop rewrites source
addresses, so Postgres cannot enforce tailnet membership. Publishing only on
127.0.0.1 keeps the port off the LAN. Tailscale and its policy enforce membership.

## Expose only to your devices

Make the `tailscale` CLI available in your PATH (the Mac app also ships it at
`/Applications/Tailscale.app/Contents/MacOS/Tailscale`). After reviewing the
tailnet policy, run on the host:

```sh
tailscale serve --bg --tcp 5432 tcp://127.0.0.1:5432
tailscale serve status
```

This changes host configuration and is deliberately excluded from acceptance.
Use [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve),
not Funnel. Restrict TCP 5432 to explicit device sources in the
[tailnet policy](https://tailscale.com/docs/reference/syntax/policy-file).
For example, replace every documentation address below with your devices'
Tailscale addresses (including a representative excluded device):

```json
{
  "hosts": {
    "proof-host": "100.64.0.10",
    "own-laptop": "100.64.0.11",
    "own-desktop": "100.64.0.12",
    "excluded-device": "100.64.0.13"
  },
  "acls": [
    { "action": "accept", "proto": "tcp", "src": ["own-laptop", "own-desktop"], "dst": ["proof-host:5432"] }
  ],
  "tests": [
    { "src": "own-laptop", "accept": ["proof-host:5432"] },
    { "src": "own-desktop", "accept": ["proof-host:5432"] },
    { "src": "excluded-device", "deny": ["proof-host:5432"] }
  ]
}
```

Merge with the existing policy and run its policy tests before saving. Rules are
additive: an existing broad allow (including a grant) must not also admit other
nodes to this port. Verify doctor from an allowed device; verify TCP refusal from
an excluded tailnet node and a LAN-only device. Loopback acceptance proves none
of those network checks. Every TCP client still needs the database password.

## Configure clients and diagnose

The user config is `${XDG_CONFIG_HOME:-$HOME/.config}/proof/store`. Put the URL
alone on its first line, with no YAML and no `PROOF_STORE=` prefix. Optionally list
allowed projects on subsequent lines, using placeholders only:

```text
postgres://proof:PERCENT_ENCODED_PASSWORD@HOST.TAILNET.ts.net:5432/proof
project-a
project-b
```

Use the host's Tailscale MagicDNS name. Percent-encode reserved characters in
username, password and database name. Create the directory with mode 700 and the
file with mode 600 (`umask 077` before writing it). `PROOF_STORE` in the environment
takes precedence over the file and ignores its project list: it is an explicit request
for the remote. Do not commit either credentials or real names.

Names match the declared `project` exactly, including whitespace and case. Empty
lines are ignored; LF and CRLF line endings work. With no names, the URL applies
to every project as before. With at least one name, an unlisted project uses only
SQLite and opens no remote connection. Each command prints one line to stderr:

```text
store not used: project '<name>' is not listed in <file>; using this machine's proofs only
```

`doctor` instead prints that diagnostic on its `Store:` line, with empty stderr,
and checks SQLite: healthy SQLite and dimensions exit 0; failed dimensions exit 1.
The file URL must still be valid even for an unlisted project.

Older clients read only the URL and ignore the list. All worktrees declaring a
listed project name remain eligible; omit that name to keep all of them local.

Run `proof doctor` inside a repository with `proof.yaml`. It prints labelled
Store, Reachability, Schema version, Replica, Project and Bun lines, then a
`Dimension <name>: <raw value>` line for every declared dimension. A failed command prints
`Dimension <name>: unavailable (<reason>)` and the report continues. The URL is
redacted to protocol and host/port. An empty store initializes through the same
schema lifecycle as plan. Exit 0 means the store and all dimensions are available; exit 1 means
a dimension failed or a configured store is unreachable (with a reason and schema `unavailable`).
Doctor never substitutes
the replica's health for remote health. Authentication, schema and query errors
exit 2. With no remote configured it diagnoses SQLite; dimension failures still exit 1.

The SQLite filename is `proof.db` under `PROOF_STATE_DIR`, otherwise
`$XDG_STATE_HOME/proof`, otherwise `$HOME/.local/state/proof`. Doctor prints that
path even with no remote configured.

## Two roles: an owner and everyday logins

Give the store's tables to one owner role and let every host log in as a role that can only
read and write rows. Then no proof command, branch or worktree can drop or alter a table; before
this was set up here, a fault injected into a branch's setup code dropped a shared table for
every project.

As the owner, once:

<!-- proof-client -->
```sql
CREATE ROLE proof_client NOLOGIN;
GRANT USAGE ON SCHEMA public TO proof_client;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO proof_client;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO proof_client;
ALTER DEFAULT PRIVILEGES FOR ROLE proof IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO proof_client;
ALTER DEFAULT PRIVILEGES FOR ROLE proof IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO proof_client;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
-- Proof never deletes from these, and only the owner records applied statements.
REVOKE DELETE ON results, jobs, contradictions, log_readers FROM proof_client;
REVOKE INSERT, UPDATE, DELETE ON schema_stamps, schema_version FROM proof_client;
```
<!-- /proof-client -->

Then one login per host, so no password is shared between machines:

For Ubuntu workers, `scripts/linux-host.ts add <name>` automates the login and writes the machine's
store file. Keep the owner URL in the invoking machine's `store-owner`, mode 0600, and apply the
SQL block above first. Every add, including a repeat, checks that owner connection and
`proof_client` before provisioning. `store: tunnel` in the machine settings uses a separate Mac
launchd service to reach a loopback-only store. [Machine setup](machines.md) describes retry,
SSH trust and removal. The machine script never initializes or changes tables: schema setup
still goes through `scripts/apply-schema` from the releasing tree as described below.

For a host provisioned by hand:

```sql
CREATE ROLE proof_<host> LOGIN PASSWORD '<random>';
GRANT proof_client TO proof_<host>;
```

Put that login's URL on the first line of the host's `~/.config/proof/store`. Keep the owner's
URL in `~/.config/proof/store-owner` (mode 0600) only on the machines that release.

A proof version whose setup statements the store has not seen is refused for an everyday login:
`permission denied for schema public`. The owner applies them once, from that version's tree:

```sh
scripts/apply-schema
```

It runs `proof doctor` as the owner, which creates what is missing and records that version's
statements as applied. Do this before a branch that changes the statements first opens the store,
and at each release that changes them before the tag is announced. A version older than 0.73.1
applies its statements on every open and is always refused; upgrade it. The recorded mark is a
hash of the statements as that Bun prints them, so a host on a different Bun version may be refused
for a version already applied: run `scripts/apply-schema` once under that Bun too. An everyday
login can still delete proofs, workers, host minutes and shared declarations, which proof prunes.

## Back up and move hosts

Use the pinned container's tools, with the ownership checks above. Keep backups
outside the container and volume, with user-only permissions:

```sh
umask 077
owned_docker exec -u postgres "$PROOF_CONTAINER" pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc > proof-store.dump
owned_docker exec -u postgres "$PROOF_CONTAINER" createdb -U "$POSTGRES_USER" proof_restore
owned_docker exec -i -u postgres "$PROOF_CONTAINER" pg_restore -U "$POSTGRES_USER" -d proof_restore --exit-on-error < proof-store.dump
```

The last two commands rehearse restoration into a fresh database. Compare result,
proof and contradiction counts with the source and run doctor against that
database. For migration, start the pinned image on the new host with a fresh
named volume, transfer the dump privately, and restore into its empty database
with the same `pg_restore` command (substitute its database name). Configure its
loopback publish, Tailscale Serve and policy, then change the MagicDNS host in
clients' user config and run doctor. Avoid writes during the final dump/cutover
if retaining every shared result matters. Keep the old volume until verified.

Starting empty is also valid: initialize a fresh volume, update clients, and run
doctor. Lost cache history costs reruns, not correctness. Local results are never
uploaded retroactively, including after a host move.


## Shared job registry

Opening a shared store adds `jobs`, `workers` and `generated` in place in the existing schema transaction.
Schema version stays 2; schema-2 clients such as v0.14.1 can still read and record results using
syntax they understand. Older parsers do not accept the new `platforms` declaration field.
SQLite replicas hold neither jobs nor workers. Opening a pre-registration registry adds
`workers` without changing jobs or results. Older clients ignore the additive table.
`workers.no_room TEXT` is nullable: v0.60.2 workers omit it on registration and read as having
room; v0.60.2 posters ignore it and continue posting and waiting.
Result/proof publication remains in the existing tables; finishing a job alone does not publish
a proof.

The registry records a decimal-string identity, project, commit, task, content key, platform
list (JSON text), poster host and ISO posted time. Nullable claim host/time, outcome,
finishing host/time carry the worker lifecycle. Outcome is `green`, `red` or `incomplete`;
terminal rows require finishing host and time, while open rows carry neither. Open means
outcome is NULL, including claimed jobs. A unique partial index on project/key prevents
concurrent posters creating a second open job. Existing rows retain their identity, commit,
platforms, price and poster; terminal attempts do not prevent a later post.

Logical open identity is project/content-key/job-kind, plus the target for targeted jobs.
Ordinary rows retain their original
physical keys and platform tokens. Fresh rows use `fresh:<content-key>` in `jobs.key` and
`fresh:darwin`/`fresh:linux` in the platform JSON list. Content keys are hex, so the namespace
cannot collide. The existing `jobs_open_key` index and its predicate stay unchanged, including
older posters' explicit ON CONFLICT target. An ordinary open row coexists with a fresh row;
a repeat fresh post finds the existing fresh row even while claimed. Older workers' plain
platform containment filter cannot match fresh rows. Jobs alone translates storage rows back
to content keys, real platform names and job kind for CLI callers. No prefixed key reaches
proofs or results. Fresh and ordinary jobs use the same claim, renewal, expiry and finish.
Both carry the poster public key and encrypted failure tails through the same path.
Targeted ordinary rows use `on:<platform>:<content-key>` and the sole platform token
`on:<platform>`. They deduplicate separately per target, including while claimed, and coexist
with plain ordinary and fresh rows. Only current ordinary workers of that platform match the
token; previous-release platform containment queries and fresh workers cannot see it. Jobs alone
decodes the target alongside the plain key and platform. Workers select at most one identity
per task per batch, taking the targeted identity first and leaving the other for the next batch.
Targeted execution bypasses proof reuse per job while retaining ordinary publication and red
semantics; other tasks in the same batch keep their own decisions. Results store the real
executing platform and plain content key, so a green remains reusable everywhere. No schema,
priority class or second queue is added.

Posted jobs also have nullable `log_public_key`, `tail_payload`, `tail_reason`, `tail_path`
(TEXT) and `tail_created_at` (TIMESTAMPTZ), added on shared-store open. The poster sends its
RSA-3072 public key; deduplication keeps the original recipient. Its private PEM stays in
`<state directory>/job-logs/private.pem`, mode 600 in a mode-700 directory. Key loss makes
old tails unreadable. Anyone with that key or access to displayed output can read what a
test printed, including sensitive data.

Only red jobs and incomplete jobs with a retained task log send tails, bounded to 200
lines and 65,536 UTF-8 bytes including cut marker and display newline. Every tail uses a
fresh random AES-256-GCM secret and nonce; RSA-OAEP/SHA-256 wraps the secret. The JSON
envelope contains only base64 wrapped key, nonce, tag and ciphertext. Worker encryption
precedes the token-guarded terminal UPDATE, so outcome and payload become visible together.
No readable log text enters Postgres; no tails enter results, proofs or SQLite. Ordinary
runs and local worker log retention are unchanged. Green jobs send nothing. Older posters
without a key send no tail. Another state directory cannot decrypt the original recipient's
tail and gets an explicit posting-host-only message.

Absent-tail reasons distinguish legacy posters, no capture, expiry and exhausted leases with
no worker result. Payload creation is stamped with `clock_timestamp()`. Whenever jobs are posted, by `post` or an offered run,
an UPDATE clears envelopes older than seven days by database time and their path metadata,
retaining the timestamp, expiry reason and job row. There is no local copy or background expiry service.

The registry has nullable `price DOUBLE PRECISION`, `class TEXT`,
`expected_seconds DOUBLE PRECISION`, `peak_gb DOUBLE PRECISION`,
`task_container_gb DOUBLE PRECISION` and `container_gb DOUBLE PRECISION`; nothing is backfilled.
Post and offer compute needs once from committed declarations and shared history:
price is the ordinary core-budget price including needed providers; `expected_seconds` remains
nullable for existing stores and is no longer written. Peak GB is the recent measured process
peak alone; task container GB is
the task's own `container-gb`; container GB is the task's own plus one instance of each needed
provider's declaration. Missing measurements or declarations remain NULL. The accepting host
judges a job by the peak against process memory and `container_gb` against the container ledger
on every platform. `task_container_gb` is still written for workers older than this release, which
add it to process memory on Linux. A worker older than `task_container_gb` reads the peak
alone, and a job posted before it carries its own containers inside `peak_gb`. Providers without a container declaration
add no reservation. Class accepts `normal` or `background`; current post and offer always supply it, defaulting
to normal. A normal repost promotes only an unclaimed background row in one guarded update;
background never demotes, and claimed jobs keep their class. Workers admit each job under
its own class, sharing one budget, provider lifetime and container reservation per run.
Background jobs rank as normal ten minutes after `posted_at`. NULL class runs as normal;
NULL needs stay unknown. Older workers ignore the extra columns.
Older writers omit these fields. Version 0.52 workers count NULL price as one core;
current workers use posted estimates for placement, while admission uses current run history
and provider costs.
Reposting retains the original needs and commit even when history has changed.

`post` uses the shared store directly and refuses missing/excluded configuration or failed
initialization/proof reads instead of falling back. Its local replica still supplies the
existing local-red veto during proof decisions. Jobs are never copied to SQLite, replayed
or cancelled on interruption. Losing Postgres loses pending requests as well as proof history.

Whoever can write to the store can have workers run a repository's commands at a commit.
Store writers must be trusted with that authority. Workers extend this registry and
publish proof through the existing result store.


Workers list all eligible open jobs under the backend's project transaction lock, in
`posted_at, id` order, assigning no token. Selection prefers normal work (background becomes
normal under the background-trickle rule), then the oldest commit with a fitting own job,
then the oldest commit with any fitting job, then the oldest commit. The listing query marks
a job own when no worker of this project and kind on another platform, seen within the last
90 seconds, has a platform the job lists. Encoded platforms distinguish ordinary and fresh
work. Nothing is stored for this rank; older workers choose as before. Within a run, own jobs
precede shared jobs of the same class, retaining pending solo precedence and falling back
when own work cannot start. Class, ten-minute intent and background trickle keep precedence.
This changes no prices, forbids no shared work on Macs, and never interrupts a running commit.
Commit age is its oldest eligible job in that class. Fit uses a pruned core-budget snapshot
including measured busy cores and its empty-ledger oversized exception, plus the container owner's
capacity and reservations. NULL dimensions impose no constraint. Published `no_room` is a
quarter-second diagnostic, never a placement input.

An eligible job older than ten minutes wins oldest-first ahead of fit. The selecting worker
tries only that job until it starts or is taken, keeping its core and container waiter turns.
The budget's empty-ledger exception and the container limit's oversized clamp allow it alone.

Workers fetch and prepare the chosen commit before admission. During execution one batched
eligibility read, at most every 250 ms and fresh on the first pass, removes taken jobs before
any reservation. A store failure stops claims loudly. The conditional claim remains atomic
and authoritative; a takeover after the read still releases any reserved cores and runs nothing.
Waiting jobs remain open, and short completions free room without waiting for long siblings.
The ordinary budget owns prices, oversized admission, turns and holding diagnostics.
Unlaned provider startup holds only its initiating job; other dependents stay open until it
settles. No provider starts for an unclaimed job, including a laned dependent.

Nullable `claim_token` identifies each individual claim, including repeated claims on the
same hostname. Finish, release and renewal require both the job ID and token while still
open. Transactions end before execution starts. A release clears claim host, token, claim
and renewal times; finishing records the per-task outcome and finishing host/time as soon
as that task completes. An invocation remembers returned jobs so it cannot immediately
reclaim them. Listed jobs share one run/provider lifetime. An idle worker with no listed job
fitting current execution needs reconsiders open work every 250 ms. This reconsideration yields
for a different commit; otherwise its run, admission turn and holding diagnostic continue.
The existing admission escape can still end an idle run to release provider memory that
would block the work it waits for. An
old-job intent prevents yielding. Active jobs and provider startup retain the checkout;
provider teardown finishes before a switch. Further runs of the prepared commit reuse its
checkout and declarations; dimension values reset per commit. One checkout cannot run two
commits at once. A draining worker never lists again after giving its list back.

Jobs use a required shared Store; execution opens its own ordinary Store so local fallback
continues to retain results during an outage. A green result acknowledgement is insufficient:
work confirms the uncontested proof in Postgres for the posted key. Unconfirmed results
return their claims; confirmed shared incomplete results terminate as incomplete. Reused
shared proofs name the proving host, while executed outcomes name the worker host.
Fresh workers take only fresh jobs and use existing fresh run execution and super publication.
Their jobs finish from their own execution, even when another host proves the key while the
task runs. Fresh jobs store NULL rerun_reason; run-time fresh decisions supply the fixed reason
when rerunning red. Ordinary workers take only ordinary jobs. Release
retries reopen the registry connection and never announce success while it is unavailable.

Nullable `rerun_reason` carries the poster's explicit unchanged-red override. Its update
and worker claims use the same project transaction lock, so an unclaimed job can gain a
reason but a claimed job cannot silently lose or replace its worker's reason. All jobs of one
posting invocation are written in one transaction under that same lock, using the existing
unique-index deduplication path, so workers never list half a posting.

Nullable `renewed_at` (TIMESTAMPTZ) and nonnegative `lease_lapses` (INTEGER, default 0) are
added idempotently without a schema-version change or timestamp backfill. `claimed_at`
remains the claim time. Claim, renewal and expiry use Postgres time; a missing renewal time
ages from `claimed_at::timestamptz`. Claims expire at age >= 90 seconds. The same conditional
UPDATE runs before listing or claiming project jobs and before reading watched jobs. It counts
each lapse once, clears recoverable claims, and finishes the third lapse `incomplete` with the
last claimant's host and a terminal timestamp. Exhaustion creates no result or proof.
Voluntary returns do not increment the lapse count.

The worker renews every held (ID, token) pair in one conditional UPDATE every 20 seconds.
Renewal and finish share the ownership predicate: until expiry actually revokes its token,
a holder can still renew or finish. Concurrent expiry rechecks the committed row, so it
cannot reopen a renewed or replacement claim. Renewal shutdown awaits the in-flight query
before closing or replacing the registry connection. Renewal outages are reported and
retried, whatever the error: none is evidence that another worker owns the claim. Tasks are not
killed when the lease runs out, because an outage would then cost every running task, while a
second execution costs one.

Clean worker exit and handled SIGINT/SIGTERM/SIGHUP release unfinished owned claims after
ordinary run teardown. Ownership loss from renewal, finish or release reports a takeover
and removes that held identity without announcing a finish or return. It does not fail the
worker or count toward its exit status. A late result is still published through the ordinary
result store; the replacement alone can finish the job, once. SQL failures remain errors.

### Worker registration

Postgres `workers` has primary key `(project, host)`, plus platform, positive `BIGINT` capacity,
nonnegative double-precision claimed cores, `proof_version`, `seen_at TIMESTAMPTZ` and
nullable `no_room TEXT`. A non-null value is the worker's opaque reason for holding off;
null means no overloaded-host diagnostic. The heartbeat's CoreBudget measures CPU idle;
under 10% idle publishes claimed cores, measured busy cores and CPU count. A refresh clears
the reason when idle recovers. Explicit `PROOF_CPUS` disables measurement and this reason.
The initial row has no reason until the first heartbeat. The text is diagnostic: placement
and reservation use the shared max-of-claimed-and-(measured-plus-young-claims) fit rule, not the registered text.
Work upserts immediately and on the existing 20-second renewal tick, including while idle.
Capacity and claimed cores come from the host's pruned CoreBudget snapshot. The version comes
from the installed proof package, not the consumer checkout. `seen_at` uses `clock_timestamp()`;
live means strictly newer than store time minus the same 90 seconds used for job leases.
Doctor shows stale rows as lost with their last seen time; post uses only live same-project
rows of the requested kind for advisory platform warnings and minute waiting lines.
Doctor appends `; no room: <reason>` for any worker with a stored reason. Minute lines name
matching held workers as `<host> (<reason>)`. A busy worker still supports its platform.

Ordinary registration rows remain byte-compatible. Fresh registrations store
`host = fresh:<hostname>` and `platform = fresh:darwin` or `fresh:linux`, preserving the existing
`(project, host)` primary key and older upsert targets. The platform token identifies the kind;
Jobs decodes the real hostname/platform and kind for doctor and support warnings. A real hostname
cannot contain `:`, reserving this namespace. Claim hosts, result hosts and finishing hosts are
always real hostnames. Older posters cannot mistake fresh-only registrations for ordinary support.
The milestone decodes these physical prefixes and groups both kinds under the real host,
labelling fresh support while listing capacity and claimed use once across projects and kinds
(the maximum live samples, never their sum).

Clean stop deletes only that host/project/kind registration after draining claims. SIGKILL leaves it to age out;
a restart upserts the same row. Multiple processes of one kind on one host/project share a row and do not
add host capacity; stopping a sibling removes it until the survivor's next tick. Registration
failures are loud; transient heartbeat outages use the existing renewal warning and retry.
Old workers register nothing and keep working. No rows are copied to the SQLite replica.
