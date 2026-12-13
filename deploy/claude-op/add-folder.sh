#!/bin/bash
# Serve one more, pre-approved folder from the hardened on-box Remote Control setup on the M5.
# Runbook: docs/m5-onbox-remote-control.md, "Extra folders" (INFER-591).
#
# Run as the admin user on the host, after deploy/claude-op/harden.sh has been applied:
#   bash deploy/claude-op/add-folder.sh add <name>      install/re-apply and start claude-rc-<name>
#   bash deploy/claude-op/add-folder.sh remove <name>   stop, disable and delete claude-rc-<name>
#
# Only names in the allow-list below are accepted for add; a new folder needs a reviewed change and
# an INFER ticket. Each extra folder gets its own system unit with the SAME account, firewall rule,
# managed settings and process isolation as claude-rc.service, plus hard resource caps and a
# host-memory guard so a long CPU job cannot take memory or CPU from production. Touches no GPU,
# model, gateway or container. Stops at the first failed or inconclusive check; an abort after the
# unit files are written leaves the unit stopped and disabled.
set -euo pipefail
export LC_ALL=C
usage() { echo "usage: $0 add|remove <name>"; exit 2; }
[ $# -eq 2 ] || usage
ACTION=$1 NAME=$2
case $ACTION in add|remove) ;; *) usage ;; esac
[[ $NAME =~ ^[a-z0-9][a-z0-9-]{0,31}$ ]] || { echo "ABORT: '$NAME' is not an approved extra folder (invalid name)"; exit 1; }

# Allow-list: name -> folder and caps. MEM_HIGH throttles, MEM_MAX is the hard cgroup limit (no
# swap), CPU_QUOTA caps CPU time (100% = one CPU), SHM is the private /dev/shm size (charged to the
# unit, freed when it stops), CAPACITY caps concurrent sessions. FLOOR is the host memory reserve:
# the unit starts only when MemAvailable >= MEM_MAX + FLOOR, and a root guard stops it as soon as
# MemAvailable falls below FLOOR (for example while a model loads). GPU memory on the M5 is host RAM
# outside any cgroup and gateway admission does not see this unit, so a cgroup cap alone does not
# protect production.
case $NAME in
  sagascript) # INFER-591: overnight CPU distillation; ticket asks for ~40 GB
    FOLDER=/home/claude-op/work/sagascript MEM_HIGH=38G MEM_MAX=40G CPU_QUOTA=1600% SHM=8G CAPACITY=1 FLOOR=16G ;;
  *) if [ "$ACTION" = add ]; then
       echo "ABORT: '$NAME' is not an approved extra folder (see the allow-list in $0)"; exit 1
     fi ;;  # remove accepts a retired name so its unit can still be cleaned up
esac
UNIT=claude-rc-$NAME
UNIT_FILE=/etc/systemd/system/$UNIT.service
GUARD=claude-rc-$NAME-guard
GUARD_FILE=/etc/systemd/system/$GUARD.service
# tmux socket in the unit's own RuntimeDirectory: with PrivateTmp the unit cannot see the shared
# /tmp/tmux-<uid>/ sockets, so a session cannot hand work to the uncapped base unit's tmux server.
SOCK=/run/$UNIT/tmux.sock
PRECHECK=/etc/claude-op/precheck-$NAME.sh
GUARD_SH=/etc/claude-op/guard-$NAME.sh
APPLIED=/etc/claude-op/extra-$NAME.sha256

sudo -n true || { echo "ABORT: passwordless sudo is required for the checks"; exit 1; }

if [ "$ACTION" = remove ]; then
  echo "== Removing $UNIT (open sessions in it will be archived)"
  for u in "$UNIT" "$GUARD"; do
    if [ "$(systemctl show -p LoadState --value "$u" 2>/dev/null)" != not-found ]; then
      sudo systemctl disable --now "$u" || { echo "ABORT: could not stop/disable $u; nothing deleted"; exit 1; }
    fi
    ! systemctl is-active --quiet "$u" || { echo "ABORT: $u still active; nothing deleted"; exit 1; }
  done
  sudo rm -f "$UNIT_FILE" "$GUARD_FILE" "$APPLIED" "$PRECHECK" "$GUARD_SH"
  sudo systemctl daemon-reload
  echo "== Done. The folder itself is left untouched."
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
# A digest cannot see later changes to the account or to drop-ins: re-check those here.
[ "$(id -nG claude-op)" = "claude-op" ] || { echo "ABORT: claude-op has extra groups"; exit 1; }
set +e; sudo_l=$(sudo -n -l -U claude-op 2>&1); set -e
case $sudo_l in *"is not allowed to run sudo"*) ;; *) echo "ABORT: claude-op may run sudo"; exit 1 ;; esac
for d in /etc/claude-code/managed-settings.d /etc/systemd/system/claude-rc.service.d; do
  if sudo test -d "$d" && [ -n "$(sudo ls -A "$d")" ]; then echo "ABORT: $d has drop-ins; re-run harden.sh"; exit 1; fi
