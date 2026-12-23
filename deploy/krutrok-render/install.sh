#!/bin/bash
# Sandboxed render runner for krutrok on the M5 (INFER-562, step 1: CPU). Runbook:
# docs/krutrok-on-m5.md. Run as root from a checkout of an accepted commit:
#
#   sudo bash deploy/krutrok-render/install.sh toolchain   # download and verify the pinned tools
#   sudo KRUTROK_REPO_URL=... bash deploy/krutrok-render/install.sh install
#   sudo bash deploy/krutrok-render/install.sh verify      # re-run the sandbox self-test
#   sudo bash deploy/krutrok-render/install.sh remove      # stop and remove everything it added
#   sudo bash deploy/krutrok-render/install.sh gateway-lane on|off   # let the gateway (step 2)
#                                  submit jobs and read results, or take that away again
#   sudo bash deploy/krutrok-render/install.sh gpu-probe   # INFER-633: in an open art session
#                                  window, prove the GPU sandbox (render node only, RADV renders)
#
# What runs where:
#   krutrok-render-dispatch.path   starts the dispatcher (root) within a second of a job spec
#                                  arriving in /var/lib/krutrok-render/incoming
#   krutrok-render-dispatch        validates the spec, then starts each piece of work as a
#                                  transient unit in m5jobs-krrender.slice, under a slot of
#                                  the M5 job queue (m5-jobd lease `krrender`, INFER-604);
#                                  writes status, log and the result tar (see dispatch.sh)
#   krutrok-mirror (system user)   keeps a mirror of the krutrok repo; internet only
#   krutrok-job (system user)      runs the job: no network, no devices (no GPU), no home
#                                  directories, read-only system, only its cache writable
#   krutrok-render (group)         may submit jobs and read results; never has members in
#                                  /etc/group. `gateway-lane on` gives it to home-gateway.service
#                                  only, as a supplementary group in a reviewed drop-in, together
#                                  with write access to the queue directory alone
#   /opt/krutrok-render            root-owned toolchain: Godot 4.7.2 with export templates,
#                                  CPython 3.13 with bpy 5.3.1, numpy, scipy, Pillow (pinned hashes)
# GPU (INFER-633), off unless the owner installs with GPU=probe (only `gpu-probe` may use it) or
# GPU=on (jobs that ask for it get the render node in an open art session window while the GPU
# is free of production; gpu-guard.py watches them). Docs: "GPU rendering" in the runbook.
# Nothing here touches the models, the krutrok account or Claude settings. Only
# `gateway-lane on|off` touches the gateway, and only through its own drop-in (no restart).
#
# KRUTROK_RENDER_PREFIX relocates every installed path; it exists only for the regression test.
set -euo pipefail
export LC_ALL=C
umask 022
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
P=${KRUTROK_RENDER_PREFIX:-}
JOB_USER=krutrok-job MIRROR_USER=krutrok-mirror GROUP=krutrok-render
ETC=$P/etc/krutrok-render
LIB=$P/usr/local/lib/krutrok-render
DISPATCH=$P/usr/local/sbin/krutrok-render-dispatch
CLIENT=$P/usr/local/bin/krutrok-render
STATE=$P/var/lib/krutrok-render
OPT=$P/opt/krutrok-render
UNIT_DIR=$P/etc/systemd/system
GATEWAY_DROPIN=$UNIT_DIR/home-gateway.service.d/70-krutrok-render.conf
# The dash nests it: m5jobs-krrender.slice lives below m5jobs.slice, the M5 job queue's shared
# memory ceiling (INFER-604), and its units are vouched for by the queue's `krrender` lease.
# (Never krutrok*.slice: krutrok.slice holds interactive sessions and the krutrok-egress watchdog
# stops it.) Releases before INFER-604 PR 3b used krrender.slice, outside the queue.
SLICE=m5jobs-krrender.slice
LEGACY_SLICE=krrender.slice
# The installer's self-test has no lease: its units run in a small slice of their own.
SELFTEST_SLICE=krselftest.slice
UNITS=(krutrok-render-dispatch.path krutrok-render-dispatch.service "$SLICE" "$SELFTEST_SLICE" "$LEGACY_SLICE")
# The M5 job queue: its client and the lease the running daemon must grant this dispatcher.
JOBS_CLIENT=$P/usr/local/bin/m5-job
LEASE_NAME=krrender
TEMPLATES_NAME=4.7.2.stable
# Limits; the owner may override any of them in the environment at install.
# An upgrade keeps the installed MEMORY_MAX (the owner lowered it to 4G on the M5) unless the
# environment sets one.
# (Validated by check_memory_max in install only; remove and gateway-lane never need it.)
if [ -z "${MEMORY_MAX:-}" ] && [ -f "$ETC/render.conf" ]; then
  MEMORY_MAX=$(sed -n 's/^MEMORY_MAX=//p' "$ETC/render.conf" | tail -n1)
