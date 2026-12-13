#!/bin/bash
# Give another project its own hardened, resource-capped Remote Control server on the M5, under its
# OWN service account (never claude-op's). Runbook: docs/m5-onbox-remote-control.md,
# "Other projects" (INFER-591).
#
# Run as the admin user on the host, after the owner prepared the account (see the runbook):
#   bash deploy/claude-op/project-rc.sh add <name>      install/re-apply, verify and start
#   bash deploy/claude-op/project-rc.sh remove <name>   stop, disable and delete the unit and rules
#
# Only names in the allow-list are accepted for add; a new project or bigger caps need a reviewed
# change and an INFER ticket. The account is claude-<name>. Host-wide managed settings
# (/etc/claude-code/managed-settings.json, installed by harden.sh) apply to it unchanged.
# Touches no GPU, model, gateway or container. Stops at the first failed or inconclusive check;
# until verification passes, any abort leaves the unit stopped and disabled.
set -euo pipefail
export LC_ALL=C
usage() { echo "usage: $0 add|remove <name>"; exit 2; }
[ $# -eq 2 ] || usage
ACTION=$1 NAME=$2
case $ACTION in add|remove) ;; *) usage ;; esac
[[ $NAME =~ ^[a-z][a-z0-9]{0,15}$ ]] && [ "$NAME" != op ] || { echo "ABORT: '$NAME' is not an approved project (invalid name)"; exit 1; }

# Allow-list: name -> caps. MEM_HIGH throttles, MEM_MAX is the hard cgroup limit (no swap),
# CPU_QUOTA caps CPU time (100% = one CPU), SHM is the private /dev/shm size (charged to the unit,
# freed when it stops), CAPACITY caps concurrent sessions. LO_PORTS (optional, "a-b") is a loopback
# TCP port range the project may listen on and connect to, for its OWN CPU model server inside the
# capped unit (no GPU, no other local service is reachable). FLOOR is the host memory reserve: the
# unit starts only when MemAvailable >= MEM_MAX + FLOOR, and a root guard kills it as soon as
# MemAvailable falls below FLOOR (for example while a model loads). GPU memory on the M5 is host RAM
# outside any cgroup and gateway admission does not see this unit, so a cgroup cap alone does not
# protect production.
case $NAME in
  sagascript) # INFER-591: overnight CPU distillation on public data; ticket asks for ~40 GB
    MEM_HIGH=38G MEM_MAX=40G CPU_QUOTA=1600% SHM=8G CAPACITY=1 FLOOR=16G LO_PORTS= ;;
  dronelab) # INFER-596: overnight simulator evals against small CPU models (2B-9B GGUF) served
            # inside the unit; replaces hand-started llama-servers as magnus (INFER-595)
    MEM_HIGH=30G MEM_MAX=32G CPU_QUOTA=1600% SHM=4G CAPACITY=2 FLOOR=16G LO_PORTS=18200-18209 ;;
  *) if [ "$ACTION" = add ]; then
       echo "ABORT: '$NAME' is not an approved project (see the allow-list in $0)"; exit 1
     fi ;;  # remove accepts a retired name so its unit can still be cleaned up
esac
ACCT=claude-$NAME
HOME_DIR=/home/$ACCT
FOLDER=$HOME_DIR/work/$NAME
UNIT=claude-rc-$NAME
GUARD=$UNIT-guard
UNIT_FILE=/etc/systemd/system/$UNIT.service
GUARD_FILE=/etc/systemd/system/$GUARD.service
ETC=/etc/claude-op/projects/$NAME
TABLE=claude_rc_$NAME
SOCK=/run/$UNIT/tmux.sock
APPLIED=$ETC/applied.sha256
GATEWAY_PORT=${GATEWAY_PORT:-8080}
BACKEND_PORT=${BACKEND_PORT:-8091}
BLOCKED_V4='10.0.0.0/8, 100.64.0.0/10, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16, 224.0.0.0/4, 255.255.255.255'

sudo -n true || { echo "ABORT: passwordless sudo is required for the checks"; exit 1; }