done
[ -z "$(systemctl show -p DropInPaths --value claude-rc)" ] || { echo "ABORT: claude-rc has drop-ins"; exit 1; }
echo "base OK"

echo "== 1. No way out of the caps through schedulers or a user manager"
# cron/at jobs and a lingering user manager would run claude-op work outside any capped unit.
CRON_ALLOW=/etc/cron.allow CRON_DENY=/etc/cron.deny AT_ALLOW=/etc/at.allow AT_DENY=/etc/at.deny
POLKIT_RULE=/etc/polkit-1/rules.d/49-claude-op-no-linger.rules
! sudo test -e /var/spool/cron/crontabs/claude-op || { echo "ABORT: claude-op has a crontab (crontab -r -u claude-op)"; exit 1; }
! sudo test -e /var/lib/systemd/linger/claude-op || { echo "ABORT: claude-op lingers (loginctl disable-linger claude-op)"; exit 1; }
if [ -n "$(sudo find /var/spool/cron/atjobs -maxdepth 1 -type f -user claude-op 2>/dev/null | head -n1)" ]; then
  echo "ABORT: claude-op has queued at jobs (atq / atrm as root)"; exit 1
fi
deny() {  # $1 allow file, $2 deny file
  if sudo test -e "$1"; then
    ! sudo grep -qx claude-op "$1" || { echo "ABORT: claude-op is listed in $1"; exit 1; }
  else
    sudo grep -qx claude-op "$2" 2>/dev/null || echo claude-op | sudo tee -a "$2" >/dev/null
  fi
}
deny "$CRON_ALLOW" "$CRON_DENY"
deny "$AT_ALLOW" "$AT_DENY"
sudo install -d -m 0755 /etc/polkit-1/rules.d
sudo tee "$POLKIT_RULE" >/dev/null <<'RULE'
// INFER-591: claude-op may not enable linger (a user manager outside its capped units).
polkit.addRule(function(action, subject) {
  if ((action.id == "org.freedesktop.login1.set-self-linger" ||
       action.id == "org.freedesktop.login1.set-user-linger") && subject.user == "claude-op") {
    return polkit.Result.NO;
  }
});
RULE
sudo chown root:root "$POLKIT_RULE"
sudo chmod 0644 "$POLKIT_RULE"
echo "schedulers and linger closed"

echo "== 2. Root-owned precheck and memory guard"
kib() { echo $(( $(numfmt --from=iec "$1") / 1024 )); }
NEED_KIB=$(( $(kib "$MEM_MAX") + $(kib "$FLOOR") ))
FLOOR_KIB=$(kib "$FLOOR")
# Runs as root before every start (ExecStartPre): claude-op can rename entries in its own home
# after this script has run, and memory may be taken by models at any time.
sudo tee "$PRECHECK.new" >/dev/null <<CHK
#!/bin/sh
set -eu
d=${FOLDER}
test -d "\$d" && test ! -L "\$d"
test "\$(realpath -e "\$d")" = "\$d"
test "\$(stat -c %u "\$d")" = "\$(id -u claude-op)"
avail=\$(awk '/^MemAvailable:/ {print \$2}' /proc/meminfo)
[ "\$avail" -ge ${NEED_KIB} ] || { echo "MemAvailable \$avail KiB < ${NEED_KIB} KiB: not starting" >&2; exit 1; }
CHK
sudo tee "$GUARD_SH.new" >/dev/null <<GRD
#!/bin/sh
# Stops ${UNIT} as soon as host MemAvailable drops below ${FLOOR} (INFER-591).
while :; do
  avail=\$(awk '/^MemAvailable:/ {print \$2}' /proc/meminfo)
  if [ "\$avail" -lt ${FLOOR_KIB} ]; then
    echo "MemAvailable \$avail KiB < ${FLOOR_KIB} KiB: stopping ${UNIT}"
    systemctl stop --no-block ${UNIT}.service
  fi
  sleep 2
done
GRD
for f in "$PRECHECK" "$GUARD_SH"; do
  sudo chown root:root "$f.new"; sudo chmod 0755 "$f.new"; sudo mv -f "$f.new" "$f"
