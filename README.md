```
╭──────────────────────────────────────────────────────────────────────────╮
│                                                                          │
│            ██████    ██████     ██████     ██████    ███████             │
│            ██   ██   ██   ██   ██    ██   ██    ██   ██                  │
│            ██████    ██████    ██    ██   ██    ██   █████               │
│            ██        ██   ██   ██    ██   ██    ██   ██                  │
│            ██        ██   ██    ██████     ██████    ██                  │
│                                                                          │
│  run only what a change can affect   ·   green once, proven everywhere   │
├┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┤
│  $ proof plan                                                            │
│  PROVEN lint: proven at 4f1c2e9 on build-box                             │
│  PROVEN typecheck: proven at 4f1c2e9 on build-box                        │
│  RUN test-fast: no proof for key                                         │
│  PROVEN test-slow: proven at 4f1c2e9 on laptop                           │
│  summary: RUN 1, PROVEN 3, UNREACHED 0, REFUSED 0; estimated 0.56m; unpriced 0      │
╰──────────────────────────────────────────────────────────────────────────╯
```

**A green test result is a fact about a tree of files. proof treats it like one.**

Coding agents run test suites constantly: on every commit, in every worktree, on every
machine, often against bytes that some other run already proved. proof keys each test or
gate by the exact content it can read (its import closure, plus the fixtures, SQL and
scripts you declare) and records every green against that key in a store shared by all
clones and machines. Before anything runs, `proof plan` says which tasks a change can
affect and which are already proven, and why; `proof run` then runs only those.

A tool that skips tests is only worth having if its skips can be trusted, so proof does not
trust its own declarations. Each task runs in a sandbox that holds only what it declared,
so a missing dependency fails loudly instead of passing by luck. Anything proof cannot
decide, such as a computed import or a dirty input, runs and says why. A red against a
stored green contests the proof, and a scheduled fresh "super" run executes every task as
the backstop.

- **Keys come from the tree, never from a diff.** The same bytes give the same key on any
  clone, branch or machine, and a key can be computed for any ref without a checkout. No
  "what changed since main?" guesswork.
- **Shared without a service.** Proofs live in local SQLite, or in one Postgres reached
  over your tailnet. The store holds proof metadata and encrypted failed posted-job tails.
  Losing this cache costs reruns,
  never correctness.
- **Built for agent-scale concurrency.** Parallel jobs, resource lanes for simulators and
  devices, providers that start shared stacks once, a shared core budget so concurrent
  runs share one machine, and runs that stop when the caller that started them dies.
