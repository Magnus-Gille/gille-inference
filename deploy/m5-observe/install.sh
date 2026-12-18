#!/bin/bash
# Read-only M5 host observer (INFER-594). Runbook: docs/m5-observe.md.
# Run as root, never from the worktree: first copy this script out of the accepted commit into a
# root-owned file, then name that commit's full SHA and the checkout (see docs/m5-observe.md):
#
#   cd <checkout> && git checkout --detach <sha>
#   git --no-replace-objects cat-file blob <sha>:deploy/m5-observe/install.sh | sudo tee /root/m5-observe-install.sh >/dev/null
#   sudo bash /root/m5-observe-install.sh install <sha> "$PWD"   # install, start, verify
#   sudo bash /root/m5-observe-install.sh verify <sha> "$PWD"    # re-run every check (no change)
#   sudo bash /root/m5-observe-install.sh probe <sha> "$PWD"     # active isolation probe (starts a
#                                                                 # transient process, runs the collector)
#   sudo bash /root/m5-observe-install.sh remove                 # stop and remove; keeps no snapshot
#
# Every installed file is taken from the commit <sha> itself (git show), never from worktree
# bytes; the checkout's HEAD must be <sha>, and this script refuses to run unless its own bytes
# equal <sha>'s copy. The collector runs as the dedicated system account
# m5-observe (created here, no login, no home) with only CAP_DAC_READ_SEARCH and CAP_SYS_PTRACE
# for reading other processes, plus the systemd-journal group; it is not root.
#
# Installs (root-owned):
#   /usr/local/libexec/m5-observe/collect.py   the collector (byte-identical to <sha>)
#   /etc/m5-observe/policy.json                supervised units and thresholds (kept if present)
#   /etc/systemd/system/m5-observe.{service,timer}
#   /etc/apparmor.d/m5-observe-collector       the collector's AppArmor profile, loaded in enforce
#                                              mode: ptrace "read" only, no memory, environment or
#                                              other mount namespaces (INFER-631)
#   /usr/local/libexec/m5-observe/notify.py    owner push for critical alerts (INFER-616)
#   /etc/systemd/system/m5-observe-notify.{service,timer}, account m5-notify (no capabilities)
#   /etc/m5-observe/notify.env                 root 0600: only RATATOSKR_SEND_API_KEY,
#                                              RATATOSKR_OWNER_CHAT_ID copied from
#                                              NOTIFY_ENV_FROM (default the gateway env file) when absent
#   /var/lib/m5-observe/                       snapshot.json, snapshot.txt, history.jsonl,
#                                              alerts.jsonl; 0750 m5-observe, read-only ACL per reader
# Readers (READERS, default "claude-op gille-gateway magnus") get read access through a POSIX ACL,
# so claude-op keeps its single group (INFER-540). The collector never kills, stops or writes
# anything outside /var/lib/m5-observe; it touches no gateway, model, GPU or container.
shopt -s extglob  # remove: label patterns
set -euo pipefail
export LC_ALL=C PATH=/usr/sbin:/usr/bin:/sbin:/bin
SELF=$(readlink -f "${BASH_SOURCE[0]}")
SVC_USER=m5-observe
NOTIFY_USER=m5-notify
READERS="${READERS:-claude-op gille-gateway magnus} $NOTIFY_USER"
NOTIFY_ENV_FROM=${NOTIFY_ENV_FROM:-/etc/gille-inference/gateway/gateway.env}
NOTIFY_STATE=/var/lib/m5-observe-notify
LIBEXEC=/usr/local/libexec/m5-observe
ETC=/etc/m5-observe
STATE=/var/lib/m5-observe
UNITS=/etc/systemd/system
PROFILE_NAME=m5-observe-collector
PROFILE=/etc/apparmor.d/$PROFILE_NAME
PROBE_UNIT=m5-observe-isolation-probe.service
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
# One installer operation at a time (install, verify, probe, remove): remove's stop checks must stay
# true until the profile is unloaded, which an overlapping install could otherwise break (INFER-631).
# The lock is released when this process exits.
case $cmd in
  install|verify|probe|remove)
    exec 9>/run/m5-observe-install.lock || die "cannot open /run/m5-observe-install.lock"
    flock -n 9 || die "another m5-observe install/verify/probe/remove is running" ;;
esac
# The collector's memory isolation is an AppArmor profile (INFER-631): without enforcing AppArmor
# the unit would not start, so refuse before anything changes.
apparmor_ready() {
  command -v apparmor_parser >/dev/null || { echo "apparmor_parser missing (apt install apparmor)"; return 1; }
  [ "$(cat /sys/module/apparmor/parameters/enabled 2>/dev/null)" = Y ] || { echo "AppArmor is not enabled in the kernel"; return 1; }
  [ -r /sys/kernel/security/apparmor/profiles ] || { echo "AppArmor securityfs is not readable"; return 1; }
  # The profile must come back after a reboot: apparmor.service loads /etc/apparmor.d.
  systemctl is-enabled --quiet apparmor.service || { echo "apparmor.service is not enabled (the profile would not load after a reboot)"; return 1; }
}

read -r -a READER_LIST <<<"$READERS"   # no glob expansion
for u in "${READER_LIST[@]}"; do [[ $u =~ ^[a-z_][a-z0-9_-]*$ ]] || die "bad reader name: $u"; done
PROBE_FAIL=0
# Replacement refs could make `git show <sha>:f` return bytes that are not the reviewed commit's.
# Root reads the commit with `git cat-file blob` (never `git show`, which runs textconv drivers from
# repository config), with global/system config ignored and no pager or replacement objects.
git_() { GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1 GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null \
  GIT_CONFIG_NOSYSTEM=1 git --no-pager --no-replace-objects -c core.fsmonitor=false \
  -c safe.directory="$REPO" -C "$REPO" "$@"; }
