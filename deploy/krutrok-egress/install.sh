#!/bin/bash
# Network boundary for the krutrok account on the M5 (INFER-560). Runbook: docs/krutrok-on-m5.md.
# Run as root (sudo) from a checkout of an accepted commit, with no krutrok process running:
#
#   sudo bash deploy/krutrok-egress/install.sh install   # install, load and verify; then open admission
#   sudo bash deploy/krutrok-egress/install.sh verify    # re-run every check
#   sudo bash deploy/krutrok-egress/install.sh remove    # close admission and take the rule away
#
# Policy for every socket owned by krutrok, new and existing connections alike:
#   IPv4: DNS to the resolvers in /etc/resolv.conf; nothing to this host's own addresses
#         (loopback, tailnet, LAN address); nothing to private, CGNAT/tailnet, link-local,
#         multicast or broadcast ranges; otherwise only packets the kernel routes via one of the
#         default gateways recorded at install (the internet). A directly connected or VPN
#         network, whatever its prefix, is refused at the packet level; anything else fails closed.
#   IPv6: DNS to IPv6 resolvers only; everything else refused.
#
# Installed pieces (all root-owned):
#   /etc/krutrok-egress/egress.nft       the rules, loaded as one atomic nft transaction
#   /etc/krutrok-egress/expected.txt     the live listing right after the load
#   /etc/krutrok-egress/verified         admission marker: written only after every check passed
#   /etc/krutrok-egress/lock             launcher holds it shared for a whole session; install and
#                                        remove take it exclusively, so they never race a launch
#   include line in /etc/nftables.conf   (if that file exists) so an nftables reload loads this
#                                        table in the same atomic transaction as its flush
#   /usr/local/sbin/krutrok-egress-check the gate: admission marker present, live rules equal
#                                        expected.txt, resolvers, gateways and UID unchanged, the
#                                        include line present, no IPv4 route outside the refused
#                                        ranges, krutrok has no extra group, sudo, cron or linger
#   krutrok-egress.service               loads the rules at boot; stopping it (also when
#                                        nftables.service stops) stops every krutrok process
#   krutrok-egress-check.timer           runs the gate every 2 minutes; on failure it stops
#                                        every krutrok process (fail closed)
#   /usr/local/sbin/krutrok-session      the only documented way to start a krutrok session:
#                                        service and timer active, gate passes, the full INFER-540
#                                        managed settings in force, no settings drop-ins
# It touches no gateway, model, GPU, container or Claude setting.
#
# KRUTROK_EGRESS_PREFIX relocates every installed path; it exists only for the regression test.
set -euo pipefail
export LC_ALL=C
P=${KRUTROK_EGRESS_PREFIX:-}
USER_NAME=krutrok
ETC=$P/etc/krutrok-egress
GATE=$P/usr/local/sbin/krutrok-egress-check
LAUNCHER=$P/usr/local/sbin/krutrok-session
WATCHDOG=$P/usr/local/sbin/krutrok-egress-watchdog
PROC=${KRUTROK_PROC:-/proc}
SLICE=krutrok.slice
UNIT_DIR=$P/etc/systemd/system
MANAGED=$P/etc/claude-code/managed-settings.json
MANAGED_D=$P/etc/claude-code/managed-settings.d
NFTCONF=$P/etc/nftables.conf
LINGER=$P/var/lib/systemd/linger/krutrok
CRONTAB=$P/var/spool/cron/crontabs/krutrok
SUBID_FILES="$P/etc/subuid $P/etc/subgid"
TS_RUN=$P/run/tailscale
POLKIT_RULE=$P/etc/polkit-1/rules.d/49-krutrok-no-linger.rules
TS_DROPIN=$P/etc/systemd/system/tailscaled.service.d/krutrok-no-localapi.conf
CRON_ALLOW=$P/etc/cron.allow CRON_DENY=$P/etc/cron.deny AT_ALLOW=$P/etc/at.allow AT_DENY=$P/etc/at.deny
RESOLV=${KRUTROK_RESOLV_CONF:-/etc/resolv.conf}
GATEWAY_PORT=${GATEWAY_PORT:-8080}
BACKEND_PORT=${BACKEND_PORT:-8091}
BLOCKED_V4='10.0.0.0/8, 100.64.0.0/10, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16, 224.0.0.0/4, 255.255.255.255'
CHECK_IPV4_ROUTES='
import ipaddress, sys
blocked = [ipaddress.ip_network(n.strip()) for n in sys.argv[1].split(",")]
gateways = {tuple(line.split()) for line in sys.argv[2].splitlines() if len(line.split()) == 2}
bad = []
for line in sys.stdin.read().splitlines():
    w = line.split()
    if not w or w[0] in ("default", "broadcast", "local", "unreachable", "blackhole", "prohibit", "throw", "multicast", "anycast", "nat"):
        continue
    # A plain route via a recorded default gateway on its recorded interface follows the
    # same internet path as a default route. The firewall still refuses protected destinations.
    if "nexthop" not in w and "encap" not in w and "via" in w and "dev" in w:
        hop = (w[w.index("via") + 1], w[w.index("dev") + 1])
        if hop in gateways:
            continue
    try:
        net = ipaddress.ip_network(w[0], strict=False)
    except ValueError:
        bad.append(line)
        continue
    if not (net.is_loopback or any(net.subnet_of(b) for b in blocked)):
        bad.append(line)
for line in bad:
    print("route not covered:", line, file=sys.stderr)
sys.exit(1 if bad else 0)
'
# cgroup BPF filter on every session scope, independent of nftables (allow wins over deny).
# Explicit prefixes: the keywords localhost/link-local/multicast are rejected by the systemd-run -p
# parser of the M5's systemd ("Failed to parse IP address prefix 'localhost'").
SCOPE_DENY='127.0.0.0/8 169.254.0.0/16 224.0.0.0/4 10.0.0.0/8 100.64.0.0/10 172.16.0.0/12 192.168.0.0/16 ::/0'
UNITS=(krutrok-egress.service krutrok-egress-check.service krutrok-egress-check.timer)
cmd=${1:-}

