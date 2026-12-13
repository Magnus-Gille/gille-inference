#!/bin/bash
# M5 host guard (INFER-595): no model server outside supervised units may take production down.
#
# Login sessions (any process started over ssh or in a user manager) must not be able to take
# memory, GPU or tailnet ports from supervised production units. This script installs three
# host-level barriers. Run as root from a file of an accepted commit (not piped into bash: apply installs the
# script itself as /usr/local/sbin/m5-host-guard). From the owner's Mac checkout:
#
#   ssh m5 'f=$(mktemp) && cat >"$f" && sudo bash "$f" apply; rc=$?; rm -f "$f"; exit $rc' < deploy/host-guard/install.sh
#
#   sudo bash deploy/host-guard/install.sh plan       # read-only: what apply would change
#   sudo bash deploy/host-guard/install.sh apply      # install, load and verify (idempotent)
#   sudo m5-host-guard verify                         # re-run every check
#   sudo m5-host-guard lift [minutes]                 # maintenance: lift the memory cap, max 240
#                                                     # minutes, then it restores itself
#   sudo m5-host-guard restore                        # end a lift early
#   sudo m5-host-guard rollback                       # remove everything apply installed
#   sudo m5-host-guard gpu-run --deadline-ms "$M5_MAINTENANCE_CHILD_DEADLINE_AT" --unit NAME \
#        [-p KEY=VALUE]... -- CMD [ARGS...]   # GPU envelope, foreground, inside a maintenance window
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
#      Owner-approved evaluation envelopes that need the GPU (formerly `systemd-run --user ...`)
#      run through `sudo m5-host-guard gpu-run`, only as the child of an exclusive maintenance window
#      (`npm run maintenance:run`, which holds the GPU lease and admission fence and exports
#      M5_MAINTENANCE_CHILD_DEADLINE_AT): the unit gets RuntimeMaxSec ending 5 minutes before that
#      deadline and gpu-run refuses without one. The deadline is the window client's own value, not
#      proof of a live lease: the window client is what holds the lease; gpu-run runs in the
#      foreground so the window stays open until the unit is gone. It is a transient system unit as the invoking owner with
#      SupplementaryGroups=render video, outside the login cap, OOMScoreAdjust=1000 (it dies
#      before production), only an allow-list of resource properties, and a journal record.
#      A world-accessible /dev/kfd or renderD* node is narrowed to 0660 root:render (udev rule plus
#      chmod), but only when llama-swap.service runs as root or has the render group.
#   3. Network: an nftables table drops inbound traffic on the tailnet interface except
#      established/related replies, ICMP and an allow-list of TCP ports (default 22 ssh and 8080
#      gateway). A server bound to the tailnet IP outside the gateway is no longer reachable.
#      Container ports published from the tailnet (Docker DNAT) are dropped in a forward chain.
#      Loopback and the LAN are untouched (local health checks reach the gateway via lo); a server
#      on 0.0.0.0 or the LAN IP stays reachable from the LAN, and `tailscale serve` bypasses nft.
#      A check timer re-loads the table every 2 minutes if an nftables reload flushed it.
#
# Not changed on purpose: llama-swap's OOMScoreAdjust=900 (deploy/systemd/llama-swap-memory.conf,
# issue #354). With barriers 1 and 2 a login session can no longer cause a host-wide OOM: its
# memory is killed inside its own slice and it cannot allocate GPU memory.
#
# Per-account caps, not one aggregate cap: user.slice also holds service accounts' user managers
# (gateway code-loop cages, gille-build) whose budgets are their own. Only the owner logs in today.
# A manual `nft -f` that flushes the ruleset removes the table until the 2-minute check re-loads it;
# the include-line approach is not used because the krutrok gate requires its include to be last.
#
# Residual risk (not closed here): the owner account has passwordless sudo, so anything that logs in
# as it can still escape with sudo. The durable fix is that no other project's agent logs in as the
# owner (INFER-596); detection is INFER-594. Members of docker/lxd can start containers outside the
# user slice, and crontab/at jobs run in cron.service/atd.service; plan lists both.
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
DEV=${M5_HOST_GUARD_DEV:-/dev}
UDEV_RULE=$P/etc/udev/rules.d/70-m5-host-guard-gpu.rules
CHECK_UNIT=m5-host-guard-net-check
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
  # Never lock the owner out of ssh: every configured or live ssh port stays allowed. If none can be
  # discovered, SSH_PORT must name it (22 is still kept).
  local found=""
  # Only plan/apply change the allow-list; verify/lift/restore use the recorded one.
  if [ "$cmd" = plan ] || [ "$cmd" = apply ]; then
    found=$(sshd_ports)
    [ -n "$found" ] || [ -n "${SSH_PORT:-}" ] || die "cannot discover the ssh port; set SSH_PORT"
  fi
  for p in 22 ${SSH_PORT:-} $found; do
    [[ $p =~ ^[0-9]{1,5}$ ]] || continue
    [[ " $ALLOW_TCP " == *" $p "* ]] || ALLOW_TCP="$p $ALLOW_TCP"
  done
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
ReloadPropagatedFrom=nftables.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f /etc/m5-host-guard/tailnet.nft
ExecReload=/usr/sbin/nft -f /etc/m5-host-guard/tailnet.nft
ExecStop=-/usr/sbin/nft delete table inet $TABLE

