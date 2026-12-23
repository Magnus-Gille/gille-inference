#!/usr/bin/env bash
# Stage the #151 M5 service-account migration.  This script is intentionally
# root-operated and one-service-at-a-time: it never tries to change all three
# production services in one transaction.
set -euo pipefail

readonly ROOT="/var/lib/gille-inference"
readonly ETC="/etc/gille-inference"
readonly GATEWAY_USER="gille-gateway"
readonly TUNNEL_USER="gille-cloudflared"
readonly LLAMA_USER="gille-llama-swap"
readonly GATEWAY_TREE="/home/magnus/home-server-eval"
readonly GATEWAY_DATA="$GATEWAY_TREE/data"
readonly TUNNEL_SOURCE="/home/magnus/.cloudflared"
readonly LLAMA_TREE="/home/magnus/llama-swap"
readonly LLAMA_MODELS="/home/magnus/models"
readonly LLAMA_RUNTIME="/home/magnus/llama.cpp"
readonly LLAMA_GPU_RENDER_DEVICE="${LLAMA_GPU_RENDER_DEVICE:-/dev/dri/renderD128}"
readonly LLAMA_GPU_CARD_DEVICE="${LLAMA_GPU_CARD_DEVICE:-/dev/dri/card0}"
readonly LLAMA_ROCM_DROPIN="/etc/systemd/system/llama-swap.service.d/60-systemone-rocm.conf"
readonly LLAMA_ROCM_TEMPLATE="$(dirname "${BASH_SOURCE[0]}")/../deploy/systemd/llama-swap-rocm-device.conf"
readonly GATEWAY_ISOLATION_MARKER="$ROOT/gateway/isolation-marker"
readonly ISOLATION_LOCK_FILE="${SERVICE_ISOLATION_LOCK_FILE:-/run/gille-service-isolation.lock}"
ISOLATION_LOCK_HELD=0
# INFER-562: optional krutrok render lane. Installed only by deploy/krutrok-render/install.sh
# gateway-lane on; verify accepts it only byte-identical to the reviewed template.
readonly GATEWAY_RENDER_DROPIN="/etc/systemd/system/home-gateway.service.d/70-krutrok-render.conf"
readonly GATEWAY_RENDER_TEMPLATE="$(dirname "${BASH_SOURCE[0]}")/../deploy/krutrok-render/gateway-lane.conf"
readonly GATEWAY_RENDER_GROUP="krutrok-render"
readonly GATEWAY_RENDER_QUEUE="-/var/lib/krutrok-render/incoming"
APPLY_BACKUP=""
APPLY_SERVICE=""
APPLY_BACKUP_REPORTED=0
REFRESH_BACKUP=""
REFRESH_DROPIN=""
REFRESH_UNIT=""
REFRESH_MANAGER_DROPIN=""
REFRESH_MANAGER_EXISTED=0
REFRESH_MANAGER_UID=""
REFRESH_MANAGER_POLICY_MUTATION_ATTEMPTED=0
REFRESH_TOOLCHAIN_CURRENT=""
REFRESH_CODELOOP_CONFIG=""
REFRESH_ACTIVE=0
gateway_home() { printf '%s\n' "$ROOT/$GATEWAY_USER"; }

usage() {
  cat <<'EOF'
Usage: scripts/service-isolation.sh <render|preflight|apply|verify|rollback|refresh-isolation|refresh-autonomy|refresh-codeloop-toolchain> --service <gateway|cloudflared|llama-swap> [options]

No command accepts "all": migrate, verify, and roll back exactly one service
at a time. `apply` and `rollback` require root and an explicit acknowledgement.

Commands:
  render     Write a reviewable drop-in to --output-dir (no host mutation).
  preflight  Read-only checks of the live unit, source paths, identities, and prerequisites.
  apply      Back up one service, migrate its minimum state/secret material, install its drop-in,
             restart it, and verify its local contract. Requires --ack-service-restart.
  verify     Read-only post-migration identity, sandbox, path, and listener checks.
  rollback   Restore the most recent recorded backup for one service. Requires --ack-rollback.
  refresh-isolation  Re-render an already-isolated gateway drop-in, restart, and verify it.
                     Restores the prior drop-in automatically on failure. Requires --ack-service-restart.
  refresh-autonomy  Re-render the isolated gateway autonomy hook/unit after a source deploy (root-only).
  refresh-codeloop-toolchain  Provision/verify the isolated gateway code_loop toolchain for the deployed lockfile without restarting services (root-only).

Options:
  --service NAME       gateway | cloudflared | llama-swap (required)
  --output-dir PATH    render destination (default: current directory)
  --backup-dir PATH    apply/rollback evidence root (default: /var/lib/gille-inference/isolation-backups)
  --ack-service-restart  required for apply
  --ack-rollback         required for rollback

The script deliberately never prints .env files, Cloudflare credentials, key
material, or application data. See deploy/README.md's service-isolation section
for the owner-attended rollout, evidence, and rollback procedure.
EOF
}

die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
note() { printf '%s\n' "$*"; }
report_apply_backup() {
  local detail="${1:-Apply failed after creating a transaction backup.}"
  [ -n "${APPLY_BACKUP:-}" ] || return 0
  [ "${APPLY_BACKUP_REPORTED:-0}" = 0 ] || return 0
  note "$detail Backup evidence: $APPLY_BACKUP"
  APPLY_BACKUP_REPORTED=1
}
need() { command -v "$1" >/dev/null 2>&1 || die "required command missing: $1"; }
acquire_isolation_lock() {
  # Serialize pointer/drop-in mutations between deploy's refresh-codeloop-toolchain and
  # operator-run refresh-isolation/apply/rollback without using world-writable /run/lock.
  [ "${ISOLATION_LOCK_HELD:-0}" = 1 ] && return 0
  need flock
  local lock_dir
  lock_dir="$(dirname "$ISOLATION_LOCK_FILE")"
  [ -d "$lock_dir" ] && [ ! -L "$lock_dir" ] || die "isolation lock directory $lock_dir is absent or unsafe"
  [ ! -L "$ISOLATION_LOCK_FILE" ] || die "isolation lock file $ISOLATION_LOCK_FILE is a symlink"
  if [ -e "$ISOLATION_LOCK_FILE" ]; then
    [ -f "$ISOLATION_LOCK_FILE" ] && [ "$(stat -c '%u' "$ISOLATION_LOCK_FILE")" = 0 ] \
      || die "isolation lock file $ISOLATION_LOCK_FILE is not a root-owned regular file"
  fi
  exec 9>"$ISOLATION_LOCK_FILE"
  flock -w 60 9 || die "could not acquire isolation lock $ISOLATION_LOCK_FILE"
  ISOLATION_LOCK_HELD=1
}
root_only() { [ "$(id -u)" -eq 0 ] || die "this command must run as root (use sudo)"; }
unit_for() {
  case "$1" in
    gateway) printf '%s\n' home-gateway.service ;;
    cloudflared) printf '%s\n' cloudflared.service ;;
    llama-swap) printf '%s\n' llama-swap.service ;;
    *) die "unknown service '$1'; choose gateway, cloudflared, or llama-swap" ;;
  esac
}
user_for() {
  case "$1" in
    gateway) printf '%s\n' "$GATEWAY_USER" ;;
    cloudflared) printf '%s\n' "$TUNNEL_USER" ;;
    llama-swap) printf '%s\n' "$LLAMA_USER" ;;
    *) die "unknown service '$1'" ;;
  esac
}
require_mode() {
  local path="$1" want="$2" actual
  actual="$(stat -c '%a' "$path")"
  [ "$actual" = "$want" ] || die "$path mode is $actual, expected $want"
}
require_owner_group() {
  local path="$1" owner="$2" group="$3" actual
  actual="$(stat -c '%U:%G' "$path")"
  [ "$actual" = "$owner:$group" ] || die "$path owner/group is $actual, expected $owner:$group"
}
is_empty_or_missing() { [ ! -e "$1" ] || [ -z "$(find "$1" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null)" ]; }

validate_service_identity() {
  local user="$1" service="$2" uid home shell primary groups expected sudo_output
  uid="$(id -u "$user")"; home="$(getent passwd "$user" | awk -F: '{print $6}')"; shell="$(getent passwd "$user" | awk -F: '{print $7}')"; primary="$(id -gn "$user")"
  [ "$uid" -lt 1000 ] || die "$user has non-system UID $uid; refuse to repurpose an interactive identity"
  [ "$home" = "$ROOT/$user" ] || die "$user home is $home, expected $ROOT/$user"
  { [ "$shell" = /usr/sbin/nologin ] || [ "$shell" = /bin/false ]; } || die "$user has login shell $shell"
  [ "$primary" = "$user" ] || die "$user primary group is $primary, expected $user"
  groups="$(id -nG "$user" | tr ' ' '\n' | sort | tr '\n' ' ' | sed 's/ $//')"
  expected="$user"
  [ "$groups" = "$expected" ] || die "$user groups are '$groups', expected '$expected'"
  # `sudo -l -U` returns success even for "is not allowed", so exit status is
  # not authorization evidence. Force C output and accept only that exact denial.
  sudo_output="$(LC_ALL=C sudo -n -l -U "$user" 2>&1 || true)"
  sudo_output_is_nonprivileged "$sudo_output" || die "$user has sudo authority or an unrecognised sudo policy result"
  [ "$(stat -c '%U:%G:%a' "$home")" = "$user:$user:700" ] || die "$user home must be owned $user:$user mode 0700"
  ! runuser -u "$user" -- test -x /home/magnus || die "$user can traverse /home/magnus outside reviewed unit binds"
}

sudo_output_is_nonprivileged() {
  case "$1" in
    *"is not allowed to run sudo"*) return 0 ;;
    *) return 1 ;;
  esac
}