die() { echo "ABORT: $*" >&2; exit 1; }

nameservers() { awk '$1 == "nameserver" {print $2}' "$RESOLV" | sort -u; }

default_gateways() {
  ip -4 route show default | awk '{g = d = ""; for (i = 1; i < NF; i++) { if ($i == "via") g = $(i + 1); if ($i == "dev") d = $(i + 1) }; print g, d}' | sort -u
}

render_rules() {  # $1 = resolver snapshot, $2 = gateway snapshot, one per line each
  # Numeric UID: the rules are part of the host-wide nftables.conf, which must load even if the
  # account name cannot be resolved (and must not follow a reassigned name).
  local v4="" v6="" n gw dev nh="" uid
  uid=$(id -u "$USER_NAME")
  [[ $uid =~ ^[0-9]+$ ]] || die "cannot resolve the UID of $USER_NAME"
  while read -r n; do
    [ -n "$n" ] || continue
    if [[ $n =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
      v4+="    meta skuid $uid ip daddr $n meta l4proto { tcp, udp } th dport 53 accept"$'\n'
    elif [[ $n =~ ^[0-9a-fA-F:]+$ ]]; then
      v6+="    meta skuid $uid ip6 daddr $n meta l4proto { tcp, udp } th dport 53 accept"$'\n'
    else
      die "unexpected nameserver $n"
    fi
  done <<<"$1"
  [ -n "$v4$v6" ] || die "no nameserver in $RESOLV"
  # The session scope's address filter cannot restrict ports, so it may only allow a local stub.
  while read -r n; do
    [ -z "$n" ] || [ "$n" = 127.0.0.53 ] || [ "$n" = 127.0.0.54 ] \
      || die "resolver $n is not the systemd-resolved stub (127.0.0.53 or 127.0.0.54)"
  done <<<"$1"
  [ -n "$2" ] || die "no IPv4 default route; refusing to guess the internet path"
  while read -r gw dev; do
    [[ $gw =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ && $dev =~ ^[A-Za-z0-9_.:-]+$ ]] \
      || die "default route without a gateway and device ($gw $dev); refusing to guess the internet path"
    nh+="    meta skuid $uid oifname \"$dev\" rt ip nexthop $gw accept"$'\n'
  done <<<"$2"
  # One nft transaction: the table is replaced atomically, and a failed load keeps the old rules.
  cat <<NFT
table inet krutrok_egress
delete table inet krutrok_egress
table inet krutrok_egress {
  chain out {
    type filter hook output priority 0; policy accept;
${v4}${v6}    meta skuid $uid fib daddr type local reject
    meta skuid $uid ip daddr { $BLOCKED_V4 } reject
    meta skuid $uid meta nfproto ipv6 reject
${nh}    meta skuid $uid reject
  }
}
NFT
}

REQUIRED_DENY='["Read(//etc/gille-inference/**)", "Edit(//etc/gille-inference/**)",
 "Read(//var/lib/gille-inference/**)", "Edit(//var/lib/gille-inference/**)",
 "Read(//var/lib/gille-inference-accounted/**)", "Edit(//var/lib/gille-inference-accounted/**)",
 "Read(//home/magnus/**)", "Edit(//home/magnus/**)",
 "Read(**/.env)", "Edit(**/.env)",
 "Read(**/*.key)", "Edit(**/*.key)",
 "Read(~/.claude/.credentials.json)", "Edit(~/.claude/.credentials.json)",
 "Bash(sudo *)",
 "Bash(curl *127.0.0.1*)", "Bash(curl *localhost*)"]'

write_gate() {  # $1 = IPAddressAllow list for the session scope (the resolvers)
  sudo tee "$GATE.new" >/dev/null <<GATESCRIPT
#!/bin/bash
# INFER-560 gate for the krutrok egress boundary. Exit 0 only if admission is open, the live rules
# are exactly the verified ones for the account's current UID, resolvers and default gateways are
# the ones the rules were generated for, the nftables.conf include is in place, IPv4 routes use
# verified internet paths or refused ranges, and krutrok has no extra group, sudo rule,
# crontab or lingering user manager. --structure-only skips the admission marker (install uses it
# before opening admission). Generated by deploy/krutrok-egress/install.sh.
set -euo pipefail
export LC_ALL=C
fail() { echo "krutrok egress gate: \$*" >&2; exit 1; }
if [ "\${1:-}" != --structure-only ]; then
  [ -f $ETC/verified ] || fail "admission is closed (install has not verified the boundary)"
fi
[ "\$(id -u $USER_NAME)" = "\$(cat $ETC/uid.txt)" ] || fail "the UID of $USER_NAME changed"
live=\$(nft list table inet krutrok_egress 2>/dev/null) || fail "table is not loaded"
[ "\$live" = "\$(cat $ETC/expected.txt)" ] || fail "live rules differ from the verified rules"
want=\$(awk '\$1 == "nameserver" {print \$2}' $RESOLV | sort -u)
[ "\$want" = "\$(cat $ETC/resolvers.txt)" ] || fail "resolvers changed; re-run install.sh install"
gws=\$(ip -4 route show default | awk '{g = d = ""; for (i = 1; i < NF; i++) { if (\$i == "via") g = \$(i + 1); if (\$i == "dev") d = \$(i + 1) }; print g, d}' | sort -u)
[ "\$gws" = "\$(cat $ETC/gateways.txt)" ] || fail "default gateways changed; re-run install.sh install"
if [ -e $NFTCONF ]; then
  last=\$(grep -Ev '^[[:space:]]*(#|\$)' $NFTCONF | tail -n1)
  [ "\$last" = 'include "$ETC/egress.nft"' ] || fail "the krutrok include is not the last statement of $NFTCONF"
fi
groups=\$(id -nG $USER_NAME) || fail "cannot read the groups of $USER_NAME"
for g in \$groups; do
  case \$g in $USER_NAME|users) ;; *) fail "$USER_NAME is in group \$g" ;; esac