[Install]
WantedBy=multi-user.target
UNIT
}

render_check() {
  cat <<UNIT
[Unit]
Description=INFER-595 m5-host-guard: re-load the tailnet table if something flushed it

[Service]
Type=oneshot
ExecStart=/bin/sh -c '/usr/sbin/nft list table inet $TABLE >/dev/null 2>&1 || { echo "m5-host-guard: table missing, re-loading"; /usr/sbin/nft -f /etc/m5-host-guard/tailnet.nft; }'
UNIT
}

render_check_timer() {
  cat <<'UNIT'
[Unit]
Description=INFER-595 m5-host-guard tailnet table check

[Timer]
OnBootSec=2min
OnUnitActiveSec=2min
AccuracySec=10s

[Install]
WantedBy=timers.target
UNIT
}

# Canonical rule lines of the table, as both the rendered file and `nft list` produce them:
# comments, the delete/declare preamble and dynamic counters dropped, defaults nft adds removed,
# single-element sets unbraced.
normalize_nft() {
  sed -E -e 's/#.*$//' -e 's/^[[:space:]]+//' -e 's/[[:space:]]+$//' \
    -e 's/counter packets [0-9]+ bytes [0-9]+/counter/' -e 's/ burst 5 packets//' \
    -e 's/\{ ([^,{}]+) \}/\1/g' | grep -v -e '^$' -e "^delete table" | grep -vx "table inet $TABLE"
}

# ---------- live state ----------
slice_dir() { echo "$CGROOT/user.slice/user-$1.slice"; }

