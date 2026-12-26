#!/bin/bash
# M5 host guard (INFER-595): no model server outside supervised units may take production down.
#
# Login sessions (any process started over ssh or in a user manager) must not be able to take
# memory, GPU or tailnet ports from supervised production units. This script installs three
# host-level barriers. Run as root from a file of an accepted commit (not piped into bash: apply installs the
# script itself as /usr/local/sbin/m5-host-guard). From the owner's Mac checkout, with SHA the
# approved merge commit (bytes come from that commit, never from the working tree):
#
#   f=$(mktemp) && git fetch origin && [[ $SHA =~ ^[0-9a-f]{40}$ ]] \
#     && git merge-base --is-ancestor "$SHA" origin/main && git show "$SHA:deploy/host-guard/install.sh" >"$f" \
#     && ssh m5 't=$(mktemp) && cat >"$t" && sudo bash "$t" apply; rc=$?; rm -f "$t"; exit $rc' <"$f"; rc=$?; rm -f "$f"; (exit $rc)
#
#   sudo bash deploy/host-guard/install.sh plan       # read-only: what apply would change
#   sudo bash deploy/host-guard/install.sh apply      # install, load and verify (idempotent)
#   sudo m5-host-guard verify                         # re-run every check
#   sudo m5-host-guard lift [minutes]                 # maintenance: lift the memory cap, max 230
#                                                     # minutes, then it restores itself
#   sudo m5-host-guard restore                        # end a lift early
#   sudo m5-host-guard rollback                       # remove everything apply installed
#
# Barriers:
#   1. Memory: each human login account (UID_MIN..59999 with a login shell) gets a cap on its
#      user-UID.slice: MemoryHigh (reclaim/throttle), MemoryMax (the kernel kills inside the slice,
#      never a production model), MemorySwapMax=0 (no swap thrash) and SocketBindDeny for the
#      gateway (8080) and model-backend (8091) ports. Supervised units live in
#      system.slice or their own slices and are not affected: llama-swap, home-gateway,
#      claude-rc*, krutrok render, op tool and envelope units (systemd-run as root), and service
#      accounts below UID_MIN (gille-gateway's and gille-build's user managers).
#   2. GPU: GPU memory on this unified-memory host is charged to no cgroup, so a memory cap cannot
#      contain an -ngl server. Human accounts are removed from the render and video groups;
#      llama-swap and envelope units get the GPU through their own SupplementaryGroups and
#      DeviceAllow. Applies to new logins; existing sessions keep the groups until they end.
#      Owner-approved GPU evaluation envelopes that launch their model with `systemd-run --user`
#      lose the GPU after apply; `npm run maintenance:gpu` (INFER-599) starts them as a system
#      unit bound to the verified maintenance window. It is not part of this script.
#      A /dev/kfd or /dev/dri/renderD* node with any "other" permission bit is narrowed to 0660,
#      group render (owner unchanged; udev rule plus chmod), but only when llama-swap.service runs
#      as root or has the render group. Display nodes (/dev/dri/card*) are only reported.
#   3. Network: an nftables table drops inbound traffic on the tailnet interface except
#      established/related replies, ICMP and an allow-list of TCP ports (default 22 ssh and 8080
#      gateway). A server bound to the tailnet IP outside the gateway is no longer reachable.
#      Container ports published from the tailnet (Docker DNAT) are dropped in a forward chain.
#      Loopback and the LAN are untouched (local health checks reach the gateway via lo); a server
#      on 0.0.0.0 or the LAN IP stays reachable from the LAN, and `tailscale serve` bypasses nft.
#      A drop-in for nftables.service re-loads the table in the same start/reload job that ran
#      `flush ruleset`; a check timer re-loads it every 2 minutes if anything else flushed it.
#
# Not changed on purpose: llama-swap's OOMScoreAdjust=900 (deploy/systemd/llama-swap-memory.conf,
# issue #354). With barriers 1 and 2 a login session can no longer cause a host-wide OOM: its
# memory is killed inside its own slice and it cannot allocate GPU memory.
#
# Per-account caps, not one aggregate cap: user.slice also holds service accounts' user managers
# (gateway code-loop cages, gille-build) whose budgets are their own. Only the owner logs in today.
# A manual `nft -f` that flushes the ruleset removes the table until the 2-minute check re-loads it;
# `/etc/nftables.conf` also includes `/etc/m5-host-guard/tailnet.nft` immediately before any
# krutrok include (keeping the krutrok include last as its gate requires).
#
# Residual risk (not closed here): the owner account has passwordless sudo, so anything that logs in
# as it can still escape with sudo. The durable fix is that no other project's agent logs in as the
# owner (INFER-596); detection is INFER-594. Members of docker/lxd can start containers outside the
# user slice, and crontab/at jobs run in cron.service/atd.service; plan lists both.
#
# Settings (environment): MEM_HIGH (default 12G), MEM_MAX (16G), ALLOW_TCP (space-separated ports,
# default "22 8080"; 22 is always kept; pre-upgrade settings files without ALLOW_TCP_EXPLICIT seed it
# from ALLOW_TCP until one apply runs with ALLOW_TCP set), ALLOW_UDP (default empty), TAILNET_IF (tailscale0).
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
# INFER-604: a lift also holds the M5 job queue (running jobs continue, nothing new starts).
JOBD_SOCK=${M5_HOST_GUARD_JOBD_SOCK:-$P/run/m5-jobs/sock/jobd.sock}
JOBD_UNIT_FILE=${M5_HOST_GUARD_JOBD_UNIT:-$P/etc/systemd/system/m5-jobd.service}
LIFT_HOLD=$P/run/m5-host-guard-lift.hold
# While this marker exists m5-jobd starts no job (it reads it itself), so a lift whose restore
# keeps failing never lets jobs start on an uncapped host, whatever happens to the holds.
LIFT_MARKER=${M5_HOST_GUARD_LIFT_MARKER:-$P/run/m5-host-guard-lift.active}
# m5-jobd caps a hold at its max_hold_hours (4 h in the shipped policy); a lift asks for its own
# length plus 10 minutes, so the longest lift stays below that.
LIFT_MAX_MIN=230
# Which settings came from the environment (they win over the values recorded at apply).
ENV_MEM_HIGH=${MEM_HIGH:+1} ENV_MEM_MAX=${MEM_MAX:+1} ENV_ALLOW_TCP=${ALLOW_TCP:+1}
ENV_ALLOW_UDP=${ALLOW_UDP+1} ENV_TAILNET_IF=${TAILNET_IF:+1}
MEM_HIGH=${MEM_HIGH:-12G}
MEM_MAX=${MEM_MAX:-16G}
ALLOW_TCP=${ALLOW_TCP:-22 8080}
ALLOW_TCP_EXPLICIT=$ALLOW_TCP
ALLOW_UDP=${ALLOW_UDP:-}
TAILNET_IF=${TAILNET_IF:-tailscale0}
GPU_GROUPS="render video"
PRIVILEGED_ESCAPE_GROUPS="lxd docker libvirt disk incus"
DEV=${M5_HOST_GUARD_DEV:-/dev}
UDEV_RULE=$P/etc/udev/rules.d/99-m5-host-guard-gpu.rules
BOOT_ID_FILE=${M5_HOST_GUARD_BOOT_ID:-/proc/sys/kernel/random/boot_id}
CHECK_UNIT=m5-host-guard-net-check
SERVE_STATE=${M5_HOST_GUARD_SERVE_STATE:-$P/run/m5-host-guard/tailscale-serve.json}
NFT_DROPIN=$UNIT_DIR/nftables.service.d/90-m5-host-guard.conf
NFTCONF=$P/etc/nftables.conf
cmd=${1:-plan}

