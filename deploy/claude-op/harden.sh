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
[ "$GATEWAY_PORT" != "$BACKEND_PORT" ] || { echo "ABORT: GATEWAY_PORT and BACKEND_PORT must differ"; exit 1; }
if [ -z "${HEALTH_URL:-}" ]; then
  ts_ip=$(tailscale ip -4 2>/dev/null | head -n1 || true)
  [ -n "$ts_ip" ] || { echo "Set HEALTH_URL (no Tailscale IPv4 found)"; exit 1; }
  HEALTH_URL="http://${ts_ip}:${GATEWAY_PORT}/healthz"
fi
# INFER-561: private, tailnet, link-local and multicast networks (the same list as in project-rc.sh).
BLOCKED_V4='10.0.0.0/8, 100.64.0.0/10, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16, 224.0.0.0/4, 255.255.255.255'
CO_UID=$(id -u claude-op)
CO_GID=$(id -g claude-op)
CO_HOME=/home/claude-op
WORKDIR=$CO_HOME/work/gille-inference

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
sudo -n true || { echo "ABORT: passwordless sudo is required for the checks"; exit 1; }
# Remote Control servers by pid, uid, working folder and cgroup (never argv).
# Prints "pid uid managed cwd" (cwd last: it may contain spaces), managed=1 when inside the system claude-rc unit.
rc_servers() {
  local pids rc
  set +e; pids=$(pgrep -f 'claude (remote-control|rc)( |$)'); rc=$?; set -e
  case $rc in 0|1) ;; *) echo "ABORT: pgrep failed (rc=$rc)" >&2; exit 1 ;; esac
  for pid in $pids; do
    uid=$(sudo stat -c %u "/proc/$pid" 2>/dev/null) || continue
    cwd=$(sudo readlink "/proc/$pid/cwd" 2>/dev/null || echo "?")
    if sudo grep -q 'system.slice/claude-rc.service' "/proc/$pid/cgroup" 2>/dev/null; then m=1; else m=0; fi
    echo "$pid $uid $m $cwd"
  done
}
# Only one server may serve the working folder ("folder already served").
servers=$(rc_servers)
while read -r pid uid m cwd; do
  [ -n "$pid" ] || continue
  if [ "$uid" != "$CO_UID" ] && [ "$cwd" = "$WORKDIR" -o "$cwd" = "?" ]; then
    echo "ABORT: another account (uid $uid, pid $pid) serves $WORKDIR; stop it first"; exit 1
  fi
done <<<"$servers"

# This script restarts the server, and a server without a login cannot start again. A running one goes
# on after its login is gone, so "active" proves nothing. Checks that the fields are filled, prints none.
set +e
sudo -n -u claude-op python3 -I -c '
import json, sys
try:
    login = json.load(open(sys.argv[1]))["claudeAiOauth"]
    ok = all(isinstance(login[k], str) and login[k].strip() for k in ("accessToken", "refreshToken"))
except (OSError, ValueError, KeyError, TypeError):
    ok = False
sys.exit(0 if ok else 10)' "$CO_HOME/.claude/.credentials.json"
rc=$?
set -e
case $rc in
  0) echo "login present" ;;
  10) echo "ABORT: claude-op is not logged in; nothing was changed. The owner logs in first (runbook, Re-login)"; exit 1 ;;
  *) echo "ABORT: could not check claude-op's login (rc=$rc); nothing was changed"; exit 1 ;;
esac

echo "== 1. OS boundary check"
fail=0
probe() { sudo -n -u claude-op /bin/sh -c 'if test "$1" "$2"; then exit 10; else exit 20; fi' _ "$1" "$2"; }
check() { set +e; probe "$1" "$2"; rc=$?; set -e
  case $rc in 20) ;; 10) echo "ACCESSIBLE ($3): $2"; fail=1 ;; *) echo "INCONCLUSIVE (rc=$rc): $2"; fail=1 ;; esac; }