slice_anon_bytes() {  # $1 uid -> unreclaimable (anon + shmem) bytes, 0 when it has no sessions
  local d f
  d=$(slice_dir "$1"); f="$d/memory.stat"
  [ -d "$d" ] || { echo 0; return 0; }
  [ -r "$f" ] || die "cannot read $f"
  local n
  n=$(awk '$1 == "anon" || $1 == "shmem" {n += $2} END {printf "%.0f\n", n}' "$f")
  [[ $n =~ ^[0-9]+$ ]] || die "unparseable memory.stat in $d"
  echo "$n"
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

gpu_nodes() { local d; for d in "$DEV/kfd" "$DEV"/dri/renderD*; do [ -e "$d" ] && echo "$d"; done; return 0; }

world_accessible() { [[ $(stat -c '%a' "$1") =~ [2367]$ ]]; }

llama_swap_has_render() {  # the production runtime must keep the GPU after nodes are narrowed
  local user groups
  user=$(systemctl show llama-swap.service -p User --value 2>/dev/null || true)
  groups=$(systemctl show llama-swap.service -p SupplementaryGroups --value 2>/dev/null || true)
  [ -n "$(systemctl show llama-swap.service -p Id --value 2>/dev/null || true)" ] || return 1
  [[ " $groups " == *" render "* ]] && return 0
  [ -z "$user" ] || [ "$user" = root ] && return 0
  id -nG "$user" 2>/dev/null | tr ' ' '\n' | grep -qx render
}

sshd_ports() {  # configured and live ssh ports (sshd -T, sshd listeners, ssh.socket)
  {
    sshd -T 2>/dev/null | awk '$1 == "port" {print $2}' || true
    ss -Hltnp 2>/dev/null | awk '/"sshd/ {p = $4; sub(/.*:/, "", p); print p}' || true
    systemctl show ssh.socket -p Listen --value 2>/dev/null | grep -oE ':[0-9]+ ' | tr -d ': ' || true
  } | { grep -E '^[0-9]+$' || true; } | sort -u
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
    echo "  $name ($uid): now $(( anon / 1024 / 1024 )) MiB anon+shmem -> high $MEM_HIGH, max $MEM_MAX"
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
  local dev
  for dev in $(gpu_nodes); do
    echo "  $dev $(stat -c '%a %U:%G' "$dev")"
    if world_accessible "$dev"; then
      if llama_swap_has_render; then echo "  narrow $dev to 0660 root:render (llama-swap has the render group)"
      else echo "  WARNING: $dev is world-accessible and llama-swap's render group is not confirmed; left unchanged"; fi
    fi
  done
  for g in docker lxd incus; do
    members=$(group_members "$g" | paste -sd' ' -)
    [ -z "$members" ] || echo "  NOTE: group $g has members ($members): they can start containers outside the cap"
  done
  local units
  units=$(grep -rlE "^User=($(human_accounts | awk '{print $2}' | paste -sd'|' -))\s*$" "$P/etc/systemd/system" 2>/dev/null | grep -v '\.d/' || true)
  [ -z "$units" ] || { echo "  NOTE: system units running as a human account lose render/video at their next restart unless they set SupplementaryGroups:"; echo "$units" | sed 's/^/    /'; }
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
    if [ "$anon" -gt "$(to_bytes "$MEM_HIGH")" ] && [ "${FORCE:-0}" != 1 ]; then
      rm -f "$ETC/accounts.new"
      die "$name already holds $(( anon / 1024 / 1024 / 1024 )) GiB unreclaimable memory, above MemoryHigh=$MEM_HIGH; the cap would stall or kill it now. Stop it first, or rerun with FORCE=1. Nothing changed."
    fi
  done <"$ETC/accounts.new"
  # Record limits a running slice had before the guard, so rollback can put them back.
  while read -r uid name; do
    grep -q "^$uid " "$ETC/prior" 2>/dev/null && continue
    [ -d "$(slice_dir "$uid")" ] || { echo "$uid max max max" >>"$ETC/prior"; continue; }
    echo "$uid $(cat "$(slice_dir "$uid")/memory.high" 2>/dev/null || echo max) $(cat "$(slice_dir "$uid")/memory.max" 2>/dev/null || echo max) $(cat "$(slice_dir "$uid")/memory.swap.max" 2>/dev/null || echo max)" >>"$ETC/prior"
  done <"$ETC/accounts.new"
  # A capped account that is no longer a human login (deleted, nologin) loses its guard drop-in,
  # so a service account that later reuses the UID does not inherit the cap.
  local f fuid
  for f in "$UNIT_DIR"/user-*.slice.d/$DROPIN; do
    [ -e "$f" ] || continue
    fuid=${f%.slice.d/*}; fuid=${fuid##*/user-}
    if ! grep -q "^$fuid " "$ETC/accounts.new"; then
      rm -f "$f"; rmdir "$(dirname "$f")" 2>/dev/null || true
      restore_prior "$fuid"
      say "removed cap of retired UID $fuid"
    fi
  done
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
  local uid name g dev
  touch "$ETC/gpu-removed"
  while read -r uid name; do
    for g in $GPU_GROUPS; do
      if group_members "$g" | grep -qxF "$name"; then
        # Record first, so rollback re-adds it even if a later step fails.
        grep -qxF "$name $g" "$ETC/gpu-removed" || echo "$name $g" >>"$ETC/gpu-removed"
        gpasswd -d "$name" "$g" >/dev/null || die "gpasswd -d $name $g failed"
        say "removed $name from $g (takes effect at the next login)"
      fi
    done
  done <"$ETC/accounts"
  if llama_swap_has_render; then
    local narrowed=""
    for dev in $(gpu_nodes); do
      world_accessible "$dev" || continue
      echo "$dev $(stat -c '%a %G' "$dev")" >>"$ETC/gpu-modes"
      chgrp render "$dev" && chmod 0660 "$dev" || die "cannot narrow $dev"
      narrowed=1; say "narrowed $dev to 0660 root:render"
    done
    if [ -n "$narrowed" ] || [ -f "$UDEV_RULE" ]; then
      install -d -m 0755 "$(dirname "$UDEV_RULE")"
      printf '%s\n' '# INFER-595 m5-host-guard: GPU compute only for the render group (llama-swap, envelope units).' \
        'KERNEL=="kfd", GROUP="render", MODE="0660"' \
        'SUBSYSTEM=="drm", KERNEL=="renderD*", GROUP="render", MODE="0660"' >"$UDEV_RULE"
      chmod 0644 "$UDEV_RULE"
    fi
  fi
}

apply_net() {
  render_nft >"$ETC/tailnet.nft.new"
  nft -c -f "$ETC/tailnet.nft.new" || die "nft rejected the rules; nothing changed"
  mv -f "$ETC/tailnet.nft.new" "$ETC/tailnet.nft"
  render_unit >"$UNIT_DIR/$UNIT.new"
  chmod 0644 "$UNIT_DIR/$UNIT.new" "$ETC/tailnet.nft"
  mv -f "$UNIT_DIR/$UNIT.new" "$UNIT_DIR/$UNIT"
  systemctl daemon-reload
  render_check >"$UNIT_DIR/$CHECK_UNIT.service"
  render_check_timer >"$UNIT_DIR/$CHECK_UNIT.timer"
  chmod 0644 "$UNIT_DIR/$CHECK_UNIT.service" "$UNIT_DIR/$CHECK_UNIT.timer"
  systemctl daemon-reload
  systemctl enable "$UNIT" "$CHECK_UNIT.timer" >/dev/null 2>&1 || die "systemctl enable failed"
  # An active guard is replaced by one atomic nft transaction (ExecReload); a failed load keeps it.
  if systemctl is-active --quiet "$UNIT"; then
    systemctl reload "$UNIT" || die "re-loading the tailnet table failed; the previous table stays"
  else
    systemctl start "$UNIT" || die "loading the tailnet table failed"
  fi
  systemctl start "$CHECK_UNIT.timer" || die "starting the check timer failed"
}

install_self() {
  local src
  src=$(readlink -f "${BASH_SOURCE[0]:-}")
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

preflight() {  # every check that can fail runs before the first change
  local src c
  src=$(readlink -f "${BASH_SOURCE[0]:-}" 2>/dev/null || true)
  [ -f "$src" ] && grep -q 'INFER-595 m5-host-guard' "$src" \
    || die "run from a file, not piped into bash (apply installs this file as $BIN)"
  for c in nft gpasswd systemctl systemd-run ss ip stat install; do
    command -v "$c" >/dev/null || die "missing command: $c"
  done
  [ -n "$P" ] || [ -f "$CGROOT/cgroup.controllers" ] || die "cgroup v2 is required"
  ip link show "$TAILNET_IF" >/dev/null 2>&1 || die "interface $TAILNET_IF not found; set TAILNET_IF"
  render_nft | nft -c -f - || die "nft rejected the rules; nothing changed"
  human_accounts | grep -q . || die "no human login account found; refusing to guess"
  # A GPU job running in a login session (e.g. an envelope started with systemd-run --user) would
  # be capped or lose the GPU at its next start: wait until it has finished.
  local uid name pid
  while read -r uid name; do
    [ -d "$(slice_dir "$uid")" ] || continue
    while read -r pid; do
      if ls -l "${M5_HOST_GUARD_PROC:-/proc}/$pid/fd" 2>/dev/null | grep -qE -- '-> (/dev/kfd|/dev/dri/renderD)'; then
        [ "${FORCE:-0}" = 1 ] || die "$name has a GPU process (pid $pid) in its login session; apply after it has finished (or FORCE=1). Nothing changed."
      fi
    done < <(cat $(find "$(slice_dir "$uid")" -name cgroup.procs 2>/dev/null) /dev/null 2>/dev/null)
  done < <(human_accounts)
}

do_apply() {
  need_root
  validate_settings
  preflight
  install -d -m 0755 "$ETC"
  do_plan
  say "applying"
  install_self   # first, so `sudo m5-host-guard rollback` exists even if a later step fails
  apply_memory
  apply_gpu
  apply_net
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
      if ! systemctl is-active --quiet m5-host-guard-restore.timer; then
        echo "FAIL: cap lifted but no restore timer is pending"; fail=1
      fi
    elif [ -d "$(slice_dir "$uid")" ]; then
      want=$(to_bytes "$MEM_MAX")
      got=$(cat "$(slice_dir "$uid")/memory.max" 2>/dev/null || echo missing)
      if [ "$got" != "$want" ]; then echo "FAIL: user-$uid.slice memory.max is $got, want $want"; fail=1; fi
      got=$(cat "$(slice_dir "$uid")/memory.high" 2>/dev/null || echo missing)
      if [ "$got" != "$(to_bytes "$MEM_HIGH")" ]; then echo "FAIL: user-$uid.slice memory.high is $got"; fail=1; fi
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
  # The live chains must equal the expected ones rule for rule (counters are dynamic and ignored).
  if [ "$(nft list table inet "$TABLE" 2>/dev/null | normalize_nft)" != "$(render_nft | normalize_nft)" ]; then
    echo "FAIL: live table inet $TABLE differs from $ETC/tailnet.nft"; fail=1
  fi
  local gids n=0 pid pending="" lu
  gids=" $(awk -F: '$1 == "render" || $1 == "video" {printf "%s ", $3}' "$GROUPDB")"
  while read -r lu _; do
    [ -d "$(slice_dir "$lu")" ] || continue
    while read -r pid; do
      [ -n "$pid" ] || continue
      awk -v gids="$gids" '/^(Gid|Groups):/ {for (i = 2; i <= NF; i++) if (index(gids, " " $i " ")) f = 1} END {exit !f}' \
        "${M5_HOST_GUARD_PROC:-/proc}/$pid/status" 2>/dev/null && n=$((n + 1))
    done < <(cat $(find "$(slice_dir "$lu")" -name cgroup.procs 2>/dev/null) /dev/null 2>/dev/null)
  done <"$ETC/accounts"
  [ "$n" = 0 ] || pending+="$n login processes still carry a GPU group (log out, restart tmux); "
  for d in $(gpu_nodes); do
    if world_accessible "$d"; then
      if [ -f "$UDEV_RULE" ]; then echo "FAIL: $d is world-accessible again"; fail=1
      else pending+="$d is world-accessible and llama-swap's render group is not confirmed; "; fi
    fi
  done
  [ "$fail" = 0 ] || die "verification failed"
  if [ -n "$pending" ]; then
    say "memory caps and tailnet allow-list in force; GPU barrier INCOMPLETE: $pending"
    exit 3
  fi
  say "verified: memory caps, GPU barrier and tailnet allow-list in force"
}

# ---------- lift / restore ----------
do_lift() {
  need_root
  local min=${1:-120} uid name
  [[ $min =~ ^[0-9]+$ ]] && [ "$min" -ge 1 ] && [ "$min" -le 240 ] || die "minutes must be 1..240"
  [ -s "$ETC/accounts" ] && [ -x "$BIN" ] || die "not installed (run apply first)"
  ! ls "$RUN_DIR"/user-*.slice.d/$LIFT >/dev/null 2>&1 || die "a lift is already active; run restore first"
  # Arm the automatic restore before anything is lifted; no timer, no lift.
  systemctl stop m5-host-guard-restore.timer >/dev/null 2>&1 || true
  systemctl reset-failed m5-host-guard-restore.service m5-host-guard-restore.timer >/dev/null 2>&1 || true
  if ! systemd-run --quiet --unit=m5-host-guard-restore --on-active="${min}m" --timer-property=AccuracySec=1s \
    "$BIN" restore; then
    die "could not arm the automatic restore timer; the cap stays in force"
  fi
  while read -r uid name; do
    install -d -m 0755 "$RUN_DIR/user-$uid.slice.d"
    render_lift >"$RUN_DIR/user-$uid.slice.d/$LIFT"
  done <"$ETC/accounts"
  systemctl daemon-reload
  while read -r uid name; do
    systemctl is-active --quiet "user-$uid.slice" \
      && systemctl set-property --runtime "user-$uid.slice" MemoryHigh=infinity MemoryMax=infinity MemorySwapMax=infinity
  done <"$ETC/accounts"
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

prior_value() { [[ $1 =~ ^[0-9]+$ ]] && echo "$1" || echo infinity; }

restore_prior() {  # $1 uid: put back the limits a running slice had before the guard
  local hi mx sw
  systemctl is-active --quiet "user-$1.slice" || return 0
  read -r _ hi mx sw < <(grep "^$1 " "$ETC/prior" 2>/dev/null || echo "$1 max max max")
  systemctl set-property --runtime "user-$1.slice" MemoryHigh="$(prior_value "$hi")" \
    MemoryMax="$(prior_value "$mx")" MemorySwapMax="$(prior_value "$sw")"
}

# ---------- gpu-run ----------
GPU_RUN_PROPS='MemoryHigh|MemoryMax|MemorySwapMax|CPUWeight|CPUQuota|IOWeight|Nice'

do_gpu_run() {
  need_root
  local unit="" deadline="" props=() name home gid now left
  while [ $# -gt 0 ]; do
    case $1 in
      --unit) unit=${2:-}; shift 2 ;;
      --deadline-ms) deadline=${2:-}; shift 2 ;;
      -p)
        [[ ${2:-} =~ ^($GPU_RUN_PROPS)=[A-Za-z0-9.%]+$ ]] || die "property not allowed: ${2:-} (allowed: ${GPU_RUN_PROPS//|/, })"
        props+=(-p "$2"); shift 2 ;;
      --) shift; break ;;
      *) die "usage: m5-host-guard gpu-run --deadline-ms MS --unit NAME [-p KEY=VALUE]... -- CMD [ARGS...]" ;;
    esac
  done
  [ $# -gt 0 ] || die "no command given"
  [[ $deadline =~ ^[0-9]{13}$ ]] || die "gpu-run runs only inside an exclusive maintenance window: pass --deadline-ms \"\$M5_MAINTENANCE_CHILD_DEADLINE_AT\""
  now=$(date +%s)
  left=$(( deadline / 1000 - now - 300 ))
  [ "$left" -ge 60 ] || die "the maintenance window ends too soon (less than 6 minutes left)"
  [[ $unit =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]] || die "--unit must match ^[a-z0-9][a-z0-9-]{0,62}$"
  [[ ${SUDO_UID:-} =~ ^[0-9]+$ ]] || die "run through sudo as the owner account"
  [ -s "$ETC/accounts" ] && name=$(awk -v u="$SUDO_UID" '$1 == u {print $2}' "$ETC/accounts")
  [ -n "${name:-}" ] || die "UID $SUDO_UID is not a guarded human account"
  gid=$(passwd_db | awk -F: -v u="$SUDO_UID" '$3 == u {print $4; exit}')
  home=$(passwd_db | awk -F: -v u="$SUDO_UID" '$3 == u {print $6; exit}')
  [[ $gid =~ ^[0-9]+$ ]] && [ -d "$home" ] || [ -n "$P" ] || die "cannot resolve $name's group or home"
  # Unit, account, launcher and limit only: arguments can carry prompts and stay out of the journal.
  logger -t m5-host-guard "gpu-run unit=$unit user=$name launcher=${1##*/} runtime_max=${left}s" 2>/dev/null || true
  # Foreground only: the maintenance-window child waits for the unit, so the window (GPU lease and
  # admission fence) is held until the unit has stopped. Type=exec makes RuntimeMaxSec apply and
  # TimeoutStopSec bounds the stop well inside the 5-minute margin.
  exec systemd-run --quiet --collect --wait --pipe --unit="$unit" --slice=system.slice \
    --uid="$SUDO_UID" --gid="$gid" -p SupplementaryGroups="render video" \
    -p WorkingDirectory="$home" -p OOMScoreAdjust=1000 -p NoNewPrivileges=yes \
    -p MemoryMax=32G -p MemorySwapMax=0 ${props[@]+"${props[@]}"} \
    -p Type=exec -p RuntimeMaxSec="$left" -p TimeoutStopSec=60s -p KillMode=control-group -- "$@"
}