die() { echo "ABORT: $*" >&2; exit 1; }
say() { echo "m5-host-guard: $*"; }
warn() { echo "m5-host-guard: WARNING: $*" >&2; }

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
    found=$(sshd_ports | tr '\n' ' ')
    [ -z "${SSH_PORT:-}" ] || { [[ $SSH_PORT =~ ^[0-9]{1,5}$ ]] && [ "$SSH_PORT" -ge 1 ] && [ "$SSH_PORT" -le 65535 ]; } \
      || die "SSH_PORT must be one port in 1..65535"
    [ -n "$found" ] || [ -n "${SSH_PORT:-}" ] || die "cannot discover the ssh port; set SSH_PORT"
    # Cross-check: every port a running sshd listens on must be accounted for by the trusted
    # configuration or SSH_PORT, else new ssh connections on it would be dropped. A socket counts
    # when any holder is a process named exactly "sshd", and only on a non-loopback address: a
    # loopback listener is never reachable over the tailnet, and OpenSSH 9.8+ "sshd-session"
    # sockets are clients' port forwards, not ssh ports (INFER-616). Older OpenSSH names the
    # session child "sshd" too, so a non-loopback forward there still aborts (fails safe).
    local live
    for live in $(ss -Hltnp 2>/dev/null | awk '$0 ~ /[(,]\("sshd",/ {a = $4; p = a; sub(/.*:/, "", p); sub(/:[^:]*$/, "", a)
        sub(/%[^%]*$/, "", a)
        if (a ~ /^127\./ || a == "[::1]" || a == "::1" || a ~ /^\[::ffff:127\./) next; print p}' | sort -u); do
      [[ " $found ${SSH_PORT:-} 22 " == *" $live "* ]] \
        || die "sshd listens on port $live, which its configuration does not show; set SSH_PORT=$live after checking. Nothing changed."
    done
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
    $3 >= min && $3 < 60000 && $7 !~ /(nologin|false)$/ { print $3, $1 }' | sort -n -u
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
# The gateway and model-backend ports belong to supervised units: a login process may not bind
# them, even while the service restarts.
SocketBindDeny=tcp:8080
SocketBindDeny=tcp:8091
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
# An nftables restart flushes the whole ruleset; PartOf restarts this unit with it. A reload is
# covered inside nftables.service's own job by the drop-in (render_nft_dropin).
PartOf=nftables.service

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

# nftables.service's reload/start runs `flush ruleset`. Appending our load to the same job closes
# the gap a separate propagated reload job leaves (the check timer stays as a backstop).
render_nft_dropin() {
  cat <<'UNIT'
# INFER-595 m5-host-guard: re-load the tailnet table in the same job that flushed it.
[Service]
ExecStartPost=-/usr/sbin/nft -f /etc/m5-host-guard/tailnet.nft
# No "-": a failed reload is reported to the caller (the service keeps running).
ExecReload=/usr/sbin/nft -f /etc/m5-host-guard/tailnet.nft
UNIT
}

render_check() {
  cat <<UNIT
[Unit]
Description=INFER-595 m5-host-guard: re-load the tailnet table if something flushed it

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/m5-host-guard check-net
UNIT
}

render_check_timer() {
  cat <<'UNIT'
[Unit]
Description=INFER-595 m5-host-guard tailnet table check

[Timer]
# Calendar-based: keeps firing even after a failed run (OnUnitActiveSec would stall).
OnCalendar=*:0/2
Persistent=false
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

slice_pids() {  # $1 uid -> every pid in the login slice; exits non-zero if a live cgroup is unreadable
  # Call as pids=$(slice_pids UID): a failure then stops the caller under set -e (never from <(...)).
  local f list
  list=$(mktemp)
  if ! find "$(slice_dir "$1")" -name cgroup.procs -print0 >"$list"; then
    rm -f "$list"; die "cannot walk $(slice_dir "$1"); GPU process check incomplete"
  fi
  while IFS= read -r -d '' f; do
    if ! cat -- "$f" 2>/dev/null; then
      [ ! -e "$f" ] || { rm -f "$list"; die "cannot read $f; GPU process check incomplete"; }   # vanished is fine
    fi
  done <"$list"
  rm -f "$list"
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

# Ports served by tailscaled's netstack (INFER-630): these bypass nftables entirely.
# Prints "<port> <mode>" lines sorted by port, where <mode> is e.g. "https", "http", "tcp",
# with ",funnel" appended if AllowFunnel is true for that port.
# Returns 0 if parsed (possibly empty); returns 2 if tailscale is absent; returns 1 if tailscale
# failed, timed out, or emitted invalid JSON so callers can warn instead of silently ignoring it.
tailscale_serve_ports() {
  local ts_bin raw
  ts_bin=${M5_HOST_GUARD_TAILSCALE:-}
  if [ -n "$ts_bin" ]; then
    [ -x "$ts_bin" ] || return 2
  else
    ts_bin=$(command -v tailscale 2>/dev/null || true)
    [ -n "$ts_bin" ] || return 2
  fi
  if ! raw=$(timeout 10 "$ts_bin" serve status --json 2>/dev/null); then
    return 1
  fi
  [ -n "$(printf '%s' "$raw" | tr -d '[:space:]')" ] || return 0
  python3 -I -c '
import json, re, sys

try:
    data = json.load(sys.stdin)
except Exception:
    sys.exit(1)
if not isinstance(data, dict):
    sys.exit(1)

ports = {}
def add(port_s, mode):
    p = str(port_s).strip()
    if re.fullmatch(r"[0-9]{1,5}", p) and 1 <= int(p) <= 65535:
        ports.setdefault(int(p), set()).add(mode)

tcp = data.get("TCP") or {}
if isinstance(tcp, dict):
    for p, cfg in tcp.items():
        if isinstance(cfg, dict):
            if cfg.get("HTTPS"):
                add(p, "https")
            elif cfg.get("HTTP"):
                add(p, "http")
            elif cfg.get("TLS"):
                add(p, "tls")
            elif cfg.get("TCPForward"):
                add(p, "tcp")
            else:
                add(p, "serve")
        else:
            add(p, "serve")

web = data.get("Web") or {}
if isinstance(web, dict):
    for hp in web.keys():
        if isinstance(hp, str) and ":" in hp:
            add(hp.rsplit(":", 1)[1], "https")

funnel = data.get("AllowFunnel") or {}
if isinstance(funnel, dict):
    for hp, enabled in funnel.items():
        if enabled and isinstance(hp, str) and ":" in hp:
            add(hp.rsplit(":", 1)[1], "funnel")

for p in sorted(ports):
    modes = sorted(ports[p])
    print(f"{p} {chr(44).join(modes)}")
' <<<"$raw"
}

# Publish a content-blind snapshot of tailscale serve/funnel ports for m5-observe (INFER-630 step 3),
# so the confined AppArmor collector never needs the tailscaled socket or /var/lib/tailscale.
# Stores only port numbers, mode tokens, timestamp, and status — zero hostnames, IPs, or backends.
write_tailscale_serve_state() {  # $1 = ok|error|absent, $2 = raw "<port> <modes>" lines
  local st=$1 raw=$2 sdir
  sdir=$(dirname "$SERVE_STATE")
  install -d -m 0755 "$sdir" || return 0
  python3 -I -c '
import json, os, sys, time

target, status = sys.argv[1], sys.argv[2]
ports = []
if status == "ok":
    for line in sys.stdin.read().splitlines():
        parts = line.strip().split()
        if len(parts) == 2 and parts[0].isdigit():
            p = int(parts[0])
            modes = sorted(set(m for m in parts[1].split(",") if m in ("https", "http", "tls", "tcp", "serve", "funnel")))
            if 1 <= p <= 65535 and modes:
                ports.append({"port": p, "modes": modes})
doc = {
    "schema": "m5-host-guard-tailscale-serve/v1",
    "generated_at": int(time.time()),
    "status": status,
    "ports": ports,
}
tmp = f"{target}.tmp.{os.getpid()}"
try:
    os.unlink(tmp)
except FileNotFoundError:
    pass
fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644)
with os.fdopen(fd, "w", encoding="utf-8") as f:
    json.dump(doc, f, sort_keys=True)
    f.write("\n")
os.chmod(tmp, 0o644)
os.replace(tmp, target)
' "$SERVE_STATE" "$st" <<<"$raw"
}

gpu_nodes() { local d; for d in "$DEV/kfd" "$DEV"/dri/renderD* "$DEV"/dri/card*; do [ -e "$d" ] && echo "$d"; done; return 0; }
is_compute_node() { case $1 in */kfd|*/renderD*) return 0 ;; esac; return 1; }   # card* (display) is only reported

world_accessible() { [[ $(stat -c '%a' "$1") =~ [1-7]$ ]]; }   # any "other" bit

llama_swap_has_render() {  # the production runtime must keep the GPU after nodes are narrowed
  config_has_render && live_has_render
}

live_has_render() {  # the running service process, not just its configuration for future starts
  local pid rgid
  pid=$(systemctl show llama-swap.service -p MainPID --value 2>/dev/null || true)
  [[ $pid =~ ^[1-9][0-9]*$ ]] || return 1
  rgid=$(awk -F: '$1 == "render" {print $3}' "$GROUPDB")
  [ -n "$rgid" ] || return 1
  awk -v g="$rgid" '/^Uid:/ && $2 == 0 {f = 1} /^(Gid|Groups):/ {for (i = 2; i <= NF; i++) if ($i == g) f = 1} END {exit !f}' \
    "${M5_HOST_GUARD_PROC:-/proc}/$pid/status" 2>/dev/null
}

config_has_render() {
  local user groups
  user=$(systemctl show llama-swap.service -p User --value 2>/dev/null || true)
  groups=$(systemctl show llama-swap.service -p SupplementaryGroups --value 2>/dev/null || true)
  [ "$(systemctl show llama-swap.service -p LoadState --value 2>/dev/null || true)" = loaded ] || return 1
  [[ " $groups " == *" render "* ]] && return 0
  [ "$(systemctl show llama-swap.service -p Group --value 2>/dev/null || true)" = render ] && return 0
  [ -z "$user" ] || [ "$user" = root ] && return 0
  id -nG "$user" 2>/dev/null | tr ' ' '\n' | grep -qx render
}

sshd_ports() {  # ssh ports from trusted configuration: sshd -T and the ssh.socket unit
  {
    # Port lines and the port of every ListenAddress (keys are lower case in sshd -T output).
    sshd -T 2>/dev/null | awk 'tolower($1) == "port" {print $2}
      tolower($1) == "listenaddress" {a = $2; if (a ~ /:[0-9]+$/) {sub(/.*:/, "", a); print a}}' || true
    systemctl show ssh.socket -p Listen --value 2>/dev/null | grep -oE ':[0-9]+ ' | tr -d ': ' || true
  } | { grep -E '^[0-9]+$' || true; } | sort -u
}

primary_gpu_accounts() {  # human accounts whose primary group is render or video
  local gids
  gids=" $(awk -F: '$1 == "render" || $1 == "video" {printf "%s ", $3}' "$GROUPDB")"
  passwd_db | awk -F: -v gids="$gids" -v min="$(uid_min)" '
    $3 >= min && $3 < 60000 && $7 !~ /(nologin|false)$/ && index(gids, " " $4 " ") { printf "%s ", $1 }'
}

# Human accounts holding root-equivalent container/VM/raw-disk groups (INFER-632).
privileged_human_groups() {  # prints "account group" lines (supplementary or primary GID)
  local uid name g gid pgid
  while read -r uid name; do
    [ -n "$uid" ] || continue
    pgid=$(passwd_db | awk -F: -v u="$name" '$1 == u && !found {print $4; found=1}')
    for g in $PRIVILEGED_ESCAPE_GROUPS; do
      gid=$(awk -F: -v grp="$g" '$1 == grp && !found {print $3; found=1}' "$GROUPDB")
      if { [ -n "$gid" ] && [ "$pgid" = "$gid" ]; } || group_members "$g" | grep -qxF "$name"; then
        printf '%s %s\n' "$name" "$g"
      fi
    done
  done < <(human_accounts)
}

warn_privileged_human_groups() {
  local name g
  while read -r name g; do
    [ -n "$name" ] || continue
    warn "human account $name is in privileged group $g (root-equivalent escape from host-guard caps)"
  done < <(privileged_human_groups)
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
      if ! is_compute_node "$dev"; then echo "  NOTE: display node $dev is world-accessible; left unchanged (not a compute node)"
      elif llama_swap_has_render; then echo "  narrow $dev to mode 0660, group render (llama-swap has the render group)"
      else echo "  WARNING: $dev is world-accessible and llama-swap's render group is not confirmed; left unchanged"; fi
    fi
  done
  warn_privileged_human_groups
  local human_names
  human_names=$(human_accounts | awk '{print $2}')
  for g in docker lxd incus; do
    members=$(group_members "$g" | { if [ -n "$human_names" ]; then grep -vxF -f <(printf '%s\n' "$human_names") || true; else cat; fi; } | paste -sd' ' -)
    [ -z "$members" ] || echo "  NOTE: group $g has non-human members ($members): they can start containers outside the cap"
  done
  local units
  units=$(grep -rlE "^User=($(human_accounts | awk '{print $2}' | paste -sd'|' -))\s*$" "$P/etc/systemd/system" 2>/dev/null | grep -v '\.d/' || true)
  [ -z "$units" ] || { echo "  NOTE: system units running as a human account lose render/video at their next restart unless they set SupplementaryGroups:"; echo "$units" | sed 's/^/    /'; }
  local serve_raw="" serve_rc=0 serve_ok=1 serve_ports=""
  serve_raw=$(tailscale_serve_ports) || serve_rc=$?
  if [ "$serve_rc" = 1 ]; then
    serve_ok=0
    warn "could not read tailscale serve status --json"
  elif [ "$serve_rc" = 0 ] && [ -n "$serve_raw" ]; then
    serve_ports=" $(printf '%s\n' "$serve_raw" | awk '{print $1}' | paste -sd' ' -) "
  fi
  say "tailnet listeners ($(tailnet_addrs | paste -sd' ' -)):"
  local proto port addr pname
  while read -r proto port addr pname; do
    [ -n "$proto" ] || continue
    if [ "$proto" = tcp ] && [[ "$serve_ports" == *" $port "* ]]; then
      echo "  SERVE  $proto $port $addr $pname (served by tailscaled (nft does not apply))"
    elif port_allowed "$proto" "$port"; then echo "  keep   $proto $port $addr $pname"
    else echo "  BLOCK  $proto $port $addr $pname"; fi
  done < <(tailnet_listeners)
  if [ "$serve_ok" = 1 ] && [ -n "$serve_raw" ]; then
    say "tailscale serve ports (served by tailscaled (nft does not apply)):"
    local sport smode
    while read -r sport smode; do
      [ -n "$sport" ] || continue
      if [[ ",$smode," == *",funnel,"* ]]; then
        echo "  FUNNEL tcp $sport ($smode) -- public internet exposure!"
      elif port_allowed tcp "$sport"; then
        echo "  SERVE  tcp $sport ($smode) -- in allow-list"
      else
        echo "  SERVE  tcp $sport ($smode) -- WARNING: outside ALLOW_TCP allow-list"
      fi
    done <<<"$serve_raw"
  fi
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
  # Record limits a running slice had before the guard, so rollback can put them back.
  while read -r uid name; do
    grep -q "^$uid " "$ETC/prior" 2>/dev/null && continue
    local ctl=$P/run/systemd/system.control/user-$uid.slice.d bdir=$ETC/prior-runtime/$uid k
    if [ ! -e "$bdir/.recorded" ]; then
      install -d -m 0700 "$bdir"
      for k in MemoryHigh MemoryMax MemorySwapMax; do
        if [ -e "$ctl/50-$k.conf" ] || [ -L "$ctl/50-$k.conf" ]; then
          cp -a "$ctl/50-$k.conf" "$bdir/50-$k.conf"
        fi
      done
      cat "$BOOT_ID_FILE" 2>/dev/null >"$bdir/.recorded" || : >"$bdir/.recorded"
    fi
    if [ ! -d "$(slice_dir "$uid")" ]; then
      local rhi=max rmx=max rsw=max rv
      for k in MemoryHigh MemoryMax MemorySwapMax; do
        if [ -f "$ctl/50-$k.conf" ]; then
          rv=$(sed -n "s/^$k=//p" "$ctl/50-$k.conf" | tail -n 1)
          [ -n "$rv" ] && [ "$rv" != infinity ] || rv=max
        else
          rv=max
        fi
        case $k in MemoryHigh) rhi=$rv ;; MemoryMax) rmx=$rv ;; MemorySwapMax) rsw=$rv ;; esac
      done
      echo "$uid $rhi $rmx $rsw" >>"$ETC/prior"
      continue
    fi
    echo "$uid $(cat "$(slice_dir "$uid")/memory.high" 2>/dev/null || echo max) $(cat "$(slice_dir "$uid")/memory.max" 2>/dev/null || echo max) $(cat "$(slice_dir "$uid")/memory.swap.max" 2>/dev/null || echo max)" >>"$ETC/prior"
  done <"$ETC/accounts.new"
  # A capped account that is no longer a human login (deleted, nologin) loses its guard drop-in,
  # so a service account that later reuses the UID does not inherit the cap.
  local f fuid
  for f in "$UNIT_DIR"/user-*.slice.d/$DROPIN; do
    [ -e "$f" ] || continue
    fuid=${f%.slice.d/*}; fuid=${fuid##*/user-}
    if ! grep -q "^$fuid " "$ETC/accounts.new"; then
      rm -f "$f" "$RUN_DIR/user-$fuid.slice.d/$LIFT"; rmdir "$(dirname "$f")" "$RUN_DIR/user-$fuid.slice.d" 2>/dev/null || true
      restore_prior "$fuid"
      rm -rf "$ETC/prior-runtime/$fuid"
      if [ -f "$ETC/prior" ]; then
        grep -v "^$fuid " "$ETC/prior" >"$ETC/prior.new" || true
        mv -f "$ETC/prior.new" "$ETC/prior"
      fi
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
        grep -q "^$name $g " "$ETC/gpu-removed" || echo "$name $g $uid" >>"$ETC/gpu-removed"
        gpasswd -d "$name" "$g" >/dev/null || die "gpasswd -d $name $g failed"
        say "removed $name from $g (takes effect at the next login)"
      fi
    done
  done <"$ETC/accounts"
  if llama_swap_has_render; then
    for dev in $(gpu_nodes); do
      is_compute_node "$dev" && world_accessible "$dev" || continue
      grep -q "^$dev " "$ETC/gpu-modes" 2>/dev/null || echo "$dev $(stat -c '%a %G' "$dev")" >>"$ETC/gpu-modes"
      chgrp render "$dev" && chmod 0660 "$dev" || die "cannot narrow $dev"
      say "narrowed $dev to mode 0660, group render"
    done
    # Persist only for the nodes this guard narrowed (and recorded for rollback).
    if [ -s "$ETC/gpu-modes" ]; then
      install -d -m 0755 "$(dirname "$UDEV_RULE")"
      {
        echo '# INFER-595 m5-host-guard: GPU compute only for the render group (llama-swap, envelope units).'
        awk '{n = $1; sub(/.*\//, "", n); ss = (n == "kfd") ? "kfd" : "drm"; if (!seen[n]++) printf "SUBSYSTEM==\"%s\", KERNEL==\"%s\", GROUP:=\"render\", MODE:=\"0660\"\n", ss, n}' "$ETC/gpu-modes"
      } >"$UDEV_RULE"
      chmod 0644 "$UDEV_RULE"
    fi
  fi
}

