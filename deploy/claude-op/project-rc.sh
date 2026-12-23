#!/bin/bash
# Give another project its own hardened, resource-capped Remote Control server on the M5, under its
# OWN service account (never claude-op's). Runbook: docs/m5-onbox-remote-control.md,
# "Other projects" (INFER-591).
#
# Run as the admin user on the host, after the owner prepared the account (see the runbook):
#   bash deploy/claude-op/project-rc.sh add <name>      install/re-apply, verify and start
#   bash deploy/claude-op/project-rc.sh remove <name>   stop, disable and delete the unit and rules
#   bash deploy/claude-op/project-rc.sh console <name>  look at / answer the server's terminal
#   bash deploy/claude-op/project-rc.sh login <name>    renew the account's claude.ai login (stops the unit)
#
# Only names in the allow-list are accepted for add; a new project or bigger caps need a reviewed
# change and an INFER ticket. The account is claude-<name>. Host-wide managed settings
# (/etc/claude-code/managed-settings.json, installed by harden.sh) apply to it unchanged.
# Touches no GPU, model, gateway or container. Stops at the first failed or inconclusive check;
# until verification passes, any abort leaves the unit stopped and disabled.
set -euo pipefail
export LC_ALL=C
usage() { echo "usage: $0 add|remove|console|login <name>"; exit 2; }
[ $# -eq 2 ] || usage
ACTION=$1 NAME=$2
case $ACTION in add|remove|console|login) ;; *) usage ;; esac
[[ $NAME =~ ^[a-z][a-z0-9]{0,15}$ ]] && [ "$NAME" != op ] || { echo "ABORT: '$NAME' is not an approved project (invalid name)"; exit 1; }

# Allow-list: name -> caps. MEM_HIGH throttles, MEM_MAX is the hard cgroup limit (no swap),
# CPU_QUOTA caps CPU time (100% = one CPU), SHM is the private /dev/shm size (charged to the unit,
# freed when it stops), CAPACITY caps concurrent sessions. No project gets loopback TCP: a project's
# own CPU model server listens on a UNIX socket inside the unit's private /tmp (llama-server
# --host /tmp/<x>.sock), which no other account or unit can reach, and the unit's cgroup address
# filter refuses every 127.0.0.0/8 address except the DNS stub, independent of nftables, so the
# backend and gateway stay unreachable even while the host firewall reloads. FLOOR is the host memory reserve: the
# unit starts only when MemAvailable >= MEM_MAX + FLOOR, and a root guard kills it as soon as
# MemAvailable falls below FLOOR (for example while a model loads). GPU memory on the M5 is host RAM
# outside any cgroup and gateway admission does not see this unit, so a cgroup cap alone does not
# protect production.
# INFER-604: the interactive unit is small (6G); heavy runs go through the M5 job queue
# (`m5-job submit`, docs/m5-jobs.md), whose jobs run as the same account in
# /m5jobs.slice/m5jobs-<name>.slice under the queue's 40G ceiling. The guard's floor is 8G, below
# the queue's and the gateway's 20G reserve, so normal job and model starts never trip it.
case $NAME in
  sagascript) # INFER-591: overnight CPU distillation on public data; ticket asks for ~40 GB.
              # Stays at 40G until the queue has a sagascript route (policy + command); then 6G.
    MEM_HIGH=38G MEM_MAX=40G CPU_QUOTA=1600% SHM=8G CAPACITY=1 FLOOR=16G ;;
  dronelab) # INFER-596: simulator evals against small CPU models served inside the unit on UNIX
            # sockets in its private /tmp; overnight evals as queued jobs (`dronelab-eval`)
    MEM_HIGH=5G MEM_MAX=6G CPU_QUOTA=1600% SHM=1G CAPACITY=2 FLOOR=8G ;;
  mariefred) # INFER-664: mariefred-lidar geospatial processing; heavy pilot runs go through the
             # M5 job queue (`mariefred-pilot`) once its queue route is live
    MEM_HIGH=5G MEM_MAX=6G CPU_QUOTA=1600% SHM=1G CAPACITY=2 FLOOR=8G ;;
  *) if [ "$ACTION" != remove ]; then
       echo "ABORT: '$NAME' is not an approved project (see the allow-list in $0)"; exit 1
     fi ;;  # remove accepts a retired name so its unit can still be cleaned up
esac
ACCT=claude-$NAME
HOME_DIR=/home/$ACCT
FOLDER=$HOME_DIR/work/$NAME
UNIT=claude-rc-$NAME
GUARD=$UNIT-guard
CONSOLE=$UNIT-console
UNIT_FILE=/etc/systemd/system/$UNIT.service
GUARD_FILE=/etc/systemd/system/$GUARD.service
ETC=/etc/claude-op/projects/$NAME
TABLE=claude_rc_$NAME
SOCK=/run/$UNIT/tmux.sock
APPLIED=$ETC/applied.sha256
# INFER-623: the guard's state (world-readable event log, revive marker) and the revive timer that
# restarts the unit after a memory kill once the host has memory again.
STATE=/var/lib/$UNIT
REVIVE=$UNIT-revive
REVIVE_FILE=/etc/systemd/system/$REVIVE.service
REVIVE_TIMER=/etc/systemd/system/$REVIVE.timer
# Optional per-project permission allowlist (INFER-621): a reviewed file in this repository,
# installed root-owned and bind-mounted read-only over /etc/claude-code/managed-settings.d inside
# THIS unit only. The host-wide managed settings and every other unit stay unchanged.
PERMS_REL=deploy/claude-op/projects/$NAME.json
DROPIN_DIR=$ETC/managed-settings.d
DROPIN=$DROPIN_DIR/50-project.json
GATEWAY_PORT=${GATEWAY_PORT:-8080}
BACKEND_PORT=${BACKEND_PORT:-8091}
BLOCKED_V4='10.0.0.0/8, 100.64.0.0/10, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16, 224.0.0.0/4, 255.255.255.255'

sudo -n true || { echo "ABORT: passwordless sudo is required for the checks"; exit 1; }

# INFER-604: the small interactive cap only applies once heavy runs have somewhere to go: m5-jobd
# running, the project's account in its policy, and the project's queued command installed
# (root-owned, executable). Until then the unit keeps its pre-queue caps.
queue_route() {  # $1 policy key (= cgroup name the guard spares), $2 account, $3 command path
  systemctl is-active --quiet m5-jobd.service || return 1
  sudo test -x "$3" && [ "$(sudo stat -c %u "$3")" = 0 ] || return 1
  # The running daemon must know the account (its uid map and socket access are read at start).
  sudo -u "$2" /usr/local/bin/m5-job queue >/dev/null 2>&1 || return 1
  # m5-jobd reads policy.json only at start (INFER-624): the file is the running policy only when
  # the daemon started after the file last changed (ctime, microseconds). Otherwise a command that
  # is on disk but not loaded would pass here and its submit fail with forbidden/unknown_command.
  # The timestamp is checked on the very file that is read (fstat before and after the read, and
  # the path still names it), so a replacement during the check cannot pair old time, new content.
  local started
  started=$(LC_ALL=C systemctl show --timestamp=us+utc -p ExecMainStartTimestamp --value m5-jobd.service) || return 1
  [ -n "$started" ] || return 1
  sudo /usr/bin/python3 -I -c 'import datetime, json, os, sys
key, acct, exe, started = sys.argv[1:5]
path = "/etc/m5-jobs/policy.json"
t = datetime.datetime.strptime(started, "%a %Y-%m-%d %H:%M:%S.%f UTC").replace(tzinfo=datetime.timezone.utc)
start_ns = (int(t.timestamp()) * 1000000 + t.microsecond) * 1000
same = lambda a, b: (a.st_dev, a.st_ino, a.st_ctime_ns, a.st_size) == (b.st_dev, b.st_ino, b.st_ctime_ns, b.st_size)
with open(path, "rb") as f:
    before = os.fstat(f.fileno())
    raw = f.read()
    after = os.fstat(f.fileno())
if not (same(before, after) and same(before, os.stat(path)) and before.st_ctime_ns < start_ns):
    sys.exit(1)
p = json.loads(raw).get("projects", {}).get(key) or {}
sys.exit(0 if p.get("account") == acct and any(c.get("exe") == exe for c in p.get("commands", {}).values()) else 1)' "$1" "$2" "$3" "$started" 2>/dev/null
}

