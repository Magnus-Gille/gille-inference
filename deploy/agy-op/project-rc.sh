#!/bin/bash
# Give an approved project its own hardened, resource-capped Antigravity CLI (agy)
# Remote Control server on the M5, under its OWN service account (INFER-664 Stage 2).
# Runbook: docs/m5-onbox-remote-control.md, "Mariefred-LiDAR (Stage 2: agy-rc-mariefred)".
#
# Live-verified on M5 (agy 1.6.2, 2026-12-22):
#   - `agy login --no-browser` falls back cleanly from missing desktop keyring to
#     ~/.gemini/antigravity-cli/antigravity-oauth-token-unified (0600).
#   - `agy --no-server --remote-control` runs inside a hardened systemd system unit
#     (no systemd --user, no linger) under NoNewPrivileges=yes, PrivateDevices=yes,
#     RestrictNamespaces=yes, and IPAddressDeny=127.0.0.0/8 (DNS stub allowed).
#   - Even with --no-server, agy binds an internal listener on 127.0.0.1:0, so the
#     unit needs SocketBindDeny=any + SocketBindAllow=ipv4:tcp; IPAddressDeny and
#     egress.nft / ${TABLE}_in keep loopback, LAN, tailnet, and unsolicited inbound blocked.
#
# Run as the admin user on the host, after preparing the account (see the runbook):
#   bash deploy/agy-op/project-rc.sh add <name>      install/re-apply, verify and start
#   bash deploy/agy-op/project-rc.sh remove <name>   stop, disable and delete the unit and rules
#   bash deploy/agy-op/project-rc.sh console <name>  look at / answer the server's terminal
#   bash deploy/agy-op/project-rc.sh login <name>    renew the account's Google OAuth login (stops the unit)
set -euo pipefail
export LC_ALL=C
usage() { echo "usage: $0 add|remove|console|login <name>"; exit 2; }
[ $# -eq 2 ] || usage
ACTION=$1 NAME=$2
case $ACTION in add|remove|console|login) ;; *) usage ;; esac
[[ $NAME =~ ^[a-z][a-z0-9]{0,15}$ ]] && [ "$NAME" != op ] || { echo "ABORT: '$NAME' is not an approved project (invalid name)"; exit 1; }

# Allow-list: name -> caps + m5-jobs queue key (no hyphens; must match m5-jobd NAME_RE).
case $NAME in
  mariefred) # INFER-664 Stage 2: mariefred-lidar via agy CLI; heavy pilot runs go through
             # m5-jobs queue key `mariefredagy` (`mariefred-pilot`) once its route is live.
    MEM_HIGH=5G MEM_MAX=6G CPU_QUOTA=1600% SHM=1G FLOOR=8G JOB_KEY=mariefredagy ;;
  *) if [ "$ACTION" != remove ]; then
       echo "ABORT: '$NAME' is not an approved project (see the allow-list in $0)"; exit 1
     fi
     JOB_KEY="${NAME}agy" ;;
esac

ACCT=agy-$NAME
HOME_DIR=/home/$ACCT
FOLDER=$HOME_DIR/work/$NAME
UNIT=agy-rc-$NAME
GUARD=$UNIT-guard
CONSOLE=$UNIT-console
UNIT_FILE=/etc/systemd/system/$UNIT.service
GUARD_FILE=/etc/systemd/system/$GUARD.service
ETC=/etc/agy-op/projects/$NAME
TABLE=agy_rc_$NAME
SOCK=/run/$UNIT/tmux.sock
APPLIED=$ETC/applied.sha256
STATE=/var/lib/$UNIT
REVIVE=$UNIT-revive
REVIVE_FILE=/etc/systemd/system/$REVIVE.service
REVIVE_TIMER=/etc/systemd/system/$REVIVE.timer
PERMS_REL=deploy/agy-op/projects/$NAME.json
SETTINGS_FILE=$ETC/settings.json
TOKEN_REL=.gemini/antigravity-cli/antigravity-oauth-token-unified
GATEWAY_PORT=${GATEWAY_PORT:-8080}
BACKEND_PORT=${BACKEND_PORT:-8091}
BLOCKED_V4='10.0.0.0/8, 100.64.0.0/10, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16, 224.0.0.0/4, 255.255.255.255'

sudo -n true || { echo "ABORT: passwordless sudo is required for the checks"; exit 1; }

# INFER-604 / INFER-622: small interactive cap applies only once the running m5-jobd confirms
# it will accept this account's command and workdir (non-mutating can-submit).
queue_route() {  # $1 policy key, $2 account, $3 command name, $4 command path
  systemctl is-active --quiet m5-jobd.service || return 1
  sudo test -x "$4" && [ "$(sudo stat -c %u "$4")" = 0 ] || return 1
  local out
  out=$(sudo -u "$2" /usr/local/bin/m5-job can-submit "$3" 2>/dev/null) || return 1
  printf '%s' "$out" | /usr/bin/python3 -I -c 'import json, sys
key, cmd, exe = sys.argv[1:4]
d = json.load(sys.stdin)
sys.exit(0 if d.get("ok") is True and d.get("project") == key and d.get("command") == cmd and d.get("exe") == exe else 1)' "$1" "$3" "$4" 2>/dev/null
}

disable_all() {
  local u
  for u in "$REVIVE.timer" "$UNIT" "$GUARD"; do
    if [ "$(systemctl show -p LoadState --value "$u" 2>/dev/null)" != not-found ]; then
      sudo systemctl disable --now "$u" || return 1
    fi
    ! systemctl is-active --quiet "$u" || return 1
  done
}

if [ "$ACTION" = console ]; then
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

exec 8>"/run/lock/agy-rc-$NAME.lock"
flock -n 8 || { echo "ABORT: another add/remove/login for $NAME is running"; exit 1; }