apply_net() {
  render_nft >"$ETC/tailnet.nft.new"
  nft -c -f "$ETC/tailnet.nft.new" || die "nft rejected the rules; nothing changed"
  [ ! -f "$ETC/tailnet.nft" ] || cp -p "$ETC/tailnet.nft" "$ETC/tailnet.nft.prev"
  mv -f "$ETC/tailnet.nft.new" "$ETC/tailnet.nft"
  render_unit >"$UNIT_DIR/$UNIT.new"
  chmod 0644 "$UNIT_DIR/$UNIT.new" "$ETC/tailnet.nft"
  mv -f "$UNIT_DIR/$UNIT.new" "$UNIT_DIR/$UNIT"
  systemctl daemon-reload
  render_check >"$UNIT_DIR/$CHECK_UNIT.service"
  render_check_timer >"$UNIT_DIR/$CHECK_UNIT.timer"
  chmod 0644 "$UNIT_DIR/$CHECK_UNIT.service" "$UNIT_DIR/$CHECK_UNIT.timer"
  systemctl daemon-reload
  # An active guard is replaced by one atomic nft transaction (ExecReload); a failed load keeps it.
  if systemctl is-active --quiet "$UNIT"; then
    if ! systemctl reload "$UNIT"; then
      # Keep the live (previous) rules as the ones recovery and reboot will load.
      [ ! -f "$ETC/tailnet.nft.prev" ] || mv -f "$ETC/tailnet.nft.prev" "$ETC/tailnet.nft"
      die "re-loading the tailnet table failed; the previous table and file stay"
    fi
  else
    systemctl start "$UNIT" || die "loading the tailnet table failed"
  fi
  # Hook into nftables.service and nftables.conf only once the table has loaded.
  sync_nftables_conf add
  install -d -m 0755 "$(dirname "$NFT_DROPIN")"
  render_nft_dropin >"$NFT_DROPIN"
  chmod 0644 "$NFT_DROPIN"
  systemctl daemon-reload
  systemctl start "$CHECK_UNIT.timer" || die "starting the check timer failed"
  # Enabled for boot only once the table has loaded.
  systemctl enable "$UNIT" "$CHECK_UNIT.timer" >/dev/null 2>&1 || die "systemctl enable failed"
}

