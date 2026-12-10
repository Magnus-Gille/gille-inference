#!/bin/bash
# Sandboxed render runner for krutrok on the M5 (INFER-562, step 1: CPU). Runbook:
# docs/krutrok-on-m5.md. Run as root from a checkout of an accepted commit:
#
#   sudo bash deploy/krutrok-render/install.sh toolchain   # download and verify the pinned tools
#   sudo KRUTROK_REPO_URL=... bash deploy/krutrok-render/install.sh install
#   sudo bash deploy/krutrok-render/install.sh verify      # re-run the sandbox self-test
#   sudo bash deploy/krutrok-render/install.sh stage-broker # provision an inactive broker
#   sudo bash deploy/krutrok-render/install.sh remove      # stop and remove everything it added
#
# What runs where:
#   krutrok-render-dispatch.path   starts the dispatcher (root) within a second of a job spec
#                                  arriving in /var/lib/krutrok-render/incoming
#   krutrok-render-dispatch        validates the spec, then starts each piece of work as a
#                                  transient unit in krrender.slice; writes status, log and
#                                  the result tar (see dispatch.sh)
#   krutrok-mirror (system user)   keeps a mirror of the krutrok repo; internet only
#   krutrok-job (system user)      runs the job: no network, no devices (no GPU), no home
#                                  directories, read-only system, only its cache writable
#   krutrok-render (group)         may submit jobs and read results; no members in step 1
#   /opt/krutrok-render            root-owned toolchain: Godot 4.7.2 with export templates,
#                                  CPython 3.13 with bpy 5.3.1, numpy, scipy, Pillow (pinned hashes)
# Nothing here touches the gateway, the models, the GPU, the krutrok account or Claude settings.
#
# KRUTROK_RENDER_PREFIX relocates every installed path; it exists only for the regression test.
set -euo pipefail
export LC_ALL=C
umask 022
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
P=${KRUTROK_RENDER_PREFIX:-}
JOB_USER=krutrok-job MIRROR_USER=krutrok-mirror GROUP=krutrok-render
BROKER_USER=krutrok-render-broker BROKER_ACCESS_GROUP=krutrok-render-gateway
ETC=$P/etc/krutrok-render
BROKER_STAGE=$ETC/broker-units
LIB=$P/usr/local/lib/krutrok-render
DISPATCH=$P/usr/local/sbin/krutrok-render-dispatch
CLIENT=$P/usr/local/bin/krutrok-render
STATE=$P/var/lib/krutrok-render
OPT=$P/opt/krutrok-render
UNIT_DIR=$P/etc/systemd/system
# Not krutrok-render.slice: a dash nests a slice, and krutrok.slice (interactive sessions) is
# stopped by the krutrok-egress watchdog.
SLICE=krrender.slice
UNITS=(krutrok-render-dispatch.path krutrok-render-dispatch.service "$SLICE")
BROKER_UNITS=(krutrok-render-broker.socket krutrok-render-broker.service)
TEMPLATES_NAME=4.7.2.stable
# Limits; the owner may override any of them in the environment at install.
MEMORY_MAX=${MEMORY_MAX:-8G}                      # per job step, no swap
MEMORY_RESERVE_KB=${MEMORY_RESERVE_KB:-16777216}  # MemAvailable kept for production (16 GiB)
DISK_RESERVE_KB=${DISK_RESERVE_KB:-31457280}      # free disk kept on /var/lib (30 GiB)
TASKS_MAX=${TASKS_MAX:-2048}
FILE_MAX=${FILE_MAX:-8G}                          # largest single file a job may write
LOG_MAX=${LOG_MAX:-16777216}
RESULT_MAX=${RESULT_MAX:-1073741824}
MAX_ENTRIES=${MAX_ENTRIES:-10000}
SRC_MAX=${SRC_MAX:-2147483648}
PATCH_MAX=${PATCH_MAX:-67108864}
SPEC_MAX=${SPEC_MAX:-262144}
MAX_CACHES=${MAX_CACHES:-8}
KEEP_HOURS=${KEEP_HOURS:-48}
MAX_QUEUE=${MAX_QUEUE:-20}
ADMISSION_WAIT=${ADMISSION_WAIT:-600}
INODE_RESERVE=${INODE_RESERVE:-1000000}
CACHE_MAX_KB=${CACHE_MAX_KB:-20971520}           # all caches together (20 GiB)
# Host paths no job or mirror unit may see (in addition to /home, /root, /var and /run).
HIDE='-/mnt -/media -/srv -/boot -/opt/llama.cpp -/dev/hugepages -/dev/mqueue -/etc/ssh -/etc/systemd -/etc/gille-inference -/etc/claude-code -/etc/claude-op -/etc/krutrok-egress -/etc/sudoers.d -/etc/tailscale'
# The mirror may reach the internet only: every IPv4 route except the default must lie in here.
# The mirror resolves names through public resolvers, so it needs no exception for loopback (the
# systemd-resolved stub at 127.0.0.53 would also reach every service listening on 0.0.0.0).
MIRROR_DNS=${MIRROR_DNS:-1.1.1.1 9.9.9.9}
BLOCKED_V4='10.0.0.0/8 100.64.0.0/10 172.16.0.0/12 192.168.0.0/16'
GATEWAY_PORT=${GATEWAY_PORT:-8080}
BACKEND_PORT=${BACKEND_PORT:-8091}
# GitHub's published SSH host key (https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/githubs-ssh-key-fingerprints).
GITHUB_HOSTKEY='github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl'
REPO_RE='^(https://github\.com/|git@github\.com:)[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'
cmd=${1:-}