validate_source_path() {
  local path="$1" label="$2" mode owner group
  owner="$(stat -c '%U' "$path")"; group="$(stat -c '%G' "$path")"; mode="$(stat -c '%a' "$path")"
  { [ "$owner" = magnus ] || [ "$owner" = root ]; } || die "$label is owned by $owner, expected magnus or root"
  { [ "$group" = magnus ] || [ "$group" = root ]; } || die "$label group is $group, expected magnus or root"
  # Magnus-owned source directories legitimately need group traversal/write
  # during normal service operation. World write is never acceptable; a foreign
  # group is rejected above, so a retained Magnus group-write bit is authorized.
  [ $((8#$mode & 0002)) -eq 0 ] || die "$label is world-writable; refuse mutable owner input"
  if [ -d "$path" ]; then
    [ $((8#$mode & 0100)) -ne 0 ] || die "$label directory is not owner-traversable"
  fi
}

render_common() {
  cat <<'EOF'
# Generated by scripts/service-isolation.sh; do not hand-edit.
# Review the source template and re-render it during an owner-attended migration.
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=tmpfs
PrivateTmp=true
PrivateMounts=true
ProtectControlGroups=true
ProtectKernelModules=true
ProtectKernelTunables=true
ProtectKernelLogs=true
ProtectClock=true
LockPersonality=true
RestrictSUIDSGID=true
RemoveIPC=true
CapabilityBoundingSet=
AmbientCapabilities=
UMask=0077
EOF
}

# This drop-in is installed only for the dedicated gille-gateway user@UID.service.
# The model runtime has the highest OOM score; the small user manager must survive
# collateral pressure and restart after an unexpected kill. The gateway binds
# the runtime directory so a replacement socket is visible without restarting
# the gateway or undoing an intentional stop during maintenance.
render_gateway_manager_recovery() {
  cat <<'EOF'
[Service]
Restart=on-failure
OOMScoreAdjust=-500
EOF
}

render_dropin() {
  local service="$1" gateway_uid
  case "$service" in
    gateway)
      gateway_uid="$(id -u "$GATEWAY_USER")" || die "cannot render gateway ordering without the $GATEWAY_USER UID"
      cat <<EOF
[Unit]
Wants=user@$gateway_uid.service
After=user@$gateway_uid.service

[Service]
User=$GATEWAY_USER
Group=$GATEWAY_USER
ExecStartPre=/usr/bin/test -S /run/user/$gateway_uid/systemd/private
ExecStartPre=/usr/bin/test -S /run/user/$gateway_uid/bus
EnvironmentFile=$ETC/gateway/gateway.env
Environment=AUTONOMY_NOTIFY_CMD=$ROOT/gateway/bin/autonomy-notify.sh
Environment=GILLE_AUTONOMY_ENV_FILE=$ETC/gateway/gateway.env
Environment=HOMESERVER_CODE_LOOP_RUNTIME_WORKROOT=$ROOT/gateway/data/code-loop-work
Environment=HOMESERVER_CODE_LOOP_RUNTIME_PI_BIN=$ROOT/$GATEWAY_USER/.local/bin/pi
Environment=HOMESERVER_CODE_LOOP_RUNTIME_PI_AGENT_DIR=$ROOT/$GATEWAY_USER/.pi-code-loop
Environment=HOMESERVER_CODE_LOOP_RUNTIME_NODE_MODULES_DIR=$ROOT/gateway/node_modules
BindReadOnlyPaths=$GATEWAY_TREE
# Bind the dedicated manager's runtime directory rather than individual socket
# inodes. After a manager restart, the gateway resolves replacement sockets in
# this directory without restarting. The inner model cage receives no host /run.
BindReadOnlyPaths=/run/user/$gateway_uid
BindPaths=$ROOT/gateway/data:$GATEWAY_DATA
ReadOnlyPaths=$GATEWAY_TREE
InaccessiblePaths=-$GATEWAY_TREE/.claude
InaccessiblePaths=-$GATEWAY_TREE/.codex
InaccessiblePaths=-$GATEWAY_TREE/.ssh
InaccessiblePaths=-$GATEWAY_TREE/.git
InaccessiblePaths=-$GATEWAY_TREE/.pi-code-loop
ReadWritePaths=$ROOT/gateway/data
# INFER-604: private runtime directory for the start-lease file the M5 job queue reads
# (/run/home-gateway/start-leases.json). Root-only m5-jobd reads it; nothing else can.
RuntimeDirectory=home-gateway
RuntimeDirectoryMode=0700
# pasta is spawned by the dedicated user manager, not inside this outer service namespace.
# Keep the gateway itself on the narrow reviewed socket-family allowlist.
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
PrivateDevices=true
EOF
      render_common
      ;;
    cloudflared)
      cat <<EOF
[Service]
User=$TUNNEL_USER
Group=$TUNNEL_USER
ExecStart=
ExecStart=/usr/bin/cloudflared --config $ETC/cloudflared/config.yml --no-autoupdate tunnel run m5-inference
ReadOnlyPaths=$ETC/cloudflared
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
PrivateDevices=true
MemoryDenyWriteExecute=true
EOF
      render_common
      ;;
    llama-swap)
      cat <<EOF
[Service]
User=$LLAMA_USER
Group=$LLAMA_USER
SupplementaryGroups=render video
ExecStart=
ExecStart=$LLAMA_TREE/llama-swap --config $ETC/llama-swap/config.yaml --listen 127.0.0.1:8091
BindReadOnlyPaths=$LLAMA_TREE
BindReadOnlyPaths=$LLAMA_MODELS
BindReadOnlyPaths=$LLAMA_RUNTIME
ReadOnlyPaths=$ETC/llama-swap
ReadWritePaths=$ROOT/llama-swap
PrivateDevices=false
DevicePolicy=closed
DeviceAllow=
DeviceAllow=/dev/null rw
DeviceAllow=/dev/urandom r
DeviceAllow=/dev/random r
DeviceAllow=$LLAMA_GPU_RENDER_DEVICE rw
DeviceAllow=$LLAMA_GPU_CARD_DEVICE rw
IPAddressDeny=any
IPAddressAllow=127.0.0.0/8
IPAddressAllow=::1/128
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
EOF
      render_common
      ;;
  esac
}

render() {
  local output_dir="$1" service="$2"
  mkdir -p "$output_dir"
  render_dropin "$service" >"$output_dir/$service.conf"
  note "Rendered $output_dir/$service.conf"
  if [ "$service" = gateway ]; then
    render_gateway_manager_recovery >"$output_dir/gateway-user-manager-recovery.conf"
    note "Rendered $output_dir/gateway-user-manager-recovery.conf"
  fi
}

render_gateway_autonomy_service() {
  cat <<EOF
[Unit]
Description=Gille autonomy tick (isolated gateway identity)
After=home-gateway.service
Requires=home-gateway.service

[Service]
Type=oneshot
User=$GATEWAY_USER
Group=$GATEWAY_USER
WorkingDirectory=$GATEWAY_TREE
EnvironmentFile=$ETC/gateway/gateway.env
Environment=AUTONOMY_NOTIFY_CMD=$ROOT/gateway/bin/autonomy-notify.sh
Environment=GILLE_AUTONOMY_ENV_FILE=$ETC/gateway/gateway.env
Environment=HOMESERVER_CODE_LOOP_WORKROOT=$ROOT/gateway/data/code-loop-work
ExecStart=$GATEWAY_TREE/node_modules/.bin/tsx scripts/autonomy-tick-cli.ts
BindReadOnlyPaths=$GATEWAY_TREE
BindPaths=$ROOT/gateway/data:$GATEWAY_DATA
ReadOnlyPaths=$GATEWAY_TREE
InaccessiblePaths=-$GATEWAY_TREE/.claude
InaccessiblePaths=-$GATEWAY_TREE/.codex
InaccessiblePaths=-$GATEWAY_TREE/.ssh
InaccessiblePaths=-$GATEWAY_TREE/.git
InaccessiblePaths=-$GATEWAY_TREE/.pi-code-loop
ReadWritePaths=$ROOT/gateway/data
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
PrivateDevices=true
EOF
  render_common
}

render_gateway_autonomy_timer() {
  cat <<'EOF'
[Unit]
Description=Daily Gille autonomy tick (isolated gateway identity)

[Timer]
OnCalendar=*-*-* 05:30:00
Persistent=true

[Install]
WantedBy=timers.target
EOF
}

show_value() { systemctl show "$1" -p "$2" --value; }
require_show_contains() {
  local unit="$1" property="$2" expected="$3" value
  value="$(show_value "$unit" "$property")"
  [[ "$value" == *"$expected"* ]] || die "$unit effective $property does not contain the reviewed isolation constraint"
}
require_show_empty() {
  local unit="$1" property="$2"
  [ -z "$(show_value "$unit" "$property")" ] || die "$unit effective $property is not empty"
}
normalize_show_set() {
  # systemd presents list-valued properties as whitespace-separated tokens.
  # A same-source/destination bind is serialized as `/path:/path:rbind`; it
  # is equivalent to the reviewed `/path` shorthand. Non-identity binds keep
  # both sides so an unexpected destination cannot be normalized away.
  tr '[:space:]' '\n' | awk '
    /^\/[^:]+:\/[^:]+:rbind$/ {
      split($0, parts, ":")
      if (parts[1] == parts[2]) { print parts[1]; next }
    }
    { value = $0; sub(/:(rbind|rw)$/, "", value); if (value != "") print value }
  ' | sort -u
}
require_show_exact_set() {
  local unit="$1" property="$2" actual expected
  shift 2
  actual="$(show_value "$unit" "$property" | normalize_show_set)"
  expected="$(printf '%s\n' "$@" | normalize_show_set)"
  [ "$actual" = "$expected" ] || die "$unit effective $property differs from the reviewed allowlist"
}
show_has_token() {
  local unit="$1" property="$2" token="$3"
  [[ " $(show_value "$unit" "$property") " == *" $token "* ]]
}
reviewed_gateway_soft_fragment() {
  local unit="$1" fragment="${2:-}" requirements wants
  if [ -z "$fragment" ]; then
    fragment="$(show_value "$unit" FragmentPath)"
    [ "$fragment" = /etc/systemd/system/home-gateway.service ] || die "gateway base fragment is not the reviewed path"
  fi
  [ -f "$fragment" ] && [ ! -L "$fragment" ] || die "gateway base fragment is not a regular file"
  require_owner_group "$fragment" root root
  require_mode "$fragment" 644
  requirements="$(awk '/^\[/{in_unit=($0=="[Unit]")} in_unit && /^Requires=/{print}' "$fragment")"
  wants="$(awk '/^\[/{in_unit=($0=="[Unit]")} in_unit && /^Wants=/{print}' "$fragment")"
  if [ -z "$requirements" ] && printf '%s\n' "$wants" | grep -Eq '(=|[[:space:]])llama-swap[.]service([[:space:]]|$)'; then
    return 0
  fi
  [ "$requirements" = 'Requires=llama-swap.service' ] || die "gateway base backend dependency is neither the reviewed old nor new form"
  ! printf '%s\n' "$wants" | grep -Eq '(=|[[:space:]])llama-swap[.]service([[:space:]]|$)' || die "gateway base contains redundant backend want"
  return 1
}
require_gateway_backend_dependency() {
  local unit="$1" gateway_uid="$2"
  if reviewed_gateway_soft_fragment "$unit"; then
    if [ -e "/etc/systemd/system/user@$gateway_uid.service.d/50-gille-gateway-recovery.conf" ]; then
      show_has_token "$unit" Wants "user@$gateway_uid.service" || die "gateway user-manager start dependency was lost"
    else
      show_has_token "$unit" Requires "user@$gateway_uid.service" || die "gateway legacy user-manager dependency was lost"
    fi
    ! show_has_token "$unit" Requires llama-swap.service || die "gateway hard backend dependency remains"
    show_has_token "$unit" Wants llama-swap.service || die "gateway soft backend dependency is absent"
    show_has_token "$unit" After llama-swap.service || die "gateway backend ordering is absent"
    show_has_token "$unit" After "user@$gateway_uid.service" || die "gateway user-manager ordering was lost"
  else
    show_has_token "$unit" Requires llama-swap.service || die "gateway backend dependency is absent"
  fi
}

# A manager restart must leave the current, admission-fenced gateway process alive.
require_gateway_manager_restart_safe() {
  local unit="$1" manager="user@$2.service" property observed
  observed="$(show_value "$unit" Wants)" || die "could not observe gateway manager start dependency"
  [[ " $observed " == *" $manager "* ]] || die "gateway manager start dependency is absent"
  for property in Requires BindsTo PartOf; do
    observed="$(show_value "$unit" "$property")" || die "could not observe gateway $property"
    [[ " $observed " != *" $manager "* ]] \
      || die "gateway $property would propagate a manager stop before admission is reopened safely"
  done
  observed="$(show_value "$manager" PropagatesStopTo)" || die "could not observe manager stop propagation"
  [[ " $observed " != *" $unit "* ]] || die "dedicated manager propagates its stop to the gateway"
}

effective_oom_score_adj() { cat "/proc/$1/oom_score_adj"; }
verify_manager_live_oom_policy() {
  local manager="$1" expected pid
  expected="$(show_value "$manager" OOMScoreAdjust)" || return 1
  [[ "$expected" =~ ^-?[0-9]+$ ]] || return 1
  pid="$(show_value "$manager" MainPID)" || return 1
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 1
  [ "$(effective_oom_score_adj "$pid")" = "$expected" ]
}

restart_gateway_user_manager_with_loaded_policy() {
  local uid="$1" manager="user@$1.service"
  systemctl restart "$manager" || return 1
  systemctl is-active --quiet "$manager" || return 1
  verify_manager_live_oom_policy "$manager" || return 1
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    if gateway_user_bus_ready "$uid" && gateway_user_default_target_active "$uid"; then
      return 0
    fi
    sleep 1
  done
  return 1
}

verify_gateway_manager_recovery() {
  local uid="$1" manager="user@$1.service" dropin="${2:-/etc/systemd/system/user@$1.service.d/50-gille-gateway-recovery.conf}" manager_pid
  [ -f "$dropin" ] && [ ! -L "$dropin" ] || die "dedicated manager recovery drop-in is absent or unsafe"
  require_owner_group "$dropin" root root
  require_mode "$dropin" 644
  cmp -s <(render_gateway_manager_recovery) "$dropin" || die "dedicated manager recovery drop-in differs from the reviewed template"
  require_show_contains "$manager" DropInPaths "$dropin"
  [ "$(show_value "$manager" Restart)" = on-failure ] || die "$manager restart policy is not on-failure"
  [ "$(show_value "$manager" OOMScoreAdjust)" = -500 ] || die "$manager OOM score differs from the reviewed value"
  show_has_token home-gateway.service Wants "$manager" || die "gateway does not start its dedicated manager"
  manager_pid="$(show_value "$manager" MainPID)"
  [[ "$manager_pid" =~ ^[1-9][0-9]*$ ]] || die "$manager has no running main process"
  [ "$(effective_oom_score_adj "$manager_pid")" = -500 ] || die "$manager effective OOM score has not taken effect"
}
require_show_exact_device_allow() {
  local unit="$1" actual expected
  shift
  # systemctl show emits DeviceAllow as whitespace-separated path/access pairs.
  actual="$(show_value "$unit" DeviceAllow | awk '{ if (NF % 2 != 0) exit 1; for (i = 1; i <= NF; i += 2) print $i ":" $(i + 1) }' | LC_ALL=C sort -u)" || die "$unit DeviceAllow has an unparseable effective form"
  expected="$(printf '%s\n' "$@" | LC_ALL=C sort -u)"
  [ "$actual" = "$expected" ] || die "$unit effective DeviceAllow differs from the reviewed allowlist"
}
reviewed_llama_rocm_dropin() {
  local unit="$1" dropin="${2:-$LLAMA_ROCM_DROPIN}" template="${3:-$LLAMA_ROCM_TEMPLATE}" paths
  if [ ! -e "$dropin" ] && [ ! -L "$dropin" ]; then
    return 1
  fi
  [ -f "$dropin" ] && [ ! -L "$dropin" ] || die "llama-swap ROCm drop-in is not a regular file"
  require_owner_group "$dropin" root root
  require_mode "$dropin" 644
  cmp -s "$template" "$dropin" || die "llama-swap ROCm drop-in differs from the reviewed template"
  paths="$(show_value "$unit" DropInPaths)"
  [[ " $paths " == *" $dropin "* ]] || die "llama-swap ROCm drop-in is not loaded by systemd"
}
# INFER-562: the krutrok render lane is optional. Without its drop-in the gateway must carry neither
# the group nor the queue path; with it, only the byte-identical reviewed drop-in, loaded by systemd.
require_gateway_render_lane() {
  local unit="$1" dropin="${2:-$GATEWAY_RENDER_DROPIN}" template="${3:-$GATEWAY_RENDER_TEMPLATE}" paths entry gid members want_group=0
  if [ -e "$dropin" ] || [ -L "$dropin" ]; then want_group=1; fi
  # The group is granted to the gateway unit only, never through /etc/group membership.
  if entry="$(getent group "$GATEWAY_RENDER_GROUP")"; then
    IFS=: read -r _ _ gid members <<<"$entry"
    [ -z "$members" ] || die "$GATEWAY_RENDER_GROUP has members in /etc/group"
    [ -z "$(getent passwd | awk -F: -v g="$gid" '$4 == g { print $1 }')" ] \
      || die "$GATEWAY_RENDER_GROUP is an account's primary group"
  else
    gid=""
    [ "$want_group" = 0 ] || die "render-lane drop-in names a missing group"
  fi
  if [ "$want_group" = 0 ]; then
    ! show_has_token "$unit" SupplementaryGroups "$GATEWAY_RENDER_GROUP" || die "$unit carries the render-lane group without its reviewed drop-in"
    require_show_exact_set "$unit" ReadWritePaths "$ROOT/gateway/data"
  else
    [ -f "$dropin" ] && [ ! -L "$dropin" ] || die "render-lane drop-in is not a regular file"
    require_owner_group "$dropin" root root
    require_mode "$dropin" 644
    cmp -s "$template" "$dropin" || die "render-lane drop-in differs from the reviewed template"
    paths="$(show_value "$unit" DropInPaths)"
    [[ " $paths " == *" $dropin "* ]] || die "render-lane drop-in is not loaded by systemd"
    require_show_exact_set "$unit" SupplementaryGroups "$GATEWAY_RENDER_GROUP"
    require_show_exact_set "$unit" ReadWritePaths "$ROOT/gateway/data" "$GATEWAY_RENDER_QUEUE"
  fi
  # The running process, not only the unit file: a gateway not restarted since gateway-lane
  # on|off still holds the previous grant.
  require_gateway_process_render_group "$unit" "$want_group" "$gid"
}
process_groups() {  # supplementary GIDs of a running process
  awk '$1 == "Groups:" { $1 = ""; print }' "/proc/$1/status"
}
require_gateway_process_render_group() {
  local unit="$1" want="$2" gid="$3" pid groups has=0
  pid="$(show_value "$unit" MainPID)"
  [ -n "$pid" ] && [ "$pid" != 0 ] || return 0   # not running: nothing holds a grant
  groups="$(process_groups "$pid")" || die "cannot read the gateway's groups"
  if [ -n "$gid" ] && [[ " $groups " == *" $gid "* ]]; then has=1; fi
  [ "$has" = "$want" ] || die "the running gateway does not match the render-lane drop-in; restart it through an approved deploy"
}
require_llama_device_allow() {
  local unit="$1"
  local -a expected=(
    "/dev/null:rw"
    "/dev/urandom:r"
    "/dev/random:r"
    "$LLAMA_GPU_RENDER_DEVICE:rw"
    "$LLAMA_GPU_CARD_DEVICE:rw"
    "char-rtc:r"
  )
  # ProtectClock=true implicitly adds the abstract `char-rtc r` rule to the
  # effective DeviceAllow set. Keep that protection enabled and accept only
  # this documented systemd-derived rule plus the source-authored allowlist.
  # The sole optional device requires an exact, loaded, root-owned drop-in.
  if reviewed_llama_rocm_dropin "$unit"; then
    expected+=("/dev/kfd:rw")
  fi
  require_show_exact_device_allow "$unit" "${expected[@]}"
}
assert_unit_prerequisites() {
  local service="$1" unit user actual_user fragment execstart
  unit="$(unit_for "$service")"; user="$(user_for "$service")"
  [ "$(show_value "$unit" LoadState)" = loaded ] || die "$unit is not loaded"
  [ "$(show_value "$unit" ActiveState)" = active ] || die "$unit is not active; recover it before migration"
  actual_user="$(show_value "$unit" User)"
  [ "$actual_user" = magnus ] || [ "$actual_user" = "$user" ] || die "$unit User is '$actual_user', expected magnus or $user"
  fragment="$(show_value "$unit" FragmentPath)"
  [ "$fragment" = "/etc/systemd/system/$unit" ] || die "$unit fragment is not the expected owner-managed unit"
  execstart="$(show_value "$unit" ExecStart)"
  case "$service" in
    gateway)
      [ "$(show_value "$unit" WorkingDirectory)" = "$GATEWAY_TREE" ] || die "gateway WorkingDirectory differs from the reviewed migration source"
      [[ "$execstart" == *"$GATEWAY_TREE/node_modules/.bin/tsx"* ]] || die "gateway ExecStart differs from the reviewed migration source"
      [ -f "$GATEWAY_TREE/.env" ] || die "gateway .env is absent; do not infer a replacement"
      [ -d "$GATEWAY_DATA" ] || die "gateway data directory is absent; do not infer state"
      validate_source_path "$GATEWAY_TREE/.env" "gateway environment"
      validate_source_path "$GATEWAY_DATA" "gateway state directory"
      ;;
    cloudflared)
      [[ "$execstart" == *"/usr/bin/cloudflared"*"$TUNNEL_SOURCE/config.yml"* ]] || die "cloudflared ExecStart differs from the reviewed migration source"
      [ -f "$TUNNEL_SOURCE/config.yml" ] || die "cloudflared config is absent"
      validate_source_path "$TUNNEL_SOURCE" "cloudflared source directory"
      validate_source_path "$TUNNEL_SOURCE/config.yml" "cloudflared config"
      ;;
    llama-swap)
      [[ "$execstart" == *"$LLAMA_TREE/llama-swap"*"$LLAMA_TREE/config.yaml"*"127.0.0.1:8091"* ]] || die "llama-swap ExecStart differs from the reviewed migration source"
      [ -x "$LLAMA_TREE/llama-swap" ] || die "llama-swap executable is absent or not executable"
      [ -f "$LLAMA_TREE/config.yaml" ] || die "llama-swap config is absent"
      validate_source_path "$LLAMA_TREE/config.yaml" "llama-swap config"
      [ -d "$LLAMA_MODELS" ] || die "llama model tree is absent"
      [ -d "$LLAMA_RUNTIME" ] || die "llama runtime tree is absent"
      getent group render >/dev/null || die "render group is absent; cannot grant GPU render access safely"
      getent group video >/dev/null || die "video group is absent; cannot grant GPU video access safely"
      [ -c "$LLAMA_GPU_RENDER_DEVICE" ] || die "configured render device is absent: $LLAMA_GPU_RENDER_DEVICE"
      [ -c "$LLAMA_GPU_CARD_DEVICE" ] || die "configured card device is absent: $LLAMA_GPU_CARD_DEVICE"
      ;;
  esac
}