sync_nftables_conf() {  # $1 = add|drop: include tailnet.nft before any krutrok include (which stays last)
  local mode=$1 inc="include \"$ETC/tailnet.nft\"" tmp="$NFTCONF.m5-host-guard-new" rc=0
  if [ "$mode" = drop ]; then
    [ -e "$NFTCONF" ] && awk -v inc="$inc" '{ s=$0; gsub(/^[ \t\r]+|[ \t\r]+$/, "", s) } s==inc { f=1 } END { exit !f }' "$NFTCONF" 2>/dev/null || return 0
  else
    [ -e "$NFTCONF" ] || return 0
  fi
  [ ! -L "$NFTCONF" ] || die "$NFTCONF is a symlink; refusing to replace it"
  python3 -I - "$NFTCONF" "$tmp" "$inc" "$mode" <<'PY' || rc=$?
import os, re, sys
src, dst, inc, mode = sys.argv[1:5]
krutrok_re = re.compile(r'^\s*include\s+"[^"]*/krutrok-egress/egress\.nft"\s*$')
with open(src, "r", encoding="utf-8") as f:
    raw = f.read()
lines = raw.splitlines(keepends=True)
kept = [l for l in lines if l.strip() != inc]
if mode == "drop":
    if len(kept) == len(lines):
        sys.exit(10)  # unchanged
    out = kept
else:
    if kept and not kept[-1].endswith("\n"):
        kept[-1] += "\n"
    idx = None
    for i, l in enumerate(kept):
        if krutrok_re.match(l):
            idx = i
    if idx is None:
        # Refuse to guess if a non-comment line references krutrok's include with unexpected syntax/comment.
        for l in kept:
            s = l.lstrip()
            if not s.startswith("#") and "krutrok-egress/egress.nft" in s:
                sys.exit(1)
    target = inc + "\n"
    if idx is None:
        out = kept + [target]
    else:
        out = kept[:idx] + [target] + kept[idx:]
    if out == lines:
        sys.exit(10)  # unchanged
# Guard against unexpected line loss: only our single include line may differ.
expected_len = len(kept) + (1 if mode == "add" else 0)
if len(out) != expected_len:
    sys.exit(1)
with open(dst, "w", encoding="utf-8") as f:
    f.writelines(out)
st = os.stat(src)
os.chmod(dst, st.st_mode & 0o7777)
if os.geteuid() == 0:
    os.chown(dst, st.st_uid, st.st_gid)
PY
  if [ "$rc" = 10 ]; then return 0; fi
  if [ "$rc" != 0 ]; then rm -f "$tmp"; die "could not prepare $NFTCONF; unchanged"; fi
  if [ "$mode" = drop ]; then
    # Only fail rollback if the original file parsed cleanly; removing our line cannot worsen an already-broken file.
    if nft -c -f "$NFTCONF" >/dev/null 2>&1; then
      nft -c -f "$tmp" || { rm -f "$tmp"; die "$NFTCONF would not parse; unchanged"; }
    fi
  else
    nft -c -f "$tmp" || { rm -f "$tmp"; die "$NFTCONF would not parse; unchanged"; }
  fi
  mv -f "$tmp" "$NFTCONF"
}