done
sudo_out=\$(sudo -n -l -U $USER_NAME 2>&1) || true
grep -q 'is not allowed to run sudo' <<<"\$sudo_out" || fail "$USER_NAME has a sudo rule"
[ ! -e $LINGER ] || fail "$USER_NAME has a lingering user manager"
[ -f $POLKIT_RULE ] || fail "the polkit rule that stops $USER_NAME enabling linger is missing"
[ ! -e $CRONTAB ] || fail "$USER_NAME has a crontab"
for pair in "$CRON_ALLOW $CRON_DENY" "$AT_ALLOW $AT_DENY"; do
  set -- \$pair
  if [ -e "\$1" ]; then ! grep -qx $USER_NAME "\$1" || fail "$USER_NAME is allowed in \$1"
  elif [ -e "\$2" ] || [ "\$2" = $CRON_DENY ]; then grep -qx $USER_NAME "\$2" || fail "$USER_NAME is not denied in \$2"; fi
done
if [ -e $TS_RUN ]; then
  getfacl -p $TS_RUN 2>/dev/null | grep -qx "user:\$(cat $ETC/uid.txt):---\|user:$USER_NAME:---" \\
    || fail "$TS_RUN lacks the ACL that denies $USER_NAME the tailscaled socket"
fi
[ "\$(sysctl -n dev.tty.legacy_tiocsti 2>/dev/null)" = 0 ] || fail "dev.tty.legacy_tiocsti is not 0"
for f in $SUBID_FILES; do
  [ ! -e "\$f" ] || ! grep -Eq "^($USER_NAME|\$(id -u $USER_NAME)):" "\$f" || fail "$USER_NAME has subordinate IDs in \$f"
done
routes=\$(ip -4 route show table all) || fail "cannot list routes"
python3 -I -c $(printf '%q' "$CHECK_IPV4_ROUTES") '$BLOCKED_V4' "\$gws" <<<"\$routes" || fail "an IPv4 route lies outside the refused ranges"
GATESCRIPT
  sudo chown root:root "$GATE.new"; sudo chmod 0755 "$GATE.new"; sudo mv -f "$GATE.new" "$GATE"
  sudo tee "$LAUNCHER.new" >/dev/null <<LAUNCH
#!/bin/bash
# INFER-560: start an interactive Claude session as krutrok only while the boundary holds.
# Usage (owner): sudo krutrok-session
set -euo pipefail
export LC_ALL=C
die() { echo "krutrok-session: \$*" >&2; exit 1; }
[ "\$(id -u)" = 0 ] || die "run with sudo"
# Always run under the absolute path: the watchdog recognises a live launcher by it.
[ "\$0" = $LAUNCHER ] || exec $LAUNCHER "\$@"
# Held shared by this process for the whole session: install and remove cannot run meanwhile.
exec 9<$ETC/lock || die "no lock file; the boundary is not installed"
flock -s -n 9 || die "install, verify or remove is running"
for u in krutrok-egress.service krutrok-egress-check.timer; do
  systemctl is-active --quiet "\$u" || die "\$u is not active"
done
$GATE || die "egress gate failed"
# Host-wide Claude Code policy (INFER-540) must still be in force exactly as harden.sh requires.
[ -f $MANAGED ] && [ ! -L $MANAGED ] || die "managed settings missing"
[ "\$(stat -c %u $MANAGED)" = 0 ] || die "managed settings not owned by root"
if [ -e $MANAGED_D ] || [ -L $MANAGED_D ]; then
  [ -d $MANAGED_D ] && [ ! -L $MANAGED_D ] || die "$MANAGED_D is not a plain directory"
  [ "\$(stat -c %u $MANAGED_D)" = 0 ] && [ \$(( 0\$(stat -c %a $MANAGED_D) & 022 )) = 0 ] \\
    || die "$MANAGED_D is not root-owned or is group- or world-writable"
  [ -z "\$(ls -A $MANAGED_D)" ] || die "unreviewed managed-settings.d drop-ins"
fi
python3 -I -c '
import json, sys
s = json.load(open(sys.argv[1])); required = set(json.loads(sys.argv[2]))
p = s.get("permissions") if isinstance(s.get("permissions"), dict) else {}
deny = p.get("deny") if isinstance(p.get("deny"), list) else []
ok = s.get("allowManagedPermissionRulesOnly") is True and s.get("allowManagedHooksOnly") is True
ok = ok and p.get("defaultMode") == "default"
ok = ok and p.get("disableBypassPermissionsMode") == "disable" and p.get("disableAutoMode") == "disable"
ok = ok and not p.get("allow") and not p.get("ask")
ok = ok and all(type(d) is str for d in deny) and required <= set(deny)
sys.exit(0 if ok else 1)
' $MANAGED '$(tr -d '\n' <<<"$REQUIRED_DENY")' || die "managed settings no longer hold the INFER-540 policy"
# krutrok must be able to read the policy but not change or replace it.
for f in $MANAGED $(dirname $MANAGED) $(dirname "$(dirname $MANAGED)"); do
  [ "\$(stat -c %u "\$f")" = 0 ] || die "\$f is not owned by root"
  [ \$(( 0\$(stat -c %a "\$f") & 022 )) = 0 ] || die "\$f is group- or world-writable"
done
setpriv --reuid=$USER_NAME --regid=$USER_NAME --init-groups --reset-env -- cat $MANAGED >/dev/null \\
  || die "managed settings are not readable by $USER_NAME"