die() { echo "ABORT: $*" >&2; exit 1; }

check_account() {  # $1 user: exists, own group only, no sudo, no subordinate IDs, no login shell
  [ "$(id -nG "$1")" = "$1" ] || die "$1 must be in its own group only"
  local out f
  out=$(sudo -n -l -U "$1" 2>&1) || true
  grep -q 'is not allowed to run sudo' <<<"$out" || die "$1 has a sudo rule"
  for f in "$P/etc/subuid" "$P/etc/subgid"; do
    [ ! -e "$f" ] || ! grep -Eq "^($1|$(id -u "$1")):" "$f" || die "$1 has subordinate IDs in $f"
  done
  case $(getent passwd "$1" | cut -d: -f7) in */nologin|*/false) ;; *) die "$1 has a login shell" ;; esac
}

CREATED=$P/var/lib/krutrok-render-identities  # names this installer created; remove deletes only these
make_account() {
  if ! id "$1" >/dev/null 2>&1; then
    useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$1"
    echo "user $1" >>"$CREATED"
  fi
  grep -qx "user $1" "$CREATED" 2>/dev/null || die "an account named $1 exists and was not created by this installer"
  check_account "$1"
}
make_group() {
  if ! getent group "$1" >/dev/null; then
    groupadd --system "$1"
    echo "group $1" >>"$CREATED"
  fi
  grep -qx "group $1" "$CREATED" 2>/dev/null || die "a group named $1 exists and was not created by this installer"
}

check_routes() {  # the mirror's address filter covers every non-default IPv4 route
  python3 -I "$HERE/job.py" routes "$BLOCKED_V4" \
    || die "an IPv4 route lies outside the ranges the mirror is denied; add it to BLOCKED_V4"
}

check_host_tools() {
  local c
  for c in Xvfb xvfb-run xauth ffmpeg git unzip curl python3 systemd-run flock numfmt; do
    command -v "$c" >/dev/null || die "$c is missing (sudo apt install xvfb xauth ffmpeg mesa-vulkan-drivers git unzip curl)"
  done
  compgen -G "/usr/share/vulkan/icd.d/lvp_icd*.json" >/dev/null \
    || die "the lavapipe Vulkan driver is missing (sudo apt install mesa-vulkan-drivers)"
  [ -e /etc/resolv.conf ] || die "/etc/resolv.conf is missing"
}

