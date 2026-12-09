#!/bin/bash
# Install, verify or remove the krutrok render runner and krutrok's network boundary on the M5
# (INFER-560). Runbook: docs/krutrok-render-runner.md. Run as the admin user from a checkout of an
# accepted commit:
#
#   bash deploy/krutrok-render/install.sh egress     # krutrok: internet only (run this first)
#   BLENDER=/opt/blender/blender bash deploy/krutrok-render/install.sh install
#   bash deploy/krutrok-render/install.sh rc         # optional: Remote Control server as krutrok
#   bash deploy/krutrok-render/install.sh verify
#   bash deploy/krutrok-render/install.sh remove     # PURGE=1 also deletes the spool image
#
# It touches no gateway process, model, GPU, container or managed Claude Code setting, and
# creates no sudo rule. Stops at the first failed or inconclusive check. Idempotent.
set -euo pipefail
export LC_ALL=C
HERE=$(cd "$(dirname "$0")" && pwd)
LIBEXEC=/usr/local/libexec/krutrok-render
ETC=/etc/krutrok-render
SPOOL=/var/lib/krutrok-render
IMAGE=/var/lib/krutrok-render.img
SPOOL_SIZE_GIB=${SPOOL_SIZE_GIB:-64}
HOST_FREE_RESERVE_GIB=${HOST_FREE_RESERVE_GIB:-60}
GATEWAY_PORT=${GATEWAY_PORT:-8080}
BACKEND_PORT=${BACKEND_PORT:-8091}
PY=/usr/bin/python3
RUNNER_UNITS=(krutrok-render-sync.service krutrok-render-sync.timer krutrok-render-run.service krutrok-render-run.timer)
cmd=${1:-}

die() { echo "ABORT: $*"; exit 1; }

# Protected paths, as in deploy/claude-op/harden.sh: REQUIRED must exist; OPTIONAL are checked
# when present and reported when absent.
REQUIRED_PATHS=(/etc/gille-inference/gateway/gateway.env /etc/gille-inference/gateway
                /var/lib/gille-inference/gateway/data /home/magnus)
OPTIONAL_PATHS=(/var/lib/gille-inference/routing /var/lib/gille-inference-accounted
                /home/magnus/home-server-eval /home/claude-op /etc/claude-op/applied.sha256)

boundary_check() {  # $1 = user. Same contract as docs/m5-onbox-remote-control.md "OS boundary check".
  local u=$1 fail=0 rc out g p
  sudo -n true || die "sudo is not usable non-interactively; run 'sudo -v' first"
  out=$(sudo -n -l -U "$u" 2>&1) || true
  grep -q "is not allowed to run sudo" <<<"$out" || { echo "$u has a sudoers entry or the check is inconclusive"; fail=1; }
  for g in $(id -nG "$u"); do
    case $g in "$u"|krutrok-render|users) ;; *) echo "$u is in unexpected group $g"; fail=1 ;; esac
  done
  for p in "${REQUIRED_PATHS[@]}"; do
    sudo -n test -e "$p" || { echo "INCONCLUSIVE: required path $p is missing"; fail=1; }
  done
  for p in "${REQUIRED_PATHS[@]}" "${OPTIONAL_PATHS[@]}"; do
    if ! sudo -n test -e "$p"; then
      case " ${OPTIONAL_PATHS[*]} " in *" $p "*) echo "absent (optional): $p" ;; esac
      continue
    fi
    if sudo -n -u "$u" /bin/sh -c 'if test -r "$1" || { test -d "$1" && test -x "$1"; }; then exit 10; else exit 20; fi' _ "$p"; then
      rc=0
    else
      rc=$?
    fi
    case $rc in 20) ;; 10) echo "ACCESSIBLE to $u: $p"; fail=1 ;; *) echo "INCONCLUSIVE (rc=$rc) for $u: $p"; fail=1 ;; esac
  done
  [ "$fail" = 0 ] || die "OS boundary check failed for $u"
  echo "boundary OK for $u"
}

nameservers() { awk '$1 == "nameserver" {print $2}' /etc/resolv.conf; }

tcp_probe() {  # $1 = user, $2 = host, $3 = port. Exit 0 connected, 20 refused/rejected, else other.
  local err rc
  if err=$(sudo -n -u "$1" timeout 5 bash -c 'exec 3<>/dev/tcp/$1/$2' _ "$2" "$3" 2>&1); then return 0; fi
  rc=$?
  case $err in *"Connection refused"*) return 20 ;; esac
  return 30
}

