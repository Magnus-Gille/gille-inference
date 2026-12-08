#!/bin/bash
# Install or re-apply the hardening for on-box Claude Code Remote Control on the M5.
# Runbook: docs/m5-onbox-remote-control.md (INFER-540).
#
# Run as the admin user on the host:  bash deploy/claude-op/harden.sh
# Idempotent: safe to re-run. Touches no GPU, model, gateway process or container.
# Stops at the first failed or inconclusive check.
#
# Environment overrides:
#   GATEWAY_PORT   gateway listen port (default 8080)
#   BACKEND_PORT   loopback model backend port that must be blocked (default 8091)
#   HEALTH_URL     gateway health URL; default uses the host's Tailscale IPv4 address,
#                  because the gateway binds the tailnet interface, not 127.0.0.1
set -euo pipefail
GATEWAY_PORT=${GATEWAY_PORT:-8080}
BACKEND_PORT=${BACKEND_PORT:-8091}
export LC_ALL=C
for v in GATEWAY_PORT BACKEND_PORT; do
  [[ ${!v} =~ ^[0-9]{1,5}$ ]] && [ "${!v}" -ge 1 ] && [ "${!v}" -le 65535 ] \
    || { echo "ABORT: $v must be a port number"; exit 1; }
done
if [ -z "${HEALTH_URL:-}" ]; then
  ts_ip=$(tailscale ip -4 2>/dev/null | head -n1 || true)
  [ -n "$ts_ip" ] || { echo "Set HEALTH_URL (no Tailscale IPv4 found)"; exit 1; }
  HEALTH_URL="http://${ts_ip}:${GATEWAY_PORT}/healthz"
fi
CO_UID=$(id -u claude-op)
CO_HOME=/home/claude-op

# Protected paths. REQUIRED must exist; OPTIONAL are checked when present and reported when absent
# (an absent directory holds nothing to protect; do not create it just to satisfy this script).
REQUIRED_FILES=(/etc/gille-inference/gateway/gateway.env)
REQUIRED_DIRS=(/etc/gille-inference/gateway /var/lib/gille-inference/gateway/data /home/magnus)
OPTIONAL_DIRS=(/var/lib/gille-inference/routing /var/lib/gille-inference-accounted /home/magnus/home-server-eval)

read -r -d '' MANAGED_SETTINGS <<'JSON' || true
{
  "allowManagedPermissionRulesOnly": true,
  "allowManagedHooksOnly": true,
  "permissions": {
    "defaultMode": "default",
    "disableBypassPermissionsMode": "disable",
    "disableAutoMode": "disable",
    "deny": [
      "Read(//etc/gille-inference/**)", "Edit(//etc/gille-inference/**)",
      "Read(//var/lib/gille-inference/**)", "Edit(//var/lib/gille-inference/**)",
      "Read(//var/lib/gille-inference-accounted/**)", "Edit(//var/lib/gille-inference-accounted/**)",
      "Read(//home/magnus/**)", "Edit(//home/magnus/**)",
      "Read(**/.env)", "Edit(**/.env)",
      "Read(**/*.key)", "Edit(**/*.key)",
      "Read(~/.claude/.credentials.json)", "Edit(~/.claude/.credentials.json)",
      "Bash(sudo *)",
      "Bash(curl *127.0.0.1*)", "Bash(curl *localhost*)"
    ]
  }
}
JSON

echo "== 0. Preconditions"
# Only one Remote Control server may serve the working folder ("folder already served").
# Any server outside claude-op is treated as a conflict (pids and owners only, never argv).
for pid in $(pgrep -f 'claude remote-control' || true); do
  owner=$(ps -o user= -p "$pid" 2>/dev/null || true)
  if [ -n "$owner" ] && [ "$owner" != claude-op ]; then
    echo "ABORT: a Remote Control server runs as $owner (pid $pid); stop it first"; exit 1
  fi
done