[ "$(id -nG claude-op)" = "claude-op" ] || { echo "claude-op has extra groups"; fail=1; }
# Subordinate ids would carry another UID than the one the firewall matches.
! sudo grep -Eqs "^(claude-op|$CO_UID):" /etc/subuid || { echo "claude-op has subordinate user ids in /etc/subuid"; fail=1; }
set +e; sudo_l=$(sudo -n -l -U claude-op 2>&1); set -e
case $sudo_l in *"is not allowed to run sudo"*) ;; *) echo "claude-op sudoers check failed"; fail=1 ;; esac
for f in "${REQUIRED_FILES[@]}"; do
  set +e
  sudo -n /bin/sh -c 'if test -f "$1"; then exit 10; else exit 11; fi' _ "$f"
  rc=$?
  set -e
  case $rc in 10) check -r "$f" read ;; 11) echo "INCONCLUSIVE: required $f missing"; fail=1 ;; *) echo "INCONCLUSIVE: sudo failed for $f (rc=$rc)"; fail=1 ;; esac
done
# 0 = directory, 1 = absent, 2 = exists but is not a directory, other = sudo failure
dir_state() {
  set +e
  sudo -n /bin/sh -c 'if ! test -e "$1"; then exit 11; elif test -d "$1"; then exit 10; else exit 12; fi' _ "$1"
  local rc=$?
  set -e
  case $rc in 10) echo 0 ;; 11) echo 1 ;; 12) echo 2 ;; *) echo 9 ;; esac
}
for d in "${REQUIRED_DIRS[@]}"; do
  case $(dir_state "$d") in
    0) check -r "$d" list; check -x "$d" traverse ;;
    1) echo "INCONCLUSIVE: required $d missing"; fail=1 ;;
    2) echo "INCONCLUSIVE: $d is not a directory"; fail=1 ;;
    *) echo "INCONCLUSIVE: sudo failed for $d"; fail=1 ;;
  esac
done
for d in "${OPTIONAL_DIRS[@]}"; do
  case $(dir_state "$d") in
    0) check -r "$d" list; check -x "$d" traverse ;;
    1) echo "absent (nothing to protect): $d" ;;
    2) echo "INCONCLUSIVE: $d is not a directory"; fail=1 ;;
    *) echo "INCONCLUSIVE: sudo failed for $d"; fail=1 ;;
  esac
done
[ "$fail" = 0 ] || { echo "ABORT: boundary check failed"; exit 1; }
echo "boundary OK"

echo "== 1b. No work outside the unit: cron, at, linger (INFER-561, as in project-rc.sh)"
! sudo test -e /var/spool/cron/crontabs/claude-op || { echo "ABORT: claude-op has a crontab; review it, then: sudo crontab -r -u claude-op"; exit 1; }
if [ -n "$(sudo find /var/spool/cron/atjobs -maxdepth 1 -type f -user claude-op 2>/dev/null | head -n1)" ]; then
  echo "ABORT: claude-op has queued at jobs; review them (sudo atq, sudo atrm)"; exit 1
fi
# cron: without cron.allow everyone who is not in cron.deny may use crontab.
if sudo test -e /etc/cron.allow; then
  ! sudo grep -qx claude-op /etc/cron.allow || { echo "ABORT: claude-op is listed in /etc/cron.allow"; exit 1; }
else
  sudo grep -qxs claude-op /etc/cron.deny || echo claude-op | sudo tee -a /etc/cron.deny >/dev/null
fi
# at: with neither file only root may submit jobs; creating at.deny would widen that, so leave it.
if sudo test -e /etc/at.allow; then
  ! sudo grep -qx claude-op /etc/at.allow || { echo "ABORT: claude-op is listed in /etc/at.allow"; exit 1; }
elif sudo test -e /etc/at.deny; then
  sudo grep -qx claude-op /etc/at.deny || echo claude-op | sudo tee -a /etc/at.deny >/dev/null
fi
sudo install -d -m 0755 /etc/polkit-1/rules.d
sudo tee /etc/polkit-1/rules.d/49-claude-op-no-linger.rules >/dev/null <<'RULE'
// INFER-561: claude-op may not enable linger (a user manager outside its unit).
polkit.addRule(function(action, subject) {
  if ((action.id == "org.freedesktop.login1.set-self-linger" ||
       action.id == "org.freedesktop.login1.set-user-linger") && subject.user == "claude-op") {
    return polkit.Result.NO;
  }
});
RULE
sudo chmod 0644 /etc/polkit-1/rules.d/49-claude-op-no-linger.rules
echo "schedulers and linger closed"