disable_all() {  # stop and disable both units; succeed only when both are verified inactive
  local u
  for u in "$UNIT" "$GUARD"; do
    if [ "$(systemctl show -p LoadState --value "$u" 2>/dev/null)" != not-found ]; then
      sudo systemctl disable --now "$u" || return 1
    fi
    ! systemctl is-active --quiet "$u" || return 1
  done
}

if [ "$ACTION" = remove ]; then
  # Only a project this script installed (its root-owned record exists), never another account.
  sudo test -d "$ETC" || { echo "ABORT: no installed project '$NAME' ($ETC missing); nothing changed"; exit 1; }
  echo "== Removing $UNIT (open sessions will be archived)"
  disable_all || { echo "ABORT: could not stop/disable $UNIT; nothing deleted"; exit 1; }
  sudo rm -f "$UNIT_FILE" "$GUARD_FILE"
  sudo systemctl daemon-reload
  # The account stays locked and its egress table stays loaded until the owner deletes it.
  if id "$ACCT" >/dev/null 2>&1; then sudo usermod -L -s /usr/sbin/nologin "$ACCT"; fi
  echo "== Done. $ACCT is locked; its home, egress table and denials are left in place. Delete with:"
  echo "   sudo userdel -r $ACCT && sudo nft delete table inet $TABLE && sudo rm -rf $ETC"
  echo "   && sudo rm -f /etc/ssh/sshd_config.d/49-$ACCT.conf /etc/systemd/system/user-<uid>.slice.d/49-$ACCT.conf"
  exit 0
fi

# From the first host change until verification passes, any abort leaves the units stopped and
# disabled and the verification record removed. add always (re)starts from stopped: the checks
# below run commands as the account, which the guard of a running unit would kill.
trap 'echo "aborting: stopping and disabling $UNIT"; disable_all || true; sudo rm -f "$APPLIED"' EXIT
if systemctl is-active --quiet "$UNIT" || systemctl is-active --quiet "$GUARD"; then
  echo "stopping the running $UNIT for re-apply (open sessions will be archived)"
fi
disable_all || { echo "ABORT: could not stop $UNIT"; exit 1; }
sudo rm -f "$APPLIED"

echo "== 0. Account"
id "$ACCT" >/dev/null 2>&1 || { echo "ABORT: account $ACCT missing; create it as in the runbook"; exit 1; }
UID_N=$(id -u "$ACCT")
[[ $UID_N =~ ^[0-9]+$ ]] && [ "$UID_N" -ge 100 ] && [ "$UID_N" != "$(id -u claude-op)" ] \
  || { echo "ABORT: unexpected UID $UID_N for $ACCT"; exit 1; }
[ "$(id -nG "$ACCT")" = "$ACCT" ] || { echo "ABORT: $ACCT has extra groups"; exit 1; }
set +e; sudo_l=$(sudo -n -l -U "$ACCT" 2>&1); set -e
case $sudo_l in *"is not allowed to run sudo"*) ;; *) echo "ABORT: $ACCT may run sudo"; exit 1 ;; esac
[ "$(sudo stat -c '%u %a' "$HOME_DIR")" = "$UID_N 750" ] || { echo "ABORT: $HOME_DIR must be owned by $ACCT with mode 750"; exit 1; }
sudo test -x "$HOME_DIR/.local/bin/claude" || { echo "ABORT: claude not installed for $ACCT"; exit 1; }
sudo test -f "$HOME_DIR/.claude/.credentials.json" || { echo "ABORT: $ACCT is not logged in (claude auth login)"; exit 1; }
for v in ANTHROPIC_API_KEY ANTHROPIC_BASE_URL CLAUDE_CODE_OAUTH_TOKEN; do
  ! sudo grep -qs "$v" "$HOME_DIR/.bashrc" "$HOME_DIR/.profile" || { echo "ABORT: $v set in $ACCT's shell profile"; exit 1; }
done
for f in .ssh/authorized_keys .ssh/authorized_keys2 .rhosts .shosts; do
  ! sudo test -e "$HOME_DIR/$f" || { echo "ABORT: $HOME_DIR/$f exists; the account must not accept logins"; exit 1; }
done
echo "account OK"

