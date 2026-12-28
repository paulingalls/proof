# proof

This repository builds `proof` and uses it on itself, for everything. If we do not use it, nobody
should.

## Tests run only through proof

Never run `bun test`, with or without `scripts/guarded`. A bare run is refused by
`test/support/require-proof.ts`; do not work around the refusal.

- One slow test file: `bun --no-env-file src/cli.ts run --tasks slow:<name>` (the file
  `test/<name>.slow.test.ts`).
- The fast tests: `bun --no-env-file src/cli.ts run --tasks test-fast`.
- A card's Acceptance: `bun --no-env-file src/cli.ts run --tasks ...`, so the push gate reuses it.
- To see one failing test's output, read the log path the red task prints.
- To repeat a file that is already proven, for example to chase a flake: `bun --no-env-file src/cli.ts
  run --fresh --tasks slow:<name>`.
- A red task is not rerun unchanged. Read its log first; then either change something or rerun it
  with `--rerun-red "<what you found>"`.

## The slow tests run at the merge, on the workers

A push runs only the quick set (secrets, lint, typecheck, fast tests). Nothing merges to main except
through `scripts/merge-proven`, run on the pushed branch after merging `origin/main` into it: it posts
the slow set for that commit, waits while the workers on every host run it, runs here what no worker
may take, and merges the pull request only when the whole `merge` set is proven. Never `gh pr merge`
by hand. After `xp.py free land` or `sprint land` opens the pull request, this script is the merge.

To land a card: merge `origin/main` into the branch and push it; run `bun --no-env-file src/cli.ts post
--set merge --wait` there, so the workers prove the slow set; then `xp.py free land`, whose Acceptance
finds its tasks proven; then `scripts/merge-proven`. `xp.py free land` makes its own local merge commit
before Acceptance, which no worker can fetch, so Acceptance itself never posts; proofs are keyed by the
tree, and a pushed branch that contains main has the tree that merge produces.

## Every feature is used here first

- This repository is listed in each host's `~/.config/proof/store`; `proof doctor` must not say
  "store not used".
- A proof worker runs on each host for this repository. Whoever releases restarts them on the new tag.
- A new feature (posting, workers, offers, fresh jobs, log tails) is used on this repository's own
  gates before any other project is asked to adopt it.
- A wasted test run here is a defect: fix it at once.

The rest of the rules are in `.xp/constraints.md` and `.xp/system.md`.
