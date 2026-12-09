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
# A job stops early when it is cancelled, runs past its time limit, or the host's free memory or
# disk falls below the reserve (production comes first).
set -euo pipefail
export LC_ALL=C
CONF=${KRUTROK_RENDER_CONF:-/etc/krutrok-render/render.conf}
# shellcheck source=/dev/null
. "$CONF"
: "${STATE:?}" "${INCOMING:?}" "${JOBS:?}" "${SPOOL:?}" "${CACHES:?}" "${MIRROR:?}" "${LIB:?}" "${ETC:?}"
umask 027
exec 9>"$STATE/lock"
if [ "${1:-}" = --self-test ]; then
  # A self-test must run, not be skipped: wait for a running job instead of reporting success.
  flock -w 3600 9 || { log "INCONCLUSIVE: the runner stayed busy for an hour"; exit 1; }
else
  flock -n 9 || exit 0
fi
ID_RE='^[a-z0-9][a-z0-9-]{0,62}$'
BROKER_ID_RE='^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
HELPER=(/usr/bin/python3 -I "$LIB/job.py")
log() { echo "krutrok-render: $*" >&2; }

SANDBOX=(-p User="$JOB_USER" -p Group="$JOB_USER" -p PrivateNetwork=yes -p IPAddressDeny=any
  -p RestrictAddressFamilies=AF_UNIX -p PrivateDevices=yes -p DevicePolicy=closed
  -p ProtectSystem=strict -p ProtectHome=yes -p PrivateTmp=yes -p PrivateIPC=yes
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
  -p ProtectHome=yes -p PrivateTmp=yes -p PrivateIPC=yes -p PrivateDevices=yes -p DevicePolicy=closed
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
  systemd-run --quiet --wait --pipe --collect --service-type=exec --slice="$SLICE" \
    --unit="$unit" -p RuntimeMaxSec="$max" "$@"
}
job_unit() {  # $1 unit name suffix, $2 RuntimeMaxSec; the rest: --, command
  local suffix=$1 max=$2
  shift 2
  unit_run "krutrok-render-$id-$suffix" "$max" "${SANDBOX[@]}" \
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
kb() { numfmt --from=iec "$1" | awk '{print int($1 / 1024)}'; }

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
  if [ "$(date +%s)" -ge "$deadline" ]; then echo "the job ran past timeout_s"; return; fi
  if [ "$(mem_avail_kb)" -lt "$MEMORY_RESERVE_KB" ]; then echo "stopped: production needs the memory"; return; fi
  if [ "$(disk_free_kb)" -lt "$DISK_RESERVE_KB" ] || [ "$(inodes_free)" -lt "$INODE_RESERVE" ]; then
    echo "stopped: free disk fell below the reserve"; return
  fi
}
guarded() {  # run a phase in the background; poll guard() and stop all of this job's units
  local pid rc=0
  "$@" <&0 &
  pid=$!
  while kill -0 "$pid" 2>/dev/null; do
    [ -n "$stop_reason" ] || stop_reason=$(guard)
    # Repeated until the phase ends: a stop sent before systemd has created a unit does nothing.
    if [ -n "$stop_reason" ]; then systemctl stop "krutrok-render-$id-*.service" 2>/dev/null || true; fi
    sleep "$POLL"
  done
  wait "$pid" || rc=$?
  return "$rc"
}
stopped() {  # end a job that had to stop; a job that filled the disk also loses its cache
  local state=failed
  [ "$stop_reason" != cancelled ] || state=cancelled
  finish "$state" "$stop_reason"
  case $stop_reason in
    *disk*) rm -rf --one-file-system -- "${CACHES:?}/${CACHE_KEY:?}"; log "$id: dropped cache $CACHE_KEY to restore the disk reserve" ;;
  esac
}

drop_incoming() {  # $@ suffixes
  local s
  for s in "$@"; do rm -rf -- "${INCOMING:?}/${id:?}.$s" || true; done
}
finish() {  # $1 final state, $2 detail. Cleans the work tree and the spool; keeps the cache.
  job_unit clean 300 -- "$LIB/sandbox.sh" clean "$MNT" </dev/null >/dev/null 2>&1 || log "$id: cannot clean the work tree"
  rm -rf -- "${SPOOL:?}/${id:?}"
  drop_incoming cancel
  set_status "$1" "$2" "$result_bytes"
  log "$id: $1 $2"
}
phase_guard() {  # before the first phase: stop now if the job must stop
  stop_reason=$(guard)
  [ -z "$stop_reason" ] || { stopped; return 1; }
}
reject() {  # a job that never started: status only. $1 detail, $2 state (default rejected)
  set_status "${2:-rejected}" "$1"
  rm -rf -- "${SPOOL:?}/${id:?}"
  drop_incoming json patch cancel
  log "$id: rejected: $1"
}