write_egress() {
  local ns_accept="" n
  for n in $(nameservers); do
    if [[ $n =~ ^[0-9.]+$ ]]; then ns_accept+="    meta skuid \"krutrok\" ip daddr $n meta l4proto { tcp, udp } th dport 53 accept"$'\n'
    elif [[ $n =~ ^[0-9a-fA-F:]+$ ]]; then ns_accept+="    meta skuid \"krutrok\" ip6 daddr $n meta l4proto { tcp, udp } th dport 53 accept"$'\n'
    else die "unexpected nameserver $n"; fi
  done
  [ -n "$ns_accept" ] || die "no nameserver in /etc/resolv.conf"
  sudo install -d -o root -g root -m 0755 "$ETC"
  sudo tee "$ETC/egress.nft.new" >/dev/null <<NFT
table inet krutrok_egress
delete table inet krutrok_egress
table inet krutrok_egress {
  chain out {
    type filter hook output priority 0; policy accept;
${ns_accept}    meta skuid "krutrok" fib daddr type local reject
    meta skuid "krutrok" ip daddr { 10.0.0.0/8, 100.64.0.0/10, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16, 224.0.0.0/4, 255.255.255.255 } reject
    meta skuid "krutrok" ip6 daddr { fc00::/7, fe80::/10, ff00::/8 } reject
  }
}
NFT
  sudo mv -f "$ETC/egress.nft.new" "$ETC/egress.nft"
  sudo tee "$ETC/check-egress.sh" >/dev/null <<'CHK'
#!/bin/sh
set -eu
/usr/sbin/nft -f /etc/krutrok-render/egress.nft
/usr/sbin/nft list chain inet krutrok_egress out | grep -Eq 'meta skuid ("krutrok"|[0-9]+) fib daddr type local reject'
CHK
  sudo chown root:root "$ETC/egress.nft" "$ETC/check-egress.sh"
  sudo chmod 0644 "$ETC/egress.nft"; sudo chmod 0755 "$ETC/check-egress.sh"
  sudo tee /etc/systemd/system/krutrok-egress.service >/dev/null <<'UNIT'
# INFER-560: krutrok may reach the internet and the configured DNS resolvers only.
[Unit]
Description=krutrok egress rule (internet only)
After=nftables.service
Before=krutrok-render-sync.service claude-rc-krutrok.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/etc/krutrok-render/check-egress.sh
ExecStop=/usr/sbin/nft delete table inet krutrok_egress
[Install]
WantedBy=multi-user.target
UNIT
  sudo systemctl daemon-reload
  sudo systemctl enable krutrok-egress.service
  sudo systemctl restart krutrok-egress.service
}

verify_egress() {
  local ts_ip rc
  sudo "$ETC/check-egress.sh" || die "egress rule not loaded"
  # The probes are conclusive only for listeners that the admin identity can reach.
  tcp_probe root 127.0.0.1 "$BACKEND_PORT" || die "INCONCLUSIVE: backend not listening on 127.0.0.1:$BACKEND_PORT"
  if tcp_probe krutrok 127.0.0.1 "$BACKEND_PORT"; then rc=0; else rc=$?; fi
  [ "$rc" = 20 ] || die "model backend reachable (or probe inconclusive, rc=$rc) as krutrok"
  # The gateway listens on the tailnet address; GATEWAY_HOST overrides the lookup.
  ts_ip=${GATEWAY_HOST:-$(tailscale ip -4 2>/dev/null | head -n1 || true)}
  [ -n "$ts_ip" ] || die "INCONCLUSIVE: no gateway address (set GATEWAY_HOST)"
  tcp_probe root "$ts_ip" "$GATEWAY_PORT" || die "INCONCLUSIVE: gateway not reachable at $ts_ip:$GATEWAY_PORT"
  if tcp_probe krutrok "$ts_ip" "$GATEWAY_PORT"; then rc=0; else rc=$?; fi
  [ "$rc" = 20 ] || die "gateway reachable (or probe inconclusive, rc=$rc) as krutrok"
  sudo -n -u krutrok curl -fsS --max-time 10 -o /dev/null https://api.github.com/zen \
    || die "krutrok cannot reach GitHub (DNS or egress rule too strict)"
  echo "egress OK for krutrok (internet only)"
}