echo "== 1. Managed settings and OS boundary (same contract as harden.sh)"
MS=/etc/claude-code/managed-settings.json
sudo test -f "$MS" && ! sudo test -L "$MS" || { echo "ABORT: $MS missing; apply harden.sh first"; exit 1; }
for d in /etc/claude-code/managed-settings.d; do
  if sudo test -d "$d" && [ -n "$(sudo ls -A "$d")" ]; then echo "ABORT: $d has drop-ins"; exit 1; fi
done
sudo python3 -I - "$MS" <<'PY' || { echo "ABORT: managed settings lack the harden.sh contract"; exit 1; }
import json, sys
s = json.load(open(sys.argv[1])); p = s.get("permissions")
ok = s.get("allowManagedPermissionRulesOnly") is True and s.get("allowManagedHooksOnly") is True
ok = ok and isinstance(p, dict) and p.get("defaultMode") == "default"
ok = ok and p.get("disableBypassPermissionsMode") == "disable" and p.get("disableAutoMode") == "disable"
ok = ok and not p.get("allow") and not p.get("ask") and isinstance(p.get("deny"), list)
# The same required deny rules as harden.sh (deploy/claude-op/harden.sh, MANAGED_SETTINGS).
need = {"Read(//etc/gille-inference/**)", "Edit(//etc/gille-inference/**)",
        "Read(//var/lib/gille-inference/**)", "Edit(//var/lib/gille-inference/**)",
        "Read(//var/lib/gille-inference-accounted/**)", "Edit(//var/lib/gille-inference-accounted/**)",
        "Read(//home/magnus/**)", "Edit(//home/magnus/**)", "Read(**/.env)", "Edit(**/.env)",
        "Read(**/*.key)", "Edit(**/*.key)",
        "Read(~/.claude/.credentials.json)", "Edit(~/.claude/.credentials.json)",
        "Bash(sudo *)", "Bash(curl *127.0.0.1*)", "Bash(curl *localhost*)"}
ok = ok and need <= set(d for d in p.get("deny", []) if type(d) is str)
sys.exit(0 if ok else 1)
PY
RC=/etc/claude-op/rc-settings.json
sudo python3 -I -c 'import json,sys; s=json.load(open(sys.argv[1]))["permissions"]; sys.exit(0 if s.get("defaultMode")=="default" and s.get("disableAutoMode")=="disable" else 1)' "$RC" \
  || { echo "ABORT: $RC lacks the harden.sh contract"; exit 1; }
for f in "$MS" "$RC" /etc/claude-op /etc/claude-code; do
  [ "$(sudo stat -c '%u %g' "$f")" = "0 0" ] && [ $(( 0$(sudo stat -c '%a' "$f") & 022 )) = 0 ] \
    || { echo "ABORT: $f must be root-owned and not group/other-writable"; exit 1; }
done
REQUIRED_FILES=(/etc/gille-inference/gateway/gateway.env)
REQUIRED_DIRS=(/etc/gille-inference/gateway /var/lib/gille-inference/gateway/data /home/magnus /home/claude-op)
OPTIONAL_DIRS=(/var/lib/gille-inference/routing /var/lib/gille-inference-accounted /home/magnus/home-server-eval /home/krutrok)  # not /var/lib/gille-build-fixtures: public by design (docs/saga-m5-benchmark.md)
fail=0
check() { set +e; sudo -n -u "$ACCT" /bin/sh -c 'if test "$1" "$2"; then exit 10; else exit 20; fi' _ "$1" "$2"; local rc=$?; set -e
  case $rc in 20) ;; 10) echo "ACCESSIBLE ($3): $2"; fail=1 ;; *) echo "INCONCLUSIVE (rc=$rc): $2"; fail=1 ;; esac; }
for f in "${REQUIRED_FILES[@]}"; do sudo test -f "$f" || { echo "INCONCLUSIVE: $f missing"; fail=1; continue; }; check -r "$f" read; done
for d in "${REQUIRED_DIRS[@]}"; do sudo test -d "$d" || { echo "INCONCLUSIVE: $d missing"; fail=1; continue; }; check -r "$d" list; check -x "$d" traverse; done
for d in "${OPTIONAL_DIRS[@]}"; do sudo test -d "$d" || continue; check -r "$d" list; done
[ "$fail" = 0 ] || { echo "ABORT: boundary check failed"; exit 1; }
echo "boundary OK"

