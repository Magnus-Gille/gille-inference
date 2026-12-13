#!/bin/bash
# Read-only M5 host observer (INFER-594). Runbook: docs/m5-observe.md.
# Run as root from a checkout of an accepted commit:
#
#   sudo bash deploy/m5-observe/install.sh install   # install, start, verify
#   sudo bash deploy/m5-observe/install.sh verify    # re-run every check (no change)
#   sudo bash deploy/m5-observe/install.sh remove    # stop and remove; keeps no snapshot
#
# Installs (root-owned):
#   /usr/local/libexec/m5-observe/collect.py   the collector (byte-identical to this checkout)
#   /etc/m5-observe/policy.json                supervised units and thresholds (kept if present)
#   /etc/systemd/system/m5-observe.{service,timer}
#   /var/lib/m5-observe/                       snapshot.json, snapshot.txt, history.jsonl,
#                                              alerts.jsonl; 0750 root, read-only ACL per reader
# Readers (READERS, default "claude-op gille-gateway magnus") get read access through a POSIX ACL,
# so claude-op keeps its single group (INFER-540). The collector never kills, stops or writes
# anything outside /var/lib/m5-observe; it touches no gateway, model, GPU or container.
set -euo pipefail
export LC_ALL=C
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
READERS=${READERS:-claude-op gille-gateway magnus}
LIBEXEC=/usr/local/libexec/m5-observe
ETC=/etc/m5-observe
STATE=/var/lib/m5-observe
UNITS=/etc/systemd/system
cmd=${1:-}

