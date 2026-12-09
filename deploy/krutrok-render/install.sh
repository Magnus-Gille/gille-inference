#!/bin/bash
# Install, verify or remove the krutrok render runner on the M5 (INFER-560).
# Runbook: docs/krutrok-render-runner.md. Run as the admin user from a checkout of an accepted
# commit:   BLENDER=/opt/blender/blender bash deploy/krutrok-render/install.sh install
#           bash deploy/krutrok-render/install.sh verify
#           bash deploy/krutrok-render/install.sh remove      (PURGE=1 also deletes the spool)
#
# It touches no gateway process, model, GPU, container, Claude Code setting or managed settings
# file, and creates no sudo rule. Stops at the first failed or inconclusive check. Idempotent.
set -euo pipefail
export LC_ALL=C
HERE=$(cd "$(dirname "$0")" && pwd)
LIBEXEC=/usr/local/libexec/krutrok-render
ETC=/etc/krutrok-render
SPOOL=/var/lib/krutrok-render
UNITS=(krutrok-render-sync.service krutrok-render-sync.timer krutrok-render-run.service krutrok-render-run.timer)
cmd=${1:-}

die() { echo "ABORT: $*"; exit 1; }

boundary_check() {  # $1 = user. Same contract as docs/m5-onbox-remote-control.md "OS boundary check".
  local u=$1 fail=0 rc
  sudo -n -l -U "$u" 2>&1 | grep -q "is not allowed to run sudo" || { echo "$u has a sudoers entry or the check is inconclusive"; fail=1; }
  for g in $(id -nG "$u"); do
    case $g in "$u"|krutrok-render) ;; *) echo "$u is in unexpected group $g"; fail=1 ;; esac
  done
  for p in /etc/gille-inference/gateway/gateway.env /etc/gille-inference /var/lib/gille-inference \
           /var/lib/gille-inference-accounted /home/magnus /home/claude-op /etc/claude-op; do
    sudo -n test -e "$p" || continue
    sudo -n -u "$u" /bin/sh -c 'if test -r "$1" || test -x "$1" -a -d "$1"; then exit 10; else exit 20; fi' _ "$p"; rc=$?
    case $rc in 20) ;; 10) echo "ACCESSIBLE to $u: $p"; fail=1 ;; *) echo "INCONCLUSIVE (rc=$rc) for $u: $p"; fail=1 ;; esac
  done
  [ "$fail" = 0 ] || die "OS boundary check failed for $u"
  echo "boundary OK for $u"
}

verify() {
  for u in "${UNITS[@]}"; do sudo systemctl cat "$u" >/dev/null || die "$u is not installed"; done
  boundary_check krutrok
  boundary_check krutrok-job
  sudo test "$(sudo stat -c '%U:%a' "$ETC/config.json")" = root:644 || die "$ETC/config.json must be root:644"
  sudo test "$(sudo stat -c '%U:%a' "$LIBEXEC/krutrok_render.py")" = root:755 || die "runner must be root:755"
  sudo cmp -s "$HERE/krutrok_render.py" "$LIBEXEC/krutrok_render.py" || die "installed runner differs from this checkout"
  # The runner's selfcheck fails closed when the sandbox is not in force; an idle run proves it.
  # With jobs queued, starting the unit would run one (up to its timeout), so it is skipped.
  if [ -z "$(sudo find "$SPOOL/queue" -mindepth 2 -maxdepth 2 -name job.json -print -quit)" ]; then
    sudo systemctl start krutrok-render-run.service || die "run unit failed (see journalctl -u krutrok-render-run)"
  else
    echo "run unit not exercised: jobs are queued (its timer runs them; selfcheck still gates each run)"
  fi
  sudo systemctl start krutrok-render-sync.service || die "sync unit failed (see journalctl -u krutrok-render-sync)"
  sudo systemd-analyze security krutrok-render-run.service | tail -n1
  sudo systemd-analyze security krutrok-render-sync.service | tail -n1
  echo "verify OK"
}