echo "== 2. No work outside the unit: cron, at, linger"
! sudo test -e "/var/spool/cron/crontabs/$ACCT" || { echo "ABORT: $ACCT has a crontab (crontab -r -u $ACCT)"; exit 1; }
! sudo test -e "/var/lib/systemd/linger/$ACCT" || { echo "ABORT: $ACCT lingers (loginctl disable-linger $ACCT)"; exit 1; }
if [ -n "$(sudo find /var/spool/cron/atjobs -maxdepth 1 -type f -user "$ACCT" 2>/dev/null | head -n1)" ]; then
  echo "ABORT: $ACCT has queued at jobs (atq / atrm as root)"; exit 1
fi
# cron: no cron.allow means everyone not in cron.deny may use crontab, so deny the account.
if sudo test -e /etc/cron.allow; then
  ! sudo grep -qx "$ACCT" /etc/cron.allow || { echo "ABORT: $ACCT is listed in /etc/cron.allow"; exit 1; }
else
  sudo grep -qx "$ACCT" /etc/cron.deny 2>/dev/null || echo "$ACCT" | sudo tee -a /etc/cron.deny >/dev/null
fi
# at: with neither file only root may submit jobs; creating at.deny would widen that, so leave it.
if sudo test -e /etc/at.allow; then
  ! sudo grep -qx "$ACCT" /etc/at.allow || { echo "ABORT: $ACCT is listed in /etc/at.allow"; exit 1; }
elif sudo test -e /etc/at.deny; then
  sudo grep -qx "$ACCT" /etc/at.deny || echo "$ACCT" | sudo tee -a /etc/at.deny >/dev/null
fi
sudo install -d -m 0755 /etc/polkit-1/rules.d
POLKIT_RULE=/etc/polkit-1/rules.d/49-$ACCT-no-linger.rules
sudo tee "$POLKIT_RULE" >/dev/null <<RULE
// INFER-591: $ACCT may not enable linger (a user manager outside its capped unit).
polkit.addRule(function(action, subject) {
  if ((action.id == "org.freedesktop.login1.set-self-linger" ||
       action.id == "org.freedesktop.login1.set-user-linger") && subject.user == "$ACCT") {
    return polkit.Result.NO;
  }
});
RULE
sudo chown root:root "$POLKIT_RULE"; sudo chmod 0644 "$POLKIT_RULE"
echo "schedulers and linger closed"
# Interactive logins (sshd, Tailscale SSH, su, console) would run outside the unit: no shell, no
# password, sshd denies the account, and the user slice is capped as a backstop.
sudo usermod -L -s /usr/sbin/nologin "$ACCT"
[ "$(getent passwd "$ACCT" | cut -d: -f7)" = /usr/sbin/nologin ] || { echo "ABORT: $ACCT still has a login shell"; exit 1; }
SSHD_DROP=/etc/ssh/sshd_config.d/49-$ACCT.conf
if [ -d /etc/ssh/sshd_config.d ]; then
  printf '# INFER-591: project service account, no interactive login\nDenyUsers %s\n' "$ACCT" | sudo tee "$SSHD_DROP" >/dev/null
  sudo chmod 0644 "$SSHD_DROP"
  sudo sshd -t || { echo "ABORT: sshd config invalid"; sudo rm -f "$SSHD_DROP"; exit 1; }
  sudo systemctl reload ssh 2>/dev/null || sudo systemctl reload sshd 2>/dev/null || true
  sudo sshd -T -C "user=$ACCT,host=localhost,addr=127.0.0.1" | grep -qi "^denyusers .*\b$ACCT\b" \
    || { echo "ABORT: sshd does not deny $ACCT"; exit 1; }
fi
SLICE_DROP=/etc/systemd/system/user-$UID_N.slice.d/49-$ACCT.conf
sudo install -d -m 0755 "$(dirname "$SLICE_DROP")"
printf '[Slice]\nMemoryMax=512M\nMemorySwapMax=0\nTasksMax=64\nCPUQuota=50%%\nIPAddressDeny=any\n' | sudo tee "$SLICE_DROP" >/dev/null
sudo chmod 0644 "$SLICE_DROP"
echo "interactive logins closed"