preflight() {
  local service="$1" unit user
  need systemctl; need getent; need stat
  unit="$(unit_for "$service")"; user="$(user_for "$service")"
  if [ "$(show_value "$unit" User)" = "$user" ]; then
    verify "$service"
    note "PASS: $service is already isolated; preflight is a verified no-op"
    return 0
  fi
  assert_unit_prerequisites "$service"
  [ ! -e "/etc/systemd/system/$unit.d/50-service-isolation.conf" ] || die "$unit already has an isolation drop-in; inspect it rather than overwriting administrator state"
  if id "$user" >/dev/null 2>&1; then
    validate_service_identity "$user" "$service"
    note "PASS: $unit is eligible for migration to existing $user"
  else
    note "PASS: $unit is eligible; $user will be created by apply"
  fi
  case "$service" in
    gateway)
      for isolated_unit in /etc/systemd/system/gille-autonomy-tick.service /etc/systemd/system/gille-autonomy-tick.timer; do
        [ ! -e "$isolated_unit" ] || die "$isolated_unit already exists; refuse to overwrite system-scope administrator state"
      done
      local magnus_uid active_scopes autonomy_state
      magnus_uid="$(id -u magnus)"
      active_scopes="$(runuser -u magnus -- env XDG_RUNTIME_DIR="/run/user/$magnus_uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$magnus_uid/bus" systemctl --user list-units 'code-loop-*.scope' --state=active --no-legend --plain)" || die "could not query Magnus code-loop scopes; refusing to migrate while drain state is unknown"
      [ -z "$active_scopes" ] || die "active Magnus code-loop scope exists; drain it before migrating durable work state"
      autonomy_state="$(runuser -u magnus -- env XDG_RUNTIME_DIR="/run/user/$magnus_uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$magnus_uid/bus" systemctl --user show gille-autonomy-tick.service -p ActiveState --value)" || die "could not query Magnus autonomy tick state; refusing to migrate while drain state is unknown"
      case "$autonomy_state" in inactive|failed) ;; *) die "Magnus autonomy tick state is $autonomy_state; wait for it to finish before migrating state" ;; esac
      if [ -e "$ROOT/gateway/data" ] && ! is_empty_or_missing "$ROOT/gateway/data"; then
        die "$ROOT/gateway/data already contains state; inspect/restore before applying"
      fi
      ;;
    cloudflared)
      if [ -e "$ETC/cloudflared" ] && ! is_empty_or_missing "$ETC/cloudflared"; then
        die "$ETC/cloudflared already contains configuration; inspect/restore before applying"
      fi
      ;;
    llama-swap)
      if [ -e "$ETC/llama-swap/config.yaml" ]; then
        die "$ETC/llama-swap/config.yaml already exists; inspect/restore before applying"
      fi
      ;;
  esac
  note "PASS: preflight completed for $service (read-only)"
}

create_service_user() {
  local user="$1" service="$2"
  if ! id "$user" >/dev/null 2>&1; then
    useradd --system --user-group --home-dir "$ROOT/$user" --create-home --shell /usr/sbin/nologin "$user"
  fi
  install -d -m 0700 -o "$user" -g "$user" "$ROOT/$user"
  validate_service_identity "$user" "$service"
}

gateway_env_file() {
  if [ -f "$ETC/gateway/gateway.env" ]; then printf '%s\n' "$ETC/gateway/gateway.env"; else printf '%s\n' "$GATEWAY_TREE/.env"; fi
}

gateway_codeloop_enabled() {
  # Read only this boolean, never source the environment file or print its contents.
  awk -F= '$1 == "HOMESERVER_CODE_LOOP" { v=$2 } END { exit !(v == "on") }' "$(gateway_env_file)"
}

gateway_codeloop_source_pi() {
  awk -F= '$1 == "HOMESERVER_CODE_LOOP_PI_BIN" { print substr($0, index($0, "=") + 1); exit }' "$(gateway_env_file)"
}

gateway_codeloop_package_from_resolved_path() {
  case "$1" in
    /home/magnus/.local/lib/node_modules/@mariozechner/pi-coding-agent/dist/cli.js)
      printf '%s\n' '@mariozechner/pi-coding-agent' ;;
    /home/magnus/.local/lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js)
      printf '%s\n' '@earendil-works/pi-coding-agent' ;;
    *) die "code_loop Pi binary resolves outside the reviewed package allowlist" ;;
  esac
}

gateway_health_url() {
  local env host port
  env="$(gateway_env_file)"
  host="$(awk -F= '$1 == "HOMESERVER_HOST" { print substr($0, index($0, "=") + 1); exit }' "$env")"
  port="$(awk -F= '$1 == "HOMESERVER_PORT" { print substr($0, index($0, "=") + 1); exit }' "$env")"
  [[ "$host" =~ ^[0-9A-Fa-f:.]+$ ]] || die "gateway host is absent or not an IP literal; refusing to guess a health locator"
  [[ "$port" =~ ^[0-9]{1,5}$ ]] && [ "$port" -gt 0 ] && [ "$port" -le 65535 ] || die "gateway port is absent or invalid"
  if [[ "$host" == *:* ]]; then
    printf 'http://[%s]:%s/healthz\n' "$host" "$port"
  else
    printf 'http://%s:%s/healthz\n' "$host" "$port"
  fi
}

wait_for_gateway_health() {
  local unit="$1"
  # `/healthz` may include the configured secondary-node probe. Give one
  # request four seconds, but retain a strict <=30s total readiness window.
  for _ in 1 2 3 4 5 6; do
    systemctl is-active --quiet "$unit" || die "gateway service became inactive before readiness completed"
    if curl --fail --silent --show-error --connect-timeout 1 --max-time 4 "$(gateway_health_url)" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  die "gateway did not become healthy within the bounded 30s readiness window; inspect its journal before retrying"
}

capture_transaction_dependents() {
  local service="$1" state_file="$2" unit active_state normalized
  case "$service" in
    llama-swap) unit="home-gateway.service" ;;
    *) return 0 ;;
  esac
  if ! active_state="$(show_value "$unit" ActiveState)"; then
    die "could not capture the dependent gateway state; refusing $service transaction"
  fi
  case "$active_state" in
    active) normalized=active ;;
    inactive|failed) normalized=inactive ;;
    *) die "dependent gateway is changing state; refusing $service transaction" ;;
  esac
  printf '%s=%s\n' "$unit" "$normalized" >"$state_file"
  validate_transaction_dependents "$service" "$state_file"
}

validate_transaction_dependents() {
  local service="$1" state_file="$2" unit state count=0
  case "$service" in
    llama-swap) ;;
    *) return 0 ;;
  esac
  [ -f "$state_file" ] && [ ! -L "$state_file" ] || die "dependent gateway state evidence is absent or unsafe"
  while IFS='=' read -r unit state; do
    count=$((count + 1))
    [ "$unit" = home-gateway.service ] || die "dependent service state evidence is invalid"
    case "$state" in active|inactive) ;; *) die "dependent gateway state evidence is invalid" ;; esac
  done <"$state_file"
  [ "$count" -eq 1 ] || die "dependent gateway state evidence is incomplete"
}

restore_transaction_dependents() {
  local service="$1" state_file="$2" unit state active_state
  case "$service" in
    llama-swap) ;;
    *) return 0 ;;
  esac
  validate_transaction_dependents "$service" "$state_file"
  IFS='=' read -r unit state <"$state_file" || die "dependent gateway state evidence is invalid"
  case "$state" in
    active)
      systemctl start "$unit" || die "dependent gateway could not be restored after $service transaction"
      systemctl is-active --quiet "$unit" || die "dependent gateway is not active after $service transaction"
      wait_for_gateway_health "$unit"
      ;;
    inactive)
      if ! active_state="$(show_value "$unit" ActiveState)"; then
        die "could not verify the intentionally inactive dependent gateway state"
      fi
      case "$active_state" in
        inactive|failed) ;;
        *) die "dependent gateway was inactive before the $service transaction but did not remain inactive" ;;
      esac
      ;;
  esac
}

gateway_user_bus_ready() {
  [ -S "/run/user/$1/bus" ] || [ -S "/run/user/$1/systemd/private" ]
}

gateway_user_default_target_active() {
  local uid="$1"
  if [ -S "/run/user/$uid/bus" ]; then
    runuser -u "$GATEWAY_USER" -- env XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" systemctl --user is-active default.target >/dev/null
  else
    runuser -u "$GATEWAY_USER" -- env -u DBUS_SESSION_BUS_ADDRESS XDG_RUNTIME_DIR="/run/user/$uid" systemctl --user is-active default.target >/dev/null
  fi
}

prepare_gateway_user_manager() {
  local uid
  uid="$(id -u "$GATEWAY_USER")"
  loginctl enable-linger "$GATEWAY_USER"
  [ "$(loginctl show-user "$GATEWAY_USER" -p Linger --value)" = yes ] || die "could not enable lingering for $GATEWAY_USER"
  # The gateway's code_loop uses systemd-run --user. Its child process derives these exact
  # pointers from its service UID; explicitly start the lingered manager and wait briefly for
  # its runtime bus rather than racing logind's asynchronous startup.
  systemctl start "user@$uid.service" || die "could not start user@$uid.service for gille-gateway"
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    if gateway_user_bus_ready "$uid" && gateway_user_default_target_active "$uid"; then
      return 0
    fi
    sleep 1
  done
  die "gille-gateway user manager did not become ready after 10s (user@$uid.service and its runtime transport); inspect journalctl -u user@$uid.service before retrying"
}