run_job() {
  local n tool t s0 rc out ref k v result_dir="$JOBS/$id"
  jd=$result_dir commit="" steps="" stop_reason="" result_bytes="" deadline=0
  if [ -e "$jd" ] || [ -L "$jd" ]; then
    drop_incoming json patch
    log "$id: duplicate id ignored"
    return
  fi
  # Publish the directory and its acceptance status together. An interruption
  # before this rename does not turn a queued job into a false duplicate.
  jd=$(mktemp -d "$JOBS/.accept-$id.XXXXXX")
  install -d -o root -g "$GROUP" -m 2750 "$jd"
  install -m 0640 -g "$GROUP" /dev/null "$jd/log"
  set_status accepted ""
  sync "$jd/status.json" "$jd"
  mv -T -- "$jd" "$result_dir"
  sync "$JOBS"
  jd=$result_dir
  rm -rf -- "${SPOOL:?}/${id:?}"
  install -d -o root -g root -m 0755 "$SPOOL/$id"
  if [ -e "$INCOMING/$id.cancel" ]; then reject "cancelled before it started" cancelled; return; fi
  if [[ $id =~ $BROKER_ID_RE ]]; then
    # Reserved broker IDs use a single atomic bundle. Legacy CLI IDs still use
    # a plain spec and optional separate patch.
    if ! out=$(/usr/bin/python3 -I "$LIB/render_broker_queue.py" "$INCOMING/$id.json" \
      "$SPOOL/$id/job.json" "$SPOOL/$id/patch" "$SPEC_MAX" "$PATCH_MAX" 2>&1); then
      reject "$out"; return
    fi
  else
    if ! out=$("${HELPER[@]}" take "$INCOMING/$id.json" "$SPOOL/$id/job.json" "$SPEC_MAX" 2>&1); then
      reject "$out"; return
    fi
    if [ -e "$INCOMING/$id.patch" ] || [ -L "$INCOMING/$id.patch" ]; then
      if ! out=$("${HELPER[@]}" take "$INCOMING/$id.patch" "$SPOOL/$id/patch" "$PATCH_MAX" 2>&1); then
        reject "$out"; return
      fi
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
  # Leading underscore is reserved by the spec validator, so a legacy caller
  # cannot select a broker workspace or its retained HOME.
  if [[ $id =~ $BROKER_ID_RE ]]; then CACHE_KEY="_broker-$CACHE_KEY"; fi

  # Admission: wait (cancellable) until memory and disk allow the job.
  set_status waiting "for free memory and disk"
  local need_mem need_disk waited=0
  need_mem=$(($(kb "$MEMORY_MAX") + MEMORY_RESERVE_KB))
  need_disk=$((DISK_RESERVE_KB + RESULT_MAX / 1024 + SRC_MAX / 1024))
  until [ "$(mem_avail_kb)" -ge "$need_mem" ] && [ "$(disk_free_kb)" -ge "$need_disk" ] \
      && [ "$(inodes_free)" -ge "$INODE_RESERVE" ]; do
    if [ -e "$INCOMING/$id.cancel" ]; then reject "cancelled before it started" cancelled; return; fi
    if [ "$waited" -ge "$ADMISSION_WAIT" ]; then reject "the host had too little free memory or disk for $ADMISSION_WAIT s"; return; fi
    sleep 5
    waited=$((waited + 5))
  done
  deadline=$(($(date +%s) + JOB_TIMEOUT))

  # Every phase runs under guarded(): it is stopped (all of this job's units) on cancel, timeout or
  # a reserve breach, and the job then ends without publishing anything.
  phase_guard || return
  set_status preparing "fetching $COMMIT"
  if ! guarded phase_source "$COMMIT"; then
    [ -n "$stop_reason" ] || { finish failed "$(cat "$SPOOL/$id/why" 2>/dev/null || echo "cannot fetch the krutrok repo")"; return; }
  fi
  [ -z "$stop_reason" ] || { stopped; return; }
  commit=$(cat "$SPOOL/$id/commit")
  set_status preparing "unpacking $commit"
  install -d -o "$JOB_USER" -g "$JOB_USER" -m 0700 "$CACHES/$CACHE_KEY"
  touch "$CACHES/$CACHE_KEY"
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
    local checksum
    if checksum=$(sha256sum -- "$jd/result.tar.partial"); then
      [ -n "$stop_reason" ] || stop_reason=$(guard)
      if [ -n "$stop_reason" ]; then rm -f -- "${jd:?}/result.tar.partial"; stopped; return; fi
      printf '%s\n' "${checksum%% *}" >"$jd/result.sha256"
      chmod 0640 "$jd/result.tar.partial"
      mv -f "$jd/result.tar.partial" "$jd/result.tar"
    else
      rm -f -- "${jd:?}/result.tar.partial"
      result_bytes=""
      final=failed detail="${detail:+$detail; }no result: could not hash the archive"
    fi
  fi
  finish "$final" "$detail"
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
          rm -rf --one-file-system -- "${CACHES:?}/${d:?}"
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
  # A workspace outside the cache-key namespace (keys cannot start with "_").
  id=selftest-$$ CACHE_KEY=_selftest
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

POLL=${POLL:-1}
# Nothing of ours runs while we hold the lock: units left by a stopped dispatcher are stopped and
# their jobs marked failed. Whatever happens to this script, no unit of ours outlives it unguarded.
systemctl stop "$SLICE" || { log "could not stop previous runner units"; exit 1; }
trap 'systemctl stop "$SLICE" 2>/dev/null || true' EXIT
"${HELPER[@]}" recover "$JOBS"
find "${SPOOL:?}" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} + 2>/dev/null || true
if [ "${1:-}" = --self-test ]; then self_test; exit; fi
# Admission: only after install or verify has passed every check (they remove the marker first).
[ -f "$ETC/verified" ] || { log "admission is closed (not verified); queued jobs wait"; exit 0; }
# We hold the dispatcher lock. Any staging directory still present is from
# an earlier interrupted attempt and has never been published for readback.
find "${JOBS:?}" -mindepth 1 -maxdepth 1 -type d -name '.accept-*' -exec rm -rf -- {} +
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
done
