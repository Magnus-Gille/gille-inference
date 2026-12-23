#!/usr/bin/env bash
# Unit-level collision and cleanup regressions only: no systemd/native fixture execution.
set -euo pipefail
SOURCE=$(cd -- "$(dirname -- "$0")" && pwd)/run-code-loop-recovery.sh
SLICE=girecovery.slice
die() { printf '%s\n' "$*" >&2; exit 1; }
# Load just the pure preflight function; never source the privileged launcher.
eval "$(sed -n '/^require_unused_slice() {$/,/^}$/p' "$SOURCE")"
systemctl() {
  case "$4" in
    LoadState) printf '%s\n' "$TEST_LOAD" ;;
    FragmentPath) printf '%s\n' "$TEST_FRAGMENT" ;;
    DropInPaths) printf '%s\n' "$TEST_DROPINS" ;;
    ActiveState) printf '%s\n' "$TEST_ACTIVE" ;;
    Transient) printf '%s\n' "$TEST_TRANSIENT" ;;
    *) return 2 ;;
  esac
}
TEST_LOAD=loaded TEST_FRAGMENT='' TEST_DROPINS='' TEST_ACTIVE=inactive TEST_TRANSIENT=no
require_unused_slice
TEST_LOAD=not-found
require_unused_slice
TEST_LOAD=loaded
TEST_ACTIVE=active
if (require_unused_slice) >/dev/null 2>&1; then die 'active slice accepted'; fi
TEST_ACTIVE=inactive TEST_FRAGMENT=/etc/systemd/system/existing.slice
if (require_unused_slice) >/dev/null 2>&1; then die 'explicit slice accepted'; fi
TEST_FRAGMENT='' TEST_DROPINS=/etc/systemd/system/existing.slice.d/override.conf
if (require_unused_slice) >/dev/null 2>&1; then die 'configured slice accepted'; fi
TEST_DROPINS='' TEST_TRANSIENT=yes
if (require_unused_slice) >/dev/null 2>&1; then die 'transient slice accepted'; fi
TEST_TRANSIENT=no TEST_LOAD=masked
if (require_unused_slice) >/dev/null 2>&1; then die 'masked slice accepted'; fi
printf '%s\n' 'Slice collision preflight: implicit inactive accepted; active, explicit, configured, transient and masked refused.'

# Fault injection for the fixture mount: run the launcher's own cleanup against a
# temporary tree with every privileged command stubbed. No account or /etc flag is set.
# The one case with units fails to stop them, so cleanup never reaches their removal.
eval "$(sed -n -e '/^release_tree() {$/,/^}$/p' -e '/^cleanup() {$/,/^}$/p' "$SOURCE")"
declare -F release_tree cleanup >/dev/null || die 'cleanup functions not found in the launcher'
WORK=$(mktemp -d)
# The loaded cleanup reads these. Each case directory stays in the disposable VM's /tmp.
# shellcheck disable=SC2034
USER_NAME=gi-code-loop-ci GATEWAY=gateway MANAGER=manager CANARY=canary RUNTIME=runtime CREATED_ACCOUNT=0 CREATED_UNITS=0 CREATED_ETC_TARGET=0
systemctl() { [[ "$1" != stop ]] || return 1; echo 0; }
journalctl() { :; }
loginctl() { return "$TEST_LINGER_STATUS"; }
mountpoint() { return "$TEST_MOUNT_STATE"; }
findmnt() { printf '%s\n' "$TEST_MOUNT"; return "$TEST_FINDMNT_STATUS"; }
find() { [[ "$TEST_LIST_STATUS" = 0 ]] || return "$TEST_LIST_STATUS"; command find "$@"; }
# A successful unmount takes the content with it and uncovers the empty mount point.
umount() {
  [[ "$#" = 2 && "$1" = -- && "$2" = "$ROOT" ]] || die 'unexpected unmount arguments'
  echo attempted >> "$CASE/umount"
  [[ "$TEST_UMOUNT_STATUS" = 0 ]] || return "$TEST_UMOUNT_STATUS"
  mv -- "$ROOT" "$CASE/unmounted"
  mkdir "$ROOT"
}
# new_case mounted|empty [LINGER_STATUS]; a status records lingering as created
new_case() {
  CASE=$(mktemp -d "$WORK/case.XXXXXX")
  ROOT=$CASE/tree OUTPUT=$CASE/evidence
  mkdir "$ROOT" "$OUTPUT"
  if [[ "$1" = mounted ]]; then mkdir "$ROOT"/{source,bin,home,gate}; echo '{}' > "$ROOT/acceptance.json"; fi
  # shellcheck disable=SC2034
  CREATED_TREE=1 CREATED_LINGER=$(($# - 1))
  TEST_LINGER_STATUS=${2:-0} TEST_MOUNT_STATE=0 TEST_LIST_STATUS=0 TEST_UMOUNT_STATUS=0
  TEST_MOUNT='gi-code-loop-recovery-fixture tmpfs' TEST_FINDMNT_STATUS=0
}
# expect_cleanup NAME EXIT_STATUS CLEANUP_COMPLETE UNMOUNT_ATTEMPTS TREE_REMAINS
expect_cleanup() {
  local status=0 attempts=0 remains=no
  (cleanup) 2>"$CASE/stderr" || status=$?
  [[ "$status" = "$2" ]] || die "$1: exit status $status, expected $2"
  [[ "$(cat "$OUTPUT/cleanup.json")" = "{\"cleanup_complete\":$3}" ]] || die "$1: wrong cleanup receipt"
  [[ ! -f "$CASE/umount" ]] || attempts=$(wc -l < "$CASE/umount")
  [[ "$attempts" -eq "$4" ]] || die "$1: $attempts unmount attempts, expected $4"
  [[ ! -e "$ROOT" ]] || remains=yes
  [[ "$remains" = "$5" ]] || die "$1: tree remains=$remains, expected $5"
}
new_case mounted
expect_cleanup 'mounted tree' 0 true 1 no
new_case empty
TEST_MOUNT_STATE=32
expect_cleanup 'failed mount' 0 true 0 no
new_case mounted
TEST_MOUNT_STATE=32
expect_cleanup 'leftover beneath the mount point' 1 false 0 yes
new_case mounted
TEST_MOUNT_STATE=1
expect_cleanup 'unknown mount state' 1 false 0 yes
new_case mounted
TEST_MOUNT='unrelated tmpfs'
expect_cleanup 'unexpected mount' 1 false 0 yes
new_case mounted
TEST_FINDMNT_STATUS=1
expect_cleanup 'failed mount identification' 1 false 0 yes
new_case mounted 1
expect_cleanup 'earlier cleanup failure' 1 false 1 no
new_case mounted
CREATED_UNITS=1
expect_cleanup 'units not proven stopped' 1 false 0 yes
# shellcheck disable=SC2034
CREATED_UNITS=0
new_case mounted
TEST_LIST_STATUS=1
expect_cleanup 'failed leftover listing' 1 false 1 no
new_case mounted
touch "$ROOT/leftover"
expect_cleanup 'unexpected leftover' 1 false 1 no
grep -q 'unexpected fixture tree entry: leftover/' "$CASE/stderr" || die 'unexpected leftover not named'
new_case mounted
touch "$ROOT/"$'\n'
expect_cleanup 'newline-only leftover' 1 false 1 no
new_case mounted
TEST_UMOUNT_STATUS=32
expect_cleanup 'busy unmount' 1 false 1 yes
printf '%s\n' 'Fixture mount cleanup: mounted and never-mounted trees released; leftover, listing, unknown-state, unexpected-mount, busy, running-unit and earlier failures refused.'