verify_runner() {
  local u
  for u in "${RUNNER_UNITS[@]}"; do sudo systemctl cat "$u" >/dev/null || die "$u is not installed"; done
  mountpoint -q "$SPOOL" || die "$SPOOL is not mounted"
  boundary_check krutrok
  boundary_check krutrok-job
  [ "$(sudo stat -c '%U:%a' "$ETC/config.json")" = root:644 ] || die "$ETC/config.json must be root:644"
  [ "$(sudo stat -c '%U:%a' "$LIBEXEC/krutrok_render.py")" = root:755 ] || die "runner must be root:755"
  sudo cmp -s "$HERE/krutrok_render.py" "$LIBEXEC/krutrok_render.py" || die "installed runner differs from this checkout"
  for u in krutrok-render-run.service krutrok-render-sync.service; do
    [ -z "$(systemctl show -p DropInPaths --value "$u" | tr ' ' '\n' | grep -v '/krutrok-render-sync.service.d/resolver.conf$' || true)" ] \
      || die "$u has unexpected drop-ins; review them"
  done
  # Each command's selfcheck fails closed when its sandbox is not in force. With jobs queued,
  # starting the run unit would run one (up to its timeout), so it is skipped then.
  if [ -z "$(sudo find "$SPOOL/queue" -mindepth 2 -maxdepth 2 -name job.json -print -quit)" ]; then
    sudo systemctl start krutrok-render-run.service || die "run unit failed (journalctl -u krutrok-render-run)"
  else
    echo "run unit not exercised: jobs are queued (its selfcheck still gates each run)"
  fi
  sudo systemctl start krutrok-render-sync.service || die "sync unit failed (journalctl -u krutrok-render-sync)"
  sudo systemd-analyze security krutrok-render-run.service | tail -n1
  sudo systemd-analyze security krutrok-render-sync.service | tail -n1
  echo "runner OK"
}

case $cmd in
egress)
  id krutrok >/dev/null 2>&1 || die "user krutrok does not exist"
  write_egress
  verify_egress
  ;;