gateway_codeloop_config_template() {
  printf '%s\n' "$GATEWAY_TREE/deploy/pi-models.json.example"
}

atomic_install_gateway_codeloop_config() {
  local source="$1" destination="$2" dir tmp
  dir="${destination%/*}"
  tmp="$(mktemp "$dir/.${destination##*/}.XXXXXX")" || return 1
  if ! install -m 0600 -o "$GATEWAY_USER" -g "$GATEWAY_USER" "$source" "$tmp" \
    || ! mv "$tmp" "$destination"; then
    rm -f -- "$tmp"
    return 1
  fi
}

provision_gateway_codeloop_config() {
  local home template destination
  gateway_codeloop_enabled || return 0
  home="$(gateway_home)"
  template="$(gateway_codeloop_config_template)"
  destination="$home/.pi-code-loop/models.json"
  [ -f "$template" ] && [ ! -L "$template" ] || die "reviewed code_loop Pi config template is absent or unsafe"
  install -d -m 0700 -o "$GATEWAY_USER" -g "$GATEWAY_USER" "$home/.pi-code-loop"
  atomic_install_gateway_codeloop_config "$template" "$destination" \
    || die "could not atomically install the reviewed code_loop Pi config"
}

verify_gateway_codeloop_config() {
  local home template destination
  home="$(gateway_home)"
  template="$(gateway_codeloop_config_template)"
  destination="$home/.pi-code-loop/models.json"
  [ -f "$template" ] && [ ! -L "$template" ] || die "reviewed code_loop Pi config template is absent or unsafe"
  [ -f "$destination" ] && [ ! -L "$destination" ] || die "dedicated Pi models.json is absent or unsafe"
  require_mode "$destination" 600
  require_owner_group "$destination" "$GATEWAY_USER" "$GATEWAY_USER"
  cmp -s "$template" "$destination" || die "dedicated Pi models.json differs from the reviewed template"
  [ ! -e "$home/.pi-code-loop/auth.json" ] || die "dedicated Pi runtime must not hold auth.json"
}

restore_gateway_codeloop_config() {
  local backup
  [ -n "$REFRESH_CODELOOP_CONFIG" ] || return 0
  backup="$REFRESH_BACKUP/models.json.before"
  [ -f "$backup" ] && [ ! -L "$backup" ] || return 1
  atomic_install_gateway_codeloop_config "$backup" "$REFRESH_CODELOOP_CONFIG" || return 1
  cmp -s "$backup" "$REFRESH_CODELOOP_CONFIG" || return 1
}

provision_gateway_codeloop_runtime() {
  local home source_pi resolved_pi package version
  gateway_codeloop_enabled || return 0
  home="$(gateway_home)"
  source_pi="$(gateway_codeloop_source_pi)"
  [ -n "$source_pi" ] && [ -x "$source_pi" ] || die "code_loop is enabled but HOMESERVER_CODE_LOOP_PI_BIN is not an executable"
  resolved_pi="$(readlink -f "$source_pi")" || die "could not resolve code_loop Pi binary"
  package="$(gateway_codeloop_package_from_resolved_path "$resolved_pi")"
  version="$($source_pi --version 2>/dev/null | head -n 1 | tr -cd '0-9.')"
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "could not derive a safe pinned Pi version from the existing runtime"
  install -d -m 0700 -o "$GATEWAY_USER" -g "$GATEWAY_USER" "$home/.pi-code-loop"
  # A dedicated pinned Pi runtime; do not copy the owner's ~/.local tree or auth.json.
  runuser -u "$GATEWAY_USER" -- env HOME="$home" NPM_CONFIG_PREFIX="$home/.local" npm install --global "$package@$version" >/dev/null
  provision_gateway_codeloop_config
  [ -x "$home/.local/bin/pi" ] || die "dedicated Pi runtime was not installed"
  [ -f "$home/.pi-code-loop/models.json" ] || die "dedicated Pi models.json was not installed"
  [ ! -e "$home/.pi-code-loop/auth.json" ] || die "refusing to proceed: dedicated Pi runtime contains auth.json"
}

verify_gateway_codeloop_toolchain_version() {
  local version="$1" digest="$2" base versions resolved marker marker_value bad
  base="$ROOT/gateway/code-loop-toolchain"
  versions="$base/versions"
  [[ "$digest" =~ ^[a-f0-9]{64}$ ]] || die "could not derive code_loop toolchain identity"
  [ -f "$version/package-lock.sha256" ] && [ ! -L "$version/package-lock.sha256" ] \
    || die "code_loop toolchain identity marker is absent or unsafe"
  marker="$version/package-lock.sha256"
  marker_value="$(cat "$marker")"
  [ "$marker_value" = "$digest" ] || die "code_loop toolchain identity marker does not match"
  [ -d "$version/node_modules" ] && [ ! -L "$version/node_modules" ] \
    || die "code_loop toolchain node_modules is absent or unsafe"
  resolved="$(readlink -f "$version/node_modules")" || die "could not resolve code_loop toolchain node_modules"
  [ "$resolved" = "$version/node_modules" ] || die "code_loop toolchain node_modules is unsafe"
  [ "$(stat -c '%U:%G:%a' "$base")" = "root:$GATEWAY_USER:750" ] \
    || die "code_loop toolchain root ownership or mode drifted"
  [ -d "$versions" ] && [ ! -L "$versions" ] \
    && [ "$(stat -c '%U:%G:%a' "$versions")" = "root:$GATEWAY_USER:750" ] \
    || die "code_loop toolchain versions ownership or mode drifted"
  [ -d "$version" ] && [ ! -L "$version" ] \
    && [ "$(stat -c '%U:%G:%a' "$version")" = "root:$GATEWAY_USER:750" ] \
    || die "code_loop toolchain version ownership or mode drifted"
  [ "$(stat -c '%U:%G:%a' "$marker")" = "root:$GATEWAY_USER:440" ] \
    || die "code_loop toolchain identity marker ownership or mode drifted"
  bad="$(find "$resolved" \( -type d -o -type f \) \( ! -user root -o ! -group "$GATEWAY_USER" -o -perm /022 \) -print -quit)" \
    || die "could not verify code_loop toolchain entries"
  [ -z "$bad" ] || die "code_loop toolchain contains writable or foreign-owned entries"
  bad="$(find "$resolved" -type l \( ! -user root -o ! -group "$GATEWAY_USER" \) -print -quit)" \
    || die "could not verify code_loop toolchain links"
  [ -z "$bad" ] || die "code_loop toolchain contains foreign-owned links"
  validate_gateway_codeloop_toolchain_links "$resolved" \
    || die "code_loop toolchain contains an escaping or broken link"
  runuser -u "$GATEWAY_USER" -- test -r "$resolved" \
    || die "code_loop toolchain is not readable by the gateway account"
  runuser -u "$GATEWAY_USER" -- test ! -w "$resolved" \
    || die "code_loop toolchain is writable by the gateway account"
}

verify_gateway_codeloop_toolchain() {
  local expected_digest="${1:-}" base versions current digest resolved version
  base="$ROOT/gateway/code-loop-toolchain"
  versions="$base/versions"
  current="$ROOT/gateway/node_modules"
  [ -L "$current" ] || die "code_loop toolchain current pointer is absent or unsafe"
  resolved="$(readlink -f "$current")" || die "could not resolve code_loop toolchain current pointer"
  if [ -n "$expected_digest" ]; then
    digest="$expected_digest"
  else
    digest="$(sha256sum "$GATEWAY_TREE/package-lock.json")"
    digest="${digest%% *}"
  fi
  [[ "$digest" =~ ^[a-f0-9]{64}$ ]] || die "could not derive code_loop toolchain identity"
  version="$versions/$digest"
  [ "$resolved" = "$version/node_modules" ] || die "code_loop toolchain does not match the deployed lockfile"
  [ -d "$current" ] || die "code_loop toolchain node_modules is absent or unsafe"
  [ "$(stat -c '%U' "$current")" = root ] \
    || die "code_loop toolchain current pointer ownership drifted"
  verify_gateway_codeloop_toolchain_version "$version" "$digest"
  runuser -u "$GATEWAY_USER" -- test -r "$current" \
    || die "code_loop toolchain is not readable by the gateway account"
  runuser -u "$GATEWAY_USER" -- test ! -w "$current" \
    || die "code_loop toolchain is writable by the gateway account"
}

validate_gateway_codeloop_toolchain_links() {
  local root="$1" link resolved
  while IFS= read -r -d '' link; do
    resolved="$(readlink -f "$link")" || return 1
    case "$resolved" in "$root"/*) ;; *) return 1 ;; esac
  done < <(find "$root" -type l -print0)
}

provision_gateway_codeloop_toolchain() {
  local base versions digest version staging current temp_link
  gateway_codeloop_enabled || return 0
  [ -d "$GATEWAY_TREE/node_modules" ] && [ ! -L "$GATEWAY_TREE/node_modules" ] \
    || die "code_loop toolchain source is absent or unsafe"
  [ -f "$GATEWAY_TREE/package-lock.json" ] && [ ! -L "$GATEWAY_TREE/package-lock.json" ] \
    || die "code_loop package lock is absent or unsafe"
  digest="$(sha256sum "$GATEWAY_TREE/package-lock.json")"
  digest="${digest%% *}"
  [[ "$digest" =~ ^[a-f0-9]{64}$ ]] || die "could not derive code_loop toolchain identity"
  base="$ROOT/gateway/code-loop-toolchain"
  versions="$base/versions"
  version="$versions/$digest"
  install -d -m 0750 -o root -g "$GATEWAY_USER" "$ROOT/gateway" "$base" "$versions" \
    || die "could not create code_loop toolchain directories"
  if [ ! -e "$version" ]; then
    staging="$(mktemp -d "$versions/.${digest}.XXXXXX")" || die "could not stage code_loop toolchain"
    if ! cp -a "$GATEWAY_TREE/node_modules" "$staging/node_modules"; then
      rm -rf -- "$staging"
      die "could not copy code_loop toolchain"
    fi
    if ! validate_gateway_codeloop_toolchain_links "$staging"; then
      rm -rf -- "$staging"
      die "code_loop toolchain copy contains an escaping or broken link"
    fi
    chown -R root:"$GATEWAY_USER" "$staging" || { rm -rf -- "$staging"; die "could not own code_loop toolchain"; }
    find "$staging" -type d -exec chmod 0750 {} + || { rm -rf -- "$staging"; die "could not restrict code_loop toolchain directories"; }
    find "$staging" -type f -perm /111 -exec chmod 0550 {} + || { rm -rf -- "$staging"; die "could not restrict code_loop toolchain executables"; }
    find "$staging" -type f ! -perm /111 -exec chmod 0440 {} + || { rm -rf -- "$staging"; die "could not restrict code_loop toolchain files"; }
    install -m 0440 -o root -g "$GATEWAY_USER" /dev/stdin "$staging/package-lock.sha256" <<<"$digest" \
      || { rm -rf -- "$staging"; die "could not write code_loop toolchain identity marker"; }
    if ! mv -T "$staging" "$version"; then
      rm -rf -- "$staging"
      die "could not publish code_loop toolchain"
    fi
  fi
  [ -d "$version" ] && [ ! -L "$version" ] || die "code_loop toolchain version is unsafe"
  # Verify the target version directory BEFORE flipping the live pointer so a drifted existing
  # directory is never published to new code_loop jobs.
  verify_gateway_codeloop_toolchain_version "$version" "$digest"
  current="$ROOT/gateway/node_modules"
  [ ! -e "$current" ] || [ -L "$current" ] || die "code_loop toolchain current pointer is unsafe"
  temp_link="$base/.current.$$.tmp"
  [ ! -e "$temp_link" ] && [ ! -L "$temp_link" ] || die "code_loop toolchain temporary pointer already exists"
  ln -s "$version/node_modules" "$temp_link" || die "could not stage code_loop toolchain pointer"
  if ! mv -Tf "$temp_link" "$current"; then
    rm -f -- "$temp_link"
    die "could not publish code_loop toolchain pointer"
  fi
  verify_gateway_codeloop_toolchain
}

restore_gateway_codeloop_toolchain_pointer() {
  local prior_target expected_digest temp_link
  [ -n "$REFRESH_TOOLCHAIN_CURRENT" ] || return 0
  if [ -f "$REFRESH_BACKUP/toolchain-current.before" ] \
    && [ ! -L "$REFRESH_BACKUP/toolchain-current.before" ]; then
    prior_target="$(cat "$REFRESH_BACKUP/toolchain-current.before")" || return 1
    if [[ ! "$prior_target" =~ ^$ROOT/gateway/code-loop-toolchain/versions/([a-f0-9]{64})/node_modules$ ]]; then
      return 1
    fi
    expected_digest="${BASH_REMATCH[1]}"
    [ -d "$prior_target" ] && [ ! -L "${prior_target%/node_modules}" ] || return 1
    temp_link="$ROOT/gateway/code-loop-toolchain/.restore-current.$$.tmp"
    [ ! -e "$temp_link" ] && [ ! -L "$temp_link" ] || return 1
    ln -s "$prior_target" "$temp_link" || return 1
    if ! mv -Tf "$temp_link" "$REFRESH_TOOLCHAIN_CURRENT"; then
      rm -f -- "$temp_link"
      return 1
    fi
    verify_gateway_codeloop_toolchain "$expected_digest" || return 1
  elif [ -f "$REFRESH_BACKUP/toolchain-current.absent" ] \
    && [ ! -L "$REFRESH_BACKUP/toolchain-current.absent" ]; then
    [ ! -e "$REFRESH_TOOLCHAIN_CURRENT" ] || [ -L "$REFRESH_TOOLCHAIN_CURRENT" ] || return 1
    rm -f -- "$REFRESH_TOOLCHAIN_CURRENT" || return 1
    [ ! -e "$REFRESH_TOOLCHAIN_CURRENT" ] && [ ! -L "$REFRESH_TOOLCHAIN_CURRENT" ] || return 1
  else
    return 1
  fi
}

backup_unit() {
  local service="$1" unit="$2" backup="$3"
  mkdir -p "$backup"
  systemctl cat "$unit" >"$backup/unit.before.txt"
  systemctl show "$unit" -p User -p Group -p ExecStart -p WorkingDirectory -p DropInPaths --no-pager >"$backup/unit.before.show"
  render_dropin "$service" >"$backup/rendered-dropin.conf"
  if [ "$service" = gateway ]; then
    local uid
    uid="$(id -u magnus)"
    runuser -u magnus -- env XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" systemctl --user is-enabled gille-autonomy-tick.timer >"$backup/legacy-timer.enabled" 2>&1 || true
    runuser -u magnus -- env XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" systemctl --user is-active gille-autonomy-tick.timer >"$backup/legacy-timer.active" 2>&1 || true
    stat -c '%a' "$GATEWAY_DATA" >"$backup/gateway-data.mode"
    for isolated_unit in /etc/systemd/system/gille-autonomy-tick.service /etc/systemd/system/gille-autonomy-tick.timer; do
      [ ! -e "$isolated_unit" ] || die "$isolated_unit appeared after preflight; refusing to overwrite it"
    done
  fi
}

migrate_gateway_state() {
  install -d -m 0750 -o root -g "$GATEWAY_USER" "$ROOT/gateway"
  # Refuse a merge: preserving two divergent SQLite trees would make rollback ambiguous.
  is_empty_or_missing "$ROOT/gateway/data" || die "gateway target state is not empty"
  [ ! -d "$ROOT/gateway/data" ] || rmdir "$ROOT/gateway/data"
  install -d -m 0755 -o root -g root "$ETC"
  install -d -m 0750 -o root -g "$GATEWAY_USER" "$ETC/gateway"
  # Copy the replacement secret before moving state. If anything fails after the
  # atomic state rename, rollback has every artifact it needs to restore the old
  # service without guessing or manufacturing credentials.
  install -m 0640 -o root -g "$GATEWAY_USER" "$GATEWAY_TREE/.env" "$ETC/gateway/gateway.env"
  systemctl stop home-gateway.service
  mv "$GATEWAY_DATA" "$ROOT/gateway/data"
  install -d -m 0755 -o root -g root "$GATEWAY_DATA"
  chown -R "$GATEWAY_USER:$GATEWAY_USER" "$ROOT/gateway/data"
  chmod 0700 "$ROOT/gateway/data"
  rm "$GATEWAY_TREE/.env"
}

legacy_timer_was_enabled() { grep -qx 'enabled\|enabled-runtime' "$1/legacy-timer.enabled"; }
legacy_timer_was_active() { grep -qx active "$1/legacy-timer.active"; }

restore_legacy_autonomy_timer() {
  local backup="$1" uid
  uid="$(id -u magnus)"
  if legacy_timer_was_enabled "$backup"; then
    runuser -u magnus -- env XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" systemctl --user enable gille-autonomy-tick.timer || die "legacy autonomy timer could not be re-enabled"
  else
    runuser -u magnus -- env XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" systemctl --user disable gille-autonomy-tick.timer || die "legacy autonomy timer could not be disabled"
  fi
  if legacy_timer_was_active "$backup"; then
    runuser -u magnus -- env XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" systemctl --user start gille-autonomy-tick.timer || die "legacy autonomy timer could not be restarted"
  else
    runuser -u magnus -- env XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" systemctl --user stop gille-autonomy-tick.timer || die "legacy autonomy timer could not be stopped"
  fi
  assert_legacy_autonomy_timer_state "$backup"
}

assert_legacy_autonomy_timer_state() {
  local backup="$1" uid
  uid="$(id -u magnus)"
  if legacy_timer_was_enabled "$backup"; then
    runuser -u magnus -- env XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" systemctl --user is-enabled --quiet gille-autonomy-tick.timer || die "legacy autonomy enabled state mismatch after rollback"
  else
    ! runuser -u magnus -- env XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" systemctl --user is-enabled --quiet gille-autonomy-tick.timer || die "legacy autonomy enabled state mismatch after rollback"
  fi
  if legacy_timer_was_active "$backup"; then
    runuser -u magnus -- env XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" systemctl --user is-active --quiet gille-autonomy-tick.timer || die "legacy autonomy active state mismatch after rollback"
  else
    ! runuser -u magnus -- env XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" systemctl --user is-active --quiet gille-autonomy-tick.timer || die "legacy autonomy active state mismatch after rollback"
  fi
}

cleanup_gateway_partial_secret() {
  # Preflight requires this directory to be empty. This only removes a copied
  # replacement when the legacy source remains, so it cannot erase migrated state.
  if [ -f "$GATEWAY_TREE/.env" ] && [ -f "$ETC/gateway/gateway.env" ] && [ ! -d "$ROOT/gateway/data" ]; then
    rm -f "$ETC/gateway/gateway.env"
    rmdir "$ETC/gateway" 2>/dev/null || true
  fi
}

apply_exit_handler() {
  local status="$1"
  [ "$status" -ne 0 ] || return 0
  trap - EXIT
  report_apply_backup "Apply failed after creating a transaction backup."
  [ "${APPLY_SERVICE:-}" = gateway ] || exit "$status"
  [ "${GATEWAY_APPLY_INFLIGHT:-0}" = 1 ] || exit "$status"
  note "Gateway migration interrupted; restoring the captured legacy timer state."
  # Same-device state moves are atomic. Once state is present, normal rollback
  # owns the complete restoration; before then only a copied secret can exist.
  if [ -d "$ROOT/gateway/data" ] && [ -f "$ETC/gateway/gateway.env" ]; then
    if ! rollback gateway "$APPLY_BACKUP"; then
      note "Automatic gateway rollback failed; legacy timer restoration is still being attempted."
      restore_legacy_autonomy_timer "$APPLY_BACKUP" || true
    fi
  else
    cleanup_gateway_partial_secret
    restore_legacy_autonomy_timer "$APPLY_BACKUP" || true
    if ! systemctl is-active --quiet home-gateway.service; then
      systemctl start home-gateway.service || note "Legacy gateway could not be restarted automatically; inspect the recorded backup evidence."
    fi
  fi
  exit "$status"
}

rollback_feasible() {
  local service="$1"
  case "$service" in
    gateway)
      [ -d "$ROOT/gateway/data" ] || die "gateway migration state is absent; refusing ambiguous rollback"
      is_empty_or_missing "$GATEWAY_DATA" || die "gateway original data path is not empty; refusing merge"
      [ -f "$ETC/gateway/gateway.env" ] || die "gateway migrated env is absent"
      ;;
    cloudflared)
      [ -d "$ETC/cloudflared" ] || die "cloudflared migrated directory is absent"
      [ ! -e "$TUNNEL_SOURCE" ] || die "cloudflared original path exists; refusing merge"
      ;;
    llama-swap)
      [ -f "$ETC/llama-swap/config.yaml" ] || die "migrated llama-swap config is absent; refusing rollback"
      [ ! -e "$LLAMA_TREE/config.yaml" ] || die "legacy llama-swap config already exists; refusing merge"
      ;;
  esac
}

require_atomic_move() {
  local source="$1" target_parent="$2" source_device target_device
  source_device="$(stat -c %d "$source")"
  target_device="$(stat -c %d "$target_parent")"
  [ "$source_device" = "$target_device" ] || die "$source and $target_parent are on different filesystems; refusing non-atomic migration"
}

disable_legacy_autonomy_timer() {
  local uid
  uid="$(id -u magnus)"
  runuser -u magnus -- env XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" systemctl --user disable --now gille-autonomy-tick.timer
  ! runuser -u magnus -- env XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" systemctl --user is-active --quiet gille-autonomy-tick.timer || die "legacy autonomy timer stayed active"
  ! runuser -u magnus -- env XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" systemctl --user is-enabled --quiet gille-autonomy-tick.timer || die "legacy autonomy timer stayed enabled"
}

install_gateway_autonomy_timer() {
  install -d -m 0750 -o root -g "$GATEWAY_USER" "$ROOT/gateway/bin"
  local hook_tmp service_tmp timer_tmp
  hook_tmp="$(mktemp "$ROOT/gateway/bin/.autonomy-notify.sh.XXXXXX")"
  if ! sed "s|@@REMOTE_DIR@@|$GATEWAY_TREE|g" "$GATEWAY_TREE/deploy/autonomy-notify.sh" >"$hook_tmp" \
    || ! chown root:"$GATEWAY_USER" "$hook_tmp" \
    || ! chmod 0750 "$hook_tmp" \
    || ! mv "$hook_tmp" "$ROOT/gateway/bin/autonomy-notify.sh"; then
    rm -f -- "$hook_tmp"
    die "could not atomically refresh the isolated autonomy notification hook"
  fi

  # GNU install cannot portably copy /dev/stdin when stdin is backed by Bash
  # process substitution. Render each unit to a root-created temporary on the
  # destination filesystem, then atomically rename it into place. Every failure
  # before a rename removes both temporaries; a failed second rename leaves the
  # timer unchanged and returns before daemon-reload/enable or deploy stamping.
  service_tmp="$(mktemp /etc/systemd/system/.gille-autonomy-tick.service.XXXXXX)"
  if ! timer_tmp="$(mktemp /etc/systemd/system/.gille-autonomy-tick.timer.XXXXXX)"; then
    rm -f -- "$service_tmp"
    die "could not create isolated autonomy timer temporary files"
  fi
  if ! render_gateway_autonomy_service >"$service_tmp" \
    || ! render_gateway_autonomy_timer >"$timer_tmp" \
    || ! chown root:root "$service_tmp" \
    || ! chown root:root "$timer_tmp" \
    || ! chmod 0644 "$service_tmp" \
    || ! chmod 0644 "$timer_tmp"; then
    rm -f -- "$service_tmp" "$timer_tmp"
    die "could not prepare isolated autonomy timer units"
  fi
  if ! mv "$service_tmp" /etc/systemd/system/gille-autonomy-tick.service; then
    rm -f -- "$service_tmp" "$timer_tmp"
    die "could not install isolated autonomy service unit"
  fi
  service_tmp=""
  if ! mv "$timer_tmp" /etc/systemd/system/gille-autonomy-tick.timer; then
    rm -f -- "$timer_tmp"
    die "could not install isolated autonomy timer unit"
  fi
  systemctl daemon-reload
  systemctl enable --now gille-autonomy-tick.timer
  systemctl is-active --quiet gille-autonomy-tick.timer || die "isolated autonomy timer did not start"
}

migrate_tunnel_state() {
  install -d -m 0755 -o root -g root "$ETC"
  is_empty_or_missing "$ETC/cloudflared" || die "cloudflared target is not empty"
  systemctl stop cloudflared.service
  mv "$TUNNEL_SOURCE" "$ETC/cloudflared"
  # cloudflared needs to read, not alter, its tunnel credential. Root ownership stops a
  # compromised network-facing daemon from replacing its own credential/config.
  chown -R "root:$TUNNEL_USER" "$ETC/cloudflared"
  find "$ETC/cloudflared" -type d -exec chmod 0750 {} +
  find "$ETC/cloudflared" -type f -exec chmod 0640 {} +
  # The reviewed source config pointed at the old directory. Do not accept a partial rewrite.
  grep -Fq "$TUNNEL_SOURCE" "$ETC/cloudflared/config.yml" || die "cloudflared config does not reference the expected old root; refusing unsafe rewrite"
  sed -i "s|$TUNNEL_SOURCE|$ETC/cloudflared|g" "$ETC/cloudflared/config.yml"
  ! grep -Fq "$TUNNEL_SOURCE" "$ETC/cloudflared/config.yml" || die "cloudflared source-root rewrite was incomplete"
}

migrate_llama_state() {
  install -d -m 0750 -o root -g "$LLAMA_USER" "$ETC/llama-swap"
  [ ! -e "$ETC/llama-swap/config.yaml" ] || die "llama-swap target config already exists"
  systemctl stop llama-swap.service
  mv "$LLAMA_TREE/config.yaml" "$ETC/llama-swap/config.yaml"
  chown root:"$LLAMA_USER" "$ETC/llama-swap/config.yaml"
  chmod 0640 "$ETC/llama-swap/config.yaml"
  install -d -m 0750 -o "$LLAMA_USER" -g "$LLAMA_USER" "$ROOT/llama-swap"
}

install_dropin() {
  local service="$1" unit dir uid manager_dir manager_dropin manager_tmp
  unit="$(unit_for "$service")"; dir="/etc/systemd/system/$unit.d"
  install -d -m 0755 -o root -g root "$dir"
  if [ "$service" = gateway ]; then
    uid="$(id -u "$GATEWAY_USER")"
    manager_dir="/etc/systemd/system/user@$uid.service.d"
    manager_dropin="$manager_dir/50-gille-gateway-recovery.conf"
    [ ! -e "$manager_dropin" ] && [ ! -L "$manager_dropin" ] || die "dedicated manager recovery drop-in already exists; refuse to replace it during apply"
    install -d -m 0755 -o root -g root "$manager_dir"
    manager_tmp="$(mktemp "$manager_dir/.50-gille-gateway-recovery.conf.XXXXXX")"
    if ! render_gateway_manager_recovery >"$manager_tmp" \
      || ! chmod 0644 "$manager_tmp" \
      || ! mv "$manager_tmp" "$manager_dropin"; then
      rm -f -- "$manager_tmp"
      die "could not atomically install dedicated manager recovery drop-in"
    fi
  fi
  render_dropin "$service" >"$dir/50-service-isolation.conf"
  chmod 0644 "$dir/50-service-isolation.conf"
  systemctl daemon-reload
}

require_gateway_manager_dropin_absent() {
  local uid destination
  uid="$(id -u "$GATEWAY_USER")"
  destination="/etc/systemd/system/user@$uid.service.d/50-gille-gateway-recovery.conf"
  [ ! -e "$destination" ] && [ ! -L "$destination" ] \
    || die "dedicated manager recovery drop-in already exists; refuse gateway migration before moving state"
}

atomic_install_file() {
  local source="$1" destination="$2" dir tmp
  dir="${destination%/*}"
  tmp="$(mktemp "$dir/.${destination##*/}.XXXXXX")" || return 1
  if ! install -m 0644 -o root -g root "$source" "$tmp" || ! mv "$tmp" "$destination"; then
    rm -f -- "$tmp"
    return 1
  fi
}

