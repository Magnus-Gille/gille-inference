#!/bin/bash
# M5 restart guard and the needrestart exclusion for inference (INFER-681). Docs: docs/m5-restart-guard.md.
# Run as root from a root-owned copy taken out of the accepted commit, never from the worktree:
#
#   cd <checkout> && git checkout --detach <sha>
#   git --no-replace-objects cat-file blob <sha>:deploy/restart-guard/install.sh | sudo tee /root/restart-guard-install.sh >/dev/null
#   sudo bash /root/restart-guard-install.sh install <sha> "$PWD"
#   sudo bash /root/restart-guard-install.sh verify <sha> "$PWD"   # changes nothing
#   sudo bash /root/restart-guard-install.sh remove
#
# Installs, all root-owned and taken from <sha> itself:
#   /usr/local/libexec/m5-restart-guard
#   /etc/systemd/system/m5-restart-guard.{service,timer}
#   /etc/systemd/user/brokkr-guarded-reboot.service.d/50-m5-restart-guard.conf
#   /etc/needrestart/conf.d/90-inference.conf
# It restarts no service and touches no model, key or agent session.
set -euo pipefail
export LC_ALL=C PATH=/usr/sbin:/usr/bin:/sbin:/bin
SELF=$(readlink -f "${BASH_SOURCE[0]}")
OWNER=${OWNER:-magnus}   # the account whose user manager runs brokkr-guarded-reboot
BROKKR=brokkr-guarded-reboot.service
BIN=/usr/local/libexec/m5-restart-guard
UNITS=/etc/systemd/system
DROPIN=/etc/systemd/user/$BROKKR.d/50-m5-restart-guard.conf
NRCONF=/etc/needrestart/conf.d/90-inference.conf
cmd=${1:-}
SHA=${2:-}
REPO=${3:-}
STAGE=""
cleanup() { [ -z "$STAGE" ] || rm -rf "$STAGE"; }
trap cleanup EXIT