echo "== 2. Root-owned config"
APPLIED=/etc/claude-op/applied.sha256   # digest of the config the running service was started with
# Strict: called only after every file is written; a hash error aborts (set -e).
snapshot() { sudo sha256sum /etc/claude-op/firewall.nft /etc/claude-op/check-firewall.sh \
  /etc/claude-op/rc-settings.json /etc/claude-code/managed-settings.json \
  /etc/systemd/system/claude-rc.service; }
applied=$(sudo cat "$APPLIED" 2>/dev/null || true)
pre=$(snapshot 2>/dev/null || true)   # what is on disk before this run, possibly hand-edited
if sudo test -d /etc/systemd/system/claude-rc.service.d && [ -n "$(sudo ls -A /etc/systemd/system/claude-rc.service.d)" ]; then
  echo "ABORT: drop-ins in /etc/systemd/system/claude-rc.service.d could change the unit; review them"; exit 1
fi
if sudo test -d /etc/claude-code/managed-settings.d && [ -n "$(sudo ls -A /etc/claude-code/managed-settings.d)" ]; then
  echo "ABORT: /etc/claude-code/managed-settings.d has drop-ins; review and merge them by hand"; exit 1
fi
# The firewall lets DNS through to the local stub only.
while read -r n; do
  [ "$n" = 127.0.0.53 ] || [ "$n" = 127.0.0.54 ] || { echo "ABORT: resolver '$n' is not the systemd-resolved stub"; exit 1; }
done < <(awk '$1 == "nameserver" {print $2}' /etc/resolv.conf | grep . || echo none)
sudo install -d -o root -g root -m 0755 /etc/claude-op /etc/claude-code
sudo tee /etc/claude-op/firewall.nft.new >/dev/null <<NFT
table inet claude_op
delete table inet claude_op
table inet claude_op {
  chain out {
    type filter hook output priority 0; policy accept;
    meta skuid "claude-op" ip daddr { 127.0.0.53, 127.0.0.54 } meta l4proto { tcp, udp } th dport 53 accept
    meta skuid "claude-op" oifname "lo" tcp dport ${GATEWAY_PORT} accept
    meta skuid "claude-op" oifname "lo" reject
    meta skuid "claude-op" fib daddr type local reject
    meta skuid "claude-op" ip daddr { ${BLOCKED_V4} } reject
    meta skuid "claude-op" meta nfproto ipv6 reject
  }
}
NFT
# Replacing the rule under a running server would leave it unverified if the check fails:
# stop the service first when the rule changes (it stays stopped until all checks pass).
if ! sudo cmp -s /etc/claude-op/firewall.nft.new /etc/claude-op/firewall.nft; then
  if systemctl is-active --quiet claude-rc; then
    echo "firewall rule changes: stopping claude-rc (open sessions will be archived)"
    sudo systemctl stop claude-rc
  fi
  # Not started at boot again until the new rule has passed every check below.
  if systemctl is-enabled --quiet claude-rc 2>/dev/null; then
    sudo systemctl disable claude-rc
  fi
fi
sudo mv -f /etc/claude-op/firewall.nft.new /etc/claude-op/firewall.nft
sudo tee /etc/claude-op/check-firewall.sh.new >/dev/null <<CHK
#!/bin/sh
set -eu
uid=\$(id -u claude-op)
/usr/sbin/nft -f /etc/claude-op/firewall.nft
# nft prints the account as a name or as a number, and may add "with icmp ..." to a reject.
rules=\$(/usr/sbin/nft list chain inet claude_op out)
for rule in 'oifname "lo" tcp dport ${GATEWAY_PORT} accept' 'oifname "lo" reject' 'fib daddr type local reject' \\
  'ip daddr \{ 10\.0\.0\.0/8, .* reject' '(meta nfproto ipv6 reject|reject with icmpv6 port-unreachable)'; do
  echo "\$rules" | grep -Eq "meta skuid (\\"claude-op\\"|\$uid) \$rule( with .*)?\$" || { echo "missing rule: \$rule" >&2; exit 1; }
done
# tailscaled opens connections as root for any local user who can reach its socket.
if [ -e /run/tailscale ]; then
  getfacl -cp /run/tailscale 2>/dev/null | grep -Eqx "user:(claude-op|\$uid):---" \\
    || { echo "/run/tailscale lacks the ACL that denies claude-op the tailscaled socket" >&2; exit 1; }
