# System

**Product**: `proof` tells anyone working on a repository exactly which tests and
gates must run after a change and which are already proven, and shares that proof
across clones and machines through one Postgres store. Day-one consumers are
app-a (a Bun and Python monorepo, about 230 tasks) and app-b (a smaller Bun
monorepo). Requirements: `docs/2026-10-30-proof-requirements.md`; design and
review alongside it in `docs/`.

**Stack**: TypeScript on Bun (>= 1.5.0), zero runtime dependencies. Tests are
Bun tests run only as proof tasks (`bun --no-env-file src/cli.ts run --tasks ...`; a bare
`bun test` is refused). `tsc --noEmit`, Biome for lint and format. Store: Postgres in a pinned Docker
image (`Bun.sql`), with a local `bun:sqlite` replica. A test run never passes `--priority
immediate`: that class is for a commit's own checks, and a held run waits or is offered. While building
or fixing a card, push the branch after each commit and run slow tasks with `--offer --jobs 4`: an
unpushed commit can only run on the host that made it.

**Surfaces & acceptance**: `examples/digitalocean/create-host.ts <name> --size <slug> --region <slug> --ssh-key <id> [--yes]` creates cloud resources, then delegates to `scripts/linux-host.ts add`. CLI (`proof plan|run|post|work|host|why|status|record|flakes|
stats|lint|doctor`, `plan --json`). Acceptance spawns the CLI as a
subprocess against a synthetic git repo built in a temp directory and asserts on
exit code, stdout and stderr. Store-backed acceptance uses `test/support/postgres.ts`,
which starts and removes its own labelled container; those tests are `*.slow.test.ts`.
Machine setup: `scripts/linux-host.ts add <name> [--proof-ref <ref>]` and
`scripts/linux-host.ts remove <name> [--gone]`. Its subprocess acceptance
drives root SSH against a labelled Ubuntu 24.04 container, using the installed host CLI.

**Distribution**: consumers depend on
`git+https://github.com/paulingalls/proof.git#vX.Y.Z` and call the `proof` bin
(`src/cli.ts`, run directly by Bun, no build). Each release is a tag; projects pin it.

**Layout**:
- `src/cli.ts`: the bin entry
- `src/`: core (parser, hashing, key, store, planner, executor, sandboxes, the core budget,
  posted jobs, workers and the host that keeps them)
- `src/adapters/`: shipped adapters (`imports-of`, `maestro`, `json`)
- `test/`: behavior tests driving the CLI
- `docs/`: requirements, design, adversarial review

**Worktree setup**: `bun install`

**Conventions**: Single quotes, semicolons, 2-space indent, 100 columns (Biome
enforces). Every task the planner decides to skip has a printable reason; every
task it runs has one too. The README is the user's manual: a card that adds or
changes a command, flag, declaration field, exit code or setup step updates
`README.md`, or `docs/commands.md` for a command's detail, in the same card, with examples run before they are written, and moves
a command from Planned to Commands when it ships. Reviewers check it.

**Card writing** (the lead reads this before writing a card; reviewers hold a card to it):
- Read or run the code a card describes before writing it; a rule recalled from memory may be gone.
- Acceptance is `bun --no-env-file src/cli.ts run --offer --jobs 4 --tasks ...`, naming every
  slow suite `scripts/generate-tasks.ts` maps to the modules touched.
- A card that adds to `src` says what it deletes and what it costs in lines.
- Decide before the builder starts: a decision added later costs a second pass.
- Public text uses the anonymized consumer names (app-a, app-b, app-c), never a real one.