atomic_render_dropin() {
  local service="$1" destination="$2" dir tmp
  dir="${destination%/*}"
  tmp="$(mktemp "$dir/.${destination##*/}.XXXXXX")" || return 1
  if ! render_dropin "$service" >"$tmp" \
    || ! chown root:root "$tmp" \
    || ! chmod 0644 "$tmp" \
    || ! mv "$tmp" "$destination"; then
    rm -f -- "$tmp"
    return 1
  fi
  systemctl daemon-reload
}

restore_isolation_refresh() {
  local restore_gateway_netlink=0 restore_gateway_user_manager_order=0 restore_gateway_session_bus=0
  [ -n "$REFRESH_BACKUP" ] && [ -n "$REFRESH_DROPIN" ] && [ -n "$REFRESH_UNIT" ] || return 1
  # One superseded issue-197 candidate briefly added AF_NETLINK. Automatic restoration must
  # verify either exact prior shape without weakening the new default.
  if grep -Eq '^RestrictAddressFamilies=.*(^|[[:space:]])AF_NETLINK([[:space:]]|$)' "$REFRESH_BACKUP/dropin.before.conf"; then
    restore_gateway_netlink=1
  fi
  # Preserve the exact prior issue-197 user-manager transport shape too. The AF_NETLINK candidate
  # already carried this bind/order contract; verifying it as legacy would reject a successful
  # byte-for-byte restore and obscure the original refresh failure.
  if grep -Eq '^BindReadOnlyPaths=.*/run/user/.*/systemd([[:space:]]|$)' "$REFRESH_BACKUP/dropin.before.conf" \
    && grep -Eq '^Requires=user@[0-9]+\.service([[:space:]]|$)' "$REFRESH_BACKUP/dropin.before.conf" \
    && grep -Eq '^After=user@[0-9]+\.service([[:space:]]|$)' "$REFRESH_BACKUP/dropin.before.conf"; then
    restore_gateway_user_manager_order=1
  elif grep -Eq '^BindReadOnlyPaths=/run/user/[0-9]+([[:space:]]|$)' "$REFRESH_BACKUP/dropin.before.conf" \
    && grep -Eq '^Wants=user@[0-9]+\.service([[:space:]]|$)' "$REFRESH_BACKUP/dropin.before.conf" \
    && grep -Eq '^After=user@[0-9]+\.service([[:space:]]|$)' "$REFRESH_BACKUP/dropin.before.conf"; then
    restore_gateway_user_manager_order=1
  fi
  # The ordinary session bus was added after the private manager transport. Preserve whether
  # the backed-up drop-in exposed that exact socket so automatic rollback can verify both shapes.
  if grep -Eq '^BindReadOnlyPaths=.*/run/user/[0-9]+/bus([[:space:]]|$)' "$REFRESH_BACKUP/dropin.before.conf"; then
    restore_gateway_session_bus=1
  elif grep -Eq '^BindReadOnlyPaths=/run/user/[0-9]+([[:space:]]|$)' "$REFRESH_BACKUP/dropin.before.conf"; then
    restore_gateway_session_bus=2
  fi
  restore_gateway_codeloop_config || return 1
  restore_gateway_codeloop_toolchain_pointer || return 1
  if [ -n "$REFRESH_MANAGER_DROPIN" ]; then
    if [ "$REFRESH_MANAGER_EXISTED" = 1 ]; then
      atomic_install_file "$REFRESH_BACKUP/manager.before.conf" "$REFRESH_MANAGER_DROPIN" || return 1
    else
      rm -f -- "$REFRESH_MANAGER_DROPIN" || return 1
    fi
  fi
  atomic_install_file "$REFRESH_BACKUP/dropin.before.conf" "$REFRESH_DROPIN" || return 1
  systemctl daemon-reload || return 1
  if [ "$REFRESH_MANAGER_POLICY_MUTATION_ATTEMPTED" = 1 ]; then
    [ -n "$REFRESH_MANAGER_UID" ] || return 1
    restart_gateway_user_manager_with_loaded_policy "$REFRESH_MANAGER_UID" || return 1
  fi
  systemctl restart "$REFRESH_UNIT" || return 1
  ( verify gateway 1 "$restore_gateway_user_manager_order" "$restore_gateway_netlink" "$restore_gateway_session_bus" 0 0 ) || return 1
}

refresh_exit_handler() {
  local status="$1"
  if [ "$REFRESH_ACTIVE" = 1 ]; then
    REFRESH_ACTIVE=0
    if restore_isolation_refresh; then
      note "Refresh failed; the prior gateway drop-in was restored and verified. Backup: $REFRESH_BACKUP"
    else
      note "CRITICAL: refresh failed and automatic gateway restoration did not verify. Backup: $REFRESH_BACKUP"
    fi
  fi
  exit "$status"
}

refresh_isolation() {
  local service="$1" backup_root="$2" unit dropin stamp backup prior_target prior_digest home uid manager_dropin manager_dir gateway_pid
  root_only; need systemctl; need install; need mktemp; need loginctl; need runuser; need mv; need rm; need chown; need chmod; need cp; need find; need sha256sum; need ln; need readlink; need cmp
  [ "$service" = gateway ] || die "refresh-isolation currently applies only to gateway"
  acquire_isolation_lock
  unit="$(unit_for "$service")"
  [ "$(show_value "$unit" User)" = "$GATEWAY_USER" ] || die "$unit is not already isolated; use apply instead"
  [ -f "$GATEWAY_ISOLATION_MARKER" ] && [ ! -L "$GATEWAY_ISOLATION_MARKER" ] || die "gateway isolation marker is absent or unsafe"
  dropin="/etc/systemd/system/$unit.d/50-service-isolation.conf"
  [ -f "$dropin" ] && [ ! -L "$dropin" ] || die "gateway isolation drop-in is absent or unsafe"

  # Ensure the dependency target is healthy before changing the gateway unit. The refreshed
  # drop-in then orders every future start (including boot) after this exact user manager.
  prepare_gateway_user_manager
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  umask 077
  mkdir -p "$backup_root"
  backup="$(mktemp -d "$backup_root/$stamp-$service-refresh.XXXXXX")"
  install -m 0644 -o root -g root "$dropin" "$backup/dropin.before.conf"
  uid="$(id -u "$GATEWAY_USER")"
  manager_dir="/etc/systemd/system/user@$uid.service.d"
  manager_dropin="$manager_dir/50-gille-gateway-recovery.conf"
  [ ! -L "$manager_dropin" ] || die "dedicated manager drop-in is a symlink"
  if [ -e "$manager_dropin" ]; then
    [ -f "$manager_dropin" ] || die "dedicated manager drop-in is not regular"
    require_owner_group "$manager_dropin" root root
    require_mode "$manager_dropin" 644
    cmp -s <(render_gateway_manager_recovery) "$manager_dropin" || die "dedicated manager drop-in has unexpected existing content"
    install -m 0644 -o root -g root "$manager_dropin" "$backup/manager.before.conf"
    REFRESH_MANAGER_EXISTED=1
  fi
  render_gateway_manager_recovery >"$backup/manager.new.conf"
  systemctl show "$unit" -p User -p ActiveState -p SubState -p MainPID -p Requires -p After --no-pager >"$backup/unit.before.show"
  if gateway_codeloop_enabled; then
    home="$(gateway_home)"
    REFRESH_CODELOOP_CONFIG="$home/.pi-code-loop/models.json"
    [ -f "$REFRESH_CODELOOP_CONFIG" ] && [ ! -L "$REFRESH_CODELOOP_CONFIG" ] \
      || die "dedicated Pi models.json is absent or unsafe"
    install -m 0600 -o root -g root "$REFRESH_CODELOOP_CONFIG" "$backup/models.json.before"
    cmp -s "$REFRESH_CODELOOP_CONFIG" "$backup/models.json.before" \
      || die "could not record the prior dedicated Pi config exactly"
  fi
  REFRESH_TOOLCHAIN_CURRENT="$ROOT/gateway/node_modules"
  if [ -L "$REFRESH_TOOLCHAIN_CURRENT" ]; then
    prior_target="$(readlink "$REFRESH_TOOLCHAIN_CURRENT")" \
      || die "could not read the prior code_loop toolchain pointer"
    if [[ ! "$prior_target" =~ ^$ROOT/gateway/code-loop-toolchain/versions/([a-f0-9]{64})/node_modules$ ]]; then
      die "prior code_loop toolchain pointer is not safely restorable"
    fi
    prior_digest="${BASH_REMATCH[1]}"
    verify_gateway_codeloop_toolchain "$prior_digest"
    printf '%s\n' "$prior_target" >"$backup/toolchain-current.before" \
      || die "could not record the prior code_loop toolchain pointer"
  elif [ ! -e "$REFRESH_TOOLCHAIN_CURRENT" ]; then
    : >"$backup/toolchain-current.absent"
  else
    die "code_loop toolchain current pointer is unsafe"
  fi

  REFRESH_BACKUP="$backup"
  REFRESH_DROPIN="$dropin"
  REFRESH_UNIT="$unit"
  REFRESH_MANAGER_DROPIN="$manager_dropin"
  REFRESH_MANAGER_UID="$uid"
  REFRESH_ACTIVE=1
  trap 'refresh_exit_handler "$?"' EXIT
  provision_gateway_codeloop_config
  provision_gateway_codeloop_toolchain
  install -d -m 0755 -o root -g root "$manager_dir"
  REFRESH_MANAGER_POLICY_MUTATION_ATTEMPTED=1
  atomic_install_file "$backup/manager.new.conf" "$manager_dropin" || die "could not install dedicated manager recovery drop-in"
  atomic_render_dropin "$service" "$dropin" || die "could not atomically install refreshed gateway isolation drop-in"
  # The caller's drained maintenance fence belongs to the current gateway process. Keep that
  # process alive until the last manager mutation; restarting it first would reopen admission
  # and allow a new code job to be killed by the subsequent manager restart.
  require_gateway_manager_restart_safe "$unit" "$uid"
  gateway_pid="$(show_value "$unit" MainPID)"
  [[ "$gateway_pid" =~ ^[1-9][0-9]*$ ]] || die "gateway has no running main process before manager refresh"
  restart_gateway_user_manager_with_loaded_policy "$uid" || die "dedicated manager did not restart with its recovery policy and transport"
  [ "$(show_value "$unit" MainPID)" = "$gateway_pid" ] || die "gateway restarted when its dedicated manager restarted"
  systemctl restart "$unit" || die "refreshed gateway unit did not restart"
  ( verify "$service" ) || die "refreshed gateway unit did not verify"
  printf 'service=%s\nunit=%s\nbackup=%s\nverified_at=%s\n' "$service" "$unit" "$backup" "$(date -u +%FT%TZ)" >"$backup/refresh-receipt" \
    || die "could not write gateway isolation refresh receipt"
  REFRESH_ACTIVE=0
  REFRESH_TOOLCHAIN_CURRENT=""
  REFRESH_CODELOOP_CONFIG=""
  REFRESH_MANAGER_POLICY_MUTATION_ATTEMPTED=0
  trap - EXIT
  note "REFRESHED: $service isolation. Prior drop-in: $backup/dropin.before.conf"
}

verify() {
  local service="$1" require_marker="${2:-1}" require_user_manager_order="${3:-1}" require_gateway_netlink="${4:-0}" require_gateway_session_bus="${5:-2}" require_gateway_toolchain="${6:-1}" require_gateway_codeloop_config="${7:-1}" unit user actual_user
  need systemctl; need ss; need sha256sum; need readlink; need runuser; need cmp
  unit="$(unit_for "$service")"; user="$(user_for "$service")"
  actual_user="$(show_value "$unit" User)"
  [ "$actual_user" = "$user" ] || die "$unit still runs as '$actual_user', expected '$user'"
  validate_service_identity "$user" "$service"
  for prop in NoNewPrivileges ProtectSystem ProtectHome PrivateTmp; do
    case "$(show_value "$unit" "$prop")" in yes|true|strict|tmpfs) ;; *) die "$unit has unsafe $prop=$(show_value "$unit" "$prop")" ;; esac
  done
  [ "$(show_value "$unit" UMask)" = 0077 ] || die "$unit UMask is not 0077"
  require_show_empty "$unit" CapabilityBoundingSet
  require_show_empty "$unit" AmbientCapabilities
  if [ "$service" = gateway ] && [ "$require_gateway_netlink" = 1 ]; then
    require_show_exact_set "$unit" RestrictAddressFamilies AF_UNIX AF_INET AF_INET6 AF_NETLINK
  else
    require_show_exact_set "$unit" RestrictAddressFamilies AF_UNIX AF_INET AF_INET6
  fi
  case "$service" in
    gateway)
      require_mode "$ROOT/gateway" 750
      require_owner_group "$ROOT/gateway" root "$GATEWAY_USER"
      if [ ! -f "$ETC/gateway/gateway.env" ]; then
        die "gateway env was not moved"
      fi
      require_mode "$ETC/gateway/gateway.env" 640
      require_owner_group "$ETC/gateway/gateway.env" root "$GATEWAY_USER"
      # INFER-604: the start-lease file needs the private runtime directory; job enforce without it
      # refuses every cold start, so verify fails then. Otherwise a missing one is only reported.
      if [ "$(show_value "$unit" RuntimeDirectory)" != home-gateway ] || [ "$(show_value "$unit" RuntimeDirectoryMode)" != 0700 ]; then
        if grep -Eiq '^[[:space:]]*(export[[:space:]]+)?HOMESERVER_HOST_MEMORY_JOB_ENFORCE=["'"'"']?[[:space:]]*on[[:space:]]*["'"'"']?[[:space:]]*$' "$ETC/gateway/gateway.env"; then
          die "$unit lacks RuntimeDirectory=home-gateway (0700) but job enforce is on; run refresh-isolation --service gateway"
        fi
        note "$unit has no RuntimeDirectory=home-gateway yet; run refresh-isolation --service gateway before turning on job enforce (INFER-604)"
      fi
      if [ "$require_marker" = 1 ]; then
        if [ ! -f "$GATEWAY_ISOLATION_MARKER" ]; then
          die "gateway isolation marker is absent or unsafe"
        fi
        require_mode "$GATEWAY_ISOLATION_MARKER" 600
        require_owner_group "$GATEWAY_ISOLATION_MARKER" root root
      fi
      [ ! -e "$GATEWAY_TREE/.env" ] || die "gateway source .env remains in owner home"
      require_mode "$ROOT/gateway/data" 700
      require_owner_group "$ROOT/gateway/data" "$GATEWAY_USER" "$GATEWAY_USER"
      if gateway_codeloop_enabled; then
        [ -d "$ROOT/gateway/data/code-loop-work" ] || die "gateway code-loop work state was not preserved"
        require_owner_group "$ROOT/gateway/data/code-loop-work" "$GATEWAY_USER" "$GATEWAY_USER"
        [ "$require_gateway_toolchain" = 0 ] || verify_gateway_codeloop_toolchain
      fi
      require_mode "$ROOT/gateway/bin" 750
      require_owner_group "$ROOT/gateway/bin" root "$GATEWAY_USER"
      require_mode "$ROOT/gateway/bin/autonomy-notify.sh" 750
      require_owner_group "$ROOT/gateway/bin/autonomy-notify.sh" root "$GATEWAY_USER"
      [ "$(show_value "$unit" PrivateDevices)" = yes ] || die "$unit PrivateDevices is not enabled"
      local gateway_uid
      gateway_uid="$(id -u "$GATEWAY_USER")"
      require_gateway_backend_dependency "$unit" "$gateway_uid"
      if [ -e "/etc/systemd/system/user@$gateway_uid.service.d/50-gille-gateway-recovery.conf" ]; then
        verify_gateway_manager_recovery "$gateway_uid"
      fi
      if [ "$require_user_manager_order" = 1 ] && [ "$require_gateway_session_bus" = 2 ]; then
        require_show_exact_set "$unit" BindReadOnlyPaths "$GATEWAY_TREE" "/run/user/$gateway_uid"
      elif [ "$require_user_manager_order" = 1 ] && [ "$require_gateway_session_bus" = 1 ]; then
        require_show_exact_set "$unit" BindReadOnlyPaths "$GATEWAY_TREE" "/run/user/$gateway_uid/systemd" "/run/user/$gateway_uid/bus"
      elif [ "$require_user_manager_order" = 1 ]; then
        require_show_exact_set "$unit" BindReadOnlyPaths "$GATEWAY_TREE" "/run/user/$gateway_uid/systemd"
      else
        require_show_exact_set "$unit" BindReadOnlyPaths "$GATEWAY_TREE"
      fi
      require_show_exact_set "$unit" BindPaths "$ROOT/gateway/data:$GATEWAY_DATA"
      require_gateway_render_lane "$unit"
      require_show_exact_set "$unit" InaccessiblePaths "-$GATEWAY_TREE/.claude" "-$GATEWAY_TREE/.codex" "-$GATEWAY_TREE/.ssh" "-$GATEWAY_TREE/.git" "-$GATEWAY_TREE/.pi-code-loop"
      if gateway_codeloop_enabled; then
        local home uid user_unit
        home="$(gateway_home)"; uid="$gateway_uid"
        user_unit="user@$uid.service"
        [ "$(loginctl show-user "$GATEWAY_USER" -p Linger --value)" = yes ] || die "gille-gateway lingering is disabled"
        gateway_user_bus_ready "$uid" || die "gille-gateway user-manager transport is absent"
        if [ "$require_user_manager_order" = 1 ]; then
          if [ "$require_gateway_session_bus" = 2 ]; then
            require_show_contains "$unit" Wants "$user_unit"
          else
            require_show_contains "$unit" Requires "$user_unit"
          fi
          require_show_contains "$unit" After "$user_unit"
          require_show_contains "$unit" ExecStartPre "/usr/bin/test -S /run/user/$uid/systemd/private"
          if [ "$require_gateway_session_bus" != 0 ]; then
            require_show_contains "$unit" ExecStartPre "/usr/bin/test -S /run/user/$uid/bus"
          fi
        fi
        [ -x "$home/.local/bin/pi" ] || die "dedicated Pi binary is absent"
        [ -f "$home/.pi-code-loop/models.json" ] || die "dedicated Pi models.json is absent"
        [ ! -e "$home/.pi-code-loop/auth.json" ] || die "dedicated Pi runtime must not hold auth.json"
        [ "$require_gateway_codeloop_config" = 0 ] || verify_gateway_codeloop_config
      fi
      wait_for_gateway_health "$unit"
      systemctl is-active --quiet gille-autonomy-tick.timer || die "isolated autonomy timer is not active"
      ;;
    cloudflared)
      if [ ! -d "$ETC/cloudflared" ]; then
        die "cloudflared secret directory was not moved"
      fi
      require_mode "$ETC/cloudflared" 750
      require_owner_group "$ETC/cloudflared" root "$TUNNEL_USER"
      [ "$(show_value "$unit" PrivateDevices)" = yes ] || die "$unit PrivateDevices is not enabled"
      require_show_exact_set "$unit" ReadOnlyPaths "$ETC/cloudflared"
      require_show_empty "$unit" ReadWritePaths
      require_show_empty "$unit" BindPaths
      require_show_empty "$unit" BindReadOnlyPaths
      find "$ETC/cloudflared" -type d ! -perm 0750 -print -quit | grep -q . && die "cloudflared directory mode drift"
      find "$ETC/cloudflared" -type f ! -perm 0640 -print -quit | grep -q . && die "cloudflared file mode drift"
      find "$ETC/cloudflared" \( ! -user root -o ! -group "$TUNNEL_USER" \) -print -quit | grep -q . && die "cloudflared ownership drift"
      [ ! -e "$TUNNEL_SOURCE" ] || die "cloudflared source directory remains in owner home"
      systemctl is-active --quiet "$unit" || die "$unit is not active"
      ;;
    llama-swap)
      require_mode "$ETC/llama-swap" 750
      require_owner_group "$ETC/llama-swap" root "$LLAMA_USER"
      if [ ! -f "$ETC/llama-swap/config.yaml" ]; then
        die "llama-swap config was not moved"
      fi
      require_mode "$ETC/llama-swap/config.yaml" 640
      require_owner_group "$ETC/llama-swap/config.yaml" root "$LLAMA_USER"
      require_mode "$ROOT/llama-swap" 750
      require_owner_group "$ROOT/llama-swap" "$LLAMA_USER" "$LLAMA_USER"
      [ "$(show_value "$unit" PrivateDevices)" = no ] || die "llama-swap PrivateDevices must remain disabled for reviewed GPU access"
      [ "$(show_value "$unit" DevicePolicy)" = closed ] || die "llama-swap DevicePolicy is not closed"
      [ "$(show_value "$unit" ProtectClock)" = yes ] || die "llama-swap ProtectClock is not enabled"
      require_llama_device_allow "$unit"
      # systemd canonicalizes `IPAddressDeny=any` to these universal CIDRs in
      # `systemctl show`; validate the effective representation, not source text.
      require_show_exact_set "$unit" IPAddressDeny 0.0.0.0/0 ::/0
      require_show_exact_set "$unit" IPAddressAllow 127.0.0.0/8 ::1/128
      require_show_exact_set "$unit" BindReadOnlyPaths "$LLAMA_TREE" "$LLAMA_MODELS" "$LLAMA_RUNTIME"
      require_show_exact_set "$unit" ReadWritePaths "$ROOT/llama-swap"
      require_show_empty "$unit" BindPaths
      [ ! -e "$LLAMA_TREE/config.yaml" ] || die "legacy llama-swap config remains in owner home"
      systemctl is-active --quiet "$unit" || die "$unit is not active"
      ss -ltn '( sport = :8091 )' | grep -Fq '127.0.0.1:8091' || die "llama-swap is not loopback-bound on :8091"
      ;;
  esac
  note "PASS: $service migration verification completed"
}