disable_all() {  # stop and disable the units and the revive timer; succeed only when verified inactive
  local u
  for u in "$REVIVE.timer" "$UNIT" "$GUARD"; do
    if [ "$(systemctl show -p LoadState --value "$u" 2>/dev/null)" != not-found ]; then
      sudo systemctl disable --now "$u" || return 1
    fi
    ! systemctl is-active --quiet "$u" || return 1
  done
}

if [ "$ACTION" = console ]; then
  # Never a root tmux client on the project's socket: the tmux server is the project's, and a
  # server can make its clients run commands. The client runs as the project account in its own
  # transient, capped unit with no network, bound to the server's unit, on a fresh pty that systemd
  # proxies; the project never gets the operator's terminal (so it cannot read or inject into it
  # after detach). The guard allows exactly this unit name besides the server's.
  sudo test -d "$ETC" || { echo "ABORT: no installed project '$NAME'"; exit 1; }
  systemctl is-active --quiet "$UNIT" || { echo "ABORT: $UNIT is not running"; exit 1; }
  echo "attaching as $ACCT (detach with Ctrl-b d)"
  exec sudo systemd-run --pty --wait --collect --quiet --unit="$CONSOLE" \
    --uid="$ACCT" --gid="$ACCT" -E TERM=xterm-256color \
    -p BindsTo="$UNIT.service" -p After="$UNIT.service" -p Requisite="$UNIT.service" \
    -p MemoryMax=256M -p MemorySwapMax=0 -p TasksMax=8 -p CPUQuota=50% \
    -p IPAddressDeny=any -p RestrictAddressFamilies=AF_UNIX -p NoNewPrivileges=yes \
    -p ProtectSystem=strict -p ProtectHome=read-only -p PrivateTmp=yes -p ProtectProc=invisible \
    -p InaccessiblePaths=-/run/tailscale \
    /usr/bin/tmux -S "$SOCK" attach -t rc
fi

# add, remove and login change the project's units: one at a time per project.
exec 8>"/run/lock/claude-rc-$NAME.lock"
flock -n 8 || { echo "ABORT: another add/remove/login for $NAME is running"; exit 1; }

if [ "$ACTION" = login ]; then
  # Renewing the subscription login runs the project's own claude binary, so it runs confined:
  # stopped server and guard, then a transient unit as the account with the server unit's network
  # and device limits (the account's nft table still applies), no tailscaled socket, small caps.
  sudo test -d "$ETC" || { echo "ABORT: no installed project '$NAME'"; exit 1; }
  disable_all || { echo "ABORT: could not stop $UNIT"; exit 1; }
  # Restore the installed egress policy (it may be gone after a reboot or firewall reload while
  # the unit was disabled) and refuse a binary other than the one add accepted.
  sudo "$ETC/check-egress.sh" login || { echo "ABORT: egress policy or accepted binary check failed"; exit 1; }
  echo "logging in as $ACCT; afterwards start the server again with the unchanged accepted build:"
  if sudo test -e "$ETC/permissions.sha256"; then
    echo "  ACCEPT_UNPROMPTED_PUSH=$(sudo cat "$ETC/push-accepted" 2>/dev/null) ACCEPT_CLAUDE_SHA256=$(sudo cat "$ETC/claude.sha256") bash $0 add $NAME"
  else
    echo "  ACCEPT_CLAUDE_SHA256=$(sudo cat "$ETC/claude.sha256") bash $0 add $NAME"
  fi
  # Not exec: this shell keeps the project lock until the login unit has exited.
  sudo systemd-run --pty --wait --collect --quiet --unit="$UNIT-login" \
    --uid="$ACCT" --gid="$ACCT" -E TERM=xterm-256color -E HOME="$HOME_DIR" --working-directory="$HOME_DIR" \
    -p MemoryMax=1G -p MemorySwapMax=0 -p TasksMax=64 -p CPUQuota=100% \
    -p "IPAddressDeny=127.0.0.0/8 10.0.0.0/8 100.64.0.0/10 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16 224.0.0.0/4 ::/0" \
    -p "IPAddressAllow=127.0.0.53 127.0.0.54" -p SocketBindDeny=any \
    -p NoNewPrivileges=yes -p RestrictSUIDSGID=yes -p PrivateDevices=yes -p PrivateTmp=yes \
    -p ProtectSystem=strict -p ReadWritePaths="$HOME_DIR" -p ProtectProc=invisible \
    -p InaccessiblePaths=-/run/tailscale \
    "$ETC/claude" auth login
  exit $?
fi

if [ "$ACTION" = remove ]; then
  # Only a project this script installed (its root-owned record exists), never another account.
  sudo test -d "$ETC" || { echo "ABORT: no installed project '$NAME' ($ETC missing); nothing changed"; exit 1; }
  echo "== Removing $UNIT (open sessions will be archived)"
  disable_all || { echo "ABORT: could not stop/disable $UNIT; nothing deleted"; exit 1; }
  sudo systemctl stop "$CONSOLE" 2>/dev/null || true
  sudo rm -f "$UNIT_FILE" "$GUARD_FILE" "$REVIVE_FILE" "$REVIVE_TIMER"
  sudo systemctl daemon-reload
  # The account stays locked and its egress table stays loaded until the owner deletes it.
  if id "$ACCT" >/dev/null 2>&1; then sudo usermod -L -s /usr/sbin/nologin "$ACCT"; fi
  echo "== Done. $ACCT is locked; its home, egress table and denials are left in place. Delete with:"
  echo "   (UID-bound state first, the account last, so no later account inherits the UID while a rule is loaded)"
  echo "   sudo nft delete table inet $TABLE 2>/dev/null; sudo nft delete table inet ${TABLE}_in 2>/dev/null"
  echo "   sudo rm -f /etc/ssh/sshd_config.d/49-$ACCT.conf /etc/systemd/system/user-$(id -u "$ACCT" 2>/dev/null || echo '<uid>').slice.d/49-$ACCT.conf"
  echo "   sudo rm -f /etc/systemd/system/tailscaled.service.d/49-$ACCT-no-localapi.conf; sudo setfacl -x u:$ACCT /run/tailscale 2>/dev/null"
  echo "   sudo rm -rf $ETC $STATE && sudo systemctl daemon-reload && sudo userdel -r $ACCT"
  exit 0
fi

# No root write below (including the abort trap) may follow a symlink planted at these paths.
for f in /etc/claude-op /etc/claude-op/projects "$ETC" "$APPLIED" "$DROPIN_DIR" "$DROPIN" "$ETC/permissions.sha256" \
  "$ETC/push-accepted" "$ETC/check-view.sh" "$ETC/check-policy.sh" "$ETC/check-egress.sh" "$ETC/guard.sh" "$ETC/egress.nft" \
  "$ETC/claude" "$ETC/claude.sha256" "$ETC/revive.sh" "$STATE" "$STATE/events.log" "$STATE/revive"; do
  ! sudo test -L "$f" || { echo "ABORT: $f is a symlink"; exit 1; }
done

# INFER-623: a re-apply ends every open session of the project. Refuse while sessions run unless
# the owner says so, and leave a line the project's next session can read.
if systemctl is-active --quiet "$UNIT"; then
  n=$( { sudo find /sys/fs/cgroup/system.slice/"$UNIT".service -name cgroup.procs -exec cat {} + 2>/dev/null || true; } \
      | while read -r pid; do cat "/proc/$pid/comm" 2>/dev/null || true; done | { grep -cx claude || true; })
  if [ "$n" -gt 1 ] && [ "${ALLOW_SESSION_INTERRUPT:-}" != 1 ]; then
    echo "ABORT: $UNIT has $((n - 1)) open session process(es); they would be archived mid-step."
    echo "       Warn the project first, then re-run with ALLOW_SESSION_INTERRUPT=1."
    exit 1
  fi