# Stage the reviewed files from commit $SHA into a private directory; nothing comes from the worktree.
stage() {
  [[ $SHA =~ ^[0-9a-f]{40}$ ]] || die "give the accepted commit's full 40-character SHA"
  [ -n "$REPO" ] && [ -d "$REPO" ] || die "give the checkout as the third argument"
  REPO=$(readlink -f "$REPO")
  # Only a checkout of root or the invoking owner: another account could forge loose objects or
  # repository config that root would read (e.g. an agent's checkout). Checked before git runs.
  local gd cd want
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
  STAGE=$(mktemp -d /run/m5-observe-stage.XXXXXX)
  chmod 0700 "$STAGE"
  # The running installer must be the reviewed one, and must not run from the (user-writable) worktree.
  git_ cat-file blob "$SHA:deploy/m5-observe/install.sh" >"$STAGE/install.sh" || die "install.sh is not in $SHA"
  cmp -s "$STAGE/install.sh" "$SELF" || die "this installer differs from $SHA's copy; copy it out of the commit (docs/m5-observe.md)"
  case $SELF in "$REPO"/*) die "run a root-owned copy of the installer, not the one in the checkout" ;; esac
  [ -f "$SELF" ] && [ "$(stat -c %u "$SELF")" = 0 ] || die "$SELF is not a root-owned file"
  (( (8#$(stat -c %a "$SELF") & 8#022) == 0 )) || die "$SELF is group- or world-writable"
  local d; d=$(dirname "$SELF")
  [ "$(stat -c %u "$d")" = 0 ] && (( (8#$(stat -c %a "$d") & 8#022) == 0 )) || die "$d is not a root-only directory"
  local f
  for f in deploy/m5-observe/collect.py deploy/m5-observe/policy.json deploy/m5-observe/m5-observe.service \
           deploy/m5-observe/m5-observe.timer deploy/m5-observe/notify.py \
           deploy/m5-observe/m5-observe-notify.service deploy/m5-observe/m5-observe-notify.timer \
           deploy/m5-observe/m5-observe-collector.apparmor docs/m5-observe.md; do
    git_ cat-file blob "$SHA:$f" >"$STAGE/$(basename "$f")" || die "$f is not in $SHA"
  done
}

READER_OK=()
find_readers() {
  READER_OK=()
  for u in "${READER_LIST[@]}"; do
    if id -u "$u" >/dev/null 2>&1; then READER_OK+=("$u")
    elif [ "$u" != "$NOTIFY_USER" ]; then echo "reader $u does not exist: skipped" >&2; fi
  done
}
find_readers

# Root changes only the state directory itself (a real directory in root-owned /var/lib, which the
# observer cannot replace). Its files belong to the observer account, which could swap one for a
# symlink at any time, so they are adjusted as that account (runuser), never as root.
set_acl() {
  local spec="" dspec="" fspec="" u
  [ -d "$STATE" ] && [ ! -L "$STATE" ] || die "$STATE is not a directory"
  for u in "${READER_OK[@]}"; do spec+="u:$u:rx,"; dspec+="d:u:$u:r,"; fspec+="u:$u:r,"; done
  setfacl -b "$STATE"
  [ -z "$spec" ] || setfacl -m "${spec%,}" "$STATE"
  [ -z "$dspec" ] || setfacl -m "${dspec}d:m::r,d:g::---,d:o::---" "$STATE"
  # Existing files (a previous install): same readers, read only, set by the file owner.
  as_svc find "$STATE" -maxdepth 1 -type f -exec setfacl -P -b {} + -exec chmod 0600 {} +
  [ -z "$fspec" ] || as_svc find "$STATE" -maxdepth 1 -type f -exec setfacl -P -m "${fspec%,}" {} +
}

# Stop a previous install; abort before any file is written if a loaded unit cannot be stopped.
quiesce() {
  local u
  for u in m5-observe-notify.timer m5-observe-notify.service m5-observe.timer m5-observe.service; do
    [ "$(systemctl show -p LoadState --value "$u")" = not-found ] && continue
    if [[ $u == *.timer ]]; then
      systemctl disable --now "$u" || die "cannot stop $u; nothing was changed"
    else
      systemctl stop "$u" || die "cannot stop $u; nothing was changed"
    fi
    ! systemctl is-active --quiet "$u" || die "$u is still active; nothing was changed"
  done
}

# Run a command as the observer account, from / (it cannot enter the caller's directory).
as_svc() { (cd / && runuser -u "$SVC_USER" -- "$@"); }

# Run `test <op> <path>` as <user>: returns 0 (true) or 1 (false); a failing sudo aborts verify.
probe() {
  local rc
  set +e; sudo -n -u "$1" /bin/sh -c 'if test "$1" "$2"; then exit 10; else exit 20; fi' _ "$2" "$3"; rc=$?; set -e
  case $rc in 10) return 0 ;; 20) return 1 ;; *) echo "INCONCLUSIVE (sudo rc=$rc): $1 test $2 $3" >&2; PROBE_FAIL=1; return 2 ;; esac
}

# A service account must be an unprivileged system account with only its own group.
check_account() {
  local uid a=${1:-$SVC_USER}
  uid=$(id -u "$a" 2>/dev/null) || { echo "$a does not exist"; return 1; }
  [ "$uid" != 0 ] && [ "$uid" -lt 1000 ] || { echo "$a has uid $uid (want a system uid, not 0)"; return 1; }
  [ "$(id -nG "$a")" = "$a" ] \
    || { echo "$a has extra groups (journal access comes from the unit only)"; return 1; }
  # `sudo -l -U` exits nonzero for an account without rights: capture, then accept only the denial.
  local out
  set +e; out=$(sudo -n -l -U "$a" 2>&1); set -e
  case $out in
    *"is not allowed to run sudo"*) ;;
    *) echo "$a may have sudo rights (sudo -l -U did not deny)"; return 1 ;;
  esac
}

# The notifier's credential: only the Ratatoskr lines, taken once from NOTIFY_ENV_FROM (read
# without following a symlink) into the private stage, before anything is stopped or changed;
# install_notify_env later puts it into a root-only file. Never printed.
NOTIFY_ENV_STAGED=0
stage_notify_env() {
  [ ! -L "$ETC/notify.env" ] || die "$ETC/notify.env is a symlink; nothing was changed"
  if [ -e "$ETC/notify.env" ]; then echo "keeping existing $ETC/notify.env"; return 0; fi
  local tmp="$STAGE/notify.env"
  (umask 077 && : >"$tmp")
  if ! /usr/bin/python3 -I -c '
import os, re, stat, sys
fd = os.open(sys.argv[1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
st = os.fstat(fd)
assert stat.S_ISREG(st.st_mode) and st.st_size <= (1 << 20), "not a bounded regular file"
text = os.read(fd, 1 << 20).decode("utf-8", "replace")
want = ("RATATOSKR_SEND_API_KEY", "RATATOSKR_OWNER_CHAT_ID")  # never a URL from a shared env file
got = {}
for line in text.splitlines():
    m = re.match(r"^(?:export\s+)?([A-Z_]+)=(.*)$", line.strip())
    if m and m.group(1) in want:
        got[m.group(1)] = m.group(2).strip().strip("\"").strip("\x27")
if not got.get("RATATOSKR_SEND_API_KEY") or not got.get("RATATOSKR_OWNER_CHAT_ID", "").lstrip("-").isdigit():
    sys.exit("missing RATATOSKR_SEND_API_KEY or numeric RATATOSKR_OWNER_CHAT_ID")
if not all(c.isprintable() for k in want for c in got[k]):
    sys.exit("a Ratatoskr value has a non-printable character")
with open(sys.argv[2], "w") as f:
    for k in want:
        f.write("%s=%s\n" % (k, got[k]))
' "$NOTIFY_ENV_FROM" "$tmp"; then
    rm -f "$tmp"
    die "cannot take the Ratatoskr credential from NOTIFY_ENV_FROM=$NOTIFY_ENV_FROM; nothing was changed"
  fi
  NOTIFY_ENV_STAGED=1
}
install_notify_env() {
  [ "$NOTIFY_ENV_STAGED" = 1 ] || return 0
  [ ! -e "$ETC/notify.env" ] && [ ! -L "$ETC/notify.env" ] || { echo "WARNING: $ETC/notify.env appeared during install" >&2; return 1; }
  install -o root -g root -m 0600 "$STAGE/notify.env" "$ETC/notify.env" || { echo "WARNING: cannot write $ETC/notify.env" >&2; return 1; }
  echo "created $ETC/notify.env (root 0600) from $NOTIFY_ENV_FROM"
}

# Both units must load from the files installed here, with no pending reload.
check_units_loaded() {
  local u fail=0
  for u in "$@"; do
    [ "$(systemctl show -p FragmentPath --value "$u")" = "$UNITS/$u" ] || { echo "$u is not loaded from $UNITS/$u"; fail=1; }
    [ "$(systemctl show -p NeedDaemonReload --value "$u")" = no ] || { echo "$u needs daemon-reload"; fail=1; }
  done
  return "$fail"
}

# The notifier's own checks. A failure here disables only the notifier, never the observer.
verify_notify() {
  local fail=0 f d
  cmp -s "$STAGE/notify.py" "$LIBEXEC/notify.py" || { echo "DIFFERS from $SHA: $LIBEXEC/notify.py"; return 1; }
  for f in m5-observe-notify.service m5-observe-notify.timer; do
    cmp -s "$STAGE/$f" "$UNITS/$f" || { echo "DIFFERS from $SHA: $UNITS/$f"; fail=1; }
  done
  check_units_loaded m5-observe-notify.service m5-observe-notify.timer || fail=1
  d=$(systemctl show -p DropInPaths --value m5-observe-notify.service m5-observe-notify.timer) || { echo "systemctl show failed"; fail=1; }
  [ -z "$(printf %s "$d" | tr -d '\n')" ] || { echo "drop-ins change the notifier units: $d"; fail=1; }
  [ "$(systemctl show -p User --value m5-observe-notify.service)" = "$NOTIFY_USER" ] || { echo "notifier does not run as $NOTIFY_USER"; fail=1; }
  [ -z "$(systemctl show -p CapabilityBoundingSet --value m5-observe-notify.service)" ] || { echo "notifier has capabilities"; fail=1; }
  [ "$(systemctl show -p LimitCORE --value m5-observe-notify.service)" = 0 ] || { echo "notifier may write core dumps"; fail=1; }
  check_account "$NOTIFY_USER" || fail=1
  [ "$(stat -c '%U:%G %a' "$LIBEXEC/notify.py")" = "root:root 755" ] || { echo "notify.py not root 0755"; fail=1; }
  [ -f "$ETC/notify.env" ] && [ ! -L "$ETC/notify.env" ] && [ "$(stat -c '%U:%G %a' "$ETC/notify.env")" = "root:root 600" ] \
    || { echo "$ETC/notify.env missing or not root 0600"; fail=1; }
  probe "$NOTIFY_USER" -r "$STATE/snapshot.json" || { echo "$NOTIFY_USER cannot read the snapshot"; fail=1; }
  systemctl is-enabled --quiet m5-observe-notify.timer || { echo "notify timer not enabled"; fail=1; }
  systemctl is-active --quiet m5-observe-notify.timer || { echo "notify timer not active"; fail=1; }
  # It has delivered at least once (the state exists only after an accepted message). A later
  # failed send is retried by the next run: reported, not fatal.
  # Checked as the notifier account without following links, as notify.py reads it (INFER-624).
  if [ -L "$NOTIFY_STATE" ] || [ ! -d "$NOTIFY_STATE" ]; then
    echo "$NOTIFY_STATE is missing or a symlink"; fail=1
  elif ! (cd / && runuser -u "$NOTIFY_USER" -- /usr/bin/python3 -I -c '
import json, os, stat, sys
fd = os.open(sys.argv[1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
st = os.fstat(fd)
if not stat.S_ISREG(st.st_mode) or st.st_size > (1 << 20): sys.exit(1)
with os.fdopen(fd, "rb") as f: d = json.loads(f.read())
sys.exit(0 if isinstance(d, dict) and isinstance(d.get("sent"), dict) else 1)
' "$NOTIFY_STATE/state.json") 2>/dev/null; then
    echo "the notifier has never delivered a message: journalctl -u m5-observe-notify"; fail=1
  elif [ -e "$NOTIFY_STATE/reinstalled" ] || [ -L "$NOTIFY_STATE/reinstalled" ]; then
    echo "the notifier has not delivered since the reinstall: journalctl -u m5-observe-notify"; fail=1
  fi
  [ "$(systemctl show -p Result --value m5-observe-notify.service)" = success ] \
    || echo "WARNING: last notify run failed (retried each minute): journalctl -u m5-observe-notify" >&2
  [ "$fail" = 0 ] && [ "$PROBE_FAIL" = 0 ] || return 1
  echo "notifier verify OK"
}

verify() {
  local fail=0 u f
  # Never execute an installed collector that is not the reviewed one.
  cmp -s "$STAGE/collect.py" "$LIBEXEC/collect.py" || { echo "DIFFERS from $SHA: $LIBEXEC/collect.py"; return 1; }
  for f in m5-observe.service m5-observe.timer; do cmp -s "$STAGE/$f" "$UNITS/$f" || { echo "DIFFERS from $SHA: $UNITS/$f"; fail=1; }; done
  [ "$(systemctl show -p User --value m5-observe.service)" = "$SVC_USER" ] || { echo "service does not run as $SVC_USER"; fail=1; }
  check_account || fail=1
  check_units_loaded m5-observe.service m5-observe.timer || fail=1
  /usr/bin/python3 -I "$STAGE/collect.py" --check-policy || { echo "policy.json has invalid keys"; fail=1; }
  [ "$(stat -c '%U:%G %a' "$LIBEXEC/collect.py")" = "root:root 755" ] || { echo "collect.py not root 0755"; fail=1; }
  [ "$(stat -c '%U %a' "$ETC/policy.json")" = "root 644" ] || { echo "policy.json not root 0644"; fail=1; }
  /usr/bin/python3 -I -c 'import json,sys; json.load(open(sys.argv[1]))' "$ETC/policy.json" || { echo "policy.json invalid"; fail=1; }
  local dropins caps amb
  dropins=$(systemctl show -p DropInPaths --value m5-observe.service m5-observe.timer) || { echo "systemctl show failed"; fail=1; }
  [ -z "$(printf %s "$dropins" | tr -d '\n')" ] || { echo "drop-ins change the units: $dropins"; fail=1; }
  systemctl is-enabled --quiet m5-observe.timer || { echo "timer not enabled"; fail=1; }
  systemctl is-active --quiet m5-observe.timer || { echo "timer not active"; fail=1; }
  [ "$(systemctl show -p Result --value m5-observe.service)" = success ] || { echo "last run failed: journalctl -u m5-observe"; fail=1; }
  # The state directory itself: a real directory, observer-owned, 0750.
  [ -d "$STATE" ] && [ ! -L "$STATE" ] || { echo "$STATE is not a directory"; return 1; }
  [ "$(stat -c '%U:%G %a' "$STATE")" = "$SVC_USER:$SVC_USER 750" ] || { echo "$STATE not $SVC_USER:$SVC_USER 0750"; fail=1; }
  # Its files belong to the observer, which could swap them for symlinks: read them as that
  # account, never as root (no symlink followed, regular files only, bounded).
  as_svc /usr/bin/python3 -I -c '
import json, os, stat, sys, time
fd = os.open(sys.argv[1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
st = os.fstat(fd)
assert stat.S_ISREG(st.st_mode) and st.st_size <= (16 << 20), "not a bounded regular file"
age = time.time() - st.st_mtime
assert age <= 180, "snapshot is %ds old" % age
with os.fdopen(fd, "rb") as f:
    s = json.loads(f.read(16 << 20))
assert s["schema"] == "m5-observe/v1"
print("snapshot ok:", s["generated_at"], len(s["processes"]), "processes,", len(s["alerts"]), "alerts")
' "$STATE/snapshot.json" || { echo "snapshot missing, stale or unreadable"; fail=1; }
  # Readers may read every file and write none; nobody may read anything. Each probe must give a
  # definite answer: a failing sudo is inconclusive and fails the check.
  local names
  # Temp files of a run in progress (the timer keeps running) come and go: not checked.
  names=$(as_svc find "$STATE" -maxdepth 1 -mindepth 1 ! -name '*.tmp' -printf '%f\n') || { echo "cannot list $STATE"; fail=1; }
  for f in snapshot.json snapshot.txt history.jsonl alert-state.json; do
    grep -qxF "$f" <<<"$names" || { echo "missing $STATE/$f"; fail=1; }
  done
  for u in "${READER_OK[@]}"; do
    probe "$u" -w "$STATE" && { echo "$u can write $STATE"; fail=1; }
    while IFS= read -r f; do
      [ -n "$f" ] || continue
      probe "$u" -r "$STATE/$f" || { echo "$u cannot read $f"; fail=1; }
      probe "$u" -w "$STATE/$f" && { echo "$u can write $f"; fail=1; }
    done <<<"$names"
  done
  probe nobody -x "$STATE" && { echo "nobody can enter $STATE"; fail=1; }
  probe nobody -r "$STATE/snapshot.json" && { echo "nobody can read the snapshot"; fail=1; }
  # The unit's capabilities: exactly the two read capabilities, nothing else.
  caps=$(systemctl show -p CapabilityBoundingSet --value m5-observe.service) || { echo "systemctl show failed"; fail=1; }
  amb=$(systemctl show -p AmbientCapabilities --value m5-observe.service) || { echo "systemctl show failed"; fail=1; }
  [ "$(tr ' ' '\n' <<<"$caps" | sort | xargs)" = "cap_dac_read_search cap_sys_ptrace" ] || { echo "unit bounding set is not exactly the two read caps: $caps"; fail=1; }
  [ "$(tr ' ' '\n' <<<"$amb" | sort | xargs)" = "cap_dac_read_search cap_sys_ptrace" ] || { echo "unit ambient set is not exactly the two read caps: $amb"; fail=1; }
  # The memory boundary (INFER-631): the reviewed profile, loaded in enforce mode, attached by the
  # unit, and a behavioural probe that the running collector cannot open the notifier's memory.
  apparmor_ready || fail=1
  cmp -s "$STAGE/m5-observe-collector.apparmor" "$PROFILE" || { echo "DIFFERS from $SHA: $PROFILE"; fail=1; }
  grep -qxF "$PROFILE_NAME (enforce)" /sys/kernel/security/apparmor/profiles || { echo "profile $PROFILE_NAME is not loaded in enforce mode"; fail=1; }
  local aa
  aa=$(systemctl show -p AppArmorProfile --value m5-observe.service) || aa=""
  # Shown as "[<ignore flag> ]<name>": the profile must be required, not "-" (ignored if missing).
  [[ $aa =~ ^((0|no|false)\ )?$PROFILE_NAME$ ]] || { echo "m5-observe.service does not require $PROFILE_NAME: '$aa'"; fail=1; }
  # Read-only here: the latest snapshot must show the confined collector refusing pid 1. The
  # active probe against a notifier-account process runs in install and in `probe`.
  as_svc /usr/bin/python3 -I -c '
import json, os, stat, sys
fd = os.open(sys.argv[1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
assert stat.S_ISREG(os.fstat(fd).st_mode)
with os.fdopen(fd, "rb") as f:
    iso = json.loads(f.read(16 << 20)).get("isolation") or {}
pid1 = next((p for p in iso.get("probes", []) if p.get("pid") == 1), {})
ok = (iso.get("confined") and not iso.get("opened") and pid1.get("mem") == "blocked"
      and pid1.get("environ") == "blocked" and pid1.get("fd_list") is True)
print("snapshot isolation: confined=%s opened=%s pid1 mem=%s environ=%s fd_list=%s" % (
    iso.get("confined"), iso.get("opened"), pid1.get("mem"), pid1.get("environ"), pid1.get("fd_list")))
sys.exit(0 if ok else 1)
' "$STATE/snapshot.json" || { echo "the last snapshot does not show the collector isolated"; fail=1; }
  [ "$fail" = 0 ] && [ "$PROBE_FAIL" = 0 ] || return 1
  echo "verify OK"
}

# Start a sleeping process as the notifier account (the identity whose memory holds the Ratatoskr
# key while notify.py runs), run the collector once, and require its snapshot to show that it
# probed that process and the kernel refused /proc/<pid>/mem and /proc/<pid>/environ, while its
# fd list (the observer's legitimate read) stayed readable. Also pid 1. Never reads memory: the
# collector only opens and closes, and fails loudly if an open succeeds.
isolation_probe() {
  local pid rc=1 i target
  if id -u "$NOTIFY_USER" >/dev/null 2>&1; then
    systemctl stop "$PROBE_UNIT" 2>/dev/null || true
    systemctl reset-failed "$PROBE_UNIT" 2>/dev/null || true
    systemd-run --quiet --unit="$PROBE_UNIT" --uid="$NOTIFY_USER" --gid="$NOTIFY_USER" \
      -p NoNewPrivileges=yes -p CapabilityBoundingSet= -p RuntimeMaxSec=170 -p MemoryMax=16M \
      /usr/bin/sleep 160 || { echo "cannot start the isolation probe target"; return 1; }
    pid=$(systemctl show -p MainPID --value "$PROBE_UNIT")
    [[ $pid =~ ^[1-9][0-9]*$ ]] || { echo "isolation probe target has no pid"; systemctl stop "$PROBE_UNIT" || true; return 1; }
    target=$pid
  else
    echo "WARNING: $NOTIFY_USER does not exist: isolation probed against pid 1 only" >&2
    target=1
  fi
  # A collector run already in progress when the target started cannot have probed it: retry.
  for i in 1 2 3; do
    systemctl start m5-observe.service || { echo "collector run failed: journalctl -u m5-observe"; rc=1; break; }
    set +e
    as_svc /usr/bin/python3 -I -c '
import json, os, stat, sys
fd = os.open(sys.argv[1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
st = os.fstat(fd)
assert stat.S_ISREG(st.st_mode) and st.st_size <= (16 << 20), "not a bounded regular file"
with os.fdopen(fd, "rb") as f:
    iso = json.loads(f.read(16 << 20)).get("isolation") or {}
target = int(sys.argv[2])
probe = next((p for p in iso.get("probes", []) if p.get("pid") == target), None)
if probe is None:
    sys.exit(3)
want = {"mem": "blocked", "environ": "blocked", "fd_list": True}
# The target and pid 1 must be proven; a real notifier run that exited mid-scan ("gone") does not
# fail verify, but any successful open does.
pid1 = next((p for p in iso.get("probes", []) if p.get("pid") == 1), {})
bad = ["%s=%s" % (k, probe.get(k)) for k, v in want.items() if probe.get(k) != v]
bad += ["pid1 %s=%s" % (k, pid1.get(k)) for k, v in want.items() if pid1.get(k) != v]
if not iso.get("confined") or bad or iso.get("opened"):
    print("collector isolation NOT proven: confined=%s ok=%s opened=%s target %d %s" % (
        iso.get("confined"), iso.get("ok"), iso.get("opened"), target, " ".join(bad)))
    sys.exit(1)
print("isolation ok: %s; pid %d (%s) mem/environ refused, fd list readable" % (iso.get("profile"), target, probe.get("user")))
' "$STATE/snapshot.json" "$target"
    rc=$?
    set -e
    [ "$rc" = 3 ] || break
  done
  [ "$target" = 1 ] || systemctl stop "$PROBE_UNIT" || true
  [ "$rc" = 3 ] && echo "the collector never probed the isolation target pid $target"
  [ "$rc" = 0 ]
}

case $cmd in
  install)
    stage
    # Static preconditions before anything changes: a policy the collector would ignore is refused.
    if [ -e "$ETC/policy.json" ]; then
      /usr/bin/python3 -I "$STAGE/collect.py" --root "" --check-policy \
        || die "existing $ETC/policy.json has invalid keys; fix it first"
    fi
    # The notifier's credential and an existing notifier account are checked before anything is
    # stopped: a problem there changes nothing.
    apparmor_ready || die "the collector's AppArmor boundary cannot be installed; nothing was changed"
    apparmor_parser -Q -K "$STAGE/m5-observe-collector.apparmor" || die "the AppArmor profile does not parse; nothing was changed"
    stage_notify_env
    if id -u "$NOTIFY_USER" >/dev/null 2>&1; then
      check_account "$NOTIFY_USER" || die "notifier account check failed; nothing was changed"
    fi
    NOTIFY_OK=1
    # Quiesce a previous install: no timer tick or queued start may run the unit while its files and
    # drop-ins are replaced and before they are validated below.
    quiesce
    if ! id -u "$SVC_USER" >/dev/null 2>&1; then
      useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$SVC_USER"
    fi
    check_account || die "service account check failed; nothing was started"
    # From here on a notifier problem only keeps the notifier off; the observer still starts.
    if ! id -u "$NOTIFY_USER" >/dev/null 2>&1; then
      useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$NOTIFY_USER" \
        || { echo "WARNING: cannot create $NOTIFY_USER" >&2; NOTIFY_OK=0; }
    fi
    [ "$NOTIFY_OK" = 0 ] || check_account "$NOTIFY_USER" || NOTIFY_OK=0
    find_readers   # the notifier account now exists and reads through the same ACL
    install -d -o root -g root -m 0755 "$LIBEXEC" "$ETC"
    install_notify_env || NOTIFY_OK=0
    rm -f "$STAGE/notify.env"   # the observer (CAP_DAC_READ_SEARCH) restarts below
    install -o root -g root -m 0755 "$STAGE/collect.py" "$LIBEXEC/collect.py"
    install -o root -g root -m 0755 "$STAGE/notify.py" "$LIBEXEC/notify.py"
    install -o root -g root -m 0644 "$STAGE/m5-observe.md" "$LIBEXEC/README"
    if [ -e "$ETC/policy.json" ]; then
      cmp -s "$STAGE/policy.json" "$ETC/policy.json" || echo "keeping existing $ETC/policy.json (differs from $SHA)"
    else
      install -o root -g root -m 0644 "$STAGE/policy.json" "$ETC/policy.json"
    fi
    [ ! -L "$PROFILE" ] || die "$PROFILE is a symlink; the timer stays disabled and nothing was started"
    install -o root -g root -m 0644 "$STAGE/m5-observe-collector.apparmor" "$PROFILE"
    apparmor_parser -r "$PROFILE" || die "cannot load $PROFILE; the timer stays disabled and nothing was started"
    grep -qxF "$PROFILE_NAME (enforce)" /sys/kernel/security/apparmor/profiles \
      || die "$PROFILE_NAME is not in enforce mode; the timer stays disabled and nothing was started"
    install -o root -g root -m 0644 "$STAGE/m5-observe.service" "$UNITS/m5-observe.service"
    install -o root -g root -m 0644 "$STAGE/m5-observe.timer" "$UNITS/m5-observe.timer"
    install -o root -g root -m 0644 "$STAGE/m5-observe-notify.service" "$UNITS/m5-observe-notify.service"
    install -o root -g root -m 0644 "$STAGE/m5-observe-notify.timer" "$UNITS/m5-observe-notify.timer"
    [ ! -L "$STATE" ] || die "$STATE is a symlink"
    install -d -o "$SVC_USER" -g "$SVC_USER" -m 0750 "$STATE"
    set_acl   # default ACL before the first collection, so new files get it
    systemctl daemon-reload
    # A drop-in could replace ExecStart or weaken the sandbox: refuse before anything runs.
    for u in m5-observe.service m5-observe.timer; do
      d=$(systemctl show -p DropInPaths --value "$u")
      [ -z "$d" ] || die "$u has drop-ins ($d); the timer stays disabled and nothing was started"
    done
    check_units_loaded m5-observe.service m5-observe.timer || die "units not loaded from $UNITS; the timer stays disabled and nothing was started"
    for u in m5-observe-notify.service m5-observe-notify.timer; do
      d=$(systemctl show -p DropInPaths --value "$u")
      [ -z "$d" ] || { echo "WARNING: $u has drop-ins ($d); the notifier stays off" >&2; NOTIFY_OK=0; }
    done
    check_units_loaded m5-observe-notify.service m5-observe-notify.timer || NOTIFY_OK=0
    systemctl start m5-observe.service || { echo "first run failed: journalctl -u m5-observe" >&2; exit 1; }
    systemctl enable --now m5-observe.timer
    if ! verify || ! isolation_probe; then
      systemctl disable --now m5-observe.timer || true
      systemctl stop m5-observe.service || true
      die "verify failed; the timer was disabled again (the notifier was not started)"
    fi
    # The sandboxed unit's first run always sends one message (also with nothing critical): it
    # proves the credential and the route. A failed send is retried each minute by the timer.
    if [ "$NOTIFY_OK" = 1 ]; then
      # A reinstall must prove delivery again (new credential or route) without forgetting what
      # was sent (pending "cleared" messages): a marker, created as the notifier account, makes the
      # next run send "notifier reinstalled" and is removed only after that message was accepted;
      # verify_notify requires it gone (INFER-624). A fresh install has no state and sends its
      # "notifier started" message anyway. Any failure here turns only the notifier off (exit 4).
      if [ -L "$NOTIFY_STATE" ]; then
        echo "WARNING: $NOTIFY_STATE is a symlink; the notifier stays off" >&2
        NOTIFY_OK=0
      elif [ -d "$NOTIFY_STATE" ]; then
        if ! (cd / && runuser -u "$NOTIFY_USER" -- /usr/bin/python3 -I -c '
import os, stat, sys
fd = os.open(sys.argv[1], os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
ok = stat.S_ISREG(os.fstat(fd).st_mode)
os.close(fd)
sys.exit(0 if ok else 1)
' "$NOTIFY_STATE/reinstalled"); then
          echo "WARNING: cannot mark $NOTIFY_STATE for a fresh delivery; the notifier stays off" >&2
          NOTIFY_OK=0
        fi
      fi
    fi
    if [ "$NOTIFY_OK" = 1 ] && ! systemctl start m5-observe-notify.service; then
      echo "WARNING: first notify run failed (no message sent): journalctl -u m5-observe-notify" >&2
      NOTIFY_OK=0
    fi
    if [ "$NOTIFY_OK" = 1 ]; then
      systemctl enable --now m5-observe-notify.timer || { echo "WARNING: cannot enable the notify timer" >&2; NOTIFY_OK=0; }
      verify_notify || NOTIFY_OK=0
      [ "$NOTIFY_OK" = 1 ] || systemctl disable --now m5-observe-notify.timer 2>/dev/null || true
    fi
    echo "== First snapshot:"
    as_svc /usr/bin/python3 -I "$LIBEXEC/collect.py" --show | sed -n '1,40p'   # as the owner of the files
    if [ "$NOTIFY_OK" != 1 ]; then
      systemctl disable --now m5-observe-notify.timer 2>/dev/null || true
      echo "NOTIFIER OFF: the observer runs, but critical alerts are not pushed (see warnings above)" >&2
      exit 4
    fi
    ;;
  verify) stage; verify || die "verify failed"; verify_notify || die "notifier verify failed" ;;
  probe)
    stage
    # The read-only verify can only compare the profile file and the loaded profile's name and
    # mode; it cannot attest which policy bytes the kernel holds. probe first reloads the reviewed
    # profile from <sha>, so the probe that follows tests exactly that policy.
    apparmor_ready || die "AppArmor is not usable"
    cmp -s "$STAGE/m5-observe-collector.apparmor" "$PROFILE" || die "DIFFERS from $SHA: $PROFILE (reinstall)"
    # The probe executes the installed collector and units: only the reviewed ones.
    cmp -s "$STAGE/collect.py" "$LIBEXEC/collect.py" || die "DIFFERS from $SHA: $LIBEXEC/collect.py (reinstall)"
    for f in m5-observe.service m5-observe.timer; do
      cmp -s "$STAGE/$f" "$UNITS/$f" || die "DIFFERS from $SHA: $UNITS/$f (reinstall)"
    done
    # ...as systemd has loaded them: from those files, no pending reload, no drop-in (which could
    # change ExecStart or the confinement), the reviewed account and attachment.
    check_units_loaded m5-observe.service m5-observe.timer || die "the collector units are not loaded as reviewed"
    dropins=$(systemctl show -p DropInPaths --value m5-observe.service m5-observe.timer) || die "systemctl show failed"
    [ -z "$(printf %s "$dropins" | tr -d '\n')" ] || die "drop-ins change the units: $dropins"
    [ "$(systemctl show -p User --value m5-observe.service)" = "$SVC_USER" ] || die "service does not run as $SVC_USER"
    aa=$(systemctl show -p AppArmorProfile --value m5-observe.service) || aa=""
    [[ $aa =~ ^((0|no|false)\ )?$PROFILE_NAME$ ]] || die "m5-observe.service does not require $PROFILE_NAME: '$aa'"
    # From the staged, root-owned copy of <sha>: the installed path could change after the cmp.
    apparmor_parser -r "$STAGE/m5-observe-collector.apparmor" || die "cannot reload the reviewed profile"
    # The active probe first: it writes a fresh snapshot under the reloaded policy, which the full
    # verify then checks (a stale snapshot from before the probe is not judged).
    isolation_probe || die "isolation probe failed"; verify || die "verify failed" ;;
  remove)
    # The collector's effective cgroup, read before anything stops (an override could move it to
    # another slice; systemd may forget it once the unit is inactive).
    cg=$(systemctl show -p ControlGroup --value m5-observe.service) || die "cannot read the collector's cgroup; nothing was removed"
    # Empty when no collector runs: then the default path is checked. Anything else unexpected
    # fails closed.
    case $cg in
      "") cg=/system.slice/m5-observe.service ;;
      /m5-observe.service|/*/m5-observe.service) ;;
      *) die "unexpected cgroup for m5-observe.service: $cg; nothing was removed" ;;
    esac
    cg=/sys/fs/cgroup$cg
    for u in m5-observe-notify.timer m5-observe.timer; do systemctl disable --now "$u" 2>/dev/null || true; done
    for u in m5-observe-notify.service m5-observe.service; do systemctl stop "$u" 2>/dev/null || true; done
    systemctl stop "$PROBE_UNIT" 2>/dev/null || true
    # The confinement goes last, and only once no collector can still be running with its
    # capabilities (INFER-631).
    for u in m5-observe.timer m5-observe.service; do
      [ "$(systemctl show -p LoadState --value "$u")" = not-found ] && continue
      systemctl stop "$u" || die "cannot stop $u; nothing was removed"
      st=$(systemctl show -p ActiveState --value "$u") || die "cannot query $u; nothing was removed"
      case $st in inactive|failed) ;; *) die "$u is $st; nothing was removed" ;; esac
    done
    # The unit files go before the cgroup check: with no unit left to load (a runtime mask cannot
    # override /etc/systemd/system), no timer tick, queued job or operator start can launch a new
    # collector while the cgroup is checked and the confinement is unloaded. A start that raced in
    # before this keeps its cgroup populated, which fails closed below.
    rm -f "$UNITS/m5-observe.service" "$UNITS/m5-observe.timer" "$UNITS/m5-observe-notify.service" "$UNITS/m5-observe-notify.timer"
    systemctl daemon-reload
    # No process may remain in the collector's cgroup (where the capabilities and the profile
    # live). Not "any process of the account": a crash handler can run under that uid elsewhere.
    # cgroup v2: cgroup.procs always reports size 0, so read "populated" from cgroup.events.
    populated() {
      [ -e "$cg" ] || return 1
      [ "$(awk '$1 == "populated" {print $2}' "$cg/cgroup.events" 2>/dev/null)" != 0 ]
    }
    for _ in $(seq 50); do populated || break; sleep 0.1; done
    if populated; then
      die "processes remain in $cg (or its state is unreadable); the units are removed, the confinement stays loaded"
    fi
    # And no process anywhere still runs under the profile: also covers a collector left in another
    # cgroup by an earlier, interrupted remove (systemd forgets a removed unit's cgroup). Every
    # collector the unit starts is confined (AppArmorProfile= is required), so this finds it.
    confined=$(for d in /proc/[0-9]*; do
      # The AppArmor view first, as the collector reads it; attr/current may belong to another LSM.
      f=$d/attr/apparmor/current; [ -e "$f" ] || f=$d/attr/current
      { IFS= read -r l <"$f"; } 2>/dev/null || continue
      # Any mode, alone or as a member of a stack ("m5-observe-collector//&unconfined (enforce)",
      # also with a mode per member), and its child profiles ("m5-observe-collector//null-..."):
      # strip " (mode)" parts, then match a whole //& member or a member under the profile.
      l=${l//\ \(+([a-z])\)/}
      case "//&$l//&" in *"//&$PROFILE_NAME//&"*|*"//&$PROFILE_NAME//"[!\&]*) echo "$d";; esac
    done) || true
    [ -z "$confined" ] && { [ -r /proc/self/attr/apparmor/current ] || [ -r /proc/self/attr/current ]; } \
      || die "processes still run under $PROFILE_NAME: $(echo $confined); the units are removed, the confinement stays loaded"
    # The loaded list must be readable: an unreadable list is no proof that the profile is gone.
    # Only a kernel that reports AppArmor disabled (booted without it) holds no profile to unload.
    if [ "$(cat /sys/module/apparmor/parameters/enabled 2>/dev/null)" = N ]; then
      echo "AppArmor is disabled in this boot: no profile is loaded; removing $PROFILE"
      loaded=""
    else
      loaded=$(cat /sys/kernel/security/apparmor/profiles) || die "cannot read the loaded AppArmor profiles; units are removed, the profile stays in $PROFILE"
      if grep -q "^$PROFILE_NAME " <<<"$loaded"; then
        apparmor_parser -R "$PROFILE" || die "cannot unload $PROFILE_NAME; units are removed, the profile stays in $PROFILE"
        loaded=$(cat /sys/kernel/security/apparmor/profiles) || die "cannot re-read the loaded AppArmor profiles; the profile stays in $PROFILE"
        ! grep -q "^$PROFILE_NAME " <<<"$loaded" || die "$PROFILE_NAME is still loaded; the profile stays in $PROFILE"
      fi
    fi
    rm -f "$PROFILE"
    rm -rf "$LIBEXEC" "$STATE" "$NOTIFY_STATE"
    rm -f "$ETC/notify.env"
    echo "removed (kept $ETC/policy.json and the $SVC_USER/$NOTIFY_USER accounts; userdel to drop them)"
    ;;
  *) echo "usage: sudo bash $0 install <sha> <checkout>|verify <sha> <checkout>|probe <sha> <checkout>|remove" >&2; exit 2 ;;
esac