echo "== 1. OS boundary check"
fail=0
probe() { sudo -n -u claude-op /bin/sh -c 'if test "$1" "$2"; then exit 10; else exit 20; fi' _ "$1" "$2"; }
check() { set +e; probe "$1" "$2"; rc=$?; set -e
  case $rc in 20) ;; 10) echo "ACCESSIBLE ($3): $2"; fail=1 ;; *) echo "INCONCLUSIVE (rc=$rc): $2"; fail=1 ;; esac; }
[ "$(id -nG claude-op)" = "claude-op" ] || { echo "claude-op has extra groups"; fail=1; }
sudo -n -l -U claude-op 2>&1 | grep -q "is not allowed to run sudo" || { echo "claude-op sudoers check failed"; fail=1; }
for f in "${REQUIRED_FILES[@]}"; do
  set +e; sudo -n test -f "$f"; rc=$?; set -e
  case $rc in 0) check -r "$f" read ;; 1) echo "INCONCLUSIVE: required $f missing"; fail=1 ;; *) echo "INCONCLUSIVE: sudo failed for $f"; fail=1 ;; esac
done
dir_state() { set +e; sudo -n test -d "$1"; local rc=$?; set -e; echo "$rc"; }
for d in "${REQUIRED_DIRS[@]}"; do
  case $(dir_state "$d") in
    0) check -r "$d" list; check -x "$d" traverse ;;
    1) echo "INCONCLUSIVE: required $d missing"; fail=1 ;;
    *) echo "INCONCLUSIVE: sudo failed for $d"; fail=1 ;;
  esac
done
for d in "${OPTIONAL_DIRS[@]}"; do
  case $(dir_state "$d") in
    0) check -r "$d" list; check -x "$d" traverse ;;
    1) echo "absent (nothing to protect): $d" ;;
    *) echo "INCONCLUSIVE: sudo failed for $d"; fail=1 ;;
  esac
done
[ "$fail" = 0 ] || { echo "ABORT: boundary check failed"; exit 1; }
echo "boundary OK"

echo "== 2. Root-owned config"
sudo install -d -o root -g root -m 0755 /etc/claude-op /etc/claude-code
sudo tee /etc/claude-op/firewall.nft >/dev/null <<NFT
table inet claude_op
delete table inet claude_op
table inet claude_op {
  chain out {
    type filter hook output priority 0; policy accept;
    meta skuid "claude-op" oifname "lo" tcp dport != ${GATEWAY_PORT} reject
  }
}
NFT
sudo tee /etc/claude-op/check-firewall.sh >/dev/null <<CHK
#!/bin/sh
set -eu
GATEWAY_PORT=${GATEWAY_PORT}
uid=\$(id -u claude-op)
/usr/sbin/nft -f /etc/claude-op/firewall.nft
/usr/sbin/nft list chain inet claude_op out \\
  | grep -Eq "meta skuid (\\"claude-op\\"|\$uid) oifname \\"lo\\" tcp dport != \$GATEWAY_PORT reject"
CHK
echo '{ "permissions": { "defaultMode": "default", "disableAutoMode": "disable" } }' \
  | sudo tee /etc/claude-op/rc-settings.json >/dev/null
MS=/etc/claude-code/managed-settings.json
if sudo test -e "$MS"; then
  # Accept an existing file (identical or hand-merged) only if it carries every required key.
  sudo python3 -I - "$MS" "$MANAGED_SETTINGS" <<'PY' || { echo "ABORT: $MS lacks required keys; merge the keys from the runbook by hand"; exit 1; }
import json, sys
have = json.load(open(sys.argv[1])); want = json.loads(sys.argv[2])
ok = all(have.get(k) == want[k] for k in ("allowManagedPermissionRulesOnly", "allowManagedHooksOnly"))
hp, wp = have.get("permissions", {}), want["permissions"]
ok = ok and all(hp.get(k) == wp[k] for k in ("defaultMode", "disableBypassPermissionsMode", "disableAutoMode"))
ok = ok and set(wp["deny"]) <= set(hp.get("deny", []))
sys.exit(0 if ok else 1)
PY
  echo "managed settings present with the required keys"
else
  printf '%s\n' "$MANAGED_SETTINGS" | sudo tee "$MS" >/dev/null
