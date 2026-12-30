# Ubuntu worker machines

`scripts/linux-host.ts add <name> [--proof-ref <ref>]` provisions an Ubuntu 24.04 machine over
root SSH. Run it from the proof checkout, or from a project that installs proof by git tag:

```sh
bun --no-env-file scripts/linux-host.ts add test
# From a consuming project:
bun --no-env-file node_modules/@pi-innovations/proof/scripts/linux-host.ts add test
```

The script finds its shell payload beside itself, regardless of your current directory. The git
dependency path above was checked with a pushed candidate commit; invoking it without arguments
prints the add/remove usage and exits nonzero.

## Before running it

Use an existing SSH address or alias with noninteractive root key access.
The script uses your SSH configuration, disables agent forwarding and password prompts, and
accepts and saves the host key on first contact. Later contacts refuse a changed key. The pin
is `$XDG_STATE_HOME/proof/machines/<name>/known_hosts`, falling back to
`~/.local/state/proof/machines/<name>/known_hosts`. Verify a changed key through a trusted channel
before replacing that file. Authentication failures are reported separately from unreachable
machines. The command does not create a cloud machine or buy any resources.

Have the store owner apply the schema first, following [the two-role setup](store.md#two-roles-an-owner-and-everyday-logins).
Put the owner's URL in the invoking machine's `~/.config/proof/store-owner` (or under
`$XDG_CONFIG_HOME`), mode 0600. Every add needs it, including a repeat. The store must already
have `proof_client` with the guide's grants; this script never changes tables or applies schema.
It creates `proof_<name>` with a random password and grants only `proof_client`. The URL goes
over SSH stdin into `/home/proof/.config/proof/store`, owned by proof, mode 0600. An existing
project-list suffix is preserved. The login uses the owner's database and the settings' endpoint.

An existing machine store file must already name `proof_<name>` at that endpoint; any other
login is refused, without migration. A store login made by hand is never taken over or dropped:
if `proof_<name>` is one, both add and remove refuse, so choose another machine name. Before remote provisioning, add checks the owner connection,
`proof_client`, tunnel eligibility, Ubuntu 24.04 and the existing store identity. The first-contact
host-key pin may be saved during preflight. Passwords never belong in settings or command arguments.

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
digits and single hyphens between segments, at most 57 characters. Unknown fields fail.
Workers accept `repo`, optional
`branch`, `tools`, `fresh` (default false) and string-valued `env`. `branch` is the one a worker
is set up from, for a repository whose default branch lacks the tools script or `worker.setup`.
One repository can have one ordinary and one fresh worker on a machine. There is no `path` or `tunnel` field.
`store` accepts `host:port` for a directly reachable store, or the value `tunnel`.
Clone paths are `/home/proof/workers/<worker>`; the supervisor's separate proof checkout is
`/home/proof/proof-host`.

`store: tunnel` requires this command to run on a Mac with the owner's store reachable at
`127.0.0.1`. Otherwise use `store: host:port`. It installs
`~/Library/LaunchAgents/dev.proof.tunnel.<name>.plist`, with a separate SSH identity in the machine's
state directory. The service forwards the machine's `127.0.0.1:15432` to the owner's loopback
Postgres port, with password authentication unchanged. The key permits that reverse listener,
refuses shell commands, and cannot forward an SSH agent. The handwritten `dev.proof.tunnel`
service is left alone. Multiple named machines use separate services, keys and host-key pins.

The project must supply installed proof through its normal `worker.setup`, as described under
[host add](commands.md#keeping-a-hosts-workers-running). Proof's own checkout runs its source CLI.
The machine script delegates cloning, tools, setup and host-file writes to that command.

## DigitalOcean example

Other clouds need only an Ubuntu 24.04 machine and its SSH address; use the generic
`scripts/linux-host.ts add` above. The optional DigitalOcean example creates the cloud resources,
then calls that same command:

```sh
bun --no-env-file examples/digitalocean/create-host.ts test --size s-2vcpu-2gb --region nyc1 --ssh-key 123
```

Install and authenticate your own `doctl` first (`doctl auth init`), and select your size,
region and registered SSH key ID. Your corresponding private key must be available to root SSH.
Prepare the settings and store-owner described above first, using a top-level `ssh: machine`
placeholder in the settings. The example validates settings before allocation and replaces only
that address line with the droplet's public IPv4, preserving the rest of the file and its mode.

There is no default size. The question shows the size's hourly and monthly prices from `doctl`
before buying an Ubuntu 24.04 droplet. Answer yes to proceed; no, an empty answer or EOF refuses.
Without a terminal, pass `--yes` to authorize creation; piped yes alone does not authorize it:

```sh
bun --no-env-file examples/digitalocean/create-host.ts test --size s-2vcpu-2gb --region nyc1 --ssh-key 123 --yes
```

A repeat reuses the exact-name droplet. Its question names the existing ID, size and region;
changing the flags does not resize it. Each run manages the cloud firewall `proof-test`, creating
it once or replacing its rules and attachment on retry. That firewall admits only TCP SSH on
port 22 from IPv4 and IPv6, with outbound TCP, UDP and ICMP allowed. Other attached firewalls
are left alone. The example waits for SSH to answer before calling `linux-host add`, which
owns authentication, host-key pinning and guest setup.

Only a new allocation clears this machine's old `known_hosts` pin, just before the create request,
so a retry after an interrupted allocation finds no stale pin. Reuse preserves it: a changed-key
refusal still needs trusted verification before replacing the pin. Other machine state and
credentials remain untouched.

Failures after allocation name the resource that is still being billed and give its deletion
command. The example never deletes a droplet. Remove proof access before deleting the machine:

```sh
bun --no-env-file scripts/linux-host.ts remove test
doctl compute droplet delete test
```

Use `remove test --gone` only if the machine has already been lost. The managed cloud firewall
remains available for a replacement droplet; when retiring the name, delete `proof-test` through
DigitalOcean after the droplet is removed.

A DigitalOcean disk cannot shrink. A plan with a smaller disk requires a new droplet; CPU/RAM-only
resizes can go back down with the disk held fixed. See
[DigitalOcean's downsizing documentation](https://docs.digitalocean.com/support/can-i-make-my-droplet-smaller/).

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
bun --no-env-file scripts/linux-host.ts add test --proof-ref <commit-or-ref>
```

The ref must contain the machine scripts. A later command without `--proof-ref` returns the
supervisor checkout to this package version's tag. A foreign origin or local changes there fail
instead of being overwritten.

The last lines list project dimensions the machine cannot answer. That is expected for what only
a Mac has, such as a simulator; anything else is a missing tool. Repeat a failed command to continue. Failed tools reuse their clone and key. A worker whose
existing path, `fresh` and `env` match is skipped entirely: its tools, setup, clone and entry are
unchanged. A conflicting `fresh` or `env` is refused by `host add`. So is a changed
`repo`. A change to `tools` or `branch` for a matching entry is not applied. Removing a worker from settings does not remove
its existing host entry. Repairing a missing existing clone is also outside this command.

When a project's tools script changes, run it again on the machine as root. Stop the worker first,
since its jobs use the same clone, and check out the commit with the new script. Repeat the
worker's own `fresh` and `env`, or `host add` refuses:

```sh
clone=/home/proof/workers/ordinary
proof="runuser -u proof -- env HOME=/home/proof"
cli="bun --no-env-file /home/proof/proof-host/src/cli.ts"
cd /home/proof
$proof $cli host --stop ordinary
$proof git -C $clone fetch origin main
$proof git -C $clone checkout --detach FETCH_HEAD
runuser -u proof -g proof -G docker -G proof-tools -- env HOME=/home/proof \
  $cli host add ordinary "$($proof git -C $clone config remote.origin.url)" $clone \
  --tools scripts/worker-tools --env LANG=C.UTF-8
$proof $cli host --start ordinary
```

While creating a login, the invoking machine keeps a recoverable URL in
`$XDG_STATE_HOME/proof/machines/<name>/login` (the same fallback as the pin), mode 0600 in a
0700 directory. An interruption after role creation reuses that credential on retry; it never
rotates a working login's password. The recovery file is deleted after installation is confirmed.
If the role exists but neither machine nor recovery file has its password, add refuses and names
remove. Keep this state directory until add completes. With no host file yet, an empty worker
mapping provisions the machine without starting a host service.

Adding workers or moving the supervisor checkout drains an active host so its service can start
it again with the new configuration. An unchanged rerun leaves its processes running, and
starts any of these workers that was stopped or waiting to restart after a failure. The
`proof-host` system service starts at boot and uses `Restart=always`; it supervises the host,
and the host remains the worker supervisor. On the machine, as root:

```sh
runuser -u proof -- /usr/local/bin/bun --no-env-file /home/proof/proof-host/src/cli.ts host --drain
```

Drain waits for current work. The service starts a new host after it exits.

## Removing a machine

Run removal before deleting its workers or repositories from the settings:

```sh
bun --no-env-file scripts/linux-host.ts remove test
# Only when the machine has been lost; this never contacts it:
bun --no-env-file scripts/linux-host.ts remove test --gone
```

Normal removal first uses `host --stop` to finish running jobs and prevent worker restarts while
the host stays up. It then disables and stops `proof-host`, deletes the machine's store file
and the tunnel's authorized-key line, removes GitHub deploy keys titled exactly `proof <name>`
in each configured SSH GitHub repository, removes the generated tunnel service and local key,
and drops the machine's store login. It needs the invoking machine's store-owner and gh access.
Keys on other Git hosts must be revoked by hand.

The machine, proof user, clones, proof checkout, machine-side deploy keys and local settings remain.
Normal removal retains the host-key pin. Repeating removal succeeds and says there is nothing to
do when its resources are absent. A failed step stops the sequence; repeat it after fixing the
reported cause. An unreachable machine changes no access and names `--gone`. Changed host keys
and authentication failures have their own diagnostics and never suggest `--gone`.

`--gone` cleans GitHub keys, the generated tunnel, the store login and all local machine state,
including the pin and any pending credential. It cannot stop jobs or clean files on the machine.

## Evidence boundary

The acceptance suite runs real SSH, git, host add, doctor and workers in Ubuntu 24.04 containers,
including retries, independent deploy identities, scoped sudo, secret-safe transport, unchanged
workers, additions, drain/restart and ref selection. Its service manager executes the generated
unit's own commands. Store grants come from the SQL block in the store guide. Tunnel tests use
a recording launchctl stand-in that executes the plist's real SSH command; they check doctor
through two tunnels, shell refusal, independent cleanup, interrupted login creation and jobs
finishing during removal. Service management, firewall and sysctl operations have fixture stand-ins.
Real systemd, Docker execution, inbound firewall policy, IPv6 on newly created links and reboot
are verified on the sprint's droplet at close, separately from this card's container acceptance.
