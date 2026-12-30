#!/bin/bash
set -Eeuo pipefail
umask 077
export PATH=/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
version=$1
ref=$2
stable=/home/proof/proof-host
url=https://github.com/paulingalls/proof.git
step=lock
# host add replaces host.yaml by rename; concurrent additions can lose an entry.
install -d -m 755 /var/lib/proof-linux-host
exec 9>/var/lib/proof-linux-host/lock
chmod 644 /var/lib/proof-linux-host/lock
flock -x 9
mkdir -p /var/log/proof-linux-host
log=$(mktemp /var/log/proof-linux-host/run.XXXXXX)
input=$(mktemp /run/proof-linux-host.XXXXXX)
exec 3>&1
trap 'rm -f "$input"' EXIT
trap 'status=$?; printf "step: %s failed (exit %s); log: %s\n" "$step" "$status" "$log" >&3; exit "$status"' ERR
IFS= read -r login
cat > "$input"
exec >>"$log" 2>&1
runstep() {
  step=$1
  printf 'step: %s\n' "$step" >&3
}
# Containers read files mounted from the clones as other users, so only root's files stay private.
open=(bash -c 'umask 022; exec "$@"' --)
asproof() { runuser -u proof -- "${open[@]}" "$@" 3>&- 9>&-; }
cli() { asproof /usr/local/bin/bun --no-env-file "$stable/src/cli.ts" "$@"; }
settings() { /usr/local/bin/bun --no-env-file "$stable/scripts/linux-host-settings.ts" "$@" < "$input"; }
if [ "$version" = remove ]; then
  runstep removal
  changed=false
  if systemctl is-active --quiet proof-host; then
    cli host --stop
    changed=true
  fi
  if [ -f /etc/systemd/system/proof-host.service ]; then
    if systemctl is-enabled --quiet proof-host; then changed=true; fi
    systemctl disable --now proof-host
    if systemctl is-active --quiet proof-host; then false; fi
  fi
  store=/home/proof/.config/proof/store
  if [ -f "$store" ]; then rm "$store"; changed=true; fi
  keys=/root/.ssh/authorized_keys
  if [ -f "$keys" ] && grep -qE " proof-tunnel $ref$" "$keys"; then
    awk -v comment="proof-tunnel $ref" 'substr($0, length($0)-length(comment)) != " " comment' "$keys" > "$keys.new"
    chmod 600 "$keys.new"
    mv "$keys.new" "$keys"
    changed=true
  fi
  if $changed; then printf 'removed: remote\n' >&3; fi
  exit 0
fi
drain() {
  if systemctl is-active --quiet proof-host; then cli host --drain; fi
}
# Before Docker makes its first link. Existing links keep IPv6: this SSH session may be using it.
runstep ipv6
printf 'net.ipv6.conf.default.disable_ipv6 = 1\n' > /etc/sysctl.d/90-proof-ipv6.conf
sysctl -p /etc/sysctl.d/90-proof-ipv6.conf
runstep packages
packages=(git curl unzip ca-certificates build-essential procps sudo docker.io docker-compose-v2 docker-buildx ufw util-linux)
missing=()
for package in "${packages[@]}"; do
  [ "$(dpkg-query -W -f='${Status}' "$package" 2>/dev/null || true)" = 'install ok installed' ] || missing+=("$package")
done
if [ "${#missing[@]}" -gt 0 ]; then
  # A new machine's first boot runs apt too. Its status is its own; apt reports what matters here.
  if command -v cloud-init >/dev/null; then cloud-init status --wait || true; fi
  apt-get update
  DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 install -y --no-install-recommends "${missing[@]}"
fi
runstep user
if ! id proof >/dev/null 2>&1; then useradd -m -s /bin/bash proof; fi
[ "$(getent passwd proof | cut -d: -f6)" = /home/proof ]
chown proof:proof /home/proof
getent group docker >/dev/null
usermod -aG docker proof
getent group proof-tools >/dev/null || groupadd --system proof-tools
[ -z "$(getent group proof-tools | cut -d: -f4)" ]
[ "$(id -gn proof)" != proof-tools ]
install -d -o proof -g proof -m 700 /home/proof/.config/proof /home/proof/.ssh
chown -R proof:proof /home/proof/.config /home/proof/.ssh
if [ -n "$login" ]; then
  store=/home/proof/.config/proof/store
  printf '%s\n' "$login" > "$store.new"
  if [ -f "$store" ]; then tail -n +2 "$store" >> "$store.new"; fi
  chown proof:proof "$store.new"
  chmod 600 "$store.new"
  mv "$store.new" "$store"
  printf 'login: installed\n' >&3
fi
chmod 600 /home/proof/.config/proof/store
install -d -o proof -g proof /home/proof/workers
printf '%%proof-tools ALL=(ALL) NOPASSWD: ALL\n' > /etc/sudoers.d/proof-tools
chmod 440 /etc/sudoers.d/proof-tools
visudo -cf /etc/sudoers.d/proof-tools
runstep docker
docker --version
docker compose version
docker buildx version
systemctl enable --now docker
runstep bun
case "$(uname -m)" in x86_64) arch=x64;; aarch64) arch=aarch64;; *) false;; esac
if [ ! -x /usr/local/bin/bun ] || [ "$(/usr/local/bin/bun --version)" != "$version" ]; then
  directory=$(mktemp -d /run/proof-bun.XXXXXX)
  curl -fsSL "https://github.com/oven-sh/bun/releases/download/bun-v${version}/bun-linux-${arch}.zip" -o "$directory/bun.zip"
  unzip -q "$directory/bun.zip" -d "$directory"
  install -m 755 "$directory/bun-linux-${arch}/bun" /usr/local/bin/bun
  rm -rf "$directory"
