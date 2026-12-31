#!/bin/bash
# krutrok render dispatcher (INFER-562), installed as /usr/local/sbin/krutrok-render-dispatch and
# started by krutrok-render-dispatch.path whenever a job spec is waiting. Runs as root, one job at
# a time, until the queue is empty. Runbook: docs/krutrok-on-m5.md.
#
# Root never runs job code and never parses job output. It copies the submitted spec and patch
# without following links (job.py take), validates the spec (job.py validate), and starts every
# piece of work as a transient unit:
#   - as krutrok-mirror (internet only: no LAN, tailnet or local services): fetch the krutrok repo
#     into the mirror and stream `git archive` of the commit;
#   - as krutrok-job in the job sandbox (no network, no devices, no other users' files, read-only
#     system, only its cache directory writable): unpack, apply the patch, run each step, package
#     out/. Status, log, exit codes and the result tar are written by this script from what systemd
#     reports, never by the job.
# Every job takes a slot in the M5 job queue (m5-jobd, INFER-604) before its first unit starts: a
# `krrender` lease for MEMORY_MAX + 4G, held across all of its units and given back when the job
# ends. Its units run in m5jobs-krrender.slice, below the queue's kernel-enforced ceiling, so a
# render job never starts next to another queued heavy job, and the gateway counts its memory.
# A job stops early when it is cancelled, runs past its time limit, or the host's free memory
# (a last-resort floor; the lease is the admission) or disk falls below the reserve.
# GPU (INFER-633): a job whose spec asks for the GPU gets the render node in its step units only
# while the owner's art session window is open (a root-owned marker that `krutrok-render
# gpu-window open` writes) and gpu-guard.py finds the GPU free of production models. gpu-guard.py
# then watches the steps and kills them at once when production starts using the GPU, when the
# job holds more GPU memory than allowed, or when the window ends. Otherwise the steps run on the
# CPU ("prefer") or the job is rejected ("require").
set -euo pipefail
export LC_ALL=C
CONF=${KRUTROK_RENDER_CONF:-/etc/krutrok-render/render.conf}
# shellcheck source=/dev/null
. "$CONF"
: "${STATE:?}" "${INCOMING:?}" "${JOBS:?}" "${SPOOL:?}" "${CACHES:?}" "${MIRROR:?}" "${LIB:?}" "${ETC:?}"
: "${JOBS_CLIENT:?}" "${LEASE_NAME:?}" "${LEASE_GIB:?}" "${LEASE_WAIT:?}" "${SELFTEST_SLICE:?}"
# Releases before INFER-633 wrote no GPU settings: their configuration means GPU off.
GPU=${GPU:-off}
case $GPU in
  off) ;;
  probe|on) : "${GPU_NODE:?}" "${GPU_PDEV:?}" "${GPU_JOB_CGROUP:?}" "${GPU_WINDOW:?}" "${GPU_JOB_MAX:?}" \
              "${GPU_MIN_LEFT:?}" "${GPU_JOB_MAX_MIB:?}" "${GPU_FOREIGN_MAX_MIB:?}" "${GPU_IDLE_MAX_MIB:?}" "${BOOT_ID:?}" "${GPU_LEASE_DIR:?}" "${GPU_LEASE_EXTRA_GIB:?}" "${GPU_GATEWAY_HEALTH:?}" "${GPU_LOCK_FILE:?}" ;;
  *) echo "krutrok-render: GPU must be off, probe or on" >&2; exit 1 ;;
esac
umask 027
exec 9>"$STATE/lock"
if [ "${1:-}" = --self-test ]; then
  # A self-test must run, not be skipped: wait for a running job instead of reporting success.
  flock -w 3600 9 || { log "INCONCLUSIVE: the runner stayed busy for an hour"; exit 1; }
else
  flock -n 9 || exit 0
fi
ID_RE='^[a-z0-9][a-z0-9-]{0,62}$'
HELPER=(/usr/bin/python3 -I "$LIB/job.py")
log() { echo "krutrok-render: $*" >&2; }

SANDBOX=(-p User="$JOB_USER" -p Group="$JOB_USER" -p PrivateNetwork=yes -p IPAddressDeny=any
  -p RestrictAddressFamilies=AF_UNIX -p PrivateDevices=yes -p DevicePolicy=closed
  -p ProtectSystem=strict -p ProtectHome=yes -p "TemporaryFileSystem=/tmp:size=$TMP_MAX,mode=1777" -p PrivateIPC=yes
  -p TemporaryFileSystem=/run -p "TemporaryFileSystem=/var:ro" -p "TemporaryFileSystem=/dev/shm:size=1G,mode=1777"
  -p "InaccessiblePaths=$HIDE" -p NoNewPrivileges=yes -p ProtectKernelTunables=yes
  -p ProtectKernelModules=yes -p ProtectKernelLogs=yes -p ProtectControlGroups=yes -p ProtectClock=yes
  -p ProtectHostname=yes -p ProtectProc=invisible -p RestrictNamespaces=yes -p RestrictSUIDSGID=yes
  -p LockPersonality=yes -p RestrictRealtime=yes -p TimeoutStopSec=5 -p SendSIGKILL=yes
  -p CapabilityBoundingSet= -p AmbientCapabilities= -p SystemCallArchitectures=native
  -p SystemCallFilter=@system-service -p UMask=0077 -p LimitCORE=0 -p Nice=19 -p CPUWeight=10
  -p IOWeight=10 -p IOSchedulingClass=idle -p OOMScoreAdjust=1000 -p MemoryMax="$MEMORY_MAX"
  -p MemorySwapMax=0 -p TasksMax="$TASKS_MAX" -p LimitFSIZE="$FILE_MAX")
MIRROR_SANDBOX=(-p User="$MIRROR_USER" -p Group="$MIRROR_USER" -p ProtectSystem=strict
  -p ProtectHome=yes -p "TemporaryFileSystem=/tmp:size=256M,mode=1777" -p PrivateIPC=yes -p PrivateDevices=yes -p DevicePolicy=closed
  -p TemporaryFileSystem=/run -p BindPaths="$MIRROR:$MIRROR_MNT" -p BindReadOnlyPaths="$ETC/mirror/resolv.conf:$MIRROR_RESOLV"
  -p "TemporaryFileSystem=/var:ro" -p "TemporaryFileSystem=/dev/shm:size=64M,mode=1777"
  -p "RestrictAddressFamilies=AF_INET" -p "IPAddressDeny=$MIRROR_DENY"
  -p "InaccessiblePaths=$HIDE" -p TimeoutStopSec=5 -p SendSIGKILL=yes
  -p NoNewPrivileges=yes -p ProtectKernelTunables=yes
  -p ProtectKernelModules=yes -p ProtectKernelLogs=yes -p ProtectControlGroups=yes
  -p ProtectClock=yes -p ProtectHostname=yes -p ProtectProc=invisible -p RestrictNamespaces=yes
  -p RestrictSUIDSGID=yes -p LockPersonality=yes -p RestrictRealtime=yes -p CapabilityBoundingSet=
  -p AmbientCapabilities= -p SystemCallArchitectures=native -p SystemCallFilter=@system-service
  -p UMask=0077 -p LimitCORE=0 -p Nice=10 -p MemoryMax=4G -p MemorySwapMax=0 -p TasksMax=256)