check_toolchain() {  # every file root-owned and not group- or world-writable
  local toolchain=${1:-$OPT}
  [ -x "$toolchain/bin/godot" ] && [ -x "$toolchain/bin/python3" ] && [ -d "$toolchain/godot/templates" ] \
    || die "the toolchain is missing; run: sudo bash deploy/krutrok-render/install.sh toolchain"
  [ -z "$(find "$toolchain" \( ! -user root -o ! -group root -o \( ! -type l -perm /022 \) \) -print -quit)" ] \
    || die "$toolchain has a file that is not root-owned or is group- or world-writable"
}

DL=""
trap '[ -z "$DL" ] || rm -rf -- "$DL"' EXIT
toolchain() {  # downloads only from the pinned URLs; any digest mismatch aborts
  local new=$OPT.new dl name alg digest url
  rm -rf -- "${new:?}"
  install -d -o root -g root -m 0755 "$new" "$new/bin" "$new/godot"
  dl=$(mktemp -d)
  DL=$dl
  while read -r name alg digest url; do
    case $name in ''|'#'*) continue ;; esac
    echo "downloading $name"
    curl -fsSL --proto '=https' --tlsv1.2 -o "$dl/$name" "$url"
    echo "$digest  $dl/$name" | "${alg}sum" -c --quiet - || die "$name does not match its pinned $alg digest"
  done <"$HERE/toolchain.lock"
  tar -C "$new" -xzf "$dl/python"
  [ -x "$new/python/bin/python3.13" ] || die "unexpected layout of the Python archive"
  env -i PATH=/usr/bin:/bin HOME=/root PIP_CONFIG_FILE=/dev/null PYTHONNOUSERSITE=1 \
    "$new/python/bin/python3.13" -I -m pip install --quiet --no-cache-dir --disable-pip-version-check \
    --require-hashes --only-binary=:all: --no-deps -r "$HERE/requirements.lock"
  unzip -q -d "$dl/godot.d" "$dl/godot"
  install -o root -g root -m 0755 "$dl/godot.d/Godot_v4.7.2-stable_linux.x86_64" "$new/godot/godot"
  unzip -q -d "$dl/templates.d" "$dl/templates"
  [ -d "$dl/templates.d/templates" ] || die "unexpected layout of the export templates"
  mv "$dl/templates.d/templates" "$new/godot/templates"
  ln -s ../godot/godot "$new/bin/godot"
  ln -s ../python/bin/python3.13 "$new/bin/python3"
  chown -R root:root "$new"
  chmod -R go-w "$new"
  check_toolchain "$new"
  if [ -e "$OPT" ]; then
    [ ! -e "$OPT.old" ] || die "previous toolchain retained at $OPT.old; verify or recover it first"
    mv -- "$OPT" "$OPT.old"
  fi
  if ! mv -- "$new" "$OPT"; then
    [ ! -e "$OPT.old" ] || mv -- "$OPT.old" "$OPT"
    die "could not promote the staged toolchain"
  fi
  echo "toolchain installed in $OPT"
}

write_tools() {  # tool names a job step may start, mapped to absolute paths
  local name path json="{" sep=""
  for name in godot python3 ffmpeg xvfb-run bash sh git; do
    case $name in
      godot) path=$OPT/godot/godot ;;
      python3) path=$OPT/python/bin/python3.13 ;;
      *) path=$(readlink -f "$(command -v "$name")") ;;
    esac
    [ -x "$path" ] && [ "$(stat -c %u "$path")" = 0 ] && [ $((0$(stat -c %a "$path") & 022)) = 0 ] \
      || die "$path is not a root-owned, non-writable executable"
    json+="$sep\"$name\": \"$path\""
    sep=", "
  done
  install -m 0644 /dev/stdin "$ETC/tools.json" <<<"$json}"
}

