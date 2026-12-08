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
others=$(pgrep -a -f 'claude remote-control' || true)
if [ -n "$others" ]; then
  while read -r pid _; do
    owner=$(ps -o user= -p "$pid" 2>/dev/null || true)
    if [ -n "$owner" ] && [ "$owner" != claude-op ]; then
      echo "ABORT: another Remote Control server runs as $owner (pid $pid); stop it first"; exit 1
    fi
  done <<<"$others"
fi

echo "== 1. Stop the earlier user-level or manual server"
if [ -f "$CO_HOME/.config/systemd/user/claude-rc.service" ]; then
  sudo -u claude-op XDG_RUNTIME_DIR=/run/user/$CO_UID systemctl --user disable --now claude-rc || true
  sudo rm -f "$CO_HOME/.config/systemd/user/claude-rc.service"
fi
sudo systemctl stop claude-rc 2>/dev/null || true
sudo -u claude-op env TERM=xterm-256color tmux kill-server 2>/dev/null || true
sudo -u claude-op env TERM=xterm-256color tmux -L claude-rc kill-server 2>/dev/null || true
sudo loginctl disable-linger claude-op 2>/dev/null || true
# A bridge pointer left by an earlier manually started server makes the new server try to resume
# that environment; move it aside (kept as .old for inspection).
while IFS= read -r ptr; do
  sudo mv -f "$ptr" "${ptr}.old" && echo "moved aside: $ptr"
done < <(sudo find "$CO_HOME" -maxdepth 4 -name bridge-pointer.json 2>/dev/null)

echo "== 2. OS boundary check"
fail=0
probe() { sudo -n -u claude-op /bin/sh -c 'if test "$1" "$2"; then exit 10; else exit 20; fi' _ "$1" "$2"; }
check() { set +e; probe "$1" "$2"; rc=$?; set -e
  case $rc in 20) ;; 10) echo "ACCESSIBLE ($3): $2"; fail=1 ;; *) echo "INCONCLUSIVE (rc=$rc): $2"; fail=1 ;; esac; }
[ "$(id -nG claude-op)" = "claude-op" ] || { echo "claude-op has extra groups"; fail=1; }
sudo -n -l -U claude-op 2>&1 | grep -q "is not allowed to run sudo" || { echo "claude-op sudoers check failed"; fail=1; }
for f in "${REQUIRED_FILES[@]}"; do
  if sudo -n test -f "$f"; then check -r "$f" read; else echo "INCONCLUSIVE: required $f missing"; fail=1; fi
done
for d in "${REQUIRED_DIRS[@]}"; do
  if sudo -n test -d "$d"; then check -r "$d" list; check -x "$d" traverse
  else echo "INCONCLUSIVE: required $d missing"; fail=1; fi
done
for d in "${OPTIONAL_DIRS[@]}"; do
  if sudo -n test -d "$d"; then check -r "$d" list; check -x "$d" traverse
  else echo "absent (nothing to protect): $d"; fi
done
[ "$fail" = 0 ] || { echo "ABORT: boundary check failed"; exit 1; }
echo "boundary OK"

echo "== 3. Root-owned config"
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
  if printf '%s\n' "$MANAGED_SETTINGS" | sudo cmp -s - "$MS"; then
    echo "managed settings already in place"
  else
    echo "ABORT: $MS exists with other content; merge the keys from the runbook by hand"; exit 1
  fi
else
  printf '%s\n' "$MANAGED_SETTINGS" | sudo tee "$MS" >/dev/null
fi
sudo chown root:root /etc/claude-op/* "$MS"
sudo chmod 0644 /etc/claude-op/firewall.nft /etc/claude-op/rc-settings.json "$MS"
sudo chmod 0755 /etc/claude-op/check-firewall.sh

echo "== 4. Load and verify the loopback rule"
sudo /etc/claude-op/check-firewall.sh && echo "rule loaded"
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
sudo -n -u claude-op curl -fsS -o /dev/null "$HEALTH_URL" \
  || { echo "ABORT: gateway not reachable as claude-op at $HEALTH_URL"; exit 1; }
echo "loopback OK"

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
