#!/usr/bin/env bash
# Root-only disposable GitHub-hosted worker fixture; never an M5 installer.
set -Eeuo pipefail
ROOT=/run/gi-code-loop-recovery-fixture
USER_NAME=gi-code-loop-ci
TEST_UID=62056
SLICE=girecovery.slice
GATEWAY=gi-recovery-gateway.service
CANARY=gi-recovery-canary.service
DRIVER=gi-recovery-driver.service
MANAGER=user@62056.service
RUNTIME=user-runtime-dir@62056.service
SCRIPT_DIR=$(cd -- "$(dirname -- "$0")" && pwd)
SOURCE=$(cd -- "$SCRIPT_DIR/../.." && pwd)
NODE=$(command -v node)
die() { echo "native-recovery: $*" >&2; exit 1; }
require_unused_slice() {
  local load fragment dropins active transient
  load=$(systemctl show "$SLICE" -p LoadState --value) || die "cannot inspect fixture slice load state"
  fragment=$(systemctl show "$SLICE" -p FragmentPath --value) || die "cannot inspect fixture slice configuration"
  dropins=$(systemctl show "$SLICE" -p DropInPaths --value) || die "cannot inspect fixture slice drop-ins"
  active=$(systemctl show "$SLICE" -p ActiveState --value) || die "cannot inspect fixture slice activity"
  transient=$(systemctl show "$SLICE" -p Transient --value) || die "cannot inspect fixture slice ownership"
  # systemd may load an inactive slice without a unit file. That implicit object
  # is safe only when it has no configuration, cgroup or existing runtime work.
  [[ "$load" = loaded || "$load" = not-found ]] || die "fixture slice load state is unsafe"
  [[ -z "$fragment" && -z "$dropins" && "$active" = inactive && "$transient" = no ]] || die "fixture slice already configured or active"
  [[ ! -e /sys/fs/cgroup/girecovery.slice ]] || die "fixture slice cgroup already exists"
  for directory in /etc/systemd/system /run/systemd/system /usr/local/lib/systemd/system /usr/lib/systemd/system /lib/systemd/system; do
    [[ ! -e "$directory/$SLICE" && ! -L "$directory/$SLICE" && ! -e "$directory/$SLICE.d" && ! -L "$directory/$SLICE.d" ]] || die "fixture slice files already exist"
  done
}
require_host() {
  [[ "$EUID" = 0 ]] || die "only root on a disposable GitHub-hosted worker is authorized"
  [[ "$GITHUB_ACTIONS" = true && "$RUNNER_ENVIRONMENT" = github-hosted ]] || die "only disposable GitHub-hosted workers are authorized"
  [[ "$(cat /proc/1/comm)" = systemd ]] || die "systemd PID1 required"
  [[ "$(stat -fc %T /sys/fs/cgroup)" = cgroup2fs ]] || die "cgroup v2 required"
}
require_host
OUTPUT=$1
[[ "$OUTPUT" = "$RUNNER_TEMP"/code-loop-recovery-evidence ]] || die "unexpected evidence path"
mkdir -p -- "$OUTPUT"
[[ ! -e "$ROOT" ]] || die "fixture tree already exists"
[[ ! -e /etc/gille-inference && ! -L /etc/gille-inference ]] || die "application mount target already exists"
! getent passwd "$USER_NAME" >/dev/null || die "fixture account already exists"
! getent passwd "$TEST_UID" >/dev/null || die "fixture UID already exists"
! getent group "$USER_NAME" >/dev/null || die "fixture group already exists"
require_unused_slice
for item in "$GATEWAY" "$CANARY" "$DRIVER" "$MANAGER" "$RUNTIME"; do
  [[ "$(systemctl show "$item" -p LoadState --value)" = not-found || "$item" = "$MANAGER" || "$item" = "$RUNTIME" ]] || die "named fixture unit already exists: $item"