fi
if sudo test -d "$STATE"; then
  printf '%s planned restart by project-rc.sh %s (operator); running work in the unit was stopped\n' \
    "$(date -u +%FT%TZ)" "$ACTION" | sudo tee -a "$STATE/events.log" >/dev/null
  sudo rm -f "$STATE/revive"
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

# Only now, with the unit and its guard stopped (the guard would kill the check's own process).
if [ "$NAME" = dronelab ] && ! queue_route dronelab claude-dronelab /usr/local/lib/m5-jobs/bin/dronelab-eval; then
  echo "WARNING: dronelab has no working M5 job-queue route yet (m5-jobd, policy, dronelab-eval); keeping the pre-queue caps (32G)"
  MEM_HIGH=30G MEM_MAX=32G SHM=4G FLOOR=16G
fi
if [ "$NAME" = mariefred ] && ! queue_route mariefred claude-mariefred /usr/local/lib/m5-jobs/bin/mariefred-pilot; then
  echo "WARNING: mariefred has no working M5 job-queue route yet (m5-jobd, policy, mariefred-pilot); keeping the pre-queue caps (24G)"
  MEM_HIGH=22G MEM_MAX=24G SHM=2G FLOOR=16G
fi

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
CLAUDE_BIN=$(sudo realpath -e "$HOME_DIR/.local/bin/claude")
CLAUDE_SHA=$(sudo sha256sum "$CLAUDE_BIN" | cut -d' ' -f1)
echo "claude binary $CLAUDE_BIN sha256 $CLAUDE_SHA"
# Only a binary whose approval behaviour the owner has checked (the behavioural checks of the base
# runbook) and accepted explicitly by digest. Another account's installed binary is no evidence:
# it may have auto-updated since its own checks. add pins it; every start refuses any other.
[ "${ACCEPT_CLAUDE_SHA256:-}" = "$CLAUDE_SHA" ] \
  || { echo "ABORT: set ACCEPT_CLAUDE_SHA256=$CLAUDE_SHA once this build has passed the behavioural checks"; exit 1; }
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
RC=/etc/claude-op/rc-settings.json
sudo install -d -o root -g root -m 0755 "$ETC"
# The allowlist is read from the checkout's committed HEAD (the reviewed revision, resolved once),
# never from uncommitted bytes; a working copy that differs, or any non-regular file at its path,
# aborts, and so does any git error (it is never read as "no allowlist").
REPO_TOP=$(git -C "$(dirname "$(readlink -f "$0")")" rev-parse --show-toplevel 2>/dev/null) \
  || { echo "ABORT: run project-rc.sh from a git checkout of gille-inference"; exit 1; }
HEAD_SHA=$(git -C "$REPO_TOP" rev-parse --verify HEAD^{commit}) || { echo "ABORT: cannot resolve HEAD"; exit 1; }
PERMS_SRC=$REPO_TOP/$PERMS_REL
tracked=$(git -C "$REPO_TOP" ls-tree --name-only "$HEAD_SHA" -- "$PERMS_REL") \
  || { echo "ABORT: cannot read $PERMS_REL from $HEAD_SHA"; exit 1; }
