#!/bin/bash
# M5 heavy-job queue and shared memory ceiling (INFER-604). Runbook: docs/m5-jobs.md.
# Run as root, never from the worktree: first copy this script out of the accepted commit into a
# root-owned file, then name that commit's full SHA and the checkout (see docs/m5-jobs.md):
#
#   cd <checkout> && git checkout --detach <sha>
#   git --no-replace-objects cat-file blob <sha>:deploy/m5-jobs/install.sh | sudo tee /root/m5-jobs-install.sh >/dev/null
#   sudo bash /root/m5-jobs-install.sh install <sha> "$PWD"   # install, start, verify
#   sudo bash /root/m5-jobs-install.sh verify <sha> "$PWD"    # re-run every check (no change)
#   sudo bash /root/m5-jobs-install.sh remove                 # refuses while jobs run
#
# Every installed file is taken from the commit <sha> itself (git cat-file), never from worktree
# bytes; the checkout's HEAD must be <sha>, and this script refuses to run unless its own bytes
# equal <sha>'s copy.
#
# Installs (root-owned):
#   /usr/local/libexec/m5-jobs/{m5-jobd.py,m5job-exec.py,README}
#   /usr/local/bin/m5-job                         client (identity comes from the socket peer)
#   /etc/m5-jobs/policy.json                      projects, commands, limits (kept if present)
#   /etc/systemd/system/{m5jobs.slice,m5-jobd.service}
#   /var/lib/m5-jobs/work/<project>               0750 <account>, below root-owned 0755 parents
#   /usr/local/lib/m5-jobs/bin/                   0755 root: put the allow-listed commands here
# It changes no gateway, model, GPU, login slice or existing project unit. Jobs that were running
# elsewhere are not moved; PR 3 of INFER-604 moves krutrok and the project units.
set -euo pipefail
export LC_ALL=C PATH=/usr/sbin:/usr/bin:/sbin:/bin
SELF=$(readlink -f "${BASH_SOURCE[0]}")
LIBEXEC=/usr/local/libexec/m5-jobs
BIN=/usr/local/bin/m5-job
CMDDIR=/usr/local/lib/m5-jobs/bin
ETC=/etc/m5-jobs
STATE=/var/lib/m5-jobs
WORK=$STATE/work
UNITS=/etc/systemd/system
CG=/sys/fs/cgroup/m5jobs.slice
cmd=${1:-}
SHA=${2:-}
REPO=${3:-}
STAGE=""
cleanup() { [ -z "$STAGE" ] || rm -rf "$STAGE"; }
trap cleanup EXIT

