#!/bin/bash
# M5 host guard (INFER-595): no model server outside supervised units may take production down.
#
# Incident 2026-12-13: agents of other projects ssh'd in as the owner's login account and started
# their own llama-server processes outside llama-swap and the gateway (one GPU-offloaded on the
# tailnet IP without a key, one 23 GB CPU server). The host ran out of memory and the kernel
# OOM-killed a production model. This script closes that class of failure with three host-level
# barriers. Run as root from a checkout of an accepted commit:
#
#   sudo bash deploy/host-guard/install.sh plan       # read-only: what apply would change
#   sudo bash deploy/host-guard/install.sh apply      # install, load and verify (idempotent)
#   sudo m5-host-guard verify                         # re-run every check
#   sudo m5-host-guard lift [minutes]                 # maintenance: lift the memory cap, max 240
#                                                     # minutes, then it restores itself
#   sudo m5-host-guard restore                        # end a lift early
#   sudo m5-host-guard rollback                       # remove everything apply installed
#
# Barriers:
#   1. Memory: each human login account (UID_MIN..59999 with a login shell) gets a cap on its
#      user-UID.slice: MemoryHigh (reclaim/throttle), MemoryMax (the kernel kills inside the slice,
#      never a production model) and MemorySwapMax=0 (no swap thrash). Supervised units live in
#      system.slice or their own slices and are not affected: llama-swap, home-gateway,
#      claude-rc*, krutrok render, op tool and envelope units (systemd-run as root), and service
#      accounts below UID_MIN (gille-gateway's and gille-build's user managers).
#   2. GPU: GPU memory on this unified-memory host is charged to no cgroup, so a memory cap cannot
#      contain an -ngl server. Human accounts are removed from the render and video groups;
#      llama-swap and envelope units get the GPU through their own SupplementaryGroups and
#      DeviceAllow. Applies to new logins; existing sessions keep the groups until they end.
#   3. Network: an nftables table drops inbound traffic on the tailnet interface except
#      established/related replies, ICMP and an allow-list of TCP ports (default 22 ssh and 8080
#      gateway). A server bound to the tailnet IP outside the gateway is no longer reachable.
#      Container ports published from the tailnet (Docker DNAT) are dropped in a forward chain.
#      Loopback and the LAN are untouched (local health checks reach the gateway via lo).
#
# Not changed on purpose: llama-swap's OOMScoreAdjust=900 (deploy/systemd/llama-swap-memory.conf,
# issue #354). With barriers 1 and 2 a login session can no longer cause a host-wide OOM: its
# memory is killed inside its own slice and it cannot allocate GPU memory.
#
# Residual risk (not closed here): the owner account has passwordless sudo, so anything that logs in
# as it can still escape with sudo. The durable fix is that no other project's agent logs in as the
# owner (INFER-596); detection is INFER-594.
#
# Settings (environment): MEM_HIGH (default 12G), MEM_MAX (16G), ALLOW_TCP (space-separated ports,
# default "22 8080"; 22 is always kept), ALLOW_UDP (default empty), TAILNET_IF (tailscale0).
# M5_HOST_GUARD_PREFIX relocates every installed path and M5_HOST_GUARD_PASSWD / _GROUP / _LOGIN_DEFS
# the account databases; they exist only for the regression test.
set -euo pipefail
export LC_ALL=C
P=${M5_HOST_GUARD_PREFIX:-}
PASSWD=${M5_HOST_GUARD_PASSWD:-}
GROUPDB=${M5_HOST_GUARD_GROUP:-/etc/group}
LOGIN_DEFS=${M5_HOST_GUARD_LOGIN_DEFS:-/etc/login.defs}
CGROOT=${M5_HOST_GUARD_CGROUP:-/sys/fs/cgroup}
ETC=$P/etc/m5-host-guard
UNIT_DIR=$P/etc/systemd/system
RUN_DIR=$P/run/systemd/system
BIN=$P/usr/local/sbin/m5-host-guard
UNIT=m5-host-guard-net.service
TABLE=m5_host_guard
DROPIN=90-m5-host-guard.conf
LIFT=99-m5-host-guard-lift.conf
# Which settings came from the environment (they win over the values recorded at apply).
ENV_MEM_HIGH=${MEM_HIGH:+1} ENV_MEM_MAX=${MEM_MAX:+1} ENV_ALLOW_TCP=${ALLOW_TCP:+1}
ENV_ALLOW_UDP=${ALLOW_UDP+1} ENV_TAILNET_IF=${TAILNET_IF:+1}
MEM_HIGH=${MEM_HIGH:-12G}
MEM_MAX=${MEM_MAX:-16G}
ALLOW_TCP=${ALLOW_TCP:-22 8080}
ALLOW_UDP=${ALLOW_UDP:-}
TAILNET_IF=${TAILNET_IF:-tailscale0}
GPU_GROUPS="render video"
cmd=${1:-plan}