apply() {
  local service="$1" backup_root="$2" unit stamp backup dependent_state_file
  root_only; need useradd; need install; need systemctl; need curl; need ss; need grep; need sed; need sudo; need runuser; need mktemp; need mv; need chown; need chmod; need find; need readlink
  if [ "$service" = gateway ]; then need awk; need loginctl; need npm; need cp; need sha256sum; need ln; fi
  acquire_isolation_lock
  unit="$(unit_for "$service")"
  if [ "$(show_value "$unit" User)" = "$(user_for "$service")" ]; then
    verify "$service"
    note "NO-OP: $service is already isolated and verified"
    return 0
  fi
  preflight "$service"
  create_service_user "$(user_for "$service")" "$service"
  if [ "$service" = gateway ]; then
    require_gateway_manager_dropin_absent
    prepare_gateway_user_manager
    provision_gateway_codeloop_runtime
    provision_gateway_codeloop_toolchain
  fi
  unit="$(unit_for "$service")"; stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  if [ "$service" = gateway ]; then
    # A failed cross-filesystem `mv` can leave a partial copy. Require an atomic
    # rename before disabling the owner timer and beginning the transaction.
    install -d -m 0750 -o root -g "$(user_for "$service")" "$ROOT/gateway"
    require_atomic_move "$GATEWAY_DATA" "$ROOT/gateway"
  elif [ "$service" = cloudflared ]; then
    install -d -m 0755 -o root -g root "$ETC"
    require_atomic_move "$TUNNEL_SOURCE" "$ETC"
  else
    install -d -m 0750 -o root -g "$(user_for "$service")" "$ETC/llama-swap"
    require_atomic_move "$LLAMA_TREE/config.yaml" "$ETC/llama-swap"
  fi
  umask 077
  mkdir -p "$backup_root"
  backup="$(mktemp -d "$backup_root/$stamp-$service.XXXXXX")"
  APPLY_SERVICE="$service"
  APPLY_BACKUP="$backup"
  APPLY_BACKUP_REPORTED=0
  trap 'apply_exit_handler "$?"' EXIT
  backup_unit "$service" "$unit" "$backup"
  dependent_state_file="$backup/dependents.apply.state"
  capture_transaction_dependents "$service" "$dependent_state_file"
  if [ "$service" = gateway ]; then
    GATEWAY_APPLY_INFLIGHT=1
    disable_legacy_autonomy_timer
  fi
  case "$service" in
    gateway) migrate_gateway_state ;;
    cloudflared) migrate_tunnel_state ;;
    llama-swap) migrate_llama_state ;;
  esac
  # All reversible source/target conflicts must be ruled out before a new
  # drop-in can restart the service. This is also the transaction gate used by
  # the automatic gateway error handler.
  rollback_feasible "$service"
  install_dropin "$service"
  if [ "$service" = gateway ]; then
    systemctl restart "user@$(id -u "$GATEWAY_USER").service" || die "dedicated manager did not restart with its recovery policy"
  fi
  if ! systemctl restart "$unit"; then
    report_apply_backup "Restart failed; use rollback with --ack-rollback."
    exit 1
  fi
  [ "$service" != gateway ] || install_gateway_autonomy_timer
  restore_transaction_dependents "$service" "$dependent_state_file"
  if ! verify "$service" 0; then
    report_apply_backup "Verification failed; use rollback with --ack-rollback."
    exit 1
  fi
  printf 'service=%s\nunit=%s\nbackup=%s\nverified_at=%s\n' "$service" "$unit" "$backup" "$(date -u +%FT%TZ)" >"$backup/receipt"
  if [ "$service" = gateway ]; then
    # Future deploys use this durable root-owned identity marker, never timer
    # health, to decide whether they are allowed to touch legacy owner units.
    install -m 0600 -o root -g root /dev/stdin "$GATEWAY_ISOLATION_MARKER" <"$backup/receipt"
  fi
  GATEWAY_APPLY_INFLIGHT=0
  APPLY_BACKUP=""
  APPLY_SERVICE=""
  APPLY_BACKUP_REPORTED=0
  trap - EXIT
  note "APPLIED: $service. Backup/rollback evidence: $backup"
}