fi
MEMORY_MAX=${MEMORY_MAX:-8G}                      # per job step, no swap
# A running job is stopped below this MemAvailable. Admission is the job queue's lease; this
# floor stays at 16 GiB because the gateway only accounts for job memory (and publishes its
# cold starts to the queue) with HOMESERVER_HOST_MEMORY_JOB_ENFORCE=on, which the runner cannot
# check. Lower it only once that is on for good.
MEMORY_RESERVE_KB=${MEMORY_RESERVE_KB:-16777216}  # 16 GiB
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
ADMISSION_WAIT=${ADMISSION_WAIT:-600}            # wait for free disk before a job is rejected
LEASE_WAIT=${LEASE_WAIT:-21600}                  # wait for a job-queue slot before a job is rejected (6 h)
INODE_RESERVE=${INODE_RESERVE:-1000000}
TMP_MAX=${TMP_MAX:-2G}                           # private /tmp per job unit (RAM, counted in its memory limit)
CACHE_MAX_KB=${CACHE_MAX_KB:-20971520}           # all caches together (20 GiB)
# Host paths no job or mirror unit may see (in addition to /home, /root, /var and /run).
HIDE='-/mnt -/media -/srv -/boot -/opt/llama.cpp -/dev/hugepages -/dev/mqueue -/etc/ssh -/etc/systemd -/etc/gille-inference -/etc/claude-code -/etc/claude-op -/etc/krutrok-egress -/etc/sudoers.d -/etc/tailscale'
# The mirror may reach the internet only: every IPv4 route except the default must lie in here.
# The mirror resolves names through public resolvers, so it needs no exception for loopback (the
# systemd-resolved stub at 127.0.0.53 would also reach every service listening on 0.0.0.0).
MIRROR_DNS=${MIRROR_DNS:-1.1.1.1 9.9.9.9}
# Use literal prefixes. The systemd-run property parser on M5 rejects address aliases.
BLOCKED_V4='127.0.0.0/8 169.254.0.0/16 224.0.0.0/4 10.0.0.0/8 100.64.0.0/10 172.16.0.0/12 192.168.0.0/16'
GATEWAY_PORT=${GATEWAY_PORT:-8080}
BACKEND_PORT=${BACKEND_PORT:-8091}
# GitHub's published SSH host key (https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/githubs-ssh-key-fingerprints).
GITHUB_HOSTKEY='github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl'
REPO_RE='^(https://github\.com/|git@github\.com:)[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'
# GPU (INFER-633). An upgrade keeps the installed GPU settings unless the environment sets them.
for v in GPU GPU_NODE GPU_LEASE_DIR GPU_JOB_MAX GPU_MIN_LEFT GPU_JOB_MAX_MIB GPU_FOREIGN_MAX_MIB GPU_IDLE_MAX_MIB \
         GPU_WINDOW_MAX_MIN GPU_WINDOWS_PER_DAY GPU_HOURS GPU_TZ GPU_GATEWAY_HEALTH; do
  if [ -z "${!v:-}" ] && [ -f "$ETC/render.conf" ]; then
    printf -v "$v" '%s' "$(sed -n "s/^$v=//p" "$ETC/render.conf" | tail -n1)"
  fi
done
GPU=${GPU:-off}                                  # off | probe | on
GPU_NODE=${GPU_NODE:-/dev/dri/renderD128}
# The gateway's durable GPU lease (gpu-lease.ts, HOMESERVER_GPU_LEASE_DIR): a GPU job never runs
# while anyone holds or waits for it.
GPU_LEASE_DIR=${GPU_LEASE_DIR:-/var/lib/gille-inference/gateway/data/gpu-leases}
GPU_WINDOW=$P/run/krutrok-render/gpu-window
# The kernel lock shared with the gateway's lease holders (gpu-lease.ts KRUTROK_GPU_LOCK_FILE): a
# fixed path whose every directory is root-owned, so nobody but root can move it.
GPU_LOCK_DIR=$P/var/lib/krutrok-render-gpu
GPU_LOCK_FILE=$GPU_LOCK_DIR/gpu.flock
GPU_JOB_MAX=${GPU_JOB_MAX:-300}                  # seconds a GPU job may run
GPU_MIN_LEFT=${GPU_MIN_LEFT:-60}                 # a job starts on the GPU only with this much window left
GPU_JOB_MAX_MIB=${GPU_JOB_MAX_MIB:-8192}         # GPU memory one job may hold (gpu-guard.py kills above)
GPU_FOREIGN_MAX_MIB=${GPU_FOREIGN_MAX_MIB:-256}  # GPU memory other clients may hold (more = production)
GPU_IDLE_MAX_MIB=${GPU_IDLE_MAX_MIB:-2048}       # the driver's counters' ceiling for a free GPU
GPU_WINDOW_MAX_MIN=${GPU_WINDOW_MAX_MIN:-60}
GPU_WINDOWS_PER_DAY=${GPU_WINDOWS_PER_DAY:-3}
GPU_HOURS=${GPU_HOURS:-7-22}                     # owner's local time (GPU_TZ), from-to (to excluded)
GPU_TZ=${GPU_TZ:-Europe/Stockholm}               # the owner's time zone (the host may run on UTC)
GPU_GATEWAY_HEALTH=${GPU_GATEWAY_HEALTH:-}       # the gateway's /healthz (it reports its GPU lease)
GPU_PDEV=""
# Every GPU setting goes into render.conf unquoted (the dispatcher sources it), in every mode.
for v in GPU GPU_NODE GPU_LEASE_DIR GPU_JOB_MAX GPU_MIN_LEFT GPU_JOB_MAX_MIB GPU_FOREIGN_MAX_MIB GPU_IDLE_MAX_MIB \
         GPU_WINDOW_MAX_MIN GPU_WINDOWS_PER_DAY GPU_HOURS GPU_TZ GPU_GATEWAY_HEALTH; do
  [[ ${!v} =~ ^[A-Za-z0-9._/:-]*$ ]] || { echo "ABORT: $v holds characters render.conf cannot carry" >&2; exit 1; }