# ---------- rollback ----------
do_rollback() {
  need_root
  local uid name g
  local f d mode grp gpufail=0
  systemctl disable --now "$CHECK_UNIT.timer" >/dev/null 2>&1 || true
  systemctl disable --now "$UNIT" >/dev/null 2>&1 || true
  nft delete table inet "$TABLE" 2>/dev/null || true
  rm -f "$UNIT_DIR/$UNIT" "$UNIT_DIR/$CHECK_UNIT.service" "$UNIT_DIR/$CHECK_UNIT.timer" "$ETC/tailnet.nft"
  for f in "$UNIT_DIR"/user-*.slice.d/$DROPIN "$RUN_DIR"/user-*.slice.d/$LIFT; do
    [ -e "$f" ] || continue
    rm -f "$f"; rmdir "$(dirname "$f")" 2>/dev/null || true
  done
  rm -f "$UDEV_RULE"
  if [ -f "$ETC/gpu-modes" ]; then
    while read -r d mode grp; do
      [ -e "$d" ] || continue
      if chgrp "$grp" "$d" && chmod "$mode" "$d"; then say "restored $d to $mode $grp"
      else echo "FAIL: could not restore $d to $mode $grp" >&2; gpufail=1; fi
    done <"$ETC/gpu-modes"
  fi
  systemctl daemon-reload
  for f in "$ETC/accounts" "$ETC/accounts.new"; do
    [ -f "$f" ] || continue
    while read -r uid name; do restore_prior "$uid"; done <"$f"
  done
  local rbfail=$gpufail
  if [ -f "$ETC/gpu-removed" ]; then
    while read -r name g; do
      [ -n "$name" ] || continue
      if ! passwd_db | awk -F: -v n="$name" '$1 == n {f = 1} END {exit !f}'; then
        say "account $name no longer exists; not re-added to $g"
      elif gpasswd -a "$name" "$g" >/dev/null; then
        say "re-added $name to $g"
      else
        echo "FAIL: could not re-add $name to $g" >&2; rbfail=1
      fi
    done <"$ETC/gpu-removed"
  fi
  [ "$rbfail" = 0 ] || die "rollback incomplete: group membership or device permissions not restored; records kept in $ETC, rerun rollback"
  systemctl stop m5-host-guard-restore.timer >/dev/null 2>&1 || true
  rm -f "$ETC/accounts" "$ETC/accounts.new" "$ETC/gpu-removed" "$ETC/gpu-modes" "$ETC/settings" "$ETC/prior"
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
  gpu-run) load_settings; shift; do_gpu_run "$@" ;;
  render-nft) do_render() { validate_settings; render_nft; }; do_render ;;
  *) die "usage: $0 plan|apply|verify|lift [minutes]|restore|rollback|gpu-run" ;;
esac
