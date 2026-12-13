#!/bin/bash
# Serve one more, pre-approved folder from the hardened on-box Remote Control setup on the M5.
# Runbook: docs/m5-onbox-remote-control.md, "Extra folders" (INFER-591).
#
# Run as the admin user on the host, after deploy/claude-op/harden.sh has been applied:
#   bash deploy/claude-op/add-folder.sh add <name>      install/re-apply and start claude-rc-<name>
#   bash deploy/claude-op/add-folder.sh remove <name>   stop, disable and delete claude-rc-<name>
#
# Only names in the allow-list below are accepted; a new folder needs a reviewed change and an
# INFER ticket. Each extra folder gets its own system unit with the SAME account, firewall rule,
# managed settings and process isolation as claude-rc.service, plus hard resource caps so a long
# CPU job cannot take memory or CPU from production. Touches no GPU, model, gateway or container.
# Stops at the first failed or inconclusive check.
set -euo pipefail
export LC_ALL=C
usage() { echo "usage: $0 add|remove <name>"; exit 2; }
[ $# -eq 2 ] || usage
ACTION=$1 NAME=$2

# Allow-list: name -> folder and caps. MEM_HIGH throttles, MEM_MAX is the hard cgroup limit
# (no swap), CPU_QUOTA caps CPU time (100% = one CPU), CAPACITY caps concurrent sessions.
case $NAME in
  sagascript) # INFER-591: overnight CPU distillation; ticket asks for ~40 GB
    FOLDER=/home/claude-op/work/sagascript MEM_HIGH=38G MEM_MAX=40G CPU_QUOTA=1600% CAPACITY=1 ;;
  *) echo "ABORT: '$NAME' is not an approved extra folder (see the allow-list in $0)"; exit 1 ;;
esac
case $ACTION in add|remove) ;; *) usage ;; esac
UNIT=claude-rc-$NAME
UNIT_FILE=/etc/systemd/system/$UNIT.service
SOCK=claude-rc-$NAME
APPLIED=/etc/claude-op/extra-$NAME.sha256

sudo -n true || { echo "ABORT: passwordless sudo is required for the checks"; exit 1; }

if [ "$ACTION" = remove ]; then
  echo "== Removing $UNIT (open sessions in it will be archived)"
  sudo systemctl disable --now "$UNIT" 2>/dev/null || true
  sudo rm -f "$UNIT_FILE" "$APPLIED"
  sudo systemctl daemon-reload
  if systemctl is-active --quiet "$UNIT"; then echo "ABORT: $UNIT still active"; exit 1; fi
  echo "== Done. $FOLDER itself is left untouched."
  exit 0
fi

echo "== 0. The base hardening is applied and healthy"
# Same files and digest that harden.sh records after a verified start. A mismatch means the base
# setup was changed or never verified: re-run harden.sh first.
base=$(sudo sha256sum /etc/claude-op/firewall.nft /etc/claude-op/check-firewall.sh \
  /etc/claude-op/rc-settings.json /etc/claude-code/managed-settings.json \
  /etc/systemd/system/claude-rc.service)
[ "$base" = "$(sudo cat /etc/claude-op/applied.sha256 2>/dev/null || true)" ] \
  || { echo "ABORT: base configuration differs from the one harden.sh verified; re-run harden.sh"; exit 1; }
systemctl is-active --quiet claude-rc || { echo "ABORT: claude-rc is not running; re-run harden.sh"; exit 1; }
sudo /etc/claude-op/check-firewall.sh || { echo "ABORT: loopback rule not verified"; exit 1; }
echo "base OK"

echo "== 1. Folder"
CO_UID=$(id -u claude-op)
sudo test -d "$FOLDER" && ! sudo test -L "$FOLDER" \
  || { echo "ABORT: $FOLDER must be an existing directory, not a link"; exit 1; }
[ "$(sudo realpath -e "$FOLDER")" = "$FOLDER" ] || { echo "ABORT: $FOLDER resolves elsewhere"; exit 1; }
[ "$(sudo stat -c %u "$FOLDER")" = "$CO_UID" ] || { echo "ABORT: $FOLDER is not owned by claude-op"; exit 1; }
[ "$(sudo -n -u claude-op git -C "$FOLDER" rev-parse --show-toplevel 2>/dev/null)" = "$FOLDER" ] \
  || { echo "ABORT: $FOLDER is not the top of a git work tree (needed for --spawn worktree)"; exit 1; }
echo "folder OK"

echo "== 2. Nobody else serves the folder"
# Same identification as harden.sh: pid, uid, cwd and cgroup, never argv.
set +e; pids=$(pgrep -f 'claude (remote-control|rc)( |$)'); rc=$?; set -e
case $rc in 0|1) ;; *) echo "ABORT: pgrep failed (rc=$rc)"; exit 1 ;; esac
for pid in $pids; do
  cwd=$(sudo readlink "/proc/$pid/cwd" 2>/dev/null || echo "?")
  [ "$cwd" = "$FOLDER" ] || [ "$cwd" = "?" ] || continue
  if ! sudo grep -q "system.slice/$UNIT.service" "/proc/$pid/cgroup" 2>/dev/null; then
    echo "ABORT: pid $pid serves $FOLDER outside $UNIT; stop it first"; exit 1
  fi