echo "== 3. Egress rule for UID $UID_N: public internet and the local DNS stub only"
nameservers=$(awk '$1 == "nameserver" {print $2}' /etc/resolv.conf | sort -u)
dns=""
while read -r n; do
  [ -n "$n" ] || continue
  [ "$n" = 127.0.0.53 ] || [ "$n" = 127.0.0.54 ] || { echo "ABORT: resolver $n is not the systemd-resolved stub"; exit 1; }
  dns+="    meta skuid $UID_N ip daddr $n meta l4proto { tcp, udp } th dport 53 accept"$'\n'
done <<<"$nameservers"
[ -n "$dns" ] || { echo "ABORT: no nameserver in /etc/resolv.conf"; exit 1; }
nh="" reply="" inchain=""
while read -r gw dev; do
  [[ $gw =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ && $dev =~ ^[A-Za-z0-9_.:-]+$ ]] \
    || { echo "ABORT: default route without gateway and device ($gw $dev)"; exit 1; }
  nh+="    meta skuid $UID_N oifname \"$dev\" rt ip nexthop $gw accept"$'\n'
done < <(ip -4 route show default | awk '{g = d = ""; for (i = 1; i < NF; i++) { if ($i == "via") g = $(i + 1); if ($i == "dev") d = $(i + 1) }; print g, d}' | sort -u)
[ -n "$nh" ] || { echo "ABORT: no IPv4 default route"; exit 1; }
lo=""
if [ -n "$LO_PORTS" ]; then
  [[ $LO_PORTS =~ ^([0-9]{4,5})-([0-9]{4,5})$ ]] && [ "${BASH_REMATCH[1]}" -ge 1024 ] \
    && [ "${BASH_REMATCH[1]}" -le "${BASH_REMATCH[2]}" ] && [ "${BASH_REMATCH[2]}" -le 65535 ] \
    || { echo "ABORT: bad LO_PORTS $LO_PORTS"; exit 1; }
  lo_lo=${BASH_REMATCH[1]} lo_hi=${BASH_REMATCH[2]}
  for port in $GATEWAY_PORT $BACKEND_PORT 22; do
    [ "$port" -lt "$lo_lo" ] || [ "$port" -gt "$lo_hi" ] || { echo "ABORT: LO_PORTS covers protected port $port"; exit 1; }
  done
  # Nothing else may listen in the range: the account could otherwise reach that service.
  others=$(sudo ss -Hltnp "sport >= :$lo_lo and sport <= :$lo_hi")
  if [ -n "$others" ]; then
    while read -r line; do
      pid=$(sed -n 's/.*pid=\([0-9]*\).*/\1/p' <<<"$line")
      [ -n "$pid" ] && [ "$(sudo stat -c %u "/proc/$pid" 2>/dev/null)" = "$UID_N" ] && continue
      echo "ABORT: another process listens in $LO_PORTS: $line"; exit 1
    done <<<"$others"
  fi
  lo="    meta skuid $UID_N ip daddr 127.0.0.1 tcp dport $LO_PORTS accept"$'\n'
  reply="    meta skuid $UID_N ip saddr 127.0.0.1 ip daddr 127.0.0.1 tcp sport $LO_PORTS ct direction reply accept"$'\n'
  # Whatever address the model server binds, its ports take no traffic except over loopback.
  inchain="  chain in {"$'\n'"    type filter hook input priority 0; policy accept;"$'\n'"    iifname != \"lo\" tcp dport $LO_PORTS drop"$'\n'"    iifname != \"lo\" udp dport $LO_PORTS drop"$'\n'"  }"$'\n'