unit_run() {  # $1 unit name, $2 RuntimeMaxSec; the rest: properties, --, command. Waits; pipes.
  local unit=$1 max=$2
  shift 2
  # A fixed description: without it systemd describes the unit by its command line, which can
  # carry submitter input (a branch name) into the journal's Started/Finished lines.
  systemd-run --quiet --wait --pipe --collect --service-type=exec --slice="$SLICE" \
    --unit="$unit" --description="krutrok-render $unit" -p RuntimeMaxSec="$max" "$@"
}
job_unit() {  # $1 unit name suffix, $2 RuntimeMaxSec; the rest: --, command
  local suffix=$1 max=$2
  shift 2
  # A unit with the render node runs gpu-gate.py first, which then execs the command.
  if [ "${#GPU_PROPS[@]}" -gt 0 ] && [ "${1:-}" = -- ]; then
    shift
    set -- -- /usr/bin/python3 -I "$LIB/gpu-gate.py" "$@"
  fi
  unit_run "krutrok-render-$id-$suffix" "$max" "${SANDBOX[@]}" "${GPU_PROPS[@]}" \
    -p BindPaths="$CACHES/$CACHE_KEY:$MNT" -p BindReadOnlyPaths="$SPOOL/$id:$SPEC_MNT" "$@"
}
mirror_unit() {  # $1 unit name suffix, $2 RuntimeMaxSec; the rest: mirror.sh arguments
  local suffix=$1 max=$2
  shift 2
  unit_run "krutrok-render-$id-$suffix" "$max" "${MIRROR_SANDBOX[@]}" -- \
    "$LIB/mirror.sh" "$MIRROR_MNT" "$ETC/mirror" "$@"
}

mem_avail_kb() { awk '$1 == "MemAvailable:" {print $2}' "$MEMINFO"; }
disk_free_kb() { df -Pk "$STATE" | awk 'NR == 2 {print $4}'; }
inodes_free() { df -Pi "$STATE" | awk 'NR == 2 {print $4}'; }

set_status() {  # $1 state, $2 detail, $3 result bytes
  "${HELPER[@]}" status "$jd/status.json" "$id" "$1" "${2:-}" "$commit" "$steps" "${3:-}"
}
append_log() {  # stdin to the job log, never more than LOG_MAX bytes in all
  local left
  left=$((LOG_MAX - $(stat -c %s "$jd/log")))
  if [ "$left" -gt 0 ]; then head -c "$left" >>"$jd/log"; fi
  cat >/dev/null
}
note() { printf '%s\n' "$*" | append_log; }
guard() {  # prints why the running job must stop, or nothing
  if [ -e "$INCOMING/$id.cancel" ]; then echo cancelled; return; fi
  if [ "$gpu_live" = 1 ]; then
    # The guard writes its reason before it exits; a guard that is gone without one fails closed.
    if [ -s "$SPOOL/$id/gpu-stop" ]; then head -n1 "$SPOOL/$id/gpu-stop" | head -c 200; return; fi
    kill -0 "$gpu_watch" 2>/dev/null || { echo "stopped: the GPU guard ended"; return; }
    # The window that admitted the job: closed, or closed and opened again, both end it.
    [ "$(window_read)" = "$gpu_until $gpu_window_id" ] || { echo "stopped: the art session window was closed"; return; }
  fi
  if [ "$(date +%s)" -ge "$deadline" ]; then echo "the job ran past timeout_s"; return; fi
  if [ "$(mem_avail_kb)" -lt "$MEMORY_RESERVE_KB" ]; then echo "stopped: production needs the memory"; return; fi
  if [ "$(disk_free_kb)" -lt "$DISK_RESERVE_KB" ] || [ "$(inodes_free)" -lt "$INODE_RESERVE" ]; then
    echo "stopped: free disk fell below the reserve"; return
  fi
}
guarded() {  # run a phase in the background; poll guard() and stop all of this job's units
  local pid rc=0
  # With the GPU: the guard's stop file, its liveness and the window that admitted the job are
  # checked before the phase starts, not only while it runs (a short phase could otherwise use the
  # render node first). The guard keeps the GPU lease until gpu_end in any case.
  if [ "$gpu_live" = 1 ]; then
    [ -n "$stop_reason" ] || stop_reason=$(guard)
    [ -z "$stop_reason" ] || return 1
  fi
  "$@" <&0 &
  pid=$! phase_pid=$!
  while kill -0 "$pid" 2>/dev/null; do
    [ -n "$stop_reason" ] || stop_reason=$(guard)
    # Repeated until the phase ends: a stop sent before systemd has created a unit does nothing.
    if [ -n "$stop_reason" ]; then systemctl stop "krutrok-render-$id-*.service" 2>/dev/null || true; fi
    sleep "$POLL"
  done
  wait "$pid" || rc=$?
  phase_pid=""
  # The GPU guard kills the units itself, so a phase can end before the loop above saw its reason.
  if [ -z "$stop_reason" ] && [ "$gpu_live" = 1 ] && [ -s "$SPOOL/$id/gpu-stop" ]; then
    stop_reason=$(head -n1 "$SPOOL/$id/gpu-stop" | head -c 200)
  fi
  return "$rc"
}
stopped() {  # end a job that had to stop; a job that filled the disk also loses its cache
  local state=failed
  [ "$stop_reason" != cancelled ] || state=cancelled
  finish "$state" "$stop_reason"
  case $stop_reason in
    *disk*) if rm -rf --one-file-system -- "${CACHES:?}/${CACHE_KEY:?}" 2>/dev/null; then
              log "$id: dropped its cache to restore the disk reserve"
            else log "$id: cannot drop its cache"; fi ;;
  esac
}

drop_incoming() {  # $@ suffixes
  local s
  for s in "$@"; do rm -rf -- "${INCOMING:?}/${id:?}.$s" || true; done
}
finish() {  # $1 final state, $2 detail. Cleans the work tree and the spool; keeps the cache.
  gpu_end
  job_unit clean 300 -- "$LIB/sandbox.sh" clean "$MNT" </dev/null >/dev/null 2>&1 || log "$id: cannot clean the work tree"
  rm -rf -- "${SPOOL:?}/${id:?}"
  drop_incoming cancel
  set_status "$1" "$2" "$result_bytes"
  # The detail may carry submitter input (branch names); it stays in the job's status only.
  log "$id: $1"
}
phase_guard() {  # before the first phase: stop now if the job must stop
  stop_reason=$(guard)
  [ -z "$stop_reason" ] || { stopped; return 1; }
}
reject() {  # a job that never started: status only. $1 detail, $2 state (default rejected)
  set_status "${2:-rejected}" "$1"
  rm -rf -- "${SPOOL:?}/${id:?}"
  drop_incoming json patch cancel
  log "$id: ${2:-rejected}"
}