install_self() {
  local src
  src=$(readlink -f "${BASH_SOURCE[0]:-}")
  if [ "$src" != "$(readlink -f "$BIN" 2>/dev/null || true)" ]; then
    install -d -m 0755 "$(dirname "$BIN")"
    install -m 0755 "$src" "$BIN.new"
    mv -f "$BIN.new" "$BIN"
  fi
}

save_settings() {  # only after apply_memory accepted them, so a lift's restore never uses rejected ones
  {
    echo "MEM_HIGH=$MEM_HIGH"
    echo "MEM_MAX=$MEM_MAX"
    echo "ALLOW_TCP=\"$ALLOW_TCP\""
    echo "ALLOW_TCP_EXPLICIT=\"$ALLOW_TCP_EXPLICIT\""
    echo "ALLOW_UDP=\"$ALLOW_UDP\""
    echo "TAILNET_IF=$TAILNET_IF"
  } >"$ETC/settings.new"
  mv -f "$ETC/settings.new" "$ETC/settings"
}

load_settings() {  # installed copy: settings recorded at apply win over defaults, env wins over both
  [ -f "$ETC/settings" ] || return 0
  local k v file_allow_tcp="" has_allow_tcp=0 file_allow_explicit="" has_explicit=0
  while IFS='=' read -r k v; do
    v=${v%\"}; v=${v#\"}
    case $k in
      MEM_HIGH) [ -n "$ENV_MEM_HIGH" ] || MEM_HIGH=$v ;;
      MEM_MAX) [ -n "$ENV_MEM_MAX" ] || MEM_MAX=$v ;;
      ALLOW_TCP) file_allow_tcp=$v; has_allow_tcp=1 ;;
      ALLOW_TCP_EXPLICIT) file_allow_explicit=$v; has_explicit=1 ;;
      ALLOW_UDP) [ -n "$ENV_ALLOW_UDP" ] || ALLOW_UDP=$v ;;
      TAILNET_IF) [ -n "$ENV_TAILNET_IF" ] || TAILNET_IF=$v ;;
    esac
  done <"$ETC/settings"
  if [ -z "$ENV_ALLOW_TCP" ]; then
    if [ "$has_explicit" = 1 ]; then
      ALLOW_TCP_EXPLICIT=$file_allow_explicit
    elif [ "$has_allow_tcp" = 1 ]; then
      ALLOW_TCP_EXPLICIT=$file_allow_tcp
    fi
    if [ "$cmd" = plan ] || [ "$cmd" = apply ]; then
      ALLOW_TCP=$ALLOW_TCP_EXPLICIT
    elif [ "$has_allow_tcp" = 1 ]; then
      ALLOW_TCP=$file_allow_tcp
    fi
  fi
}

preflight() {  # every check that can fail runs before the first change
  local src c
  src=$(readlink -f "${BASH_SOURCE[0]:-}" 2>/dev/null || true)
  [ -f "$src" ] && grep -q 'INFER-595 m5-host-guard' "$src" \
    || die "run from a file, not piped into bash (apply installs this file as $BIN)"
  for c in nft gpasswd systemctl systemd-run ss ip stat install python3; do
    command -v "$c" >/dev/null || die "missing command: $c"
  done
  [ ! -L "$NFTCONF" ] || die "$NFTCONF is a symlink; refusing to replace it. Nothing changed."
  [ -n "$P" ] || [ -f "$CGROOT/cgroup.controllers" ] || die "cgroup v2 is required"
  ip link show "$TAILNET_IF" >/dev/null 2>&1 || die "interface $TAILNET_IF not found; set TAILNET_IF"
  render_nft | nft -c -f - || die "nft rejected the rules; nothing changed"
  human_accounts | grep -q . || die "no human login account found; refusing to guess"
  if [ -n "$(gpu_nodes)" ]; then
    command -v getfacl >/dev/null || die "getfacl (package acl) is required to verify GPU device access. Nothing changed."
  fi
  # Memory headroom: a cap below what a session holds stalls or kills it at once.
  local uid name anon
  while read -r uid name; do
    anon=$(slice_anon_bytes "$uid")
    if [ "$anon" -gt "$(to_bytes "$MEM_HIGH")" ] && [ "${FORCE:-0}" != 1 ]; then
      die "$name already holds $(( anon / 1024 / 1024 / 1024 )) GiB unreclaimable memory, above MemoryHigh=$MEM_HIGH; the cap would stall or kill it now. Stop it first, or rerun with FORCE=1. Nothing changed."
    fi
  done < <(human_accounts)
  local pg
  pg=$(primary_gpu_accounts)
  [ -z "$pg" ] || die "account(s) with render/video as primary group: $pg; change that first. Nothing changed."
  # A GPU job running in a login session (e.g. an envelope started with systemd-run --user) would
  # be capped or lose the GPU at its next start: wait until it has finished.
  local uid name pid pids
  while read -r uid name; do
    [ -d "$(slice_dir "$uid")" ] || continue
    pids=$(slice_pids "$uid")
    while read -r pid; do
      [ -n "$pid" ] || continue
      local fd tgt pdir="${M5_HOST_GUARD_PROC:-/proc}/$pid"
      [ -d "$pdir" ] || continue   # the process has exited
      [ -r "$pdir/fd" ] || [ ! -d "$pdir" ] || die "cannot inspect the descriptors of pid $pid; nothing changed"
      for fd in "$pdir"/fd/*; do
        tgt=$(readlink "$fd" 2>/dev/null) || continue   # descriptor closed meanwhile
        case $tgt in
          /dev/kfd|/dev/dri/renderD*|/dev/dri/card*)
            [ "${FORCE:-0}" = 1 ] || die "$name has a GPU process (pid $pid) in its login session; apply after it has finished (or FORCE=1). Nothing changed." ;;
        esac
      done
    done <<<"$pids"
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
  local serve_raw="" serve_rc=0 serve_st=ok
  serve_raw=$(tailscale_serve_ports) || serve_rc=$?
  if [ "$serve_rc" = 1 ]; then serve_st=error; serve_raw=""; elif [ "$serve_rc" = 2 ]; then serve_st=absent; serve_raw=""; fi
  write_tailscale_serve_state "$serve_st" "$serve_raw" || warn "could not write $SERVE_STATE"
  save_settings   # only after every step accepted and loaded them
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
      got=$(systemctl show "user-$uid.slice" -p SocketBindDeny --value 2>/dev/null || true)
      [[ $got == *8080* && $got == *8091* ]] || { echo "FAIL: user-$uid.slice SocketBindDeny is '$got', want 8080 and 8091"; fail=1; }
      got=$(cat "$(slice_dir "$uid")/memory.swap.max" 2>/dev/null || echo missing)
      if [ "$got" != 0 ]; then echo "FAIL: user-$uid.slice memory.swap.max is $got, want 0"; fail=1; fi
    fi
    for g in $GPU_GROUPS; do
      if group_members "$g" | grep -qxF "$name"; then echo "FAIL: $name is still in group $g"; fail=1; fi
    done
  done <"$ETC/accounts"
  [ -z "$(primary_gpu_accounts)" ] || { echo "FAIL: render/video is a primary group of: $(primary_gpu_accounts)"; fail=1; }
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
  systemctl is-enabled --quiet "$UNIT" || { echo "FAIL: $UNIT not enabled"; fail=1; }
  systemctl is-active --quiet "$UNIT" || { echo "FAIL: $UNIT not active"; fail=1; }
  systemctl is-enabled --quiet "$CHECK_UNIT.timer" || { echo "FAIL: $CHECK_UNIT.timer not enabled"; fail=1; }
  systemctl is-active --quiet "$CHECK_UNIT.timer" || { echo "FAIL: $CHECK_UNIT.timer not active"; fail=1; }
  if ! cmp -s "$NFT_DROPIN" <(render_nft_dropin); then echo "FAIL: $NFT_DROPIN missing or changed"; fail=1; fi
  if [ -e "$NFTCONF" ]; then
    if ! python3 -I - "$NFTCONF" "include \"$ETC/tailnet.nft\"" <<'PY'
import re, sys
path, inc = sys.argv[1:3]
krutrok_re = re.compile(r'^\s*include\s+"[^"]*/krutrok-egress/egress\.nft"\s*$')
with open(path, "r", encoding="utf-8") as f:
    nonempty = [l.strip() for l in f if l.strip() and not l.lstrip().startswith("#")]
if nonempty.count(inc) != 1:
    print(f"FAIL: {path} missing exact include '{inc}'", flush=True)
    sys.exit(1)
k_idxs = [i for i, l in enumerate(nonempty) if krutrok_re.match(l)]
if k_idxs:
    if k_idxs[-1] != len(nonempty) - 1:
        print(f"FAIL: krutrok include is not last in {path}", flush=True)
        sys.exit(1)
    if nonempty.index(inc) >= k_idxs[-1]:
        print(f"FAIL: '{inc}' must appear before krutrok include in {path}", flush=True)
        sys.exit(1)
PY
    then fail=1; fi
  fi
  local gids n=0 pid pending="" lu pids
  gids=" $(awk -F: '$1 == "render" || $1 == "video" {printf "%s ", $3}' "$GROUPDB")"
  while read -r lu _; do
    [ -d "$(slice_dir "$lu")" ] || continue
    pids=$(slice_pids "$lu")
    while read -r pid; do
      [ -n "$pid" ] || continue
      awk -v gids="$gids" '/^(Gid|Groups):/ {for (i = 2; i <= NF; i++) if (index(gids, " " $i " ")) f = 1} END {exit !f}' \
        "${M5_HOST_GUARD_PROC:-/proc}/$pid/status" 2>/dev/null && n=$((n + 1))
    done <<<"$pids"
  done <"$ETC/accounts"
  [ "$n" = 0 ] || pending+="$n login processes still carry a GPU group (log out, restart tmux); "
  local grp acl
  for d in $(gpu_nodes); do
    grp=$(stat -c '%G' "$d")
    [ "$(stat -c '%U' "$d")" = root ] || pending+="$d is owned by $(stat -c '%U' "$d"), not root; "
    case $grp in render|video|root) ;; *) pending+="$d belongs to group $grp; " ;; esac
    if acl=$(getfacl -cp "$d" 2>/dev/null); then
      acl=$(grep -E '^(user|group):[^:]+:' <<<"$acl" || true)
      [ -z "$acl" ] || pending+="$d has named ACL entries ($(echo "$acl" | paste -sd' ' -)); "
    else
      pending+="cannot read the ACL of $d (getfacl); "
    fi
    if world_accessible "$d"; then
      if ! is_compute_node "$d"; then pending+="display node $d is world-accessible (not narrowed; fix its udev mode); "
      elif [ -f "$UDEV_RULE" ]; then echo "FAIL: $d is world-accessible again"; fail=1
      else pending+="$d is world-accessible and llama-swap's render group is not confirmed; "; fi
    fi
  done
  [ "$fail" = 0 ] || die "verification failed"
  warn_privileged_human_groups
  if [ -n "$pending" ]; then
    say "memory caps and tailnet allow-list in force; GPU barrier INCOMPLETE: $pending"
    exit 3
  fi
  say "verified: memory caps, GPU barrier and tailnet allow-list in force"
}

