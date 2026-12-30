# Ubuntu worker machines

`scripts/linux-host add <name> [--proof-ref <ref>]` provisions an Ubuntu 24.04 machine over
root SSH. Run it from the proof checkout, or from a project that installs proof by git tag:

```sh
bun --no-env-file scripts/linux-host add test
# From a consuming project:
bun --no-env-file node_modules/@pi-innovations/proof/scripts/linux-host add test
```

The script finds its shell payload beside itself, regardless of your current directory. The git
dependency path above was checked with a pushed candidate commit; invoking it without arguments
prints `usage: scripts/linux-host add <name> [--proof-ref <ref>]` and exits nonzero.

## Before running it

Use an existing SSH address or alias with trusted host keys and noninteractive root key access.
The script uses your SSH configuration, disables agent forwarding and password prompts, and
retains host-key verification. It does not create a cloud machine or buy any resources.

Have the store owner apply the schema first, following [the two-role setup](store.md#two-roles-an-owner-and-everyday-logins).
Put the machine's login URL on the first line of `/home/proof/.config/proof/store`, mode 600,
through your existing secret-provisioning process. The directory may exist before the `proof`
account does. Preserve any project list after that first line. Use an everyday login that cannot
change the store's tables, rather than its owner login.

The machine must reach the store directly. This command does not install a store login or a
tunnel. The settings take the store endpoint only; the login URL never belongs in settings or
command arguments. Before changing anything remotely, the script checks Ubuntu 24.04 and that
the preplaced login's endpoint matches the settings. An unreachable machine, unsupported OS,
missing login or mismatched endpoint fails at that preflight step.

## Settings

Create `$XDG_CONFIG_HOME/proof/machines/test.yaml`, falling back to
`~/.config/proof/machines/test.yaml`. Protect this file when it contains env secrets.

```yaml
ssh: machine
store: store.example.net:5432
workers:
  ordinary:
    repo: git@github.com:your-org/your-project.git
    tools: scripts/worker-tools
    env:
      LANG: C.UTF-8
  fresh:
    repo: git@github.com:your-org/your-project.git
    fresh: true
```

`ssh` names the root SSH address or alias. Machine and worker names use lowercase letters,
digits and single hyphens between segments. Unknown fields fail. Workers accept `repo`, optional
`tools`, `fresh` (default false) and string-valued `env`. There is no `path` or `tunnel` field.
Clone paths are `/home/proof/workers/<worker>`; the supervisor's separate proof checkout is
`/home/proof/proof-host`.

The project must supply installed proof through its normal `worker.setup`, as described under
[host add](commands.md#keeping-a-hosts-workers-running). Proof's own checkout runs its source CLI.
The machine script delegates cloning, tools, setup and host-file writes to that command.

## Repositories and privileges

HTTPS repositories are read anonymously. An unreadable HTTPS repository fails and asks for its
SSH form; the script never rewrites HTTPS to SSH or accepts credentials in a repository URL.

Each SSH repository gets a machine-made deploy key under `/home/proof/.ssh` and its own SSH
alias. Ordinary and fresh clones of the same repository share that key. GitHub scp and
`ssh://` forms identify the same repository. Private keys stay on the machine. Git SSH pins
new host keys on first contact; a changed host key blocks access.

For `github.com`, the invoking machine runs `gh` with its existing local authentication. It
looks for the same public key and registers a missing key read-only; it needs repository
administration rights. No gh authentication goes to the worker machine. For other Git hosts,
the command prints the repository and public key, then exits nonzero. Register that public key
with read access on the Git host and repeat the command.

Tools run as `proof`, with passwordless sudo available to that `host add` process tree. A fixed
sudo rule names the otherwise empty `proof-tools` group; the process receives that supplementary
group without adding the user to it. Ordinary workers and later sessions do not receive that
permission, including after tools fail. The Docker group is also present during tools.

Settings travel over SSH stdin. Env values reach `host add` through its environment, with only
`--env NAME` in its arguments. Remote command output is captured in root-only logs under
`/var/log/proof-linux-host/`; failures print the step, status and log path. GitHub failures keep
a protected log on the invoking machine under its proof state directory. Logs may contain tools
output, so keep them private.

## Repeating the command and upgrading

The command installs git, curl, unzip, certificates, build tools, procps, sudo and Ubuntu's Docker,
compose and buildx packages. It installs the exact Bun minimum from proof's `engines.bun`, which
is also the Linux test runner's version. It closes the firewall to everything
inbound but SSH, keeping any rule you added yourself. That covers ports your containers publish,
which Docker otherwise opens past ufw; they stay reachable on the machine itself. To open one, add
a rule above the last `DOCKER-USER` line in `/etc/ufw/after.rules`. New network links get no IPv6
address; the links the machine already has keep theirs.

The stable proof checkout uses this package version's `v<version>` tag. It is separate from every
worker checkout and requires no runtime dependency installation. To try an unreleased version:

```sh
bun --no-env-file scripts/linux-host add test --proof-ref <commit-or-ref>
```

The ref must contain the machine scripts. A later command without `--proof-ref` returns the
supervisor checkout to this package version's tag. A foreign origin or local changes there fail
instead of being overwritten.

Repeat a failed command to continue. Failed tools reuse their clone and key. A worker whose
existing path, `fresh` and `env` match is skipped entirely: its tools, setup, clone and entry are
unchanged. A conflicting `fresh` or `env` is refused by `host add`. So is a changed
`repo`. A change to `tools` for a matching entry is not applied. Removing a worker from settings does not remove
its existing host entry. Repairing a missing existing clone is also outside this command.

Adding workers or moving the supervisor checkout drains an active host so its service can start
it again with the new configuration. An unchanged rerun leaves its processes running, and
starts any of these workers that was stopped or waiting to restart after a failure. The
`proof-host` system service starts at boot and uses `Restart=always`; it supervises the host,
and the host remains the worker supervisor. On the machine, as root:

```sh
runuser -u proof -- /usr/local/bin/bun --no-env-file /home/proof/proof-host/src/cli.ts host --drain
```

Drain waits for current work. The service starts a new host after it exits.

## Evidence boundary

The acceptance suite runs real SSH, git, host add, doctor and workers in Ubuntu 24.04 containers,
including retries, independent deploy identities, scoped sudo, secret-safe transport, unchanged
workers, additions, drain/restart and ref selection. Its service manager executes the generated
unit's own commands. Service management, firewall and sysctl operations have fixture stand-ins.
Real systemd, Docker execution, inbound firewall policy, IPv6 on newly created links and reboot
are verified on the sprint's droplet at close, separately from this card's container acceptance.