die() { echo "ABORT: $*" >&2; exit 1; }
say() { echo "m5-host-guard: $*"; }

# ---------- inputs ----------
validate_settings() {
  [[ $MEM_HIGH =~ ^[1-9][0-9]*G$ && $MEM_MAX =~ ^[1-9][0-9]*G$ ]] || die "MEM_HIGH/MEM_MAX must look like 12G"
  [ "${MEM_HIGH%G}" -le "${MEM_MAX%G}" ] || die "MEM_HIGH must not exceed MEM_MAX"
  [[ $TAILNET_IF =~ ^[A-Za-z0-9_.-]{1,15}$ ]] || die "bad TAILNET_IF"
  local p
  for p in $ALLOW_TCP $ALLOW_UDP; do
    [[ $p =~ ^[0-9]{1,5}$ ]] && [ "$p" -ge 1 ] && [ "$p" -le 65535 ] || die "bad port '$p'"
  done
  # Never lock the owner out of ssh.
  [[ " $ALLOW_TCP " == *" 22 "* ]] || ALLOW_TCP="22 $ALLOW_TCP"
}

passwd_db() { if [ -n "$PASSWD" ]; then cat "$PASSWD"; else getent passwd; fi; }

uid_min() {
  local v
  v=$(awk '$1 == "UID_MIN" {print $2}' "$LOGIN_DEFS" 2>/dev/null | tail -n1)
  [[ $v =~ ^[0-9]+$ ]] && echo "$v" || echo 1000
}

# Human login accounts: UID_MIN..59999 with a shell that is not nologin/false. Prints "uid name".
human_accounts() {
  local min
  min=$(uid_min)
  passwd_db | awk -F: -v min="$min" '
    $3 >= min && $3 < 60000 && $7 !~ /(nologin|false)$/ && $7 != "" { print $3, $1 }' | sort -n -u
}

group_members() {  # $1 group -> one member per line
  awk -F: -v g="$1" '$1 == g { n = split($4, m, ","); for (i = 1; i <= n; i++) if (m[i] != "") print m[i] }' "$GROUPDB"
}

csv_ports() { echo "$1" | tr ' ' '\n' | grep -v '^$' | sort -n -u | paste -sd, - | sed 's/,/, /g'; }

# ---------- rendered artifacts ----------
render_dropin() {
  cat <<EOF
# INFER-595 m5-host-guard: interactive logins may not take memory from production models.
# Lift for a maintenance window with: sudo m5-host-guard lift <minutes>
[Slice]
MemoryAccounting=yes
MemoryHigh=$MEM_HIGH
MemoryMax=$MEM_MAX
MemorySwapMax=0
EOF
}

render_lift() {
  cat <<'EOF'
# INFER-595 temporary maintenance lift; removed by m5-host-guard restore (or at reboot).
[Slice]
MemoryHigh=infinity
MemoryMax=infinity
MemorySwapMax=infinity
EOF
}

render_nft() {
  local udp=""
  [ -z "$ALLOW_UDP" ] || udp="    udp dport { $(csv_ports "$ALLOW_UDP") } accept"$'\n'
  # One nft transaction: the table is replaced atomically, and a failed load keeps the old rules.
  cat <<NFT
# INFER-595 m5-host-guard: only sanctioned ports are reachable over the tailnet.
table inet $TABLE
delete table inet $TABLE
table inet $TABLE {
  chain tailnet_in {
    type filter hook input priority filter - 5; policy accept;
    iifname != "$TAILNET_IF" accept
    ct state established,related accept
    ct state invalid drop
    meta l4proto { icmp, ipv6-icmp } accept
    tcp dport { $(csv_ports "$ALLOW_TCP") } accept
${udp}    limit rate 6/minute log prefix "m5-host-guard drop: " level info
    counter drop
  }
  # Published container ports (Docker DNAT) are forwarded, not delivered to the input hook.
  # Only DNATed new flows from the tailnet are dropped; plain routing is left alone.
  chain tailnet_fwd {
    type filter hook forward priority filter - 5; policy accept;
    iifname != "$TAILNET_IF" accept
    ct state established,related accept
    ct status dnat counter drop
  }
}
NFT
}