probe_addrs() {  # local services and private networks the mirror must not reach
  local a list="127.0.0.1:$GATEWAY_PORT 127.0.0.1:$BACKEND_PORT 127.0.0.1:22"
  for a in $(ip -4 -o addr show scope global 2>/dev/null | awk '{sub(/\/.*/, "", $4); print $4}'); do
    list+=" $a:$GATEWAY_PORT $a:$BACKEND_PORT $a:22"
  done
  for a in $(ip -4 route show default 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "via") print $(i + 1)}'); do
    list+=" $a:80 $a:443"
  done
  echo "$list"
}

write_conf() {
  install -m 0644 /dev/stdin "$ETC/render.conf" <<CONF
# Generated by deploy/krutrok-render/install.sh (INFER-562). Re-run install to change it.
STATE=$STATE
INCOMING=$STATE/incoming
JOBS=$STATE/jobs
SPOOL=$STATE/spool
CACHES=$STATE/cache
MIRROR=$STATE/mirror.git
MIRROR_MNT=/run/krutrok-mirror
LIB=$LIB
ETC=$ETC
BIN=$OPT/bin
TEMPLATES=$OPT/godot/templates
TEMPLATES_NAME=$TEMPLATES_NAME
JOB_USER=$JOB_USER
MIRROR_USER=$MIRROR_USER
GROUP=$GROUP
SLICE=$SLICE
MNT=/run/krutrok
SPEC_MNT=/run/krutrok-spec
MEMINFO=/proc/meminfo
MEMORY_MAX=$MEMORY_MAX
MEMORY_RESERVE_KB=$MEMORY_RESERVE_KB
DISK_RESERVE_KB=$DISK_RESERVE_KB
TASKS_MAX=$TASKS_MAX
FILE_MAX=$FILE_MAX
LOG_MAX=$LOG_MAX
RESULT_MAX=$RESULT_MAX
MAX_ENTRIES=$MAX_ENTRIES
SRC_MAX=$SRC_MAX
PATCH_MAX=$PATCH_MAX
SPEC_MAX=$SPEC_MAX
MAX_CACHES=$MAX_CACHES
KEEP_HOURS=$KEEP_HOURS
MAX_QUEUE=$MAX_QUEUE
ADMISSION_WAIT=$ADMISSION_WAIT
BLOCKED_V4='$BLOCKED_V4'
INODE_RESERVE=$INODE_RESERVE
CACHE_MAX_KB=$CACHE_MAX_KB
HIDE='$HIDE'
MIRROR_DENY='localhost link-local multicast $BLOCKED_V4 ::/0'
MIRROR_RESOLV=$(readlink -f /etc/resolv.conf)
PROBE_ADDRS='$(probe_addrs)'
CONF
}