fi
[ "$(/usr/local/bin/bun --version)" = "$version" ]
ln -sfn bun /usr/local/bin/bunx
runstep firewall
# SSH may listen on a nonstandard port; keep precisely those TCP ports reachable.
ports=$(/usr/sbin/sshd -T | awk '$1 == "port" {print $2}')
[ -n "$ports" ]
ufw default deny incoming
ufw default allow outgoing
for port in $ports; do ufw allow "$port/tcp"; done
# Docker admits its published ports ahead of ufw's chains; only its DOCKER-USER chain comes first.
if ! grep -q '^:DOCKER-USER' /etc/ufw/after.rules; then
  cat >> /etc/ufw/after.rules <<'RULES'
*filter
:DOCKER-USER - [0:0]
-A DOCKER-USER -i docker0 -j RETURN
-A DOCKER-USER -i br-+ -j RETURN
-A DOCKER-USER -m conntrack --ctstate NEW -j DROP
COMMIT
RULES
fi
ufw --force enable
ufw reload
runstep proof
if [ -e "$stable" ]; then
  [ "$(asproof git -C "$stable" config --get remote.origin.url)" = "$url" ]
  [ -z "$(asproof git -C "$stable" status --porcelain)" ]
else
  asproof git clone -- "$url" "$stable"
fi
asproof git -C "$stable" fetch origin "$ref"
target=$(asproof git -C "$stable" rev-parse 'FETCH_HEAD^{commit}')
current=$(asproof git -C "$stable" rev-parse --verify HEAD 2>/dev/null || true)
if [ "$current" != "$target" ] || [ ! -f "$stable/scripts/linux-host-settings.ts" ]; then
  drain
  asproof git -C "$stable" checkout --detach "$target"
fi
runstep service
unit=$(mktemp /run/proof-host-unit.XXXXXX)
cat > "$unit" <<'UNIT'
[Unit]
Description=Proof worker host
After=network-online.target docker.service
Wants=network-online.target

[Service]
User=proof
Environment=HOME=/home/proof
Environment=PATH=/usr/local/bin:/usr/bin:/bin
WorkingDirectory=/home/proof
ExecStartPre=/usr/bin/flock -s /var/lib/proof-linux-host/lock /bin/true
ExecStart=/usr/local/bin/bun --no-env-file /home/proof/proof-host/src/cli.ts host
Restart=always
RestartSec=1
KillMode=mixed
TimeoutStopSec=infinity

[Install]
WantedBy=multi-user.target
UNIT
if ! cmp -s "$unit" /etc/systemd/system/proof-host.service; then
  drain
  install -m 644 "$unit" /etc/systemd/system/proof-host.service
  systemctl daemon-reload
fi
rm -f "$unit"
runstep workers
changed=false
while IFS= read -r worker; do
  runstep "worker $worker access"
  mapfile -t spec < <(settings spec "$worker")
  repo=${spec[0]}
  host=${spec[1]}
  if [ -n "$host" ]; then
    alias=${spec[2]}
    key=/home/proof/.ssh/proof-${spec[3]}
    if [ ! -f "$key" ]; then asproof ssh-keygen -t ed25519 -N '' -f "$key"; fi
    [ -f "$key.pub" ]
    config=/home/proof/.ssh/proof-repositories
    install -d -o proof -g proof -m 700 "$config"
    include='Include /home/proof/.ssh/proof-repositories/*'
    if ! grep -qxF "$include" /home/proof/.ssh/config 2>/dev/null; then
      temporary=$(mktemp /home/proof/.ssh/config.XXXXXX)
      printf '%s\n' "$include" > "$temporary"
      if [ -f /home/proof/.ssh/config ]; then cat /home/proof/.ssh/config >> "$temporary"; fi
      chown proof:proof "$temporary"
      mv "$temporary" /home/proof/.ssh/config
    fi
    printf 'Host %s\n  HostName %s\n  User %s\n  Port %s\n  IdentityFile %s\n  IdentitiesOnly yes\n  BatchMode yes\n  StrictHostKeyChecking accept-new\n' "$alias" "$host" "${spec[4]}" "${spec[5]}" "$key" > "$config/${spec[3]}"
    chown proof:proof "$config/${spec[3]}"
    if ! asproof git ls-remote -- "$repo" HEAD; then
      settings key "$worker" >&3
      printf 'step: worker %s access failed; log: %s\n' "$worker" "$log" >&3
      exit 75
    fi
  elif ! asproof git -c credential.helper= -c core.askPass= ls-remote -- "$repo" HEAD; then
    printf 'step: worker %s clone failed; give its ssh form\n' "$worker" >&3
    exit 1
  fi
  if settings matches "$worker"; then continue; fi
  runstep "worker $worker tools/setup"
  runuser -u proof -g proof -G docker -G proof-tools -- "${open[@]}" /usr/local/bin/bun --no-env-file "$stable/scripts/linux-host-settings.ts" add "$worker" < "$input" 3>&- 9>&-
  changed=true
done < <(settings names)
if $changed; then drain; fi
runstep readiness
flock -u 9
if [ -f /home/proof/.config/proof/host.yaml ]; then systemctl enable --now proof-host; fi
settings ready
# Expected for what only a Mac has; anything else is a tool the machine lacks.
grep '^Dimension .*: unavailable' "$log" | sort -u >&3 || true
printf 'step: ready\n' >&3