done
cmd=${1:-}

die() { echo "ABORT: $*" >&2; exit 1; }

lease_gib() {  # the job-queue slot one job takes: MEMORY_MAX (rounded up to whole GiB) + 4 GiB
  local b
  b=$(numfmt --from=iec "$MEMORY_MAX") || die "MEMORY_MAX is not a size"
  echo $(((b + 1073741823) / 1073741824 + 4))
}
check_memory_max() {  # before anything uses it in a subshell, where die would not stop install
  [ -n "$MEMORY_MAX" ] && numfmt --from=iec "$MEMORY_MAX" >/dev/null 2>&1 \
    || die "MEMORY_MAX ($MEMORY_MAX, from the environment or the installed render.conf) is not a size; set it explicitly"
}

# The runner admits jobs only through the M5 job queue (INFER-604): it must be installed and
# running, and its policy must grant this dispatcher a `krrender` lease big enough for one job.
check_job_queue() {  # $1: the lease size in GiB the dispatcher will ask for
  local want=$1 out
  [[ $want =~ ^[0-9]+$ ]] || die "bad lease size"
  [ -f "$JOBS_CLIENT" ] && [ ! -L "$JOBS_CLIENT" ] && [ "$(stat -c %u "$JOBS_CLIENT")" = 0 ] \
    || die "the M5 job queue is not installed ($JOBS_CLIENT); install deploy/m5-jobs first (docs/m5-jobs.md)"
  systemctl is-active --quiet m5-jobd.service || die "m5-jobd.service is not running"
  # Validate against the running daemon's loaded lease table and required features (INFER-622),
  # never the on-disk policy file alone (m5-jobd loads policy.json at start).
  out=$("$JOBS_CLIENT" queue --json 2>/dev/null) \
    || die "the running m5-jobd did not answer queue --json; install or start deploy/m5-jobs from this release first"
  printf '%s' "$out" | /usr/bin/python3 -I -c '
import json, sys
name, unit, want = sys.argv[1], sys.argv[2], int(sys.argv[3])
d = json.load(sys.stdin)
features = d.get("features") or []
if d.get("ok") is not True or "lease-holder-kept" not in features or "queue-leases" not in features:
    sys.exit(1)
leases = d.get("leases")
if not isinstance(leases, dict):
    sys.exit(1)
lease = leases.get(name)
ok = (
    isinstance(lease, dict)
    and lease.get("unit") == unit
    and not isinstance(lease.get("max_mem_gib"), bool)
    and isinstance(lease.get("max_mem_gib"), (int, float))
    and lease["max_mem_gib"] >= want
    and not isinstance(lease.get("max_runtime_s"), bool)
    and isinstance(lease.get("max_runtime_s"), (int, float))
    and lease["max_runtime_s"] >= 3 * 3600
)
sys.exit(0 if ok else 1)
' "$LEASE_NAME" krutrok-render-dispatch.service "$want" \
    || die "the running m5-jobd lacks lease-holder-kept/queue-leases or grants no '$LEASE_NAME' lease of $want GiB (>= 3h) to krutrok-render-dispatch.service (install/restart deploy/m5-jobs after policy edits)"
}

# verify re-checks an installation; it must not reopen admission for an older runner that still
# admits jobs on its own outside the job queue.
check_installed_release() {
  local f
  for f in dispatch.sh:"$DISPATCH" job.py:"$LIB/job.py" sandbox.sh:"$LIB/sandbox.sh" mirror.sh:"$LIB/mirror.sh" step.py:"$LIB/step.py" gpu-guard.py:"$LIB/gpu-guard.py" gpu-gate.py:"$LIB/gpu-gate.py" gpu-residue.py:"$LIB/gpu-residue.py"; do
    cmp -s "$HERE/${f%%:*}" "${f#*:}" || die "the installed ${f%%:*} is not this checkout's; run install from it"
  done
  grep -qx "SLICE=$SLICE" "$ETC/render.conf" 2>/dev/null && grep -qx "LEASE_NAME=$LEASE_NAME" "$ETC/render.conf" \
    || die "the installed runner predates the job queue; run install from this checkout"
  [ -f "$UNIT_DIR/$SLICE" ] && [ ! -e "$UNIT_DIR/$LEGACY_SLICE" ] \
    || die "the installed slices predate the job queue; run install from this checkout"
}

# put_file MODE DEST: write stdin to DEST (root-owned) through a temporary on the same filesystem and
# rename it into place. Not `install ... /dev/stdin`: the uutils install on Ubuntu 26.04 fails with
# "No such file or directory" when stdin is a Bash here-document or here-string (it re-opens the
# already-unlinked temporary), and GNU install cannot portably copy it either.
put_file() {
  local tmp
  tmp=$(mktemp "$2.XXXXXX") || die "could not create a temporary for $2"
  if ! cat >"$tmp" || ! chmod "$1" "$tmp" || ! mv -fT -- "$tmp" "$2"; then
    rm -f -- "$tmp"
    die "could not write $2"
  fi
}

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