# The session runs in its own scope in krutrok.slice, bound to krutrok-egress.service and the
# watchdog timer: it cannot start unless both are active, and stopping either (also when
# nftables.service stops) stops the whole scope first. The session never inherits the lock. The scope also carries a cgroup BPF address filter that does
# not depend on nftables, so a flushed ruleset still leaves the backend, the gateway and the LAN
# unreachable. setpriv (no PAM, no login shell, a fresh environment) keeps the process in the
# scope; it starts in krutrok's home, never in the caller's directory.
unit=krutrok-session-\$\$
rc=0
cd /
# A closed terminal or a signal still ends the session; if this launcher dies anyway, the
# watchdog stops any session scope whose launcher (named by the scope's pid) is gone.
trap 'systemctl stop "\$unit.scope" 2>/dev/null; exit 129' HUP
trap 'systemctl stop "\$unit.scope" 2>/dev/null; exit 143' TERM
trap 'systemctl stop "\$unit.scope" 2>/dev/null; exit 130' INT
systemd-run --scope --quiet --slice=$SLICE --unit="\$unit" \\
  -p Requisite=krutrok-egress.service -p BindsTo=krutrok-egress.service -p After=krutrok-egress.service \\
  -p Requisite=krutrok-egress-check.timer -p BindsTo=krutrok-egress-check.timer \\
  -p "IPAddressDeny=$SCOPE_DENY" -p "IPAddressAllow=$1" \\
  setpriv --reuid=$USER_NAME --regid=$USER_NAME --init-groups --reset-env -- \\
  /bin/sh -c 'cd "\$HOME" && exec "\$HOME/.local/bin/claude"' 9<&- || rc=\$?
# Whatever the session started in the background ends with it.
systemctl stop "\$unit.scope" 2>/dev/null || true
exit "\$rc"
LAUNCH
  sudo chown root:root "$LAUNCHER.new"; sudo chmod 0755 "$LAUNCHER.new"; sudo mv -f "$LAUNCHER.new" "$LAUNCHER"
  sudo tee "$WATCHDOG.new" >/dev/null <<WATCH
#!/bin/bash
# INFER-560 watchdog, run by krutrok-egress-check.timer every 2 minutes and by
# krutrok-egress.service on stop (--stop-all). It skips while install or remove holds the lock
# exclusively. If the gate fails it closes admission and stops every krutrok session scope and
# every process of the verified UID. While the gate passes it kills any krutrok process that is
# not inside a session scope (cron, ssh or anything else that did not come through the launcher).
set -uo pipefail
export LC_ALL=C
uid=\$(cat $ETC/uid.txt 2>/dev/null || id -u $USER_NAME)
stop_all() {
  # A shutdown keeps admission; any other stop or failure closes it.
  [ "\$(systemctl is-system-running 2>/dev/null)" = stopping ] || rm -f $ETC/verified
  systemctl kill --signal=KILL $SLICE 2>/dev/null
  systemctl stop $SLICE 2>/dev/null
  # Kill by UID only while that UID still belongs to krutrok; never another account's processes.
  if [ "\$(id -u $USER_NAME 2>/dev/null)" = "\$uid" ]; then
    crontab -r -u $USER_NAME 2>/dev/null
    rm -f $LINGER
    pkill -KILL -u "\$uid"
    sleep 1
    if pgrep -u "\$uid" >/dev/null; then echo "krutrok watchdog: processes of uid \$uid survived" >&2; fi
  else
    echo "krutrok watchdog: uid \$uid no longer belongs to $USER_NAME; stopped session scopes only" >&2
  fi
  echo "krutrok watchdog: \$1; admission closed and krutrok work stopped" >&2
  exit 1
}
[ "\${1:-}" = --stop-all ] && stop_all "krutrok-egress.service stopped"
exec 9<$ETC/lock || stop_all "lock file missing"
flock -s -n 9 || exit 0
$GATE || stop_all "egress gate failed"
scopes=\$(systemctl list-units --plain --no-legend --all 'krutrok-session-*.scope') || stop_all "cannot list session scopes"
for scope in \$(awk '{print \$1}' <<<"\$scopes"); do
  owner=\${scope#krutrok-session-}; owner=\${owner%.scope}
  if [[ \$owner =~ ^[0-9]+\$ ]] && tr '\\0' ' ' 2>/dev/null <$PROC/\$owner/cmdline | grep -qF '$LAUNCHER'; then continue; fi
  systemctl stop "\$scope" || stop_all "cannot stop \$scope"
  echo "krutrok watchdog: stopped \$scope (its launcher is gone)" >&2
done
pids=\$(pgrep -u "\$uid"); rc=\$?
[ "\$rc" -le 1 ] || stop_all "pgrep failed (rc=\$rc)"
for pid in \$pids; do
  grep -Eqx '0::/$SLICE/krutrok-session-(probe-)?[0-9]+\\.scope' $PROC/\$pid/cgroup 2>/dev/null && continue
  # Re-check the owner right before the signal; a process that is gone is skipped.
  awk -v u="\$uid" '\$1 == "Uid:" && \$2 == u {f = 1} END {exit !f}' $PROC/\$pid/status 2>/dev/null || continue
  kill -KILL "\$pid" 2>/dev/null && echo "krutrok watchdog: killed process \$pid outside a session" >&2
done
exit 0
WATCH
  sudo chown root:root "$WATCHDOG.new"; sudo chmod 0755 "$WATCHDOG.new"; sudo mv -f "$WATCHDOG.new" "$WATCHDOG"
}

write_units() {
  sudo tee "$UNIT_DIR/krutrok-egress.service" >/dev/null <<UNITFILE
# INFER-560: krutrok may reach the internet and its DNS resolvers only. Loading is one atomic nft
# transaction. Where /etc/nftables.conf exists it includes the same file, so an nftables reload
# replaces this table inside its own flush transaction. Stopping this unit (also when
# nftables.service stops or restarts, which flushes the ruleset) never deletes the table, but it
# stops every krutrok process first. Remove with deploy/krutrok-egress/install.sh remove.
[Unit]
Description=krutrok egress rule (internet only)
DefaultDependencies=no
Wants=network-pre.target
After=nftables.service
Before=network-pre.target cron.service atd.service ssh.service shutdown.target
Conflicts=shutdown.target
PartOf=nftables.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=nft -f $ETC/egress.nft
ExecReload=nft -f $ETC/egress.nft
ExecStop=-$WATCHDOG --stop-all
[Install]
WantedBy=multi-user.target
UNITFILE
  sudo tee "$UNIT_DIR/krutrok-egress-check.service" >/dev/null <<UNITFILE
# INFER-560: fail closed. If the gate fails, admission closes and no krutrok process keeps running.
[Unit]
Description=krutrok egress gate
Wants=network-online.target
After=network-online.target
After=krutrok-egress.service
[Service]
Type=oneshot
ExecStart=$WATCHDOG
UNITFILE
  sudo tee "$UNIT_DIR/krutrok-egress-check.timer" >/dev/null <<'UNITFILE'
[Unit]
Description=krutrok egress gate every 2 minutes
[Timer]
OnBootSec=2min
OnUnitActiveSec=2min
AccuracySec=10s
[Install]
WantedBy=timers.target
UNITFILE
}