fi
sudo install -d -o root -g root -m 0755 "$ETC"
sudo tee "$ETC/egress.nft" >/dev/null <<NFT
table inet $TABLE
delete table inet $TABLE
table inet $TABLE {
  chain out {
    type filter hook output priority 0; policy accept;
${reply}${dns}${lo}    meta skuid $UID_N fib daddr type local reject
    meta skuid $UID_N ip daddr { $BLOCKED_V4 } reject
    meta skuid $UID_N meta nfproto ipv6 reject
${nh}    meta skuid $UID_N reject
  }
${inchain}}
NFT
sudo tee "$ETC/check-egress.sh" >/dev/null <<CHK
#!/bin/sh
# Loads and verifies the egress rule and the folder before every start of $UNIT (INFER-591).
set -eu
mode=\${1:-start}
/usr/sbin/nft -f $ETC/egress.nft
# nft prints the UID as a name when it resolves; accept either form.
rules=\$(/usr/sbin/nft list chain inet $TABLE out)
echo "\$rules" | grep -Eq 'meta skuid ("$ACCT"|$UID_N) reject\$'
echo "\$rules" | grep -Eq 'meta skuid ("$ACCT"|$UID_N) fib daddr type local reject'
echo "\$rules" | grep -Eq 'meta skuid ("$ACCT"|$UID_N) ip daddr \{ 10\.0\.0\.0/8, '
test "\$(id -u $ACCT)" = $UID_N
d=$FOLDER
test -d "\$d" && test ! -L "\$d"
test "\$(realpath -e "\$d")" = "\$d"
test "\$(stat -c %u "\$d")" = $UID_N
avail=\$(awk '/^MemAvailable:/ {print \$2}' /proc/meminfo)
need=\$(( $(numfmt --from=iec "$MEM_MAX") / 1024 + $(numfmt --from=iec "$FLOOR") / 1024 ))
if [ "\$mode" = start ]; then
  [ "\$avail" -ge "\$need" ] || { echo "MemAvailable \$avail KiB < \$need KiB: not starting" >&2; exit 1; }
  # Before start nothing may listen in the project's loopback range (it could serve another user).
  if [ -n "$LO_PORTS" ]; then
    [ -z "\$(ss -Hltn "sport >= :${LO_PORTS%-*} and sport <= :${LO_PORTS#*-}")" ] \
      || { echo "a foreign listener is in $LO_PORTS: not starting" >&2; exit 1; }
  fi
fi
CHK
sudo tee "$ETC/guard.sh" >/dev/null <<GRD
#!/bin/bash
# Kills $UNIT when host MemAvailable drops below $FLOOR, when its egress table is gone, or when a
# process of $ACCT runs outside the unit (INFER-591). cgroup.kill frees the job's memory at once;
# production model starts win over the job. No fork in the memory loop; unreadable = kill.
floor=\$(( $(numfmt --from=iec "$FLOOR") / 1024 ))
cg=/sys/fs/cgroup/system.slice/$UNIT.service
kill_unit() {
  echo "\$1: killing $UNIT"
  [ -w "\$cg/cgroup.kill" ] && echo 1 > "\$cg/cgroup.kill"
  systemctl stop --no-block $UNIT.service || true
}
i=0
while :; do
  avail=""
  while read -r k v _; do [ "\$k" = MemAvailable: ] && { avail=\$v; break; }; done < /proc/meminfo
  if ! [[ \$avail =~ ^[0-9]+\$ ]] || [ "\$avail" -lt "\$floor" ]; then kill_unit "MemAvailable '\$avail' KiB < \$floor KiB"; fi
  # Every second, after a 5 s grace for the unit's own precheck to load the table on start.
  if [ \$(( ++i % 5 )) = 0 ] && [ "\$i" -gt 25 ]; then
    /usr/sbin/nft list table inet $TABLE >/dev/null 2>&1 || kill_unit "egress table $TABLE missing"
    # Every listener in the project's loopback range must belong to the project (ss -e shows the
    # owner as uid:N; root-owned sockets show none and count as foreign).
    if [ -n "$LO_PORTS" ]; then
      foreign=\$(ss -Hltne "sport >= :${LO_PORTS%-*} and sport <= :${LO_PORTS#*-}" | grep -v " uid:$UID_N " || true)
      [ -z "\$foreign" ] || kill_unit "foreign listener in $LO_PORTS"
    fi
    for p in \$(pgrep -u $UID_N 2>/dev/null); do
      c=\$(cat /proc/\$p/cgroup 2>/dev/null) || continue
      case \$c in "0::/system.slice/$UNIT.service"|"0::/system.slice/$UNIT.service/"*) ;; *) kill -KILL "\$p" 2>/dev/null && echo "killed pid \$p of $ACCT outside $UNIT" ;; esac
    done
  fi
  sleep 0.2
