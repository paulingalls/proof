# proof

This repository builds `proof` and uses it on itself, for everything. If we do not use it, nobody
should.

## Tests run only through proof

Never run `bun test`, with or without `scripts/guarded`. A bare run is refused by
`test/support/require-proof.ts`; do not work around the refusal.

- One slow test file: `bun --no-env-file src/cli.ts run --tasks slow:<name>` (the file
  `test/<name>.slow.test.ts`).
- The fast tests: `bun --no-env-file src/cli.ts run --tasks test-fast`.
- A card's Acceptance: `bun --no-env-file src/cli.ts run --offer --tasks ...`, so workers share it.
- To see one failing test's output, read the log path the red task prints.
- To repeat a file that is already proven, for example to chase a flake: `bun --no-env-file src/cli.ts
  run --fresh --tasks slow:<name>`.
- A red task is not rerun unchanged. Read its log first; then either change something or rerun it
  with `--rerun-red "<what you found>"`.

## How the work is run

- A change to proof goes through an xp card, with its independent review, however urgent. A
  one-line fix, a docs-only change or a release bump may go by hand; ask for a review of those too
  when being wrong would be silent.
- Start the fix when the cause is found. Ask Paul only about money, requirements or product
  behaviour, and keep working while waiting.
- Two leads work here. Neither reserves files or sets a landing order: say what you are building so
  nothing is built twice; whoever is ready lands, and the other merges main.
- A failure under load is a finding about performance. Read the timings; never hold a release,
  an upgrade or a run for a quiet host, and never raise a timeout to make it pass.
- When a disk, memory or time limit is hit, find what fills or slows it. Do not raise the limit.
- Widen a failing test's report before explaining its red: an explanation fitted to a thin log has
  been wrong here.
- The shared store's tables belong to an owner role; hosts log in as roles that cannot change them.
  A branch or release that changes the store's setup statements (`initialize*`) is applied with
  `scripts/apply-schema` from that tree: before the branch first opens the store, and before a tag
  is announced. `docs/store.md` has the setup.
- One step per command. Each land merges, tags, tells the projects and reports before the next
  begins; a merge that has not been independently reviewed gets a review afterwards.
- Merge without asking once the merge set is proven and no review finding is open. At each tag,
  tell every project what changed and what needs care.
- Fix any gap a consuming project hits in the README, docs or a tool without being asked, and
  merge a ready pull request to keep it moving.

## The slow tests run at the merge, on the workers

A push runs only the quick set (secrets, lint, typecheck, fast tests). Nothing merges to main except
through `scripts/merge-proven`, run on the pushed branch after merging `origin/main` into it: one
`run --offer --jobs 4 --set merge` shares tasks with workers while running here, waits for claimed
jobs, and merges the pull request only when the whole `merge` set is proven. Never `gh pr merge`
by hand. After `xp.py free land` or `sprint land` opens the pull request, this script is the merge.

To land a card: merge `origin/main` into the branch, then `xp.py free land`, then
`scripts/merge-proven`. Land pushes the commit before it runs Acceptance (xp-plugin 1.28.0), so write
Acceptance as `run --offer --tasks ...` and the workers share it.

## Every feature is used here first

- This repository is listed in each host's `~/.config/proof/store`; `proof doctor` must not say
  "store not used".
- A proof worker runs on each host for this repository. Whoever releases restarts them on the new tag.
- A new feature (posting, workers, offers, fresh jobs, log tails) is used on this repository's own
  gates before any other project is asked to adopt it.
- A wasted test run here is a defect: fix it at once.

The rest of the rules are in `.xp/constraints.md` and `.xp/system.md`.