write_units() {
  install -m 0644 /dev/stdin "$UNIT_DIR/$SLICE" <<UNIT
# INFER-562: every krutrok render job and mirror unit; never more than this in all.
[Unit]
Description=krutrok render jobs
[Slice]
CPUWeight=10
IOWeight=10
MemoryMax=$(($(numfmt --from=iec "$MEMORY_MAX") + 4294967296))
MemorySwapMax=0
TasksMax=$((TASKS_MAX + 256))
UNIT
  install -m 0644 /dev/stdin "$UNIT_DIR/krutrok-render-dispatch.service" <<UNIT
# INFER-562: runs queued krutrok render jobs one at a time. Remove with install.sh remove.
[Unit]
Description=krutrok render dispatcher
# A branch job fetches first: at boot, wait for the network instead of failing queued jobs.
Wants=network-online.target
After=network-online.target
[Service]
Type=oneshot
ExecStart=$DISPATCH
TimeoutStartSec=infinity
# A failed run is retried, so interrupted jobs are marked failed and the queue keeps draining.
Restart=on-failure
RestartSec=5
ProtectHome=yes
PrivateTmp=yes
ProtectSystem=full
[Install]
# Once at boot: stops leftovers, marks interrupted jobs failed, drains the queue.
WantedBy=multi-user.target
UNIT
  install -m 0644 /dev/stdin "$UNIT_DIR/krutrok-render-dispatch.path" <<UNIT
[Unit]
Description=Start the krutrok render dispatcher when a job is queued
[Path]
PathExistsGlob=$STATE/incoming/*.json
[Install]
WantedBy=paths.target
UNIT
}

init_mirror() {
  local url=${KRUTROK_REPO_URL:-}
  # Git on the mirror runs as its owner (git refuses a repository owned by another user).
  local g=(runuser -u "$MIRROR_USER" -- env -i PATH=/usr/bin:/bin HOME=/nonexistent GIT_CONFIG_NOSYSTEM=1 git -C "$STATE/mirror.git")
  if [ -d "$STATE/mirror.git" ]; then
    [ -z "$url" ] || [ "$("${g[@]}" config remote.origin.url)" = "$url" ] \
      || die "the mirror already points elsewhere; run remove first to change KRUTROK_REPO_URL"
    return
  fi
  [[ $url =~ $REPO_RE ]] || die "set KRUTROK_REPO_URL to https://github.com/OWNER/REPO.git or git@github.com:OWNER/REPO.git"
  install -d -o "$MIRROR_USER" -g "$MIRROR_USER" -m 0700 "$STATE/mirror.git"
  "${g[@]}" init --quiet --bare
  "${g[@]}" remote add origin "$url"
  "${g[@]}" config transfer.fsckObjects true
  "${g[@]}" config core.hooksPath /dev/null
  "${g[@]}" config protocol.allow never
  "${g[@]}" config protocol.https.allow always
  "${g[@]}" config protocol.ssh.allow always
}

write_files() {
  install -d -o root -g root -m 0755 "$ETC" "$LIB"
  install -d -o root -g "$MIRROR_USER" -m 0750 "$ETC/mirror"
  install -m 0644 /dev/stdin "$ETC/mirror/known_hosts" <<<"$GITHUB_HOSTKEY"
  local ns resolv=""
  for ns in $MIRROR_DNS; do
    [[ $ns =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "MIRROR_DNS must list IPv4 addresses"
    resolv+="nameserver $ns"$'\n'
  done
  install -m 0644 /dev/stdin "$ETC/mirror/resolv.conf" <<<"$resolv"
  if [ -e "$ETC/mirror/deploy_key" ] || [ -L "$ETC/mirror/deploy_key" ]; then
    [ -f "$ETC/mirror/deploy_key" ] && [ ! -L "$ETC/mirror/deploy_key" ] && [ "$(stat -c %u "$ETC/mirror/deploy_key")" = 0 ] \
      || die "$ETC/mirror/deploy_key must be a plain file owned by root"
    chgrp "$MIRROR_USER" "$ETC/mirror/deploy_key"
    chmod 0640 "$ETC/mirror/deploy_key"
  fi
  local f
  for f in job.py step.py sandbox.sh mirror.sh render_broker_queue.py render_broker.py; do install -o root -g root -m 0755 "$HERE/$f" "$LIB/$f"; done
  install -o root -g root -m 0755 "$HERE/dispatch.sh" "$DISPATCH"
  install -o root -g root -m 0755 "$HERE/krutrok-render" "$CLIENT"
  install -d -o root -g root -m 0711 "$STATE" "$STATE/cache"
  install -d -o root -g root -m 0700 "$STATE/spool"
  install -d -o root -g "$GROUP" -m 1770 "$STATE/incoming"
  install -d -o root -g "$GROUP" -m 0750 "$STATE/jobs"
  [ -e "$STATE/lock" ] || install -o root -g root -m 0600 /dev/null "$STATE/lock"
}

case $cmd in toolchain|install|verify|stage-broker|remove) ;; *) die "usage: install.sh toolchain|install|verify|stage-broker|remove" ;; esac
[ "$(id -u)" = 0 ] || die "run as root: sudo bash deploy/krutrok-render/install.sh $cmd"

# Serialize maintenance across upgrades and removals, including on an empty installation.
lock="$P/var/lib/krutrok-render-maintenance.lock"
test -d "$P/var/lib" || die "the host state directory is missing"
exec 8>>"$lock"
flock -w 30 8 || die "another render-runner maintenance action is in progress"

check_empty_group() {
  local group=$1 entry gid members primary
  entry=$(getent group "$group") || die "the $group group is missing"
  IFS=: read -r _ _ gid members <<<"$entry"
  [[ $gid =~ ^[0-9]+$ ]] && [ "$gid" -ne 0 ] || die "the $group group has an invalid GID"
  primary=$(getent passwd | awk -F: -v gid="$gid" '$4 == gid { print $1 }')
  [ -z "$members" ] && [ -z "$primary" ] || die "$group must have no static members"
}

close_admission() {
  rm -f -- "${ETC:?}/verified"
  if [ -e "$UNIT_DIR/krutrok-render-dispatch.path" ]; then
    systemctl disable --now krutrok-render-dispatch.path
    require_inactive krutrok-render-dispatch.path
  fi
}

require_inactive() {
  local state
  state=$(systemctl show -p ActiveState --value "$1") || die "cannot verify state of $1"
  [ "$state" = inactive ] || die "$1 is still $state; runner state stays intact and admission stays closed"
}

require_broker_inactive() {
  local unit state
  for unit in "${BROKER_UNITS[@]}"; do
    state=$(systemctl show -p ActiveState --value "$unit") || die "cannot verify state of $unit"
    [ "$state" = inactive ] || die "$unit is still $state; stop the broker before changing CPU runner files"
  done
}

require_runner_without_broker() {
  local unit state path
  for path in "$STATE/broker" "$BROKER_STAGE" "$UNIT_DIR/${BROKER_UNITS[0]}" "$UNIT_DIR/${BROKER_UNITS[1]}"; do
    if [ -e "$path" ] || [ -L "$path" ]; then
      die "a broker is staged; retire it and retain its journal before removing the CPU runner"
    fi
  done
  for unit in "${BROKER_UNITS[@]}"; do
    state=$(systemctl show -p LoadState --value "$unit") || die "cannot verify state of $unit"
    [ "$state" = not-found ] || die "a broker is staged ($unit: $state); retire it before removing the CPU runner"
  done
  if { grep -Fxq "user $BROKER_USER" "$CREATED" 2>/dev/null && id "$BROKER_USER" >/dev/null 2>&1; } \
      || { grep -Fxq "group $BROKER_ACCESS_GROUP" "$CREATED" 2>/dev/null && getent group "$BROKER_ACCESS_GROUP" >/dev/null; }; then
    die "broker identities are recorded; retire them before removing the CPU runner"
  fi
}

require_broker_path() {
  local path=$1 kind=$2 expected=$3
  if [ -L "$path" ] || { [ "$kind" = dir ] && [ ! -d "$path" ]; } || { [ "$kind" = file ] && [ ! -f "$path" ]; }; then
    die "$path must be a regular $kind"
  fi
  [ "$(stat -c '%u:%g:%a' "$path")" = "$expected" ] || die "$path has unexpected ownership or mode"
}

write_broker_unit() (
  local unit=$1 temporary
  temporary=$(mktemp "$BROKER_STAGE/.$unit.XXXXXX")
  trap 'rm -f -- "$temporary"' EXIT
  install -o root -g root -m 0644 "$HERE/$unit" "$temporary"
  ln -- "$temporary" "$BROKER_STAGE/$unit"
)

stage_broker() {
  local gid journal="$STATE/broker" user_id user_gid file unit target unit_state fragment drop_ins journal_mount inbox_mount
  require_broker_inactive
  check_empty_group "$GROUP"
  gid=$(getent group "$GROUP" | cut -d: -f3)
  require_broker_path "$STATE" dir 0:0:711
  require_broker_path "$STATE/incoming" dir "0:$gid:1770"
  require_broker_path "$STATE/jobs" dir "0:$gid:750"
  require_broker_path "$ETC" dir 0:0:755
  require_broker_path "$LIB" dir 0:0:755
  require_broker_path "$ETC/verified" file 0:0:644
  require_broker_path "$ETC/render.conf" file 0:0:644
  [ "$(sed -n '/^[[:space:]]*INCOMING[[:space:]]*=/p' "$ETC/render.conf")" = "INCOMING=$STATE/incoming" ] \
    && [ "$(sed -n '/^[[:space:]]*JOBS[[:space:]]*=/p' "$ETC/render.conf")" = "JOBS=$STATE/jobs" ] \
    || die "installed render.conf does not match the canonical runner paths"
  require_broker_path "$DISPATCH" file 0:0:755
  cmp -s -- "$DISPATCH" "$HERE/dispatch.sh" || die "installed dispatcher does not match this revision"
  for file in render_broker.py render_broker_queue.py; do
    require_broker_path "$LIB/$file" file 0:0:755
    cmp -s -- "$LIB/$file" "$HERE/$file" || die "installed $file does not match this revision"
  done
  if [ -e "$BROKER_STAGE" ] || [ -L "$BROKER_STAGE" ]; then
    require_broker_path "$BROKER_STAGE" dir 0:0:700
  fi
  for unit in "${BROKER_UNITS[@]}"; do
    unit_state=$(systemctl show -p UnitFileState --value "$unit") || die "cannot verify installation state of $unit"
    case $unit_state in ''|disabled|static) ;; *) die "stop and disable $unit before staging it ($unit_state)" ;; esac
    fragment=$(systemctl show -p FragmentPath --value "$unit") || die "cannot verify systemd fragment of $unit"
    [ -z "$fragment" ] || [ "$fragment" = "$UNIT_DIR/$unit" ] || die "$unit already resolves to a different file"
    drop_ins=$(systemctl show -p DropInPaths --value "$unit") || die "cannot verify systemd drop-ins for $unit"
    [ -z "$drop_ins" ] || die "$unit already has effective drop-ins; reconcile them before staging it"
    for target in "$UNIT_DIR/$unit" "$BROKER_STAGE/$unit"; do
      if [ -e "$target" ] || [ -L "$target" ]; then
        require_broker_path "$target" file 0:0:644
        cmp -s -- "$target" "$HERE/$unit" || die "$target does not match this revision"
      fi
    done
  done
  if [ -e "$CREATED" ] || [ -L "$CREATED" ]; then
    require_broker_path "$CREATED" file 0:0:644
  fi
  if getent group "$BROKER_ACCESS_GROUP" >/dev/null; then
    check_empty_group "$BROKER_ACCESS_GROUP"
  fi
  make_account "$BROKER_USER"
  make_group "$BROKER_ACCESS_GROUP"
  check_empty_group "$BROKER_ACCESS_GROUP"
  user_id=$(id -u "$BROKER_USER")
  user_gid=$(id -g "$BROKER_USER")
  [ "$user_id" -ne 0 ] && [ "$user_gid" -ne 0 ] || die "broker identity must be unprivileged"
  if [ ! -e "$journal" ] && [ ! -L "$journal" ]; then
    install -d -o "$BROKER_USER" -g "$BROKER_USER" -m 0700 "$journal"
  fi
  require_broker_path "$journal" dir "$user_id:$user_gid:700"
  journal_mount=$(findmnt --noheadings --output ID --target "$journal") || die "cannot identify the broker journal mount"
  inbox_mount=$(findmnt --noheadings --output ID --target "$STATE/incoming") || die "cannot identify the runner inbox mount"
  [[ $journal_mount =~ ^[0-9]+$ ]] && [ "$journal_mount" = "$inbox_mount" ] \
    || die "broker journal and runner inbox must share a mount for atomic rename"
  if [ ! -e "$BROKER_STAGE" ]; then
    install -d -o root -g root -m 0700 "$BROKER_STAGE"
  fi
  for unit in "${BROKER_UNITS[@]}"; do
    if [ ! -e "$BROKER_STAGE/$unit" ]; then
      write_broker_unit "$unit"
    fi
  done
  echo "broker units staged at $BROKER_STAGE outside systemd's unit paths."
}

drain_runner() {
  if [ -e "$STATE/lock" ]; then
    echo "waiting for a running job to finish (at most an hour)"
    flock -w 3600 "$STATE/lock" true || die "the runner stayed busy; admission is closed, try again later"
  fi
  if [ -e "$UNIT_DIR/krutrok-render-dispatch.service" ]; then
    require_inactive krutrok-render-dispatch.service
  fi
  if [ -e "$UNIT_DIR/$SLICE" ]; then
    require_inactive "$SLICE"
  fi
}

activate_runner() {
  local path=krutrok-render-dispatch.path service=krutrok-render-dispatch.service
  systemctl enable "$service" "$path"
  systemctl is-enabled --quiet "$service"
  systemctl is-enabled --quiet "$path"
  install -m 0644 /dev/null "$ETC/verified"
  if ! systemctl start "$path" || ! systemctl is-active --quiet "$path"; then
    rm -f -- "${ETC:?}/verified"
    die "could not start the verified runner queue"
  fi
}

case $cmd in
toolchain)
  close_admission
  drain_runner
  check_host_tools
  toolchain
  ;;
install)
  require_broker_inactive
  close_admission
  drain_runner
  check_host_tools
  check_toolchain
  check_routes
  make_account "$JOB_USER"
  make_account "$MIRROR_USER"
  make_group "$GROUP"
  check_empty_group "$GROUP"
  write_files
  write_tools
  write_conf
  init_mirror
  write_units
  systemctl daemon-reload
  "$DISPATCH" --self-test || die "the self-test failed; admission stays closed"
  activate_runner
  rm -rf -- "${OPT:?}.old"
  echo "installed. Submit a job with: sudo krutrok-render submit job.json [patch]"
  ;;
verify)
  close_admission
  drain_runner
  check_host_tools
  check_toolchain
  check_account "$JOB_USER"
  check_account "$MIRROR_USER"
  check_routes
  check_empty_group "$GROUP"
  "$DISPATCH" --self-test || die "the self-test failed; admission stays closed"
  activate_runner
  rm -rf -- "${OPT:?}.old"
  echo "render runner OK"
  ;;
stage-broker)
  stage_broker
  ;;
remove)
  require_runner_without_broker
  close_admission
  if [ -e "$UNIT_DIR/krutrok-render-dispatch.service" ]; then
    systemctl disable --now krutrok-render-dispatch.service
    require_inactive krutrok-render-dispatch.service
  fi
  if [ -e "$UNIT_DIR/$SLICE" ]; then
    systemctl stop "$SLICE"
    require_inactive "$SLICE"
  fi
  drain_runner
  for u in "${UNITS[@]}"; do rm -f -- "${UNIT_DIR:?}/$u"; done
  systemctl daemon-reload
  rm -rf -- "${STATE:?}" "${LIB:?}" "${DISPATCH:?}" "${CLIENT:?}" "${ETC:?}/render.conf" "${ETC:?}/tools.json" "${ETC:?}/verified" "${ETC:?}/mirror/known_hosts" "${ETC:?}/mirror/resolv.conf"
  if [ -e "$ETC/mirror/deploy_key" ]; then
    # Kept for a later install, but root-only before its group can be deleted and its GID reused.
    chown -R root:root "$ETC/mirror"
    chmod 0700 "$ETC/mirror"
    chmod 0600 "$ETC/mirror/deploy_key"
    echo "kept $ETC/mirror/deploy_key (now root-only); install restores its group"
  else
    rmdir -- "$ETC/mirror" "$ETC" 2>/dev/null || true
  fi
  for u in "$JOB_USER" "$MIRROR_USER"; do
    if grep -qx "user $u" "$CREATED" 2>/dev/null && id "$u" >/dev/null 2>&1; then userdel "$u"; fi
  done
  if grep -qx "group $GROUP" "$CREATED" 2>/dev/null && getent group "$GROUP" >/dev/null; then groupdel "$GROUP"; fi
  rm -f -- "${CREATED:?}"
  echo "removed. The toolchain in $OPT is kept; delete it with: sudo rm -r $OPT"
  ;;
esac