finish_pending_gateway_rollback() {
  local backup="$1" unit="$2" uid="$3" manager_recovered=1
  systemctl daemon-reload || die "could not reload restored legacy units"
  [ "$(show_value "$unit" User)" = magnus ] || die "rollback did not load the legacy magnus unit identity"
  if ! restart_gateway_user_manager_with_loaded_policy "$uid"; then
    manager_recovered=0
    note "Dedicated manager recovery is incomplete; restoring the legacy gateway and timer before reporting failure"
  fi
  systemctl restart "$unit" || die "legacy gateway did not restart after rollback"
  restore_legacy_autonomy_timer "$backup"
  [ "$(show_value "$unit" User)" = magnus ] || die "rollback did not restore the legacy magnus unit identity"
  systemctl is-active --quiet "$unit" || die "legacy unit did not recover after rollback"
  [ "$manager_recovered" = 1 ] || die "legacy gateway and timer recovered, but dedicated manager policy/transport did not; retry rollback from $backup"
  printf 'service=gateway\nbackup=%s\nrolled_back_at=%s\n' "$backup" "$(date -u +%FT%TZ)" >"$backup/rollback-receipt" \
    || die "could not record completed gateway rollback"
  rm -f -- "$backup/rollback-pending-manager" || die "could not clear pending gateway rollback marker"
  note "ROLLED BACK: gateway. The unused dedicated account/runtime is retained mode-restricted for forensic recovery; remove it only through a separate owner-approved cleanup."
}