# The M5 job queue (INFER-604). Only root may ask for a lease, and m5-jobd binds it to this
# dispatcher run (the service's InvocationID): when the run ends, m5-jobd frees the slot itself
# once m5jobs-krrender.slice is empty. Answers are JSON; anything else counts as an error.
lease_id=""
LEASE_ID_RE='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
jobs_call() {  # m5-job arguments; prints the daemon's answer (or nothing), never fails
  timeout 20 "$JOBS_CLIENT" "$@" 2>/dev/null || true
}
jget() {  # $1 key: its value from the JSON on stdin, printed only when it is a short plain token
  /usr/bin/python3 -I -c '
import json, re, sys
try:
    v = json.load(sys.stdin).get(sys.argv[1])
except Exception:
    v = None
if isinstance(v, bool):
    print(v)
else:
    print(v if isinstance(v, str) and re.fullmatch(r"[A-Za-z0-9_.:-]{1,64}", v) else "")' "$1"
}
lease_take() {
  # Queue for a slot. 0 = granted; 1 = the job was rejected or cancelled (status written);
  # 2 = admission closed while it waited: the submission is back in the queue for the next run.
  # A queue that does not answer (m5-jobd restarting, its socket not ready at boot) is waited for
  # like a busy one; only an explicit refusal rejects the job.
  local out st err detail shown="" start elapsed
  start=$(date +%s)
  lease_id=""
  while :; do
    if [ -z "$lease_id" ]; then
      out=$(jobs_call lease-enqueue "$LEASE_NAME" --mem "${lease_mem:-$LEASE_GIB}")
      if [ "$(jget error <<<"$out")" = lease_busy ]; then
        # A slot this run still holds, with units of an earlier job left in the slice: stop them.
        systemctl stop "$SLICE" 2>/dev/null || true
        out=$(jobs_call lease-enqueue "$LEASE_NAME" --mem "${lease_mem:-$LEASE_GIB}")
      fi
      err=$(jget error <<<"$out")
      # Only a successful enqueue gives this job a lease: a refusal (lease_busy) also names the
      # earlier job's lease, which must never be taken for this one.
      lease_id=""
      if [ "$(jget ok <<<"$out")" = True ]; then
        lease_id=$(jget id <<<"$out")
        [[ $lease_id =~ $LEASE_ID_RE ]] || { lease_id=""; err=bad_answer; }
      fi
      if [ -z "$lease_id" ] && [ -n "$err" ]; then
        reject "the M5 job queue did not take the job ($err); try again later"
        return 1
      fi
      detail="the M5 job queue does not answer"
    fi
    st=""
    if [ -n "$lease_id" ]; then
      out=$(jobs_call lease-status "$lease_id")
      st=$(jget state <<<"$out")
      err=$(jget error <<<"$out")
      case $st in
        granted) ;;
        queued) err=$(jget blocked <<<"$out"); detail="in the M5 job queue${err:+ ($err)}" ;;
        *)
          if [ -n "$err" ]; then
            lease_id=""
            reject "the job lost its place in the M5 job queue ($err); try again later"
            return 1
          fi
          detail="the M5 job queue does not answer" ;;
      esac
    fi
    elapsed=$(($(date +%s) - start))
    if [ -e "$INCOMING/$id.cancel" ]; then lease_drop; reject "cancelled before it started" cancelled; return 1; fi
    if [ ! -f "$ETC/verified" ]; then lease_drop; requeue; return 2; fi
    if [ "$elapsed" -gt "$LEASE_WAIT" ] || { [ "$st" != granted ] && [ "$elapsed" -ge "$LEASE_WAIT" ]; }; then
      lease_drop
      reject "the M5 job queue had no room for the job for $LEASE_WAIT s ($detail); try again later"
      return 1
    fi
    [ "$st" != granted ] || return 0
    if [ "$detail" != "$shown" ]; then set_status waiting "$detail"; shown=$detail; fi
    sleep "$LEASE_POLL"
  done
}
requeue() {
  # Put a waiting job back, unchanged and in its old place, for the next dispatcher run. The
  # marker (written first, with the pickup time) makes this recoverable: a run interrupted before
  # the spec is back is finished by replay_requeues at the next start, from the spool copy.
  if ! printf '%s\n' "$picked_at" >"$JOBS/$id/.requeued" || ! publish_requeue; then
    rm -f -- "$JOBS/$id/.requeued"
    reject "the job could not be put back in the queue while the runner was closed; submit it again"
    return 0
  fi
  log "$id: admission closed while it waited; back in the queue"
}
publish_requeue() {
  # Each file is staged in the job's root-only spool directory (same filesystem) and renamed into
  # the queue, so nothing is written through a name the submitters control; the spec goes last
  # (it is what the path unit and the dispatcher pick up). 0640 root:$GROUP: the gateway must see
  # a queued job (status and cancel). Then the job directory and spool go.
  local f dst
  for f in patch job.json; do
    [ -f "$SPOOL/$id/$f" ] || continue
    if [ "$f" = patch ]; then dst=$INCOMING/$id.patch; else dst=$INCOMING/$id.json; fi
    install -m 0640 -o root -g "$GROUP" "$SPOOL/$id/$f" "$SPOOL/$id/requeue" \
      && touch -d "@$picked_at" "$SPOOL/$id/requeue" \
      && mv -fT -- "$SPOOL/$id/requeue" "$dst" || return 1
  done
  rm -rf -- "${SPOOL:?}/${id:?}" "${JOBS:?}/${id:?}"
}
replay_requeues() {
  # At start, before recovery and spool cleanup: finish interrupted requeues. If one cannot be
  # finished, this run stops before recovery touches anything (the service retries in 5 s), so
  # the spool copy, the only complete one, is never cleaned away.
  local m
  for m in "$JOBS"/*/.requeued; do
    [ -f "$m" ] && [ ! -L "$m" ] || continue
    id=$(basename "$(dirname "$m")")
    [[ $id =~ $ID_RE ]] || continue
    picked_at=$(head -c 20 "$m" | tr -cd 0-9)
    [ -n "$picked_at" ] || picked_at=$(date +%s)
    if [ -f "$SPOOL/$id/job.json" ] && [ ! -L "$SPOOL/$id" ]; then
      if ! publish_requeue; then
        log "$id: could not finish putting it back in the queue; stopping before recovery"
        exit 1
      fi
      log "$id: finished putting it back in the queue"
    elif [ -f "$INCOMING/$id.json" ]; then
      rm -rf -- "${SPOOL:?}/${id:?}" "${JOBS:?}/${id:?}"  # already back: only the leftovers go
    fi
  done
}

lease_drop() {  # give the slot back now (m5-jobd would otherwise free it when this run ends)
  local n out err
  [ -n "$lease_id" ] || return 0
  for n in 1 2 3 4 5 6 7 8 9 10; do
    out=$(jobs_call lease-release "$lease_id")
    if [ "$(jget ok <<<"$out")" = True ]; then lease_id=""; return 0; fi
    err=$(jget error <<<"$out")
    case $err in
      not_found) lease_id=""; return 0 ;;
      # Released only once the slice is empty: stop what is left of this job first.
      slice_still_populated) systemctl stop "$SLICE" 2>/dev/null || true; sleep 1 ;;
      *) break ;;
    esac
  done
  log "could not give back the job-queue slot (${err:-no answer}); m5-jobd frees it when this run ends"
  lease_id=""
}

# GPU (INFER-633). The window marker is root-owned in a root-owned directory under /run (gone at
# reboot) and names this boot; anything else about it means no window.
GPU_GATE_ROOT=${GPU_GATE_ROOT:-/run/krutrok-gpu}
GPU_PROPS=() gpu_live=0 gpu_watch="" gpu_fence=0 use_gpu=0 gpu_until=0 gpu_why="" gpu_window_id="" gpu_cgroup=${GPU_JOB_CGROUP:-}
window_read() {  # prints "END TOKEN" of the open art session window, or fails
  # One read of the marker: its end and its unique token belong to the same window. The marker is
  # root-owned in a root-owned directory (GPU_WINDOW_UID is 0 in every generated render.conf; only
  # the regression test, not running as root, sets it) and names this boot.
  local f=$GPU_WINDOW d body until boot token
  d=$(dirname "$f")
  [ -d "$d" ] && [ ! -L "$d" ] && [ "$(stat -c %u "$d")" = "${GPU_WINDOW_UID:-0}" ] && [ $((0$(stat -c %a "$d") & 022)) = 0 ] || return 1
  [ -f "$f" ] && [ ! -L "$f" ] && [ "$(stat -c %u "$f")" = "${GPU_WINDOW_UID:-0}" ] && [ $((0$(stat -c %a "$f") & 022)) = 0 ] || return 1
  body=$(head -c 4096 "$f") || return 1
  until=$(sed -n 's/^until=\([0-9]\{1,12\}\)$/\1/p' <<<"$body" | head -n1)
  boot=$(sed -n 's/^boot=\([0-9a-f-]\{36\}\)$/\1/p' <<<"$body" | head -n1)
  token=$(sed -n 's/^token=\([0-9a-f]\{32\}\)$/\1/p' <<<"$body" | head -n1)
  [ -n "$until" ] && [ -n "$boot" ] && [ -n "$token" ] && [ "$boot" = "$(cat "$BOOT_ID")" ] && [ "$(date +%s)" -lt "$until" ] || return 1
  echo "$until $token"
}
gpu_guard() {  # gpu-guard.py with the configured limits; the job slice is $gpu_cgroup
  # exec: started in the background, the tracked PID is the guard itself. FD 9 (the dispatcher
  # lock) is not inherited, so a guard can never keep the next dispatcher run out.
  JOB_SLICE=$gpu_cgroup JOB_MAX_MIB=$GPU_JOB_MAX_MIB FOREIGN_MAX_MIB=$GPU_FOREIGN_MAX_MIB \
    IDLE_MAX_MIB=$GPU_IDLE_MAX_MIB LEASE_DIR=$GPU_LEASE_DIR LOCK_FILE=$GPU_LOCK_FILE GATEWAY_HEALTH=$GPU_GATEWAY_HEALTH exec /usr/bin/python3 -I "$LIB/gpu-guard.py" "$@" 9>&-
}
gpu_decide() {  # $1 "job" or "probe": sets use_gpu (1 = may use the GPU now), gpu_until, gpu_why
  local out rc=0
  use_gpu=0 gpu_until=0 gpu_why="" gpu_window_id=""
  if [ "$GPU" != on ] && { [ "$1" != probe ] || [ "$GPU" != probe ]; }; then
    gpu_why="GPU rendering is not enabled on this host"; return
  fi
  local w
  w=$(window_read) || { gpu_why="no art session window is open"; return; }
  read -r gpu_until gpu_window_id <<<"$w"
  if [ $((gpu_until - $(date +%s))) -lt "$GPU_MIN_LEFT" ]; then gpu_why="the art session window is about to end"; return; fi
  out=$( (gpu_guard free "$GPU_PDEV") 2>&1) || rc=$?
  if [ "$rc" != 0 ]; then
    # Sizes and counts only (content-blind); the job's status gets the short reason.
    log "$id: GPU not used: $(head -n1 <<<"$out" | head -c 200)"
    if [ "$rc" = 1 ]; then gpu_why="the GPU is in use by production"; else gpu_why="the GPU's state could not be checked"; fi
    return
  fi
  use_gpu=1
}
gpu_start() {  # give the next job units the render node, under the GPU guard; fails (gpu_why set)
  local n
  rm -f -- "$SPOOL/$id/gpu-stop" "$SPOOL/$id/gpu-stop.ready" "$SPOOL/$id/gpu-stop.lock"
  # A second, independent fence, outside this service's cgroup (its own transient unit, named so
  # that no krutrok-render-$id-* pattern that stops the job's units can reach it): a share
  # of the kernel lock given up only once the job slice is proven empty and gpu_end is done, or
  # this service has ended (after ExecStopPost stopped the slice). A lease holder waits for it like
  # for the guard's and the steps' own shares, whatever happens to this script.
  rm -f -- "$SPOOL/$id/gpu-fence.ready" "$SPOOL/$id/gpu-fence.done"
  gpu_fence=1
  systemd-run --quiet --collect --service-type=exec --unit="krutrok-gpufence-$id" \
    -p "Environment=JOB_SLICE=$gpu_cgroup" -p "Environment=LOCK_FILE=$GPU_LOCK_FILE" \
    /usr/bin/python3 -I "$LIB/gpu-guard.py" fence "$SPOOL/$id/gpu-fence.ready" "$SPOOL/$id/gpu-fence.done" \
    krutrok-render-dispatch.service 9>&- </dev/null >/dev/null 2>&1 || true
  for n in $(seq 1 100); do
    [ ! -e "$SPOOL/$id/gpu-fence.ready" ] || break
    sleep 0.05
  done
  if [ ! -e "$SPOOL/$id/gpu-fence.ready" ]; then
    gpu_end
    gpu_why="the GPU is in use by production"
    return 1
  fi
  gpu_guard watch "$GPU_PDEV" "$SPOOL/$id/gpu-stop" "$gpu_until" "krutrok-render-$id-s*.service" </dev/null >/dev/null 2>&1 &
  gpu_watch=$!
  # No GPU unit before the guard has re-checked the GPU itself and said so.
  for n in $(seq 1 200); do
    [ ! -e "$SPOOL/$id/gpu-stop.ready" ] || break
    if [ -s "$SPOOL/$id/gpu-stop" ] || ! kill -0 "$gpu_watch" 2>/dev/null; then break; fi
    sleep 0.05
  done
  # The guard names the lock file the gateway confirmed (device:inode); each step's gate checks it.
  gpu_flock_id=$(sed -n 's/^ready \([0-9]\{1,20\}:[0-9]\{1,20\}\)$/\1/p' "$SPOOL/$id/gpu-stop.ready" 2>/dev/null | head -n1)
  if [ -z "$gpu_flock_id" ] || [ -s "$SPOOL/$id/gpu-stop" ]; then
    gpu_end
    gpu_why="the GPU is in use by production"
    return 1
  fi
  gpu_live=1
  # Only the render node: no card* (display), no /dev/kfd (ROCm compute). The group opens it.
  # gpu-gate.py, the first code of each GPU step, takes the kernel lock shared with the gateway's
  # lease holders and checks the guard, the window and the stop file through these read-only binds.
  GPU_PROPS=(-p "BindPaths=$GPU_NODE" -p "DeviceAllow=$GPU_NODE rw" -p SupplementaryGroups=render
             -p "BindReadOnlyPaths=$GPU_LOCK_FILE:$GPU_GATE_ROOT/gpu.flock"
             -p "BindReadOnlyPaths=$(dirname "$GPU_WINDOW"):$GPU_GATE_ROOT/window"
             -p "Environment=KRUTROK_GPU_GATE_ROOT=$GPU_GATE_ROOT" -p "Environment=KRUTROK_GPU_GUARD_LOCK=$SPEC_MNT/gpu-stop.lock"
             -p "Environment=KRUTROK_GPU_WINDOW=$gpu_until:$gpu_window_id" -p "Environment=KRUTROK_GPU_STOP=$SPEC_MNT/gpu-stop"
             -p "Environment=KRUTROK_GPU_FLOCK_ID=$gpu_flock_id"
             -p "Environment=MESA_VK_WSI_DEBUG=sw")
  # MESA_VK_WSI_DEBUG=sw: Xvfb has no DRI3, without which RADV offers no X11 presentation, and
  # Vulkan apps (Godot) then pick llvmpipe on the CPU (the 2026-12-20 afternoon window). The
  # software WSI copies finished frames through the CPU; the rendering stays on the GPU.
}
quiesce() {  # no unit of ours runs or is still being started: the launcher has ended, the slice stopped
  # The launcher of a running phase (systemd-run --wait) ends once its unit is stopped; until it
  # has, it may still be creating a unit, so the slice is stopped again after it is gone.
  if [ -n "${phase_pid:-}" ]; then
    while kill -0 "$phase_pid" 2>/dev/null; do
      systemctl stop "$SLICE" 2>/dev/null || true
      sleep 0.2
    done
    wait "$phase_pid" 2>/dev/null || true
    phase_pid=""
  fi
  systemctl stop "$SLICE" 2>/dev/null || true
}
gpu_end() {  # take the render node away again, stop the guard, then let the fence go once the slice is empty
  GPU_PROPS=() gpu_live=0
  if [ -n "$gpu_watch" ]; then
    kill "$gpu_watch" 2>/dev/null || true
    wait "$gpu_watch" 2>/dev/null || true
    gpu_watch=""
  fi
  if [ "${gpu_fence:-0}" = 1 ]; then
    : >"$SPOOL/$id/gpu-fence.done"
    gpu_fence=0
    # Let it go before the next unit starts in the shared slice (packaging, the next job), or it
    # could hold production off through CPU work. It removes its ready file when it has let go.
    local n
    for n in $(seq 1 600); do
      [ -e "$SPOOL/$id/gpu-fence.ready" ] || break
      sleep 0.1
    done
    # Still held: it lets go once the slice is proven empty (production waits meanwhile).
    [ ! -e "$SPOOL/$id/gpu-fence.ready" ] || log "$id: the GPU fence still holds its lock after 60 s"
  fi
}

run_job() {
  local n tool t s0 rc out ref k v
  jd=$JOBS/$id commit="" steps="" stop_reason="" result_bytes="" deadline=0
  if [ -d "$jd" ] && [ ! -L "$jd" ] && [ -f "$jd/.requeued" ]; then
    rm -rf -- "${jd:?}"  # a job put back in the queue by an interrupted earlier run: run it now
  fi
  if [ -e "$jd" ] || [ -L "$jd" ]; then
    drop_incoming json patch
    log "$id: duplicate id ignored"
    return
  fi
  install -d -o root -g "$GROUP" -m 2750 "$jd"
  # Not `install ... /dev/null`: see put_file in install.sh (uutils install on Ubuntu 26.04).
  # The job directory is setgid $GROUP (just above), so the log inherits the group; umask 027 gives 0640.
  ( umask 027; : >"$jd/log" )
  set_status accepted ""
  rm -rf -- "${SPOOL:?}/${id:?}"
  install -d -o root -g root -m 0755 "$SPOOL/$id"
  if [ -e "$INCOMING/$id.cancel" ]; then reject "cancelled before it started" cancelled; return; fi
  picked_at=$(stat -c %Y "$INCOMING/$id.json" 2>/dev/null || date +%s)
  if ! out=$("${HELPER[@]}" take "$INCOMING/$id.json" "$SPOOL/$id/job.json" "$SPEC_MAX" 2>&1); then
    reject "$out"; return
  fi
  if [ -e "$INCOMING/$id.patch" ] || [ -L "$INCOMING/$id.patch" ]; then
    if ! out=$("${HELPER[@]}" take "$INCOMING/$id.patch" "$SPOOL/$id/patch" "$PATCH_MAX" 2>&1); then
      reject "$out"; return
    fi
  fi
  drop_incoming json patch
  if ! out=$("${HELPER[@]}" validate "$SPOOL/$id/job.json" "$SPOOL/$id" "$ETC/tools.json" 2>&1); then
    reject "$out"; return
  fi
  declare -A META=()
  while IFS='=' read -r k v; do [ -z "$k" ] || META[$k]=$v; done <"$SPOOL/$id/meta"
  local COMMIT=${META[COMMIT]} JOB_TIMEOUT=${META[JOB_TIMEOUT]} NSTEPS=${META[NSTEPS]}
  CACHE_KEY=${META[CACHE_KEY]}
  # A job that may get the GPU reserves its GPU memory budget too: GTT is not charged to its cgroup.
  lease_mem=$LEASE_GIB
  if [ "$GPU" = on ] && [ "${META[GPU]:-off}" != off ]; then lease_mem=$((LEASE_GIB + GPU_LEASE_EXTRA_GIB)); fi

  # Admission: wait (cancellable) until the disk allows the job, then for a slot in the M5 job
  # queue. Memory is the queue's business: it starts the lease only when the job fits.
  set_status waiting "for free disk"
  local need_disk waited=0
  need_disk=$((DISK_RESERVE_KB + RESULT_MAX / 1024 + SRC_MAX / 1024))
  until [ "$(disk_free_kb)" -ge "$need_disk" ] && [ "$(inodes_free)" -ge "$INODE_RESERVE" ]; do
    if [ -e "$INCOMING/$id.cancel" ]; then reject "cancelled before it started" cancelled; return; fi
    if [ "$waited" -ge "$ADMISSION_WAIT" ]; then reject "the host had too little free disk for $ADMISSION_WAIT s"; return; fi
    sleep 5
    waited=$((waited + 5))
  done
  lease_take || return 0  # handled: rejected, cancelled or put back, with its status written
  # The wait can be long: the disk must still have room for this job now.
  if [ "$(disk_free_kb)" -lt "$need_disk" ] || [ "$(inodes_free)" -lt "$INODE_RESERVE" ]; then
    lease_drop
    reject "the host had too little free disk when the job's turn came; try again later"
    return
  fi
  deadline=$(($(date +%s) + JOB_TIMEOUT))

  # Every phase runs under guarded(): it is stopped (all of this job's units) on cancel, timeout or
  # a reserve breach, and the job then ends without publishing anything.
  phase_guard || return 0  # handled: the job has its terminal status; keep draining the queue
  set_status preparing "fetching $COMMIT"
  if ! guarded phase_source "$COMMIT"; then
    [ -n "$stop_reason" ] || { finish failed "$(cat "$SPOOL/$id/why" 2>/dev/null || echo "cannot fetch the krutrok repo")"; return; }
  fi
  [ -z "$stop_reason" ] || { stopped; return; }
  commit=$(cat "$SPOOL/$id/commit")
  set_status preparing "unpacking $commit"
  # Errors here would name the cache (caller-chosen) in the journal: keep them out of it.
  if ! { install -d -o "$JOB_USER" -g "$JOB_USER" -m 0700 "$CACHES/$CACHE_KEY" && touch "$CACHES/$CACHE_KEY"; } 2>/dev/null; then
    finish failed "cannot prepare the cache"
    return
  fi
  if ! guarded phase_unpack; then
    [ -n "$stop_reason" ] || { finish failed "cannot unpack $commit (larger than $SRC_MAX bytes or unreadable)"; return; }
  fi
  [ -z "$stop_reason" ] || { stopped; return; }
  if [ -e "$SPOOL/$id/patch" ]; then
    set_status preparing "applying the patch"
    if ! guarded job_logged patch 120 <"$SPOOL/$id/patch" -- "$LIB/sandbox.sh" patch "$MNT"; then
      [ -n "$stop_reason" ] || { finish failed "the patch does not apply to $commit (see the log)"; return; }
    fi
    [ -z "$stop_reason" ] || { stopped; return; }
  fi
  if ! guarded job_logged restore 300 </dev/null -- "$LIB/sandbox.sh" restore "$MNT" "$SPEC_MNT/persist.txt"; then
    [ -n "$stop_reason" ] || { finish failed "cannot restore the persisted paths"; return; }
  fi
  [ -z "$stop_reason" ] || { stopped; return; }

  # GPU: decided right before the steps (the window or production may have changed while the job
  # waited and fetched); the guard re-checks that the GPU is free when it starts.
  if [ "${META[GPU]:-off}" != off ]; then
    gpu_decide job
    if [ "$use_gpu" = 1 ] && ! gpu_start; then use_gpu=0; fi
    if [ "$use_gpu" = 1 ]; then
      [ "$deadline" -le $(($(date +%s) + GPU_JOB_MAX)) ] || deadline=$(($(date +%s) + GPU_JOB_MAX))
      note "=== GPU: on until $(date -u -d "@$gpu_until" +'%H:%M UTC') (art session window), at most $GPU_JOB_MAX s ==="
    elif [ "${META[GPU]}" = require ]; then
      finish rejected "the job requires the GPU, but $gpu_why"
      return
    else
      note "=== GPU: not used ($gpu_why); the steps run on the CPU ==="
    fi
  fi

  # Steps, in order, in the same work tree; the first failure ends the job.
  local final="done" detail=""
  for n in $(seq 1 "$NSTEPS"); do
    tool=${META[STEP_TOOL_$n]} t=${META[STEP_TIMEOUT_$n]}
    set_status running "step $n of $NSTEPS ($tool)"
    note "=== step $n/$NSTEPS: $tool ==="
    s0=$(date +%s) rc=0
    guarded job_logged "s$n" "$t" </dev/null -- /usr/bin/python3 -I "$LIB/step.py" "$SPEC_MNT/step-$n.json" \
      "$ETC/tools.json" "$MNT/work" "$MNT/home" "$BIN" || rc=$?
    steps+="${steps:+,}$tool:$rc:$(($(date +%s) - s0))"
    note "=== step $n exited with $rc ==="
    [ -z "$stop_reason" ] || { stopped; return; }
    if [ "$rc" != 0 ]; then final=failed detail="step $n ($tool) exited with $rc"; break; fi
  done
  gpu_end  # packaging needs no GPU; a window that ends now no longer stops the job
  [ "$(stat -c %s "$jd/log")" -lt "$LOG_MAX" ] || detail="${detail:+$detail; }log truncated at $LOG_MAX bytes"

  # Result: out/ as a tar (also after a failed step, for partial output), capped in bytes and entries.
  set_status packaging "$detail"
  local prc=0
  guarded phase_package || prc=$?
  head -c 2000 "$SPOOL/$id/pkg.err" 2>/dev/null | append_log
  # Nothing is published for a job that had to stop, even during packaging.
  [ -n "$stop_reason" ] || stop_reason=$(guard)
  if [ -n "$stop_reason" ]; then rm -f -- "${jd:?}/result.tar.partial"; stopped; return; fi
  result_bytes=$(stat -c %s "$jd/result.tar.partial" 2>/dev/null || echo 0)
  if [ "$prc" != 0 ] || [ "$result_bytes" -gt "$RESULT_MAX" ]; then
    rm -f -- "${jd:?}/result.tar.partial"
    result_bytes=""
    final=failed detail="${detail:+$detail; }no result: out/ is over $RESULT_MAX bytes or $MAX_ENTRIES entries, or unreadable"
  else
    chmod 0640 "$jd/result.tar.partial"
    mv -f "$jd/result.tar.partial" "$jd/result.tar"
  fi
  finish "$final" "$detail"
  mirror_gc
  lease_drop  # the job is over: free the shared slot before the (possibly slow) cache pruning
  prune
}

# Phases (run in the background by guarded; results go to files in the job's spool).
job_logged() {  # $1 suffix, $2 RuntimeMaxSec, --, command: a job unit whose output goes to the log
  local suffix=$1 max=$2
  shift 2
  job_unit "$suffix" "$max" "$@" 2>&1 | append_log
}
phase_source() {  # resolve $1 in the mirror (fetching when needed) and write the SHA to spool/commit
  local want=$1 ref
  "${HELPER[@]}" routes "$BLOCKED_V4" 2>>"$jd/log" || { echo "a host route lies outside the mirror's filter" >"$SPOOL/$id/why"; return 1; }
  if [[ $want =~ ^[0-9a-f]{40}$ ]] && mirror_unit has 60 has "$want" </dev/null >/dev/null 2>&1; then
    echo "$want" >"$SPOOL/$id/commit"; return 0
  fi
  mirror_unit fetch 300 fetch </dev/null 2>&1 | append_log || { echo "cannot fetch the krutrok repo" >"$SPOOL/$id/why"; return 1; }
  if [[ $want =~ ^[0-9a-f]{40}$ ]]; then
    mirror_unit has 60 has "$want" </dev/null >/dev/null 2>&1 || { echo "commit $want is not in the repo" >"$SPOOL/$id/why"; return 1; }
    echo "$want" >"$SPOOL/$id/commit"
  else
    ref=$(mirror_unit resolve 60 resolve "$want" </dev/null 2>/dev/null) || ref=""
    [[ $ref =~ ^[0-9a-f]{40}$ ]] || { echo "branch $want is not in the repo" >"$SPOOL/$id/why"; return 1; }
    echo "$ref" >"$SPOOL/$id/commit"
  fi
}
phase_unpack() {
  mirror_unit archive 300 archive "$commit" </dev/null 2>/dev/null | head -c $((SRC_MAX + 1)) \
    | job_unit prep 300 -- "$LIB/sandbox.sh" prep "$MNT" "$TEMPLATES" "$TEMPLATES_NAME" 2>&1 | append_log
}
phase_package() {  # out/ as a tar into result.tar.partial; any write error fails the phase
  job_unit pkg 600 -- "$LIB/sandbox.sh" package "$MNT" "$SPEC_MNT/persist.txt" "$MAX_ENTRIES" \
    </dev/null 2> >(head -c 2000 >"$SPOOL/$id/pkg.err") \
    | { if head -c $((RESULT_MAX + 1)) >"$jd/result.tar.partial"; then cat >/dev/null; else cat >/dev/null; exit 1; fi; }
}

mirror_gc() {
  # After the job has its result, so it costs the job neither time nor success, but still in its
  # slot. Packing needs memory and briefly a second copy on disk, so production's reserves come
  # first, and after a failure it leaves the slot alone for six hours.
  local failed=$STATE/mirror-gc.failed
  [ -z "$(find "$failed" -mmin -360 2>/dev/null)" ] || return 0
  [ "$(mem_avail_kb)" -ge $((MEMORY_RESERVE_KB + 4 * 1024 * 1024)) ] || return 0
  [ "$(disk_free_kb)" -ge $((DISK_RESERVE_KB + $(du -sk "$MIRROR" | cut -f1))) ] || return 0
  if mirror_unit gc 300 gc </dev/null >/dev/null 2>&1; then rm -f -- "$failed"
  else
    log "$id: cannot pack the mirror; tried again in six hours"
    : >"$failed"
  fi
}

prune() {  # finished jobs after KEEP_HOURS, stale incoming files, the oldest caches beyond MAX_CACHES
  local extra d
  find "${JOBS:?}" -mindepth 1 -maxdepth 1 -type d -mmin +$((KEEP_HOURS * 60)) -exec rm -rf -- {} + 2>/dev/null || true
  # A .patch or .cancel is kept as long as its job is queued; only orphans expire after a day.
  local f
  find "${INCOMING:?}" -mindepth 1 -maxdepth 1 -type f \( -name '*.patch' -o -name '*.cancel' \) -mmin +1440 \
    -printf '%f\n' | while IFS= read -r f; do
      [ -e "$INCOMING/${f%.*}.json" ] || rm -f -- "${INCOMING:?}/${f:?}"
    done
  # Caches: at most MAX_CACHES, and at most CACHE_MAX_KB together (oldest first; a single cache
  # over the limit goes too).
  extra=$(($(find "$CACHES" -mindepth 1 -maxdepth 1 -type d | wc -l) - MAX_CACHES))
  find "$CACHES" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %f\n' | sort -n | cut -d' ' -f2- \
    | while IFS= read -r d; do
        if [ "$extra" -gt 0 ] || [ "$(du -sxk "$CACHES" | cut -f1)" -gt "$CACHE_MAX_KB" ]; then
          rm -rf --one-file-system -- "${CACHES:?}/${d:?}" 2>/dev/null || log "prune: cannot remove a cache"
          extra=$((extra - 1))
        fi
      done
}

self_test() {  # the same sandboxes as every job: they must leak nothing, and the tools must start
  local out addrs=() a live=()
  read -ra addrs <<<"$PROBE_ADDRS"
  # Positive control: only addresses that accept a connection from the host prove anything when
  # the mirror is refused; at least one protected service must be live.
  for a in "${addrs[@]}"; do
    # shellcheck disable=SC2016  # expanded by the inner bash
    if timeout 3 bash -c 'exec 3<>"/dev/tcp/${1%:*}/${1##*:}"' _ "$a" 2>/dev/null; then live+=("$a"); fi
  done
  [ "${#live[@]}" -gt 0 ] || { log "INCONCLUSIVE: none of $PROBE_ADDRS accepts connections from the host"; return 1; }
  # A workspace outside the cache-key namespace (keys cannot start with "_"). The self-test has no
  # job-queue lease (it is run by the installer, not by the dispatcher service): its units run in
  # their own small slice, outside m5jobs.slice, so the queue's ledger never has to vouch for them.
  id=selftest-$$ CACHE_KEY=_selftest SLICE=$SELFTEST_SLICE
  rm -f /dev/shm/krutrok-probe-*
  install -d -o root -g root -m 0755 "$SPOOL/$id"
  install -d -o "$JOB_USER" -g "$JOB_USER" -m 0700 "$CACHES/$CACHE_KEY"
  out=$(job_unit probe 600 -- "$LIB/sandbox.sh" probe "$MNT" "$BIN" "$STATE" </dev/null 2>&1) || true
  out+=$'\n'$(mirror_unit mprobe 120 probe "${live[@]}" </dev/null 2>&1) || true
  rm -rf -- "${SPOOL:?}/${id:?}" "${CACHES:?}/_selftest"
  # The job's /dev/shm must be its own: nothing it wrote there may appear on the host.
  if compgen -G "/dev/shm/krutrok-probe-*" >/dev/null; then
    out+=$'\nLEAK /dev/shm is shared with the host'
    rm -f /dev/shm/krutrok-probe-*
  fi
  printf '%s\n' "$out"
  [ "$(grep -c '^probe-done' <<<"$out")" = 2 ] || { log "INCONCLUSIVE: a probe did not finish"; return 1; }
  ! grep -Eq '^(LEAK|TOOL|NET) ' <<<"$out" || { log "self-test failed"; return 1; }
  log "self-test passed"
}

gpu_probe() {  # INFER-633: the job sandbox plus the render node, in an open window, on a free GPU
  local out n st
  case $GPU in probe|on) ;; *) log "GPU is off in render.conf (install with GPU=probe)"; return 1 ;; esac
  # In the job slice, under this dispatcher run's krrender lease (m5-jobd vouches for that slice).
  id=gpuprobe-$$ CACHE_KEY=_gpuprobe gpu_cgroup=$GPU_JOB_CGROUP lease_mem=$((LEASE_GIB + GPU_LEASE_EXTRA_GIB))
  stop_reason="" deadline=0
  install -d -o root -g root -m 0755 "$SPOOL/$id"
  install -d -o "$JOB_USER" -g "$JOB_USER" -m 0700 "$CACHES/$CACHE_KEY"
  # Like a job, the probe holds a slot of the M5 job queue: no gateway maintenance window or
  # other heavy job runs next to it.
  out=$(jobs_call lease-enqueue "$LEASE_NAME" --mem "${lease_mem:-$LEASE_GIB}")
  lease_id=""
  if [ "$(jget ok <<<"$out")" = True ]; then lease_id=$(jget id <<<"$out"); fi
  [[ $lease_id =~ $LEASE_ID_RE ]] || { lease_id=""; log "INCONCLUSIVE: the M5 job queue did not take the probe"; return 1; }
  local t_end=$(($(date +%s) + 120))  # by the clock: one status call can take 20 s
  while :; do
    st=$(jobs_call lease-status "$lease_id" | jget state)
    [ "$st" != granted ] && [ "$(date +%s)" -lt "$t_end" ] || break
    sleep 2
  done
  [ "$st" = granted ] || { lease_drop; log "INCONCLUSIVE: no slot in the M5 job queue within two minutes"; return 1; }
  deadline=$(($(date +%s) + 180))  # the probe's own run time starts once it has its slot
  gpu_decide probe
  if [ "$use_gpu" = 1 ] && ! gpu_start; then use_gpu=0; fi
  [ "$use_gpu" = 1 ] || { lease_drop; log "INCONCLUSIVE: $gpu_why"; return 1; }
  # The probe needs more than a job's GPU_MIN_LEFT: its unit may run 150 s (residue test, Godot).
  if [ $((gpu_until - $(date +%s))) -lt 240 ]; then
    gpu_end; lease_drop; log "INCONCLUSIVE: less than 4 minutes left in the art session window"; return 1
  fi
  # Under the same live checks as a job's step: window, guard and its liveness, memory, disk.
  local prc=0
  guarded probe_phase || prc=$?
  gpu_end
  lease_drop
  out=$(cat "$SPOOL/$id/probe.out" 2>/dev/null || true)
  [ -z "$stop_reason" ] || out+=$'\n'"GPUSTOP $stop_reason"
  rm -rf -- "${SPOOL:?}/${id:?}" "${CACHES:?}/_gpuprobe"
  printf '%s\n' "$out"
  # A residue hit decides the run whatever happened after it (a no-go, never a retry for a pass).
  ! grep -q '^LEAK GPU memory residue' <<<"$out" || { log "GPU probe failed: GPU memory residue (no-go)"; return 1; }
  grep -q '^probe-done' <<<"$out" || { log "INCONCLUSIVE: the GPU probe did not finish"; return 1; }
  ! grep -Eq '^(LEAK|TOOL|GPUSTOP) ' <<<"$out" || { log "GPU probe failed"; return 1; }
  [ "$prc" = 0 ] || { log "GPU probe failed: its unit exited with $prc"; return 1; }
  # Too little residue coverage on a healthy host: no pass, but no failure of the host either.
  ! grep -q '^INCONCLUSIVE ' <<<"$out" || { log "INCONCLUSIVE: the residue test did not cover enough GPU memory"; return 1; }
  grep -Eq '^RESIDUE-OK vram=[0-9]+MiB gtt=[0-9]+MiB$' <<<"$out" || { log "INCONCLUSIVE: no clean residue result"; return 1; }
  grep -q '^GPU ' <<<"$out" || { log "GPU probe failed: no GPU device line"; return 1; }
  log "GPU probe passed"
}
probe_phase() {
  # Residue test (60 s budget) plus Godot (60 s) plus slack, inside the 180 s deadline above.
  job_unit s1 150 -- "$LIB/sandbox.sh" gpuprobe "$MNT" "$BIN" "$GPU_JOB_MAX_MIB" </dev/null >"$SPOOL/$id/probe.out" 2>&1
}

POLL=${POLL:-1}
LEASE_POLL=${LEASE_POLL:-5}
phase_pid=""
# Nothing of ours runs while we hold the lock: units left by a stopped dispatcher are stopped and
# their jobs marked failed. Whatever happens to this script, no unit of ours outlives it unguarded.
systemctl stop "$SLICE" || { log "could not stop previous runner units"; exit 1; }
# The job slice stops (and systemctl waits for it) before gpu_end tells the guard to drain and give
# the GPU lease back: no GPU step may still be starting when a lease waiter gets the GPU.
trap 'quiesce; gpu_end; lease_drop' EXIT
replay_requeues
"${HELPER[@]}" recover "$JOBS"
find "${SPOOL:?}" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} + 2>/dev/null || true
if [ "${1:-}" = --self-test ]; then self_test; exit; fi
# Admission: only after install or verify has passed every check (they remove the marker first).
[ -f "$ETC/verified" ] || { log "admission is closed (not verified); queued jobs wait"; exit 0; }
# INFER-633: `install.sh gpu-probe` asks for the GPU probe and starts this service, whose live
# invocation is what m5-jobd grants the krrender lease to. The answer goes to a root-only file.
if [ -f "$STATE/gpu-probe.request" ] && [ ! -L "$STATE/gpu-probe.request" ]; then
  rm -f -- "$STATE/gpu-probe.request" "$STATE/gpu-probe.result"
  prc=0
  gpu_probe >"$STATE/gpu-probe.result.tmp" 2>&1 || prc=$?
  echo "rc=$prc" >>"$STATE/gpu-probe.result.tmp"
  mv -f -- "$STATE/gpu-probe.result.tmp" "$STATE/gpu-probe.result"
fi
prune
# Only plain files with well-formed names are picked up. Badly named entries and *.json entries
# that are not plain files are removed at once (the path unit matches every *.json and would keep
# starting us), except a client's temporary file younger than a minute. A job's .patch or .cancel
# that is not a plain file is handled with that job (rejected or honoured), never skipped.
VALID='.*/[a-z0-9][a-z0-9-]{0,62}\.(json|patch|cancel)'
clean_incoming() {
  find "${INCOMING:?}" -mindepth 1 -maxdepth 1 -regextype posix-extended \
    \( ! -regex "$VALID" -o \( -name '*.json' ! -type f \) \) ! \( -type f -name '.*.tmp' -mmin -1 \) \
    -exec rm -rf -- {} + 2>/dev/null || true
}
while :; do
  clean_incoming
  id=$(find "$INCOMING" -mindepth 1 -maxdepth 1 -type f -regextype posix-extended \
    -regex '.*/[a-z0-9][a-z0-9-]{0,62}\.json' -printf '%T@ %f\n' | sort -n | head -n1 | cut -d' ' -f2-)
  [ -n "$id" ] || break
  id=${id%.json}
  [[ $id =~ $ID_RE ]] || { log "unexpected spec name"; break; }
  [ -f "$ETC/verified" ] || { log "admission closed while draining the queue"; break; }
  run_job
  lease_drop
done