case $cmd in
install)
  [ -n "${BLENDER:-}${GODOT:-}" ] || die "set BLENDER and/or GODOT to the absolute tool path"
  id krutrok >/dev/null 2>&1 || die "user krutrok does not exist (create it first; see the runbook)"
  sudo -iu krutrok gh auth status >/dev/null 2>&1 || die "gh is not logged in for krutrok"
  python3 -c 'import sys, tarfile; sys.exit(0 if sys.version_info >= (3, 12) and hasattr(tarfile, "data_filter") else 1)' \
    || die "python3 3.12+ with tarfile filters is required"
  [ "$(command -v python3)" = /usr/bin/python3 ] || [ -x /usr/bin/python3 ] || die "/usr/bin/python3 missing"
  tools='{}'
  for t in BLENDER GODOT; do
    v=${!t:-}; [ -n "$v" ] || continue
    [[ $v = /* ]] && [ -x "$v" ] || die "$t=$v is not an absolute executable path"
    tools=$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); d[sys.argv[2]]=sys.argv[3]; print(json.dumps(d))' "$tools" "${t,,}" "$v")
  done
  sudo getent group krutrok-render >/dev/null || sudo groupadd --system krutrok-render
  id krutrok-job >/dev/null 2>&1 || sudo useradd --system --no-create-home --home-dir /nonexistent \
    --shell /usr/sbin/nologin --user-group krutrok-job
  sudo usermod -aG krutrok-render krutrok
  sudo usermod -aG krutrok-render krutrok-job
  boundary_check krutrok
  boundary_check krutrok-job

  sudo install -d -o root -g root -m 0755 "$LIBEXEC" "$ETC"
  sudo install -o root -g root -m 0755 "$HERE/krutrok_render.py" "$LIBEXEC/krutrok_render.py"
  cfg=$(python3 - "$HERE/config.example.json" "$tools" <<'PY'
import json, sys
c = json.load(open(sys.argv[1])); c['tools'] = json.loads(sys.argv[2]); print(json.dumps(c, indent=2))
PY
)
  if sudo test -f "$ETC/config.json"; then
    echo "$cfg" | sudo cmp -s - "$ETC/config.json" || { sudo cp -p "$ETC/config.json" "$ETC/config.json.bak-$(date -u +%Y%m%dT%H%M%SZ)"; echo "config changed; previous kept as backup"; }
  fi
  echo "$cfg" | sudo tee "$ETC/config.json.new" >/dev/null
  sudo chown root:root "$ETC/config.json.new"; sudo chmod 0644 "$ETC/config.json.new"
  sudo mv -f "$ETC/config.json.new" "$ETC/config.json"

  sudo install -d -o root -g krutrok-render -m 0750 "$SPOOL"
  sudo install -d -o krutrok -g krutrok-render -m 2750 "$SPOOL/queue"
  sudo install -d -o krutrok-job -g krutrok-render -m 2750 "$SPOOL/out"
  sudo install -d -o krutrok -g krutrok -m 0700 "$SPOOL/state"

  for u in "${UNITS[@]}"; do sudo install -o root -g root -m 0644 "$HERE/$u" "/etc/systemd/system/$u"; done
  # Allow only the configured DNS resolvers through the sync unit's IP filter.
  mapfile -t ns < <(awk '$1 == "nameserver" {print $2}' /etc/resolv.conf)
  [ "${#ns[@]}" -gt 0 ] || die "no nameserver in /etc/resolv.conf"
  sudo install -d -o root -g root -m 0755 /etc/systemd/system/krutrok-render-sync.service.d
  { echo "[Service]"; for n in "${ns[@]}"; do
      [[ $n =~ ^[0-9.]+$|^[0-9a-fA-F:]+$ ]] || die "unexpected nameserver $n"; echo "IPAddressAllow=$n"; done
  } | sudo tee /etc/systemd/system/krutrok-render-sync.service.d/resolver.conf >/dev/null
  sudo systemctl daemon-reload
  verify
  sudo systemctl enable --now krutrok-render-sync.timer krutrok-render-run.timer
  echo "installed; timers enabled"
  ;;
verify) verify ;;
remove)
  sudo systemctl disable --now krutrok-render-sync.timer krutrok-render-run.timer 2>/dev/null || true
  sudo systemctl stop krutrok-render-run.service krutrok-render-sync.service 2>/dev/null || true
  for u in "${UNITS[@]}"; do sudo rm -f "/etc/systemd/system/$u"; done
  sudo rm -rf /etc/systemd/system/krutrok-render-sync.service.d "$LIBEXEC"
  sudo rm -f "$ETC/config.json"
  sudo systemctl daemon-reload
  if [ "${PURGE:-0}" = 1 ]; then sudo rm -rf "$SPOOL"; else echo "spool kept at $SPOOL (PURGE=1 removes it)"; fi
  echo "removed. Users krutrok-job and group krutrok-render are kept; delete them by hand if wanted."
  ;;
*) die "usage: install.sh install|verify|remove" ;;
esac