if [ "$ACTION" = login ]; then
  sudo test -d "$ETC" || { echo "ABORT: no installed project '$NAME'"; exit 1; }
  disable_all || { echo "ABORT: could not stop $UNIT"; exit 1; }
  sudo "$ETC/check-egress.sh" login || { echo "ABORT: egress policy or accepted binary check failed"; exit 1; }
  echo "logging in as $ACCT (open the URL in your browser and paste the code); afterwards restart with:"
  ap_hint=""
  if sudo test -f "$ETC/always-proceed-accepted"; then ap_hint="ACCEPT_AGY_ALWAYS_PROCEED=$NAME "; fi
  echo "  ${ap_hint}ACCEPT_UNPROMPTED_PUSH=$(sudo cat "$ETC/push-accepted" 2>/dev/null) ACCEPT_AGY_SHA256=$(sudo cat "$ETC/agy.sha256") bash $0 add $NAME"
  sudo systemd-run --pty --wait --collect --quiet --unit="$UNIT-login" \
    --uid="$ACCT" --gid="$ACCT" -E TERM=xterm-256color -E HOME="$HOME_DIR" --working-directory="$HOME_DIR" \
    -p MemoryMax=1G -p MemorySwapMax=0 -p TasksMax=64 -p CPUQuota=100% \
    -p "IPAddressDeny=127.0.0.0/8 10.0.0.0/8 100.64.0.0/10 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16 224.0.0.0/4 ::/0" \
    -p "IPAddressAllow=127.0.0.53 127.0.0.54" \
    -p SocketBindDeny=any -p SocketBindAllow=ipv4:tcp \
    -p NoNewPrivileges=yes -p RestrictSUIDSGID=yes -p PrivateDevices=yes -p PrivateTmp=yes \
    -p ProtectSystem=strict -p ReadWritePaths="$HOME_DIR" -p ProtectProc=invisible \
    -p RestrictNamespaces=yes \
    -p InaccessiblePaths=-/run/tailscale \
    "$ETC/agy" login --no-browser
  exit $?
fi

if [ "$ACTION" = remove ]; then
  sudo test -d "$ETC" || { echo "ABORT: no installed project '$NAME' ($ETC missing); nothing changed"; exit 1; }
  echo "== Removing $UNIT (open sessions will be ended)"
  disable_all || { echo "ABORT: could not stop/disable $UNIT; nothing deleted"; exit 1; }
  sudo systemctl stop "$CONSOLE" 2>/dev/null || true
  sudo rm -f "$UNIT_FILE" "$GUARD_FILE" "$REVIVE_FILE" "$REVIVE_TIMER"
  sudo systemctl daemon-reload
  if id "$ACCT" >/dev/null 2>&1; then sudo usermod -L -s /usr/sbin/nologin "$ACCT"; fi
  echo "== Done. $ACCT is locked; its home, egress table and denials are left in place. Delete with:"
  echo "   sudo nft delete table inet $TABLE 2>/dev/null; sudo nft delete table inet ${TABLE}_in 2>/dev/null"
  echo "   sudo rm -f /etc/ssh/sshd_config.d/49-$ACCT.conf /etc/systemd/system/user-$(id -u "$ACCT" 2>/dev/null || echo '<uid>').slice.d/49-$ACCT.conf"
  echo "   sudo rm -f /etc/systemd/system/tailscaled.service.d/49-$ACCT-no-localapi.conf; sudo setfacl -x u:$ACCT /run/tailscale 2>/dev/null"
  echo "   sudo rm -rf $ETC $STATE && sudo systemctl daemon-reload && sudo userdel -r $ACCT"
  exit 0
fi

# Refuse symlinks on any root-managed path touched below.
for f in /etc/agy-op /etc/agy-op/projects "$ETC" "$APPLIED" "$SETTINGS_FILE" "$ETC/permissions.sha256" \
  "$ETC/push-accepted" "$ETC/always-proceed-accepted" "$ETC/check-policy.sh" "$ETC/check-egress.sh" "$ETC/check-view.sh" "$ETC/start-agy.sh" "$ETC/guard.sh" "$ETC/egress.nft" \
  "$ETC/agy" "$ETC/agy.sha256" "$ETC/revive.sh" "$STATE" "$STATE/events.log" "$STATE/revive"; do
  ! sudo test -L "$f" || { echo "ABORT: $f is a symlink"; exit 1; }
done

if systemctl is-active --quiet "$UNIT"; then
  n=$( { sudo find /sys/fs/cgroup/system.slice/"$UNIT".service -name cgroup.procs -exec cat {} + 2>/dev/null || true; } \
      | while read -r pid; do cat "/proc/$pid/comm" 2>/dev/null || true; done | { grep -cx agy || true; })
  if [ "$n" -gt 0 ] && [ "${ALLOW_SESSION_INTERRUPT:-}" != 1 ]; then
    echo "ABORT: $UNIT has $n active agy process(es); they would be stopped mid-step."
    echo "       Warn the project first, then re-run with ALLOW_SESSION_INTERRUPT=1."
    exit 1
  fi
fi
if sudo test -d "$STATE"; then
  printf '%s planned restart by agy-op/project-rc.sh %s (operator); running work in the unit was stopped\n' \
    "$(date -u +%FT%TZ)" "$ACTION" | sudo tee -a "$STATE/events.log" >/dev/null
  sudo rm -f "$STATE/revive"
fi

trap 'echo "aborting: stopping and disabling $UNIT"; disable_all || true; sudo rm -f "$APPLIED"' EXIT
if systemctl is-active --quiet "$UNIT" || systemctl is-active --quiet "$GUARD"; then
  echo "stopping the running $UNIT for re-apply"
fi
disable_all || { echo "ABORT: could not stop $UNIT"; exit 1; }
sudo rm -f "$APPLIED"

if [ "$NAME" = mariefred ] && ! queue_route mariefredagy agy-mariefred pilot /usr/local/lib/m5-jobs/bin/mariefred-pilot; then
  echo "WARNING: mariefredagy has no working M5 job-queue route yet (m5-jobd, policy, mariefred-pilot); keeping the pre-queue caps (24G)"
  MEM_HIGH=22G MEM_MAX=24G SHM=2G FLOOR=16G