require_idle() {
  local out rc
  set +e; out=$(pgrep -u "$USER_NAME"); rc=$?; set -e
  case $rc in
    0) die "processes run as $USER_NAME; stop them first (sudo pkill -u $USER_NAME)" ;;
    1) [ -z "$out" ] || die "pgrep reported processes for $USER_NAME" ;;
    *) die "pgrep failed (rc=$rc)" ;;
  esac
}

account_preflight() {
  local g groups sudo_out
  groups=$(id -nG "$USER_NAME") || die "cannot read the groups of $USER_NAME"
  for g in $groups; do
    case $g in "$USER_NAME"|users) ;; *) die "$USER_NAME is in group $g; only $USER_NAME and users are allowed" ;; esac
  done
  # sudo exits non-zero when it denies; only its explicit denial is accepted.
  sudo_out=$(sudo -n -l -U "$USER_NAME" 2>&1) || true
  grep -q 'is not allowed to run sudo' <<<"$sudo_out" || die "$USER_NAME has a sudo rule"
  ! sudo test -e "$LINGER" || die "$USER_NAME has a lingering user manager (loginctl disable-linger $USER_NAME)"
  ! sudo test -e "$CRONTAB" || die "$USER_NAME has a crontab (crontab -r -u $USER_NAME)"
  # Subordinate IDs would let user namespaces open sockets under UIDs the rules do not match.
  local f
  for f in $SUBID_FILES; do
    if sudo test -e "$f" && sudo grep -Eq "^($USER_NAME|$(id -u "$USER_NAME")):" "$f"; then
      die "$USER_NAME has subordinate IDs in $f (usermod --del-subuids/--del-subgids, see the runbook)"
    fi
  done
}

host_sysctl_preflight() {
  [ "$(sysctl -n dev.tty.legacy_tiocsti 2>/dev/null)" = 0 ] || die "dev.tty.legacy_tiocsti must be 0, or a session \
could inject keystrokes into the owner's terminal: echo dev.tty.legacy_tiocsti=0 | sudo tee \
/etc/sysctl.d/60-no-tiocsti.conf && sudo sysctl -w dev.tty.legacy_tiocsti=0"
}

deny_line() {  # $1 = add|drop, $2 = file: krutrok's line in a cron/at deny file
  if [ "$1" = add ]; then
    sudo grep -qx "$USER_NAME" "$2" 2>/dev/null || echo "$USER_NAME" | sudo tee -a "$2" >/dev/null
  elif sudo test -e "$2"; then
    sudo sed -i "/^$USER_NAME\$/d" "$2"
  fi
}

scheduler_file_preflight() {
  local allow=$1 deny=$2 rc=0
  if sudo test -e "$allow" || sudo test -L "$allow"; then
    sudo test -f "$allow" || die "$allow is not a regular file"
    sudo grep -qxF "$USER_NAME" "$allow" || rc=$?
    case $rc in
      0) die "$USER_NAME is listed in $allow" ;;
      1) ;;
      *) die "cannot check $allow" ;;
    esac
  elif sudo test -e "$deny" || sudo test -L "$deny"; then
    if sudo test -L "$deny" || ! sudo test -f "$deny" || ! sudo test -w "$deny"; then
      die "$deny must be a writable regular file without a symlink"
    fi
  fi
}

scheduler_preflight() {
  scheduler_file_preflight "$CRON_ALLOW" "$CRON_DENY"
  scheduler_file_preflight "$AT_ALLOW" "$AT_DENY"
}

deny_schedulers() {  # $1 = add|drop. krutrok may not schedule cron or at jobs.
  if [ "$1" = add ]; then scheduler_preflight; fi
  if ! sudo test -e "$CRON_ALLOW"; then
    deny_line "$1" "$CRON_DENY"
  fi
  if ! sudo test -e "$AT_ALLOW" && sudo test -e "$AT_DENY"; then
    deny_line "$1" "$AT_DENY"
  fi
}

tailscale_acl_needed() {
  local load_state
  if sudo test -e "$TS_RUN"; then return 0; fi
  load_state=$(systemctl show tailscaled.service --property=LoadState --value) \
    || die "cannot determine tailscaled.service load state"
  case $load_state in
    loaded|masked|merged) return 0 ;;
    not-found) return 1 ;;
    *) die "cannot determine tailscaled.service load state" ;;
  esac
}

check_tailscale_acl_tools() {
  local tool
  for tool in setfacl getfacl; do
    command -v "$tool" >/dev/null || die "$tool is missing (apt install acl)"
  done
}

tailscale_socket() {  # $1 = add|drop. tailscaled's LocalAPI can open connections as root for any
  # local user (tailscale nc), outside the uid rules and the scope filter; krutrok may not reach it.
  # ExecStartPre runs after systemd recreates RuntimeDirectory and before the socket exists; its
  # '-' keeps a failed ACL from stopping tailscaled (the gate then closes krutrok admission).
  if [ "$1" = add ]; then
    if tailscale_acl_needed; then
      check_tailscale_acl_tools
      if sudo test -e "$TS_RUN"; then sudo setfacl -m "u:$USER_NAME:---" "$TS_RUN"; fi
      sudo test -d "$(dirname "$TS_DROPIN")" || sudo install -d -m 0755 "$(dirname "$TS_DROPIN")"
      printf '%s\n' '# INFER-560: krutrok may not use the tailscaled LocalAPI (deploy/krutrok-egress/install.sh).' \
        '[Service]' "ExecStartPre=-$(command -v setfacl) -m u:$USER_NAME:--- $TS_RUN" | sudo tee "$TS_DROPIN" >/dev/null
    fi
  else
    sudo rm -f "$TS_DROPIN"
    if sudo test -e "$TS_RUN"; then sudo setfacl -x "u:$USER_NAME" "$TS_RUN" 2>/dev/null || true; fi
  fi
}

