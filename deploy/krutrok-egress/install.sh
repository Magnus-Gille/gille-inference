#!/bin/bash
# Network boundary for the krutrok account on the M5 (INFER-560). Runbook: docs/krutrok-on-m5.md.
# Run as the admin user from a checkout of an accepted commit:
#
#   bash deploy/krutrok-egress/install.sh install   # load, persist and verify the rule
#   bash deploy/krutrok-egress/install.sh verify    # re-run the checks
#   bash deploy/krutrok-egress/install.sh remove    # take the rule away again
#
# Policy for every socket owned by krutrok, new and existing connections alike:
#   IPv4: DNS to the resolvers in /etc/resolv.conf; nothing to this host's own addresses
#         (loopback, tailnet, LAN address); nothing to private, CGNAT/tailnet, link-local,
#         multicast or broadcast ranges; everything else (the internet) allowed.
#   IPv6: DNS to IPv6 resolvers only; everything else refused (no global-prefix LAN reach).
# The install aborts if the host has an IPv4 on-link route outside the refused ranges, because
# such a LAN would be reachable. It touches no gateway, model, GPU, container or Claude setting.
set -euo pipefail
export LC_ALL=C
USER_NAME=krutrok
ETC=/etc/krutrok-egress
UNIT=krutrok-egress.service
GATEWAY_PORT=${GATEWAY_PORT:-8080}
BACKEND_PORT=${BACKEND_PORT:-8091}
BLOCKED_V4='10.0.0.0/8, 100.64.0.0/10, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16, 224.0.0.0/4, 255.255.255.255'
cmd=${1:-}

die() { echo "ABORT: $*"; exit 1; }

preflight() {
  id "$USER_NAME" >/dev/null 2>&1 || die "user $USER_NAME does not exist"
  sudo -n true || die "run 'sudo -v' first"
  command -v nft >/dev/null || die "nft is not installed"
  # Every IPv4 route that is not the default route must lie inside a refused range.
  python3 -I - "$BLOCKED_V4" <<'PY' || die "an on-link IPv4 route is outside the refused ranges (see above)"
import ipaddress, subprocess, sys
blocked = [ipaddress.ip_network(n.strip()) for n in sys.argv[1].split(',')]
bad = []
for line in subprocess.run(['ip', '-4', 'route', 'show', 'table', 'all'], capture_output=True, text=True, check=True).stdout.splitlines():
    words = line.split()
    if not words or words[0] in ('default', 'broadcast', 'local', 'unreachable', 'blackhole', 'prohibit'):
        continue
    try:
        net = ipaddress.ip_network(words[0], strict=False)
    except ValueError:
        continue
    if net.is_loopback or any(net.subnet_of(b) for b in blocked):
        continue
    bad.append(line)
for line in bad:
    print('route not covered:', line)
sys.exit(1 if bad else 0)
PY
}

render_rules() {
  local v4="" v6="" n
  for n in $(awk '$1 == "nameserver" {print $2}' /etc/resolv.conf); do
    if [[ $n =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
      v4+="    meta skuid \"$USER_NAME\" ip daddr $n meta l4proto { tcp, udp } th dport 53 accept"$'\n'
    elif [[ $n =~ ^[0-9a-fA-F:]+$ ]]; then
      v6+="    meta skuid \"$USER_NAME\" ip6 daddr $n meta l4proto { tcp, udp } th dport 53 accept"$'\n'
    else
      die "unexpected nameserver $n"
    fi
  done
  [ -n "$v4$v6" ] || die "no nameserver in /etc/resolv.conf"
  # One nft transaction: the table is replaced atomically, and a failed load keeps the old rules.
  cat <<NFT
table inet krutrok_egress
delete table inet krutrok_egress
table inet krutrok_egress {
  chain out {
    type filter hook output priority 0; policy accept;
${v4}${v6}    meta skuid "$USER_NAME" fib daddr type local reject
    meta skuid "$USER_NAME" ip daddr { $BLOCKED_V4 } reject
    meta skuid "$USER_NAME" meta nfproto ipv6 reject
  }
}
NFT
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

verify() {
  local gw lan
  sudo nft list chain inet krutrok_egress out | grep -Eq 'meta skuid ("krutrok"|[0-9]+) fib daddr type local reject' \
    || die "rule is not loaded"
  systemctl is-enabled --quiet "$UNIT" || die "$UNIT is not enabled (rule would be lost at reboot)"
  expect_blocked 127.0.0.1 "$BACKEND_PORT" "model backend"
  gw=${GATEWAY_HOST:-$(tailscale ip -4 2>/dev/null | head -n1 || true)}
  [ -n "$gw" ] || die "INCONCLUSIVE: no gateway address (set GATEWAY_HOST)"
  expect_blocked "$gw" "$GATEWAY_PORT" "gateway"
  # A LAN peer: the IPv4 default gateway (router) on any port it answers. Optional, set LAN_PROBE=host:port.
  if [ -n "${LAN_PROBE:-}" ]; then
    lan=${LAN_PROBE%:*}
    expect_blocked "$lan" "${LAN_PROBE##*:}" "LAN peer"
  else
    echo "LAN peer probe skipped (set LAN_PROBE=host:port, e.g. the router's web port, to include it)"
  fi
  sudo -n -u "$USER_NAME" timeout 15 curl -4 -fsS -o /dev/null https://api.github.com/zen \
    || die "$USER_NAME cannot reach the internet (DNS or rule too strict)"
  echo "egress OK for $USER_NAME: internet only"
}

case $cmd in
install)
  preflight
  sudo install -d -o root -g root -m 0755 "$ETC"
  render_rules | sudo tee "$ETC/egress.nft.new" >/dev/null
  sudo nft -c -f "$ETC/egress.nft.new" || die "generated rules do not parse; nothing changed"
  sudo chown root:root "$ETC/egress.nft.new"; sudo chmod 0644 "$ETC/egress.nft.new"
  sudo mv -f "$ETC/egress.nft.new" "$ETC/egress.nft"
  sudo tee "/etc/systemd/system/$UNIT" >/dev/null <<'UNITFILE'
# INFER-560: krutrok may reach the internet and its DNS resolvers only. Loading is one atomic nft
# transaction; there is deliberately no ExecStop, so a restart or a failed reload never leaves
# the account without its last good rule. Remove with deploy/krutrok-egress/install.sh remove.
[Unit]
Description=krutrok egress rule (internet only)
After=nftables.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f /etc/krutrok-egress/egress.nft
[Install]
WantedBy=multi-user.target
UNITFILE
  sudo systemctl daemon-reload
  sudo systemctl enable "$UNIT"
  sudo systemctl restart "$UNIT"
  verify
  ;;
verify)
  verify
  ;;
remove)
  sudo systemctl disable --now "$UNIT" 2>/dev/null || true
  sudo rm -f "/etc/systemd/system/$UNIT"
  sudo systemctl daemon-reload
  sudo nft delete table inet krutrok_egress 2>/dev/null || true
  sudo rm -rf "$ETC"
  echo "removed: $USER_NAME has no egress restriction now"
  ;;
*) die "usage: install.sh install|verify|remove" ;;
esac