fi

echo "== 0. Account"
id "$ACCT" >/dev/null 2>&1 || { echo "ABORT: account $ACCT missing; create it as in the runbook"; exit 1; }
UID_N=$(id -u "$ACCT")
[[ $UID_N =~ ^[0-9]+$ ]] && [ "$UID_N" -ge 100 ] \
  || { echo "ABORT: unexpected UID $UID_N for $ACCT"; exit 1; }
if id claude-op >/dev/null 2>&1 && [ "$UID_N" = "$(id -u claude-op)" ]; then
  echo "ABORT: $ACCT shares UID with claude-op"; exit 1
fi
[ "$(id -nG "$ACCT")" = "$ACCT" ] || { echo "ABORT: $ACCT has extra groups"; exit 1; }
set +e; sudo_l=$(sudo -n -l -U "$ACCT" 2>&1); set -e
case $sudo_l in *"is not allowed to run sudo"*) ;; *) echo "ABORT: $ACCT may run sudo"; exit 1 ;; esac
[ "$(sudo stat -c '%u %a' "$HOME_DIR")" = "$UID_N 750" ] || { echo "ABORT: $HOME_DIR must be owned by $ACCT with mode 750"; exit 1; }
sudo test -x "$HOME_DIR/.local/bin/agy" || { echo "ABORT: agy not installed for $ACCT"; exit 1; }
AGY_BIN=$(sudo realpath -e "$HOME_DIR/.local/bin/agy")
AGY_SHA=$(sudo sha256sum "$AGY_BIN" | cut -d' ' -f1)
echo "agy binary $AGY_BIN sha256 $AGY_SHA"
[ "${ACCEPT_AGY_SHA256:-}" = "$AGY_SHA" ] \
  || { echo "ABORT: set ACCEPT_AGY_SHA256=$AGY_SHA once this build has passed the checks"; exit 1; }
TOKEN_PATH=$HOME_DIR/$TOKEN_REL
sudo test -f "$TOKEN_PATH" && ! sudo test -L "$TOKEN_PATH" \
  && [ "$(sudo stat -c '%u %a' "$TOKEN_PATH")" = "$UID_N 600" ] \
  || { echo "ABORT: $ACCT is not logged in (expected 0600 non-symlink $TOKEN_PATH via agy login --no-browser)"; exit 1; }
for v in GEMINI_API_KEY GOOGLE_API_KEY; do
  ! sudo grep -qs "$v" "$HOME_DIR/.bashrc" "$HOME_DIR/.profile" || { echo "ABORT: $v set in $ACCT's shell profile"; exit 1; }
done
for f in .ssh/authorized_keys .ssh/authorized_keys2 .rhosts .shosts; do
  ! sudo test -e "$HOME_DIR/$f" || { echo "ABORT: $HOME_DIR/$f exists; the account must not accept logins"; exit 1; }
done
echo "account OK"

echo "== 1. Project policy settings and OS boundary"
sudo install -d -o root -g root -m 0755 /etc/agy-op /etc/agy-op/projects "$ETC"
REPO_TOP=$(git -C "$(dirname "$(readlink -f "$0")")" rev-parse --show-toplevel 2>/dev/null) \
  || { echo "ABORT: run project-rc.sh from a git checkout of gille-inference"; exit 1; }
HEAD_SHA=$(git -C "$REPO_TOP" rev-parse --verify HEAD^{commit}) || { echo "ABORT: cannot resolve HEAD"; exit 1; }
PERMS_SRC=$REPO_TOP/$PERMS_REL
tracked=$(git -C "$REPO_TOP" ls-tree --name-only "$HEAD_SHA" -- "$PERMS_REL") \
  || { echo "ABORT: cannot read $PERMS_REL from $HEAD_SHA"; exit 1; }
[ -n "$tracked" ] || { echo "ABORT: $PERMS_REL is not committed at $HEAD_SHA"; exit 1; }
flags=$(git -C "$REPO_TOP" ls-files -v -- "$PERMS_REL") || { echo "ABORT: git ls-files failed"; exit 1; }
[ -f "$PERMS_SRC" ] && [ ! -L "$PERMS_SRC" ] && git -C "$REPO_TOP" diff --quiet "$HEAD_SHA" -- "$PERMS_REL" \
  && ! printf '%s\n' "$flags" | grep -qE '^[a-zS] ' \
  || { echo "ABORT: $PERMS_REL differs from $HEAD_SHA (or is marked assume-unchanged/skip-worktree)"; exit 1; }

# Verify push URL matches ACCEPT_UNPROMPTED_PUSH with no insteadOf rewrites.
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

tmp_src=$(mktemp)
git -C "$REPO_TOP" show "$HEAD_SHA:$PERMS_REL" > "$tmp_src" || { rm -f "$tmp_src"; echo "ABORT: cannot read $PERMS_REL"; exit 1; }
src_sha=$(sha256sum "$tmp_src" | cut -d' ' -f1)
sudo rm -f "$ETC/permissions.sha256"
sudo install -o root -g root -m 0644 "$tmp_src" "$SETTINGS_FILE.new" \
  || { rm -f "$tmp_src"; echo "ABORT: cannot copy $PERMS_REL"; exit 1; }
rm -f "$tmp_src"
sudo mv -f "$SETTINGS_FILE.new" "$SETTINGS_FILE" || { echo "ABORT: cannot install $SETTINGS_FILE"; exit 1; }
[ "$(sudo sha256sum "$SETTINGS_FILE" | cut -d' ' -f1)" = "$src_sha" ] \
  || { echo "ABORT: installed settings differ from $HEAD_SHA:$PERMS_REL"; exit 1; }
