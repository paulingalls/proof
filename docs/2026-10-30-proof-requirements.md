# `proof`: requirements for the builder

You are building `proof`, a small open-source package. It tells anyone working on a repository exactly
which tests and gates must run after a change and which are already proven, and it shares that proof
across clones and machines. Build it with xp-plugin (slates, cards, reviews, lands) in its own new
repository. This document is your requirements. Its decisions are Paul's (the owner), made on 2026-10-29/30.
Review them once before you plan. If one is wrong, say so and why, and ask Paul; don't silently
deviate. Two longer documents hold the reasoning and detail, and you should read both:

- **Design:** `docs/2026-10-29-test-proof-design.md`
  (inventory, measurements, model, CLI, build-vs-adopt). Where it conflicts with this file, this file wins.
- **Adversarial review:** `docs/2026-10-29-test-proof-design-answers.md`
  (answers to the design's open questions, and what the design gets wrong).
- **Why ten earlier attempts failed:** `gh issue view 200 --repo paulingalls/xp-plugin --comments`.

> **Names are anonymized.** `app-a` is the large private monorepo that motivated `proof`;
> `app-b` is a smaller one. Paths, commits, task ids and measurements are real; product-specific
> names inside them are substituted.

## 1. The goal

In Paul's words: "only running what actually needs to run after a change, nothing extra", and
"anyone working on this project knew what needed to be tested and what didn't."

Paul, 2026-11-02: `run --since <ref>` and `plan --since <ref>` bound unproven work to what
the change reaches. An otherwise `no proof for key` task with an identical key at the ref is
UNREACHED; it waits for the fresh super, which never uses `--since`. Proof identity and store
state do not change. Environment alone does not drive selection: both keys use dimension
values computed now from their respective declarations, without recorded values.

**Customers on day one:**
- **app-a** (`app-a`): a Bun and Python monorepo with about 230 tasks.
  Those span Bun and pytest units, DB tests, lint and typecheck, about 100 bash `verify-*.sh` gates (many against
  one shared Docker compose stack), Cucumber, Playwright web journeys, Maestro iOS and Android journeys, and a
  super test that runs everything from scratch four times a week. Pushes take 12-17 minutes on an M-series Mac
  and about an hour on an Intel Mac. On 2026-10-29 a push re-ran 83 gates when exactly 1 could be affected.
- **app-b** (`app-b`): a smaller Bun monorepo (Expo mobile, web,
  server, Python), about a dozen tasks.

**The lesson that shapes everything:** app-a has five overlapping reuse and selection mechanisms
(about 5,500 lines). Each was built by a locally correct card, and none met the goal. So:
- one mechanism per job
- every adoption step deletes what it replaces
- "done" is the requirement check below passing, never "the mechanism exists"

## 2. Definition of done: the requirement suite

The suite is a list of real app-a commit pairs with the exact task set each must run. Section 1.2 of the
design lists 14 cases. Each pair's real diff replays at current HEAD under current declarations, because old
trees have none (Paul, 2026-10-31). A path missing at HEAD fails its case. Examples:
- a `CHANGELOG.md`-only change runs nothing
- one gate script runs that gate
- a `packages/db` query runs the DB tests and the stack gates that declare it
- a mobile component runs its journeys only
- a dirty tree with one untracked doc runs nothing
- a fetched tag runs nothing

It is red today. `proof check <cases.yaml>` runs it in seconds. Expected sets that depend on declarations not
yet written are confirmed with Paul when the declarations land.

**Amendment, Paul, 2026-12-29:** Remove `proof check` from the product; keep the key-selection oracle in test support. This supersedes `check` in the command list and setup advice below.

**The rule for every card:** it names the suite cases it turns green, and it may turn no green case red.

The package has its own tests for its own behaviour, on synthetic repos it builds in temp directories.

## 3. Requirements

### The model
- **R1. Two homes.**
  - What a task depends on is declared in the repo: `proof.yaml`, plus optional `proof.d/*.yaml`, versioned
    and reviewed. Alternatively, root `generate: {run, inputs, links?}` produces included declarations
    in a temporary sandbox; the generator and its inputs are versioned and reviewed instead of its
    output (Paul, 2026-11-01).
  - What has been proven lives in one shared store.
  - "What must run" is one deterministic lookup: the same tree and declared dimensions give the same answer on any
    clone or machine.
- **R2. No diff base.** A key is computed from the tree itself, never from a diff against a merge-base or
  branch point. This removes app-a's root cause: `scripts/static-gates.sh:2` diffs against
  `git merge-base HEAD origin/develop`, so a branch's first change re-runs on every later push. A key must
  also be computable for any ref without a user checkout (`git ls-tree`), for release freshness.
  A ref with generated declarations runs that ref's generator on that ref's input bytes in a temporary
  sandbox (Paul, 2026-11-01).
- **R3. A simple key** (Paul: "as simple as possible, so it covers the cases that make sense but not too many,
  or the key becomes useless"). It is a hash of:
  - task id
  - scheme version
  - the declaration's *meaning* (not its YAML text, so cosmetic edits don't re-prove)
  - the content of the task's tree-derived inputs: blob hashes of derived and declared files and projections
  - declared dimension identities

  Nothing else goes into the key.
  - **Amendment, Paul, 2026-12-27:** task `{generated: glob}` inputs contribute sorted
    relative YAML paths and exact whole-file text from root `generate` for the judged tree,
    reused from the same cached output every declaration reader uses. Matching files are delivered
    outside checkout paths through `$PROOF_DECLARATIONS`. Unmatched output and generator source
    identity do not enter the task key. Comments and formatting in matched output do.
    Carry requires every current selected generated file to match historical output exactly;
    every historically selected name must still exist in current output. Dirty generated output
    continues to block publication, including changes outside the selected globs.
  - **Amendment, Paul, 2026-12-27:** `{names: glob}` inputs contribute the sorted matching
    paths instead of content or mode, for tasks and generators, including through named sets.
    Files are delivered with their real contents. Ordered plain `!` negations remove matches;
    an overlapping plain input retains content identity in either order. Adding, deleting or
    renaming a match changes identity; committed byte edits do not. A task reading those bytes
    retains green until the fresh super. Dirty selected inputs still RUN and block publishing
    under R8, unchanged.
    **Withdrawn by Paul, 2026-12-27:** the sole consumer dropped this form after tracing
    its generator's byte reads; no consumer remains. Reading those bytes could retain false
    greens after committed changes. The form is removed in 0.49.0.
  - **Amendment, Paul, 2026-11-02**, relayed by app-a's lead and confirmed to this project's
    lead ("ok, let it know"): `rekey` is permanent. An explicit boolean task `carry: true`
    permits carrying its newest surviving green with this machine's dimension identities
    across declaration changes to an unproven current key. Require a clean tree, available
    source commit C, equal `run`/`links`, equal dimensions, unchanged current input modes and
    blobs (projection-only paths compare members), and no deletion of C's selected inputs.
    Inputs merely no longer declared may carry. Read C's declarations from C, including its
    generator through the existing cache. Refuse contested sources and vetoed destinations.
    Print each carried task, C and every added input file; default to dry run, `--apply` writes
    an ordinary proof referencing the existing result. No change at decide time: R1/R2 stand.
    `carry` does not enter keys. Tasks without the opt-in retain only the env-move rekey path:
    a file absent from the historical sandbox could change test discovery and what ran.
    This extends rekey and deletes no mechanism; it avoids rerunning green journeys solely
    because selection was tuned.
    **Withdrawn by Paul, 2026-12-28:** no project ever ran `rekey`. The command goes in 0.72.0;
    a changed declaration reruns its tasks once. `carry` is accepted and ignored until no project
    declares it, then refused. `dotenv-keys`, which no project used, goes with it.
  - **Amendment, Paul, 2026-11-02:** `env` is a sandbox pass-through allowlist only.
    `{dotenv}` remains accepted but is ignored: changed values or an unavailable file cannot
    change a key or decidability. Remove it and use `links` for ignored-file access.
    Tracked `dotenv-keys` remains tree-derived. Keep scheme 4: no-env and dimension-only
    keys stay unchanged.
  - Paul, 2026-10-30: `package.json#version` is excluded at every depth and through every selection
    route, including direct imports, paths and globs. An explicit `{path: package.json, json: [version]}`
    opts in. For a whole-selected valid JSON object, key exact bytes with only the first
    `"version": <parsed version>` value blanked; retain layout and every other member. Adding or
    removing the member changes those bytes. No depth scanner: an earlier nested version with the
    same value is an accepted rare corner under the 99% rule. Invalid JSON and valid non-object JSON
    keep whole-byte identity only where the file already keys whole; explicit projections and
    resolver metadata retain their current failures. Sandboxes always hold exact original bytes.
    For plain `plan` and `run`, staged or unstaged version edits RUN, while `why` reports no inputs
    changed. Under `run --staged`, a version-only index retains the key its commit will have.
  - Paul, 2026-12-22: exclude proof's own pin in every `package.json` and `bun.lock` at
    any depth. Blank every exact `"@pi-innovations/proof"` member's string or one-line array
    value before whole-file hashing or JSON projection, retaining all other bytes, including
    layout and member presence. Aliases such as `proof-last` stay keyed. A lock without the
    pin retains its Git blob identity; scheme 4 stays. Explicit projections cannot opt in.
    Generator identity and rekey's historical whole-blob comparisons stay exact. Sandboxes
    retain original bytes. Dirty rules stay as for version: uncommitted edits RUN without
    publishing; `run --staged` retains the key. Adoption invalidates pin readers once.
    Accepted risk: execution changes in a proof release retain old greens until the fresh super.
  - Paul, 2026-10-31, relayed through app-a's lead: "If it's referenced by everything, then
    you only need to test a couple things to verify it. If it works there, it works everywhere."
    Confirmed directly: a common dependency's change is verified by a couple of tests of items
    using it, which validate that its contract still works.
    Root `unkeyed: [paths/globs]` excludes matching files from every task's key, including
    projections and files reached through `imports-of` and `maestro`; task `keyed` restores
    their existing contributions for representatives. Traversal continues through excluded
    files, so their imports still key. Sandboxes retain exact bytes, extending the existing
    key-versus-sandbox split. Environment values do not enter keys. No key-scheme change; without
    `unkeyed`, keys are unchanged. R8's dirty-input rule still applies, and R10's fresh super
    run is the backstop.
  - Paul, 2026-11-02: test-only edits may wait for the super. Root
    `super-only: [paths/globs]` uses the same exclusion as `unkeyed`, without a keyed
    representative. It excludes whole-file and member contributions, retains exact sandbox
    bytes and traversal, and leaves keys unchanged in repos without the declaration.
    `why` identifies received files as `super-only`. The first adoption changes affected
    keys; `carry: true` with `rekey --apply` may migrate unchanged inputs under the existing
    carry rules. Inputs changed since the green refuse with `input changed`.
    A repo listing its flows narrows design case 6 (a flow edit runs its journeys).
    Paul, 2026-12-15: a super-only flow edit runs nothing and waits for the super; an edit
    to any other flow still runs its journeys.
- **R4. Providers govern lifecycle, never keys.** Providers are the shared stack, a test database, the iOS app
  build and the web export. They start only when some RUN task needs them. A task's key holds the task's own
  inputs, never a provider's whole input set. A stack gate's inputs include a coarse named set `$stack` (the
  backend source it exercises). Environment values do not enter keys.
  - **Amendment, Paul, 2026-12-29:** provider commands have limits: 45 minutes to start,
    five minutes to stop, and a declared `start-timeout` override for a start. The start limit
    includes waiting within the command and never enters task keys. Paul agreed ("yes, I agree
    with all those recommendations") to the lead's recommended limits; the wording here is the lead's.
  - **Amendment, Paul, 2026-12-27:** `stop` may run in a later proof process than
    `start`, may run after a start that did not finish, and must succeed when there is
    nothing left to stop. Before an attempted start, proof records any stop locally,
    without provider exports. The next run in that checkout retries dead owners' stops
    before starting providers, supplying the original owner pid and lane slot. Failed
    recovery is reported with its log and retained for retry; missing checkouts are
    reported once and discarded without executing their commands.
  - **Amendment, Paul, 2026-12-27:** a provider may declare `cores`, a positive finite number,
    including fractions. Each task that needs it adds that cost, once per needed provider,
    to its own R13 historical CPU price (one core without history, minimum 0.1) for the
    lifetime of its task claim in the shared core budget. No claim belongs to a provider;
    its start, stop and idle time between tasks are uncounted. A provider shared by concurrent
    tasks declares each task's share. Admission, oversized-task progress and waiter rules
    are unchanged. `cores` never enters keys; R3 still keys selected declaration bytes.
  - **Amendment, Paul, 2026-12-28:** a provider may also declare `start-cores`, claimed with its
    `memory-gb` by each instance only while its start command runs, under the ordinary admission
    rules (the claim itself is replaced by the 2026-12-29 amendment below). This replaces
    "its start ... uncounted" above for providers that declare it. A posted
    job's price is at least that figure. It never enters keys. Paul: "yes, split start and run for
    phones. may be useful for other things too where there is a big startup cost".
  - **Amendment, Paul, 2026-12-29:** a task claims everything it needs at once, when it starts: the
    larger of its own price and the highest `start-cores` among the providers it must start. When the
    last start ends the claim falls to the task's own price, and it is kept until the task ends. While
    a task waits, for room or for a start another task is making, it holds nothing. Paul agreed ("yes,
    I agree with all those recommendations") to the lead's recommendation; the wording here is the
    lead's, and so are the rules that follow from it, in `docs/commands.md`.
    Container memory follows the same rule: a run reserves the containers it has up and no more,
    which replaces reserving their total before the first, below. A run holding some never waits
    for more; it stops them, gives all back and joins the line, so no two runs wait for each other.
  - **Amendment, Paul, 2026-12-28:** a provider or a task may declare `container-gb`, a positive finite
    number: the peak memory of its containers. Where Docker runs in a VM, a run reserves its containers'
    total before starting the first, within three quarters of Docker's memory, in order of arrival; a
    larger run runs alone. `container-gb` never enters keys. Paul asked for it to work accurately, and
    for a first version the same night, corrected afterwards from recorded use.
  - **Amendment, Paul, 2026-12-29:** Linux uses the same container reservation ledger, with a
    default limit of three eighths of the host's memory (6 GB on 16). This supersedes the VM-only
    reservation rule above and the Linux task-container process charge in the 2026-12-28 placement
    amendment below. `PROOF_CONTAINER_GB` still overrides the limit. Shared providers reserve once
    per instance, through the end of stop; task containers reserve once in this ledger. The current
    free-memory check remains separate. The Mac container and process-memory limits are unchanged.
  - **Amendment, Paul, 2026-12-28:** a provider may declare `memory-gb` beside `cores`: the memory it uses
    outside its tasks' process trees, as a simulator or emulator does. Each task that needs it adds it to
    its recorded peak, once per provider, in its claim and its posted job. It never enters keys. Paul:
    "full metadata so workers can make smart decisions".
  - Paul, 2026-10-30: drop the provider-key class (absent, dummy or real). Real keys run only in
    the super run, which ignores proofs, so a dummy green cannot stand in for a real run.
    A class in the key would hide super reds from dummy proofs and prevent reuse of super greens.
    Provider exports do not enter keys.
  - Journeys (native and web) exercise the running backend, so their inputs include `$stack` too: a backend
    change re-runs them. Never a stale PROVEN; a repo narrows `$stack` per journey if that costs too much
    (Paul, 2026-10-30, resolving design §4.2 against §1.2 cases 4, 7 and 10).
  - **Amendment, Paul, 2026-11-01:** a repo may rely on representative gates for backend changes,
    so journeys, images and other gates that share `$stack` need not re-run (R3's `unkeyed`). A
    backend change that breaks only those stays green until R10's super run. That run is the
    backstop and must run regularly; a miss it finds becomes a representative or a selection case.
    Cases 4, 7 and 10 stand at their narrower sets: 69 to 6, 276 to 7, 80 to 7 tasks.
  - **Amendment, Paul, 2026-11-02:** stack environment and dotenv values no longer key
    tasks. Keys cover tree-derived inputs and declared dimensions only; `links` supplies
    ignored-file access and `env` forwards caller values into sandboxes.
- **R5. Derive, then declare.**
  - **Derived:** the import closure, from the language's own tooling rather than hand-written globs:
    Bun/TypeScript via `bun build --metafile` or the TypeScript program (honouring tsconfig paths and workspace
    packages), Python via a static import graph (for example grimp).
  - **Declared on top:** what imports cannot see, such as runtime-read files (fixtures, prompt assets, SQL),
    spawned scripts, env names, Maestro flow includes, and named sets.
  - **Shipped with the core:** the adapters for `imports-of` (TS and Python), `maestro` flow closure,
    `dotenv-keys` and `json` projection.
- **R6. Environment classes are minimal.** No dimension enters a key by default: OS, CPU architecture and
  Bun version do not change these results, and the Intel Mac (on an older macOS) shares every proof with the
  Apple-silicon Macs (Paul, 2026-10-29). A repo declares a dimension only for tasks whose results it changes,
  such as Xcode and the simulator runtime for native journeys; an Xcode update then re-proves those journeys,
  with no override.
  A proof is consumable only on a machine that evaluates the task's dimensions to the same values; a machine
  that cannot evaluate one cannot consume that task's proofs (Paul, 2026-11-02).

### Enforcement and correctness
- **R7. Enforce declarations, never trust them.**
  - **Host, static and private-container tasks** run from a sandbox containing their derived and declared
    inputs plus root-delivered snapshot files.
  - **Workspace packages must be sound:** a workspace dependency's source enters the closure and the sandbox. It
    is never reached through a `node_modules` symlink back into the real tree. The design's own `bun:db` example
    misses `packages/shared`, which 485 files import.
  - **Shared-stack tasks** get script-side sandboxing plus the coarse `$stack` set.
  - **A missing input fails loudly.**
  - Paul, 2026-10-31, relayed through app-a's lead: every file matched by root `unkeyed`
    must be received by at least one task whose `keyed` matches it; a `keyed` match outside
    `unkeyed` is a declaration error. Entries matching no file and negation entries are errors.
    All commands reading declarations enforce this before task selection, including included
    tasks. R10's fresh super run checks the representative assumption.
  - Paul, 2026-11-02: `super-only` needs no representative. Its patterns must match files,
    negations are errors, overlap with `unkeyed` is an error, and task `keyed` cannot match
    a super-only path. Included/generated files add to the root list as for `unkeyed`.
    Every declaration reader validates the current or target ref before selecting tasks;
    an undecidable historical since baseline runs, and unavailable historical rekey
    declarations refuse carry.
  - Paul, 2026-11-02: root `delivered: [globs]` supplies matching tracked snapshot files to
    every task sandbox independently of selection, beyond input negations, without adding
    key inputs. Delivered-only files ignore working dirt and untracked matches; staged runs
    use the captured index. Also-selected paths retain selection's bytes and key policy,
    including unkeyed/super-only exclusions. Delivery skips paths at or under task links;
    existing link trust and sandbox refusals stand. Included/generated files add to the root
    list. Every declaration reader rejects negations and unmatched patterns against its own
    tree before selecting tasks. Generators receive selection only; provider mismatch checks
    compare selection only, while providers run in the checkout. `why` counts tracked matches
    once per distinct pattern before selection/link exclusions. Delivery alone confers no
    lint ownership. Paul accepts that an undeclared read can retain a green until the fresh
    super, to stop false reds from undelivered files. Missing selected inputs still fail.
- **R8. Fail safe, never silent.**
  - An undecidable task runs: a glob that matches nothing, an unknown adapter, a dirty tracked input. `plan`
    prints why for every task. With `--since <ref>`, only an otherwise `no proof for key`
    decision may become UNREACHED when its complete key equals the ref's key. Current dirt,
    undecidability, untrusted links, contested keys and valid proofs keep their decisions.
    Absent tasks or undecidable inputs/declarations at the ref run and say why; an unknown ref
    fails loudly. Unreached unproven tasks, including red-only keys, wait for the fresh super.
    `--since` bounds selection, not proof identity; it cannot combine with `--fresh` or `--staged`.
  - Paul, 2026-11-02: selected paths only. Dirty selected inputs (including `unkeyed` and
    `super-only`) prevent that task publishing; unrelated dirt does not. Dirty declarations and HEAD moving during a task
    still prevent publication. `record` follows the same rule. The `run --staged` exception stands:
    Paul, 2026-10-30, an immutable index snapshot may publish.
  - Committed super-only edits preserve a task's proof. `--fresh` executes their new bytes.
    A new task still needs a proof for its own key. Under `--since`, an unproven task with
    only super-only changes is UNREACHED; an existing valid proof stays PROVEN.
- **R9. Red against a stored green: contested.**
  - When the newest result for a key is red, that key is never PROVEN.
  - A contested key runs once: green restores the proof, a second red deletes it.
  - An incomplete or killed run contests nothing.
  - `proof flakes` ranks tasks by contradictions.
  - A flake is re-run alone; never serialise a whole tier for one flake.
  - Logs stay on the machine except for the encrypted posted-job tail exception in R13.
  - **Amendment, Paul, 2026-12-17:** once no proof remains, a newest clean red at the
    unchanged key is REFUSED. The contested execution above stays exempt. Only clean
    green/red history counts; incomplete and manual results contest nothing, so a clean
    red followed only by incomplete results stays REFUSED. Dirty or undecidable keys run.
  - **Amendment, Paul, 2026-12-28:** such a red refuses a run only if it failed on this host's
    platform or on one the task's `platforms` lists in this checkout: "yes, that works". Each
    result records its platform; a red without one refuses everywhere.
- **R10. The super test is the backstop.** It runs every task fresh, and records each task's result
  independently so one red doesn't hide others. A fresh red against a stored green for the same key deletes
  that green everywhere and records a contradiction. Its greens publish proofs under R8, like any other run.
  - **Amendment, Paul, 2026-12-17:** `--fresh` is exempt from unchanged-red refusal.
    When it reruns a red key, its result stores `fresh: scheduled fresh run` as rerun_reason.
    Consumer run-set names grant no exemption; those sets must use `--fresh`.
- **R11. Running-stack reuse is modelled.** A run brings the stack up once for all its stack tasks. A stack
  already running is reused only if its identity matches the current tree's.
  - Paul, 2026-11-01: a provider declaring `lane:` starts once per slot in use; a provider
    without `lane:` still starts once per run.

### The store
- **R12. Postgres in Docker** (a pinned image, never a Homebrew service).
  - **Where:** on Paul's M3 MacBook first, which stays awake on power; later the Mac mini, never asleep.
  - **Address:** a Tailscale MagicDNS name.
  - **Network:** Postgres listens on all interfaces inside Docker, published only on `127.0.0.1:5432`.
    The host exposes it with `tailscale serve --bg --tcp 5432 tcp://127.0.0.1:5432`; a Tailscale ACL
    limits port 5432 to the user's own devices. `pg_hba.conf` uses
    `host all all samenet scram-sha-256`. Tailscale and the loopback publish enforce tailnet membership
    (Docker Desktop hides client addresses); Postgres always enforces the password.
  - **Connection string:** from the environment or user config, never in the repo.
  - **Amendment, lead proof-mini, 2026-12-30:** a worker machine outside the tailnet may reach
    the store through an SSH reverse tunnel that `scripts/linux-host.ts` sets up (Paul agreed to
    that sprint the same day). Postgres is still published only on `127.0.0.1`, and still
    checks a password: one restricted login per machine.
  - **Moving hosts** is `pg_dump`/restore, or starting empty: it's a cache, so loss costs time, never
    correctness.
- **R13. Metadata only:** task, key, outcome, host, commit, seconds, timestamps,
  dimension hashes and contradiction records. Never logs or output: app-a's logs can contain
  private personal data.
  - **Amendment, Paul, 2026-12-27 (posted-job tails):** "the logs are important for debugging since
    the failures happen elsewhere, but I agree that at times something sensitive might slip into the
    log"; approved: "rewrite the card for the encrypted design as you suggested". Failed posted jobs
    only (red, or incomplete with a worker log) may store an encrypted tail readable only with the
    posting host's private key, never readable log text. Each posting host creates one owner-only
    private key in its state directory on first post and sends its public key with each job; workers
    use Bun's built-in cryptography and a fresh secret per tail. No key means no tail; green means
    no tail. At most 200 lines and 65,536 UTF-8 bytes, counting the cut marker and display newline;
    an overlong line keeps its suffix and is marked cut. Tails expire after seven days by store time
    whenever jobs are posted, by `post` or an offered run; job rows remain (Paul, 2026-12-28, on
    moving this off every shared-store open, which cost each command a store update: "Yeah, that's
    fine"). A task declaring `logs: local` sends no tail and
    this field, like `platforms`, is not keyed; its worker log path and reason may be plaintext
    metadata so the poster can name them. Ordinary run results and SQLite hold no log text. Lapsed
    leases without a worker result report that no log reached the store and why. Anyone with access
    to the posting host's private key or displayed output can see what a test printed; encryption
    does not sanitize it.
  - **Amendment, Paul, 2026-12-28:** the encrypted tail is readable by every machine connected to
    the store, not only the poster: "yes, all my machines". Each posting or working host registers
    its public key, and a tail's secret is wrapped for each key registered when the task fails. A
    refusal for another machine's red prints that tail. Limits, expiry and `logs: local` stay.
  - **Amendment, Paul, 2026-12-29:** Remove the task field `logs`; every task sends ordinary failure tails. This supersedes `logs: local` above.
  - **Amendment, Paul, 2026-12-27:** the seconds a task waited for the host's core budget are permitted result metadata (`held_seconds`): from its first refused claim to its admission, summed over reacquisitions. Older and manually recorded rows carry none.
  - **Amendment, Paul, 2026-12-26:** per-attempt CPU seconds are permitted result metadata,
    paired with that attempt's wall seconds. CPU includes waited descendants. Historical
    pricing uses the 90th percentile of recorded CPU seconds divided by positive wall seconds
    across timed greens carrying CPU; older and manually recorded rows carry no CPU figure.
  - **Amendment, Paul, 2026-12-28:** pricing uses the highest of a task's last ten such greens (all
    of them when fewer), replacing the 90th percentile of all of them, so a changed task's price
    follows it. Memory claims use the same rule.
  - **Amendment, Paul, 2026-11-02:** new proofs store only `dimension:` identities in
    `env_hashes`; `why` compares dimensions only. No schema change; historical rows stay.
  - **Amendment, Paul, 2026-11-01:** declared non-secret dimension values may be stored per
    result. This is a scoped exception for dimension stdout declaring facts, not general command
    output. A dimension must not print a secret, even when reading ambient env. Task env values,
    dotenv values, logs and general command output remain excluded; never env values.
  - **Amendment, Paul, 2026-12-17:** an explicit `--rerun-red "<reason>"` permits an
    unchanged-red rerun. Its one-line reason (nonblank, at most 200 Unicode code points)
    is shared result metadata in nullable `results.rerun_reason`; logs remain local.
- **R14. A local fallback.** Each machine keeps a local SQLite replica of its own results. When the store is
  unreachable, `plan` falls back to that machine's own proofs, otherwise runs everything, and says so loudly.
- **R15. The store absorbs the history** that app-a scatters today: per-task timings, flake history,
  contradictions, and release freshness ("every journey green at this tag" is a query).
  Ledger import dropped 2026-10-30: no current consumer needs it (the lead's reading; Paul may correct it).

- **Amendment, 2026-12-27 — shared job registry beside R12–R15:** the shared Postgres
  store also carries requests for workers to run repository tasks at a commit. Jobs record
  project, commit, task, content key, eligible platforms, poster host/time, claim host/time,
  outcome and finishing host/time. SQLite holds no jobs. The additive migration keeps schema
  version 2 and permits existing schema-2 clients to keep reading/writing results.
  `platforms` is a nonempty list of `darwin`/`linux` without repeats, scheduling only:
  `platforms` never enters keys; R3 still keys selected declaration bytes. Without it tasks
  run only where invoked and are never posted. `post` requires a shared store, a clean tree
  and HEAD contained in a remote-tracking branch; missing/excluded/unreachable stores refuse
  instead of falling back. It posts selected non-PROVEN tasks with plan's keys, at most one
  open job per project/key (claimed is still open), and names skipped tasks and reasons.
  Keyless selected platform tasks fail before inserts.
  **Amendment, Paul, 2026-12-27 — taking jobs:** unchanged reds are posted only with an
  explicit rerun reason, recorded with ordinary results as for `run --rerun-red`. Post names
  refusals, posts eligible siblings and exits 1 for any refusal. A worker owns a clean project
  checkout and requires shared storage. It atomically claims host-eligible jobs of the earliest
  posted commit in grants sized to host room, fetches and checks out the commit detached, then
  uses ordinary run eligibility and execution. Mismatched or unavailable
  keys return unclaimed and are excluded for this invocation. Dimension values reset per
  commit. A job becoming PROVEN finishes green naming the proving host; unchanged reds
  finish red unless a rerun reason is carried. Green requires a confirmed shared proof of
  the posted key; local-only or uncertain results return their jobs. Per-task outcomes, not
  an aggregate run exit, finish jobs. `work --once` drains eligible work, exiting 0 for green,
  1 otherwise, or 2 for operational failures. Without it workers wait. Handled signals and
  clean exit release unfinished claims. Killed-worker recovery is a separate card released
  with this one. `--wait` watches newly posted and found-open jobs, reports
  outcome/finishing host once each and unclaimed counts by exact platform list each minute,
  exits 0 for all green or 1 otherwise, and leaves jobs posted on interruption. Registry
  outcomes use `green`, `red`, `incomplete`; proof state still comes from `status --ref` and
  the existing result/proof store. Whoever can write to the store can have workers run a
  repository's commands at a commit. Worker execution follows through the same registry.

  **Amendment, lead decision, 2026-12-27 — fresh posted runs:** `post --fresh` posts
  selected platform tasks even when PROVEN and refuses combination with `--rerun-red` as
  run does. Ordinary and fresh open jobs for the same project/content key coexist; each
  kind deduplicates its own open requests. `work` takes only ordinary jobs; `work --fresh`
  takes only fresh jobs and uses run's existing fresh mode for the whole run, including
  super publication and the fixed unchanged-red reason. A fresh job finishes from its own
  worker's execution even if another host proves the key during that run. Existing clients
  cannot claim fresh jobs; ordinary open-job uniqueness and older ON CONFLICT targets stay
  compatible. Both kinds share the jobs table and existing lease lifecycle, including log
  tails. A host serving both uses two clones sharing its core budget and admission turns;
  no queue preference rule is added. `post --fresh --wait` reports those jobs' outcomes and
  hosts and succeeds only for all green. Registration and doctor identify the kind a worker
  takes, with both kinds independently visible on the same host. Platform support warnings
  match kind. The milestone counts fresh job hours under the content key and real host.
  A task never meets state built for another commit, and nothing a run wrote survives it;
  providers own transient service state and cleanup, while installed dependencies and proof
  records retain their existing lifetimes.

  **Amendment, Paul, 2026-12-28 — named-platform validation:** "no, proof should count
  everywhere or we won't get any value running on a different platform like linux. instead
  lets let runs target a platform like simplyhuman suggested. Then when a project gets a red,
  they can validate it where the red occurred."
  `run --on darwin|linux` forces selected tasks to execute on that platform: here when it
  matches, otherwise through the existing offer lifecycle, with no local fallback. Every
  selected task must declare the target; otherwise exit 2 before executing or posting.
  `post --on` always posts. Ordinary target workers take these jobs, fresh workers do not,
  and older workers cannot see their encoded platform token. Execution intent belongs to
  each targeted job, superseding the worker-wide fresh rule above only for targeted jobs;
  plain ordinary decisions and fresh super publication remain unchanged. These results are
  ordinary, store the executing platform, and green proves the unchanged key everywhere.
  The target extends the fresh job encoding in the same queue, with normal priority unless
  background is requested. Run refuses combination with fresh, staged, since, strict-inputs
  or immediate priority; post refuses fresh. No hint or automatic routing follows a red.

  **Amendment, Paul/card review, 2026-12-27 — registered workers:** running workers record
  host, project, platform, host capacity, sampled host claimed cores, installed proof version
  and store-clock seen time in additive Postgres-only rows keyed by project/host. The existing
  20-second lease tick refreshes idle workers too; the existing 90-second lease lifetime
  defines live workers. Clean stop removes the row, lost rows remain diagnostic, and restart
  replaces the host/project row. Doctor lists only its project's live and lost workers.
  Post warns once per unsupported posted platform list without refusing the post. Old workers
  remain operational without registering. The milestone compares posted-job result hours
  with all task-hours per host in seven days beside live worker capacity.

  **Amendment, Paul, 2026-12-28 — real load:** "we can use any machine that has open CPU
  cycles". A worker claims no posted job while its host's one-minute load is at or above 1.5
  per CPU (`PROOF_MAX_LOAD`). A host's own runs, and jobs it posted, are never held by load. The lead (proof-mini)
  adds: a worker without room for five minutes claims one job, or a job that only loaded hosts
  can run would never finish.
  **Amendment, Paul, 2026-12-28 — an overloaded offer:** "I have no idea why we would run the
  tests in two places". This replaces "never held by load" for an offered run: while its host is
  at or above `PROOF_MAX_LOAD`, `run --offer` leaves each unclaimed task that a live worker on
  another host with room can take to that worker. Tasks only this host can run still start
  here. After a minute without progress on those hosts, or on losing the store, the held tasks
  start here. A plain run, and a posted job claimed by its own host's worker, are still never
  held by load.
  **Amendment, Paul, 2026-12-28 — one load rule:** "every machine should be consistent as to how it
  accepts load, it should not care where the job was requested, and the job requester should not
  care where the job was accepted". This replaces the two amendments above.
  **Amendment, Paul, 2026-12-28 — measured CPU budget:** approved with "yes, card the budget
  change and start it tonight". This supersedes the load gate in the one-load-rule amendment.
  Normal and background tasks fit beside the larger of the ledger's claimed cores and measured
  busy cores (one minus idle share over the existing ten-second window, times host CPU count)
  plus the cores of claims younger than that window. This covers the recorded burst before
  new tasks appear in the measurement; ten seconds of double counting is accepted.
  **Amendment, Paul, 2026-12-29 (local) — count young claims once:** asked "Make the
  double-counting fix, so new tests aren't counted twice?", Paul approved with "yes".
  This supersedes the accepted double counting above: add only the unseen part,
  `price × max(0, 1 - age / ten seconds)`, with the existing fixed ten-second window.
  A task that uses no CPU for its first seconds and then bursts is under-counted for the rest
  of its window, so a short overload is possible. Older versions sharing the ledger keep their
  own rule. Claimed cores, memory, waiter order, classes, solo and `PROOF_CPUS` stay unchanged.
  Claim times default to zero for older binaries, so the burst remains among older workers until
  they upgrade. Tasks taking more than ten seconds to begin using CPU outlive their stamps;
  the window is not widened without a measurement.
  An empty ledger admits one task whatever the measurement; immediate tasks still bypass holds
  and retain claims. Memory, waiter order and classes stay unchanged. Provider `start-cores`
  and worker job choice use the same fit. There is no five-minute worker bypass.
  Explicit `PROOF_CPUS` fixes the budget: measurement is disabled and the host is never
  overloaded. Otherwise overloaded means under a tenth measured idle, owned by the CPU sampler;
  it controls shortest-eligible ordering and the registered diagnostic. Holds and registration
  give claimed cores, measured busy cores and CPU count. Load average no longer controls
  admission; the removed `PROOF_MAX_LOAD` is ignored even when invalid.
  The supplied nine-hour record on 16 CPUs (30-second samples) showed 12–15.6 busy cores per
  hour beside 5–11 claimed; under 5% idle in 29–84% of samples, with about seven priced cores.
  A hand-started native Release build used 12 cores at 0% idle with nothing claimed. Eight
  workers claimed twelve jobs in sixteen seconds after one idle moment; one job started at
  load 110 and ended at 832 with two timed-out tests. These are the supplied observations,
  not new measurements by the builder. Accepted weakness: the larger-of rule under-counts
  when claimed tasks use less than their price while outside work is heavy; no per-claim
  CPU sampling is added.
  **Amendment, Paul, 2026-12-28 — immediate local checks:** "commit hooks run all the time,
  we should just let them run locally and be part of the ambient load"; "if we block commits
  we block everything". This is the immediate exception to the one load rule above.
  `run --priority immediate|normal` defaults to normal, except `--staged` defaults to immediate;
  an explicit priority overrides that default. Immediate tasks start without overload, core,
  task-memory or waiter-order holds, record their ordinary claims, and leave other runs'
  waiter places unchanged. Container reservations and within-run solo ordering still apply.
  The first line names immediate. Unknown priorities, immediate with `--offer`, and priority
  on `post` exit 2; the queue has no immediate class. Commit hooks should last at most
  60 seconds and mostly skip proven tasks.
  **Amendment, Paul, 2026-12-28 — background local work:** "we should make nightlies probably
  a lower priority vs wait on/live runs". `run --priority background` and
  `work --priority normal|background` select local admission; workers default to normal and
  refuse immediate. Normal core waiters pass background waiters; normal waiting container
  reservations pass background waiting reservations, never held ones. Running tasks continue.
  Arrival order holds within a class. After ten minutes from its first request, a background
  waiter joins the end of the normal line, ahead of later arrivals. Retries do not reset age.
  Workers never queue for container memory, so that line's promotion applies to local runs.
  `--fresh` implies no class. Background run and hold lines name the class and that it is behind
  normal work. With room for everything neither class waits. Background with `--offer` or on
  `post` exits 2 until posted-job priority ships; the offered nightly script stays normal.
  **Amendment, Paul, 2026-12-28 — posted class and needs:** "we should make nightlies probably
  a lower priority vs wait on/live runs"; "good plan" for promotion by a normal post.
  Posted-job priority now ships, superseding the temporary post/offer restrictions and worker
  flag above. Post and offer accept normal (default) or background; immediate stays refused.
  Each job stores nullable class, expected median seconds, measured peak GB plus its own
  container GB, and container GB for itself plus one instance of each needed provider.
  Missing figures are unknown. One calculation serves both posters. Older rows run as normal
  with unknown needs; older workers continue to list and claim. A normal post or offer promotes
  a shared unclaimed background job atomically; nothing demotes it and a claimed job keeps its
  class. Each candidate uses its own class in the accepting host's core and container lines,
  with one budget, reservation and provider lifetime per worker run. A background candidate
  ranks as normal ten minutes after posting. Held reservations stay held. Delete the unreleased
  work priority flag: it decides no job's class. The offered nightly now passes background.
  **Amendment, Paul, 2026-12-27 — claim sizing:** a worker claims only the jobs its host
  has room to start. The poster stores each job's existing budget price using the committed
  declarations and history available at posting, including needed providers.
  Older jobs without a price count as one. An empty core ledger admits one oversized job.
  **Amendment, proof-m3 and proof-mini, 2026-12-27 — claiming per job:** workers list one
  commit's eligible jobs, fetch and prepare it before claiming, then reserve ordinary run
  cores and atomically claim each job only when it can start. Queued jobs stay open; short
  completions admit more work while long siblings run, and each completion updates its job
  immediately. During shared provider startup only its initiating job is held. A lost claim
  returns cores and starts no task or provider. One checkout still serves one commit at a
  time. The fixed roster shares one run/provider lifetime; after it ends work lists the same
  commit again before taking the next earliest commit. A later posting waits for that run.
  Post makes all jobs of one invocation visible in one project-locked transaction. Post
  keeps writing price for 0.52 workers; this version does not read it. This amendment
  supersedes finishing a whole granted batch before claiming again, snapshot pricing and
  the room-snapshot/earliest-commit/`--once` statements in the following Card decisions,
  the claim-before-checkout ordering in taking jobs above, and "prepares a claimed commit"
  in checkout preparation below. Ordinary core-budget admission, turns and holding output
  now own room waits, including `--once`. Paul's words remain unchanged.
  **Card decisions, 2026-12-27:** sizing uses a pruned room snapshot, not a host reservation;
  ordinary execution still controls admission. Scan fitting jobs within the earliest eligible
  commit and wait there if none fits, without bypassing it for another commit. `--once`
  waits for room while eligible jobs remain.

  **Amendment, Paul, 2026-12-28 — work that fits:** "I don't remember talking about
  batches, lets just be smart about how we schedule things ... scheduling them each as
  their own proof job". This supersedes the fixed-roster/prepared-commit preference and
  ignoring posted estimates in the 2026-12-27 claiming-per-job amendment above. Choose
  among open eligible jobs: normal before background (background counts as normal after
  ten minutes), then the oldest commit having a job that fits, otherwise the oldest commit.
  Fit uses the core budget's own pruned snapshot rule, including measured busy cores and admitting one
  oversized job on an empty ledger, and the existing container capacity owner. Unknown
  dimensions are unconstrained. Posted needs guide placement; current history and provider
  costs still control admission.
  **Amendment, Paul, 2026-12-29 — own platform first:** "Can each machine first take the
  jobs no other machine type can run?"; jobs waiting over ten minutes still go first:
  "yes, lets try to get more stuff on linux". A job is own when no live worker of the same
  project and kind on another platform can run it, using the existing 90-second liveness
  interval. Within a class choose the oldest commit with a fitting own job, then the
  existing fitting-commit order. Within that run offer own jobs to admission first in the
  same class, retaining pending solo precedence. An own job that cannot start does not
  block shared work that fits. Normal/background classes, background trickle and ten-minute
  intent retain precedence. Ordinary and fresh kinds remain independent. No prices change
  and no rule forbids Macs taking shared work. Never leave a running commit for another
  commit's own job: "if a worker is busy wiht a commit, its busy with a commit. why would we
  stop it?" Older workers' job choice is unchanged.

  **Amendment, Paul, 2026-12-28 — a job is judged by what the accepting host will claim:**
  approved. The row carries the measured peak GB and the task's own container GB apart, replacing
  the combined peak above; each host adds the containers by its own rule, on Linux only, through
  the function its budget uses (superseded on Linux by the 2026-12-29 container amendment: the
  task's containers go to the container ledger, not process memory). A Mac no longer passes over a
  job it has room for.
  A job older than ten minutes wins oldest-first ahead of fit on a host that can run it
  alone under those same oversized rules. Its worker takes nothing else until it starts
  or ceases to be open, retaining its turns in the core and container lines.
  **Amendment, Paul, 2026-12-29:** a worker holding container memory it cannot use gives that
  memory back before keeping any turn. Paul: "yes, a stuck worker may lose its place in line once
  when it gives memory back".
  Keep the checkout and providers while a job runs or a listed job fits. When idle with
  none fitting, reconsider open jobs at most every quarter second; yield for a different
  commit, otherwise retain the run and its waiter turn. Provider teardown finishes before
  switching. Refresh eligibility in one batch before reservation attempts, at most every
  quarter second, with a fresh first pass; already-taken jobs cost no room or waiter turn.
  The conditional claim remains the authority for a takeover after that read. Published
  `no_room` is measured over a quarter second and is diagnostic only. A draining worker
  claims nothing more, does not list again after yielding, and exits after held jobs finish.

  **Amendment, Paul, 2026-12-29 — posted background jobs trickle:** "wait at most 10 minutes
  for one to start, with the hope that the will trickle out as they go, but at least one will
  be running every 10 minutes". This supersedes unconditional posted-background promotion
  and age-based host reservation above. Only the oldest background job in a worker's eligible
  listing ranks as normal after ten minutes since the later of its posting and the project's
  latest retained background claim timestamp, including completions across commits and hosts.
  Released or lapsed claims cease to count as starts. All other background jobs stay background.
  Only a job ranking as normal may retain the host by age; a later background start can remove
  that intent while the job stays open. This earns the next available turn with room, not an
  unconditional wall-clock start deadline. With no normal contention background jobs start
  as fast as room allows. Several hosts may each start one at the same moment. A background
  run's own waiter promotion is unchanged.

  **Amendment, lead slate review, 2026-12-27 — checkout preparation:** root-only
  `worker: {setup: <command>, inputs: [<patterns>]}` prepares a claimed commit before
  includes and generated declarations are read. The command, ordered plain patterns/`!`
  negations, and selected tracked paths, modes and contents form its identity. Each checkout
  remembers only its current successful preparation; identical identities skip setup, while
  changed commands, patterns or selected contents run it again. Without a worker declaration,
  no setup runs. Unknown members, non-string/empty commands, projections, named sets, unmatched
  patterns and empty selections are refused by work and lint with worker context. Setup
  output follows generator logs: retained on failure, deleted on success. Before any attempt,
  remove the previous success record because failure can leave partially changed dependencies.
  A failing setup leaves the listed jobs unclaimed, records no success or task result and runs
  no generated declaration/provider/task code; disposition follows the amendment below.

  **Amendment, lead, 2026-12-29:** a setup that fails, unless the worker itself is being
  stopped, declines that commit's listed jobs locally for ten minutes from each failure, names
  the commit, retry delay, exit and retained log, and the worker goes on. After expiry, the same
  IDs become eligible in the same process, subject to polling and capacity; key declines remain
  for the process lifetime. The timer does not keep the process alive; `--once` exits 1.
  A new worker process can retry sooner. Newly posted IDs remain immediately eligible.
  Operational errors still exit 2.

### The interface
- **R16. The CLI** follows design §4.6:
  - `plan`, `run`, `why`, `status --ref`, `record`, `invalidate`, `flakes`, `stats`, `check`, `lint`, `doctor`, `post [--set <name> | --tasks <id> ...] [--wait] [--fresh | --rerun-red <reason>]`, `work [--once] [--fresh]`
  - `plan --json` is for wrappers and hooks
  - `why <task>` shows the key's parts and which inputs changed since the newest proof
  - `run` exits nonzero on red or interruption, not on undecidable alone: it runs in commit hooks, where the
    tree is dirty by default, so an undecidable task that ran green is reported, never failed (Paul, 2026-10-30).
  - **Amendment, Paul, 2026-12-17:** REFUSED appears in plan and status. Run starts
    nothing and records nothing for a refusal, continues the selection, exits nonzero and
    counts refused separately from red. The reason names the red's commit, host and time,
    plus the newest retained matching local red log when present. Plan counts REFUSED;
    `--since` UNREACHED wins. `--rerun-red` does not force PROVEN or UNREACHED work;
    invalid reasons or combining it with `--fresh` are usage errors.
  - **Amendment, Paul, 2026-12-27:** `proof host` reads `host.yaml` beside the store
    configuration and keeps one `proof work` (or `work --fresh`) running per listed clone, restarting it on
    exit, including version changes. It does not clone, install, fetch or follow branches.
  - **Amendment, Paul, 2026-12-30:** Only the explicit `proof host add <worker> <repo-url>
    <absolute-path> [--fresh] [--tools <script>] [--env NAME[=VALUE]]...` clones and installs:
    it runs optional project tools before the declared worker setup, includes the project in an
    existing store project list, and appends the host entry. The running host still does not
    clone, install, fetch or follow branches. Adding prints the drain/restart instruction without
    stopping workers itself.
  - **Amendment, lead proof-mini, 2026-12-30:** `host add --branch <name>` picks the branch a
    worker is set up from, for a project whose default branch has no worker setup yet.
  - **Amendment, lead proof-mini, 2026-12-27:** `run --offer` is opt-in. It posts only
    selected keyed RUN tasks declaring `platforms` and contributes local cores through ordinary
    admission; exact originating-run claims ignore platform restrictions, worker discovery does not.
    Local-only tasks start alongside offered work. An open job is joined; a claimed job stays in
    the selection, prints its host (including a worker on the offering host), and is polled without
    local core admission. Its green/red/incomplete counts and private red tail are the run's;
    a released or expired job can return to local execution. Providers follow local demand and
    restart when returned work needs them. PROVEN/REFUSED tasks are not posted, rerun reasons
    come from decisions, and keyless RUN tasks explain their local execution. A changed selected
    key runs here and cannot finish the old job green. Dirty tracked/untracked files, HEAD absent
    from remote-tracking branches, missing/excluded shared storage or unreachable storage explain
    a plain-run fallback. Mid-run store loss explains local execution of all outstanding work,
    leaves held/uncertain claims to lease expiry and accepts no late remote completion for
    requeued tasks; job state alone cannot establish a green proof. Healthy-store interruption
    returns this run's claims after draining work; no jobs are withdrawn and SIGINT/SIGTERM exit
    130/143. Offering pushes no commit. Combining it with `--staged` or
    `--strict-inputs` is a usage error (2). `--since` posts only the tasks it would run. Existing Store diagnostics remain independent.
  - **Amendment, Paul, 2026-12-28:** every project's nightly uses the job queue. `run --fresh --offer`
    executes the whole selection, proven or not, posting its platform tasks as fresh jobs. Only
    fresh workers and the offering run take them; ordinary jobs and older proofs never stand in.
- **R17. Concurrency across clones and hosts:** two runs of the same key may both execute, and the store keeps
  both results. A proof is written atomically, and readers never see a half-written one.

### The package
- **R18. TypeScript on Bun, zero runtime dependencies, MIT,** on npm under a scoped name (plain `proof`,
  `proven` and similar are taken).
  - **Core:** parser and lint, hashing over the git index, declared dimensions, key, store client (`Bun.sql`,
    `bun:sqlite`), planner, executor, sandboxes, providers and lanes, CLI.
  - **Shipped adapters:** as in R5.
  - Repo adapters under `proof.d/adapters/` dropped 2026-10-30: no current consumer needs it
    (the lead's reading; Paul may correct it).
- **R19. Nothing from a consumer leaks into the core.** No app-a or xp-plugin vocabulary goes in the schema,
  CHECK constraints, task kinds or CLI. Run sets (`push`, `land`, `story`, `super`, ...) are each repo's own
  names in its `proof.yaml`.
- **R20. app-b adopts with about a dozen declarations and no core change.** Two frictions to handle:
  it uses floating image tags, and it relies on `--env-file`.

## 4. Non-goals

- Local `run` executes where invoked. The shared registry now supports asking another host
  to run eligible tasks, superseding the remote-execution non-goal of 2026-11-02.
  `status --ref` still consumes proof from the existing store. No build graph or CI caching service.
  2026-12-27, Paul: "yes, card linux support. I realize this changes my original thought, but we have
  learned a lot since then"; "there would be a central registry where jobs would be posted ...
  Basically a jobs system". Linux execution and the shared job registry support workers through ordinary result publication.
  R6 remains unchanged: OS and CPU are not automatically keyed.
- Not a Bazel/Nx replacement for builds: it decides and records test proof only.
- No shadow mode. Paul chose to cut over directly, with R9's contested rule and R10's super backstop as the
  safety net.

## 5. Adoption in app-a (that repo's lead runs these as app-a cards)

Cut over caller by caller, each card deleting its old path in the same change, so two identities never live
side by side for long:

1. **The requirement suite first:** `proof-cases.yaml` plus a gate running `proof check`. Red.
2. **app-a's declarations,** generated where possible, and `proof lint` green.
3. **story-gate on `proof run`:** host tasks only, one caller.
4. **push-quality and the push hook.**
5. **land and the sprint Docker leg**, deleting `ancestor-receipts.py`, `select-leg-gates.py`,
   `leg-selection.py` and the exact-tree receipts.
6. **Journeys and release freshness**, deleting `journey-receipts.py`, `journey-release-evidence.py` and the
   super-test rows.
7. **The super test on `proof run --fresh`.**

Each card names the suite cases it turns green, and the order may change if a card proves it.

## 6. How to build it

- **New repository** `paulingalls/proof`. Ask Paul before making it public.
- **Run `xp.py setup` there** (xp-plugin; the banner path is at session start). Seed its
  `.xp/constraints.md` from these rules:
  - small files
  - zero runtime dependencies
  - fail loud and never skip silently
  - behaviour tests at the outermost boundary
  - no tests of tests
  - one mechanism per job
- **Start from the requirement suite.** Your first slate should make `proof check` runnable, and a minimal
  `plan` plus store correct on a synthetic repo, before any adapter breadth.
- **Before the first slate,** re-read section 1 of this file and the issue-200 lesson. Before adding any
  mechanism, name the existing one it replaces or extends.
- **Paid model calls:** none are needed. Never touch beta or any production system. On this Mac, other clones
  run tests: no load tests without asking Paul.
- **Escalate to Paul:** the package name and visibility, any change to a decision here, and any premise you
  find false.