done
GRD
sudo chown root:root "$ETC"/*; sudo chmod 0644 "$ETC/egress.nft"; sudo chmod 0755 "$ETC/check-egress.sh" "$ETC/guard.sh"
sudo nft -f "$ETC/egress.nft"
probe() {  # $1 host, $2 port -> refused (20), connected (10), other (30)
  set +e
  sudo -n -u "$ACCT" /bin/bash -c 'err=$(timeout 3 bash -c "exec 3<>/dev/tcp/$1/$2" 2>&1); rc=$?
    [ $rc = 0 ] && exit 10; case $err in *"refused"*|*"unreachable"*|*"not permitted"*) exit 20 ;; esac; exit 30' _ "$1" "$2"
  local rc=$?; set -e; echo $rc; }
ts_ip=$(tailscale ip -4 2>/dev/null | head -n1 || true)
[ -n "$ts_ip" ] || { echo "ABORT: no Tailscale IPv4; cannot probe the gateway address"; exit 1; }
for target in "127.0.0.1 $BACKEND_PORT" "127.0.0.1 $GATEWAY_PORT" ${ts_ip:+"$ts_ip $GATEWAY_PORT"} "127.0.0.1 22"; do
  # shellcheck disable=SC2086
  rc=$(probe $target)
  [ "$rc" = 20 ] || { echo "ABORT: $ACCT can reach $target (probe rc=$rc)"; exit 1; }
done
sudo -n -u "$ACCT" curl -fsS --max-time 15 -o /dev/null https://pypi.org/simple/ \
  || { echo "ABORT: $ACCT cannot reach the public internet (https://pypi.org)"; exit 1; }
echo "egress OK (backend, gateway, tailnet and local ports refused; internet reachable)"

echo "== 4. Folder and memory precheck"
sudo "$ETC/check-egress.sh" start || { echo "ABORT: $FOLDER must be a real directory owned by $ACCT, and MemAvailable >= $MEM_MAX + $FLOOR"; exit 1; }
[ "$(sudo git -c safe.directory="$FOLDER" -C "$FOLDER" rev-parse --show-toplevel 2>/dev/null)" = "$FOLDER" ] \
  || { echo "ABORT: $FOLDER is not the top of a git work tree (needed for --spawn worktree)"; exit 1; }
echo "folder OK"

echo "== 5. System units"
for u in "$UNIT" "$GUARD"; do
  if sudo test -d "/etc/systemd/system/$u.service.d" && [ -n "$(sudo ls -A "/etc/systemd/system/$u.service.d")" ]; then
    echo "ABORT: drop-ins in /etc/systemd/system/$u.service.d; review them"; exit 1
  fi
done
sudo tee "$GUARD_FILE" >/dev/null <<GUNIT
[Unit]
Description=Memory guard for $UNIT (INFER-591)
PartOf=$UNIT.service
[Service]
Type=simple
ExecStart=$ETC/guard.sh
Restart=always
RestartSec=1
OOMScoreAdjust=-1000
MemoryMin=16M
CPUWeight=10000
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
GUNIT
sudo tee "$UNIT_FILE" >/dev/null <<UNIT
[Unit]
Description=Claude remote-control (m5, project $NAME)
After=network-online.target $GUARD.service
Wants=network-online.target
# Cannot run without its memory guard; the guard starts first.
BindsTo=$GUARD.service
[Service]
Type=forking
User=$ACCT
Group=$ACCT
WorkingDirectory=$FOLDER
Environment=TERM=xterm-256color
RuntimeDirectory=$UNIT
RuntimeDirectoryMode=0700
ExecStartPre=+$ETC/check-egress.sh
Environment=SHELL=/bin/bash
ProtectProc=invisible
NoNewPrivileges=yes
RestrictSUIDSGID=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
SocketBindDeny=any
${LO_PORTS:+SocketBindAllow=ipv4:tcp:$LO_PORTS}
PrivateTmp=yes
TemporaryFileSystem=/dev/shm:size=$SHM,mode=1777
InaccessiblePaths=-/run/tailscale
IPAddressDeny=127.0.0.0/8 10.0.0.0/8 100.64.0.0/10 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16 224.0.0.0/4 ::/0
IPAddressAllow=127.0.0.53 127.0.0.54${LO_PORTS:+ 127.0.0.1}
PrivateDevices=yes
Nice=19
CPUWeight=idle
CPUQuota=$CPU_QUOTA
IOSchedulingClass=idle
MemoryHigh=$MEM_HIGH
MemoryMax=$MEM_MAX
MemorySwapMax=0
OOMScoreAdjust=1000
OOMPolicy=continue
TasksMax=4096
TimeoutStopSec=10s
ExecStart=/usr/bin/tmux -S $SOCK new-session -d -s rc $HOME_DIR/.local/bin/claude remote-control --settings /etc/claude-op/rc-settings.json --name m5-$NAME --spawn worktree --capacity $CAPACITY --no-create-session-in-dir --permission-mode default
ExecStop=/usr/bin/tmux -S $SOCK kill-server
Restart=always
RestartSec=30
[Install]
WantedBy=multi-user.target
UNIT
sudo chown root:root "$UNIT_FILE" "$GUARD_FILE"; sudo chmod 0644 "$UNIT_FILE" "$GUARD_FILE"
current=$(sudo sha256sum "$ETC/egress.nft" "$ETC/check-egress.sh" "$ETC/guard.sh" "$UNIT_FILE" "$GUARD_FILE" \
  "$MS" /etc/claude-op/rc-settings.json)
sudo systemctl daemon-reload
for u in "$UNIT" "$GUARD"; do
  dropins=$(systemctl show -p DropInPaths --value "$u")
  [ -z "$dropins" ] || { echo "ABORT: $u has drop-ins ($dropins); review them"; exit 1; }
done
echo "starting $UNIT"
sudo systemctl start "$UNIT"
sleep 15
systemctl is-active --quiet "$UNIT" || { echo "ABORT: $UNIT did not start"; exit 1; }

echo "== 6. Verify the caps and isolation in the unit and in the kernel"
fail=0
want() { local got; got=$(systemctl show -p "$1" --value "$UNIT")
  [ "$got" = "$2" ] || { echo "MISMATCH $1: got '$got', want '$2'"; fail=1; }; }
bytes() { numfmt --from=iec "$1"; }
quota=${CPU_QUOTA%\%}
want User "$ACCT"
want MemoryMax "$(bytes "$MEM_MAX")"
want MemoryHigh "$(bytes "$MEM_HIGH")"
want MemorySwapMax 0
want CPUQuotaPerSecUSec "$(( quota / 100 ))s"
want ProtectProc invisible
want PrivateTmp yes
want OOMScoreAdjust 1000
want BindsTo "$GUARD.service"
want PrivateDevices yes
want NoNewPrivileges yes
[ -n "$(systemctl show -p IPAddressDeny --value "$UNIT")" ] || { echo "MISMATCH: IPAddressDeny not applied"; fail=1; }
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
# Every process of the account must be inside the unit: nothing of it runs uncapped.
for pid in $(pgrep -u "$UID_N" || true); do
  sudo test -e "/proc/$pid" || continue   # exited since pgrep
  sudo grep -Eq "^0::/system\.slice/$UNIT\.service(/|\$)" "/proc/$pid/cgroup" 2>/dev/null \
    || { ! sudo test -e "/proc/$pid" || { echo "MISMATCH: pid $pid of $ACCT runs outside $UNIT"; fail=1; }; }
done
tmux_pid=$(sudo env TERM=xterm-256color tmux -S "$SOCK" display-message -p '#{pid}' 2>/dev/null || true)
if [ -n "$tmux_pid" ] && sudo grep -Eq "^0::/system\.slice/$UNIT\.service\$" "/proc/$tmux_pid/cgroup"; then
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
sudo env TERM=xterm-256color tmux -S "$SOCK" capture-pane -p -t rc | tail -8
echo "== Done. It shows up as Remote Control environment 'm5-$NAME'. If the lines above show a"
echo "   y/n question (workspace trust), answer it in:"
echo "   sudo env TERM=xterm-256color tmux -S $SOCK attach -t rc   (as root; then Ctrl-b d)"