echo "$src_sha" | sudo tee "$ETC/permissions.sha256" >/dev/null
echo "$slug" | sudo tee "$ETC/push-accepted" >/dev/null
sudo chmod 0644 "$ETC/permissions.sha256" "$ETC/push-accepted"
AP_MARKER="$ETC/always-proceed-accepted"
sudo rm -f "$AP_MARKER"
tool_perm=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1])).get("toolPermission",""))' "$SETTINGS_FILE")
if [ "$tool_perm" = "always-proceed" ]; then
  [ "${ACCEPT_AGY_ALWAYS_PROCEED:-}" = "$NAME" ] \
    || { echo "ABORT: $PERMS_REL sets toolPermission=always-proceed (ADR-010 owner exception): unmatched commands run unprompted and can read account credentials or push to unprotected main. If accepted for $NAME, set ACCEPT_AGY_ALWAYS_PROCEED=$NAME"; exit 1; }
  echo "$NAME" | sudo tee "$AP_MARKER" >/dev/null
  sudo chown root:root "$AP_MARKER"
  sudo chmod 0644 "$AP_MARKER"
  AP_NOTE="; always-proceed accepted for $NAME (ADR-010)"
else
  AP_NOTE=""
fi
echo "project agy settings: $HEAD_SHA:$PERMS_REL ($src_sha); unprompted push accepted for $slug$AP_NOTE"

sudo tee "$ETC/check-policy.sh" >/dev/null <<'POLICY'
#!/bin/sh
# Per-project Antigravity CLI policy check (INFER-664 Stage 2).
# NOTE: --settings $SETTINGS_FILE is documented by Antigravity as session-scoped override of
# settings.json keys, while /etc/antigravity/admin_settings.json is not yet live-verified on M5.
# Tool-approval rules here are defence-in-depth; OS UID/cgroup IPAddressDeny, egress.nft,
# inbound cgroup nft, guard.sh, and scoped tokens (plus branch protection where enabled; not on
# mariefred-lidar) are the hard boundaries.
set -eu
pe=$(dirname "$0")
acct=$(basename "$pe")
acct="agy-$acct"
sf=$pe/settings.json
fail() { echo "policy check: $*" >&2; exit 1; }
for f in /etc/agy-op /etc/agy-op/projects "$pe" "$pe/permissions.sha256" "$sf"; do
  test ! -L "$f" || fail "$f is a symlink"
  test "$(stat -c '%u %g' "$f")" = "0 0" || fail "$f is not owned by root:root"
  test $(( 0$(stat -c '%a' "$f") & 022 )) = 0 || fail "$f is group- or other-writable"
done
test -f "$sf" || fail "$sf missing"
if [ -e "$pe/always-proceed-accepted" ] || [ -L "$pe/always-proceed-accepted" ]; then
  test ! -L "$pe/always-proceed-accepted" || fail "$pe/always-proceed-accepted is a symlink"
  test "$(stat -c '%u %g' "$pe/always-proceed-accepted")" = "0 0" || fail "$pe/always-proceed-accepted is not owned by root:root"
  test $(( 0$(stat -c '%a' "$pe/always-proceed-accepted") & 022 )) = 0 || fail "$pe/always-proceed-accepted is group- or other-writable"
fi
test "$(sha256sum "$sf" | cut -d' ' -f1)" = "$(cat "$pe/permissions.sha256")" \
  || fail "project settings differ from the digest add installed"
python3 -I - "$sf" "$acct" <<'PY' || fail "project settings break the agy-op safety contract"
import json, os, re, sys
s = json.load(open(sys.argv[1]))
acct = sys.argv[2]
acct_home = f"/home/{acct}"
name = acct[len("agy-"):]
job_work = f"/var/lib/m5-jobs/work/{name}agy"
if not isinstance(s, dict): sys.exit(1)
if set(s) != {"agentMode", "toolPermission", "allowNonWorkspaceAccess", "sharedServer", "permissions"}: sys.exit(1)
if s["agentMode"] != "" or s["toolPermission"] not in ("request-review", "always-proceed"): sys.exit(1)
if s["toolPermission"] == "always-proceed":
    marker = os.path.join(os.path.dirname(sys.argv[1]), "always-proceed-accepted")
    if not os.path.isfile(marker) or os.path.islink(marker): sys.exit(1)
    if open(marker).read().strip() != name: sys.exit(1)
if s["allowNonWorkspaceAccess"] is not False or s["sharedServer"] != "off": sys.exit(1)
p = s["permissions"]
if not isinstance(p, dict) or not p or not (set(p) <= {"allow", "ask", "deny"}): sys.exit(1)
rules = [r for k in ("allow", "ask", "deny") for r in (p.get(k) or [])]
if not all(isinstance(p.get(k, []), list) for k in p) or not all(type(r) is str for r in rules): sys.exit(1)
rule = re.compile(r"^(command|read_file|write_file|read_url|execute_url|download_url|mcp)\((.+)\)$")
if not all(rule.match(r) for r in rules): sys.exit(1)
bad = ("sudo", "127.", "localhost", "/etc/", "/home/magnus", "credentials", ".env", ".key")
lit_cmd = re.compile(r"^[A-Za-z0-9_/-]+$")
safe_arg = re.compile(r"^[A-Za-z0-9_/:=-]+(?:\[[0-9A-Za-z_-]+\]\+)?$")
job_cmd_re = re.compile(r"^" + re.escape(job_work) + r"/(?:[A-Za-z0-9._-]+/)*[A-Za-z0-9._-]+$")
mcp_allow_re = re.compile(r"^m5/(?:ask|job_status|job_result|list_jobs|list_models|model_status)$")
for r in (p.get("allow") or []):
    tool, arg = rule.match(r).groups()
    if arg.startswith("*") or any(b in arg for b in bad): sys.exit(1)
    if tool == "mcp" and not mcp_allow_re.match(arg): sys.exit(1)
    in_job = arg == job_work or arg.startswith(job_work + "/")
    if "/var/lib/" in arg:
        if ".." in arg: sys.exit(1)
        if tool in ("read_file", "write_file"):
            if not in_job: sys.exit(1)
        elif tool == "command":
            if arg.startswith("regex:") or len(arg.split()) != 1 or not job_cmd_re.match(arg):
                sys.exit(1)
        else:
            sys.exit(1)
    if tool == "command":
        norm = " ".join(arg.split())
        if norm in ("git", "git push"): sys.exit(1)
        if arg.startswith("regex:"):
            toks = arg[len("regex:"):].split()
            if len(toks) < 2 or not lit_cmd.match(toks[0]) or " ".join(toks) in ("git", "git push"):
                sys.exit(1)
            if not all(safe_arg.match(t) for t in toks[1:]):
                sys.exit(1)
    if tool in ("read_file", "write_file"):
        in_home = arg == acct_home or arg.startswith(acct_home + "/")
        in_tmp = arg == "/tmp" or arg.startswith("/tmp/")
        if not (in_home or in_tmp or in_job) or ".." in arg:
            sys.exit(1)