install)
  [ -n "${BLENDER:-}${GODOT:-}" ] || die "set BLENDER and/or GODOT to the absolute tool path"
  id krutrok >/dev/null 2>&1 || die "user krutrok does not exist"
  sudo systemctl is-active --quiet krutrok-egress.service || die "run 'install.sh egress' first"
  sudo -n -u krutrok gh auth status >/dev/null 2>&1 || die "gh is not logged in for krutrok"
  "$PY" -I -c 'import sys, tarfile; sys.exit(0 if sys.version_info >= (3, 12) and hasattr(tarfile, "data_filter") else 1)' \
    || die "$PY must be Python 3.12+ with tarfile extraction filters (the units run $PY)"
  tools='{}'
  for t in BLENDER GODOT; do
    v=${!t:-}; [ -n "$v" ] || continue
    [[ $v = /* ]] && [ -x "$v" ] || die "$t=$v is not an absolute executable path"
    [ "$(stat -c %U "$v")" = root ] || die "$t=$v must be root-owned"
    tools=$("$PY" -I -c 'import json,sys; d=json.loads(sys.argv[1]); d[sys.argv[2]]=sys.argv[3]; print(json.dumps(d))' "$tools" "${t,,}" "$v")
  done
  sudo getent group krutrok-render >/dev/null || sudo groupadd --system krutrok-render
  id krutrok-job >/dev/null 2>&1 || sudo useradd --system --no-create-home --home-dir /nonexistent \
    --shell /usr/sbin/nologin --user-group krutrok-job
  sudo usermod -aG krutrok-render krutrok
  sudo usermod -aG krutrok-render krutrok-job
  boundary_check krutrok
  boundary_check krutrok-job

  # Fixed-size spool filesystem: job output can never fill the host disk.
  mount_unit=$(systemd-escape -p --suffix=mount "$SPOOL")
  if ! sudo test -f "$IMAGE"; then
    need=$(( (SPOOL_SIZE_GIB + HOST_FREE_RESERVE_GIB) * 1024 * 1024 * 1024 ))
    [ "$(df --output=avail -B1 /var/lib | tail -n1)" -ge "$need" ] || die "not enough free disk for a ${SPOOL_SIZE_GIB}G spool plus ${HOST_FREE_RESERVE_GIB}G reserve"
    sudo fallocate -l "${SPOOL_SIZE_GIB}G" "$IMAGE"
    sudo chmod 0600 "$IMAGE"
    sudo mkfs.ext4 -q -F -m 0 -L krutrok-render "$IMAGE"
  fi
  sudo install -d -o root -g root -m 0755 "$SPOOL"
  sudo tee "/etc/systemd/system/$mount_unit" >/dev/null <<UNIT
# INFER-560: fixed-size filesystem for the krutrok render spool.
[Unit]
Description=krutrok render spool (fixed size)
[Mount]
What=$IMAGE
Where=$SPOOL
Type=ext4
Options=loop,nodev,nosuid
[Install]
WantedBy=local-fs.target
UNIT
  sudo systemctl daemon-reload
  sudo systemctl enable --now "$mount_unit"
  mountpoint -q "$SPOOL" || die "$SPOOL did not mount"
  sudo chown root:krutrok-render "$SPOOL"; sudo chmod 0750 "$SPOOL"
  sudo install -d -o krutrok -g krutrok-render -m 2750 "$SPOOL/queue"
  sudo install -d -o krutrok-job -g krutrok-render -m 2750 "$SPOOL/out"
  sudo install -d -o krutrok -g krutrok -m 0700 "$SPOOL/state"

  sudo install -d -o root -g root -m 0755 "$LIBEXEC" "$ETC"
  sudo install -o root -g root -m 0755 "$HERE/krutrok_render.py" "$LIBEXEC/krutrok_render.py"
  cfg=$("$PY" -I - "$HERE/config.example.json" "$tools" <<'PY'
import json, sys
c = json.load(open(sys.argv[1])); c['tools'] = json.loads(sys.argv[2]); print(json.dumps(c, indent=2))
PY
)
  if sudo test -f "$ETC/config.json" && ! echo "$cfg" | sudo cmp -s - "$ETC/config.json"; then
    sudo cp -p "$ETC/config.json" "$ETC/config.json.bak-$(date -u +%Y%m%dT%H%M%SZ)"
    echo "config changed; previous kept as backup"
  fi
  echo "$cfg" | sudo tee "$ETC/config.json.new" >/dev/null
  sudo chown root:root "$ETC/config.json.new"; sudo chmod 0644 "$ETC/config.json.new"
  sudo mv -f "$ETC/config.json.new" "$ETC/config.json"

  for u in "${RUNNER_UNITS[@]}"; do sudo install -o root -g root -m 0644 "$HERE/$u" "/etc/systemd/system/$u"; done
  # Allow only the configured DNS resolvers through the sync unit's IP filter.
  sudo install -d -o root -g root -m 0755 /etc/systemd/system/krutrok-render-sync.service.d
  { echo "[Service]"; for n in $(nameservers); do
      [[ $n =~ ^[0-9.]+$|^[0-9a-fA-F:]+$ ]] || die "unexpected nameserver $n"; echo "IPAddressAllow=$n"; done
  } | sudo tee /etc/systemd/system/krutrok-render-sync.service.d/resolver.conf >/dev/null
  sudo systemctl daemon-reload
  verify_runner
  sudo systemctl enable --now krutrok-render-sync.timer krutrok-render-run.timer
  echo "installed; timers enabled"
  ;;
rc)
  # Remote Control server as krutrok, so the krutrok project can start sessions on demand.
  # Same approval policy as claude-op (host-wide managed settings, rc-settings.json from INFER-540).
  RC_DIR=${RC_DIR:-/home/krutrok/work}
  sudo systemctl is-active --quiet krutrok-egress.service || die "run 'install.sh egress' first"
  verify_egress
  boundary_check krutrok
  sudo test -f /etc/claude-op/rc-settings.json || die "/etc/claude-op/rc-settings.json missing (INFER-540 hardening)"
  sudo test -f /etc/claude-code/managed-settings.json && ! sudo test -L /etc/claude-code/managed-settings.json \
    || die "/etc/claude-code/managed-settings.json must be a regular file"
  ! sudo test -d /etc/claude-code/managed-settings.d || [ -z "$(sudo ls -A /etc/claude-code/managed-settings.d)" ] \
    || die "/etc/claude-code/managed-settings.d has drop-ins; review them"
  # Same required keys and deny set as deploy/claude-op/harden.sh (INFER-540), plus krutrok's home.
  sudo "$PY" -I - /etc/claude-code/managed-settings.json <<'PY' || die "managed settings lack the INFER-540 keys or deny rules"
import json, sys
s = json.load(open(sys.argv[1])); p = s.get('permissions')
p = p if isinstance(p, dict) else {}
ok = s.get('allowManagedPermissionRulesOnly') is True and s.get('allowManagedHooksOnly') is True
ok = ok and p.get('defaultMode') == 'default' and p.get('disableBypassPermissionsMode') == 'disable'
ok = ok and p.get('disableAutoMode') == 'disable' and not p.get('allow') and not p.get('ask')
required = {
    "Read(//etc/gille-inference/**)", "Edit(//etc/gille-inference/**)",
    "Read(//var/lib/gille-inference/**)", "Edit(//var/lib/gille-inference/**)",
    "Read(//var/lib/gille-inference-accounted/**)", "Edit(//var/lib/gille-inference-accounted/**)",
    "Read(//home/magnus/**)", "Edit(//home/magnus/**)",
    "Read(**/.env)", "Edit(**/.env)", "Read(**/*.key)", "Edit(**/*.key)",
    "Read(~/.claude/.credentials.json)", "Edit(~/.claude/.credentials.json)",
    "Bash(sudo *)", "Bash(curl *127.0.0.1*)", "Bash(curl *localhost*)",
}
deny = p.get('deny')
ok = ok and isinstance(deny, list) and all(type(d) is str for d in deny) and required <= set(deny)
sys.exit(0 if ok else 1)
PY
  sudo -n -u krutrok test -x /home/krutrok/.local/bin/claude || die "claude is not installed for krutrok (~/.local/bin/claude)"
  sudo -n -u krutrok test -d "$RC_DIR/.git" || die "$RC_DIR must be a git checkout (sessions run in worktrees)"
  [ -z "$(pgrep -u krutrok -x claude || true)" ] || die "a claude process already runs as krutrok; stop it first"
  sudo tee /etc/systemd/system/claude-rc-krutrok.service >/dev/null <<UNIT