if [ -n "$tracked" ]; then
  flags=$(git -C "$REPO_TOP" ls-files -v -- "$PERMS_REL") || { echo "ABORT: git ls-files failed"; exit 1; }
  [ -f "$PERMS_SRC" ] && [ ! -L "$PERMS_SRC" ] && git -C "$REPO_TOP" diff --quiet "$HEAD_SHA" -- "$PERMS_REL" \
    && ! printf '%s\n' "$flags" | grep -qE '^[a-zS] ' \
    || { echo "ABORT: $PERMS_REL differs from $HEAD_SHA (or is marked assume-unchanged/skip-worktree)"; exit 1; }
  # Any allowlist lets sessions run git and shells without a prompt, so they can push anything the
  # project's deploy key allows, including main where the repository does not protect it. The
  # owner accepts that per repository, bound to the push URL git would actually use (INFER-621).
  # Every push URL of origin (git pushes to all of them), read as the account so its own git
  # config applies; URLs are never printed (an https URL may embed a token).
  push_urls=$(sudo -u "$ACCT" git -C "$FOLDER" remote get-url --push --all origin 2>/dev/null) \
    || { echo "ABORT: cannot read the push URLs of origin in $FOLDER"; exit 1; }
  set +e; rewrites=$(sudo -u "$ACCT" git -C "$FOLDER" config --get-regexp '^url\..*\.(pushinsteadof|insteadof)$' 2>/dev/null); rc=$?; set -e
  case $rc in 0) echo "ABORT: $FOLDER has url.*.insteadOf rewrites; remove them"; exit 1 ;; 1) ;; *) echo "ABORT: git config query failed (rc=$rc)"; exit 1 ;; esac
  slug=""
  while read -r u; do
    [ -n "$u" ] || continue
    s1=$(printf '%s\n' "$u" | sed -nE 's#^(git@github\.com:|ssh://git@github\.com/)([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)$#\2#p' | sed -E 's#\.git$##')
    [[ $s1 =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || { echo "ABORT: a push URL of origin in $FOLDER is not a GitHub ssh URL"; exit 1; }
    [ -z "$slug" ] || [ "$slug" = "$s1" ] || { echo "ABORT: origin in $FOLDER pushes to more than one repository"; exit 1; }
    slug=$s1
  done <<<"$push_urls"
  [ -n "$slug" ] || { echo "ABORT: origin in $FOLDER has no push URL"; exit 1; }
  [ "${ACCEPT_UNPROMPTED_PUSH:-}" = "$slug" ] \
    || { echo "ABORT: sessions will push to $slug without a prompt (main too, unless a ruleset protects it). If accepted, set ACCEPT_UNPROMPTED_PUSH=$slug"; exit 1; }
  # Never touch an existing host directory (check-policy.sh judges it as found); only create it.
  if ! sudo test -e /etc/claude-code/managed-settings.d && ! sudo test -L /etc/claude-code/managed-settings.d; then
    sudo install -d -o root -g root -m 0755 /etc/claude-code/managed-settings.d
  fi
  tmp_src=$(mktemp)
  git -C "$REPO_TOP" show "$HEAD_SHA:$PERMS_REL" > "$tmp_src" || { rm -f "$tmp_src"; echo "ABORT: cannot read $PERMS_REL"; exit 1; }
  src_sha=$(sha256sum "$tmp_src" | cut -d' ' -f1)
  sudo rm -f "$ETC/permissions.sha256"
  sudo install -d -o root -g root -m 0755 "$DROPIN_DIR" \
    || { rm -f "$tmp_src"; echo "ABORT: cannot create $DROPIN_DIR"; exit 1; }
  sudo install -o root -g root -m 0644 "$tmp_src" "$DROPIN.new" \
    || { rm -f "$tmp_src"; echo "ABORT: cannot copy $PERMS_REL"; exit 1; }
  rm -f "$tmp_src"
  sudo mv -f "$DROPIN.new" "$DROPIN" || { echo "ABORT: cannot install $DROPIN"; exit 1; }
  [ "$(sudo sha256sum "$DROPIN" | cut -d' ' -f1)" = "$src_sha" ] \
    || { echo "ABORT: installed allowlist differs from $HEAD_SHA:$PERMS_REL"; exit 1; }
  echo "$src_sha" | sudo tee "$ETC/permissions.sha256" >/dev/null
  echo "$slug" | sudo tee "$ETC/push-accepted" >/dev/null
  sudo chmod 0644 "$ETC/permissions.sha256" "$ETC/push-accepted"
  echo "project permission allowlist: $HEAD_SHA:$PERMS_REL ($src_sha); unprompted push accepted for $slug"
elif [ -e "$PERMS_SRC" ] || [ -L "$PERMS_SRC" ]; then
  echo "ABORT: $PERMS_REL exists but is not committed at $HEAD_SHA"; exit 1
else
  sudo rm -rf "$DROPIN_DIR"; sudo rm -f "$ETC/permissions.sha256" "$ETC/push-accepted" "$ETC/check-view.sh"
  echo "no project permission allowlist: every edit and non-read-only command prompts"
fi
# Also run by the unit before EVERY start (check-egress.sh), so a reboot or restart never runs
# the server once the host policy has drifted. It runs in the host view (add, check-egress start
# and login) and via "+" ExecStartPre, which on systemd 259 sees the unit's bind and tmpfs mounts
# (and possibly its /proc options), so there it accepts the unit's own bind mount and nothing else.
sudo tee "$ETC/check-policy.sh" >/dev/null <<'POLICY'
#!/bin/sh
# Host-wide Claude Code policy (harden.sh, INFER-540) must hold before the project unit starts.
set -eu
MS=/etc/claude-code/managed-settings.json
RC=/etc/claude-op/rc-settings.json
fail() { echo "policy check: $*" >&2; exit 1; }
test -f "$MS" && test ! -L "$MS" || fail "$MS missing or a symlink"
d=/etc/claude-code/managed-settings.d
pe=$(dirname "$0")  # invoked by absolute path; symlinks on it are refused below, not followed
pd=$pe/managed-settings.d
if test -e "$d" || test -L "$d"; then
  test -d "$d" && test ! -L "$d" || fail "$d is not a plain directory"
  # A "+" ExecStartPre still sees the unit's bind mounts (systemd 259), so there the project's
  # reviewed allowlist is mounted over $d. Only that exact mount, seen from a mount namespace other
  # than PID 1's (same device and inode as $pd, whose file and digest are verified below), may be
  # non-empty; in the host view $d must stay empty, so a host drop-in or host bind always fails.
  if test -n "$(ls -A "$d")"; then
    ns_self=$(readlink /proc/self/ns/mnt) || ns_self=""
    ns_host=$(readlink /proc/1/ns/mnt) || ns_host=""
    test -n "$ns_self" && test -n "$ns_host" && test "$ns_self" != "$ns_host" \
      && test -e "$pe/permissions.sha256" && test -d "$pd" && test ! -L "$pd" \
      && test "$(stat -c '%d:%i' "$d")" = "$(stat -c '%d:%i' "$pd")" \
      || fail "$d has drop-ins or is not a plain directory"
  fi
  test "$(stat -c '%u %g' "$d")" = "0 0" && test $(( 0$(stat -c '%a' "$d") & 022 )) = 0 \
    || fail "$d is not root-owned or is group- or other-writable"
fi
for f in "$MS" "$RC" /etc/claude-op /etc/claude-code /etc; do
  test "$(stat -c '%u %g' "$f")" = "0 0" || fail "$f is not owned by root:root"
  test $(( 0$(stat -c '%a' "$f") & 022 )) = 0 || fail "$f is group- or other-writable"
done
python3 -I - "$MS" "$RC" <<'PY' || fail "managed or rc settings lack the harden.sh contract"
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
r = json.load(open(sys.argv[2])).get("permissions")
ok = ok and isinstance(r, dict) and r.get("defaultMode") == "default" and r.get("disableAutoMode") == "disable"
sys.exit(0 if ok else 1)
PY
# INFER-621: the project's own allowlist, bind-mounted over managed-settings.d in its unit only.
# Exactly the file and digest add installed, root-owned, and only allow/ask/deny rule lists.
if test -e "$pe/permissions.sha256"; then
  test -d "$pd" && test ! -L "$pd" && test "$(ls -A "$pd")" = 50-project.json \
    || fail "$pd must hold exactly 50-project.json"
  for f in "$(dirname "$pe")" "$pe" "$pe/permissions.sha256" "$pd" "$pd/50-project.json"; do
    test ! -L "$f" || fail "$f is a symlink"
    test "$(stat -c '%u %g' "$f")" = "0 0" || fail "$f is not owned by root:root"
    test $(( 0$(stat -c '%a' "$f") & 022 )) = 0 || fail "$f is group- or other-writable"
  done
  test "$(sha256sum "$pd/50-project.json" | cut -d' ' -f1)" = "$(cat "$pe/permissions.sha256")" \
    || fail "project allowlist differs from the digest add installed"
  python3 -I - "$pd/50-project.json" <<'PY' || fail "project allowlist breaks the INFER-621 contract"
import json, re, sys
s = json.load(open(sys.argv[1]))
ok = isinstance(s, dict) and set(s) == {"permissions"} and isinstance(s["permissions"], dict)
p = s["permissions"] if ok else {}
ok = ok and bool(p) and set(p) <= {"allow", "ask", "deny"}
rules = [r for k in ("allow", "ask", "deny") for r in (p.get(k) or [])] if ok else []
ok = ok and all(isinstance(p.get(k, []), list) for k in p) and all(type(r) is str for r in rules)
rule = re.compile(r"^(Bash|Edit|Read)\((.+)\)$")
ok = ok and all(rule.match(r) for r in rules)
# No blanket allow, no allow that names a protected path, sudo or loopback; file rules only
# under the account's own home or its private /tmp. Single-value keys (modes) are refused above:
# a drop-in must not change defaultMode, disableAutoMode or the managed-only switches.
bad = ("sudo", "127.", "localhost", "/etc/", "/home/magnus", "/var/lib/", "credentials", ".env", ".key")
for r in (p.get("allow") or []) if ok else []:
    tool, arg = rule.match(r).groups()
    ok = ok and not arg.startswith("*") and not any(b in arg for b in bad)
    if tool in ("Edit", "Read"):
        ok = ok and (arg.startswith("~/") or arg.startswith("//tmp/")) and ".." not in arg
sys.exit(0 if ok else 1)
PY
else
  ! test -e "$pd" || fail "$pd exists without a recorded digest"
fi
POLICY
sudo chown root:root "$ETC/check-policy.sh"; sudo chmod 0755 "$ETC/check-policy.sh"
sudo "$ETC/check-policy.sh" || { echo "ABORT: host policy check failed; apply harden.sh first"; exit 1; }
REQUIRED_FILES=(/etc/gille-inference/gateway/gateway.env)
REQUIRED_DIRS=(/etc/gille-inference/gateway /var/lib/gille-inference/gateway/data /home/magnus /home/claude-op)
OPTIONAL_DIRS=(/var/lib/gille-inference/routing /var/lib/gille-inference-accounted /home/magnus/home-server-eval /home/krutrok)  # not /var/lib/gille-build-fixtures: public by design (docs/saga-m5-benchmark.md)
fail=0
check() { set +e; sudo -n -u "$ACCT" /bin/sh -c 'if test "$1" "$2"; then exit 10; else exit 20; fi' _ "$1" "$2"; local rc=$?; set -e
  case $rc in 20) ;; 10) echo "ACCESSIBLE ($3): $2"; fail=1 ;; *) echo "INCONCLUSIVE (rc=$rc): $2"; fail=1 ;; esac; }