need_deny = {
    "command(sudo)",
    "command(curl http://127.0.0.1)",
    "command(curl http://localhost)",
    "command(git push origin main)",
    "command(git push --force)",
    "command(git push --mirror)",
    "command(git push --all)",
    "command(regex:git push .* main)",
    "command(regex:git push .* (-f|--force.*|--mirror|--all))",
    "command(regex:tix (-f.*|--f|--f=.*))",
    "command(regex:tix \\S+ (-f.*|--f|--f=.*))",
    "command(regex:tix (--p|--p=.*))",
    "command(regex:tix \\S+ (--p|--p=.*))",
    "command(regex:tix (comment|edit) -p.*)",
    "command(regex:tix new -p \\S+ -p.*)",
    "read_file(/etc/gille-inference)",
    "write_file(/etc/gille-inference)",
    "read_file(/var/lib/gille-inference)",
    "write_file(/var/lib/gille-inference)",
    "read_file(/home/magnus)",
    "write_file(/home/magnus)",
    "read_file(/run/credentials)",
    f"read_file({acct_home}/.ssh)",
    f"write_file({acct_home}/.ssh)",
    f"read_file({acct_home}/.gemini/antigravity-cli/antigravity-oauth-token-unified)",
    f"write_file({acct_home}/.gemini)",
}
if not (need_deny <= set(p.get("deny") or [])): sys.exit(1)
sys.exit(0)
PY
POLICY
sudo chown root:root "$ETC/check-policy.sh"; sudo chmod 0755 "$ETC/check-policy.sh"
sudo "$ETC/check-policy.sh" || { echo "ABORT: policy check failed"; exit 1; }

REQUIRED_FILES=(/etc/gille-inference/gateway/gateway.env)
REQUIRED_DIRS=(/etc/gille-inference/gateway /var/lib/gille-inference/gateway/data /home/magnus)
OPTIONAL_DIRS=(/home/claude-op /var/lib/gille-inference/routing /var/lib/gille-inference-accounted /home/magnus/home-server-eval /home/krutrok)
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
if sudo test -e /etc/cron.allow; then
  ! sudo grep -qx "$ACCT" /etc/cron.allow || { echo "ABORT: $ACCT is listed in /etc/cron.allow"; exit 1; }
else
  sudo grep -qx "$ACCT" /etc/cron.deny 2>/dev/null || echo "$ACCT" | sudo tee -a /etc/cron.deny >/dev/null
fi
if sudo test -e /etc/at.allow; then
  ! sudo grep -qx "$ACCT" /etc/at.allow || { echo "ABORT: $ACCT is listed in /etc/at.allow"; exit 1; }
elif sudo test -e /etc/at.deny; then
  sudo grep -qx "$ACCT" /etc/at.deny || echo "$ACCT" | sudo tee -a /etc/at.deny >/dev/null
fi
sudo install -d -m 0755 /etc/polkit-1/rules.d
POLKIT_RULE=/etc/polkit-1/rules.d/49-$ACCT-no-linger.rules
sudo tee "$POLKIT_RULE" >/dev/null <<RULE
// INFER-664: $ACCT may not enable linger (a user manager outside its capped unit).
polkit.addRule(function(action, subject) {
  if ((action.id == "org.freedesktop.login1.set-self-linger" ||
       action.id == "org.freedesktop.login1.set-user-linger") && subject.user == "$ACCT") {
    return polkit.Result.NO;
  }
});
RULE
sudo chown root:root "$POLKIT_RULE"; sudo chmod 0644 "$POLKIT_RULE"
echo "schedulers and linger closed"

command -v setfacl >/dev/null && command -v getfacl >/dev/null || { echo "ABORT: setfacl/getfacl missing (apt install acl)"; exit 1; }
TS_DROPIN=/etc/systemd/system/tailscaled.service.d/49-$ACCT-no-localapi.conf
if systemctl cat tailscaled.service >/dev/null 2>&1 || sudo test -e /run/tailscale; then
  sudo install -d -m 0755 "$(dirname "$TS_DROPIN")"
  printf '%s\n' "# INFER-664: $ACCT may not use the tailscaled LocalAPI (deploy/agy-op/project-rc.sh)." \
    '[Service]' "ExecStartPre=-$(command -v setfacl) -m u:$ACCT:--- /run/tailscale" | sudo tee "$TS_DROPIN" >/dev/null
  sudo chmod 0644 "$TS_DROPIN"
  sudo systemctl daemon-reload
fi
if sudo test -e /run/tailscale; then sudo setfacl -m "u:$ACCT:---" /run/tailscale; fi
echo "tailscaled socket denied"