die() { echo "ABORT: $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || die "run as root (sudo)"
command -v setfacl >/dev/null && command -v getfacl >/dev/null || die "setfacl/getfacl missing (apt install acl)"
[ -x /usr/bin/python3 ] || die "/usr/bin/python3 missing"

git_() { GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1 GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null \
  GIT_CONFIG_NOSYSTEM=1 git --no-pager --no-replace-objects -c core.fsmonitor=false \
  -c safe.directory="$REPO" -C "$REPO" "$@"; }

FILES=(deploy/m5-jobs/m5-jobd.py deploy/m5-jobs/m5job-exec.py deploy/m5-jobs/m5-job deploy/m5-jobs/policy.json
       deploy/m5-jobs/m5jobs.slice deploy/m5-jobs/m5-jobd.service docs/m5-jobs.md)

# Stage the reviewed files from commit $SHA into a private directory; nothing comes from the worktree.
stage() {
  [[ $SHA =~ ^[0-9a-f]{40}$ ]] || die "give the accepted commit's full 40-character SHA"
  [ -n "$REPO" ] && [ -d "$REPO" ] || die "give the checkout as the third argument"
  REPO=$(readlink -f "$REPO")
  local gd cd want d f
  want=${SUDO_UID:-0}
  [ -d "$REPO/.git" ] || die "$REPO is not a plain checkout root (worktrees are not accepted)"
  for d in "$REPO" "$(readlink -f "$REPO/.git")"; do
    case $(stat -c %u "$d") in 0|"$want") ;; *) die "$d belongs to another account; use your own checkout" ;; esac
  done
  gd=$(readlink -f "$(git_ rev-parse --absolute-git-dir)") \
    && cd=$(readlink -f "$(git_ rev-parse --path-format=absolute --git-common-dir)") || die "$REPO is not a git checkout"
  for d in "$REPO" "$gd" "$cd" "$cd/objects"; do
    case $(stat -c %u "$d") in 0|"$want") ;; *) die "$d belongs to another account; use your own checkout" ;; esac
  done
  [ "$(git_ rev-parse HEAD)" = "$SHA" ] || die "checkout HEAD is not $SHA"
  STAGE=$(mktemp -d /run/m5-jobs-stage.XXXXXX)
  chmod 0700 "$STAGE"
  git_ cat-file blob "$SHA:deploy/m5-jobs/install.sh" >"$STAGE/install.sh" || die "install.sh is not in $SHA"
  cmp -s "$STAGE/install.sh" "$SELF" || die "this installer differs from $SHA's copy; copy it out of the commit (docs/m5-jobs.md)"
  case $SELF in "$REPO"/*) die "run a root-owned copy of the installer, not the one in the checkout" ;; esac
  [ -f "$SELF" ] && [ "$(stat -c %u "$SELF")" = 0 ] || die "$SELF is not a root-owned file"
  (( (8#$(stat -c %a "$SELF") & 8#022) == 0 )) || die "$SELF is group- or world-writable"
  d=$(dirname "$SELF")
  [ "$(stat -c %u "$d")" = 0 ] && (( (8#$(stat -c %a "$d") & 8#022) == 0 )) || die "$d is not a root-only directory"
  for f in "${FILES[@]}"; do
    git_ cat-file blob "$SHA:$f" >"$STAGE/$(basename "$f")" || die "$f is not in $SHA"
  done
}

policy_get() {  # $1 key: values from the daemon's own validated parse of the live policy, one per line
  /usr/bin/python3 -I "$STAGE/m5-jobd.py" --policy "$ETC/policy.json" --policy-get "$1"
}

no_symlinks() {  # every existing path component must be a real directory, not a symlink
  local d
  for d in "$@"; do
    [ ! -L "$d" ] || die "$d is a symlink"
    [ ! -e "$d" ] || [ -d "$d" ] || die "$d is not a directory"
  done
}

# Preconditions before anything changes.
precheck() {
  local v
  v=$(systemctl --version | awk 'NR==1 {print $2}')
  [[ $v =~ ^[0-9]+$ ]] && [ "$v" -ge 257 ] || die "systemd $v is too old (need >= 257: PrivatePIDs= for every job, and systemd-run --expand-environment=no)"
  /usr/bin/python3 -I "$STAGE/m5-jobd.py" --policy "$STAGE/policy.json" --check-policy >/dev/null || die "the commit's policy.json is invalid"
  if [ -e "$ETC/policy.json" ]; then
    /usr/bin/python3 -I "$STAGE/m5-jobd.py" --policy "$ETC/policy.json" --check-policy || die "existing $ETC/policy.json is invalid; fix it first"
  fi
}

# The slice file's MemoryMax must equal the policy's ceiling (the daemon also refuses to start jobs otherwise).
check_ceiling() {
  local want got
  want=$(policy_get jobs_max_bytes) || return 1
  [[ $want =~ ^[0-9]+$ ]] || { echo "bad jobs_max_bytes"; return 1; }
  got=$(cat "$CG/memory.max" 2>/dev/null || echo missing)
  [ "$got" = "$want" ] || { echo "m5jobs.slice memory.max is $got, policy wants $want"; return 1; }
  [ "$(cat "$CG/memory.swap.max" 2>/dev/null)" = 0 ] || { echo "m5jobs.slice memory.swap.max is not 0"; return 1; }
}

# Root-owned parent chain for the work directories (INFER-604 §8): /var/lib/m5-jobs/work is 0755
# root; each project's directory belongs to its account, which can therefore never swap it for a
# symlink (it cannot write the parent).
make_workdirs() {
  local list dir acct
  no_symlinks /var/lib "$STATE" "$WORK" /usr/local/lib /usr/local/lib/m5-jobs "$CMDDIR"
  install -d -o root -g root -m 0755 "$WORK" "$CMDDIR"
  list=$(policy_get workdirs) || die "cannot read the workdirs from the policy"
  while read -r dir acct; do
    [ -n "$dir" ] || continue
    case $dir in "$WORK"/*) ;; *) die "workdir $dir is not under $WORK" ;; esac
    [[ ${dir#"$WORK"/} =~ ^[a-z][a-z0-9]*$ ]] || die "workdir $dir must be a direct child of $WORK"
    if ! id -u "$acct" >/dev/null 2>&1; then echo "account $acct does not exist: $dir not created"; continue; fi
    [ ! -L "$dir" ] || die "$dir is a symlink"
    install -d -o "$acct" -g "$(id -gn "$acct")" -m 0750 "$dir"
  done <<<"$list"
}

check_units_loaded() {
  local u fail=0 d
  for u in m5jobs.slice m5-jobd.service; do
    [ "$(systemctl show -p FragmentPath --value "$u")" = "$UNITS/$u" ] || { echo "$u is not loaded from $UNITS/$u"; fail=1; }
    [ "$(systemctl show -p NeedDaemonReload --value "$u")" = no ] || { echo "$u needs daemon-reload"; fail=1; }
    d=$(systemctl show -p DropInPaths --value "$u")
    [ -z "$d" ] || { echo "$u has drop-ins: $d"; fail=1; }
  done
  return "$fail"
}

PROBE_FAIL=0
probe() {  # $1 user, $2 test op, $3 path: 0 true, 1 false, 2 inconclusive (also sets PROBE_FAIL=1)
  local rc
  set +e; sudo -n -u "$1" /bin/sh -c 'if test "$1" "$2"; then exit 10; else exit 20; fi' _ "$2" "$3"; rc=$?; set -e
  case $rc in 10) return 0 ;; 20) return 1 ;; *) echo "INCONCLUSIVE (sudo rc=$rc): $1 test $2 $3" >&2; PROBE_FAIL=1; return 2 ;; esac
}

verify() {
  local fail=0 f u
  cmp -s "$STAGE/m5-jobd.py" "$LIBEXEC/m5-jobd.py" || { echo "DIFFERS from $SHA: $LIBEXEC/m5-jobd.py"; return 1; }
  cmp -s "$STAGE/m5job-exec.py" "$LIBEXEC/m5job-exec.py" || { echo "DIFFERS from $SHA: $LIBEXEC/m5job-exec.py"; fail=1; }
  cmp -s "$STAGE/m5-job" "$BIN" || { echo "DIFFERS from $SHA: $BIN"; fail=1; }
  for f in m5jobs.slice m5-jobd.service; do cmp -s "$STAGE/$f" "$UNITS/$f" || { echo "DIFFERS from $SHA: $UNITS/$f"; fail=1; }; done
  for f in "$LIBEXEC/m5-jobd.py" "$LIBEXEC/m5job-exec.py" "$BIN"; do
    [ "$(stat -c '%U:%G %a' "$f")" = "root:root 755" ] || { echo "$f not root 0755"; fail=1; }
  done
  [ "$(stat -c '%U %a' "$ETC/policy.json")" = "root 644" ] || { echo "policy.json not root 0644"; fail=1; }
  /usr/bin/python3 -I "$LIBEXEC/m5-jobd.py" --policy "$ETC/policy.json" --check-policy || { echo "policy.json invalid"; fail=1; }
  /usr/bin/python3 -I "$LIBEXEC/m5-jobd.py" --policy "$ETC/policy.json" --check-paths || { echo "unsafe workdir or command path"; fail=1; }
  check_units_loaded || fail=1
  systemctl is-active --quiet m5jobs.slice || { echo "m5jobs.slice not active"; fail=1; }
  systemctl is-enabled --quiet m5-jobd.service || { echo "m5-jobd not enabled"; fail=1; }
  systemctl is-active --quiet m5-jobd.service || { echo "m5-jobd not active: journalctl -u m5-jobd"; fail=1; }
  check_ceiling || fail=1
  # Ledger: fresh, regular, readable by every reader, writable by none.
  /usr/bin/python3 -I -c '
import json, os, stat, sys, time
fd = os.open(sys.argv[1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
st = os.fstat(fd)
assert stat.S_ISREG(st.st_mode) and st.st_size <= (1 << 20), "not a bounded regular file"
d = json.loads(os.read(fd, 1 << 20))
assert d["schema"] == "m5-jobs-ledger/v1", "schema"
assert time.time() - d["generated_at"] < 30, "ledger is stale"
print("ledger ok: %d running, %d queued" % (len(d["running"]), len(d["queue"])))
' /run/m5-jobs/public/ledger.json || { echo "ledger missing, stale or unreadable"; fail=1; }
  local readers clients
  readers=$(policy_get readers) && clients=$(policy_get clients) || { echo "cannot read the policy"; return 1; }
  PROBE_FAIL=0
  while read -r u; do
    [ -n "$u" ] && id -u "$u" >/dev/null 2>&1 || continue
    probe "$u" -r /run/m5-jobs/public/ledger.json || { echo "$u cannot read the ledger"; fail=1; }
    probe "$u" -w /run/m5-jobs/public/ledger.json && { echo "$u can write the ledger"; fail=1; }
    probe "$u" -x /run/m5-jobs/spool && { echo "$u can enter the spool"; fail=1; }
  done <<<"$readers"
  while read -r u; do
    [ -n "$u" ] && id -u "$u" >/dev/null 2>&1 || continue
    probe "$u" -w /run/m5-jobs/sock/jobd.sock || { echo "$u cannot use the queue socket"; fail=1; }
  done <<<"$clients"
  probe nobody -r /run/m5-jobs/public/ledger.json && { echo "nobody can read the ledger"; fail=1; }
  probe nobody -w /run/m5-jobs/sock/jobd.sock && { echo "nobody can use the queue socket"; fail=1; }
  [ "$PROBE_FAIL" = 0 ] || { echo "some access checks were inconclusive"; fail=1; }
  [ "$(stat -c '%U %a' /run/m5-jobs/spool)" = "root 700" ] || { echo "spool is not root 0700"; fail=1; }
  [ "$fail" = 0 ] || return 1
  echo "verify OK"
}

case $cmd in
  install)
    stage
    precheck
    no_symlinks /usr/local/libexec "$LIBEXEC" "$ETC" /usr/local/lib/m5-jobs /var/lib "$STATE" "$WORK"
    install -d -o root -g root -m 0755 "$LIBEXEC" "$ETC" /usr/local/lib/m5-jobs
    install -o root -g root -m 0755 "$STAGE/m5-jobd.py" "$LIBEXEC/m5-jobd.py"
    install -o root -g root -m 0755 "$STAGE/m5job-exec.py" "$LIBEXEC/m5job-exec.py"
    install -o root -g root -m 0644 "$STAGE/m5-jobs.md" "$LIBEXEC/README"
    install -o root -g root -m 0755 "$STAGE/m5-job" "$BIN"
    if [ -e "$ETC/policy.json" ]; then
      cmp -s "$STAGE/policy.json" "$ETC/policy.json" || echo "keeping existing $ETC/policy.json (differs from $SHA)"
    else
      install -o root -g root -m 0644 "$STAGE/policy.json" "$ETC/policy.json"
    fi
    install -d -o root -g root -m 0755 "$STATE"
    make_workdirs
    install -o root -g root -m 0644 "$STAGE/m5jobs.slice" "$UNITS/m5jobs.slice"
    install -o root -g root -m 0644 "$STAGE/m5-jobd.service" "$UNITS/m5-jobd.service"
    systemctl daemon-reload
    check_units_loaded || die "units not loaded cleanly; nothing was started"
    systemctl start m5jobs.slice
    check_ceiling || die "the slice ceiling does not match the policy; nothing was started"
    # Restart (not only start): an upgrade must run the new daemon. Running jobs live in
    # m5jobs.slice and /run/m5-jobs survives the restart (RuntimeDirectoryPreserve=restart).
    systemctl enable m5-jobd.service
    systemctl restart m5-jobd.service
    sleep 2
    if ! verify; then
      systemctl disable --now m5-jobd.service || true
      die "verify failed; m5-jobd was stopped again (the slice stays, it holds no jobs)"
    fi
    echo "== Queue:"
    "$BIN" queue || true
    ;;
  verify) stage; verify || die "verify failed" ;;
  remove)
    slice_busy() { [ "$(awk '/^populated/ {print $2}' "$CG/cgroup.events" 2>/dev/null)" = 1 ]; }
    slice_busy && die "jobs are still running in m5jobs.slice; cancel them first (m5-job queue / m5-job cancel)"
    # A granted lease can sit between krutrok steps with an empty slice: the ledger says so.
    if [ -f /run/m5-jobs/public/ledger.json ] && ! /usr/bin/python3 -I -c '
import json, sys
sys.exit(1 if json.load(open(sys.argv[1])).get("running") else 0)' /run/m5-jobs/public/ledger.json; then
      die "the ledger lists running jobs or granted leases; wait for them or cancel them first"
    fi
    systemctl disable --now m5-jobd.service
    ! systemctl is-active --quiet m5-jobd.service || die "m5-jobd did not stop"
    # Nothing can start now; re-check that nothing started in between.
    slice_busy && die "a job started while m5-jobd was stopping; it is stopped now, cancel the job and re-run remove"
    systemctl stop m5jobs.slice
    ! systemctl is-active --quiet m5jobs.slice || die "m5jobs.slice did not stop"
    rm -f "$UNITS/m5jobs.slice" "$UNITS/m5-jobd.service" "$BIN"
    systemctl daemon-reload
    rm -rf "$LIBEXEC"
    echo "removed (kept $ETC/policy.json, $STATE/state.json and $WORK; delete them by hand if wanted)"
    ;;
  *) echo "usage: sudo bash $0 install <sha> <checkout>|verify <sha> <checkout>|remove" >&2; exit 2 ;;
esac