done
[[ "$(systemctl show "$MANAGER" -p ActiveState --value)" = inactive ]] || die "fixture manager active"
[[ "$(systemctl show "$RUNTIME" -p ActiveState --value)" = inactive ]] || die "fixture runtime active"
[[ ! -e /run/user/62056 && ! -e /var/lib/systemd/linger/"$USER_NAME" ]] || die "fixture runtime identity exists"
[[ ! -e /etc/systemd/system/"$MANAGER".d && ! -e /etc/systemd/system/"$RUNTIME".d ]] || die "fixture drop-ins already exist"
for cmd in node systemd-run pasta bwrap git python3; do command -v "$cmd" >/dev/null || die "missing native prerequisite: $cmd"; done
CREATED_ACCOUNT=0
CREATED_TREE=0
CREATED_UNITS=0
CREATED_LINGER=0
CREATED_ETC_TARGET=0
# Runs even after an unrelated cleanup failure, so that failure does not also leave the
# mount behind. The caller must first prove the fixture's units stopped: a survivor with a
# private mount namespace would not make this unmount fail as busy.
release_tree() {
  local failed=0 mount_state=0 mounted unexpected
  # Ask the kernel instead of a flag: a signal can arrive between mount and a flag.
  # mountpoint exits 0 for a mount and 32 for a plain directory; anything else is unknown.
  mountpoint -q -- "$ROOT" || mount_state=$?
  case "$mount_state" in
    0)
      # CREATED_TREE covers the directory, not what is mounted on it. Stacked mounts list
      # more than one line here and are refused too.
      mounted=$(findmnt -rn -o SOURCE,FSTYPE --mountpoint "$ROOT") ||
        { echo "native-recovery: cannot identify the fixture mount" >&2; return 1; }
      [[ "$mounted" = 'gi-code-loop-recovery-fixture tmpfs' ]] ||
        { echo "native-recovery: the fixture tree carries an unexpected mount" >&2; return 1; }
      # Everything the fixture wrote leaves with its mount. Only root can add names at
      # the top of the tree, and the declared ones are fixed; report any other name and
      # fail. The contents of the declared directories are not inspected. Names end in '/',
      # which no name contains, because $(...) would drop a name made only of newlines.
      if unexpected=$(find "$ROOT" -mindepth 1 -maxdepth 1 ! -name source ! -name bin \
        ! -name home ! -name gate ! -name acceptance.json -printf '%f/'); then
        [[ -z "$unexpected" ]] || { printf 'native-recovery: unexpected fixture tree entry: %q\n' "$unexpected" >&2; failed=1; }
      else
        echo "native-recovery: cannot list the fixture tree" >&2; failed=1
      fi
      umount -- "$ROOT" || return 1
      ;;
    32) ;;
    *) echo "native-recovery: cannot determine the fixture mount state" >&2; return 1 ;;
  esac
  # Removes only the empty directory this fixture created; anything beneath the mount
  # point fails restoration instead of being deleted.
  rmdir -- "$ROOT" || failed=1
  return "$failed"
}
cleanup() {
  local status=$? cleanup_failed=0 units_stopped=1
  trap - EXIT TERM INT
  set +e
  if ((CREATED_UNITS)); then
    systemctl stop "$GATEWAY" "$MANAGER" "$CANARY" "$RUNTIME" "$SLICE" >/dev/null 2>&1 || units_stopped=0
    for unit in "$GATEWAY" "$MANAGER" "$CANARY" "$RUNTIME"; do
      [[ "$(systemctl show "$unit" -p MainPID --value)" = 0 && "$(systemctl show "$unit" -p ControlPID --value)" = 0 ]] || units_stopped=0
    done
    if [[ -e /sys/fs/cgroup/girecovery.slice/cgroup.events ]]; then
      grep -qx 'populated 0' /sys/fs/cgroup/girecovery.slice/cgroup.events || units_stopped=0
    fi
    ((units_stopped)) || cleanup_failed=1
  fi
  if ((CREATED_TREE)); then
    # Only these explicitly sanitized receipts cross from the private fixture to
    # the CI artifact directory. Never export home/client.json or fixture keys.
    [[ ! -f "$ROOT/acceptance.json" ]] || install -m 0644 -- "$ROOT/acceptance.json" "$OUTPUT/acceptance.json" || cleanup_failed=1
    [[ ! -f "$ROOT/home/backend-count.json" ]] || install -m 0644 -- "$ROOT/home/backend-count.json" "$OUTPUT/backend-count.json" || cleanup_failed=1
    journalctl --no-pager -u "$GATEWAY" -n 100 > "$OUTPUT/gateway.log" 2>&1
    journalctl --no-pager -u "$MANAGER" -n 80 > "$OUTPUT/manager.log" 2>&1
    chmod 0644 "$OUTPUT/gateway.log" "$OUTPUT/manager.log" || cleanup_failed=1
  fi
  if ((CREATED_LINGER)); then loginctl disable-linger "$USER_NAME" || cleanup_failed=1; fi
  if ((CREATED_ETC_TARGET)) && ((cleanup_failed==0)); then
    # Remove only the empty mount target created by this fixture; unexpected files
    # cause failed restoration instead of deleting their contents.
    rmdir /etc/gille-inference || cleanup_failed=1
  fi
  if ((CREATED_UNITS)) && ((cleanup_failed==0)); then
    rm -f -- /etc/systemd/system/"$SLICE" /etc/systemd/system/"$GATEWAY" /etc/systemd/system/"$CANARY"
    rm -rf -- /etc/systemd/system/"$MANAGER".d /etc/systemd/system/"$RUNTIME".d
    systemctl daemon-reload || cleanup_failed=1
  fi
  if ((CREATED_ACCOUNT)) && ((cleanup_failed==0)); then
    userdel "$USER_NAME" || cleanup_failed=1
    if getent group "$USER_NAME" >/dev/null; then groupdel "$USER_NAME" || cleanup_failed=1; fi
  fi
  if ((CREATED_TREE)) && ((units_stopped)); then release_tree || cleanup_failed=1; fi
  printf '{"cleanup_complete":%s}\n' "$([[ "$cleanup_failed" = 0 ]] && echo true || echo false)" > "$OUTPUT/cleanup.json"
  chmod 0644 "$OUTPUT/cleanup.json" || cleanup_failed=1
  ((cleanup_failed==0)) || status=1
  exit "$status"
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
mkdir -m 0755 "$ROOT"
CREATED_TREE=1
# Hosted VMs disagree on whether /run allows execution. This tree holds the restart
# gate, the synthetic Pi, esbuild and the native SQLite addon, all of which must run or
# be mapped executable. The fixture owns the mount they run from instead of inheriting
# that host policy; 1 GiB bounds the source archive, node_modules and job state. /run
# itself is left as the host mounted it.
mount -t tmpfs -o nosuid,nodev,mode=0755,size=1g gi-code-loop-recovery-fixture "$ROOT"
mkdir "$ROOT"/{source,bin,home,gate}
chmod 755 "$ROOT" "$ROOT/bin" "$ROOT/source"
# The unchanged cage masks this canonical application directory after binding
# /etc read-only. bwrap cannot create a missing target below a read-only mount.
mkdir -m 0755 /etc/gille-inference
CREATED_ETC_TARGET=1
git -C "$SOURCE" archive HEAD | tar -x -C "$ROOT/source"
cp -a "$SOURCE/node_modules" "$ROOT/source/node_modules"
useradd --system --uid "$TEST_UID" --user-group --no-create-home --home-dir "$ROOT/home" --shell /usr/sbin/nologin "$USER_NAME"
CREATED_ACCOUNT=1
chown "$USER_NAME:$USER_NAME" "$ROOT/home" "$ROOT/gate"
chmod 700 "$ROOT/home" "$ROOT/gate"
mkdir "$ROOT/home/pi"
printf '{}\n' > "$ROOT/home/pi/models.json"
printf 'synthetic fixture marker, never a production secret\n' > "$ROOT/home/synthetic-secret-marker.txt"
touch "$ROOT/gate/release"
chown -R "$USER_NAME:$USER_NAME" "$ROOT/home" "$ROOT/gate"
cat > "$ROOT/bin/synthetic-pi" <<'PI'
#!/bin/sh
set -eu
printf 'synthetic cage recovery passed\n' > "$HOME/result.txt"
printf '%s\n' \
  '{"type":"turn_start"}' \
  '{"type":"tool_execution_start","toolCallId":"fixture-write","toolName":"write","args":{"path":"result.txt","content":"synthetic cage recovery passed\n"}}' \
  '{"type":"tool_execution_end","toolCallId":"fixture-write","toolName":"write","isError":false,"result":{"content":[{"type":"text","text":"synthetic write completed"}]}}' \
  '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Synthetic cage recovery completed."}]}}' \
  '{"type":"turn_end","message":{"role":"assistant","content":[],"usage":{"input":0,"output":0},"stopReason":"stop"}}'
PI
cat > "$ROOT/bin/restart-gate" <<'GATE'
#!/usr/bin/python3
import pathlib,time
root=pathlib.Path("/run/gi-code-loop-recovery-fixture/gate")
if not (root/"release").exists():
    (root/"entered").write_text("automatic restart awaiting test release\n")
    deadline=time.monotonic()+30
    while not (root/"release").exists():
        if time.monotonic()>=deadline: raise SystemExit("bounded fixture restart gate expired")
        time.sleep(0.05)
GATE
chmod 755 "$ROOT/bin/"*
CREATED_UNITS=1
cat > /etc/systemd/system/"$SLICE" <<'SLICE'
[Slice]
MemoryMax=2G
MemorySwapMax=0
CPUQuota=200%
TasksMax=128
SLICE
mkdir /etc/systemd/system/"$MANAGER".d /etc/systemd/system/"$RUNTIME".d
( source "$ROOT/source/scripts/service-isolation.sh"; render_gateway_manager_recovery ) > /etc/systemd/system/"$MANAGER".d/50-recovery.conf
cat > /etc/systemd/system/"$MANAGER".d/60-fixture.conf <<EOF
[Unit]
StartLimitIntervalSec=300
StartLimitBurst=2
[Service]
Slice=$SLICE
ExecStartPre=$ROOT/bin/restart-gate
EOF
printf '[Service]\nSlice=%s\n' "$SLICE" > /etc/systemd/system/"$RUNTIME".d/60-fixture.conf
cat > /etc/systemd/system/"$GATEWAY" <<EOF
[Unit]
Wants=$MANAGER
After=$MANAGER
[Service]
User=$USER_NAME
Group=$USER_NAME
Slice=$SLICE
WorkingDirectory=$ROOT/home
ExecStart=/usr/bin/env -i PATH=$(dirname "$NODE"):/usr/sbin:/usr/bin:/sbin:/bin HOME=$ROOT/home RECOVERY_FIXTURE_ROOT=$ROOT $NODE --import $ROOT/source/node_modules/tsx/dist/loader.mjs $ROOT/source/tests/fixtures/code-loop-recovery-gateway.ts
RuntimeMaxSec=300
TimeoutStopSec=10
KillMode=control-group
ReadWritePaths=$ROOT/home
BindReadOnlyPaths=/run/user/$TEST_UID
PrivateDevices=true
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
EOF
( source "$ROOT/source/scripts/service-isolation.sh"; render_common ) >> /etc/systemd/system/"$GATEWAY"
cat > /etc/systemd/system/"$CANARY" <<EOF
[Service]
Slice=$SLICE
ExecStart=/usr/bin/sleep 300
RuntimeMaxSec=300
NoNewPrivileges=true
EOF
CREATED_UNITS=1
systemctl daemon-reload
loginctl enable-linger "$USER_NAME"
CREATED_LINGER=1
systemctl start "$SLICE" "$MANAGER" "$CANARY" "$GATEWAY"
systemd-run --quiet --wait --pipe --collect --unit="$DRIVER" --slice="$SLICE" \
  -p RuntimeMaxSec=180 -p TimeoutStopSec=10 -p KillMode=control-group \
  /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin \
  "$NODE" "$ROOT/source/tests/fixtures/code-loop-recovery-driver.mjs" "$TEST_UID"
systemctl stop "$GATEWAY"
"$NODE" -e 'const fs=require("fs");const p="/run/gi-code-loop-recovery-fixture/home/backend-count.json";if(JSON.parse(fs.readFileSync(p)).inferenceRequests!==0)throw Error("fixture attempted inference");'