for f in "${REQUIRED_FILES[@]}"; do sudo test -f "$f" || { echo "INCONCLUSIVE: $f missing"; fail=1; continue; }; check -r "$f" read; done
for d in "${REQUIRED_DIRS[@]}"; do sudo test -d "$d" || { echo "INCONCLUSIVE: $d missing"; fail=1; continue; }; check -r "$d" list; check -x "$d" traverse; done
for d in "${OPTIONAL_DIRS[@]}"; do sudo test -d "$d" || continue; check -r "$d" list; check -x "$d" traverse; done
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
# tailscaled's LocalAPI can open connections as root for any local user, outside the UID and
# cgroup filters. The mount mask in the units is not enough (tailscaled recreates /run/tailscale
# on restart, and a unit may start first), so the account is denied the directory by ACL, re-applied
# by a tailscaled drop-in on every tailscaled start; every unit start and the guard require it.
command -v setfacl >/dev/null && command -v getfacl >/dev/null || { echo "ABORT: setfacl/getfacl missing (apt install acl)"; exit 1; }
TS_DROPIN=/etc/systemd/system/tailscaled.service.d/49-$ACCT-no-localapi.conf
if systemctl cat tailscaled.service >/dev/null 2>&1 || sudo test -e /run/tailscale; then
  sudo install -d -m 0755 "$(dirname "$TS_DROPIN")"
  printf '%s\n' "# INFER-591: $ACCT may not use the tailscaled LocalAPI (deploy/claude-op/project-rc.sh)." \
    '[Service]' "ExecStartPre=-$(command -v setfacl) -m u:$ACCT:--- /run/tailscale" | sudo tee "$TS_DROPIN" >/dev/null
  sudo chmod 0644 "$TS_DROPIN"
  sudo systemctl daemon-reload
fi
if sudo test -e /run/tailscale; then sudo setfacl -m "u:$ACCT:---" /run/tailscale; fi
echo "tailscaled socket denied"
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
nh=""
while read -r gw dev; do
  [[ $gw =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ && $dev =~ ^[A-Za-z0-9_.:-]+$ ]] \
    || { echo "ABORT: default route without gateway and device ($gw $dev)"; exit 1; }
  nh+="    meta skuid $UID_N oifname \"$dev\" rt ip nexthop $gw accept"$'\n'
done < <(ip -4 route show default | awk '{g = d = ""; for (i = 1; i < NF; i++) { if ($i == "via") g = $(i + 1); if ($i == "dev") d = $(i + 1) }; print g, d}' | sort -u)
[ -n "$nh" ] || { echo "ABORT: no IPv4 default route"; exit 1; }
sudo tee "$ETC/egress.nft" >/dev/null <<NFT
table inet $TABLE
delete table inet $TABLE
table inet $TABLE {
  chain out {
    type filter hook output priority 0; policy accept;
${dns}    meta skuid $UID_N fib daddr type local reject
    meta skuid $UID_N ip daddr { $BLOCKED_V4 } reject
    meta skuid $UID_N meta nfproto ipv6 reject
${nh}    meta skuid $UID_N reject
  }
}
NFT
# Optional root-owned Geotorget credential for mariefred (INFER-664): fail closed if present with
# wrong ownership, mode, or symlink; never read, print, or hash the secret contents.
CRED_UNIT_LINES=""
CRED_CHECK_LINES=""
if [ "$NAME" = mariefred ]; then
  CRED_SRC=$ETC/geotorget.cred
  if sudo test -e "$CRED_SRC" || sudo test -L "$CRED_SRC"; then
    sudo test -f "$CRED_SRC" && ! sudo test -L "$CRED_SRC" \
      && [ "$(sudo stat -c '%u %g %a' "$CRED_SRC")" = "0 0 400" ] \
      || { echo "ABORT: $CRED_SRC must be a regular non-symlink file owned by root:root with mode 0400"; exit 1; }
    CRED_UNIT_LINES="LoadCredential=geotorget:$CRED_SRC
Environment=MARIEFRED_GEOTORGET_CRED_FILE=%d/geotorget
"
    CRED_CHECK_LINES="test -f $CRED_SRC && test ! -L $CRED_SRC && [ \"\$(stat -c '%u %g %a' $CRED_SRC)\" = \"0 0 400\" ] || { echo \"$CRED_SRC must be a regular non-symlink root:root 0400 file\" >&2; exit 1; }"$'\n'
    echo "geotorget credential configured via LoadCredential ($CRED_SRC)"
  else
    echo "note: $CRED_SRC not installed; install it as 0400 root:root and re-run add mariefred to enable LoadCredential=geotorget"
  fi
fi
sudo tee "$ETC/check-egress.sh" >/dev/null <<CHK
#!/bin/sh
# Loads and verifies the egress rule and the folder before every start of $UNIT (INFER-591).
set -eu
mode=\${1:-start}
$ETC/check-policy.sh
/usr/sbin/nft -f $ETC/egress.nft
# nft prints the UID as a name when it resolves; accept either form.
rules=\$(/usr/sbin/nft list chain inet $TABLE out)
echo "\$rules" | grep -Eq 'meta skuid ("$ACCT"|$UID_N) reject\$'
echo "\$rules" | grep -Eq 'meta skuid ("$ACCT"|$UID_N) fib daddr type local reject'
echo "\$rules" | grep -Eq 'meta skuid ("$ACCT"|$UID_N) ip daddr \{ 10\.0\.0\.0/8, '
test "\$(id -u $ACCT)" = $UID_N
# Only the claude binary that add accepted (after the behavioural checks) may run; an update or a
# replaced file blocks every start and login until add is run again.
# The units execute only the root-owned copy that add installed; it must still be that build.
test "\$(stat -c '%u %a' $ETC/claude)" = "0 755" || { echo "$ETC/claude is not root-owned 0755" >&2; exit 1; }
test "\$(sha256sum $ETC/claude | cut -d' ' -f1)" = "\$(cat $ETC/claude.sha256)" \
  || { echo "claude binary differs from the accepted digest; re-run project-rc.sh add $NAME" >&2; exit 1; }
# The account's isolation must still be what add verified: no extra group, tailscaled denied.
test "\$(id -nG $ACCT)" = $ACCT || { echo "$ACCT has extra groups" >&2; exit 1; }
setpriv --reuid=$UID_N --regid=\$(id -g $ACCT) --clear-groups -- cat /etc/claude-code/managed-settings.json /etc/claude-op/rc-settings.json >/dev/null \
  || { echo "$ACCT cannot read the mandatory settings" >&2; exit 1; }
# INFER-621: Claude Code in the unit must be able to read the project allowlist (else it is ignored).
if [ -e $ETC/permissions.sha256 ]; then
  setpriv --reuid=$UID_N --regid=\$(id -g $ACCT) --clear-groups -- cat $DROPIN >/dev/null \
    || { echo "$ACCT cannot read its permission allowlist" >&2; exit 1; }
fi
${CRED_CHECK_LINES}if [ -e /run/tailscale ]; then
  getfacl -cp /run/tailscale 2>/dev/null | grep -Eqx "user:($ACCT|$UID_N):---" \
    || { echo "/run/tailscale lacks the ACL that denies $ACCT the tailscaled socket" >&2; exit 1; }
fi
d=$FOLDER
test -d "\$d" && test ! -L "\$d"
test "\$(realpath -e "\$d")" = "\$d"
test "\$(stat -c %u "\$d")" = $UID_N
avail=\$(awk '/^MemAvailable:/ {print \$2}' /proc/meminfo)
need=\$(( $(numfmt --from=iec "$MEM_MAX") / 1024 + $(numfmt --from=iec "$FLOOR") / 1024 ))
if [ "\$mode" = start ] || [ "\$mode" = unit ]; then
  [ "\$avail" -ge "\$need" ] || { echo "MemAvailable \$avail KiB < \$need KiB: not starting" >&2; exit 1; }