linger_rule() {  # $1 = add|drop. logind lets any user enable linger for itself by default.
  if [ "$1" = add ]; then
    sudo test -d "$(dirname "$POLKIT_RULE")" || sudo install -d -m 0755 "$(dirname "$POLKIT_RULE")"
    sudo tee "$POLKIT_RULE" >/dev/null <<RULE
// INFER-560: krutrok may not enable linger (a user manager outside its session scope).
polkit.addRule(function(action, subject) {
  if (action.id == "org.freedesktop.login1.set-self-linger" && subject.user == "$USER_NAME") {
    return polkit.Result.NO;
  }
});
RULE
    sudo chmod 0644 "$POLKIT_RULE"
  else
    sudo rm -f "$POLKIT_RULE"
  fi
}

lock_exclusive() {  # held until this script exits; the launcher holds it shared for a whole session
  # Root-only (0600): no other account can open it, so none can hold off the watchdog.
  sudo test -e "$ETC/lock" || sudo touch "$ETC/lock"
  sudo chown root:root "$ETC/lock"; sudo chmod 0600 "$ETC/lock"
  exec 9<"$ETC/lock"
  flock -x -n 9 || die "a krutrok session is starting or running (it holds $ETC/lock)"
}

include_line() { printf 'include "%s"\n' "$ETC/egress.nft"; }

nftables_include_preflight() {
  local include count last rc=0
  ! sudo test -L "$NFTCONF" || die "$NFTCONF is a symlink; refusing to replace it (add the include by hand)"
  sudo test -e "$NFTCONF" || return 0
  sudo test -f "$NFTCONF" || die "$NFTCONF is not a regular file"
  include=$(include_line)
  count=$(sudo grep -xcF "$include" "$NFTCONF") || rc=$?
  [ "$rc" -le 1 ] || die "cannot check $NFTCONF"
  [ "$count" -le 1 ] || die "multiple krutrok include statements in $NFTCONF"
  if [ "$count" -eq 1 ]; then
    last=$(sudo grep -Ev '^[[:space:]]*(#|$)' "$NFTCONF" | tail -n1) || die "cannot check $NFTCONF"
    [ "$last" = "$include" ] || die "the krutrok include is not the last statement of $NFTCONF"
  fi
}

render_prospective_nftables_conf() {
  local include config line inserted=0
  include=$(include_line)
  config=$(sudo cat -- "$NFTCONF") || return 1
  while IFS= read -r line; do
    if [ "$line" = "$include" ]; then
      printf '%s\n' "$rules"
      inserted=1
    else
      printf '%s\n' "$line"
    fi
  done <<<"$config"
  if [ "$inserted" -eq 0 ]; then printf '%s\n' "$rules"; fi
}

edit_nftables_conf() {  # $1 = add|drop. Rewrites a copy, checks it parses, then replaces the file.
  ! sudo test -L "$NFTCONF" || die "$NFTCONF is a symlink; refusing to replace it (add the include by hand)"
  sudo test -e "$NFTCONF" || return 0
  if [ "$1" = add ] && sudo grep -qxF "$(include_line)" "$NFTCONF"; then
    sudo nft -c -f "$NFTCONF" || die "$NFTCONF would not parse"
    return 0
  fi
  if [ "$1" = drop ] && ! sudo grep -qxF "$(include_line)" "$NFTCONF"; then return 0; fi
  local tmpconf
  tmpconf=$(mktemp)
  sudo cp -p "$NFTCONF" "$NFTCONF.krutrok-new"
  if [ "$1" = add ]; then
    # A file without a final newline would glue the include onto its last line.
    if [ -n "$(sudo tail -c1 "$NFTCONF")" ]; then echo | sudo tee -a "$NFTCONF.krutrok-new" >/dev/null; fi
    include_line | sudo tee -a "$NFTCONF.krutrok-new" >/dev/null || die "cannot write $NFTCONF.krutrok-new; unchanged"
    rm -f "$tmpconf"
  else
    local rc=0
    # shellcheck disable=SC2024  # the copy goes to the admin's own temporary file on purpose
    sudo grep -vxF "$(include_line)" "$NFTCONF" >"$tmpconf" || rc=$?
    [ "$rc" -le 1 ] || { rm -f "$tmpconf"; die "cannot read $NFTCONF; unchanged"; }
    sudo tee "$NFTCONF.krutrok-new" <"$tmpconf" >/dev/null || { rm -f "$tmpconf"; die "cannot write $NFTCONF.krutrok-new; unchanged"; }
    rm -f "$tmpconf"
  fi
  # Guard against a truncated copy: exactly the one include line may differ.
  local before after
  before=$(sudo grep -c '' "$NFTCONF" || true) after=$(sudo grep -c '' "$NFTCONF.krutrok-new" || true)
  if [ "$1" = add ]; then [ "$after" = $((before + 1)) ]; else [ "$after" = $((before - 1)) ]; fi \
    || { sudo rm -f "$NFTCONF.krutrok-new"; die "rewritten $NFTCONF has an unexpected length; unchanged"; }
  sudo nft -c -f "$NFTCONF.krutrok-new" || { sudo rm -f "$NFTCONF.krutrok-new"; die "$NFTCONF would not parse; unchanged"; }
  sudo mv -f "$NFTCONF.krutrok-new" "$NFTCONF"
}

tcp_probe() {  # $1 = user, $2 = host, $3 = port. 0 connected, 20 refused or rejected, 30 other.
  local err
  if err=$(sudo -n -u "$1" timeout 5 bash -c 'exec 3<>"/dev/tcp/$1/$2"' _ "$2" "$3" 2>&1); then return 0; fi
  case $err in *"Connection refused"*) return 20 ;; esac
  return 30
}

expect_blocked() {  # $1 = host, $2 = port, $3 = label
  local rc
  tcp_probe root "$1" "$2" || die "INCONCLUSIVE: $3 ($1:$2) is not reachable as root"
  if tcp_probe "$USER_NAME" "$1" "$2"; then rc=0; else rc=$?; fi
  [ "$rc" = 20 ] || die "$3 ($1:$2) is reachable as $USER_NAME, or the probe is inconclusive (rc=$rc)"
  echo "blocked as $USER_NAME: $3"
}