- **Built by agents, under a bar.** Claude implemented and reviewed nearly all of it as an
  [xp-plugin](https://github.com/paulingalls/xp-plugin) team, with a human lead holding
  the requirements: 580+ commits and 69 tagged releases in six weeks, zero runtime
  dependencies, and this repository's own hooks gated by proof.

## How it works

- **Declarations live in the repo.** `proof.yaml` (plus optional included or generated
  declarations) says what each task depends on. TypeScript and Python inputs come from
  their import closures; you declare only what imports cannot see, such as fixtures, SQL,
  spawned scripts and runtime files.
- **A key is computed from the tree, never from a diff.** A task's key hashes its id, the
  meaning of its declaration, the content of its tree-derived inputs, and declared
  dimensions. OS, CPU and Bun version are deliberately not in the key.
- **Proofs live in one shared store.** Postgres (optional) stores proof metadata: task, key,
  outcome, host, timings, dimension hashes and contradictions,
  plus encrypted failed posted-job tails, never readable logs. Each machine keeps a local
  SQLite copy of its own results.
- **Declarations are enforced, not trusted.** Tasks run in a sandbox holding their selected
  inputs and root `delivered` files. Missing selected inputs fail loudly. An undecidable
  task always runs.
- **Flakes are contested, not hidden.** A red against a stored green contests the proof; a
  second red deletes it, and the task runs until it is green again.
- **The super run is the backstop.** `proof run --fresh` executes every task regardless of
  proof, catching anything a declaration missed. Between supers, `proof run --since <ref>`
  bounds unproven work to tasks whose keys changed since that commit; unchanged unproven
  tasks read `UNREACHED` and wait for the super. `proof plan --since <ref>` previews the
  same selection.

## Install

`proof` needs [Bun](https://bun.sh) 1.5.0 or later and git. It isn't published to npm; depend on a
tagged release from GitHub. The current one is the `version` in [package.json](package.json), with
a `v` in front; put it in place of `<version>`:

```sh
bun add -d "git+https://github.com/paulingalls/proof.git#v<version>"
bunx proof --version
```

## Quickstart

Declare tasks in `proof.yaml` at the repository root:

```yaml
version: 1
project: my-app
tasks:
  math:
    run: bun test test/math.test.ts
    inputs:
      - imports-of: test/math.test.ts
  text:
    run: bun test test/text.test.ts
    inputs:
      - imports-of: test/text.test.ts
```

Commit it, then:

```sh
bunx proof plan    # RUN math: no proof for key ...
bunx proof run     # runs both, records them: "green math; proof published"
bunx proof plan    # PROVEN math ... / PROVEN text ...
```

Edit `src/text.ts` (imported by `test/text.test.ts`) and commit: `plan` now says `RUN text` and
keeps `math` PROVEN, and `run` runs only `text`.

Plain `run` publishes when a task's selected inputs are clean, even with unrelated dirt.
Uncommitted changes to selected inputs, including `unkeyed` and `super-only` files, make that
task run every time and publish nothing. A dirty declaration prevents every task from publishing. A commit hook can
use `proof run --staged` to prove the index instead: its green is reusable after committing those staged bytes, including
at push or in CI.

## Adopting proof in an existing repo

- **Deliver the whole tree.** Put `delivered: ['**']` at the root on day one. Tests read files
  imports can't see; without it those reads are false reds. Delivered files don't enter keys, so
  an edit to an undeclared read waits for the super; `--strict-inputs` lists those reads.
- **One task per test target**, keyed by `imports-of:` its entry plus globs for fixtures, SQL and
  spawned scripts. Start with fast unit packages, then services, then acceptance and e2e.
- **Key what a test reaches out of process.** An acceptance test that calls a service over HTTP
  imports none of its source, so that source is delivered but not keyed and an edit reuses the old
  green. Declare the service's source globs as inputs of the task that builds or starts it, or of
  each test task that uses it.
- **Link ignored files.** `links: [node_modules, apps/web/node_modules, .env]` for each
  `node_modules` and ignored config a task reads. List the variable names a command needs in `env:`;
  the sandbox environment otherwise holds only `PATH`, `HOME` and `TMPDIR`. Bun loads `.env`
  from its working directory even without `--env-file`.
- **The sandbox is not a git checkout.** It holds files, not a repository, so a test that runs
  `git ls-files` or `git rev-parse` exits 128 there. Check file presence directly instead.
- **Don't link a Python venv.** `uv run` syncs the venv it finds, so a linked `.venv` is
  rewritten by concurrent tasks. Run `uv run --frozen --directory <project> pytest ...` and let
  uv build a sandbox venv from its cache under `HOME`.
- **Key what a shared stack serves.** Providers and `needs` never enter keys, so declare the
  migrations, seeds and provider scripts on every dependent task (a named `$stack` set), or an
  edit to them leaves those tasks PROVEN.
- **Keep paid and live tests out of ordinary runs.** Put the other tasks in sets (`sets: [commit]`)
  and have hooks run `proof run --set commit`; paid tasks stay out of every set, so only plain
  `run` and the fresh super execute them. Their keys reach the command only through `env:`.
- **Check the setup**: `proof plan`, `proof why <task>`, `proof lint` (uncovered files, traced
  paths a negation drops), and `proof run --fresh --strict-inputs` (reads the declarations miss).

### Keeping a small change small

If editing one file reruns most of your slow tests, the declarations are costing you what proof
should save. This repository had that problem: every slow test runs the CLI, the CLI loads all of
`src/`, so any edit reran all 76. What fixed it, and what did not:

1. **Measure first.** For your last 30 or so merges, count the tasks each change selects. The files
   that change often and are read by nearly every task are the ones to work on.
2. **Give shared code representatives.** Put it in root `unkeyed` and list each file in `keyed` on
   the few tests that check what that file does ([details](#declaring-tasks)). Here one changed
   source file now reruns three slow tests on average and seven at most. Replayed over 35
   merges, slow-test time fell from 824 to 253 minutes.
3. **Choose by behavior, not by imports.** Good evidence is history: when a file changed, which
   tests had to change or went red with it? Give the code everything passes through more
   representatives than a leaf. Proof checks that a representative receives the file, not that it
   runs it, so a generator that picks the cheapest receivers can leave a file nothing checks.
4. **Keep the fast checks keyed on everything.** Unit tests, lint and typecheck keep the shared
   files in `keyed`, so every edit still runs something at once.
5. **Make a new file choose.** Generate the declarations from one map and fail on a file it does
   not list, as [`scripts/generate-tasks.ts`](scripts/generate-tasks.ts) does.
6. **Run everything fresh on a schedule.** Between fresh runs, a test that is not a representative
   keeps an old green after a shared edit. That is the trade. `proof post --fresh` runs them all;
   when it finds a miss, add that test as a representative.
7. **One task per test file.** A red or an edited helper then reruns one file, and workers can
   share the rest.
8. **Do not wait for real time.** A run is never shorter than its longest test. Two of our longest
   waited out a 90-second lease and a one-minute timer; they now move the clock instead.

Narrowing inputs alone did little here: listing only the source each command loads would have
saved 4%, because most changes touch code that most tests really load.

## Declaring tasks

```yaml
version: 1
project: my-app                # scopes proofs in a shared store
include: proof.d/*.yaml        # optional: more files with `inputs` and `tasks`
inputs:                        # named input sets, referenced as $name
  config:
    - tsconfig.json
    - {path: package.json, json: [dependencies, devDependencies]}
tasks:
  math:
    run: bun test test/math.test.ts
    inputs:
      - $config
      - {imports-of: test/math.test.ts}
      - 'fixtures/**'
    sets: [commit, push]       # repository-owned task boundaries
    platforms: [darwin, linux] # optional worker eligibility for proof post
    env: [CI]                  # caller env names passed into the sandbox
    links: [node_modules]      # untracked paths the sandbox links in
coverage: ['src/**', 'scripts/**']
exempt:
  scripts/deploy.sh: run by hand at release
```

- **Inputs** are git paths or globs (`'!pattern'` excludes, quoted), generated YAML
  (`{generated: 'tasks.yaml'}`), a JSON projection
  (`{path, json: [members]}`: only those members are keyed, so editing `scripts` in
  `package.json` above changes nothing), or `{imports-of: entry}`: the TypeScript import
  closure from that entry, omitting whole-statement `import type` and `export type` forms by default,
  except `import type X = require()` assignments, which are followed conservatively.
  Inline-only forms such as `import { type T }` and `export { type T }` keep their
  target because some runtimes still load the module.
  Type-checking tasks must opt in with `{imports-of: test/math.test.ts, types: true}`
  to follow those edges transitively. When present, `types` must be literal `true`;
  `.py` entries refuse it. Mixed imports such as `import { type T, v }` retain the edge,
  and type-position `import('./x').T` stays followed conservatively in both modes.
  Closures follow workspace packages and tsconfig `paths`, `baseUrl` and
  `extends` the way Bun does. An import proof can't follow, such as a computed `import()`, makes
  the task undecidable, so it always runs and says why. Text in strings, templates and comments
  is not an import. A query suffix such as `?tag` in `await import('./leaf?tag')` is dropped
  before resolving, as Bun does. A template such as ``await import(`./leaf?case=${n}`)``
  follows the literal prefix before the first `?` when that prefix contains neither `${` nor
  a backslash; interpolation before the query stays undecidable. A leading `#!` line is
  accepted. A computed call inside a
  template's `${}` is not seen and leaves the task decidable; literal imports there are still followed.

  Ordinary globs consider tracked paths and untracked paths that Git does not ignore. An ignored literal
  input is missing: it stays outside the sandbox and prevents recording, with its path reported.
  Use `links` for ignored file access. A `{dotenv: path}` input is refused as an unknown field.
- **Python closures** use `{imports-of: entry.py, python-path: [src, tests]}`.
  Roots are searched in order; omitting `python-path` uses the entry's directory.
  Only tracked `.py` modules and package initializers are followed. Regular packages
  win over same-named modules and earlier namespace portions; namespace packages can
  span roots. Relative imports resolve from the importing file's directory.
  Unresolved absolute imports are treated as installed packages or stdlib, unless their
  top-level name exists elsewhere in the tracked tree; then the task is undecidable and
  names the tracked path so you can correct `python-path`. Unresolved relative imports and
  computed `import_module`, `<expr>.import_module` or `__import__` calls are undecidable;
  literal absolute calls are followed, including arbitrary attribute receivers such as
  `factory().import_module('m')`. Strings, docstrings and comments add no imports.
  `python-path` is a nonempty list of repo-relative directories (`.` means repository root)
  and is valid only for `.py` entries. Declare fixtures, configuration, `conftest.py` and
  plugins separately when they are not imported:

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

- **Closure manifests**: a `package.json` reached only as import resolver metadata keys
  `name`, `main`, `module`, `type`, `exports`, `imports`, `workspaces`, `extends` and
  `compilerOptions`. A committed `version` bump or changelog edit therefore preserves the closure
  proof. `exports` retains
  JSON object order because the resolver takes the first matching condition; other projected
  members use canonical object order. A manifest imported directly by source, or selected by
  a path or glob, keys its exact bytes with the first `"version": <parsed version>` value
  blanked. This applies to every `package.json` at any depth; layout and other members stay keyed.
  Adding or removing the member still changes those bytes. A nested version with the same value
  earlier in the file is an accepted rare corner of this simple replacement.
  Opt in when the task needs the version: `{path: package.json, json: [version]}`.
  Invalid JSON and valid non-object JSON keep their whole-byte identity where the file keys whole;
  projections and resolver metadata retain their failures. Sandboxes always hold exact file bytes,
  including version. A dirty consulted manifest still runs with
  `undecidable: dirty input '<path>'` and publishes no proof in plain `run`.
  `run --staged` consults indexed bytes, so a version-only staged edit can retain PROVEN.
  Closures no longer key `dependencies`, `devDependencies`, `scripts`, `patchedDependencies`
  or `packageManager` implicitly. Declare the members your command needs, for example
  `{path: package.json, json: [dependencies, devDependencies, patchedDependencies, packageManager, scripts]}`
  alongside its closure input. Key scheme 4 requires fresh proof for all tasks, including
  tasks without closures. Accepted risk: a test hard-coding a version can retain proof after a
  committed version bump; the super run that executes every task fresh catches it.
- **Proof upgrades preserve proof.** In every `package.json` and `bun.lock`, at any depth,
  the string or one-line array value of every exact `"@pi-innovations/proof"` member is
  blanked before keying, including JSON projections. Layout, member addition/removal and
  other dependencies (including `proof-last` aliases) stay keyed. A lock without the pin
  retains its Git blob identity. A committed pin-only upgrade stays PROVEN and `why`
  reports `no inputs changed`. Dirty edits RUN without publishing; `run --staged` can
  reuse proof. Sandboxes retain original bytes. Adopting this release invalidates pin
  readers once. Accepted risk: changed execution semantics retain greens until the fresh super.
- **Read generated declarations.** A task input `{generated: 'tasks.yaml'}` matches relative
  YAML paths written by root `generate` for the judged tree. The task receives only the matched
  files, with original names and exact text, in `$PROOF_DECLARATIONS`, a directory outside its
  checkout sandbox. This reuses the run's cached generator output; it does not generate again.
  Names and whole-file text enter the key: comments and whitespace invalidate proof; unrelated
  output and generator-source edits with identical matched text preserve it. For example:

  ```yaml
  tasks:
    inspect:
      run: cat "$PROOF_DECLARATIONS/tasks.yaml"
      inputs: [{generated: tasks.yaml}]
  ```

  `proof run --jobs 1` prints that generated file. `run --staged` reads index output;
  `status --ref` uses the selected ref. Dirty generated output still blocks proof
  publication, even when only an unmatched file differs. Without this input the task receives
  no `PROOF_DECLARATIONS`. The form requires root `generate`, is forbidden in `generate.inputs`
  (including named sets), and refuses unmatched, non-string, empty globs or extra members.
  `why` names added, removed and changed generated paths.
- **Generated declarations stay out of git.** Root `generate: {run, inputs, links?}` runs a
  generator in a sandbox containing its selected inputs from the judged tree. It writes included
  declarations (`inputs`, `tasks`, `unkeyed`, `super-only`, `delivered`, `exempt`) to the empty `$PROOF_DECLARATIONS`
  directory. Committed `include` files can coexist; duplicate tasks and input sets fail. `plan` and other declaration
  readers therefore execute repository code on a cache miss. For example, commit `source.txt`,
  this root declaration, and `scripts/generate-proof.sh`:

  ```yaml
  version: 1
  project: example
  generate:
    run: sh scripts/generate-proof.sh
    inputs: [scripts/generate-proof.sh]
  ```

  ```sh
  cat > "$PROOF_DECLARATIONS/tasks.yaml" <<'YAML'
  tasks:
    smoke:
      run: cat source.txt
      inputs: [source.txt]
  YAML
  ```

  `proof plan --json` lists `smoke`. Output may contain nested `*.yaml` files and must contain at
  least one; write `tasks: {}` for an intentionally empty declaration. Symlinks are refused.
  To migrate committed generated files, change the generator to write to `$PROOF_DECLARATIONS`,
  add `generate`, remove their `include` glob, untrack the old files and ignore that output directory.
  proof never reads ignored output. [Generation details](docs/commands.md#generated-declarations)
  cover caching, failures, dirty inputs, index and ref behavior. Test generator changes against
  expected task selections: proof cannot detect a generator bug that omits an input. Shell and
  Dockerfile tracing remain the generator's responsibility.

- **Files every task needs.** Root `delivered` supplies matching tracked snapshot files to
  every task sandbox, independently of inputs and their negations:

  ```yaml
  version: 1
  project: delivery-example
  delivered: [assets/**]
  tasks:
    read:
      run: cat assets/a assets/b
      inputs: [source]
  ```

  With committed `source`, `assets/a` containing `a`, and `assets/b` containing `b`,
  `bunx proof run --tasks read` reads `ab` and reports `green read; proof published`.
  Editing and committing an asset keeps the key and PROVEN decision unchanged;
  `bunx proof run --fresh --tasks read` executes the new bytes. An undeclared read can
  retain a green until the fresh super; delivery trades that detection for fewer false reds.
  To audit already proven tasks, run `bunx proof run --fresh --strict-inputs`.
  Each task first receives selection only (plus declared links). Every red retries once
  in a fresh sandbox when root delivery supplies paths outside selection and links.
  The retry outcome and time are counted. A green retry without a named path runs a third
  selection-only attempt: red keeps only the retry green recorded, green records the first
  red then the retry green, contesting a proof as ordinary runs would. After the summary,
  `declaration gap read: assets/a, assets/b` lists detected paths, or
  `declaration gap read: unidentified` reports a gap the third attempt confirmed.
  Named gaps also print after a red retry; gaps do not change the exit code.
  With no effective delivery, a strict red records normally. Cancellation prevents retry
  and records incomplete. Red summaries also explain missing git checkout metadata and
  recognize Bun's importer-relative `Could not resolve` blocks; see [commands](docs/commands.md).
  This does not detect every undeclared read.
  Dirty or checkout-deleted delivered-only paths still supply snapshot bytes; untracked
  matches are absent and unrelated dirt does not block publication. Under `--staged`,
  delivery uses the captured index. A file also selected follows selection's bytes,
  dirty checks and key policy, including explicit `unkeyed`/`super-only` exclusions.
  Paths equal to or below a task link are skipped; link trust rules stay in force.
  Included and generated declarations add patterns to the root list. Each pattern must
  match tracked files in the judged tree; negations and malformed lists fail every reader
  before task filtering. `why` prints one `delivered pattern assets/**: 2 files` line per
  distinct pattern, counting all tracked matches before selection and link exclusions.
  Generators receive only their selected inputs; provider mismatch checks still compare
  selection only, and providers run in the checkout. Delivery does not establish coverage
  ownership: `lint` still reports covered files with no selecting task. Gitlinks and directory
  symlinks retain the sandbox's existing refusals. Repos without `delivered` keep their
  sandboxes and keys. Unlike `unkeyed` and `super-only`, delivery adds files without
  changing any key contribution.
- **Shared files and representatives.** Root `unkeyed` removes matching files from every
  task's key; task `keyed` opts representatives back in. For example, create `shared.txt`
  containing `ready`, then use:

  ```yaml
  version: 1
  project: shared-example
  unkeyed: [shared.txt]
  tasks:
    reader:
      run: cat shared.txt
      inputs: [shared.txt]
    smoke:
      run: grep -q ready shared.txt
      inputs: [shared.txt]
      keyed: [shared.txt]
  ```

  Run `bunx proof run`, commit an edit to `shared.txt` that keeps `ready`, then run
  `bunx proof plan`: `reader` stays PROVEN and `smoke` runs. A fresh
  `bunx proof run --fresh --tasks reader` prints the new bytes. Choose representatives
  that exercise the shared file's behavior; the super run executes every task fresh as the backstop.

  Both fields are lists of nonempty paths or globs; empty lists are allowed, negation (`!`)
  is refused, and every entry must match a file. Every matched `unkeyed` file needs at least
  one task whose `keyed` matches it **and whose inputs actually receive it**. Every `keyed`
  match must be inside `unkeyed`. Uncovered files, including new files under a broad glob
  or files a representative stops importing, are declaration errors on every command.
  `keyed` does not add inputs. Included tasks can be representatives, and an included file can
  carry `unkeyed`, which adds to the root list, so a generated list can live in `proof.d`.

  This applies to direct inputs, including every file a glob input matches (a glob a generator
  writes to stand in for a dynamic import is stripped too: list the files that must key in that
  task's `keyed`), JSON projections, resolver manifest members,
  and files reached through `imports-of` or `maestro`. Traversal continues through an unkeyed
  file, so its imports still key. Sandboxes keep exact bytes, and dirty inputs still RUN.
  Environment values do not enter keys. The commit first adopting `unkeyed` moves affected keys once;
  subsequent committed file edits retain proof for nonrepresentatives. `why` lists each
  received unkeyed path as `delivered not keyed unkeyed <path>`.
- **Test edits that wait for the super.** Root `super-only` excludes paths or globs from
  every task's key without requiring a representative. For example, create `source.txt`
  containing `ready` and `test.sh` containing `cat source.txt`, then use:

  ```yaml
  version: 1
  project: test-example
  super-only: [test.sh]
  tasks:
    test:
      run: sh test.sh
      inputs: [test.sh, source.txt]
  ```

  Commit these files and run `bunx proof run`. Add `printf "checked\n"` to `test.sh`
  and commit it: `bunx proof plan` still says PROVEN. `bunx proof why test` lists
  `delivered not keyed super-only test.sh` and `no inputs changed`. `bunx proof run --fresh --tasks test`
  runs the new script and prints `ready` and `checked`. Source changes still change the key.

  Files retain exact sandbox bytes and dependency traversal. Dirty received paths block
  publication. Entries must match files, cannot be negations, cannot overlap `unkeyed`,
  and cannot be restored by task `keyed`; every declaration reader enforces these rules.
  Included and generated declarations add `super-only` entries to the root list.
  Repos without `super-only` retain their existing keys, including existing unkeyed policy.
  Adoption changes affected keys, so those tasks rerun once. A new task always
  needs its own proof. With `--since`, an unproven task whose complete key is unchanged
  is UNREACHED; an existing valid proof stays PROVEN. The fresh super run is the backstop.
- **Maestro inputs**, such as `{maestro: flows/journey.yaml}`, select the flow and its
  recursive `runFlow` and `runScript` references (strings or `{file: path}`), plus
  `addMedia` paths (a list or `{files: [...]}`). References resolve relative to the including
  flow. Proof walks `repeat`, `retry` (including `file`), inline and conditional `runFlow`
  commands, and configuration `onFlowStart` / `onFlowComplete` commands without evaluating
  conditions. Only flows are parsed as YAML; scripts and media are blob leaves. Cycles terminate.
  Missing, variable (`${...}`), unsafe or non-regular references and malformed flows make the
  task undecidable, naming the flow and reference. Declare other runtime reads, such as
  `assertScreenshot` reference images, with globs. For a declared task `a`, use
  `proof plan --json`, `proof run --tasks a`, and `proof lint` to inspect, execute and check ownership.

  `{dotenv: path, exclude: [names]}` is refused as an unknown field. Use `links: [stack.conf]`
  when a task needs an ignored file.
  `env` is only a pass-through allowlist; caller values, including absence, never enter keys.
  Env and dimension names may contain colons, such as `file:NAME` and `tool:version`.
  To read and key a tracked file's bytes, list its ordinary path as an input. Links cannot
  reach tracked files. Nonignored untracked files prevent publication only for tasks selecting them.
  An untracked dirty path at or below a task's declared link is not an input of that task.
- **Keep failure diagnostics.** Add `artifacts` to a task:
  ```yaml
  artifacts: [test-results/**, debug/**]
  ```
  Red and incomplete runs copy matching regular files after the process exits, preserving
  relative paths beside the retained log. The result prints `; artifacts: <directory>`
  after its log path. Green runs and unmatched globs create no artifact directory or suffix.
  Patterns must be nonempty strings without negation, absolute paths or `..` components;
  `[]` means none. Use `dir/**` for a directory's files: a bare directory name matches nothing.
  `**` skips symlinks, but a pattern naming one (or a path through a link) copies its target. Hidden files are included. Artifacts stay on this machine, never enter
  either store, and do not affect keys. Each task keeps its newest ten logs with their artifact
  directories. Retaining a red or incomplete log also removes logs older than two days
  across that project; pruning removes each log and its artifact directory. See [retention and errors](docs/commands.md).
  The field is per task, with no root default. A generator must emit it on every task it
  writes, so check the generated `proof.d` file for it rather than waiting for a red.
- **Dimensions** declare machine values only for tasks that depend on them:
  ```yaml
  dimensions: {tool: 'printf demo'}
  tasks:
    native:
      run: 'true'
      inputs: [input]
      dimensions: [tool]
  ```
  Add these fields to a version-1 declaration with a project name and a tracked `input` file.
  `proof run --tasks native`, `proof plan`, `proof why native` and `proof doctor` inspect this
  example. Nothing enters a key by default. Commands run from the repository root in the normal
  environment, only for dimensions used by selected tasks, at most once per command text per
  invocation. Trimmed stdout contributes its SHA-256 under `dimension:<name>` in the existing
  env identity. Changing command text alone preserves proof when the value stays the same.
  Repeated or reordered task dimensions also preserve proof. Definitions belong at the root;
  undeclared names fail declaration validation, even in unselected tasks.

  Nonzero exits, signals, timeouts or empty trimmed output make the task undecidable, naming
  the dimension with `command exited <code or signal>`,
  `command timed out after 60s` or `empty output`; it runs and publishes nothing.
  Each distinct command has a 60-second deadline; a timeout kills its whole process group.
  A dimension declares a non-secret fact:
  it must not print a secret, even when its command reads ambient env. Task env
  values remain excluded from the store. General command output stays out of diagnostics
  and the store.
  `why` compares stored hashes and reports `changed env dimension:tool`; it never executes the
  historical command. `status --ref` uses that ref's commands on the current machine.
  Dimension names cannot contain `:`. `doctor` is the diagnostic
  exception: it evaluates every declared dimension and prints raw values, continuing through
  failures and exiting 1 if any fail.
- **`run`** executes in a sandbox holding the task's inputs and root `delivered` files, with the environment cleared to
  `PATH`, `HOME`, `TMPDIR` and the declared `env`. A missing input fails the task instead of
  passing by luck.
- **`coverage` and `exempt`**: `proof lint` reports every covered file that no task selects and
  no exemption names. An exemption means no task selects the file, not just that no task
  executes it: a file any task reads as an input is owned by that task, and exempting it too is a
  lint error. Included and generated declarations add exemptions to the root’s. A path
  exempted in two files fails naming both files, even when the reasons match.
  If a task selects an exempt path, lint asks you to drop the redundant exemption;
  the task already owns that path.

## Providers

Declare shared resources at the root and name them in each dependent task:

```yaml
version: 1
project: provider-demo
providers:
  stack:
    cores: 0.25
    start-timeout: 120
    start: |
      printf 'URL=%s\n' "$ADDRESS" > "$PROOF_PROVIDER_ENV"
      echo stack-ready
    stop: echo stack-stopped
tasks:
  gate:
    run: test "$URL" = http://127.0.0.1:5432 && cat input
    inputs: [input]
    needs: [stack]
```

With a committed `input` file, `proof plan` prints
`RUN gate: no proof for key; providers: stack`. Run it with:

```sh
ADDRESS=http://127.0.0.1:5432 proof run
```

This prints the selected task count and effective job limit, then the complete selected plan,
then `stack-ready` and a `provider 'stack' start ready <s>s, <start>..<end>; cores <n.n>, host <n.n>` line, the
input contents, then `stack-stopped` and its `provider 'stack' stop done ...` line. A second run reuses the proof and
starts nothing. `proof run --tasks gate` considers only that task and its providers.

`start` must return when the resource is ready; a long-lived resource detaches itself.
A start has 45 minutes from spawn, including time its command spends waiting for another run.
Optional `start-timeout: 120` replaces that limit with 120 seconds; it accepts positive finite
numbers, including fractions, and does not enter task keys except through selected declaration
bytes. Admission waits before spawn consume none of it. At the limit proof kills the process
group, runs its stop, and records dependents incomplete with the provider and limit named.
Every stop, including recovery, has five minutes. A timed-out stop is killed and reported failed.
Ordinary stop failure makes the run exit 1 and removes its record; failed recovery retains its
record for the next entry and allows this run's tasks to continue.
A needed provider without `lane` starts at most once, only for a task currently RUN.
A provider declaring `lane: ios` starts once per used slot of the declared `ios` lane;
every dependent must declare that same lane. Tasks and their provider instance receive
`PROOF_LANE_SLOT` (0 through limit minus one). PROVEN tasks take no slot and start nothing.
Optional `stop` runs for every attempted instance after the last selected dependent,
including on task failure, startup failure or interruption.
`stop` may run in a later proof process than `start`, after a start that did not finish,
and must succeed when there is nothing left to stop.

Two runs may use one checkout at once, and each starts its own providers and counts its own lane
slots. Name every container, folder and port claim after `PROOF_RUN_PID` as well as the checkout
and `PROOF_LANE_SLOT`, or hold a lock: with one name for both, the first run to finish stops what the
other is still using. `stop` gets the same two variables but none of the exports, and a task gets the
exports but no `PROOF_RUN_PID`, so export the names tasks need.

Before attempting a start with a stop, proof privately records the checkout, owner pid, provider name, lane slot and stop command
under the state directory; provider exports are never recorded. On entry, a run stops dead
owners' instances in its own checkout before starting providers. A failed recovery prints
its log path, keeps the record for the next entry, and leaves the exit status to this run's
tasks. Records for missing checkouts are reported once and removed without running a command.

Optional `cores` declares a positive finite number, including fractions. Each task that needs
this provider adds that cost to its own estimated cores for as long as its task claim lives.
A provider shared by tasks running at once declares each task's share. Provider stop
and idle time between tasks are not counted. Without `cores`,
the provider adds no cost. Adding or changing it preserves proof keys, except when a task
selects the changed declaration bytes (for example, `proof.yaml`) as input.

Optional `start-cores` is for a provider that costs more to start than to use, such as a phone
simulator. Before starting it, the task claims the larger of its running price and the highest
`start-cores` of the providers it must start. That one claim stays in place through all starts,
then falls to the running price until the task ends. Memory remains the task's recorded peak
plus its providers' `memory-gb`. Workers and offered runs take this claim before claiming the job
in the store. A task waiting on an instance another task is starting holds nothing.
A ready provider in an available lane slot needs only the running price; a busy slot does not
count. An empty host still takes oversized work. Explicit `start-cores: 0` declares a start that
only waits: it runs before the task claims anything, allowing tasks in this run and other runs
to finish what it waits for. It cannot be combined with `container-gb`. An omitted price retains
the task's running claim through startup. A start line's `host` figure shows everything the host
used meanwhile; `docs/commands.md` says how to read it.

Optional `memory-gb` does the same for memory: a positive number of binary GB that each task needing
this provider adds to its recorded peak, here and on a worker that takes its job. Declare both for
anything a task uses that runs outside its own process tree. A phone simulator is the usual case:
macOS starts its processes, not the task, so proof records almost nothing for them. Measure one while
a test runs, its start included. Containers go in `container-gb` instead.

Optional `container-gb` declares the most memory, in binary GB, that one instance's containers
use at once, image builds included. A task declares it for containers it starts itself; it adds to its
providers' numbers. Fractions are fine, and it never changes a proof key by itself. On every host,
a run reserves what it has up: each provider instance until its stop has ended, and each running
task's own number. It asks before starting more. A run that holds some never waits for more: when it
is refused, it finishes what fits, then stops the providers that declare containers, gives everything
back and joins the line. They start again when a later task needs them. Reservations on one host share
three eighths of the host's memory on Linux (6 GB on a 16 GB host), or three quarters of Docker's
memory on a Mac. `PROOF_CONTAINER_GB` overrides either limit. Reservations are granted in order of arrival
within each priority. Waiting normal runs pass waiting background runs; held reservations stay held. A run
that needs more than all of it runs alone. Tasks that declare no containers do not wait. A worker leaves a job that does not fit for other hosts. The line
`container memory: holding a; needs 6.0 of 14.6 GB; reserved: site pid 812 12.0 GB` names what it
waits for. Containers that nothing declares are not counted. Task containers are reserved once,
separately from process-memory claims. On Linux, running containers also lower the current free
memory that every start checks.

Above one job, a task starting a provider releases its job slot and retains its lane slot,
solo role and core claim. It takes a job slot again before its command runs, so at most
`--jobs` task commands run at once. Independent starts can overlap when their task claims fit.
`--jobs 1` keeps serial execution and live output, except that an explicit zero-cost start
waits before task admission and holds no job slot.
Providers execute through `sh -c` in the checkout with the caller's environment.
Start and ordinary stop receive `PROOF_RUN_PID`, the invoking proof process's pid, overriding any
inherited value; that process stays alive during provider use. Recovery stop receives the original
dead owner's pid and recorded lane slot, with the new caller's environment. Tasks do not receive
`PROOF_RUN_PID`. Dependent tasks
keep their sandbox and declared environment, plus exports from their needed providers.
`start` receives `PROOF_PROVIDER_ENV`, the path of a private mode-600 file in the state directory.
It may write literal `NAME=value` lines there; proof reads and removes it after startup.
`URL` above must stay outside task `env` to avoid a duplicate export name. Exports never enter
keys or store records, so
clones with different resource addresses can share proofs. Tasks without `needs: [stack]` receive
none of its exports. Empty files preserve the existing lifecycle. See [the export rules](docs/commands.md#provider-environment)
for names, conflicts and privacy. Included tasks use the root provider names;
unknown names are declaration errors. `PROOF_TASK_ID` is also reserved in task `env`. `PROOF_DECLARATIONS`, `PROOF_LANE_SLOT` and `PROOF_RUN_PID` are reserved in task `env` and provider
exports. `PROOF_LANES=ios=1 proof run --jobs 3` replaces the declared limit for that invocation;
see [lane scheduling and failures](docs/commands.md#provider-environment) for details.

A failed start prevents its dependents from executing and records `incomplete`; existing proofs
and contests stay intact. Selected dirty inputs use the existing committed-key recording path
with the dirty flag; unrelated dirt leaves that flag clear, including for provider dependents.
A dirty declaration or uncomputable committed input instead prints `not recorded` with a reason. Independent tasks still run. A failed start or stop names the provider and makes
`run` exit 1; other stops still run and recorded task results are retained.

SIGINT/SIGTERM reaches the running task or start process group. No further tasks or providers
start; pending RUN dependents of attempted providers record incomplete, and cleanup finishes
before exit 130/143. The first signal during `stop` lets teardown finish; a second signal kills
its running group. SIGHUP, or the loss of the parent process the run started under, is an
interruption too: proof signals every group, records running tasks incomplete and exits 129,
SIGKILLing groups still alive 10 seconds later. A run never outlives the agent or shell
that started it while proof can handle the interruption; a caller that wants a detached
run must keep a parent alive.

If a task's command ends by a signal outside run cancellation or a budget kill,
its incomplete result line and retained log name the signal, for example `killed by SIGTERM`.

A run extracts committed blobs once into a private pool. Initial extraction still blocks briefly
in batches of at most 64 blobs, yielding between batches. Task sandboxes copy committed regular
files asynchronously, with at most eight copies active per sandbox, and set each file's mode
explicitly. Copies use filesystem clones where supported; other filesystems perform ordinary
copies. Sandbox and pool removal during a run is asynchronous. Generator sandboxes remain
synchronous.

Task sandboxes and the run's blob pool (`proof-sandbox-` plus six alphanumeric characters), and generator output
folders (`proof-declarations-` plus six alphanumeric characters) live in the system
temporary directory except on macOS: when that directory resolves to the per-user temp
folder or /tmp, proof uses the per-user cache folder (`getconf DARWIN_USER_CACHE_DIR`)
to keep live scratch files out of macOS's temp cleaner. A custom explicit TMPDIR is
honoured; when TMPDIR is unset, TMP then TEMP can also choose a custom location.
Tasks keep their original TMPDIR: files they write there themselves remain exposed
to macOS's cleaner. Each scratch folder has a sibling `<folder>.owner` containing the creating proof
process's pid; normal cleanup removes the folder and marker. Before its first scratch
allocation, each proof process scans its chosen root and the system temporary directory
once, removing folders whose recorded
pid is dead, keeping those with a live owner, and removing unmarked folders only when
their mtime is older than 24 hours. Empty, unreadable or invalid markers use the same age
bound. A cleanup failure warns on stderr with the path and cause, and scanning continues;
allocation failures still fail the command. Commands that allocate no scratch folder do
not trigger cleanup.

SIGKILL, a crash or a reboot prevents proof's normal cleanup. Detached task groups may
survive a killed proof; their results can never be recorded, so the next allocating proof
may delete their folder to make them fail rather than run on. Pid reuse can retain a dead
folder until the reused pid exits.

On macOS and Linux, proof also kills processes a task command left behind that escaped its
process group (Playwright's `webServer`, for one); see [run output](docs/commands.md#provider-environment).
macOS uses native process reads through Bun's built-in FFI. Linux reads parent and group from
`/proc/<pid>/stat`, proportional resident and swapped bytes from `smaps_rollup`, and task markers
from `environ`; neither uses `ps`. Only task members need rollup reads. Unavailable or unusable rollups
fall back to resident plus swapped bytes from `status`, which can overstate shared memory.
Processes that exit mid-read and unreadable non-own environments are skipped. Other users' and
setuid descendants' environments may be hidden, letting those descendants escape marker cleanup.
Failed enumeration, unreadable proof process data, and other Linux read errors fail loudly with
exit 2; a cleanup read failure prevents green publication. Every other platform refuses with exit 2
before starting a command; a run with nothing to execute still reports proofs.

OS and CPU are not automatically included in keys: a Linux green proves a task on a Mac too,
unless the task declares a distinguishing [dimension](#declaring-tasks). Declare one when the result
depends on the platform.

Tasks may declare `timeout: 900` to limit the command to 900 seconds. The optional field
accepts whole seconds from 1 to 2147483; without it there is no budget. Timing starts when
the task command spawns, after provider startup and sandbox construction. At expiry, proof
immediately kills the whole process group with SIGKILL and records red, with
`killed at budget after 900 seconds` in the summary. Other tasks continue. An interrupt
already in progress still records incomplete; timeout and memory limits continue to kill
commands that outlive them. Like `lane`,
`timeout` does not enter keys; editing a selected file such as `proof.yaml` still changes
its key by its bytes. See [run output](docs/commands.md) for progress and exit status.

Tasks may also declare `max-gb: 1`, a positive whole number of binary GB (2^30 bytes),
with no default cap. One shared sampler reads task memory once a second. Exceeding
it uses the same kill, drain and escaped-process cleanup as timeout, recording red with
`killed at 1 GB cap; peak <n.n> GB`. Every executed task reports `; peak <n.n> GB`,
including short commands: the peak is the larger of sampled task memory and the child's
`resourceUsage().maxRSS`, which includes waited grandchildren. Choose caps from these peaks.
Peaks are printed and stored on every platform; admission uses the highest of the last ten greens.
Proven, unreached and refused tasks print no peak.
A failed sampler aborts the run with exit 2.
Executed tasks also print `; cores <n.n>` after peak memory: recorded CPU seconds divided
by that attempt's wall seconds. CPU includes waited descendants; providers and Docker
workloads outside that process tree are excluded. Declare provider `cores` to include its
cost in admission pricing; the measured summary stays unchanged. Host contention can lower
observed cores.
`proof stats` reports the highest of these ratios in the last ten greens, rather than their median.

On Linux, `Pss` plus `SwapPss` splits shared pages among their mapping processes, including pages
shared with another task. macOS continues to use physical footprint. Sampling can miss brief peaks.
Providers outlive tasks and are excluded; Docker containers
are not descendants and are excluded. A process that leaves the group and loses its parent
between samples can escape counting. Tracked live descendants continue counting after group
changes and reparenting. `max-gb` stays out of keys, like `timeout`.
After a red at an unchanged key, raising either budget requires
`proof run --rerun-red "raised task budget"`; editing a selected declaration file still changes
its key through the file's bytes.

Provider declarations and `needs` do not enter task keys. A selected file such as `proof.yaml`
or a provider script still enters the key by its bytes. Declare the resource's relevant inputs
on each task (a named `$stack` set can share them). Startup edits are re-evaluated before task
execution and prevent publishing proof for the pre-start view (under `--staged`, see below).

`proof plan --json` remains an array of task decisions. RUN rows with needs also have
`"providers":["stack"]`; their distinct union is the set a run would start. PROVEN rows and
provider-free tasks have no `providers` field. Neither plan form starts resources.

An unchanged clean red with no surviving proof is `REFUSED`: no task or provider starts,
other selected tasks continue, and run exits 1 with a separate `refused` count. Fixing the
cause or adding logging to selected inputs changes the key. To rerun for another reason:

```sh
proof run --rerun-red "stack stall" --tasks check
```

The one-line reason is shared result metadata (at most 200 characters). A contested proof
still gets its R9 execution; `--fresh` is exempt and records `fresh: scheduled fresh run`
when rerunning a red key. See [command details](docs/commands.md) for precedence and logs.

## Commands

Run `proof` (or `proof --help`, `proof -h`, `proof help`) to list commands,
`proof.yaml` fields, environment variables, exit codes and absolute paths to the installed
README and command reference. Help exits 0 and works outside a git repo without `proof.yaml`.

```sh
proof run --help
proof help run
```

Both print the same usage and description; `proof run -h` also works. Every command supports
these help forms.

`plan`, `run`, `why`, `status`, `record`, `flakes`, `stats`, `lint`,
`doctor`, `post`, `work`, `host` and `help`. Every flag, output line and exit code is in [docs/commands.md](docs/commands.md).

`proof post` asks a worker to run unproven tasks declaring `platforms`. The field accepts a
nonempty list of `darwin` and/or `linux`, without repeats. It is scheduling metadata, never
part of the declaration key; selected declaration file bytes still enter keys. Tasks without
it run only where `proof run` is invoked. Posting requires a shared Postgres store, a clean
tree and HEAD contained in a remote-tracking branch. It never runs the task locally.

```sh
proof post --set s
proof post --tasks a b --wait
proof status --ref HEAD
```

To validate a task where a red occurred, target a declared platform (`darwin` or `linux`):

```sh
proof run --on darwin --tasks a
proof post --on darwin --tasks a
```

`run --on` executes even proven tasks here when the platform matches, posting nothing even
with `--offer`. On another platform it implies offering, waits for an ordinary target worker,
and never falls back to local execution. `post --on` always posts. Fresh workers leave these
jobs alone. Priority defaults to normal; `--priority background` is accepted. Every selected
task must declare the target, or the whole command exits 2 before posting or executing.
`run --on` rejects `--fresh`, `--staged`, `--since`, `--strict-inputs` and immediate priority;
`post --on` rejects `--fresh`. Results retain ordinary semantics: green proves the key everywhere,
and red contests or refuses as usual. See [command details](docs/commands.md).

Failed posted jobs (red, or incomplete with a retained task log) send an encrypted tail to
Postgres. `post --wait` prints it under the finished line: at most 200 lines and 65,536 UTF-8
bytes including the cut marker and display newline. A long line keeps its suffix. Green jobs
send no tail. Ordinary `proof run` results and SQLite keep no log text.

Every host registered in the store when the task fails can read the tail; posting or working
registers a host. A refusal for another machine's red prints it. First posting creates
`job-logs/private.pem` (mode 600 in a mode-700 directory); later posts reuse it. Losing that
key loses access to earlier tails, and a host registered after the failure is told so. Each tail
uses a fresh AES-256-GCM secret and nonce, the secret wrapped with each registered host's
RSA-3072 public key using OAEP/SHA-256. The store holds ciphertext,
never readable log text. Whenever jobs are posted or offered, tails older than seven days by store
time are deleted; job rows remain. Worker log retention is unchanged.

Old posters without a public key send no tail. Missing captures, exhausted leases and expired tails
produce an explicit reason. A tail can contain anything a test printed, including sensitive
data, visible to anyone with access to a registered host's private key or displayed output.

Use your repository's set and task names. Reposting finds the same open job for a project,
key and job kind. An ordinary and a fresh job for the same key can remain open together.
`--wait` reports outcomes and finishing hosts, counts unclaimed jobs by platforms each minute,
and exits 0 for all green or 1 for any other outcome. Interrupting leaves jobs
available. An unchanged red is named and left unposted unless `--rerun-red <reason>` is
given; eligible siblings still post and a refusal exits 1. Reasons are one nonblank line,
at most 200 Unicode code points, and follow ordinary result metadata. For example:

```sh
proof post --rerun-red "retry after service recovery" --tasks a
```

Posting warns once per exact platform list when no live worker of this project supports any
of its platforms, for example `no live worker takes [linux]`. Jobs remain posted and the
warning does not change the exit code. Busy matching workers still count as available support.
While waiting, each minute line repeats missing support and names live matching workers held
by measured CPU use, with each worker's own reason in parentheses. For example:

```text
waiting: unclaimed 1 [linux]: no live worker takes [linux]
```

Reasons follow the worker within one heartbeat and disappear when it has room again.
Ordinary and fresh jobs report only their own kind of worker.

`--fresh` posts even PROVEN platform tasks and permits unchanged reds. It cannot be combined
with `--rerun-red`. A fresh worker executes the whole run in the existing fresh mode, so a
fresh red deletes the proof and records a super contradiction; red reruns carry
`fresh: scheduled fresh run`. Ordinary workers take only ordinary jobs. Fresh workers take
only fresh jobs, including on older-worker hosts, where older workers cannot claim them.
For a scheduled run, post in the poster checkout:

```sh
proof post --fresh --tasks a
```

Then drain it in a separate worker clone:

```sh
proof work --fresh --once
```

To wait in the poster checkout for newly posted or existing fresh jobs:

```sh
proof post --fresh --wait
```

It reports each fresh job's outcome and finishing host, exiting 0 only when all are green.
To serve both kinds on one host, run `proof work` and `proof work --fresh` in two clones.
Use the same `PROOF_STATE_DIR` for both and other local runs so their turns share one host
core budget. Registration and `proof doctor` identify which kind each worker takes. Support
warnings match kind as well as platform; a fresh post says `no live fresh worker takes [...]`.

Job completion alone does not publish proof; `status --ref` reads proof state.
Run a worker in a clean checkout of the same project, with remotes and shared store configured.
Declare checkout preparation in the root `proof.yaml` when linked dependencies need installation:

```yaml
worker:
  setup: bun install --frozen-lockfile
  inputs: [package.json, bun.lock]
```

For a by-hand run, post first in the poster checkout:

```sh
proof post
```

Then, in the worker checkout, drain posted work:

```sh
proof work --once
```

Workers use each job's posted class on the accepting host. Background jobs yield to normal
work. Only the oldest eligible background job ranks as normal after ten minutes since the
later of its posting and the project's last retained background start, including completed
jobs. Its next available turn resets that wait for its siblings; background jobs still start
as fast as room allows without normal contention. Older null-class jobs run as normal with
unknown needs. To post background work, then drain it in the worker checkout:

```sh
proof post --priority background
proof work --once
```

A worker waits in the container line only for the aged job, ranking as normal, that it keeps
its host for. Any other job that does not fit stays open for other hosts. A local background run's own ten-minute waiter
promotion is independent of posted-job starts.

A running worker registers its host, project, platform, capacity (`PROOF_CPUS`), installed
proof version and sampled host-wide claimed cores, even when idle. `proof doctor` lists this
project's workers, including lost rows and their last seen times. Registration refreshes
every 20 seconds from a thread of its own, so a worker busy planning stays live; a row is live for less than 90 seconds by store time.
Clean exit and handled signals remove the row. Doctor appends `; no room: <reason>` when
admission is held. Releases before registration remain operational but invisible; v0.60.2
workers register without a reason and read as having room.

Normal and background tasks fit beside the larger of claimed cores and measured busy cores.
Busy cores are the host CPU count times its busy share over a rolling ten-second window.
An empty ledger admits one task whatever the measurement, so nothing waits forever.
Setting `PROOF_CPUS` fixes the budget and disables CPU measurement: only claims count, and the
host is never overloaded. Otherwise, under 10% measured idle means overloaded; the shortest
eligible task starts first (unknown durations last), after solo precedence and within its class.
Normal work precedes waiting background work; running tasks continue. Jobs that cannot start
stay open for other hosts. The hold and registered reason give claimed cores, measured busy
cores and CPU count.

Workers sharing a host, project and kind share one row; stopping one removes that kind
until a survivor's next tick. Ordinary and fresh registrations remain independent. Use the same
state directory for local runs and workers to share host accounting.

The worker chooses among this host's open jobs: jobs ranking as normal, including the one
background job qualifying for promotion above, precede the remaining background jobs. Within
that class it first chooses the oldest commit with a fitting own job, then the oldest
commit with any fitting job, otherwise the oldest commit. A job is own when no live worker
of this project and kind on another platform can run it; liveness lasts 90 seconds.
Ordinary and fresh workers are considered separately. Within the run, admission tries own
jobs first within each class, retaining pending solo precedence and falling back to shared
jobs when own jobs cannot start. This adds no price rule or restriction on Macs taking
shared work, and never interrupts a running commit for another commit's own job.
Posted needs guide placement through the host budget and container
capacity; each unknown dimension is unconstrained. An empty core ledger admits one oversized
job. Only a job ranking as normal and older than ten minutes takes precedence over fit.
That worker starts nothing newer until the old job starts, is taken, or loses its normal
ranking after another background start. This reserves the next turn with room, not a
wall-clock start deadline; several hosts may each start a background job at the same time.

After checkout and preparation, ordinary run admission uses current history and provider
costs. An idle worker with no fitting listed job checks for another commit every quarter
second; this check keeps its run and admission turn when the choice stays the same.
Admission can also return idle provider memory that would block the work it waits for. Running jobs and
provider startup retain the checkout. Switching commits waits for provider teardown.
Openness is refreshed before reservation attempts, at most once per quarter second; a job
already taken is dropped without reserving room. The atomic claim remains authoritative
for a takeover after that read. A job taken meanwhile starts nothing
and contributes no result. During shared provider startup only its initiating job is held;
other dependents stay open. Each completed job reports its result immediately and
finishes green only with a confirmed shared proof. Ordinary jobs may reuse another host's
proof; fresh jobs execute and finish from their own run's outcome on the worker host.
Changed or unavailable keys and unshared
results leave jobs open for another worker.
Workers renew every held claim every 20 seconds. After 90 seconds without renewal, another
worker can take the job. Its third lapsed lease finishes `incomplete`, so `post --wait` exits 1
naming it. A superseded worker reports the takeover and keeps working; any late result retains
its run's ordinary or fresh publication semantics, while only the replacement can finish the job.
Before reading generated declarations, the worker runs setup in the checked-out commit when
its command, ordered input patterns or selected tracked file paths, modes or bytes differ
from that checkout's last successful preparation. Plain patterns and `!` negations are allowed;
projections, named sets, unmatched patterns and empty selections are refused. Keep setup outputs
ignored so the next checkout stays clean. Success logs are deleted; failures retain combined
output in a named log. Unless the worker itself is stopping, a setup command failure declines
that commit's listed jobs locally for ten minutes and names the commit, delay, exit code and log.
The jobs stay open for another worker, and this worker goes on to other commits or waits,
still registered. After ten minutes from each failure, the same IDs become eligible again;
polling and available capacity determine when they run. A restart can retry sooner. Key declines
last for the worker process. Newly posted job IDs can retry immediately; reposting an open job
reuses its ID.
Operational errors still exit 2. Preparation history belongs to the checkout, not shared state.
Without `worker`, install linked dependencies yourself; no setup runs.

#### Moving a project onto posted jobs

Do it a few tasks at a time; `proof run` keeps working beside it.

1. Pin a version with `post` and `work`. No key changes.
2. In the root `proof.yaml`, declare `worker: {setup, inputs}` with the install script your
   other checkouts use.
3. Add `platforms` to a few cheap tasks that need no services and no secret. List only the
   platforms a task has really run on.
4. Push. Only a clean commit on a remote-tracking branch can be posted.
5. With a worker ready on another host, post from yours: `proof post --tasks a b --wait`.
   An ordinary post skips a task already PROVEN; use `post --fresh` with a fresh worker for
   a trial. Post before starting `proof work --once`, which exits at once on an empty queue.
6. Check that each `finished job` line names the worker's host. If another clone proved the
   task first, the job still finishes green, naming that host.
7. Then move tasks that need services. Give each its services through a provider that starts
   them for the run on ports it chooses, with state that does not outlive the run: fixed ports
   collide with another checkout on the worker's host, and a long-lived database carries one
   commit's migrations into the next.

#### Posting from a landing

A gate that runs before a push checks a commit no worker can fetch, so it can post nothing. Where a
project's expensive set already runs at a landing step, no gate needs to change:

1. Merge the trunk into the branch and push it.
2. Use `proof run --offer` for the landing's selection. This host runs tasks as its cores become
   available while workers take offered tasks. Local-only tasks start alongside them. The run
   waits for claimed jobs, names each host (including a worker on this host), and counts remote
   green, red and incomplete outcomes in its summary and exit status. Remote reds print the
   same private tail as `post --wait`.
3. Land only after the entire selection succeeds. This repository's `scripts/merge-proven`
   performs the offered run and merges the pull request.

```sh
proof run --offer --jobs 2
```

Only selected RUN tasks declaring `platforms` with a decidable key are offered. PROVEN and
REFUSED tasks are not posted; `--rerun-red <reason>` preserves the decision's reason on offered
reds and on local-only reruns. A keyless RUN explains why it is not offered and runs here.
Existing open jobs are joined. This host may claim its exact jobs even when their platforms
exclude it, just as a plain run may execute those tasks; worker discovery still respects platforms.
A task this host has no room for stays open, and any live worker with room may claim it.
Losing the store returns outstanding work to local admission.

A released or expired job returns to local admission. Providers serve only local dependents,
stop when that demand ends, and restart if a remote dependent returns.

Tracked or untracked dirt, HEAD absent from all remote-tracking branches, a missing or excluded
shared store, or an unreachable store prints one offer explanation and uses a plain run.
Store diagnostics still print independently. If the store becomes unavailable later, outstanding
work runs here, including remotely claimed tasks; one explanation names held claims left to lease
expiry. A partition can cause duplicate execution, but cannot create a proof from a job row alone.
A selected key that changes runs here and leaves the old posted identity open. Jobs are not
withdrawn on interruption: healthy-store claims return after local tasks and providers drain;
SIGINT exits 130 and SIGTERM 143. No commit is pushed by offering.

`--offer` is opt-in and cannot combine with `--staged` or `--strict-inputs`
(usage error, exit 2). [The command reference](docs/commands.md#offering-a-run) gives the details.

Proofs are keyed by the tree, not the commit: a pushed branch that contains the trunk has the tree
a trial merge produces, even when the landing tool makes its own local merge commit. If the trunk
moves in between, only tasks whose keys changed run again. Where the expensive set runs in a
pre-push hook, move it to the landing or merge step first; this repository's
[`scripts/merge-proven`](scripts/merge-proven) is that step.

#### Setting up a worker host

- Give the worker a clone that nothing else uses. It checks out detached commits and refuses a
  dirty tree. A fresh clone has no untracked files, so anything a task reads from one (an
  environment file, a credential) is the operator's to supply in the worker's own environment.
  Leave `platforms` off a task that needs a real secret.
- Install once by hand with the setup command. `proof work` runs from the clone's installed
  dependencies. `worker.setup` runs after listing a posted commit, before claiming jobs.
  Failed setup holds those IDs aside locally for ten minutes before retrying. Restart workers
  running older releases to use this retry rule.
- Keep setup to installs, and name the same script your other checkouts use so there is one
  copy. Setup reruns only when its command or inputs change, and a worker moves between
  commits, so state built for one commit (a migrated database, generated files) would be
  inherited by the next. The rule is: a task never meets state built for another commit,
  and nothing a run wrote survives it. Supply transient service state through a
  [provider](#providers) that creates and cleans it with its run. Installed dependencies,
  preparation records and proof records keep their own lifetimes.
- Put each clone in `host.yaml` and run `proof host` from a separate stable install.
  It runs each clone's pinned proof and restarts it on every exit. The worker takes its
  turn in the host's core budget with every other proof run there. When setup replaces
  its installed version, or a job changes proof's own source-checkout package version,
  the worker exits 2 before claiming jobs and the host starts the new version. Successful
  setup is remembered. A global install or separate source checkout is not compared.
  Use the service examples below to keep the host process running across login sessions.
- An ordinary post skips a PROVEN task; a fresh post requests execution through a fresh worker.
- Tools a task finds on `PATH` are the worker host's own. Versions and the operating system
  are not in a key unless the task declares a dimension for them, so a green from one
  platform proves the task for every clone. A task whose dimension differs on the worker
  is returned with its key mismatch, not run.

`--once` drains eligible work and exits 0 for green, 1 for a setup decline or other outcomes,
or 2
for an operational error. An empty queue exits at once, so post before a by-hand run.
It waits when eligible jobs exist but the host has no room, using the ordinary
`core budget: holding a; price 1.0 cores; claimed 1.0 of 1 cores` diagnostic.
Omit it to wait for more jobs. One `post` makes all its jobs visible together.
See [command details](docs/commands.md#work).

`proof run` defaults to the machine’s `os.availableParallelism()` concurrent tasks.
Use `proof run --jobs 2` to set a positive safe integer limit, or `proof run --jobs 1`
for live combined stdout/stderr. Above one job, output appears in completed task blocks;
resource lanes still cap admission within the job limit. Before the plan and execution,
`run: <n> tasks, jobs <j>` prints the selected count (including PROVEN and UNREACHED)
and effective limit, even for empty selections or limits above the task count.

**Use `lane: solo` as a last resort.** Its tasks run first, alone, in declared order, and until
the last one ends, this host's workers take no jobs from any project, however little CPU the task
uses. One project's browser tests, marked `solo`, used about 2 of 16 cores and kept a shared host
from queued work for 3.7 of 12 hours. Most tasks marked `solo` need something smaller
([what to use instead](docs/commands.md#before-you-use-solo)).

Non-solo tasks start by lane pressure (pending median time divided by lane capacity; unlaned
tasks divided by `--jobs`), then longest median, then declared order, so the longest lane starts first.
On an overloaded host, non-solo tasks instead start by shortest median, unknown last, with
ties in declared order. Normal tasks precede background tasks and lanes at capacity still wait.
The first such start prints `admission: overloaded host; shortest eligible task first (unknown last): <task>`
once per run; solo starts do not consume that explanation.
Every run, including `--jobs 1`, records claims in an atomic core budget shared by runs
using the same state directory. Normal and background tasks wait until their price fits beside the larger of claimed cores and measured busy cores plus the unseen fraction of claims younger than ten seconds. Provider `start-cores` uses the same rule. A task pays the highest cores of its last ten greens (one without history, minimum 0.1)
plus the declared `cores` of every provider it needs. The hold line names the held task
with this full price. Refused runs take turns by arrival within their priority, giving up their place on each
admission. Long holds report again about once a minute. Jobs, lanes and solo precedence
still apply. On completion, positive waiting appends `; held <n.n>s` after cores in the
summary and is stored as `held_seconds`. It measures wall time from the first refused
claim to admission. Jobs and lanes
before the first refusal and provider starts are excluded. After a refusal, time still
counts while a cheaper task in the same run holds the job slot. Never held is 0;
older and manually recorded rows have NULL. `proof stats` totals measured waiting:
overlapping tasks each count, so sums are task time, not elapsed time.
See the [command reference](docs/commands.md) for pricing, waiter expiry,
startup claims, oversized tasks and mixed-version limits.

`proof run --staged` defaults to `--priority immediate`; other local runs default to
`normal`. Immediate tasks start without waiting for overload, cores, task memory or the
normal waiter line. Their claims still count against other runs, and they leave waiting
runs' places unchanged. The first line includes `; priority immediate`. Jobs, lanes and
`lane: solo` still apply within the run, and declared containers still reserve memory.
Use the class explicitly for local work, or override the staged default:

```sh
proof run --priority immediate --tasks lint
proof run --staged --priority normal
```

`proof run --priority background` waits behind normal work for cores and for container
reservations that are still waiting. A held reservation stays held, and running tasks continue.
Within either class, runs keep arrival order. After ten minutes of waiting, a background run
joins the end of the normal line, ahead of later normal arrivals. The age starts at its first
request, not its latest retry. A background hold appends `; behind normal work`, and the first
run line names `priority background`. If everything fits, both classes start without a hold.
`--fresh` does not change class. For a declared task `a`:

```sh
proof run --priority background --tasks a
proof run --fresh --priority background --tasks a
```

`--priority` accepts `immediate|normal|background`; unknown, missing or repeated values exit 2.
Immediate with `--offer` or on `post` exits 2. Post and offer accept normal (the default)
or background and store the class per job. A normal post or offer promotes a shared,
unclaimed background job; background never demotes it, and claimed jobs keep their class.
Workers retain one provider lifetime and container reservation across mixed job classes.
`scripts/nightly` uses `--fresh --offer --priority background`.

```sh
proof run --fresh --offer --priority background
```

Run mode (`--fresh`, `--staged` or `--since <ref>`), `--strict-inputs`, `--jobs N`
and `--set <name>` may appear in any order, for example
`proof run --fresh --set commit --jobs 1` with a declared `commit` set.
`--tasks <id> ...` consumes the remaining IDs and must come last, though
`--strict-inputs`, `--offer` and `--priority` also work after it. Repeated or conflicting flags, missing values and unknown arguments
exit 2 with usage.

## Sharing proofs across machines

With no configuration, proofs live in a local SQLite file
(`${XDG_STATE_HOME:-~/.local/state}/proof/proof.db`) and are shared by every clone on that machine.

To share them across machines, run Postgres on one always-on machine and point every machine at
it. [docs/store.md](docs/store.md) is the full guide, and its setup block is executed by the test
suite. The shape, using Docker and [Tailscale](https://tailscale.com):

1. **Start Postgres on the host** with the guide's commands: a digest-pinned image, a named volume,
   a password, published only on `127.0.0.1:5432` so the LAN can't reach it.
2. **Expose it on your tailnet** through the host's own Tailscale. The container doesn't join the
   tailnet and isn't a new device:
   ```sh
   tailscale serve --bg --tcp 5432 tcp://127.0.0.1:5432
   ```
   Use `serve`, never `funnel` (which would publish it to the internet).
3. **Limit port 5432** to your own devices in the tailnet policy, if your tailnet holds anything
   else. Every connection still needs the password.
4. **Point each machine at it** in `~/.config/proof/store` (directory mode 700, file mode 600), or
   `PROOF_STORE` in the environment:
   ```
   postgres://proof:<password>@<host-magicdns-name>:5432/proof
   ```
   Optionally add allowed project names, one per subsequent nonempty line. Names match
   `proof.yaml` exactly; unlisted projects use SQLite only. A URL alone allows every project,
   and `PROOF_STORE` ignores the list. See [project selection](docs/store.md#configure-clients-and-diagnose),
   including older-client and worktree behavior. Then run `bunx proof doctor` on each machine.

If the store is unreachable, proof-reading and execution commands say so and use that machine's own proofs;
`post` and `work` refuse instead of falling back. Results recorded
meanwhile aren't uploaded later. The store holds proof metadata
(task, key, outcome, host, timings, dimension hashes), plus the
encrypted failed posted-job tails described above. Readable logs and general command output
never enter the stores. Losing the store costs re-runs and any pending job requests.

**Trust boundary:** whoever can write to the shared store can have workers run a repository's
commands at a commit. Give store write access only to principals trusted with that execution.

## How this repo uses proof

This repository declares `lint`, `typecheck` and `test-fast` in both `commit` and `push`, and
`test-linux` in `merge`. [scripts/generate-tasks.ts](scripts/generate-tasks.ts) adds one `merge` task
per slow test file, such as `slow:post`, so a red or an edited support file reruns only the files it
touches. Run some with `bun src/cli.ts run --tasks slow:post slow:work`: the merge reuses their
proofs. Each sandbox holds only the files its command reads. Coverage makes `proof lint` reject unowned source, script
and test files.

See [proof.yaml](proof.yaml) for the declarations.

The ordered pre-commit hook scans secrets, then runs:

```sh
bun --no-env-file src/cli.ts lint
bun --no-env-file src/cli.ts run --staged --set commit
```

The staged call is immediate without changing the hook script. Commit checks should finish
within 60 seconds and mostly reuse proof. A hook starting containers still waits for their
reservation and falls outside that intent.

The pre-push hook scans outgoing commits for secrets with Git's ref-update stdin,
then runs:

```sh
bun --no-env-file src/cli.ts run --jobs 4 --set commit
```

A cold commit executes lint, typecheck and fast tests; the push reuses those proofs. The slow
tests and the Linux process-control suite are the `merge` set, and run after the push, because a
worker can only fetch a pushed commit. [`scripts/merge-proven`](scripts/merge-proven) is the only
way a branch reaches main: on a pushed branch that contains main it posts the `merge` set, waits
while the workers on every registered host run what they may take, runs the rest locally, and
merges the pull request only when all of it is proven. A README-only commit runs no task. Editing `docs/store.md` selects slow tests because they execute its
setup example. Test edits rerun lint and typecheck; fast and slow test inventories select
their respective test task. The sprint gate retains `bun install --frozen-lockfile`.

The host test scripts run under [`scripts/guarded`](scripts/guarded), which kills every
descendant on exit, timeout or memory cap. It is a repository script, not part of the
package: proof's own suite spawns many `proof run` processes against synthetic
repositories, and one runaway sweep is enough to exhaust a shared machine.

The Linux gate requires Docker and builds a local image from `oven/bun:1.5.0` with git and procps
once, then runs as the image's non-root user with no network. Run it from the repository root:

```sh
bun --no-env-file src/cli.ts run --tasks test-linux
```

It mounts the current checkout (or proof's task sandbox) read-only, with state and temporary
fixtures inside the container. Only the Linux, memory, timeout, orphan, jobs and task-cores files
run there; macOS FFI fault injections stay on the host. That container has an init reaper. A
first, short container without one runs the single case of a killed task process that nobody
reaps, as on a worker whose PID 1 is not an init. Each container has a 4 GB memory limit with no
extra swap and two CPUs, and they run one after the other. The runner's 780-second deadline
reserves cleanup time inside the outer guard; independent container deadlines (120 and 700
seconds) survive host runner loss. Normal exit, deadline and SIGINT/SIGTERM/SIGHUP remove its
named containers after checking ownership labels and absence of a Compose project label. A later run reaps containers
whose labelled host owner pid is dead. `PROOF_LINUX_DEADLINE_SECONDS` can shorten the host deadline
for cleanup checks. `scripts/guarded` bounds host processes; the Linux runner bounds its container.

## How it was built

proof went from a design doc to daily use in two application repositories in about six
weeks. The work ran as an Extreme Programming team of coding agents under
[xp-plugin](https://github.com/paulingalls/xp-plugin). Each card named an outcome and the
command that proves it, traced to the owner's [requirements](docs/2026-10-30-proof-requirements.md).
A planner planned it and a fresh agent reviewed the plan, an executor built it in its own
worktree, and a reviewer with none of the executor's context attacked the diff before it
landed. The two consumer repositories'
agents filed what they hit (a false red, a 25-minute setup stall, a memory spike, a run
orphaned by a killed harness), and each became a card with a command that failed before
the fix and passes after it. The [changelog](CHANGELOG.md) records every release, with the
measurement that motivated it.

The project holds itself to a short list of constraints: zero runtime dependencies, fail
loud and never skip silently, test behavior at the outermost boundary once, files capped
at 500 lines, and no consumer vocabulary in the core.

## Status

Pre-alpha, and in daily use. TypeScript on Bun, zero runtime dependencies, [MIT](LICENSE). The `proof`
bin starts with `env -S`, which BusyBox (Alpine) lacks.

## Docs

- [Commands](docs/commands.md): every flag, output line and exit code.
- [Shared store](docs/store.md): Postgres over Tailscale, executed by the test suite.
- [Ubuntu worker machines](docs/machines.md): root SSH provisioning, deploy keys and the host service.
- [Requirements](docs/2026-10-30-proof-requirements.md): the owner's decisions. Where the other docs conflict with these, these win.
- [Design](docs/2026-10-29-test-proof-design.md): inventory, measurements, model, CLI, and build-vs-adopt.
- [Adversarial review](docs/2026-10-29-test-proof-design-answers.md): answers to the design's open questions.


### Ubuntu worker machines

`bun --no-env-file scripts/linux-host.ts add <name> [--proof-ref <ref>]` provisions Ubuntu 24.04
over root SSH from `~/.config/proof/machines/<name>.yaml` (or `$XDG_CONFIG_HOME/proof/machines/`).
It installs system tools, the tested Bun, repository deploy keys and a boot-enabled `proof-host`
service, then uses `host add` for new workers. Matching existing workers are left alone.
With the owner's URL in `~/.config/proof/store-owner`, it creates a restricted store login
for the machine. `store: tunnel` installs a separate reverse SSH tunnel on a Mac whose store
listens on loopback. `scripts/linux-host.ts remove <name> [--gone]` finishes running jobs and
revokes the machine's access; it leaves the machine and its clones. See
[machine setup](docs/machines.md) for the settings, prerequisites and installed-package path.

To create a DigitalOcean machine first, install and authenticate `doctl`, prepare those settings
with `ssh: machine`, and run the optional example with your size, region and SSH key ID:

```sh
bun --no-env-file examples/digitalocean/create-host.ts test --size s-2vcpu-2gb --region nyc1 --ssh-key 123
```

It shows hourly and monthly prices and asks before creating resources (`--yes` for nonterminal
use), manages the `proof-test` SSH firewall, writes the public address and calls `linux-host add`.
Retries reuse the named droplet; a new allocation clears only its old host-key pin. Follow
[the example's removal and resize guidance](docs/machines.md#digitalocean-example) before
replacing or deleting a billed droplet. Other clouds need only an Ubuntu machine and SSH address.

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
[linux-host](docs/machines.md) supplies keys and system packages. Otherwise supply them yourself;
git uses your existing git and ssh settings. `linux-host` also supplies the store login and optional
tunnel; for a by-hand `host add`, supply store connectivity yourself.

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

Give every host the same shape, so a new one is a copy and a difference is a finding:

- one `proof host` service, one `host.yaml`, one clone per entry under one folder;
- an ordinary entry for each project the host should help, and a `fresh: true` entry with its
  own clone for each project whose nightly posts;
- in `env`, only what differs from the service's own: a `PATH` for the project's toolchain, a
  value that keeps this clone's ports or container names apart from another clone of the same
  project, and an empty string for any variable that would let a test spend money;
- no `.env` in any clone.

To restart one worker, bring its clone to the commit you want and run `proof host --drain <worker>`:
it finishes its running jobs first. `proof host --drain` does that for all of them and then exits, so
the service manager starts the host on new code; `--stop` and `--start` pause workers. SIGTERM
returns a busy worker's jobs unfinished. An idle worker keeps the version it started with until it
takes a job from a newer commit; `proof doctor` in the project shows each worker's version.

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
SIGTERM unless `ExitTimeOut` gives it longer; 0 would let one stop block a shutdown. Enable user lingering if this
Without `ProcessType` Interactive, launchd runs workers at a lower priority than a terminal does.
Linux user service must survive logout. Logs go to the journal (systemd) or the
explicit output paths (launchd).