fi
if [ "\$mode" = unit ]; then
  # ExecStartPre runs inside the unit's own cgroup; prove it, then prove the kernel enforces the
  # cgroup address filter there (systemctl show reports IPAddressDeny even if the BPF program was
  # not attached). The probe runs as nobody, which no nft rule matches, so only the cgroup filter
  # can refuse it, and it must fail with EPERM (the filter's verdict), not a refusal or a timeout.
  grep -qx '0::/system.slice/$UNIT.service' /proc/self/cgroup || { echo "precheck is not inside $UNIT" >&2; exit 1; }
  # The effective kernel caps, on every start (a drop-in or a disabled controller would loosen them).
  cg=/sys/fs/cgroup/system.slice/$UNIT.service
  test "\$(cat \$cg/memory.max)" = $(numfmt --from=iec "$MEM_MAX") && test "\$(cat \$cg/memory.swap.max)" = 0 \
    && test "\$(cat \$cg/cpu.max)" = "$(( ${CPU_QUOTA%\%} * 1000 )) 100000" \
    || { echo "cgroup caps of $UNIT differ from the installed ones" >&2; exit 1; }
  probe() { setpriv --reuid=65534 --regid=65534 --clear-groups -- timeout 3 /bin/bash -c 'exec 3<>/dev/tcp/\$0/\$1' "\$1" "\$2" 2>&1; }
  rc=0; err=\$(probe 127.0.0.1 $BACKEND_PORT) || rc=\$?
  [ "\$rc" != 0 ] || { echo "cgroup filter not enforced: 127.0.0.1:$BACKEND_PORT reachable from $UNIT" >&2; exit 1; }
  case \$err in
    *"not permitted"*) ;;
    *) # The filter may instead drop the SYN until timeout (124). Accept that only if the SAME
       # probe to the SAME endpoint, as nobody in a scope outside this cgroup, connects: then only
       # this cgroup's filter can have dropped it.
       [ "\$rc" = 124 ] && systemd-run --scope --quiet --collect --unit="$UNIT-probe-\$\$" \
         setpriv --reuid=65534 --regid=65534 --clear-groups -- timeout 3 /bin/bash -c 'exec 3<>/dev/tcp/127.0.0.1/$BACKEND_PORT' >/dev/null 2>&1 \
         || { echo "cgroup filter not proven (rc=\$rc: \$err)" >&2; exit 1; } ;;
  esac
  # No unsolicited inbound connection may reach a socket of this unit, however its port was bound
  # (SocketBindDeny does not see an implicit bind by listen()). The rule names this start's cgroup,
  # so it is (re)loaded here, atomically, on every start.
  /usr/sbin/nft -f - <<NFTIN
table inet ${TABLE}_in
delete table inet ${TABLE}_in
table inet ${TABLE}_in {
  chain in {
    type filter hook input priority 0; policy accept;
    ct state new socket cgroupv2 level 2 "system.slice/$UNIT.service" drop
  }
}
NFTIN
  /usr/sbin/nft list chain inet ${TABLE}_in in | grep -q 'socket cgroupv2 level 2 .* drop' \
    || { echo "inbound rule for $UNIT not loaded" >&2; exit 1; }
fi
CHK
sudo tee "$ETC/guard.sh" >/dev/null <<GRD
#!/bin/bash
# Kills $UNIT when host MemAvailable drops below $FLOOR, when its egress table is gone, or when a
# process of $ACCT runs outside the unit (or its console unit) (INFER-591). cgroup.kill frees the
# job's memory at once; production model starts win over the job. The memory loop never forks and
# never waits on the scans, which run in their own loop; unreadable = kill, a dead scan loop = kill.
floor=\$(( $(numfmt --from=iec "$FLOOR") / 1024 ))
cg=/sys/fs/cgroup/system.slice/$UNIT.service
kill_unit() {  # \$1 reason, \$2 "memory" when the revive timer may restart the unit later
  echo "\$1: killing $UNIT"
  [ -w "\$cg/cgroup.kill" ] && echo 1 > "\$cg/cgroup.kill"
  systemctl stop --no-block $UNIT.service $CONSOLE.service || true
  # INFER-623: tell the project's next session what happened (no fork before the kill above).
  # The marker is empty after a memory kill (revive may restart) and holds "security" after any
  # other kill, which revive never clears or overrides. One log line per reason and guard run.
  if [ -n "\${2:-}" ]; then
    [ -s $STATE/revive ] || : > $STATE/revive
    [ "\$logged" = memory ] || printf '%(%FT%TZ)T guard killed the unit: %s; it restarts by itself once MemAvailable >= %s\\n' -1 "\$1" "$MEM_MAX + $FLOOR" >> $STATE/events.log
  else
    echo security > $STATE/revive
    [ "\$logged" = "\$1" ] || printf '%(%FT%TZ)T guard killed the unit: %s; it stays stopped until the operator re-applies it\\n' -1 "\$1" >> $STATE/events.log
  fi
  logged=\${2:-\$1}
}
logged=""
scan_loop() {
  # Every second, after a 5 s grace for the unit's own precheck to load the tables on start.
  sleep 5
  while :; do
    # Only once the unit is active, i.e. its precheck has loaded and verified the rules (a boot
    # start may wait for network-online first). The rules themselves, not just the table objects.
    if systemctl is-active --quiet $UNIT.service || [ -s \$cg/cgroup.procs ]; then
      /usr/sbin/nft list chain inet $TABLE out 2>/dev/null | grep -Eq 'meta skuid ("$ACCT"|$UID_N) reject\$' \
        || kill_unit "egress rules in $TABLE missing"
      /usr/sbin/nft list chain inet ${TABLE}_in in 2>/dev/null | grep -q 'socket cgroupv2 level 2 .* drop' \
        || kill_unit "inbound rule in ${TABLE}_in missing"
    fi
    if [ -e /run/tailscale ]; then
      getfacl -cp /run/tailscale 2>/dev/null | grep -Eqx "user:($ACCT|$UID_N):---" \
        || kill_unit "/run/tailscale lost the ACL denying $ACCT"
    fi
    # Processes of the account outside the unit (or its console unit) are killed through a pidfd
    # opened BEFORE the owner and cgroup are read, so a recycled PID is never signalled.
    python3 -I -c '
import os, re, signal, subprocess, sys
uid, project, allowed = sys.argv[1], sys.argv[2], tuple(sys.argv[3:])
job = re.compile(r"0::/m5jobs\.slice/m5jobs-" + project + r"\.slice/m5job-" + project
                 + r"-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.service")
isolated = {}
for name in os.listdir("/proc"):
    if not name.isdigit(): continue
    try:
        fd = os.pidfd_open(int(name))
    except OSError:
        continue
    try:
        with open(f"/proc/{name}/status") as f:
            if not any(l.split()[:2] == ["Uid:", uid] for l in f): continue
        with open(f"/proc/{name}/cgroup") as f: cg = f.read().strip()
        if cg in allowed or cg.startswith(allowed[0] + "/"): continue
        if job.fullmatch(cg):
            # INFER-604: its own queued job, run by m5-jobd, spared only when the job unit has its
            # own PID namespace (a job of an older daemon could reach this session through /proc).
            unit = cg.rsplit("/", 1)[1]
            if unit not in isolated:  # once per unit and scan, not per process
                r = subprocess.run(["systemctl", "show", "-p", "PrivatePIDs", "--value", "--", unit],
                                   capture_output=True, text=True, timeout=10)
                isolated[unit] = r.returncode == 0 and r.stdout.strip() == "yes"
            if isolated[unit]: continue
        signal.pidfd_send_signal(fd, signal.SIGKILL)
        print(f"killed pid {name} of uid {uid} outside its unit", flush=True)
    except (OSError, ProcessLookupError):
        pass
    finally:
        os.close(fd)
' $UID_N $NAME "0::/system.slice/$UNIT.service" "0::/system.slice/$CONSOLE.service" || kill_unit "process scan failed"
    sleep 1
  done
}
scan_loop &
scan=\$!
while :; do
  avail=""
  while read -r k v _; do [ "\$k" = MemAvailable: ] && { avail=\$v; break; }; done < /proc/meminfo
  if ! [[ \$avail =~ ^[0-9]+\$ ]] || [ "\$avail" -lt "\$floor" ]; then kill_unit "MemAvailable '\$avail' KiB < \$floor KiB" memory; fi
  kill -0 "\$scan" 2>/dev/null || { kill_unit "scan loop died"; exit 1; }
  sleep 0.2