check_policy_listing() {  # the verified listing must carry every reject, whichever way nft names the uid
  local listing uid who line prefix prefixes rj
  listing=$(sudo cat "$ETC/expected.txt")
  uid=$(id -u "$USER_NAME")
  who="meta skuid (\"?$USER_NAME\"?|$uid)"
  # nft adds the implied ICMP type to a reject and folds "meta nfproto ipv6 reject" into
  # "reject with icmpv6 ..."; accept both the written and the listed forms.
  rj="reject( with icmp(v6|x)? [a-z-]+)?"
  grep -Eq "$who fib daddr type local $rj\$" <<<"$listing" || die "verified rules lack the local-address reject"
  grep -Eq "$who (meta nfproto ipv6 reject|reject with icmpv6 [a-z-]+)\$" <<<"$listing" || die "verified rules lack the IPv6 reject"
  grep -Eq "$who oifname \"[^\"]+\" rt ip nexthop [0-9.]+ accept\$" <<<"$listing" || die "verified rules lack the gateway-only accept"
  grep -Eq "$who reject\$" <<<"$listing" || die "verified rules lack the final reject"
  line=$(grep -E "$who ip daddr \\{ .* \\} $rj\$" <<<"$listing" || true)
  [ "$(grep -c . <<<"$line")" = 1 ] || die "verified rules lack one IPv4 range reject"
  IFS=, read -ra prefixes <<<"$BLOCKED_V4"
  for prefix in "${prefixes[@]}"; do
    prefix=${prefix# }
    grep -Eq "[{ ]${prefix//./\\.}[,} ]" <<<"$line" || die "verified rules do not refuse $prefix"
  done
}

scope_allow() { sudo cat "$ETC/resolvers.txt" | paste -sd' ' -; }

scope_probe() {  # $1 = filtered|control. Prints the probe's own report; exit status is systemd-run's.
  local props=()
  [ "$1" = filtered ] && props=(-p "IPAddressDeny=$SCOPE_DENY" -p "IPAddressAllow=$(scope_allow)")
  sudo systemd-run --scope --quiet --slice="$SLICE" --unit="krutrok-session-probe-$$$RANDOM" "${props[@]}" \
    timeout 5 bash -c 'echo "probe started in $(cat /proc/self/cgroup)"
      if exec 3<>"/dev/tcp/$1/$2"; then echo "probe connected"; fi' _ 127.0.0.1 "$BACKEND_PORT" 2>&1
}

check_session_scope() {
  local out
  # Control: the same probe in a scope without the filter reaches the backend as root.
  out=$(scope_probe control) || true
  grep -q "probe connected" <<<"$out" || die "INCONCLUSIVE: control probe did not reach the backend: $out"
  # The scope's BPF filter alone must refuse the backend: root is not subject to the nft rules.
  local rc=0
  out=$(scope_probe filtered) || rc=$?
  grep -q "probe started in 0::/$SLICE/krutrok-session-probe-" <<<"$out" \
    || die "INCONCLUSIVE: the filtered probe did not start in its scope: $out"
  ! grep -q "probe connected" <<<"$out" || die "the session scope's address filter does not refuse the model backend"
  # The filter either fails the connect with EPERM or drops the SYN until timeout (exit 124).
  grep -q 'Operation not permitted' <<<"$out" || [ "$rc" = 124 ] \
    || die "INCONCLUSIVE: filtered probe failed otherwise (rc=$rc): $out"
  # A process started the launcher's way stays in its session scope (no PAM session moves it).
  out=$(sudo systemd-run --scope --quiet --slice="$SLICE" --unit="krutrok-session-probe-$$" \
    setpriv --reuid="$USER_NAME" --regid="$USER_NAME" --init-groups --reset-env -- cat /proc/self/cgroup) \
    || die "cannot start a probe session scope"
  grep -qx "0::/$SLICE/krutrok-session-probe-$$.scope" <<<"$out" || die "a session process left its scope: $out"
  echo "session scope: address filter and placement verified"
}

verify_policy() {  # everything except the admission marker and the timer
  local gw
  sudo "$GATE" --structure-only || die "egress gate failed"
  check_policy_listing
  check_session_scope
  expect_blocked 127.0.0.1 "$BACKEND_PORT" "model backend"
  gw=${GATEWAY_HOST:-$(tailscale ip -4 2>/dev/null | head -n1 || true)}
  [ -n "$gw" ] || die "INCONCLUSIVE: no gateway address (set GATEWAY_HOST)"
  expect_blocked "$gw" "$GATEWAY_PORT" "gateway"
  if [ -n "${LAN_PROBE:-}" ]; then
    expect_blocked "${LAN_PROBE%:*}" "${LAN_PROBE##*:}" "LAN peer"
  fi
  # Internet as krutrok, inside a scope with the launcher's properties.
  sudo systemd-run --scope --quiet --slice="$SLICE" --unit="krutrok-session-probe-$$$RANDOM" \
    -p "IPAddressDeny=$SCOPE_DENY" -p "IPAddressAllow=$(scope_allow)" \
    setpriv --reuid="$USER_NAME" --regid="$USER_NAME" --init-groups --reset-env -- \
    timeout 15 curl -4 -fsS -o /dev/null https://api.github.com/zen \
    || die "$USER_NAME cannot reach the internet (DNS or rule too strict)"
}

verify_units() {
  local u
  for u in krutrok-egress.service krutrok-egress-check.timer; do
    systemctl is-enabled --quiet "$u" || die "$u is not enabled"
    systemctl is-active --quiet "$u" || die "$u is not active"
  done
}

close_admission() { sudo rm -f "$ETC/verified"; }

prepare_install() {
  local routes
  id "$USER_NAME" >/dev/null 2>&1 || die "user $USER_NAME does not exist"
  sudo -n true || die "run 'sudo -v' first"
  command -v nft >/dev/null || die "nft is not installed"
  if tailscale_acl_needed; then check_tailscale_acl_tools; fi
  command -v flock >/dev/null || die "flock is not installed"
  require_idle
  account_preflight
  host_sysctl_preflight
  scheduler_preflight
  nftables_include_preflight
  gateways=$(default_gateways)
  routes=$(ip -4 route show table all) || die "cannot list routes"
  python3 -I -c "$CHECK_IPV4_ROUTES" "$BLOCKED_V4" "$gateways" <<<"$routes" || die "an IPv4 route lies outside the refused ranges"
  resolvers=$(nameservers)
  rules=$(render_rules "$resolvers" "$gateways") || die "cannot render egress rules"
  printf '%s\n' "$rules" | sudo nft -c -f - || die "generated rules do not parse"
  if sudo test -e "$NFTCONF"; then
    # Reading from stdin drops the implicit include path of the original file.
    render_prospective_nftables_conf | sudo nft -c -f - -I "$(dirname "$NFTCONF")" \
      || die "prospective $NFTCONF does not parse"
  fi
}

# Runs as root (the lock is root-only); every command below still goes through sudo, which is a
# no-op for root and lets the regression test stub the privileged commands.
[ "$(id -u)" = 0 ] || die "run as root: sudo bash deploy/krutrok-egress/install.sh $cmd"

case $cmd in
preflight)
  prepare_install
  echo "preflight passed. Install will verify the live boundary before opening admission."
  ;;