sudo usermod -L -s /usr/sbin/nologin "$ACCT"
[ "$(getent passwd "$ACCT" | cut -d: -f7)" = /usr/sbin/nologin ] || { echo "ABORT: $ACCT still has a login shell"; exit 1; }
SSHD_DROP=/etc/ssh/sshd_config.d/49-$ACCT.conf
if [ -d /etc/ssh/sshd_config.d ]; then
  printf '# INFER-664: project service account, no interactive login\nDenyUsers %s\n' "$ACCT" | sudo tee "$SSHD_DROP" >/dev/null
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
# Loads and verifies the egress rule, binary digest, and folder before every start of $UNIT (INFER-664).
set -eu
mode=\${1:-start}
$ETC/check-policy.sh
/usr/sbin/nft -f $ETC/egress.nft
rules=\$(/usr/sbin/nft list chain inet $TABLE out)
echo "\$rules" | grep -Eq 'meta skuid ("$ACCT"|$UID_N) reject\$'
echo "\$rules" | grep -Eq 'meta skuid ("$ACCT"|$UID_N) fib daddr type local reject'
echo "\$rules" | grep -Eq 'meta skuid ("$ACCT"|$UID_N) ip daddr \{ 10\.0\.0\.0/8, '
test "\$(id -u $ACCT)" = $UID_N
test "\$(stat -c '%u %a' $ETC/agy)" = "0 755" || { echo "$ETC/agy is not root-owned 0755" >&2; exit 1; }
test "\$(sha256sum $ETC/agy | cut -d' ' -f1)" = "\$(cat $ETC/agy.sha256)" \
  || { echo "agy binary differs from the accepted digest; re-run deploy/agy-op/project-rc.sh add $NAME" >&2; exit 1; }