done
tmux_pid=$(sudo -u claude-op env TERM=xterm-256color tmux -L "$SOCK" display-message -p '#{pid}' 2>/dev/null || true)
if [ -n "$tmux_pid" ] && ! sudo grep -q "system.slice/$UNIT.service" "/proc/$tmux_pid/cgroup" 2>/dev/null; then
  echo "ABORT: a tmux server outside the unit runs on socket $SOCK (pid $tmux_pid); stop it:"
  echo "   sudo -u claude-op tmux -L $SOCK kill-server"; exit 1
fi

echo "== 3. System unit"
if sudo test -d "/etc/systemd/system/$UNIT.service.d" && [ -n "$(sudo ls -A "/etc/systemd/system/$UNIT.service.d")" ]; then
  echo "ABORT: drop-ins in /etc/systemd/system/$UNIT.service.d could change the unit; review them"; exit 1
fi
sudo tee "$UNIT_FILE.new" >/dev/null <<UNIT
[Unit]
Description=Claude remote-control (m5, ${NAME})
After=network-online.target claude-rc.service
Wants=network-online.target
[Service]
Type=forking
User=claude-op
Group=claude-op
WorkingDirectory=${FOLDER}
Environment=TERM=xterm-256color
ExecStartPre=+/etc/claude-op/check-firewall.sh
ExecStartPre=-/usr/bin/tmux -L ${SOCK} kill-server
ProtectProc=invisible
ProcSubset=pid
Nice=19
CPUWeight=idle
CPUQuota=${CPU_QUOTA}
IOSchedulingClass=idle
MemoryHigh=${MEM_HIGH}
MemoryMax=${MEM_MAX}
MemorySwapMax=0
OOMScoreAdjust=1000
TasksMax=4096
ExecStart=/usr/bin/tmux -L ${SOCK} new-session -d -s rc /home/claude-op/.local/bin/claude remote-control --settings /etc/claude-op/rc-settings.json --name m5-${NAME} --spawn worktree --capacity ${CAPACITY} --no-create-session-in-dir --permission-mode default
ExecStop=/usr/bin/tmux -L ${SOCK} kill-server
Restart=always
RestartSec=30
[Install]
WantedBy=multi-user.target
UNIT
sudo chown root:root "$UNIT_FILE.new"
sudo chmod 0644 "$UNIT_FILE.new"
sudo mv -f "$UNIT_FILE.new" "$UNIT_FILE"
sudo systemctl daemon-reload
dropins=$(systemctl show -p DropInPaths --value "$UNIT")
[ -z "$dropins" ] || { echo "ABORT: $UNIT has drop-ins ($dropins); review them"; exit 1; }
current="$base
$(sudo sha256sum "$UNIT_FILE")"
if [ "$current" = "$(sudo cat "$APPLIED" 2>/dev/null || true)" ] && systemctl is-active --quiet "$UNIT"; then
  echo "configuration unchanged and service healthy: not restarting (open sessions kept)"
else
  echo "(re)starting $UNIT: open sessions in it will be archived"
  sudo systemctl restart "$UNIT"
  sleep 15
  systemctl is-active --quiet "$UNIT" || { echo "ABORT: $UNIT did not start"; exit 1; }
fi

echo "== 4. Verify the caps and isolation took effect"
fail=0
want() { local got; got=$(systemctl show -p "$1" --value "$UNIT")
  [ "$got" = "$2" ] || { echo "MISMATCH $1: got '$got', want '$2'"; fail=1; }; }
bytes() { numfmt --from=iec "$1"; }
want User claude-op
want MemoryMax "$(bytes "$MEM_MAX")"
want MemoryHigh "$(bytes "$MEM_HIGH")"
want MemorySwapMax 0
want CPUQuotaPerSecUSec "$(( ${CPU_QUOTA%\%} / 100 ))s"
want ProtectProc invisible
want OOMScoreAdjust 1000
tmux_pid=$(sudo -u claude-op env TERM=xterm-256color tmux -L "$SOCK" display-message -p '#{pid}' 2>/dev/null || true)
{ [ -n "$tmux_pid" ] && sudo grep -q "system.slice/$UNIT.service" "/proc/$tmux_pid/cgroup"; } \
  || { echo "MISMATCH: tmux server on $SOCK is not inside $UNIT"; fail=1; }
[ "$fail" = 0 ] || { echo "ABORT: verification failed; stopping $UNIT"; sudo systemctl stop "$UNIT"; exit 1; }
printf '%s\n' "$current" | sudo tee "$APPLIED" >/dev/null
# Enable at boot only after every check and the start have succeeded.
sudo systemctl enable "$UNIT"
systemctl is-active "$UNIT"
sudo -u claude-op env TERM=xterm-256color tmux -L "$SOCK" capture-pane -p -t rc | tail -8
echo "== Done. It shows up as Remote Control environment 'm5-${NAME}'. If the lines above show a"
echo "   y/n question (workspace trust), answer it in:"
echo "   sudo -u claude-op env TERM=xterm-256color tmux -L $SOCK attach -t rc   (then Ctrl-b d)"