die() { echo "ABORT: $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || die "run as root (sudo)"
command -v setfacl >/dev/null && command -v getfacl >/dev/null || die "setfacl/getfacl missing (apt install acl)"
[ -x /usr/bin/python3 ] || die "/usr/bin/python3 missing"

for u in $READERS; do [[ $u =~ ^[a-z_][a-z0-9_-]*$ ]] || die "bad reader name: $u"; done
readers() { for u in $READERS; do
  if id -u "$u" >/dev/null 2>&1; then echo "$u"; else echo "reader $u does not exist: skipped" >&2; fi
done; }

set_acl() {
  local spec="" dspec="" u
  for u in $(readers); do spec+="u:$u:rx,"; dspec+="d:u:$u:r,"; done
  setfacl -b "$STATE"
  [ -z "$spec" ] || setfacl -m "${spec%,}" "$STATE"
  [ -z "$dspec" ] || setfacl -m "${dspec}d:m::r,d:g::---,d:o::---" "$STATE"
  # Existing files: same readers, read only.
  find "$STATE" -maxdepth 1 -type f -exec setfacl -b {} + -exec chmod 0640 {} +
  for u in $(readers); do find "$STATE" -maxdepth 1 -type f -exec setfacl -m "u:$u:r" {} +; done
}

verify() {
  local fail=0 u f
  for f in collect.py; do cmp -s "$HERE/$f" "$LIBEXEC/$f" || { echo "DIFFERS: $LIBEXEC/$f"; fail=1; }; done
  for f in m5-observe.service m5-observe.timer; do cmp -s "$HERE/$f" "$UNITS/$f" || { echo "DIFFERS: $UNITS/$f"; fail=1; }; done
  [ "$(stat -c '%U:%G %a' "$LIBEXEC/collect.py")" = "root:root 755" ] || { echo "collect.py not root 0755"; fail=1; }
  [ "$(stat -c '%U %a' "$ETC/policy.json")" = "root 644" ] || { echo "policy.json not root 0644"; fail=1; }
  python3 -I -c 'import json,sys; json.load(open(sys.argv[1]))' "$ETC/policy.json" || { echo "policy.json invalid"; fail=1; }
  dropins=$(systemctl show -p DropInPaths --value m5-observe.service m5-observe.timer | tr -d '\n')
  [ -z "$dropins" ] || { echo "drop-ins change the units: $dropins"; fail=1; }
  systemctl is-enabled --quiet m5-observe.timer || { echo "timer not enabled"; fail=1; }
  systemctl is-active --quiet m5-observe.timer || { echo "timer not active"; fail=1; }
  [ "$(systemctl show -p Result --value m5-observe.service)" = success ] || { echo "last run failed: journalctl -u m5-observe"; fail=1; }
  [ "$(stat -c '%U %a' "$STATE")" = "root 750" ] || { echo "$STATE not root 0750"; fail=1; }
  [ -f "$STATE/snapshot.json" ] || { echo "no snapshot yet"; fail=1; }
  if [ -f "$STATE/snapshot.json" ]; then
    age=$(( $(date +%s) - $(stat -c %Y "$STATE/snapshot.json") ))
    [ "$age" -le 180 ] || { echo "snapshot is ${age}s old"; fail=1; }
    python3 -I -c 'import json,sys; s=json.load(open(sys.argv[1])); assert s["schema"]=="m5-observe/v1"; print("snapshot ok:", s["generated_at"], len(s["processes"]), "processes,", len(s["alerts"]), "alerts")' "$STATE/snapshot.json" || { echo "snapshot unreadable"; fail=1; }
  fi
  for u in $(readers); do
    sudo -n -u "$u" test -r "$STATE/snapshot.json" || { echo "$u cannot read the snapshot"; fail=1; }
    if sudo -n -u "$u" test -w "$STATE/snapshot.json" || sudo -n -u "$u" test -w "$STATE"; then
      echo "$u can write $STATE"; fail=1
    fi
  done
  # Anyone else (here: nobody) must not read it.
  if sudo -n -u nobody test -r "$STATE/snapshot.json" 2>/dev/null; then echo "nobody can read the snapshot"; fail=1; fi
  # The kept boundary of the service must still hold.
  caps=$(systemctl show -p CapabilityBoundingSet --value m5-observe.service)
  for c in cap_dac_override cap_sys_admin cap_kill cap_net_admin cap_setuid; do
    [[ " $caps " == *" $c "* ]] && { echo "unit keeps $c"; fail=1; }
  done
  [ "$fail" = 0 ] || die "verify failed"
  echo "verify OK"
}

case $cmd in
  install)
    # Quiesce a previous install first: no timer tick or queued start may run the root unit while
    # its files and drop-ins are replaced and before they are validated below.
    systemctl disable --now m5-observe.timer 2>/dev/null || true
    systemctl stop m5-observe.service 2>/dev/null || true
    install -d -o root -g root -m 0755 "$LIBEXEC" "$ETC"
    install -o root -g root -m 0755 "$HERE/collect.py" "$LIBEXEC/collect.py"
    install -o root -g root -m 0644 "$HERE/../../docs/m5-observe.md" "$LIBEXEC/README"
    if [ -e "$ETC/policy.json" ]; then
      cmp -s "$HERE/policy.json" "$ETC/policy.json" || echo "keeping existing $ETC/policy.json (differs from the checkout)"
    else
      install -o root -g root -m 0644 "$HERE/policy.json" "$ETC/policy.json"
    fi
    install -o root -g root -m 0644 "$HERE/m5-observe.service" "$UNITS/m5-observe.service"
    install -o root -g root -m 0644 "$HERE/m5-observe.timer" "$UNITS/m5-observe.timer"
    install -d -o root -g root -m 0750 "$STATE"
    set_acl
    systemctl daemon-reload
    # A drop-in could replace ExecStart or weaken the sandbox of this root unit: refuse before
    # anything runs. Review and remove it, then re-run install.
    for u in m5-observe.service m5-observe.timer; do
      d=$(systemctl show -p DropInPaths --value "$u")
      [ -z "$d" ] || die "$u has drop-ins ($d); the timer stays disabled and nothing was started"
    done
    systemctl start m5-observe.service
    set_acl   # files from the first run
    systemctl enable --now m5-observe.timer
    verify
    echo "== First snapshot:"
    python3 -I "$LIBEXEC/collect.py" --show | sed -n '1,40p'   # sed reads to the end: no SIGPIPE
    ;;
  verify) verify ;;
  remove)
    systemctl disable --now m5-observe.timer 2>/dev/null || true
    systemctl stop m5-observe.service 2>/dev/null || true
    rm -f "$UNITS/m5-observe.service" "$UNITS/m5-observe.timer"
    systemctl daemon-reload
    rm -rf "$LIBEXEC" "$STATE"
    echo "removed (kept $ETC/policy.json)"
    ;;
  *) echo "usage: sudo bash $0 install|verify|remove" >&2; exit 2 ;;
esac