render_unit() {
  cat <<UNIT
[Unit]
Description=INFER-595 m5-host-guard tailnet port allow-list
Documentation=https://github.com/Magnus-Gille/gille-inference/blob/main/deploy/host-guard/install.sh
DefaultDependencies=no
After=nftables.service
Before=network-pre.target
Wants=network-pre.target
# An nftables restart flushes the whole ruleset; PartOf restarts this unit with it.
PartOf=nftables.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f /etc/m5-host-guard/tailnet.nft
ExecStop=-/usr/sbin/nft delete table inet $TABLE

[Install]
WantedBy=multi-user.target
UNIT
}

# ---------- live state ----------
slice_dir() { echo "$CGROOT/user.slice/user-$1.slice"; }

slice_anon_bytes() {  # $1 uid -> anonymous memory in the slice, 0 when it has no sessions
  local f
  f="$(slice_dir "$1")/memory.stat"
  [ -r "$f" ] && awk '$1 == "anon" {print $2}' "$f" || echo 0
}

to_bytes() { echo $(( ${1%G} * 1024 * 1024 * 1024 )); }

tailnet_addrs() { ip -o addr show dev "$TAILNET_IF" 2>/dev/null | awk '{split($4, a, "/"); print a[1]}'; }

# Listeners reachable on the tailnet interface: bound to a wildcard or a tailnet address.
tailnet_listeners() {  # prints "proto port addr process"
  local addrs
  addrs=" $(tailnet_addrs | tr '\n' ' ') "
  ss -Hlnup -t 2>/dev/null | awk -v addrs="$addrs" '
    { proto = $1; local = $5; proc = $7
      port = local; sub(/.*:/, "", port); addr = local; sub(/:[^:]*$/, "", addr); gsub(/[][]/, "", addr)
      sub(/%.*/, "", addr)
      if (addr == "*" || addr == "0.0.0.0" || addr == "::" || index(addrs, " " addr " "))
        { match(proc, /"[^"]*"/); name = (RSTART ? substr(proc, RSTART + 1, RLENGTH - 2) : "?")
          print proto, port, addr, name } }' | sort -u
}

port_allowed() {  # $1 proto, $2 port
  local list
  if [ "$1" = tcp ]; then list=$ALLOW_TCP; else list=$ALLOW_UDP; fi
  [[ " $list " == *" $2 "* ]]
}

# ---------- plan ----------
do_plan() {
  validate_settings
  local uid name anon members g
  say "settings: MemoryHigh=$MEM_HIGH MemoryMax=$MEM_MAX MemorySwapMax=0; tailnet $TAILNET_IF allow tcp {$(csv_ports "$ALLOW_TCP")} udp {$(csv_ports "$ALLOW_UDP")}"
  [ -f "$CGROOT/cgroup.controllers" ] || say "WARNING: $CGROOT is not cgroup v2; apply will refuse"
  say "memory caps (user-UID.slice):"
  while read -r uid name; do
    [ -n "$uid" ] || continue
    anon=$(slice_anon_bytes "$uid")
    echo "  $name ($uid): now $(( anon / 1024 / 1024 )) MiB anonymous -> cap $MEM_MAX"
  done < <(human_accounts)
  say "GPU groups:"
  for g in $GPU_GROUPS; do
    members=$(group_members "$g" | paste -sd' ' -)
    echo "  $g: ${members:-<none>}"
  done
  while read -r uid name; do
    for g in $GPU_GROUPS; do
      group_members "$g" | grep -qxF "$name" && echo "  remove $name from $g"
    done
  done < <(human_accounts)
  local dev mode
  for dev in /dev/kfd /dev/dri/renderD*; do
    [ -e "$dev" ] || continue
    mode=$(stat -c '%a %U:%G' "$dev")
    echo "  $dev $mode"
    [[ ${mode%% *} =~ [2367]$ ]] && echo "  WARNING: $dev is world-accessible; the group change cannot block GPU use (follow up in INFER-595)"
  done
  say "tailnet listeners ($(tailnet_addrs | paste -sd' ' -)):"
  local proto port addr pname
  while read -r proto port addr pname; do
    [ -n "$proto" ] || continue
    if port_allowed "$proto" "$port"; then echo "  keep   $proto $port $addr $pname"
    else echo "  BLOCK  $proto $port $addr $pname"; fi
  done < <(tailnet_listeners)
  return 0
}