done
sudo "$PRECHECK" || { echo "ABORT: $FOLDER must be a real directory (no link) owned by claude-op, and MemAvailable >= $MEM_MAX + $FLOOR"; exit 1; }
[ "$(sudo -n -u claude-op git -C "$FOLDER" rev-parse --show-toplevel 2>/dev/null)" = "$FOLDER" ] \
  || { echo "ABORT: $FOLDER is not the top of a git work tree (needed for --spawn worktree)"; exit 1; }
echo "precheck OK"

echo "== 3. Nobody else serves the folder"
# Same identification as harden.sh: pid, uid, cwd and cgroup.
set +e; pids=$(pgrep -f 'claude (remote-control|rc)( |$)'); rc=$?; set -e
case $rc in 0|1) ;; *) echo "ABORT: pgrep failed (rc=$rc)"; exit 1 ;; esac
for pid in $pids; do
  cwd=$(sudo readlink "/proc/$pid/cwd" 2>/dev/null || echo "?")
  [ "$cwd" = "$FOLDER" ] || [ "$cwd" = "?" ] || continue
  if ! sudo grep -Eq "system\.slice/$UNIT\.service\$" "/proc/$pid/cgroup" 2>/dev/null; then
    echo "ABORT: pid $pid serves $FOLDER outside $UNIT; stop it first"; exit 1
  fi
done

echo "== 4. System units"
for u in "$UNIT" "$GUARD"; do
  if sudo test -d "/etc/systemd/system/$u.service.d" && [ -n "$(sudo ls -A "/etc/systemd/system/$u.service.d")" ]; then
    echo "ABORT: drop-ins in /etc/systemd/system/$u.service.d could change the unit; review them"; exit 1
  fi
done
sudo tee "$GUARD_FILE.new" >/dev/null <<GUNIT
[Unit]
Description=Memory guard for ${UNIT} (INFER-591)
PartOf=${UNIT}.service
[Service]
Type=simple
ExecStart=${GUARD_SH}
Restart=always
RestartSec=1
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateNetwork=yes
GUNIT
sudo tee "$UNIT_FILE.new" >/dev/null <<UNIT
[Unit]
Description=Claude remote-control (m5, ${NAME})
After=network-online.target claude-rc.service ${GUARD}.service
Wants=network-online.target
# Stopped with the base unit and never started while it is down, so a base re-hardening never
# leaves this unit running alone (also at boot when the base unit is disabled).
PartOf=claude-rc.service
Requisite=claude-rc.service
# Cannot run without its memory guard; the guard starts first.
BindsTo=${GUARD}.service
[Service]
Type=forking
User=claude-op
Group=claude-op
WorkingDirectory=${FOLDER}
Environment=TERM=xterm-256color
RuntimeDirectory=${UNIT}
RuntimeDirectoryMode=0700
ExecStartPre=+/etc/claude-op/check-firewall.sh
ExecStartPre=+${PRECHECK}
ProtectProc=invisible
ProcSubset=pid
PrivateTmp=yes
TemporaryFileSystem=/dev/shm:size=${SHM},mode=1777
Nice=19
CPUWeight=idle
CPUQuota=${CPU_QUOTA}
IOSchedulingClass=idle
MemoryHigh=${MEM_HIGH}
MemoryMax=${MEM_MAX}
MemorySwapMax=0
OOMScoreAdjust=1000
OOMPolicy=continue
TasksMax=4096
ExecStart=/usr/bin/tmux -S ${SOCK} new-session -d -s rc /home/claude-op/.local/bin/claude remote-control --settings /etc/claude-op/rc-settings.json --name m5-${NAME} --spawn worktree --capacity ${CAPACITY} --no-create-session-in-dir --permission-mode default
ExecStop=/usr/bin/tmux -S ${SOCK} kill-server
Restart=on-failure
RestartSec=30
[Install]
WantedBy=multi-user.target
UNIT
for f in "$GUARD_FILE" "$UNIT_FILE"; do sudo chown root:root "$f.new"; sudo chmod 0644 "$f.new"; done
digest() { sudo sha256sum "$PRECHECK" "$GUARD_SH"
  for f in "$GUARD_FILE" "$UNIT_FILE"; do echo "$(sudo sha256sum < "$f$1" | cut -d' ' -f1)  $f"; done; }
current="$base
$(digest .new)"
unchanged=0
if [ "$current" = "$(sudo cat "$APPLIED" 2>/dev/null || true)" ] \
   && sudo cmp -s "$UNIT_FILE.new" "$UNIT_FILE" && sudo cmp -s "$GUARD_FILE.new" "$GUARD_FILE" \
   && systemctl is-active --quiet "$UNIT" && systemctl is-active --quiet "$GUARD"; then unchanged=1; fi