fi
CHK
sudo chmod 0755 /etc/claude-op/check-firewall.sh.new
sudo mv -f /etc/claude-op/check-firewall.sh.new /etc/claude-op/check-firewall.sh
echo '{ "permissions": { "defaultMode": "default", "disableAutoMode": "disable" } }' \
  | sudo tee /etc/claude-op/rc-settings.json >/dev/null
MS=/etc/claude-code/managed-settings.json
if sudo test -L "$MS" || { sudo test -e "$MS" && ! sudo test -f "$MS"; }; then
  echo "ABORT: $MS must be a regular file, not a link or other type"; exit 1
fi
if sudo test -e "$MS"; then
  # Accept an existing file (identical or hand-merged) only if it carries every required key.
  sudo python3 -I - "$MS" "$MANAGED_SETTINGS" <<'PY' || { echo "ABORT: $MS lacks required keys; merge the keys from the runbook by hand"; exit 1; }
import json, sys
have = json.load(open(sys.argv[1])); want = json.loads(sys.argv[2])
ok = all(have.get(k) is True for k in ("allowManagedPermissionRulesOnly", "allowManagedHooksOnly"))
hp, wp = have.get("permissions"), want["permissions"]
ok = ok and isinstance(hp, dict)
hp = hp if isinstance(hp, dict) else {}
ok = ok and all(type(hp.get(k)) is str and hp.get(k) == wp[k]
                for k in ("defaultMode", "disableBypassPermissionsMode", "disableAutoMode"))
deny = hp.get("deny")
ok = ok and isinstance(deny, list) and all(type(d) is str for d in deny) and set(wp["deny"]) <= set(deny)
ok = ok and not hp.get("allow") and not hp.get("ask")  # no rule may pre-approve tools
sys.exit(0 if ok else 1)
PY
  echo "managed settings present with the required keys"
else
  printf '%s\n' "$MANAGED_SETTINGS" | sudo tee "$MS" >/dev/null