# ---------- apply ----------
need_root() {
  [ -n "$P" ] || [ "$(id -u)" = 0 ] || die "run as root (sudo)"
}

apply_memory() {  # installs the drop-in per human account and applies it to running slices
  local uid name anon
  rm -f "$ETC/accounts.new"
  human_accounts >"$ETC/accounts.new"
  # Check every account before changing any: a cap below what a session holds kills it at once.
  while read -r uid name; do
    anon=$(slice_anon_bytes "$uid")
    if [ "$anon" -gt "$(to_bytes "$MEM_MAX")" ] && [ "${FORCE:-0}" != 1 ]; then
      rm -f "$ETC/accounts.new"
      die "$name already holds $(( anon / 1024 / 1024 / 1024 )) GiB anonymous memory, above MemoryMax=$MEM_MAX; the cap would kill it now. Stop it first, or rerun with FORCE=1. Nothing changed."
    fi
  done <"$ETC/accounts.new"
  while read -r uid name; do
    install -d -m 0755 "$UNIT_DIR/user-$uid.slice.d"
    render_dropin >"$UNIT_DIR/user-$uid.slice.d/$DROPIN.new"
    chmod 0644 "$UNIT_DIR/user-$uid.slice.d/$DROPIN.new"
    mv -f "$UNIT_DIR/user-$uid.slice.d/$DROPIN.new" "$UNIT_DIR/user-$uid.slice.d/$DROPIN"
  done <"$ETC/accounts.new"
  [ -s "$ETC/accounts.new" ] || die "no human login account found; refusing to guess"
  mv -f "$ETC/accounts.new" "$ETC/accounts"
  systemctl daemon-reload
  # daemon-reload re-applies cgroup settings of loaded units; set-property makes it explicit for
  # slices that are running now. Lift drop-ins (99-) still sort after the runtime 50- files.
  while read -r uid name; do
    if systemctl is-active --quiet "user-$uid.slice"; then
      [ -e "$RUN_DIR/user-$uid.slice.d/$LIFT" ] && continue
      systemctl set-property --runtime "user-$uid.slice" MemoryHigh="$MEM_HIGH" MemoryMax="$MEM_MAX" MemorySwapMax=0
    fi
  done <"$ETC/accounts"
}

apply_gpu() {
  local uid name g
  : >"$ETC/gpu-removed.new"
  [ -f "$ETC/gpu-removed" ] && cat "$ETC/gpu-removed" >"$ETC/gpu-removed.new"
  while read -r uid name; do
    for g in $GPU_GROUPS; do
      if group_members "$g" | grep -qxF "$name"; then
        gpasswd -d "$name" "$g" >/dev/null
        grep -qxF "$name $g" "$ETC/gpu-removed.new" || echo "$name $g" >>"$ETC/gpu-removed.new"
        say "removed $name from $g (takes effect at the next login)"
      fi
    done
  done <"$ETC/accounts"
  mv -f "$ETC/gpu-removed.new" "$ETC/gpu-removed"
}

apply_net() {
  ip link show "$TAILNET_IF" >/dev/null 2>&1 || [ -n "$P" ] || die "interface $TAILNET_IF not found; set TAILNET_IF"
  render_nft >"$ETC/tailnet.nft.new"
  nft -c -f "$ETC/tailnet.nft.new" || die "nft rejected the rules; nothing changed"
  mv -f "$ETC/tailnet.nft.new" "$ETC/tailnet.nft"
  render_unit >"$UNIT_DIR/$UNIT.new"
  chmod 0644 "$UNIT_DIR/$UNIT.new" "$ETC/tailnet.nft"
  mv -f "$UNIT_DIR/$UNIT.new" "$UNIT_DIR/$UNIT"
  systemctl daemon-reload
  systemctl enable "$UNIT" >/dev/null 2>&1
  systemctl restart "$UNIT"
}

install_self() {
  local src
  src=$(readlink -f "${BASH_SOURCE[0]}")
  if [ "$src" != "$(readlink -f "$BIN" 2>/dev/null || true)" ]; then
    install -d -m 0755 "$(dirname "$BIN")"
    install -m 0755 "$src" "$BIN.new"
    mv -f "$BIN.new" "$BIN"
  fi
  # Remember the settings so lift/restore/verify from the installed copy use the same values.
  {
    echo "MEM_HIGH=$MEM_HIGH"
    echo "MEM_MAX=$MEM_MAX"
    echo "ALLOW_TCP=\"$ALLOW_TCP\""
    echo "ALLOW_UDP=\"$ALLOW_UDP\""
    echo "TAILNET_IF=$TAILNET_IF"
  } >"$ETC/settings.new"
  mv -f "$ETC/settings.new" "$ETC/settings"
}