if [ "$unchanged" = 0 ]; then
  # From here until verification passes, any abort leaves the units stopped and disabled.
  trap 'echo "aborting: stopping and disabling $UNIT"; sudo systemctl disable --now "$UNIT" "$GUARD" 2>/dev/null || true; sudo rm -f "$APPLIED"' EXIT
  for u in "$UNIT" "$GUARD"; do
    [ "$(systemctl show -p LoadState --value "$u")" = not-found ] || sudo systemctl disable --now "$u"
  done
  sudo rm -f "$APPLIED"
fi
sudo mv -f "$GUARD_FILE.new" "$GUARD_FILE"
sudo mv -f "$UNIT_FILE.new" "$UNIT_FILE"
sudo systemctl daemon-reload
for u in "$UNIT" "$GUARD"; do
  dropins=$(systemctl show -p DropInPaths --value "$u")
  [ -z "$dropins" ] || { echo "ABORT: $u has drop-ins ($dropins); review them"; exit 1; }
done
if [ "$unchanged" = 1 ]; then
  echo "configuration unchanged and services healthy: not restarting (open sessions kept)"
else
  echo "starting $UNIT"
  sudo systemctl start "$UNIT"
  sleep 15
  systemctl is-active --quiet "$UNIT" || { echo "ABORT: $UNIT did not start"; exit 1; }
fi

echo "== 5. Verify the caps and isolation in the unit and in the kernel"
fail=0
want() { local got; got=$(systemctl show -p "$1" --value "$UNIT")
  [ "$got" = "$2" ] || { echo "MISMATCH $1: got '$got', want '$2'"; fail=1; }; }
bytes() { numfmt --from=iec "$1"; }
quota=${CPU_QUOTA%\%}
want User claude-op
want MemoryMax "$(bytes "$MEM_MAX")"
want MemoryHigh "$(bytes "$MEM_HIGH")"
want MemorySwapMax 0
want CPUQuotaPerSecUSec "$(( quota / 100 ))s"
want ProtectProc invisible
want PrivateTmp yes
want OOMScoreAdjust 1000
want Requisite claude-rc.service
want BindsTo "$GUARD.service"
systemctl is-active --quiet "$GUARD" || { echo "MISMATCH: $GUARD is not running"; fail=1; }
cg=/sys/fs/cgroup$(systemctl show -p ControlGroup --value "$UNIT")
[ "$cg" = "/sys/fs/cgroup/system.slice/$UNIT.service" ] || { echo "MISMATCH: cgroup $cg"; fail=1; }
kernel() { local got; got=$(sudo cat "$cg/$1" 2>/dev/null || echo "?")
  [ "$got" = "$2" ] || { echo "MISMATCH $cg/$1: got '$got', want '$2'"; fail=1; }; }
kernel memory.max "$(bytes "$MEM_MAX")"
kernel memory.high "$(bytes "$MEM_HIGH")"
kernel memory.swap.max 0
kernel cpu.max "$(( quota * 1000 )) 100000"
kernel cpu.idle 1
tmux_pid=$(sudo -u claude-op env TERM=xterm-256color tmux -S "$SOCK" display-message -p '#{pid}' 2>/dev/null || true)
if [ -n "$tmux_pid" ] && sudo grep -Eq "system\.slice/$UNIT\.service\$" "/proc/$tmux_pid/cgroup"; then
  [ "$(sudo cat "/proc/$tmux_pid/oom_score_adj")" = 1000 ] || { echo "MISMATCH: tmux oom_score_adj"; fail=1; }
else
  echo "MISMATCH: tmux server on $SOCK is not inside $UNIT"; fail=1
fi
[ "$fail" = 0 ] || { echo "ABORT: verification failed"; exit 1; }
printf '%s\n' "$current" | sudo tee "$APPLIED" >/dev/null
# Enable at boot only after every check and the start have succeeded.
sudo systemctl enable "$UNIT"
trap - EXIT
systemctl is-active "$UNIT"
sudo -u claude-op env TERM=xterm-256color tmux -S "$SOCK" capture-pane -p -t rc | tail -8
echo "== Done. It shows up as Remote Control environment 'm5-${NAME}'. If the lines above show a"
echo "   y/n question (workspace trust), answer it in:"
echo "   sudo -u claude-op env TERM=xterm-256color tmux -S $SOCK attach -t rc   (then Ctrl-b d)"