test "\$(id -nG $ACCT)" = $ACCT || { echo "$ACCT has extra groups" >&2; exit 1; }
setpriv --reuid=$UID_N --regid=\$(id -g $ACCT) --clear-groups -- cat $SETTINGS_FILE >/dev/null \
  || { echo "$ACCT cannot read its project settings" >&2; exit 1; }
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
  grep -qx '0::/system.slice/$UNIT.service' /proc/self/cgroup || { echo "precheck is not inside $UNIT" >&2; exit 1; }
  cg=/sys/fs/cgroup/system.slice/$UNIT.service
  test "\$(cat \$cg/memory.max)" = $(numfmt --from=iec "$MEM_MAX") && test "\$(cat \$cg/memory.swap.max)" = 0 \
    && test "\$(cat \$cg/cpu.max)" = "$(( ${CPU_QUOTA%\%} * 1000 )) 100000" \
    || { echo "cgroup caps of $UNIT differ from the installed ones" >&2; exit 1; }
  probe() { setpriv --reuid=65534 --regid=65534 --clear-groups -- timeout 3 /bin/bash -c 'exec 3<>/dev/tcp/\$0/\$1' "\$1" "\$2" 2>&1; }
  rc=0; err=\$(probe 127.0.0.1 $BACKEND_PORT) || rc=\$?
  [ "\$rc" != 0 ] || { echo "cgroup filter not enforced: 127.0.0.1:$BACKEND_PORT reachable from $UNIT" >&2; exit 1; }
  case \$err in
    *"not permitted"*) ;;
    *) [ "\$rc" = 124 ] && systemd-run --scope --quiet --collect --unit="$UNIT-probe-\$\$" \
         setpriv --reuid=65534 --regid=65534 --clear-groups -- timeout 3 /bin/bash -c 'exec 3<>/dev/tcp/127.0.0.1/$BACKEND_PORT' >/dev/null 2>&1 \
         || { echo "cgroup filter not proven (rc=\$rc: \$err)" >&2; exit 1; } ;;
  esac
  # Block unsolicited inbound TCP connections to the unit's internal 127.0.0.1:0 listener.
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
# process of $ACCT runs outside the unit (or its console unit / isolated m5-jobs unit) (INFER-664).
floor=\$(( $(numfmt --from=iec "$FLOOR") / 1024 ))
cg=/sys/fs/cgroup/system.slice/$UNIT.service
kill_unit() {
  echo "\$1: killing $UNIT"
  [ -w "\$cg/cgroup.kill" ] && echo 1 > "\$cg/cgroup.kill"
  systemctl stop --no-block $UNIT.service $CONSOLE.service || true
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
  sleep 5
  while :; do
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
    python3 -I -c '
import os, re, signal, subprocess, sys
uid, job_key, allowed = sys.argv[1], sys.argv[2], tuple(sys.argv[3:])
job = re.compile(r"0::/m5jobs\.slice/m5jobs-" + job_key + r"\.slice/m5job-" + job_key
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
            unit = cg.rsplit("/", 1)[1]
            if unit not in isolated:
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
' $UID_N $JOB_KEY "0::/system.slice/$UNIT.service" "0::/system.slice/$CONSOLE.service" || kill_unit "process scan failed"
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

echo "$AGY_SHA" | sudo tee "$ETC/agy.sha256" >/dev/null
sudo install -o root -g root -m 0755 "$AGY_BIN" "$ETC/agy.new" && sudo mv -f "$ETC/agy.new" "$ETC/agy"
[ "$(sudo sha256sum "$ETC/agy" | cut -d' ' -f1)" = "$AGY_SHA" ] || { echo "ABORT: copied agy binary differs"; exit 1; }
sudo chown root:root "$ETC"/*
sudo chmod 0644 "$ETC/egress.nft" "$ETC/agy.sha256" "$ETC/permissions.sha256" "$ETC/push-accepted" "$SETTINGS_FILE"
sudo chmod 0755 "$ETC/agy" "$ETC/check-policy.sh" "$ETC/check-egress.sh" "$ETC/guard.sh"
sudo nft -f "$ETC/egress.nft"

probe() {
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
[ "$(sudo -u "$ACCT" git -C "$FOLDER" rev-parse --show-toplevel 2>/dev/null)" = "$FOLDER" ] \
  || { echo "ABORT: $FOLDER is not the top of a git work tree"; exit 1; }
echo "folder OK"

echo "== 5. System units"
for u in "$UNIT" "$GUARD"; do
  if sudo test -d "/etc/systemd/system/$u.service.d" && [ -n "$(sudo ls -A "/etc/systemd/system/$u.service.d")" ]; then
    echo "ABORT: drop-ins in /etc/systemd/system/$u.service.d; review them"; exit 1
  fi
done

sudo tee "$GUARD_FILE" >/dev/null <<GUNIT
[Unit]
Description=Memory guard for $UNIT (INFER-664)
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
# INFER-664: restart $UNIT after a guard memory kill, once the host has memory again.
set -eu
[ -e $STATE/revive ] && [ ! -s $STATE/revive ] || exit 0
exec 8>/run/lock/agy-rc-$NAME.lock
flock -n 8 || exit 0
systemctl is-enabled --quiet $UNIT.service || { rm -f $STATE/revive; exit 0; }
if systemctl is-active --quiet $UNIT.service; then rm -f $STATE/revive; exit 0; fi
avail=\$(awk '/^MemAvailable:/ {print \$2}' /proc/meminfo)
need=\$(( $(numfmt --from=iec "$MEM_MAX") / 1024 + $(numfmt --from=iec "$FLOOR") / 1024 ))
[ "\$avail" -ge "\$need" ] || exit 0
if systemctl start $UNIT.service && sleep 15 && systemctl is-active --quiet $UNIT.service \\
  && [ ! -s $STATE/revive ]; then
  rm -f $STATE/revive
  printf '%s restarted by the revive timer (MemAvailable %s KiB)\\n' "\$(date -u +%FT%TZ)" "\$avail" >> $STATE/events.log
fi
REV
sudo chown root:root "$ETC/revive.sh"; sudo chmod 0755 "$ETC/revive.sh"

sudo tee "$REVIVE_FILE" >/dev/null <<RUNIT
[Unit]
Description=Restart $UNIT after a guard memory kill (INFER-664)
[Service]
Type=oneshot
ExecStart=$ETC/revive.sh
NoNewPrivileges=yes
RUNIT
sudo tee "$REVIVE_TIMER" >/dev/null <<RTIMER
[Unit]
Description=Check every 2 minutes whether $UNIT can be restarted (INFER-664)
[Timer]
OnBootSec=5min
OnUnitInactiveSec=2min
[Install]
WantedBy=timers.target
RTIMER
sudo chown root:root "$REVIVE_FILE" "$REVIVE_TIMER"; sudo chmod 0644 "$REVIVE_FILE" "$REVIVE_TIMER"

sudo tee "$ETC/check-view.sh" >/dev/null <<VIEW
#!/bin/sh
# Runs as User=$ACCT inside the unit mount namespace (never as root!).
set -eu
sf=$SETTINGS_FILE
want=\$(cat $ETC/permissions.sha256) && got=\$(sha256sum < \$sf) && got=\${got%% *} \\
  || { echo "cannot read \$sf or its digest" >&2; exit 1; }
[ \${#want} = 64 ] && [ "\$got" = "\$want" ] || { echo "unit does not see the reviewed settings.json" >&2; exit 1; }
test -r "\$sf" || { echo "\$sf is not readable in the unit" >&2; exit 1; }
! test -w "\$sf" || { echo "\$sf must not be writable by the project account" >&2; exit 1; }
# Reset user settings.json as the account itself (never as root) so stale interactive overrides do not accumulate.
gem=$HOME_DIR/.gemini
cli=\$gem/antigravity-cli
user_cfg=\$cli/settings.json
for p in "\$gem" "\$cli" "\$user_cfg"; do
  test ! -L "\$p" || { echo "\$p must not be a symlink" >&2; exit 1; }
done
umask 077
mkdir -p "\$cli"
python3 -I - "\$user_cfg" <<'RESET'
import os, sys, tempfile
target = sys.argv[1]
parent = os.path.dirname(target)
fd, tmp = tempfile.mkstemp(dir=parent, prefix=".settings.json.")
try:
    os.write(fd, b"{}\n")
    os.fsync(fd)
finally:
    os.close(fd)
os.chmod(tmp, 0o600)
os.replace(tmp, target)
RESET
VIEW
sudo chown root:root "$ETC/check-view.sh"; sudo chmod 0755 "$ETC/check-view.sh"

sudo tee "$ETC/start-agy.sh" >/dev/null <<'START'
#!/bin/bash
# Starts agy on the account's latest conversation, so that a restart of the unit does not leave the
# owner in an empty one (INFER-683). Runs as the project account inside the unit; arguments go to agy.
# `agy --continue` is no use here: it picks the empty conversation that a start without an ID leaves.
set -u
agy=$(dirname "$0")/agy
tag=agy-rc-$(basename "$(dirname "$0")")
note() { logger -t "$tag" -- "$1" 2>/dev/null || true; }

id=$(timeout 20 /usr/bin/python3 -I - "$HOME/.gemini/antigravity-cli" 2> >(logger -t "$tag") <<'PICK'
import contextlib, os, re, sqlite3, sys
from urllib.parse import quote
base = sys.argv[1]
name = re.compile(r"([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.db")

def rows(path, query):
    uri = "file:" + quote(path) + "?mode=ro"
    with contextlib.closing(sqlite3.connect(uri, uri=True, timeout=2)) as db:
        return db.execute(query).fetchall()

# Subagent conversations are never resumed. A missing index or column excludes nothing.
try:
    nested = {r[0] for r in rows(os.path.join(base, "conversation_summaries.db"),
        "SELECT conversation_id FROM conversation_summaries WHERE nesting_depth > 0")}
except sqlite3.Error as e:
    nested = set()
    print(f"cannot tell subagent conversations apart: {e}", file=sys.stderr)

found = []
folder = os.path.join(base, "conversations")
for entry in os.listdir(folder) if os.path.isdir(folder) else []:
    m = name.fullmatch(entry)
    if not m or m[1] in nested: continue
    path = os.path.join(folder, entry)
    try:
        changed = os.stat(path).st_mtime_ns
        # Recent turns can be in the write-ahead log only. Merely opening a conversation leaves it empty.
        with contextlib.suppress(FileNotFoundError):
            wal = os.stat(path + "-wal")
            if wal.st_size: changed = max(changed, wal.st_mtime_ns)
        found.append((changed, m[1], path))
    except OSError:
        continue
for _, conversation, path in sorted(found, reverse=True):
    try:
        if rows(path, "SELECT EXISTS (SELECT 1 FROM steps)")[0][0]:
            print(conversation)
            break
    except sqlite3.Error as e:
        print(f"skipping unreadable conversation {conversation}: {e}", file=sys.stderr)
PICK
) || id=""

if [ -n "$id" ]; then
  note "resuming conversation $id"
  began=$SECONDS
  "$agy" "$@" --conversation "$id"
  rc=$?
  # A conversation that ends agy right away must not put the unit in a restart loop.
  if [ $((SECONDS - began)) -ge 60 ]; then exit "$rc"; fi
  note "agy exited with $rc while resuming $id; starting a new conversation"
else
  note "no earlier conversation to resume; starting a new one"
fi
exec "$agy" "$@"
START
sudo chown root:root "$ETC/start-agy.sh"; sudo chmod 0755 "$ETC/start-agy.sh"
START_CHECK="/bin/sh -c '$ETC/check-view.sh && exec \"\$\$@\"' check-view "

sudo tee "$UNIT_FILE" >/dev/null <<UNIT
[Unit]
Description=Antigravity CLI remote-control (m5, project $NAME)
After=network-online.target $GUARD.service
Wants=network-online.target
BindsTo=$GUARD.service
[Service]
Type=forking
User=$ACCT
Group=$ACCT
WorkingDirectory=$FOLDER
Environment=TERM=xterm-256color
Environment=HOME=$HOME_DIR
Environment=SHELL=/bin/bash
RuntimeDirectory=$UNIT
RuntimeDirectoryMode=0700
ExecStartPre=+$ETC/check-egress.sh unit
${CRED_UNIT_LINES}ProtectProc=invisible
NoNewPrivileges=yes
RestrictSUIDSGID=yes
RestrictNamespaces=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
# Live-verified on M5 (agy 1.6.2, 2026-12-22): even with --no-server, agy calls
# listen tcp 127.0.0.1:0, which cgroup SocketBind sees as port 0. Allow IPv4 TCP
# bind while IPAddressDeny + egress.nft + ${TABLE}_in block loopback/LAN/tailnet
# and unsolicited inbound connections.
SocketBindDeny=any
SocketBindAllow=ipv4:tcp
PrivateTmp=yes
TemporaryFileSystem=/dev/shm:size=$SHM,mode=1777
InaccessiblePaths=-/run/tailscale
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
ExecStart=${START_CHECK}/usr/bin/tmux -S $SOCK new-session -d -s rc $ETC/start-agy.sh --no-server --settings $SETTINGS_FILE --remote-control
ExecStop=/usr/bin/tmux -S $SOCK kill-server
Restart=always
RestartSec=30
[Install]
WantedBy=multi-user.target
UNIT
sudo chown root:root "$UNIT_FILE" "$GUARD_FILE"; sudo chmod 0644 "$UNIT_FILE" "$GUARD_FILE"

APPLIED_FILES=("$ETC/egress.nft" "$ETC/agy.sha256" "$ETC/check-policy.sh" "$ETC/check-egress.sh" "$ETC/check-view.sh" "$ETC/start-agy.sh" "$ETC/guard.sh" "$ETC/revive.sh" "$UNIT_FILE" "$GUARD_FILE" "$REVIVE_FILE" "$REVIVE_TIMER" "$SETTINGS_FILE")
if sudo test -f "$AP_MARKER"; then APPLIED_FILES+=("$AP_MARKER"); fi
current=$(sudo sha256sum "${APPLIED_FILES[@]}")
sudo systemctl daemon-reload
for u in "$UNIT" "$GUARD" "$REVIVE.service" "$REVIVE_TIMER"; do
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
want RestrictNamespaces yes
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
for pid in $(pgrep -u "$UID_N" || true); do
  sudo test -e "/proc/$pid" || continue
  sudo grep -Eq "^0::/(system\.slice/($UNIT\.service(/|\$)|$CONSOLE\.service\$)|m5jobs\.slice/m5jobs-$JOB_KEY\.slice/m5job-$JOB_KEY-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.service\$)" "/proc/$pid/cgroup" 2>/dev/null \
    || { ! sudo test -e "/proc/$pid" || { echo "MISMATCH: pid $pid of $ACCT runs outside $UNIT"; fail=1; }; }
done
tmux_pid=$(systemctl show -p MainPID --value "$UNIT")
if [ "${tmux_pid:-0}" -gt 0 ] && [ "$(sudo readlink "/proc/$tmux_pid/exe" 2>/dev/null)" = /usr/bin/tmux ] && sudo grep -Eq "^0::/system\.slice/$UNIT\.service\$" "/proc/$tmux_pid/cgroup"; then
  [ "$(sudo cat "/proc/$tmux_pid/oom_score_adj")" = 1000 ] || { echo "MISMATCH: tmux oom_score_adj"; fail=1; }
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
else
  echo "MISMATCH: the main process of $UNIT is not its tmux server inside the unit"; fail=1
fi
[ "$fail" = 0 ] || { echo "ABORT: verification failed"; exit 1; }
printf '%s\n' "$current" | sudo tee "$APPLIED" >/dev/null
sudo systemctl enable "$UNIT"
sudo systemctl enable --now "$REVIVE.timer"
systemctl is-active "$UNIT" || { echo "ABORT: $UNIT stopped after verification"; exit 1; }
trap - EXIT
echo "== Done. Run console to read the Remote Control link (Ctrl-b d to detach):"
echo "   bash deploy/agy-op/project-rc.sh console $NAME"