check_routes() {  # routes must be denied or use a verified internet path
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

gpu_extra_gib() {  # the GPU memory budget a GPU job adds to its job-queue lease (whole GiB)
  echo $(((10#$GPU_JOB_MAX_MIB + 1023) / 1024))  # base 10, as gpu-guard.py reads it
}

gateway_lease_check() {  # the running gateway's own report on its GPU lease (GET /healthz)
  # The live process reports whether it honours lock fences, the device:inode of the lease
  # directory it resolved (no path) and whether it can write there in its own sandbox; this checks
  # that against GPU_LEASE_DIR. No gateway file or environment is read.
  local body
  body=$(curl -fsS --max-time 5 --proto '=http' "$GPU_GATEWAY_HEALTH") \
    || die "cannot reach the gateway's health endpoint ($GPU_GATEWAY_HEALTH)"
  python3 -I -c '
import json, os, sys
h = json.loads(sys.argv[1]).get("gpuLease") or {}
st = os.stat(sys.argv[2])
lk = os.lstat(sys.argv[3])
if h.get("flock") != 3:
    sys.exit("the running gateway predates this GPU kernel lock (INFER-633); deploy it first")
if h.get("dirId") != f"{st.st_dev}:{st.st_ino}":
    sys.exit("GPU_LEASE_DIR is not the lease directory the running gateway uses (HOMESERVER_GPU_LEASE_DIR)")
if h.get("writable") is not True:
    sys.exit("the running gateway cannot list, create and remove entries in its GPU lease directory")
if h.get("flockId") != f"{lk.st_dev}:{lk.st_ino}":
    sys.exit("the running gateway does not see " + sys.argv[3] + " (its sandbox must be able to read it)")
' "$body" "$GPU_LEASE_DIR" "$GPU_LOCK_FILE" || die "the gateway's GPU lease does not match (see above)"
}

check_gpu() {  # sets GPU_PDEV; only the configured render node of one AMD GPU, opened by group render
  case $GPU in
    off) return 0 ;;
    probe|on) ;;
    *) die "GPU must be off, probe or on" ;;
  esac
  local name dev major n
  for n in "$GPU_JOB_MAX" "$GPU_MIN_LEFT" "$GPU_JOB_MAX_MIB" "$GPU_FOREIGN_MAX_MIB" "$GPU_IDLE_MAX_MIB" \
           "$GPU_WINDOW_MAX_MIN" "$GPU_WINDOWS_PER_DAY"; do
    [[ $n =~ ^(0|[1-9][0-9]{0,5})$ ]] || die "the GPU limits must be whole numbers (no leading zeros)"
  done
  [ "$GPU_JOB_MAX" -ge 10 ] && [ "$GPU_JOB_MAX" -le 3600 ] || die "GPU_JOB_MAX must be 10 to 3600 seconds"
  [ "$GPU_JOB_MAX_MIB" -ge 1 ] || die "GPU_JOB_MAX_MIB must be at least 1"
  [ "$GPU_WINDOW_MAX_MIN" -ge 1 ] && [ "$GPU_WINDOW_MAX_MIN" -le 120 ] || die "GPU_WINDOW_MAX_MIN must be 1 to 120"
  [[ $GPU_HOURS =~ ^([0-9]{1,2})-([0-9]{1,2})$ ]] && [ "${BASH_REMATCH[1]}" -lt "${BASH_REMATCH[2]}" ] \
    && [ "${BASH_REMATCH[2]}" -le 24 ] || die "GPU_HOURS must be FROM-TO hours, for example 7-22"
  [[ $GPU_TZ =~ ^[A-Za-z_]+(/[A-Za-z_+-]+)*$ ]] && [[ $GPU_TZ != right/* && $GPU_TZ != posix/* ]] \
    && [ -f "/usr/share/zoneinfo/$GPU_TZ" ] \
    && [ "$(head -c 4 "/usr/share/zoneinfo/$GPU_TZ")" = TZif ] \
    || die "GPU_TZ must be a time zone in /usr/share/zoneinfo, for example Europe/Stockholm"
  name=$(basename "$GPU_NODE")
  [[ $GPU_NODE == /dev/dri/renderD* ]] && [[ $name =~ ^renderD[0-9]+$ ]] || die "GPU_NODE must be a /dev/dri/renderD* node"
  [ -c "$GPU_NODE" ] && [ ! -L "$GPU_NODE" ] || die "$GPU_NODE is not a character device"
  major=$((16#$(stat -c %t "$GPU_NODE")))
  [ "$major" = 226 ] || die "$GPU_NODE is not a DRM device"
  [ "$(stat -c %G "$GPU_NODE")" = render ] || die "$GPU_NODE is not opened through the render group"
  dev=$(readlink -f "$P/sys/class/drm/$name/device") || die "cannot resolve the PCI device of $GPU_NODE"
  GPU_PDEV=$(basename "$dev")
  [[ $GPU_PDEV =~ ^[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]$ ]] || die "$GPU_NODE is not a PCI device"
  [ "$(cat "$dev/vendor")" = 0x1002 ] || die "$GPU_NODE is not an AMD GPU"
  [ -r "$P/sys/bus/pci/devices/$GPU_PDEV/mem_info_gtt_used" ] && [ -r "$P/sys/bus/pci/devices/$GPU_PDEV/mem_info_vram_used" ] \
    || die "the amdgpu memory counters of $GPU_PDEV are not readable"
  # An explicit absolute path below /var/lib, the same in the gateway's environment: no symlink on
  # the way (the dispatcher's ProtectHome/PrivateTmp namespace sees /var/lib as the host does), and
  # only characters render.conf can carry unquoted.
  [[ $GPU_LEASE_DIR =~ ^/var/lib/[A-Za-z0-9._/-]+$ ]] && [[ $GPU_LEASE_DIR != *..* ]] \
    && [ -d "$GPU_LEASE_DIR" ] && [ "$(readlink -f "$GPU_LEASE_DIR")" = "$GPU_LEASE_DIR" ] \
    || die "GPU_LEASE_DIR ($GPU_LEASE_DIR) must be an existing directory below /var/lib, without symlinks"
  [[ $GPU_GATEWAY_HEALTH =~ ^http://[0-9.]+:[0-9]{1,5}/healthz$ ]] \
    || die "GPU_GATEWAY_HEALTH must be the gateway's http://ADDRESS:PORT/healthz (its tailnet listener)"
  # The kernel lock shared by GPU steps (LOCK_SH, gpu-gate.py), the guard and its fence (LOCK_SH)
  # and lease holders (LOCK_EX, gpu-lease.ts, which never create it). Root-owned all the way up
  # (no one else can rename its directories), mode 0644 (read-only is enough for flock), and
  # immutable (chattr +i) so even root must lift the flag to replace it; the guard checks the flag.
  local lk=$GPU_LOCK_FILE d
  install -d -o root -g root -m 0755 "$GPU_LOCK_DIR" || die "cannot create $GPU_LOCK_DIR"
  python3 -I -c '
import os, stat, sys
d = sys.argv[1]
while True:
    st = os.lstat(d)
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != 0 or st.st_mode & 0o022:
        sys.exit(f"every directory above the GPU lock file must be root-owned and writable by root only ({d})")
    if d == "/":
        break
    d = os.path.dirname(d)
' "$GPU_LOCK_DIR" || die "the GPU lock file's directories are not safe (see above)"
  if [ ! -e "$lk" ] && [ ! -L "$lk" ]; then
    ( umask 022; : >"$lk" ) || die "cannot create $lk"
  fi
  [ -f "$lk" ] && [ ! -L "$lk" ] || die "$lk must be a plain file"
  if [[ ! $(lsattr -d -- "$lk" 2>/dev/null) =~ ^[^\ ]*i ]]; then
    chown root:root -- "$lk" && chmod 0644 -- "$lk" && chattr +i -- "$lk" \
      || die "cannot make $lk immutable (its file system must support chattr +i)"
  fi
  [[ $(lsattr -d -- "$lk" 2>/dev/null) =~ ^[^\ ]*i ]] && [ "$(stat -c '%u %a' "$lk")" = "0 644" ] \
    || die "$lk must be an immutable root-owned plain file with mode 644 (sudo chattr -i it, then rerun)"
  gateway_lease_check
  compgen -G "/usr/share/vulkan/icd.d/radeon_icd*.json" >/dev/null || die "the RADV Vulkan driver is missing (sudo apt install mesa-vulkan-drivers)"
  # The guard must be able to read the GPU's state, or it would stop every GPU job.
  local rc=0
  JOB_SLICE=/m5jobs.slice/$SLICE LEASE_DIR=$GPU_LEASE_DIR LOCK_FILE=$GPU_LOCK_FILE GATEWAY_HEALTH=$GPU_GATEWAY_HEALTH /usr/bin/python3 -I "$HERE/gpu-guard.py" free "$GPU_PDEV" || rc=$?
  [ "$rc" -le 1 ] || die "gpu-guard.py cannot read the GPU's state"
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
  put_file 0644 "$ETC/tools.json" <<<"$json}"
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
  put_file 0644 "$ETC/render.conf" <<CONF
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
JOBS_CLIENT=$JOBS_CLIENT
LEASE_NAME=$LEASE_NAME
LEASE_GIB=$(lease_gib)
LEASE_WAIT=$LEASE_WAIT
SELFTEST_SLICE=$SELFTEST_SLICE
BLOCKED_V4='$BLOCKED_V4'
INODE_RESERVE=$INODE_RESERVE
TMP_MAX=$TMP_MAX
CACHE_MAX_KB=$CACHE_MAX_KB
HIDE='$HIDE'
MIRROR_DENY='$BLOCKED_V4 ::/0'
MIRROR_RESOLV=$(readlink -f /etc/resolv.conf)
PROBE_ADDRS='$(probe_addrs)'
GPU=$GPU
GPU_NODE=$GPU_NODE
GPU_PDEV=$GPU_PDEV
GPU_LEASE_DIR=$GPU_LEASE_DIR
GPU_GATEWAY_HEALTH=$GPU_GATEWAY_HEALTH
GPU_LOCK_FILE=$GPU_LOCK_FILE
GPU_LEASE_EXTRA_GIB=$(gpu_extra_gib)
GPU_JOB_CGROUP=/m5jobs.slice/$SLICE
GPU_WINDOW=$GPU_WINDOW
GPU_LOG=$STATE/gpu-windows.log
GPU_JOB_MAX=$GPU_JOB_MAX
GPU_MIN_LEFT=$GPU_MIN_LEFT
GPU_JOB_MAX_MIB=$GPU_JOB_MAX_MIB
GPU_FOREIGN_MAX_MIB=$GPU_FOREIGN_MAX_MIB
GPU_IDLE_MAX_MIB=$GPU_IDLE_MAX_MIB
GPU_WINDOW_MAX_MIN=$GPU_WINDOW_MAX_MIN
GPU_WINDOWS_PER_DAY=$GPU_WINDOWS_PER_DAY
GPU_HOURS=$GPU_HOURS
GPU_TZ=$GPU_TZ
BOOT_ID=/proc/sys/kernel/random/boot_id
CONF
}

write_units() {
  put_file 0644 "$UNIT_DIR/$SLICE" <<UNIT
# INFER-562: every krutrok render job and mirror unit, below the M5 job queue's ceiling
# (m5jobs.slice, INFER-604); never more than this in all, which is also the lease's size.
[Unit]
Description=krutrok render jobs (M5 job queue lease krrender)
[Slice]
CPUWeight=10
IOWeight=10
MemoryMax=$(($(lease_gib) * 1073741824))
MemorySwapMax=0
TasksMax=$((TASKS_MAX + 256))
UNIT
  put_file 0644 "$UNIT_DIR/$SELFTEST_SLICE" <<UNIT
# INFER-562: the installer's sandbox self-test (no job-queue lease; short and small).
[Unit]
Description=krutrok render self-test
[Slice]
CPUWeight=10
IOWeight=10
MemoryMax=$(($(numfmt --from=iec "$MEMORY_MAX") + 4294967296))
MemorySwapMax=0
TasksMax=$((TASKS_MAX + 256))
UNIT
  # The slice of releases before the job queue; drain_runner has checked that it is inactive.
  rm -f -- "${UNIT_DIR:?}/$LEGACY_SLICE"
  put_file 0644 "$UNIT_DIR/krutrok-render-dispatch.service" <<UNIT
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
# However the dispatcher ends (also SIGKILL), no job unit of it outlives it unsupervised.
ExecStopPost=-/usr/bin/systemctl stop $SLICE
[Install]
# Once at boot: stops leftovers, marks interrupted jobs failed, drains the queue.
WantedBy=multi-user.target
UNIT
  put_file 0644 "$UNIT_DIR/krutrok-render-dispatch.path" <<UNIT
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
  put_file 0644 "$ETC/mirror/known_hosts" <<<"$GITHUB_HOSTKEY"
  local ns resolv=""
  for ns in $MIRROR_DNS; do
    [[ $ns =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "MIRROR_DNS must list IPv4 addresses"
    resolv+="nameserver $ns"$'\n'
  done
  put_file 0644 "$ETC/mirror/resolv.conf" <<<"$resolv"
  if [ -e "$ETC/mirror/deploy_key" ] || [ -L "$ETC/mirror/deploy_key" ]; then
    [ -f "$ETC/mirror/deploy_key" ] && [ ! -L "$ETC/mirror/deploy_key" ] && [ "$(stat -c %u "$ETC/mirror/deploy_key")" = 0 ] \
      || die "$ETC/mirror/deploy_key must be a plain file owned by root"
    chgrp "$MIRROR_USER" "$ETC/mirror/deploy_key"
    chmod 0640 "$ETC/mirror/deploy_key"
  fi
  local f
  for f in job.py step.py sandbox.sh mirror.sh gpu-guard.py gpu-gate.py gpu-residue.py; do install -o root -g root -m 0755 "$HERE/$f" "$LIB/$f"; done
  install -o root -g root -m 0755 "$HERE/dispatch.sh" "$DISPATCH"
  install -o root -g root -m 0755 "$HERE/krutrok-render" "$CLIENT"
  install -d -o root -g root -m 0711 "$STATE" "$STATE/cache"
  install -d -o root -g root -m 0700 "$STATE/spool"
  install -d -o root -g "$GROUP" -m 1770 "$STATE/incoming"
  install -d -o root -g "$GROUP" -m 0750 "$STATE/jobs"
  [ -e "$STATE/lock" ] || put_file 0600 "$STATE/lock" </dev/null
}

case $cmd in toolchain|install|verify|remove|gateway-lane|gpu-probe) ;; *) die "usage: install.sh toolchain|install|verify|remove|gateway-lane on|off|gpu-probe" ;; esac
[ "$(id -u)" = 0 ] || die "run as root: sudo bash deploy/krutrok-render/install.sh $cmd"

# Serialize maintenance across upgrades and removals, including on an empty installation.
lock="$P/var/lib/krutrok-render-maintenance.lock"
test -d "$P/var/lib" || die "the host state directory is missing"
exec 8>>"$lock"
flock -w 30 8 || die "another render-runner maintenance action is in progress"

check_submission_group() {
  local entry gid members primary
  entry=$(getent group "$GROUP") || die "the submission group is missing"
  IFS=: read -r _ _ gid members <<<"$entry"
  [[ $gid =~ ^[0-9]+$ ]] || die "the submission group has an invalid GID"
  primary=$(getent passwd | awk -F: -v gid="$gid" '$4 == gid { print $1 }')
  [ -z "$members" ] && [ -z "$primary" ] || die "$GROUP must have no members (the gateway gets it only through its reviewed drop-in)"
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

drain_runner() {
  if [ -e "$STATE/lock" ]; then
    echo "waiting for a running job to finish (at most an hour)"
    flock -w 3600 "$STATE/lock" true || die "the runner stayed busy; admission is closed, try again later"
  fi
  if [ -e "$UNIT_DIR/krutrok-render-dispatch.service" ]; then
    require_inactive krutrok-render-dispatch.service
  fi
  local s
  for s in "$SLICE" "$LEGACY_SLICE" "$SELFTEST_SLICE"; do
    if [ -e "$UNIT_DIR/$s" ]; then require_inactive "$s"; fi
  done
}

activate_runner() {
  local path=krutrok-render-dispatch.path service=krutrok-render-dispatch.service
  systemctl enable "$service" "$path"
  systemctl is-enabled --quiet "$service"
  systemctl is-enabled --quiet "$path"
  put_file 0644 "$ETC/verified" </dev/null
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
  close_admission
  drain_runner
  check_host_tools
  check_toolchain
  check_routes
  check_memory_max
  check_gpu
  # A GPU job's lease adds its GPU budget (GTT is not charged to its memory cgroup).
  if [ "$GPU" = off ]; then check_job_queue "$(lease_gib)"; else check_job_queue "$(($(lease_gib) + $(gpu_extra_gib)))"; fi
  make_account "$JOB_USER"
  make_account "$MIRROR_USER"
  make_group "$GROUP"
  check_submission_group
  write_files
  write_tools
  write_conf
  init_mirror
  write_units
  systemctl daemon-reload
  "$DISPATCH" --self-test || die "the self-test failed; admission stays closed"
  activate_runner
  rm -rf -- "${OPT:?}.old"
  echo "installed (GPU=$GPU). Submit a job with: sudo krutrok-render submit job.json [patch]"
  ;;
verify)
  close_admission
  drain_runner
  check_host_tools
  check_toolchain
  check_account "$JOB_USER"
  check_account "$MIRROR_USER"
  check_routes
  check_installed_release
  # What the installed dispatcher asks for (render.conf), not what this shell's MEMORY_MAX would
  # give, and the two must agree.
  lease=$(sed -n 's/^LEASE_GIB=//p' "$ETC/render.conf" | tail -n1)
  MEMORY_MAX=$(sed -n 's/^MEMORY_MAX=//p' "$ETC/render.conf" | tail -n1)
  check_memory_max
  [ "$lease" = "$(lease_gib)" ] || die "the installed lease size ($lease GiB) does not match the installed MEMORY_MAX; run install"
  check_submission_group
  # The installed GPU settings, not this shell's overrides: they are what the dispatcher reads.
  for v in GPU GPU_NODE GPU_LEASE_DIR GPU_JOB_MAX GPU_MIN_LEFT GPU_JOB_MAX_MIB GPU_FOREIGN_MAX_MIB GPU_IDLE_MAX_MIB \
           GPU_WINDOW_MAX_MIN GPU_WINDOWS_PER_DAY GPU_HOURS GPU_TZ GPU_GATEWAY_HEALTH; do
    printf -v "$v" '%s' "$(sed -n "s/^$v=//p" "$ETC/render.conf" | tail -n1)"
  done
  GPU=${GPU:-off}  # a render.conf from before INFER-633 has no GPU line
  GPU_TZ=${GPU_TZ:-Europe/Stockholm}  # nor one from before GPU_TZ (the client assumes the same)
  # The installed GPU mode must still name the same device.
  check_gpu
  if [ "$GPU" = off ]; then
    check_job_queue "$lease"
  else
    # What the installed dispatcher reserves (GPU_LEASE_EXTRA_GIB) must cover the installed guard
    # limit (GPU_JOB_MAX_MIB), both from render.conf, never from this shell's environment.
    extra=$(sed -n 's/^GPU_LEASE_EXTRA_GIB=//p' "$ETC/render.conf" | tail -n1)
    GPU_JOB_MAX_MIB=$(sed -n 's/^GPU_JOB_MAX_MIB=//p' "$ETC/render.conf" | tail -n1)
    [[ $extra =~ ^[1-9][0-9]{0,3}$ ]] && [[ $GPU_JOB_MAX_MIB =~ ^[1-9][0-9]{0,8}$ ]] && [ "$extra" = "$(gpu_extra_gib)" ] \
      || die "the installed GPU memory reservation does not match the installed GPU_JOB_MAX_MIB; run install"
    check_job_queue "$((lease + extra))"
  fi
  [ "$(sed -n 's/^GPU_PDEV=//p' "$ETC/render.conf" | tail -n1)" = "$GPU_PDEV" ] \
    || die "the installed GPU settings do not match the host; run install"
  "$DISPATCH" --self-test || die "the self-test failed; admission stays closed"
  activate_runner
  rm -rf -- "${OPT:?}.old"
  echo "render runner OK (GPU=$GPU)"
  ;;
gpu-probe)
  # Read-only for the installation: the GPU sandbox in an open art session window, on a free GPU.
  [ -f "$ETC/verified" ] || die "the runner is not installed and verified; run install or verify first"
  # sandbox.sh too: the dispatcher runs the installed copy's gpuprobe, not this checkout's.
  cmp -s "$HERE/gpu-guard.py" "$LIB/gpu-guard.py" && cmp -s "$HERE/gpu-gate.py" "$LIB/gpu-gate.py" && cmp -s "$HERE/dispatch.sh" "$DISPATCH" \
    && cmp -s "$HERE/sandbox.sh" "$LIB/sandbox.sh" && cmp -s "$HERE/gpu-residue.py" "$LIB/gpu-residue.py" \
    && cmp -s "$HERE/step.py" "$LIB/step.py" \
    || die "the installed runner is not this checkout's; run install from it first"
  # The probe runs inside the dispatcher service: m5-jobd grants the krrender lease only to a
  # live invocation of it, and its units go to the job slice that lease covers.
  # A oneshot is "activating" while it runs, which `is-active --quiet` does not count as active.
  case $(systemctl is-active krutrok-render-dispatch.service 2>/dev/null || true) in
    inactive|failed) ;;
    *) die "the runner is busy with a job; try again when it is idle" ;;
  esac
  rm -f -- "$STATE/gpu-probe.result"
  put_file 0600 "$STATE/gpu-probe.request" </dev/null
  # The probe's own result, not the whole dispatcher run (which then drains queued renders).
  systemctl start --no-block krutrok-render-dispatch.service || die "cannot start the dispatcher"
  # Queue wait (120 s, status calls up to 20 s) + guard start + probe deadline (180 s) + fence and
  # lease release, with room to spare.
  for _ in $(seq 1 600); do
    [ ! -f "$STATE/gpu-probe.result" ] || break
    sleep 1
  done
  rm -f -- "$STATE/gpu-probe.request"
  [ -f "$STATE/gpu-probe.result" ] || die "the dispatcher did not run the probe within 10 minutes (see journalctl -u krutrok-render-dispatch)"
  cat "$STATE/gpu-probe.result"
  # Only the dispatcher's own last line counts: probe output above it cannot stand in for it.
  [ "$(tail -n 1 "$STATE/gpu-probe.result")" = rc=0 ] || die "the GPU probe failed (or was inconclusive)"
  echo "GPU probe passed"
  ;;
gateway-lane)
  case ${2:-} in
  on)
    [ -f "$ETC/verified" ] || die "the runner is not installed and verified; run install or verify first"
    # The grant is reviewed only for the isolated gateway identity (scripts/service-isolation.sh).
    [ "$(systemctl show -p User --value home-gateway.service)" = gille-gateway ] \
      || die "the gateway does not run isolated as gille-gateway; the render lane is not allowed"
    # Remote submitters need this release's dispatcher (journal without submitter content).
    for f in dispatch.sh:"$DISPATCH" job.py:"$LIB/job.py" sandbox.sh:"$LIB/sandbox.sh" mirror.sh:"$LIB/mirror.sh" step.py:"$LIB/step.py" gpu-guard.py:"$LIB/gpu-guard.py" gpu-gate.py:"$LIB/gpu-gate.py" gpu-residue.py:"$LIB/gpu-residue.py"; do
      cmp -s "$HERE/${f%%:*}" "${f#*:}" || die "the installed ${f%%:*} is not this checkout's; run install from it first"
    done
    check_submission_group
    install -d -o root -g root -m 0755 "$(dirname "$GATEWAY_DROPIN")"
    tmp=$(mktemp "$GATEWAY_DROPIN.XXXXXXXX")
    install -o root -g root -m 0644 "$HERE/gateway-lane.conf" "$tmp"
    mv -fT -- "$tmp" "$GATEWAY_DROPIN"
    systemctl daemon-reload
    echo "gateway lane drop-in installed. It takes effect at the next gateway restart (an approved"
    echo "deploy), together with HOMESERVER_RENDER_JOBS=on in the gateway environment."
    ;;
  off)
    rm -f -- "${GATEWAY_DROPIN:?}"
    systemctl daemon-reload
    echo "gateway lane drop-in removed. Restart the gateway (approved deploy) to drop the group."
    ;;
  *) die "usage: install.sh gateway-lane on|off" ;;
  esac
  ;;
remove)
  # The gateway unit names the group: deleting it first would stop the gateway from starting.
  [ ! -e "$GATEWAY_DROPIN" ] || die "run gateway-lane off and restart the gateway first"
  # ... and the running gateway must have dropped the group, or its GID could be reused.
  if gid=$(getent group "$GROUP" | cut -d: -f3) && [ -n "$gid" ]; then
    pid=$(systemctl show -p MainPID --value home-gateway.service) || die "cannot read the gateway's state"
    [[ $pid =~ ^[0-9]+$ ]] || die "cannot read the gateway's main PID"
    if [ "$pid" != 0 ]; then
      groups=$(awk '$1 == "Groups:" { $1 = ""; print }' "/proc/$pid/status") || die "cannot read the gateway's groups"
      [[ " $groups " != *" $gid "* ]] || die "the running gateway still holds $GROUP; restart it through an approved deploy first"
    fi
  fi
  close_admission
  if [ -e "$UNIT_DIR/krutrok-render-dispatch.service" ]; then
    systemctl disable --now krutrok-render-dispatch.service
    require_inactive krutrok-render-dispatch.service
  fi
  for s in "$SLICE" "$LEGACY_SLICE" "$SELFTEST_SLICE"; do
    if [ -e "$UNIT_DIR/$s" ]; then
      systemctl stop "$s"
      require_inactive "$s"
    fi
  done
  drain_runner
  for u in "${UNITS[@]}"; do rm -f -- "${UNIT_DIR:?}/$u"; done
  systemctl daemon-reload
  rm -rf -- "${STATE:?}" "${LIB:?}" "${DISPATCH:?}" "${CLIENT:?}" "$(dirname "${GPU_WINDOW:?}")" "${ETC:?}/render.conf" "${ETC:?}/tools.json" "${ETC:?}/verified" "${ETC:?}/mirror/known_hosts" "${ETC:?}/mirror/resolv.conf"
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