# INFER-560: Remote Control server as krutrok. Sessions need the owner's approval per command.
[Unit]
Description=Claude remote-control (m5 krutrok)
After=network-online.target krutrok-egress.service
Wants=network-online.target
Requires=krutrok-egress.service
[Service]
Type=forking
User=krutrok
Group=krutrok
WorkingDirectory=$RC_DIR
Environment=TERM=xterm-256color
ExecStartPre=+/etc/krutrok-render/check-egress.sh
ExecStartPre=-/usr/bin/tmux -L claude-rc-krutrok kill-server
ProtectProc=invisible
ProcSubset=pid
ExecStart=/usr/bin/tmux -L claude-rc-krutrok new-session -d -s rc /home/krutrok/.local/bin/claude remote-control --settings /etc/claude-op/rc-settings.json --name m5-krutrok --spawn worktree --capacity 2 --no-create-session-in-dir --permission-mode default
ExecStop=/usr/bin/tmux -L claude-rc-krutrok kill-server
Restart=always
RestartSec=30
[Install]
WantedBy=multi-user.target
UNIT
  sudo systemctl daemon-reload
  sudo systemctl enable --now claude-rc-krutrok.service
  sleep 15
  systemctl is-active --quiet claude-rc-krutrok.service || die "claude-rc-krutrok did not start"
  echo "Remote Control as krutrok is running (stop: sudo systemctl disable --now claude-rc-krutrok)"
  ;;
verify)
  verify_egress
  verify_runner
  ;;
remove)
  sudo systemctl disable --now krutrok-render-sync.timer krutrok-render-run.timer 2>/dev/null || true
  sudo systemctl stop krutrok-render-run.service krutrok-render-sync.service 2>/dev/null || true
  sudo systemctl disable --now claude-rc-krutrok.service 2>/dev/null || true
  for u in "${RUNNER_UNITS[@]}" claude-rc-krutrok.service; do sudo rm -f "/etc/systemd/system/$u"; done
  sudo rm -rf /etc/systemd/system/krutrok-render-sync.service.d "$LIBEXEC"
  sudo rm -f "$ETC/config.json"
  mount_unit=$(systemd-escape -p --suffix=mount "$SPOOL")
  sudo systemctl disable --now "$mount_unit" 2>/dev/null || true
  sudo rm -f "/etc/systemd/system/$mount_unit"
  sudo systemctl daemon-reload
  if [ "${PURGE:-0}" = 1 ]; then sudo rm -f "$IMAGE"; else echo "spool image kept at $IMAGE (PURGE=1 removes it)"; fi
  echo "removed. The krutrok egress rule stays (krutrok-egress.service); user krutrok-job and group"
  echo "krutrok-render are kept; delete them by hand if wanted."
  ;;
*) die "usage: install.sh egress|install|rc|verify|remove" ;;
esac