# ---------- lift / restore ----------
jobd_call() {  # $1 JSON request -> one JSON line on stdout; non-zero when m5-jobd cannot be reached
  python3 -I -c '
import json, socket, sys
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.settimeout(3)
s.connect(sys.argv[1])
s.sendall(sys.argv[2].encode() + b"\n")
buf = b""
while b"\n" not in buf and len(buf) < 32768:
    c = s.recv(4096)
    if not c: break
    buf += c
print(json.dumps(json.loads(buf.split(b"\n")[0])))
' "$JOBD_SOCK" "$1"
}

queue_installed() { [ -e "$JOBD_UNIT_FILE" ] || [ -S "$JOBD_SOCK" ]; }

new_hold_id() { python3 -I -c 'import uuid; print(uuid.uuid4())'; }

jobd_hold() {  # $1 seconds, $2 client UUID -> prints "<hold id> <running jobs>"; dies when the hold cannot be proven
  local ttl=$1 req_id=$2 resp id
  [[ $req_id =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || die "bad job-queue hold id"
  resp=$(jobd_call "{\"op\":\"window_hold\",\"ttl_s\":$ttl,\"allow_running\":true,\"id\":\"$req_id\"}") \
    || die "the M5 job queue (m5-jobd) did not answer; refusing to lift while jobs could start"
  id=$(printf '%s' "$resp" | python3 -I -c 'import json,re,sys; d=json.load(sys.stdin); i=d.get("id","") if d.get("ok") is True else ""; print(i if isinstance(i, str) and re.fullmatch(r"[0-9a-f-]{36}", i) else "")')
  [ -n "$id" ] || die "the M5 job queue refused the hold: $(printf '%s' "$resp" | python3 -I -c 'import json,sys; print(str(json.load(sys.stdin).get("error","?"))[:40])')"
  printf '%s %s\n' "$id" "$(printf '%s' "$resp" | python3 -I -c 'import json,sys; print(len(json.load(sys.stdin).get("active") or []))')"
}

valid_ids() { [ -f "$LIFT_HOLD" ] && grep -Ex '[0-9a-f-]{36}' "$LIFT_HOLD" || true; }

write_ids() {  # ids on stdin -> LIFT_HOLD (atomically; empty = removed); fails loudly
  local tmp=$LIFT_HOLD.new
  cat >"$tmp" || return 1
  if [ -s "$tmp" ]; then mv -f "$tmp" "$LIFT_HOLD"; else rm -f "$tmp" "$LIFT_HOLD"; fi
}

drop_id() {  # $1 id: remove one exact id from LIFT_HOLD, keeping any other unconfirmed ids
  local target=$1
  (valid_ids | grep -Fxv "$target" || true) | write_ids || warn "could not update $LIFT_HOLD"
}

lift_hold() {  # $1 minutes (decimal): mark the lift for m5-jobd and hold the job queue
  local req_id id n
  # The marker comes first: m5-jobd starts nothing while it exists, whatever happens to holds.
  : >"$LIFT_MARKER" || die "could not write the lift marker $LIFT_MARKER"
  queue_installed || { rm -f "$LIFT_HOLD"; return 0; }
  [ -S "$JOBD_SOCK" ] || die "the M5 job queue is installed but m5-jobd is not listening; refusing to lift while jobs could start"
  req_id=$(new_hold_id)
  [[ $req_id =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || die "could not generate a job-queue hold id"
  # Record the caller-generated id BEFORE sending so a lost reply or timeout cannot strand a hold.
  # Keep ids an earlier restore could not get confirmed released; they are retried at restore.
  { printf '%s\n' "$req_id"; valid_ids; } | write_ids || die "could not record the job-queue hold"
  read -r id n < <(jobd_hold $(( $1 * 60 + 600 )) "$req_id" || echo "") || true
  if [ -z "${id:-}" ]; then
    if jobd_release_id "$req_id"; then
      drop_id "$req_id"
    fi
    exit 1
  fi
  if [ "$id" != "$req_id" ]; then
    # Older m5-jobd ignored the caller id and issued its own: record the actual id and drop the unused one.
    if ! { printf '%s\n' "$id"; valid_ids | grep -Fxv "$req_id" || true; } | write_ids; then
      jobd_release_id "$id" || warn "could not release the unrecorded hold $id; it expires on its own"
      die "could not record the job-queue hold"
    fi
  fi
  [ "${n:-0}" = 0 ] || warn "$n batch job(s) are running on the M5 and keep their memory; new jobs wait until restore"
}

lift_renew() {  # restore (and its retries): keep the queue held until the caps are back
  local req_id id n
  [ -n "$(valid_ids)" ] || return 0
  [ -S "$JOBD_SOCK" ] || { warn "m5-jobd is not listening; the lift's hold could not be renewed (the lift marker still holds the queue)"; return 0; }
  req_id=$(new_hold_id)
  if [[ $req_id =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]]; then
    { printf '%s\n' "$req_id"; valid_ids; } | write_ids || { warn "could not record the renewed hold"; return 0; }
  else
    warn "could not generate a renewed hold id (the lift marker still holds the queue)"
    return 0
  fi
  # A refused or failed renewal must not end the restore: the marker keeps the queue closed.
  read -r id n < <(jobd_hold 900 "$req_id" 2>/dev/null || echo "") || true
  if [ -n "${id:-}" ]; then
    # The new hold is recorded before any old one is released; old ones stay until confirmed.
    if [ "$id" != "$req_id" ]; then
      { printf '%s\n' "$id"; valid_ids | grep -Fxv "$req_id" || true; } | write_ids || { warn "could not record the renewed hold"; return 0; }
    fi
    release_ids_except "$id"
  else
    if jobd_release_id "$req_id"; then
      drop_id "$req_id"
    fi
    warn "could not renew the job-queue hold during restore (the lift marker still holds the queue)"
  fi
}

jobd_release_id() {  # $1 id: true only when m5-jobd confirms (ok, or the hold is already gone)
  local resp
  [[ $1 =~ ^[0-9a-f-]{36}$ ]] || return 0
  resp=$(jobd_call "{\"op\":\"window_release\",\"id\":\"$1\"}" 2>/dev/null) || return 1
  printf '%s' "$resp" | python3 -I -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if d.get("ok") is True or d.get("error") == "not_found" else 1)'
}

release_ids_except() {  # $1 id to keep ("" = none): keep every id m5-jobd did not confirm
  local keep=$1 id left=""
  for id in $(valid_ids); do
    if [ "$id" = "$keep" ]; then left+="$id"$'\n'
    elif [ -S "$JOBD_SOCK" ] && jobd_release_id "$id"; then :
    else left+="$id"$'\n'; fi
  done
  printf '%s' "$left" | write_ids || warn "could not update $LIFT_HOLD"
}

lift_release() {  # only after the caps are back (or rollback is done)
  release_ids_except ""
  if [ -n "$(valid_ids)" ]; then
    warn "m5-jobd did not confirm releasing the lift's hold(s) $(valid_ids | tr '\n' ' ')- they expire on their own, or run restore again"
  fi
  # The caps are back: jobs may start again (an unconfirmed hold above still expires on its own).
  rm -f "$LIFT_MARKER"
}

do_lift() {
  need_root
  local min=${1:-120} uid name
  [[ $min =~ ^[1-9][0-9]{0,2}$ ]] && [ "$min" -le "$LIFT_MAX_MIN" ] || die "minutes must be 1..$LIFT_MAX_MIN (decimal, no leading zero)"
  [ -s "$ETC/accounts" ] && [ -x "$BIN" ] || die "not installed (run apply first)"
  ! ls "$RUN_DIR"/user-*.slice.d/$LIFT >/dev/null 2>&1 || die "a lift is already active; run restore first"
  # A marker without drop-ins means an earlier restore did not finish (e.g. daemon-reload failed
  # after the drop-ins were removed): the slices may still be uncapped, so only restore clears it.
  [ ! -e "$LIFT_MARKER" ] || die "an earlier lift has not been restored (marker $LIFT_MARKER); run restore first"
  # Arm the automatic restore before anything is lifted; no timer, no lift.
  systemctl stop m5-host-guard-restore.timer >/dev/null 2>&1 || true
  systemctl reset-failed m5-host-guard-restore.service m5-host-guard-restore.timer >/dev/null 2>&1 || true
  if ! systemd-run --quiet --unit=m5-host-guard-restore --on-active="${min}m" --timer-property=AccuracySec=1s \
    -p Restart=on-failure -p RestartSec=30s -p StartLimitIntervalSec=0 \
    "$BIN" restore; then
    die "could not arm the automatic restore timer; the cap stays in force"
  fi
  if ! (lift_hold "$min"); then
    systemctl stop m5-host-guard-restore.timer >/dev/null 2>&1 || true
    lift_release
    die "the cap stays in force"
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
  # A lift made by an older guard has drop-ins but no marker: put the marker in place before the
  # drop-ins (m5-jobd's other sign of a lift) go, so the queue stays closed until the caps are back.
  if ls "$RUN_DIR"/user-*.slice.d/$LIFT >/dev/null 2>&1; then
    : >"$LIFT_MARKER" || die "could not write the lift marker $LIFT_MARKER"
  fi
  # Keep the job queue held across this attempt and every retry until the caps are back.
  lift_renew
  # The cap values go into every runtime override BEFORE the reload, so a slice that starts at any
  # moment from here on (even one inactive when checked) gets the cap, never the lift's infinity.
  while read -r uid name; do cap_inactive_runtime "$uid"; done <"$ETC/accounts"
  while read -r uid name; do rm -f "$RUN_DIR/user-$uid.slice.d/$LIFT"; done <"$ETC/accounts"
  systemctl daemon-reload
  while read -r uid name; do
    if systemctl is-active --quiet "user-$uid.slice"; then
      systemctl set-property --runtime "user-$uid.slice" MemoryHigh="$MEM_HIGH" MemoryMax="$MEM_MAX" MemorySwapMax=0
    fi
  done <"$ETC/accounts"
  # The queue and the marker are released only once every slice provably has its cap back;
  # otherwise this fails and the restore unit retries with the queue still held.
  verify_restored || die "the memory cap is not back on every login slice; the job queue stays held"
  systemctl stop m5-host-guard-restore.timer >/dev/null 2>&1 || true   # does not stop this service
  lift_release
  say "memory cap restored ($MEM_MAX)"
}

prior_value() {
  if [ -z "$1" ] || [ "$1" = max ] || [ "$1" = infinity ]; then echo infinity
  elif [[ $1 =~ ^[0-9]+(\.[0-9]+)?([KMGTPE]|%|‰)?$ ]]; then echo "$1"
  else echo infinity; fi
}

# A slice that was active at lift time got runtime overrides (MemoryMax=infinity, ...) in
# system.control; restore puts the cap values there directly before its reload, so a login that
# starts at any moment (or a slice set-property skips as inactive) never starts uncapped.
cap_inactive_runtime() {  # $1 uid
  local ctl=$P/run/systemd/system.control/user-$1.slice.d k v
  [ -d "$ctl" ] || return 0
  for k in MemoryHigh:$MEM_HIGH MemoryMax:$MEM_MAX MemorySwapMax:0; do
    v=${k#*:}; k=${k%%:*}
    [ -e "$ctl/50-$k.conf" ] || continue
    printf '# This is a drop-in unit file extension, created via "systemctl set-property"\n[Slice]\n%s=%s\n' "$k" "$v" >"$ctl/50-$k.conf"
  done
}

verify_restored() {  # every login slice: no lift drop-in, runtime overrides and live cgroup capped
  local uid name ctl want got k v bad=0
  want=$(to_bytes "$MEM_MAX")
  while read -r uid name; do
    [ ! -e "$RUN_DIR/user-$uid.slice.d/$LIFT" ] || { warn "user-$uid.slice still has the lift drop-in"; bad=1; }
    [ -s "$UNIT_DIR/user-$uid.slice.d/$DROPIN" ] || { warn "user-$uid.slice has no guard drop-in"; bad=1; }
    ctl=$P/run/systemd/system.control/user-$uid.slice.d
    for k in MemoryHigh:$MEM_HIGH MemoryMax:$MEM_MAX MemorySwapMax:0; do
      v=${k#*:}; k=${k%%:*}
      [ -e "$ctl/50-$k.conf" ] || continue
      # set-property may write the value in bytes (17179869184) rather than as given (16G).
      got=$(sed -n "s/^$k=//p" "$ctl/50-$k.conf" | tail -n 1)
      [[ $got =~ ^[0-9]+G$ ]] && got=$(to_bytes "$got")
      [[ $v =~ ^[0-9]+G$ ]] && v=$(to_bytes "$v")
      [ "$got" = "$v" ] || { warn "user-$uid.slice runtime $k is $got, not the cap $v"; bad=1; }
    done
    if systemctl is-active --quiet "user-$uid.slice"; then
      for k in memory.max:$want memory.high:$(to_bytes "$MEM_HIGH") memory.swap.max:0; do
        v=${k#*:}; k=${k%%:*}
        got=$(cat "$(slice_dir "$uid")/$k" 2>/dev/null || echo missing)
        [ "$got" = "$v" ] || { warn "user-$uid.slice $k is $got, want $v"; bad=1; }
      done
    fi
  done <"$ETC/accounts"
  [ "$bad" = 0 ]
}

restore_prior() {  # $1 uid: put back the limits a slice had before the guard
  local hi mx sw ctl
  read -r _ hi mx sw < <(grep "^$1 " "$ETC/prior" 2>/dev/null || echo "$1 max max max")
  if ! systemctl is-active --quiet "user-$1.slice"; then
    # set-property --runtime left drop-ins in system.control; restore any pre-existing ones
    # recorded at first apply, or fall back to $ETC/prior for older installs.
    ctl=$P/run/systemd/system.control/user-$1.slice.d
    local bdir=$ETC/prior-runtime/$1 k v rec_boot cur_boot
    if [ -e "$bdir/.recorded" ]; then
      rec_boot=$(cat "$bdir/.recorded" 2>/dev/null || true)
      cur_boot=$(cat "$BOOT_ID_FILE" 2>/dev/null || true)
      for k in MemoryHigh MemoryMax MemorySwapMax; do
        if [ -n "$rec_boot" ] && [ "$rec_boot" = "$cur_boot" ] && { [ -e "$bdir/50-$k.conf" ] || [ -L "$bdir/50-$k.conf" ]; }; then
          install -d -m 0755 "$ctl"
          cp -a "$bdir/50-$k.conf" "$ctl/50-$k.conf"
        else
          rm -f "$ctl/50-$k.conf"
        fi
      done
      rmdir "$ctl" 2>/dev/null || true
      return 0
    fi
    for k in MemoryHigh:$hi MemoryMax:$mx MemorySwapMax:$sw; do
      v=${k#*:}; k=${k%%:*}
      if [ "$v" = max ]; then rm -f "$ctl/50-$k.conf"
      else install -d -m 0755 "$ctl"; printf '# This is a drop-in unit file extension, created via "systemctl set-property"\n[Slice]\n%s=%s\n' "$k" "$v" >"$ctl/50-$k.conf"; fi
    done
    rmdir "$ctl" 2>/dev/null || true
    return 0
  fi
  systemctl set-property --runtime "user-$1.slice" MemoryHigh="$(prior_value "$hi")" \
    MemoryMax="$(prior_value "$mx")" MemorySwapMax="$(prior_value "$sw")"
}

# ---------- rollback ----------
do_rollback() {
  need_root
  local uid name g
  local f d mode grp gpufail=0
  # No automatic restore may re-apply caps while or after rolling back.
  systemctl stop m5-host-guard-restore.timer m5-host-guard-restore.service >/dev/null 2>&1 || true
  systemctl disable --now "$CHECK_UNIT.timer" >/dev/null 2>&1 || true
  systemctl stop "$CHECK_UNIT.service" >/dev/null 2>&1 || true   # waits for a running check
  # An nftables reload must not bring the table back once it is deleted.
  sync_nftables_conf drop
  if [ -e "$NFT_DROPIN" ]; then
    rm -f "$NFT_DROPIN"; rmdir "$(dirname "$NFT_DROPIN")" 2>/dev/null || true
    systemctl daemon-reload
  fi
  systemctl disable --now "$UNIT" >/dev/null 2>&1 || true
  nft delete table inet "$TABLE" 2>/dev/null || true
  if nft list table inet "$TABLE" >/dev/null 2>&1 || systemctl is-active --quiet "$UNIT" \
      || systemctl is-active --quiet "$CHECK_UNIT.timer"; then
    die "the tailnet table or its units are still active; nothing else rolled back, rerun rollback"
  fi
  rm -f "$UNIT_DIR/$UNIT" "$UNIT_DIR/$CHECK_UNIT.service" "$UNIT_DIR/$CHECK_UNIT.timer" "$ETC/tailnet.nft" "$ETC/tailnet.nft.prev"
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
  systemctl daemon-reload   # pick up the runtime drop-ins restore_prior rewrote
  local rbfail=$gpufail
  if [ -f "$ETC/gpu-removed" ]; then
    while read -r name g ruid; do
      [ -n "$name" ] || continue
      if ! passwd_db | awk -F: -v n="$name" -v u="$ruid" '$1 == n && $3 == u {f = 1} END {exit !f}'; then
        say "account $name ($ruid) no longer exists with that UID; not re-added to $g"
      elif gpasswd -a "$name" "$g" >/dev/null; then
        say "re-added $name to $g"
      else
        echo "FAIL: could not re-add $name to $g" >&2; rbfail=1
      fi
    done <"$ETC/gpu-removed"
  fi
  [ "$rbfail" = 0 ] || die "rollback incomplete: group membership or device permissions not restored; records kept in $ETC, rerun rollback"
  systemctl stop m5-host-guard-restore.timer m5-host-guard-restore.service >/dev/null 2>&1 || true
  rm -f "$ETC/accounts" "$ETC/accounts.new" "$ETC/gpu-removed" "$ETC/gpu-modes" "$ETC/settings" "$ETC/prior"
  rm -rf "$ETC/prior-runtime"
  rm -f "$SERVE_STATE"
  rmdir "$(dirname "$SERVE_STATE")" 2>/dev/null || true
  rmdir "$ETC" 2>/dev/null || true
  rm -f "$BIN"
  # Only now, with every step done, may the job queue start jobs again.
  lift_release
  say "rolled back: no memory cap, GPU groups restored, tailnet allow-list removed"
}

do_check_net() {  # timer: re-load the table if it is missing or its rules differ from the file
  [ -f "$ETC/tailnet.nft" ] || return 0
  if [ "$(nft list table inet "$TABLE" 2>/dev/null | normalize_nft)" != "$(normalize_nft <"$ETC/tailnet.nft")" ]; then
    say "tailnet table missing or changed; re-loading"
    nft -f "$ETC/tailnet.nft"
  fi
  local serve_raw="" serve_rc=0 sport smode
  serve_raw=$(tailscale_serve_ports) || serve_rc=$?
  if [ "$serve_rc" = 1 ]; then
    warn "could not read tailscale serve status --json"
    write_tailscale_serve_state error "" || warn "could not write $SERVE_STATE"
  elif [ "$serve_rc" = 2 ]; then
    write_tailscale_serve_state absent "" || warn "could not write $SERVE_STATE"
  else
    write_tailscale_serve_state ok "$serve_raw" || warn "could not write $SERVE_STATE"
    if [ -n "$serve_raw" ]; then
      while read -r sport smode; do
        [ -n "$sport" ] || continue
        if [[ ",$smode," == *",funnel,"* ]]; then
          warn "tailscale funnel active on port $sport ($smode) -- served by tailscaled (nft does not apply)"
        fi
        if ! port_allowed tcp "$sport"; then
          warn "tailscale serve port $sport ($smode) is outside ALLOW_TCP allow-list -- served by tailscaled (nft does not apply)"
        fi
      done <<<"$serve_raw"
    fi
  fi
}

lock() {  # one guard operation at a time (apply, lift, restore, rollback, and the restore timer)
  need_root
  [ -n "$P" ] && return 0
  exec 9>/run/m5-host-guard.lock
  flock -w 120 9 || die "another m5-host-guard operation is running"
}

case $cmd in
  plan) load_settings; do_plan ;;
  apply) lock; load_settings; do_apply ;;
  verify) need_root; load_settings; do_verify ;;
  lift) lock; load_settings; do_lift "${2:-120}" ;;
  restore) lock; load_settings; do_restore ;;
  rollback) lock; do_rollback ;;
  check-net) need_root; load_settings; do_check_net ;;
  render-nft) do_render() { validate_settings; render_nft; }; do_render ;;
  *) die "usage: $0 plan|apply|verify|lift [minutes]|restore|rollback" ;;
esac