done
GRD
echo "$CLAUDE_SHA" | sudo tee "$ETC/claude.sha256" >/dev/null
# The units execute this root-owned copy, never the project's writable launcher.
sudo install -o root -g root -m 0755 "$CLAUDE_BIN" "$ETC/claude.new" && sudo mv -f "$ETC/claude.new" "$ETC/claude"
[ "$(sudo sha256sum "$ETC/claude" | cut -d' ' -f1)" = "$CLAUDE_SHA" ] || { echo "ABORT: copied claude binary differs"; exit 1; }
sudo chown root:root "$ETC"/*; sudo chmod 0644 "$ETC/egress.nft" "$ETC/claude.sha256"; sudo chmod 0755 "$ETC/claude"; sudo chmod 0755 "$ETC/check-policy.sh" "$ETC/check-egress.sh" "$ETC/guard.sh"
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
# Workspace trust is recorded in the account's own config, never by starting an interactive agent
# session outside the unit. Only this one key for this one folder is set; anything else the server
# asks on first start is answered through "project-rc.sh console".
sudo -n -u "$ACCT" python3 -I - "$HOME_DIR/.claude.json" "$FOLDER" <<'PY' || { echo "ABORT: cannot record workspace trust for $FOLDER"; exit 1; }
import json, os, sys, tempfile
path, folder = sys.argv[1], sys.argv[2]
try:
    with open(path) as f: cfg = json.load(f)
except FileNotFoundError:
    cfg = {}
if not isinstance(cfg, dict): sys.exit(1)
projects = cfg.setdefault("projects", {})
if not isinstance(projects, dict): sys.exit(1)
entry = projects.setdefault(folder, {})
if not isinstance(entry, dict): sys.exit(1)
entry["hasTrustDialogAccepted"] = True
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".claude.json.")
with os.fdopen(fd, "w") as f: json.dump(cfg, f, indent=2)
os.chmod(tmp, 0o600); os.replace(tmp, path)
PY
echo "workspace trust recorded for $FOLDER"

echo "== 5. System units"
for u in "$UNIT" "$GUARD"; do
  if sudo test -d "/etc/systemd/system/$u.service.d" && [ -n "$(sudo ls -A "/etc/systemd/system/$u.service.d")" ]; then
    echo "ABORT: drop-ins in /etc/systemd/system/$u.service.d; review them"; exit 1
  fi
done
PERMS_BIND="" START_CHECK=""
if sudo test -f "$DROPIN"; then
  # The server process itself runs the view check and then execs tmux, so the check sees exactly
  # the mount namespace the server and its sessions get.
  START_CHECK="/bin/sh -c '$ETC/check-view.sh && exec \"\$\$@\"' check-view "
  # Runs as the account INSIDE the unit's mount namespace before every start (no "+"): the server
  # starts only if Claude Code there sees exactly the reviewed allowlist on a read-only mount.
  sudo tee "$ETC/check-view.sh" >/dev/null <<VIEW
#!/bin/sh
set -eu
d=/etc/claude-code/managed-settings.d
test "\$(ls -A \$d)" = 50-project.json || { echo "unit sees other drop-ins in \$d" >&2; exit 1; }
want=\$(cat $ETC/permissions.sha256) && got=\$(sha256sum < \$d/50-project.json) && got=\${got%% *} \\
  || { echo "cannot read the allowlist or its digest" >&2; exit 1; }
[ \${#want} = 64 ] && [ "\$got" = "\$want" ] || { echo "unit does not see the reviewed allowlist" >&2; exit 1; }
case ",\$(findmnt -n -o OPTIONS --target \$d)," in *,ro,*) ;; *) echo "\$d is not read-only in the unit" >&2; exit 1 ;; esac
VIEW
  sudo chown root:root "$ETC/check-view.sh"; sudo chmod 0755 "$ETC/check-view.sh"
  PERMS_BIND="# INFER-621: the project's reviewed allowlist, visible to this unit only (read-only).
BindReadOnlyPaths=$DROPIN_DIR:/etc/claude-code/managed-settings.d
# No new namespaces: a child cannot mount another policy over it and start Claude Code there.
RestrictNamespaces=yes
"
fi
sudo tee "$GUARD_FILE" >/dev/null <<GUNIT
[Unit]
Description=Memory guard for $UNIT (INFER-591)
PartOf=$UNIT.service
[Service]
Type=simple
ExecStart=$ETC/guard.sh
Environment=TZ=UTC
StateDirectory=$UNIT
StateDirectoryMode=0755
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
sudo tee "$ETC/revive.sh" >/dev/null <<REV
#!/bin/bash
# INFER-623: restart $UNIT after a guard memory kill, once the host has memory again. Only when the
# guard left its marker (never after an operator stop or a security kill), the unit is still
# enabled, and no add/remove/login holds the project's lock.
set -eu
# Only an EMPTY marker (memory kill); "security" keeps the unit down until the operator re-applies.
[ -e $STATE/revive ] && [ ! -s $STATE/revive ] || exit 0
exec 8>/run/lock/claude-rc-$NAME.lock
flock -n 8 || exit 0
systemctl is-enabled --quiet $UNIT.service || { rm -f $STATE/revive; exit 0; }
if systemctl is-active --quiet $UNIT.service; then rm -f $STATE/revive; exit 0; fi
avail=\$(awk '/^MemAvailable:/ {print \$2}' /proc/meminfo)
need=\$(( $(numfmt --from=iec "$MEM_MAX") / 1024 + $(numfmt --from=iec "$FLOOR") / 1024 ))
[ "\$avail" -ge "\$need" ] || exit 0
if systemctl start $UNIT.service && sleep 15 && systemctl is-active --quiet $UNIT.service \\
  && [ ! -s $STATE/revive ]; then
  rm -f $STATE/revive
  printf '%s restarted by the revive timer (MemAvailable %s KiB); earlier sessions were archived, start a new one\\n' "\$(date -u +%FT%TZ)" "\$avail" >> $STATE/events.log
fi
REV
sudo chown root:root "$ETC/revive.sh"; sudo chmod 0755 "$ETC/revive.sh"
sudo tee "$REVIVE_FILE" >/dev/null <<RUNIT
[Unit]
Description=Restart $UNIT after a guard memory kill (INFER-623)
[Service]
Type=oneshot
ExecStart=$ETC/revive.sh
NoNewPrivileges=yes
RUNIT
sudo tee "$REVIVE_TIMER" >/dev/null <<RTIMER
[Unit]
Description=Check every 2 minutes whether $UNIT can be restarted (INFER-623)
[Timer]
OnBootSec=5min
OnUnitInactiveSec=2min
[Install]
WantedBy=timers.target
RTIMER
sudo chown root:root "$REVIVE_FILE" "$REVIVE_TIMER"; sudo chmod 0644 "$REVIVE_FILE" "$REVIVE_TIMER"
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
ExecStartPre=+$ETC/check-egress.sh unit
Environment=SHELL=/bin/bash
# The accepted binary is pinned by digest; an update would block the next start.
Environment=DISABLE_AUTOUPDATER=1
${CRED_UNIT_LINES}ProtectProc=invisible
NoNewPrivileges=yes
RestrictSUIDSGID=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
# No TCP/UDP listener at all; a project's own model server uses a UNIX socket in its private /tmp.
SocketBindDeny=any
PrivateTmp=yes
TemporaryFileSystem=/dev/shm:size=$SHM,mode=1777
InaccessiblePaths=-/run/tailscale
${PERMS_BIND}# cgroup BPF filter, independent of nftables: every local, private and tailnet address (backend,
# gateway, other services) stays refused even while the host firewall is flushed or reloading.
IPAddressDeny=127.0.0.0/8 10.0.0.0/8 100.64.0.0/10 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16 224.0.0.0/4 ::/0
IPAddressAllow=127.0.0.53 127.0.0.54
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
ExecStart=${START_CHECK}/usr/bin/tmux -S $SOCK new-session -d -s rc $ETC/claude remote-control --settings /etc/claude-op/rc-settings.json --name m5-$NAME --spawn worktree --capacity $CAPACITY --no-create-session-in-dir --permission-mode default
ExecStop=/usr/bin/tmux -S $SOCK kill-server
Restart=always
RestartSec=30
[Install]
WantedBy=multi-user.target
UNIT
sudo chown root:root "$UNIT_FILE" "$GUARD_FILE"; sudo chmod 0644 "$UNIT_FILE" "$GUARD_FILE"
current=$(sudo sha256sum "$ETC/egress.nft" "$ETC/claude.sha256" "$ETC/check-policy.sh" "$ETC/check-egress.sh" "$ETC/guard.sh" "$ETC/revive.sh" "$UNIT_FILE" "$GUARD_FILE" "$REVIVE_FILE" "$REVIVE_TIMER" \
  "$MS" /etc/claude-op/rc-settings.json $(sudo test -f "$DROPIN" && echo "$DROPIN $ETC/check-view.sh"))
sudo systemctl daemon-reload
for u in "$UNIT" "$GUARD" "$REVIVE.service" "$REVIVE.timer"; do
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
if [ -n "$CRED_UNIT_LINES" ]; then
  if unit_txt=$(systemctl cat "$UNIT"); then
    grep -Fxq "LoadCredential=geotorget:$CRED_SRC" <<<"$unit_txt" \
      || { echo "MISMATCH LoadCredential: unit does not declare geotorget:$CRED_SRC"; fail=1; }
    grep -Fxq "Environment=MARIEFRED_GEOTORGET_CRED_FILE=%d/geotorget" <<<"$unit_txt" \
      || { echo "MISMATCH Environment: unit does not declare MARIEFRED_GEOTORGET_CRED_FILE=%d/geotorget"; fail=1; }
  else
    echo "MISMATCH: systemctl cat failed for $UNIT"; fail=1
  fi
fi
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
# Every process of the account must be inside the unit or its own queued job (INFER-604, under
# the queue's ceiling): nothing of it runs uncapped.
for pid in $(pgrep -u "$UID_N" || true); do
  sudo test -e "/proc/$pid" || continue   # exited since pgrep
  sudo grep -Eq "^0::/(system\.slice/($UNIT\.service(/|\$)|$CONSOLE\.service\$)|m5jobs\.slice/m5jobs-$NAME\.slice/m5job-$NAME-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.service\$)" "/proc/$pid/cgroup" 2>/dev/null \
    || { ! sudo test -e "/proc/$pid" || { echo "MISMATCH: pid $pid of $ACCT runs outside $UNIT"; fail=1; }; }
done
# The tmux server is the unit's main process; read it from systemd, never through a root tmux
# client on the project's socket.
tmux_pid=$(systemctl show -p MainPID --value "$UNIT")
tmux_ok=0
if [ "${tmux_pid:-0}" -gt 0 ] && [ "$(sudo readlink "/proc/$tmux_pid/exe" 2>/dev/null)" = /usr/bin/tmux ] && sudo grep -Eq "^0::/system\.slice/$UNIT\.service\$" "/proc/$tmux_pid/cgroup"; then
  tmux_ok=1
  [ "$(sudo cat "/proc/$tmux_pid/oom_score_adj")" = 1000 ] || { echo "MISMATCH: tmux oom_score_adj"; fail=1; }
else
  echo "MISMATCH: the main process of $UNIT is not its tmux server inside the unit"; fail=1
fi
# INFER-621: inside the unit's mount namespace Claude Code must see exactly the installed
# allowlist (or, without one, the host's empty drop-in directory); on the host it stays empty.
# Only a verified tmux server of this unit: never nsenter into an unverified process.
if [ "$tmux_ok" = 1 ]; then
  if [ -n "$CRED_UNIT_LINES" ]; then
    # Ubuntu 26.04's Rust /usr/bin/test -r checks stat mode bits only and ignores systemd's
    # POSIX ACLs on /run/credentials/<unit>.service; open(O_RDONLY|O_NOFOLLOW) tests real
    # kernel access without reading any credential bytes into userspace.
    sudo nsenter -t "$tmux_pid" -m -- setpriv --reuid="$UID_N" --regid="$(id -g "$ACCT")" --clear-groups -- \
      /usr/bin/python3 -I -c 'import os, stat, sys
try:
    fd = os.open(sys.argv[1], os.O_RDONLY | os.O_NOFOLLOW)
except OSError:
    sys.exit(1)
try:
    st = os.fstat(fd)
finally:
    os.close(fd)
sys.exit(0 if stat.S_ISREG(st.st_mode) and st.st_size > 0 else 1)' "/run/credentials/$UNIT.service/geotorget" \
      || { echo "MISMATCH: /run/credentials/$UNIT.service/geotorget not readable by $ACCT inside $UNIT"; fail=1; }
    if proc_env=$(sudo cat "/proc/$tmux_pid/environ" | tr '\0' '\n'); then
      grep -Fxq "MARIEFRED_GEOTORGET_CRED_FILE=/run/credentials/$UNIT.service/geotorget" <<<"$proc_env" \
        || { echo "MISMATCH: MARIEFRED_GEOTORGET_CRED_FILE not set inside $UNIT"; fail=1; }
    else
      echo "MISMATCH: failed to read /proc/$tmux_pid/environ"; fail=1
    fi
  fi
  if sudo test -f "$DROPIN"; then
    sudo nsenter -t "$tmux_pid" -m -- setpriv --reuid="$UID_N" --regid="$(id -g "$ACCT")" --clear-groups -- \
      cat /etc/claude-code/managed-settings.d/50-project.json >/dev/null 2>&1 \
      || { echo "MISMATCH: $ACCT cannot read its allowlist inside $UNIT"; fail=1; }
    case ",$(sudo nsenter -t "$tmux_pid" -m -- findmnt -n -o OPTIONS --target /etc/claude-code/managed-settings.d 2>/dev/null)," in
      *,ro,*) ;; *) echo "MISMATCH: the allowlist mount in $UNIT is not read-only"; fail=1 ;;
    esac
  fi
  seen=$(sudo nsenter -t "$tmux_pid" -m -- sh -c 'd=/etc/claude-code/managed-settings.d; test -d "$d" || exit 0; for f in "$d"/* "$d"/.[!.]*; do test -e "$f" && echo "$(basename "$f") $(sha256sum < "$f" | cut -d" " -f1)"; done; exit 0' 2>/dev/null || echo "?")
  if sudo test -f "$DROPIN"; then
    want_seen="50-project.json $(sudo cat "$ETC/permissions.sha256")"
  else
    want_seen=""
  fi
  [ "$seen" = "$want_seen" ] || { echo "MISMATCH: unit sees managed-settings.d '$seen', want '$want_seen'"; fail=1; }
fi
if sudo test -e /etc/claude-code/managed-settings.d; then
  host_d=$(sudo find /etc/claude-code/managed-settings.d -mindepth 1 -maxdepth 1 -print -quit) || host_d="?"
  [ -z "$host_d" ] || { echo "MISMATCH: host managed-settings.d is not empty or unreadable"; fail=1; }
fi
[ "$fail" = 0 ] || { echo "ABORT: verification failed"; exit 1; }
printf '%s\n' "$current" | sudo tee "$APPLIED" >/dev/null
# Enable at boot only after every check and the start have succeeded.
sudo systemctl enable "$UNIT"
sudo systemctl enable --now "$REVIVE.timer"
systemctl is-active "$UNIT" || { echo "ABORT: $UNIT stopped after verification"; exit 1; }
trap - EXIT
echo "== Done. It shows up as Remote Control environment 'm5-$NAME'. To look at the server's"
echo "   terminal or answer a first-start question (Ctrl-b d to detach):"
echo "   bash deploy/claude-op/project-rc.sh console $NAME"