install)
  prepare_install
  for d in "$UNIT_DIR" "$(dirname "$GATE")"; do  # shared directories: create only if absent
    sudo test -d "$d" || sudo install -d -m 0755 "$d"
  done
  sudo install -d -o root -g root -m 0755 "$ETC"
  lock_exclusive
  # Read the inputs again under the launcher lock. Use this exact candidate for installation.
  prepare_install
  close_admission
  # The watchdog also skips while this script holds the lock; stop it anyway for the duration and
  # start it again if install fails (it then keeps admission closed and stops stray processes).
  timer_was_active=0
  if systemctl is-active --quiet krutrok-egress-check.timer; then
    timer_was_active=1
    sudo systemctl stop krutrok-egress-check.timer
  fi
  trap 'rc=$?; if [ "$rc" != 0 ] && [ "$timer_was_active" = 1 ]; then sudo systemctl start krutrok-egress-check.timer || true; fi' EXIT
  # Apply the LocalAPI restriction before changing firewall or scheduler files.
  tailscale_socket add
  printf '%s\n' "$rules" | sudo tee "$ETC/egress.nft.new" >/dev/null
  sudo nft -c -f "$ETC/egress.nft.new" || die "generated rules do not parse; nothing changed"
  sudo chown root:root "$ETC/egress.nft.new"; sudo chmod 0644 "$ETC/egress.nft.new"
  sudo mv -f "$ETC/egress.nft.new" "$ETC/egress.nft"
  printf '%s\n' "$resolvers" | sudo tee "$ETC/resolvers.txt" >/dev/null
  printf '%s\n' "$gateways" | sudo tee "$ETC/gateways.txt" >/dev/null
  id -u "$USER_NAME" | sudo tee "$ETC/uid.txt" >/dev/null
  edit_nftables_conf add
  deny_schedulers add
  linger_rule add
  write_gate "$(paste -sd' ' - <<<"$resolvers")"
  write_units
  sudo systemctl daemon-reload
  sudo systemctl enable krutrok-egress.service
  sudo systemctl restart krutrok-egress.service
  # Snapshot the live listing of exactly what was just loaded from our file (one transaction).
  sudo nft list table inet krutrok_egress | sudo tee "$ETC/expected.txt" >/dev/null
  sudo chmod 0644 "$ETC"/*.txt "$ETC/egress.nft"
  verify_policy
  sudo systemctl enable --now krutrok-egress-check.timer
  verify_units
  # Admission opens last: only after the policy, the units and the timer are all verified.
  date -u +%FT%TZ | sudo tee "$ETC/verified" >/dev/null
  echo "installed and verified. Start krutrok sessions only with: sudo krutrok-session"
  ;;
verify)
  sudo test -f "$ETC/verified" || die "admission is closed; run install"
  lock_exclusive  # keeps the watchdog from killing the probes; refuses while a session runs
  close_admission  # reopened only if every check passes
  verify_units
  verify_policy
  sudo "$GATE" --structure-only || die "egress gate failed"
  date -u +%FT%TZ | sudo tee "$ETC/verified" >/dev/null
  echo "egress OK for $USER_NAME: internet only; admission open"
  ;;
remove)
  sudo -n true || die "run 'sudo -v' first"
  if sudo test -d "$ETC"; then lock_exclusive; fi
  close_admission
  sudo systemctl stop "$SLICE" 2>/dev/null || true
  require_idle
  for u in krutrok-egress-check.timer krutrok-egress-check.service krutrok-egress.service; do
    if sudo test -e "$UNIT_DIR/$u"; then
      sudo systemctl disable --now "$u" || die "cannot stop or disable $u; nothing else removed"
    fi
    ! systemctl is-active --quiet "$u" || die "$u is still active; nothing else removed"
  done
  edit_nftables_conf drop
  deny_schedulers drop
  linger_rule drop
  tailscale_socket drop
  for u in "${UNITS[@]}"; do sudo rm -f "$UNIT_DIR/$u"; done
  sudo systemctl daemon-reload
  tables=$(sudo nft list tables) || die "cannot list nft tables; nothing deleted"
  if grep -qx 'table inet krutrok_egress' <<<"$tables"; then
    sudo nft delete table inet krutrok_egress
  fi
  tables=$(sudo nft list tables) || die "cannot list nft tables after delete"
  ! grep -qx 'table inet krutrok_egress' <<<"$tables" || die "table inet krutrok_egress is still loaded"
  sudo rm -rf "$ETC" "$GATE" "$LAUNCHER" "$WATCHDOG"
  echo "removed: $USER_NAME has no egress restriction now; do not start krutrok sessions"
  ;;
*) die "usage: install.sh preflight|install|verify|remove" ;;
esac