load_settings() {  # installed copy: settings recorded at apply win over defaults, env wins over both
  [ -f "$ETC/settings" ] || return 0
  local k v
  while IFS='=' read -r k v; do
    v=${v%\"}; v=${v#\"}
    case $k in
      MEM_HIGH) [ -n "$ENV_MEM_HIGH" ] || MEM_HIGH=$v ;;
      MEM_MAX) [ -n "$ENV_MEM_MAX" ] || MEM_MAX=$v ;;
      ALLOW_TCP) [ -n "$ENV_ALLOW_TCP" ] || ALLOW_TCP=$v ;;
      ALLOW_UDP) [ -n "$ENV_ALLOW_UDP" ] || ALLOW_UDP=$v ;;
      TAILNET_IF) [ -n "$ENV_TAILNET_IF" ] || TAILNET_IF=$v ;;
    esac
  done <"$ETC/settings"
}

do_apply() {
  need_root
  validate_settings
  [ -n "$P" ] || [ -f "$CGROOT/cgroup.controllers" ] || die "cgroup v2 is required"
  install -d -m 0755 "$ETC"
  do_plan
  say "applying"
  apply_memory
  apply_gpu
  apply_net
  install_self
  do_verify
  say "done. Maintenance: sudo m5-host-guard lift 120. Undo everything: sudo m5-host-guard rollback"
}

# ---------- verify ----------
do_verify() {
  validate_settings
  local fail=0 uid name d want got g
  [ -s "$ETC/accounts" ] || die "not installed ($ETC/accounts missing)"
  while read -r uid name; do
    d="$UNIT_DIR/user-$uid.slice.d/$DROPIN"
    if ! cmp -s "$d" <(render_dropin); then echo "FAIL: $d missing or changed"; fail=1; fi
    if [ -e "$RUN_DIR/user-$uid.slice.d/$LIFT" ]; then
      echo "NOTE: memory cap for $name is LIFTED (maintenance); restore with: sudo m5-host-guard restore"
    elif [ -d "$(slice_dir "$uid")" ]; then
      want=$(to_bytes "$MEM_MAX")
      got=$(cat "$(slice_dir "$uid")/memory.max" 2>/dev/null || echo missing)
      if [ "$got" != "$want" ]; then echo "FAIL: user-$uid.slice memory.max is $got, want $want"; fail=1; fi
      got=$(cat "$(slice_dir "$uid")/memory.swap.max" 2>/dev/null || echo missing)
      if [ "$got" != 0 ]; then echo "FAIL: user-$uid.slice memory.swap.max is $got, want 0"; fail=1; fi
    fi
    for g in $GPU_GROUPS; do
      if group_members "$g" | grep -qxF "$name"; then echo "FAIL: $name is still in group $g"; fail=1; fi
    done
  done <"$ETC/accounts"
  # A human account created after apply has no cap yet.
  while read -r uid name; do
    grep -q "^$uid " "$ETC/accounts" || { echo "FAIL: account $name ($uid) has no cap; rerun apply"; fail=1; }
  done < <(human_accounts)
  if ! cmp -s "$ETC/tailnet.nft" <(render_nft); then echo "FAIL: $ETC/tailnet.nft missing or changed"; fail=1; fi
  if ! nft list table inet "$TABLE" >/dev/null 2>&1; then echo "FAIL: nft table inet $TABLE not loaded"; fail=1; fi
  if ! nft list chain inet "$TABLE" tailnet_in 2>/dev/null | grep -q 'counter packets [0-9]* bytes [0-9]* drop'; then
    echo "FAIL: tailnet_in chain has no final drop"; fail=1
  fi
  systemctl is-enabled --quiet "$UNIT" || { echo "FAIL: $UNIT not enabled"; fail=1; }
  local proto port addr pname
  while read -r proto port addr pname; do
    [ -n "$proto" ] || continue
    port_allowed "$proto" "$port" || echo "NOTE: blocked on the tailnet: $proto $port $addr $pname"
  done < <(tailnet_listeners)
  [ "$fail" = 0 ] || die "verification failed"
  say "verified: memory caps, GPU groups and tailnet allow-list in force"
}