rollback() {
  local service="$1" backup_root="$2" unit backup dropin dependent_state_file manager_dropin gateway_uid
  root_only; need systemctl; need install; need mv; need chown; need chmod; need find; need sed; need grep; need runuser
  acquire_isolation_lock
  unit="$(unit_for "$service")"
  if [ -f "$backup_root/unit.before.txt" ]; then
    backup="$backup_root"
  else
    backup="$(find "$backup_root" -maxdepth 1 -type d -name "*-$service.*" -print 2>/dev/null | sort | tail -n 1)"
  fi
  [ -n "$backup" ] || die "no recorded backup found for $service"
  [ -f "$backup/unit.before.txt" ] || die "backup is incomplete: $backup"
  # INFER-562: the render lane is reviewed only for the isolated identity; it must not survive
  # into a legacy gateway running as magnus.
  if [ "$service" = gateway ] && { [ -e "$GATEWAY_RENDER_DROPIN" ] || [ -L "$GATEWAY_RENDER_DROPIN" ]; }; then
    die "disable the krutrok render lane first (deploy/krutrok-render/install.sh gateway-lane off)"
  fi
  if [ -e "$backup/rollback-pending-manager" ] || [ -L "$backup/rollback-pending-manager" ]; then
    [ "$service" = gateway ] && [ -f "$backup/rollback-pending-manager" ] && [ ! -L "$backup/rollback-pending-manager" ] \
      || die "rollback pending marker is unsafe or belongs to another service"
    gateway_uid="$(id -u "$GATEWAY_USER")"
    [ -d "$GATEWAY_DATA" ] && [ -f "$GATEWAY_TREE/.env" ] \
      || die "pending rollback does not have intact legacy gateway state"
    [ ! -e "/etc/systemd/system/user@$gateway_uid.service.d/50-gille-gateway-recovery.conf" ] \
      || die "pending rollback still has a manager recovery drop-in"
    finish_pending_gateway_rollback "$backup" "$unit" "$gateway_uid"
    return 0
  fi
  if [ -f "$backup/rollback-receipt" ]; then
    [ "$(show_value "$unit" User)" = magnus ] || die "rollback receipt exists but legacy unit identity is not restored"
    systemctl is-active --quiet "$unit" || die "rollback receipt exists but legacy unit is not active"
    case "$service" in
      gateway)
        [ -d "$GATEWAY_DATA" ] && [ -f "$GATEWAY_TREE/.env" ] || die "rollback receipt exists but gateway legacy paths are absent"
        [ ! -e "$GATEWAY_ISOLATION_MARKER" ] && [ ! -e /etc/systemd/system/gille-autonomy-tick.service ] && [ ! -e /etc/systemd/system/gille-autonomy-tick.timer ] || die "rollback receipt exists but isolation artifacts remain"
        [ ! -e "/etc/systemd/system/user@$(id -u "$GATEWAY_USER").service.d/50-gille-gateway-recovery.conf" ] || die "rollback receipt exists but manager recovery drop-in remains"
        if systemctl is-active --quiet "user@$(id -u "$GATEWAY_USER").service"; then
          verify_manager_live_oom_policy "user@$(id -u "$GATEWAY_USER").service" \
            || die "rollback receipt exists but the manager still runs with a stale OOM policy"
        fi
        assert_legacy_autonomy_timer_state "$backup"
        ;;
      cloudflared) [ -d "$TUNNEL_SOURCE" ] || die "rollback receipt exists but cloudflared legacy path is absent" ;;
      llama-swap) [ -f "$LLAMA_TREE/config.yaml" ] || die "rollback receipt exists but llama legacy config is absent" ;;
    esac
    note "NO-OP: $service is already rolled back and verified"
    return 0
  fi
  rollback_feasible "$service"
  if [ "$service" = llama-swap ] && [ ! -f "$backup/receipt" ] && { [ -e "$backup/dependents.apply.state" ] || [ -L "$backup/dependents.apply.state" ]; }; then
    # An interrupted apply may already have stopped the gateway. Preserve the
    # original pre-apply intent rather than recapturing that outage as desired.
    dependent_state_file="$backup/dependents.apply.state"
    validate_transaction_dependents "$service" "$dependent_state_file"
  elif [ "$service" = llama-swap ] && { [ -e "$backup/dependents.rollback.state" ] || [ -L "$backup/dependents.rollback.state" ]; }; then
    # A retry continues the existing rollback transaction. Its first snapshot
    # remains authoritative if that attempt stopped the gateway before failing.
    dependent_state_file="$backup/dependents.rollback.state"
    validate_transaction_dependents "$service" "$dependent_state_file"
  else
    # Completed applies and legacy backups without dependency evidence begin a
    # new rollback transaction from the gateway state observed now.
    dependent_state_file="$backup/dependents.rollback.state"
    capture_transaction_dependents "$service" "$dependent_state_file"
  fi
  dropin="/etc/systemd/system/$unit.d/50-service-isolation.conf"
  if [ "$service" = gateway ]; then
    gateway_uid="$(id -u "$GATEWAY_USER")"
    manager_dropin="/etc/systemd/system/user@$gateway_uid.service.d/50-gille-gateway-recovery.conf"
    if [ -e "$manager_dropin" ] || [ -L "$manager_dropin" ]; then
      [ -f "$manager_dropin" ] && [ ! -L "$manager_dropin" ] || die "dedicated manager recovery drop-in is unsafe; refusing rollback"
      cmp -s <(render_gateway_manager_recovery) "$manager_dropin" || die "dedicated manager recovery drop-in differs from template; refusing rollback"
    fi
    if [ -e /etc/systemd/system/gille-autonomy-tick.timer ]; then
      systemctl disable --now gille-autonomy-tick.timer || die "could not stop isolated autonomy timer"
      ! systemctl is-active --quiet gille-autonomy-tick.timer || die "isolated autonomy timer stayed active"
      ! systemctl is-enabled --quiet gille-autonomy-tick.timer || die "isolated autonomy timer stayed enabled"
    fi
  fi
  systemctl stop "$unit" || die "could not stop $unit; refusing rollback mutation"
  ! systemctl is-active --quiet "$unit" || die "$unit stayed active; refusing rollback mutation"
  case "$service" in
    gateway)
      [ ! -d "$GATEWAY_DATA" ] || rmdir "$GATEWAY_DATA"
      mv "$ROOT/gateway/data" "$GATEWAY_DATA"
      chown -R magnus:magnus "$GATEWAY_DATA"
      local legacy_data_mode
      legacy_data_mode="$(cat "$backup/gateway-data.mode")"
      [[ "$legacy_data_mode" =~ ^[0-7]{3,4}$ ]] || die "backup has invalid gateway data mode"
      chmod "$legacy_data_mode" "$GATEWAY_DATA"
      install -m 0600 -o magnus -g magnus "$ETC/gateway/gateway.env" "$GATEWAY_TREE/.env"
      rm -f "$ETC/gateway/gateway.env"
      rm -f /etc/systemd/system/gille-autonomy-tick.service /etc/systemd/system/gille-autonomy-tick.timer
      rm -f "$GATEWAY_ISOLATION_MARKER"
      ;;
    cloudflared)
      # Restore the exact source-root spelling used by the legacy unit/config before restart.
      sed -i "s|$ETC/cloudflared|$TUNNEL_SOURCE|g" "$ETC/cloudflared/config.yml"
      mv "$ETC/cloudflared" "$TUNNEL_SOURCE"
      chown -R magnus:magnus "$TUNNEL_SOURCE"
      chmod 0700 "$TUNNEL_SOURCE"
      find "$TUNNEL_SOURCE" -type f -exec chmod 0600 {} +
      ;;
    llama-swap)
      mv "$ETC/llama-swap/config.yaml" "$LLAMA_TREE/config.yaml"
      chown magnus:magnus "$LLAMA_TREE/config.yaml"
      chmod 0644 "$LLAMA_TREE/config.yaml"
      ;;
  esac
  rm -f "$dropin"
  if [ "$service" = gateway ] && [ -e "$manager_dropin" ]; then
    rm -f -- "$manager_dropin"
    rmdir "/etc/systemd/system/user@$gateway_uid.service.d" 2>/dev/null || true
  fi
  rmdir "/etc/systemd/system/$unit.d" 2>/dev/null || true
  if [ "$service" = gateway ]; then
    : >"$backup/rollback-pending-manager" || die "could not record resumable gateway rollback"
    finish_pending_gateway_rollback "$backup" "$unit" "$gateway_uid"
    return 0
  fi
  systemctl daemon-reload
  systemctl restart "$unit"
  restore_transaction_dependents "$service" "$dependent_state_file"
  if [ "$service" = gateway ]; then
    restore_legacy_autonomy_timer "$backup"
  fi
  [ "$(show_value "$unit" User)" = magnus ] || die "rollback did not restore the legacy magnus unit identity"
  systemctl is-active --quiet "$unit" || die "legacy unit did not recover after rollback"
  printf 'service=%s\nbackup=%s\nrolled_back_at=%s\n' "$service" "$backup" "$(date -u +%FT%TZ)" >"$backup/rollback-receipt"
  note "ROLLED BACK: $service. The unused dedicated account/runtime is retained mode-restricted for forensic recovery; remove it only through a separate owner-approved cleanup."
}

toolchain_refresh_exit_handler() {
  local status="$1"
  if [ "$status" -ne 0 ] && [ -n "${REFRESH_BACKUP:-}" ]; then
    if ( restore_gateway_codeloop_toolchain_pointer ); then
      note "Toolchain refresh failed; prior pointer was restored." >&2
    else
      note "CRITICAL: toolchain refresh failed and prior pointer could not be verified." >&2
    fi
  fi
  if [ -n "${REFRESH_BACKUP:-}" ] && [ -d "$REFRESH_BACKUP" ]; then
    rm -rf -- "$REFRESH_BACKUP"
  fi
  REFRESH_TOOLCHAIN_CURRENT=""
  REFRESH_BACKUP=""
  trap - EXIT
  exit "$status"
}

refresh_codeloop_toolchain() {
  local service="$1" unit env_file backup prior_target current
  [ "$service" = gateway ] || die "refresh-codeloop-toolchain only applies to gateway"
  root_only
  need systemctl; need install; need mktemp; need mv; need rm; need chown; need chmod; need cp; need find; need sha256sum; need ln; need readlink; need runuser; need awk
  acquire_isolation_lock
  unit="$(unit_for "$service")"
  [ "$(show_value "$unit" User)" = "$GATEWAY_USER" ] || die "$unit is not already isolated; use apply instead"
  [ -f "$GATEWAY_ISOLATION_MARKER" ] && [ ! -L "$GATEWAY_ISOLATION_MARKER" ] || die "gateway isolation marker is absent or unsafe"
  env_file="$(gateway_env_file)"
  [ -f "$env_file" ] && [ ! -L "$env_file" ] && [ -r "$env_file" ] || die "gateway env file is absent or unreadable"
  if ! gateway_codeloop_enabled; then
    note "NO-OP: code_loop is disabled; toolchain refresh skipped"
    return 0
  fi
  current="$ROOT/gateway/node_modules"
  backup="$(mktemp -d)" || die "could not create temporary toolchain backup directory"
  if [ -L "$current" ]; then
    prior_target="$(readlink "$current")" || { rm -rf -- "$backup"; die "could not read prior code_loop toolchain pointer"; }
    if [[ ! "$prior_target" =~ ^$ROOT/gateway/code-loop-toolchain/versions/([a-f0-9]{64})/node_modules$ ]]; then
      rm -rf -- "$backup"
      die "prior code_loop toolchain pointer is not safely restorable"
    fi
    printf '%s\n' "$prior_target" >"$backup/toolchain-current.before" || { rm -rf -- "$backup"; die "could not record prior code_loop toolchain pointer"; }
  elif [ ! -e "$current" ]; then
    : >"$backup/toolchain-current.absent"
  else
    rm -rf -- "$backup"
    die "code_loop toolchain current pointer is unsafe"
  fi
  REFRESH_BACKUP="$backup"
  REFRESH_TOOLCHAIN_CURRENT="$current"
  trap 'toolchain_refresh_exit_handler "$?"' EXIT
  provision_gateway_codeloop_toolchain
  rm -rf -- "$backup"
  REFRESH_TOOLCHAIN_CURRENT=""
  REFRESH_BACKUP=""
  trap - EXIT
  note "REFRESHED: $service code_loop toolchain"
}

main() {
  [ "$#" -ge 1 ] || { usage; exit 2; }
  local command="$1"; shift
  case "$command" in
    -h|--help) usage; exit 0 ;;
  esac
  local service="" output_dir="." backup_dir="$ROOT/isolation-backups" ack_restart=0 ack_rollback=0
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --service) [ "$#" -ge 2 ] || die "--service needs a value"; service="$2"; shift 2 ;;
      --output-dir) [ "$#" -ge 2 ] || die "--output-dir needs a value"; output_dir="$2"; shift 2 ;;
      --backup-dir) [ "$#" -ge 2 ] || die "--backup-dir needs a value"; backup_dir="$2"; shift 2 ;;
      --ack-service-restart) ack_restart=1; shift ;;
      --ack-rollback) ack_rollback=1; shift ;;
      -h|--help) usage; exit 0 ;;
      *) die "unknown argument: $1" ;;
    esac
  done
  [ -n "$service" ] || die "exactly one service is required"
  unit_for "$service" >/dev/null
  case "$command" in
    render) render "$output_dir" "$service" ;;
    preflight) preflight "$service" ;;
    apply) [ "$ack_restart" = 1 ] || die "apply requires --ack-service-restart"; apply "$service" "$backup_dir" ;;
    verify) verify "$service" ;;
    rollback) [ "$ack_rollback" = 1 ] || die "rollback requires --ack-rollback"; rollback "$service" "$backup_dir" ;;
    refresh-isolation) [ "$ack_restart" = 1 ] || die "refresh-isolation requires --ack-service-restart"; refresh_isolation "$service" "$backup_dir" ;;
    refresh-autonomy) [ "$service" = gateway ] || die "refresh-autonomy only applies to gateway"; root_only; install_gateway_autonomy_timer ;;
    refresh-codeloop-toolchain) refresh_codeloop_toolchain "$service" ;;
    *) usage >&2; die "unknown command: $command" ;;
  esac
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