fi
sudo chown root:root /etc/claude-op/* "$MS"
sudo chmod 0644 /etc/claude-op/firewall.nft /etc/claude-op/rc-settings.json "$MS"
sudo chmod 0755 /etc/claude-op/check-firewall.sh

echo "== 3. Load and verify the firewall"
# The ACL is lost when tailscaled restarts and recreates its directory, so a drop-in sets it again.
command -v setfacl >/dev/null && command -v getfacl >/dev/null || { echo "ABORT: setfacl/getfacl missing (apt install acl)"; exit 1; }
if systemctl cat tailscaled.service >/dev/null 2>&1 || sudo test -e /run/tailscale; then
  sudo install -d -m 0755 /etc/systemd/system/tailscaled.service.d
  printf '%s\n' '# INFER-561: claude-op may not use the tailscaled LocalAPI (deploy/claude-op/harden.sh).' \
    '[Service]' "ExecStartPre=-$(command -v setfacl) -m u:claude-op:--- /run/tailscale" \
    | sudo tee /etc/systemd/system/tailscaled.service.d/49-claude-op-no-localapi.conf >/dev/null
  sudo chmod 0644 /etc/systemd/system/tailscaled.service.d/49-claude-op-no-localapi.conf
  sudo systemctl daemon-reload
fi
if sudo test -e /run/tailscale; then sudo setfacl -m u:claude-op:--- /run/tailscale; fi
sudo /etc/claude-op/check-firewall.sh
echo "rule loaded"
# claude-rc loads the table before each start. This unit loads it at boot as well, so that nothing
# runs as claude-op without it when claude-rc starts late or is disabled.
sudo tee /etc/systemd/system/claude-op-firewall.service >/dev/null <<'FWUNIT'
[Unit]
Description=Firewall for the claude-op account (INFER-561)
After=nftables.service
# A restart of nftables flushes every table, so load this one again afterwards.
PartOf=nftables.service
Before=network-pre.target cron.service atd.service claude-rc.service
Wants=network-pre.target
DefaultDependencies=no
RequiresMountsFor=/etc /usr
Conflicts=shutdown.target
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f /etc/claude-op/firewall.nft
[Install]
WantedBy=multi-user.target nftables.service
FWUNIT
sudo chmod 0644 /etc/systemd/system/claude-op-firewall.service
sudo systemctl daemon-reload
sudo systemctl enable --quiet claude-op-firewall
sudo systemctl restart claude-op-firewall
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
# Any address in the tailnet range will do: the rule refuses it at once, without it a probe times out.
set +e
err=$(sudo -n -u claude-op timeout 3 bash -c 'exec 3<>/dev/tcp/100.64.0.10/80' 2>&1); rc=$?; set -e
case "$rc $err" in
  0\ *) echo "ABORT: the tailnet is reachable as claude-op"; exit 1 ;;
  *"Connection refused"*) ;;
  *) echo "ABORT: a connection to the tailnet was not refused (rc=$rc)"; exit 1 ;;
esac
sudo -n -u claude-op curl -sS --max-time 15 -o /dev/null https://api.anthropic.com/ \
  || { echo "ABORT: claude-op cannot reach the internet; Remote Control needs it"; exit 1; }
echo "egress OK"

echo "== 4. Stop the earlier user-level or manual server (all checks passed)"
legacy=$CO_HOME/.config/systemd/user/claude-rc.service
legacy_unit=0
if sudo -u claude-op test -f "$legacy"; then
  sudo -u claude-op XDG_RUNTIME_DIR=/run/user/$CO_UID systemctl --user disable --now claude-rc
  legacy_unit=1
  sudo -u claude-op rm -f "$legacy"
  sudo -u claude-op XDG_RUNTIME_DIR=/run/user/$CO_UID systemctl --user daemon-reload
fi
if sudo -u claude-op XDG_RUNTIME_DIR=/run/user/$CO_UID systemctl --user is-active --quiet claude-rc 2>/dev/null; then
  echo "ABORT: legacy user unit still active"; exit 1
fi
# Only the known legacy tmux session on the default socket, never other sessions.
legacy_stopped=$legacy_unit
if sudo -u claude-op env TERM=xterm-256color tmux has-session -t =rc 2>/dev/null; then
  sudo -u claude-op env TERM=xterm-256color tmux kill-session -t =rc && legacy_stopped=1
fi
sudo loginctl disable-linger claude-op 2>/dev/null || true
sleep 2
# Any claude-op server still running outside the system unit is unmanaged: stop and abort.
servers=$(rc_servers)
while read -r pid uid m cwd; do
  [ -n "$pid" ] || continue
  if [ "$uid" = "$CO_UID" ] && [ "$m" = 0 ]; then
    echo "ABORT: unmanaged Remote Control server as claude-op (pid $pid); stop it first"; exit 1
  fi
done <<<"$servers"
# A bridge pointer left by an earlier manually started server makes the new server try to resume
# that environment. Look only in the account home and its Claude config, never the work tree;
# move it aside as claude-op without overwriting an earlier copy.
if [ "$legacy_stopped" = 1 ] || [ -z "$applied" ]; then
  sudo -u claude-op find "$CO_HOME" "$CO_HOME/.claude" -maxdepth 1 -name bridge-pointer.json \
    -exec sh -c 'for p; do mv -n "$p" "$p.old.$(date +%s)" && echo "moved aside: $p"; done' _ {} +
  if sudo -u claude-op test -d "$CO_HOME/.claude/projects"; then
    sudo -u claude-op find "$CO_HOME/.claude/projects" -maxdepth 2 -name bridge-pointer.json \
      -exec sh -c 'for p; do mv -n "$p" "$p.old.$(date +%s)" && echo "moved aside: $p"; done' _ {} +
  fi
fi

echo "== 5. System unit"
sudo tee /etc/systemd/system/claude-rc.service.new >/dev/null <<'UNIT'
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
# A tmux server on this socket not started by the unit would be reused outside its isolation.
ExecStartPre=-/usr/bin/tmux -L claude-rc kill-server
ProtectProc=invisible
ProcSubset=pid
ExecStart=/usr/bin/tmux -L claude-rc new-session -d -s rc /home/claude-op/.local/bin/claude remote-control --settings /etc/claude-op/rc-settings.json --name m5 --spawn worktree --capacity 3 --no-create-session-in-dir --permission-mode default
ExecStop=/usr/bin/tmux -L claude-rc kill-server
Restart=always
RestartSec=30
# INFER-604: the interactive sessions get a fixed memory budget (heavy work goes through the M5
# job queue); an OOM inside one session must not take the whole unit down.
MemoryHigh=7G
MemoryMax=8G
MemorySwapMax=0
OOMPolicy=continue
[Install]
WantedBy=multi-user.target
UNIT
sudo install -o root -g root -m 0644 /etc/systemd/system/claude-rc.service.new /etc/systemd/system/claude-rc.service.stage
sudo mv -f /etc/systemd/system/claude-rc.service.stage /etc/systemd/system/claude-rc.service
sudo rm -f /etc/systemd/system/claude-rc.service.new
sudo systemctl daemon-reload
dropins=$(systemctl show -p DropInPaths --value claude-rc)
[ -z "$dropins" ] || { echo "ABORT: claude-rc has drop-ins ($dropins); review them"; exit 1; }
# Restarting archives open sessions; only restart when something changed or it is not running.
# A tmux server on the unit's socket that systemd did not start (for example left over from the
# interactive bootstrap) would be reused by ExecStart outside the unit's isolation.
tmux_pid=$(sudo -u claude-op env TERM=xterm-256color tmux -L claude-rc display-message -p '#{pid}' 2>/dev/null || true)
if [ -n "$tmux_pid" ] && ! sudo grep -q 'system.slice/claude-rc.service' "/proc/$tmux_pid/cgroup" 2>/dev/null; then
  echo "ABORT: a tmux server outside the unit runs on socket claude-rc (pid $tmux_pid); stop it:"
  echo "   sudo -u claude-op tmux -L claude-rc kill-server"; exit 1
fi
unit_groups_clean() {
  local pids pid prc grc g line
  set +e
  pids=$(pgrep -u "$CO_UID")
  prc=$?
  set -e
  case $prc in 0|1) ;; *) return 1 ;; esac
  for pid in $pids; do
    sudo test -e "/proc/$pid" || continue
    set +e
    sudo grep -Eq '^0::/system\.slice/claude-rc\.service(/|$)' "/proc/$pid/cgroup" 2>/dev/null
    grc=$?
    set -e
    case $grc in
      0) ;;
      1) continue ;;
      *) sudo test -e "/proc/$pid" || continue; return 1 ;;
    esac
    line=$(sudo awk '/^Groups:/ { for (i = 2; i <= NF; i++) print $i }' "/proc/$pid/status" 2>/dev/null) \
      || { sudo test -e "/proc/$pid" || continue; return 1; }
    for g in $line; do
      [ "$g" = "$CO_GID" ] || return 1
    done
  done
  return 0
}
groups_stale=0
if systemctl is-active --quiet claude-rc && ! unit_groups_clean; then
  echo "running claude-rc processes carry an extra group; restart required"
  groups_stale=1
fi
current=$(snapshot)
if [ "$current" = "$applied" ] && [ "$pre" = "$applied" ] && [ "$legacy_stopped" = 0 ] && [ "$groups_stale" = 0 ] && systemctl is-active --quiet claude-rc; then
  echo "configuration unchanged and service healthy: not restarting (open sessions kept)"
else
  echo "restarting claude-rc: open sessions on the host will be archived"
  sudo systemctl restart claude-rc
  sleep 15
  systemctl is-active --quiet claude-rc || { echo "ABORT: claude-rc did not start"; exit 1; }
  printf '%s\n' "$current" | sudo tee "$APPLIED" >/dev/null
fi
post_tmux_pid=$(systemctl show -p MainPID --value claude-rc)
if [ "${post_tmux_pid:-0}" -le 0 ] \
  || [ "$(sudo readlink "/proc/$post_tmux_pid/exe" 2>/dev/null || true)" != /usr/bin/tmux ] \
  || ! sudo grep -Eq '^0::/system\.slice/claude-rc\.service$' "/proc/$post_tmux_pid/cgroup" 2>/dev/null; then
  echo "ABORT: tmux server for claude-rc is missing or outside system.slice/claude-rc.service (pid=${post_tmux_pid:-none})"; exit 1
fi
systemctl is-active claude-rc
# Enable at boot only after every check and the start have succeeded.
sudo systemctl enable claude-rc
sudo -u claude-op env TERM=xterm-256color tmux -L claude-rc capture-pane -p -t rc | tail -8
echo "== Done. If the lines above show a y/n question, answer it in:"
echo "   sudo -u claude-op env TERM=xterm-256color tmux -L claude-rc attach -t rc   (then Ctrl-b d)"