fi
sudo chown root:root /etc/claude-op/* "$MS"
sudo chmod 0644 /etc/claude-op/firewall.nft /etc/claude-op/rc-settings.json "$MS"
sudo chmod 0755 /etc/claude-op/check-firewall.sh

echo "== 3. Load and verify the loopback rule"
sudo /etc/claude-op/check-firewall.sh
echo "rule loaded"
timeout 3 bash -c "exec 3<>/dev/tcp/127.0.0.1/$BACKEND_PORT" \
  || { echo "INCONCLUSIVE: backend not listening on 127.0.0.1:$BACKEND_PORT"; exit 1; }
set +e
sudo -n -u claude-op /bin/bash -c '
  err=$(timeout 3 bash -c "exec 3<>/dev/tcp/127.0.0.1/$1" 2>&1); rc=$?
  [ $rc = 0 ] && exit 10
  case $err in *"Connection refused"*) exit 20 ;; esac
  exit 30' _ "$BACKEND_PORT"
rc=$?; set -e
case $rc in
  20) ;;
  10) echo "ABORT: backend reachable as claude-op"; exit 1 ;;
  *)  echo "INCONCLUSIVE: probe rc=$rc"; exit 1 ;;
esac
sudo -n -u claude-op curl -fsS --max-time 5 -o /dev/null "$HEALTH_URL" \
  || { echo "ABORT: gateway not reachable as claude-op at $HEALTH_URL"; exit 1; }
echo "loopback OK"

echo "== 4. Stop the earlier user-level or manual server (all checks passed)"
legacy=$CO_HOME/.config/systemd/user/claude-rc.service
if sudo -u claude-op test -f "$legacy"; then
  sudo -u claude-op XDG_RUNTIME_DIR=/run/user/$CO_UID systemctl --user disable --now claude-rc
  sudo -u claude-op rm -f "$legacy"
  sudo -u claude-op XDG_RUNTIME_DIR=/run/user/$CO_UID systemctl --user daemon-reload
fi
if sudo -u claude-op XDG_RUNTIME_DIR=/run/user/$CO_UID systemctl --user is-active --quiet claude-rc 2>/dev/null; then
  echo "ABORT: legacy user unit still active"; exit 1
fi
# Only the known legacy tmux session on the default socket, never other sessions.
sudo -u claude-op env TERM=xterm-256color tmux kill-session -t rc 2>/dev/null || true
sudo loginctl disable-linger claude-op 2>/dev/null || true
# A bridge pointer left by an earlier manually started server makes the new server try to resume
# that environment; move it aside as claude-op (kept as .old for inspection).
sudo -u claude-op find "$CO_HOME" -maxdepth 4 -name bridge-pointer.json \
  -exec sh -c 'for p; do mv -f "$p" "$p.old" && echo "moved aside: $p"; done' _ {} +

echo "== 5. System unit"
sudo tee /etc/systemd/system/claude-rc.service >/dev/null <<'UNIT'
[Unit]
Description=Claude remote-control (m5)
After=network-online.target
Wants=network-online.target
[Service]
Type=forking
User=claude-op
Group=claude-op
WorkingDirectory=/home/claude-op/work/gille-inference
Environment=TERM=xterm-256color
ExecStartPre=+/etc/claude-op/check-firewall.sh
ProtectProc=invisible
ProcSubset=pid
ExecStart=/usr/bin/tmux -L claude-rc new-session -d -s rc /home/claude-op/.local/bin/claude remote-control --settings /etc/claude-op/rc-settings.json --name m5 --spawn worktree --capacity 3 --no-create-session-in-dir --permission-mode default
ExecStop=/usr/bin/tmux -L claude-rc kill-server
Restart=always
RestartSec=30
[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload
sudo systemctl enable claude-rc
sudo systemctl restart claude-rc
sleep 15
systemctl is-active claude-rc
sudo -u claude-op env TERM=xterm-256color tmux -L claude-rc capture-pane -p -t rc | tail -8
echo "== Done. If the lines above show a y/n question, answer it in:"
echo "   sudo -u claude-op env TERM=xterm-256color tmux -L claude-rc attach -t rc   (then Ctrl-b d)"