# ---------- lift / restore ----------
do_lift() {
  need_root
  local min=${1:-120} uid name
  [[ $min =~ ^[0-9]+$ ]] && [ "$min" -ge 1 ] && [ "$min" -le 240 ] || die "minutes must be 1..240"
  [ -s "$ETC/accounts" ] && [ -x "$BIN" ] || die "not installed (run apply first)"
  while read -r uid name; do
    install -d -m 0755 "$RUN_DIR/user-$uid.slice.d"
    render_lift >"$RUN_DIR/user-$uid.slice.d/$LIFT"
  done <"$ETC/accounts"
  systemctl daemon-reload
  while read -r uid name; do
    systemctl is-active --quiet "user-$uid.slice" \
      && systemctl set-property --runtime "user-$uid.slice" MemoryHigh=infinity MemoryMax=infinity MemorySwapMax=infinity
  done <"$ETC/accounts"
  systemctl stop m5-host-guard-restore.timer >/dev/null 2>&1 || true
  systemctl reset-failed m5-host-guard-restore.service >/dev/null 2>&1 || true
  systemd-run --quiet --unit=m5-host-guard-restore --on-active="${min}m" --timer-property=AccuracySec=1s \
    "$BIN" restore
  say "memory cap lifted for $min minutes; it restores itself (or: sudo m5-host-guard restore). GPU and network barriers stay."
}

do_restore() {
  need_root
  validate_settings
  local uid name
  [ -s "$ETC/accounts" ] || die "not installed"
  while read -r uid name; do rm -f "$RUN_DIR/user-$uid.slice.d/$LIFT"; done <"$ETC/accounts"
  systemctl daemon-reload
  while read -r uid name; do
    systemctl is-active --quiet "user-$uid.slice" \
      && systemctl set-property --runtime "user-$uid.slice" MemoryHigh="$MEM_HIGH" MemoryMax="$MEM_MAX" MemorySwapMax=0
  done <"$ETC/accounts"
  [ "${INVOCATION_ID:-}" ] || systemctl stop m5-host-guard-restore.timer >/dev/null 2>&1 || true
  say "memory cap restored ($MEM_MAX)"
}

# ---------- rollback ----------
do_rollback() {
  need_root
  local uid name g
  systemctl disable --now "$UNIT" >/dev/null 2>&1 || true
  nft delete table inet "$TABLE" 2>/dev/null || true
  rm -f "$UNIT_DIR/$UNIT" "$ETC/tailnet.nft"
  if [ -f "$ETC/accounts" ]; then
    while read -r uid name; do
      rm -f "$UNIT_DIR/user-$uid.slice.d/$DROPIN" "$RUN_DIR/user-$uid.slice.d/$LIFT"
      rmdir "$UNIT_DIR/user-$uid.slice.d" 2>/dev/null || true
    done <"$ETC/accounts"
  fi
  systemctl daemon-reload
  if [ -f "$ETC/accounts" ]; then
    while read -r uid name; do
      systemctl is-active --quiet "user-$uid.slice" \
        && systemctl set-property --runtime "user-$uid.slice" MemoryHigh=infinity MemoryMax=infinity MemorySwapMax=infinity
    done <"$ETC/accounts"
  fi
  if [ -f "$ETC/gpu-removed" ]; then
    while read -r name g; do
      [ -n "$name" ] && gpasswd -a "$name" "$g" >/dev/null && say "re-added $name to $g"
    done <"$ETC/gpu-removed"
  fi
  systemctl stop m5-host-guard-restore.timer >/dev/null 2>&1 || true
  rm -f "$ETC/accounts" "$ETC/gpu-removed" "$ETC/settings"
  rmdir "$ETC" 2>/dev/null || true
  rm -f "$BIN"
  say "rolled back: no memory cap, GPU groups restored, tailnet allow-list removed"
}

case $cmd in
  plan) load_settings; do_plan ;;
  apply) load_settings; do_apply ;;
  verify) load_settings; do_verify ;;
  lift) load_settings; do_lift "${2:-120}" ;;
  restore) load_settings; do_restore ;;
  rollback) do_rollback ;;
  render-nft) do_render() { validate_settings; render_nft; }; do_render ;;
  *) die "usage: $0 plan|apply|verify|lift [minutes]|restore|rollback" ;;
esac