die() { echo "ABORT: $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || die "run as root (sudo)"

git_() { GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1 GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null \
  GIT_CONFIG_NOSYSTEM=1 git --no-pager --no-replace-objects -c core.fsmonitor=false \
  -c safe.directory="$REPO" -C "$REPO" "$@"; }
owner_systemctl() {
  local uid
  uid=$(id -u "$OWNER") || return 1
  runuser -u "$OWNER" -- env XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" systemctl --user "$@"
}

FILES=(deploy/restart-guard/m5-restart-guard.py deploy/restart-guard/m5-restart-guard.service
       deploy/restart-guard/m5-restart-guard.timer deploy/restart-guard/50-m5-restart-guard.conf
       deploy/needrestart/90-inference.conf)

stage() {
  local d f
  [[ $SHA =~ ^[0-9a-f]{40}$ ]] || die "give the accepted commit's full 40-character SHA"
  [ -n "$REPO" ] && [ -d "$REPO/.git" ] || die "give a plain checkout (not a worktree) as the third argument"
  REPO=$(readlink -f "$REPO")
  for d in "$REPO" "$REPO/.git" "$REPO/.git/objects"; do
    [ ! -L "$d" ] || die "$d is a symlink"
    case $(stat -c %u "$d") in 0|"${SUDO_UID:-0}") ;; *) die "$d belongs to another account; use your own checkout" ;; esac
  done
  [ "$(git_ rev-parse HEAD)" = "$SHA" ] || die "checkout HEAD is not $SHA"
  STAGE=$(mktemp -d /run/restart-guard-stage.XXXXXX)
  git_ cat-file blob "$SHA:deploy/restart-guard/install.sh" >"$STAGE/install.sh" || die "install.sh is not in $SHA"
  cmp -s "$STAGE/install.sh" "$SELF" || die "this installer differs from $SHA's copy"
  case $SELF in "$REPO"/*) die "run a root-owned copy of the installer, not the one in the checkout" ;; esac
  for d in "$SELF" "$(dirname "$SELF")"; do
    [ "$(stat -c %u "$d")" = 0 ] && (( (8#$(stat -c %a "$d") & 8#022) == 0 )) || die "$d is not writable by root only"
  done
  for f in "${FILES[@]}"; do git_ cat-file blob "$SHA:$f" >"$STAGE/$(basename "$f")" || die "$f is not in $SHA"; done
}

put() { install -D -o root -g root -m "$1" "$STAGE/$2" "$3"; }

verify() {
  local fail=0 f u mode env
  while read -r f u mode; do
    if [ -L "$u" ] || ! cmp -s "$STAGE/$f" "$u"; then echo "DIFFERS from $SHA: $u"; fail=1
    elif [ "$(stat -c '%u:%g %a' "$u")" != "0:0 $mode" ]; then echo "$u is not root's with mode $mode"; fail=1; fi
  done <<EOT
m5-restart-guard.py $BIN 755
m5-restart-guard.service $UNITS/m5-restart-guard.service 644
m5-restart-guard.timer $UNITS/m5-restart-guard.timer 644
50-m5-restart-guard.conf $DROPIN 644
90-inference.conf $NRCONF 644
EOT
  # What follows runs the program, and needrestart runs its configuration as code: only the reviewed ones.
  [ "$fail" = 0 ] || return 1
  for u in m5-restart-guard.service m5-restart-guard.timer; do
    [ -z "$(systemctl show -p DropInPaths --value "$u")" ] || { echo "$u has drop-ins"; fail=1; }
    [ "$(systemctl show -p NeedDaemonReload --value "$u")" = no ] || { echo "$u needs daemon-reload"; fail=1; }
  done
  systemctl is-enabled --quiet m5-restart-guard.timer && systemctl is-active --quiet m5-restart-guard.timer \
    || { echo "m5-restart-guard.timer is not enabled and active"; fail=1; }
  "$BIN" status || fail=1
  "$BIN" deps || fail=1
  # Brokkr's job must have loaded the drop-in, or it still reboots during work.
  env=$(owner_systemctl show -p DropInPaths -p EnvironmentFiles "$BROKKR") || env=""
  case $env in *"$DROPIN"*) ;; *) echo "$BROKKR has not loaded $DROPIN"; fail=1 ;; esac
  case $env in *"/run/m5-restart-guard/brokkr.env (ignore_errors=no)"*) ;; *) echo "$BROKKR does not read brokkr.env"; fail=1 ;; esac
  # needrestart itself must accept its configuration.
  needrestart -b -l -r l >/dev/null || { echo "needrestart does not run with $NRCONF"; fail=1; }
  [ "$fail" = 0 ] || return 1
  echo "verify OK"
}

case $cmd in
  install)
    stage
    command -v needrestart >/dev/null || die "needrestart is not installed"
    /usr/bin/python3 -I "$STAGE/m5-restart-guard.py" --help >/dev/null || die "the program does not run"
    # Without this file the guard would call the M5 busy for ever and hold back every planned restart.
    [ -f /run/home-gateway/activity.json ] || die "the gateway does not publish /run/home-gateway/activity.json; deploy it from $SHA or later first (docs/m5-restart-guard.md)"
    owner_systemctl cat "$BROKKR" >/dev/null || die "$OWNER has no $BROKKR"
    put 0755 m5-restart-guard.py "$BIN"
    put 0644 m5-restart-guard.service "$UNITS/m5-restart-guard.service"
    put 0644 m5-restart-guard.timer "$UNITS/m5-restart-guard.timer"
    put 0644 90-inference.conf "$NRCONF"
    systemctl daemon-reload
    systemctl start m5-restart-guard.service
    systemctl enable --now m5-restart-guard.timer
    "$BIN" allow >/dev/null || die "the guard published no fresh state; Brokkr's job is unchanged"
    put 0644 50-m5-restart-guard.conf "$DROPIN"
    owner_systemctl daemon-reload
    verify || die "verify failed; see above (remove undoes the installation)"
    ;;
  verify) stage; verify || die "verify failed" ;;
  remove)
    # The drop-in goes first: Brokkr's job cannot start without the files the guard writes.
    rm -f "$DROPIN"
    rmdir "$(dirname "$DROPIN")" 2>/dev/null || true
    owner_systemctl daemon-reload || echo "WARNING: $OWNER's user manager did not reload; if it runs, run 'systemctl --user daemon-reload' there, or $BROKKR fails" >&2
    # Either may be missing after an interrupted installation, or when this is run again.
    for u in m5-restart-guard.timer m5-restart-guard.service; do
      systemctl disable --now "$u" 2>/dev/null || true
      ! systemctl is-active --quiet "$u" || die "$u is still active; nothing more was removed"
    done
    rm -f "$UNITS/m5-restart-guard.service" "$UNITS/m5-restart-guard.timer" "$BIN" "$NRCONF"
    systemctl daemon-reload
    rm -rf /run/m5-restart-guard /var/lib/m5-restart-guard
    echo "removed; needrestart restarts the inference services again after an upgrade"
    ;;
  *) echo "usage: sudo bash $0 install <sha> <checkout>|verify <sha> <checkout>|remove" >&2; exit 2 ;;
esac
