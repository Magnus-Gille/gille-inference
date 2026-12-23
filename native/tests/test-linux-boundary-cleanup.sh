#!/usr/bin/env bash
# Fault injection for the observer fixture mount: runs the root fixture's own cleanup
# against a temporary tree with every privileged command stubbed. Needs no root.
set -euo pipefail
SOURCE=$(cd -- "$(dirname -- "$0")" && pwd)/run-linux-boundary.sh
die() { printf '%s\n' "$*" >&2; exit 1; }
# Load just the cleanup function; never source the privileged fixture.
eval "$(sed -n '/^cleanup() {$/,/^}$/p' "$SOURCE")"
declare -F cleanup >/dev/null || die 'cleanup function not found in the fixture'
# Each case directory stays in the disposable VM's /tmp.
work=$(mktemp -d)
# No account, profile or polkit rule is recorded as created, so the loaded cleanup reaches
# only the temporary tree. The one case with a unit fails before any unit file is removed.
# shellcheck disable=SC2034
created_users=() profile_loaded=0 created_profile=0 created_polkit=0 created_dir=1
systemctl() {
  case "$1 $*" in
    stop*) return 1 ;;
    show*ControlGroup* | show*Job*) ;;
    show*) echo 0 ;;
  esac
}
find() { [[ $test_list_status == 0 ]] || return "$test_list_status"; command find "$@"; }
umount() {
  [[ $# == 2 && $1 == -- && $2 == "$fixture" ]] || die 'unexpected unmount arguments'
  echo attempted >> "$case_dir/umount"
  [[ $test_umount_status == 0 ]] || return "$test_umount_status"
  still_mounted=0
}
# As in the kernel, a directory that is still a mount point cannot be removed.
rmdir() { [[ $2 != "$fixture" || $still_mounted == 0 ]] || return 1; command rmdir "$@"; }
# new_case mounted|empty [UNIT]; stopping a unit always fails
new_case() {
  case_dir=$(mktemp -d "$work/case.XXXXXX")
  fixture=$case_dir/tree
  mkdir "$fixture"
  mounted_dir=0
  if [[ $1 == mounted ]]; then
    mkdir "$fixture/peers"
    touch "$fixture/probe" "$fixture/socket-listener" "$fixture/forbidden"
    mounted_dir=1
  fi
  still_mounted=$mounted_dir
  # shellcheck disable=SC2034
  created_units=("${@:2}")
  test_list_status=0 test_umount_status=0
}
# expect_cleanup NAME EXIT_STATUS UNMOUNT_ATTEMPTS TREE_REMAINS
expect_cleanup() {
  local status=0 attempts=0 remains=no
  (cleanup) 2>/dev/null || status=$?
  [[ $status == "$2" ]] || die "$1: exit status $status, expected $2"
  [[ ! -f $case_dir/umount ]] || attempts=$(wc -l < "$case_dir/umount")
  [[ $attempts -eq $3 ]] || die "$1: $attempts unmount attempts, expected $3"
  [[ ! -e $fixture ]] || remains=yes
  [[ $remains == "$4" ]] || die "$1: tree remains=$remains, expected $4"
}
new_case mounted
expect_cleanup 'mounted tree' 0 1 no
new_case empty
expect_cleanup 'failed mount' 0 0 no
new_case mounted
test_list_status=1
expect_cleanup 'failed leftover listing' 1 0 yes
new_case mounted
touch "$fixture/leftover"
expect_cleanup 'unexpected leftover' 1 0 yes
new_case mounted
test_umount_status=32
expect_cleanup 'busy unmount' 1 1 yes
new_case mounted gi-injected-fault.service
expect_cleanup 'earlier cleanup failure' 1 0 yes
printf '%s\n' 'Observer fixture mount cleanup: mounted and never-mounted trees released; listing, leftover, busy and earlier failures refused.'
