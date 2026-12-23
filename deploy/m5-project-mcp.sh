#!/bin/bash
# Attach, inspect, or revoke a scoped M5 inference MCP entry for a hardened project account
# (agy-<project> or claude-<project>) over public HTTPS (INFER-665).
#
# Invariants:
#   - Never mints/rotates keys with admin or agent scope (only inference or ask).
#   - Never prints bearer tokens or passes them in argv/env.
#   - Never spawns any process as the project account (guard.sh-safe).
#   - Refuses symlinks on every managed path component under the project's home directory.
#   - Preserves existing mcpServers and Claude projects/workspace-trust keys.
#
# Usage (owner, needs sudo):
#   bash deploy/m5-project-mcp.sh attach <agy|claude> <project> [--scope inference|ask] [--rotate] [--url https://.../mcp]
#   bash deploy/m5-project-mcp.sh status <agy|claude> <project>
#   bash deploy/m5-project-mcp.sh revoke <agy|claude> <project>
set -euo pipefail
export LC_ALL=C

usage() {
  echo "usage: $0 attach <agy|claude> <project> [--scope inference|ask] [--rotate] [--url https://.../mcp]" >&2
  echo "       $0 status <agy|claude> <project>" >&2
  echo "       $0 revoke <agy|claude> <project>" >&2
  exit 2
}

[ $# -ge 3 ] || usage
ACTION=$1 HARNESS=$2 NAME=$3
shift 3

case $ACTION in attach|status|revoke) ;; *) usage ;; esac
case $HARNESS in agy|claude) ;; *) echo "ABORT: harness must be 'agy' or 'claude'"; exit 2 ;; esac
[[ $NAME =~ ^[a-z][a-z0-9]{0,15}$ ]] && [ "$NAME" != op ] || { echo "ABORT: invalid project name '$NAME'"; exit 1; }

SCOPE=inference
ROTATE=0
URL=""
while [ $# -gt 0 ]; do
  case $1 in
    --scope)
      [ "$ACTION" = attach ] && [ $# -ge 2 ] || usage
      SCOPE=$2; shift 2 ;;
    --rotate)
      [ "$ACTION" = attach ] || usage
      ROTATE=1; shift ;;
    --url)
      [ "$ACTION" = attach ] && [ $# -ge 2 ] || usage
      URL=$2; shift 2 ;;
    *) usage ;;
  esac
done

case $SCOPE in inference|ask) ;; *) echo "ABORT: --scope must be 'inference' or 'ask' (never admin/agent)"; exit 1 ;; esac

ACCT="${HARNESS}-${NAME}"
HOME_DIR="/home/${ACCT}"
ALIAS="${ACCT}"
if [ "$HARNESS" = agy ]; then
  CFG_REL=".gemini/config/mcp_config.json"
else
  CFG_REL=".claude.json"
fi
TARGET="${HOME_DIR}/${CFG_REL}"

sudo -n true || { echo "ABORT: passwordless sudo is required (run 'sudo -v' first)"; exit 1; }
id -u "$ACCT" >/dev/null 2>&1 || { echo "ABORT: account '$ACCT' does not exist"; exit 1; }
UID_N=$(id -u "$ACCT")
GID_N=$(id -g "$ACCT")

gw_keys() {
  sudo -n sh -c 'set -eu
pid=$(systemctl show home-gateway.service -p MainPID --value)
test "$pid" -gt 0
exec nsenter -t "$pid" -m -- sh -c "set -a; . /etc/gille-inference/gateway/gateway.env; set +a; cd /home/magnus/home-server-eval; exec /usr/sbin/runuser -u gille-gateway -- /home/magnus/home-server-eval/node_modules/.bin/tsx src/homeserver/cli.ts keys \"\$@\"" sh "$@"' sh "$@"
}

read -r -d '' PY_VALIDATE_URL <<'PYURL' || true
import ipaddress, sys, urllib.parse
raw = sys.argv[1]
if not raw or any(c.isspace() for c in raw):
    sys.exit("URL must not be empty or contain whitespace")
u = urllib.parse.urlsplit(raw)
if u.scheme != "https":
    sys.exit("URL must use https://")
if u.username is not None or u.password is not None:
    sys.exit("URL must not contain userinfo")
if u.query or u.fragment:
    sys.exit("URL must not contain query or fragment")
host = (u.hostname or "").rstrip(".").lower()
if not host or "." not in host:
    sys.exit("URL must use a public hostname")
if host == "localhost" or host.endswith(".local") or host.endswith(".internal"):
    sys.exit("URL must not point at localhost or internal domains")
try:
    ipaddress.ip_address(host)
except ValueError:
    pass
else:
    sys.exit("URL must use a public hostname, not an IP literal")
if not (u.path.endswith("/mcp") or u.path.endswith("/mcp/")):
    sys.exit("URL path must end with /mcp")
PYURL

read -r -d '' PY_CONFIG_OP <<'PYCFG' || true
import json, os, stat, sys, tempfile

mode, harness, home_dir, cfg_rel, uid_s, gid_s, url = sys.argv[1:8]
uid, gid = int(uid_s), int(gid_s)
is_root = os.geteuid() == 0

def fail(msg):
    print(f"ABORT: {msg}", file=sys.stderr)
    sys.exit(1)

if os.path.isabs(cfg_rel) or ".." in cfg_rel.split("/"):
    fail("unsafe config path")

home_st = os.lstat(home_dir)
if stat.S_ISLNK(home_st.st_mode) or not stat.S_ISDIR(home_st.st_mode):
    fail(f"{home_dir} must be a real non-symlink directory")

parts = cfg_rel.split("/")
cur = home_dir
for part in parts[:-1]:
    cur = os.path.join(cur, part)
    if os.path.lexists(cur):
        st = os.lstat(cur)
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
            fail(f"{cur} must be a real non-symlink directory")
    elif mode == "attach":
        os.mkdir(cur, 0o700)
        if is_root:
            os.chown(cur, uid, gid)
    else:
        cur = None
        break

target = os.path.join(home_dir, cfg_rel)
exists = cur is not None and os.path.lexists(target)
if exists:
    st = os.lstat(target)
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        fail(f"{target} must be a regular non-symlink file")

if mode == "status":
    if not exists:
        print(f"config: missing ({target})")
        sys.exit(0)
    st = os.lstat(target)
    perms = oct(stat.S_IMODE(st.st_mode))
    data = json.load(open(target, encoding="utf-8"))
    entry = (data.get("mcpServers") or {}).get("m5") if isinstance(data, dict) else None
    if not isinstance(entry, dict):
        print(f"config: present ({perms}), mcpServers.m5 not configured")
    else:
        shown_url = entry.get("serverUrl") if harness == "agy" else entry.get("url")
        has_auth = isinstance((entry.get("headers") or {}).get("Authorization"), str)
        print(f"config: present ({perms}), mcpServers.m5 url={shown_url!r}, auth={'set' if has_auth else 'missing'}")
    sys.exit(0)

if mode == "revoke" and not exists:
    print(f"config: absent ({target}), nothing to remove")
    sys.exit(0)

if exists:
    with open(target, encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict):
        fail(f"{target} root must be a JSON object")
else:
    data = {}

servers = data.setdefault("mcpServers", {})
if not isinstance(servers, dict):
    fail(f"{target} mcpServers must be a JSON object")

if mode == "attach":
    token = sys.stdin.read().strip()
    if not token.startswith("hs_"):
        fail("stdin did not contain a valid bearer key")
    if harness == "agy":
        servers["m5"] = {
            "serverUrl": url,
            "headers": {"Authorization": f"Bearer {token}"},
            "timeoutSeconds": 600,
        }
    else:
        servers["m5"] = {
            "type": "http",
            "url": url,
            "headers": {"Authorization": f"Bearer {token}"},
        }
elif mode == "revoke":
    servers.pop("m5", None)
else:
    fail(f"unknown mode {mode}")

parent = os.path.dirname(target)
fd, tmp = tempfile.mkstemp(dir=parent, prefix=".mcp-tmp.")
try:
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)
        f.write("\n")
        f.flush()
        os.fsync(f.fileno())
    os.chmod(tmp, 0o600)
    if is_root:
        os.chown(tmp, uid, gid)
    os.replace(tmp, target)
except Exception:
    try:
        os.unlink(tmp)
    except OSError:
        pass
    raise
PYCFG

active_family_rows() {
  gw_keys list --all | /usr/bin/python3 -I -c '
import sys
want = sys.argv[1]
mode = sys.argv[2]
lines = sys.stdin.read().splitlines()
if not lines:
    sys.exit(0)
hdr = lines[0]
idx_rev = hdr.find("REVOKED")
idx_log = hdr.find("LOGICAL")
idx_scope = hdr.find("SCOPE")
idx_tier = hdr.find("TIER")
idx_exp = hdr.find("EXPIRES")
if min(idx_rev, idx_log, idx_scope, idx_tier, idx_exp) < 0:
    sys.exit("unexpected keys list header")
for line in lines[1:]:
    if not line.strip():
        continue
    alias = line[:idx_log].strip()
    logical = line[idx_log:idx_tier].strip()
    tier = line[idx_tier:idx_scope].strip()
    scope = line[idx_scope:idx_exp].strip().split()[0]
    revoked = line[idx_rev:].strip()
    if alias == want or logical == want or alias.startswith(want + "-"):
        if mode == "status":
            state = f"revoked ({revoked})" if revoked else "active"
            print(f"key: {alias} (tier={tier}, scope={scope}, state={state})")
        elif mode == "active" and not revoked:
            print(alias)
' "$ALIAS" "$1"
}

if [ "$ACTION" = status ]; then
  rows=$(active_family_rows status)
  if [ -n "$rows" ]; then
    printf '%s\n' "$rows"
  else
    echo "key: none for alias '$ALIAS'"
  fi
  sudo /usr/bin/python3 -I -c "$PY_CONFIG_OP" status "$HARNESS" "$HOME_DIR" "$CFG_REL" "$UID_N" "$GID_N" ""
  exit 0
fi

if [ "$ACTION" = revoke ]; then
  actives=$(active_family_rows active)
  if [ -n "$actives" ]; then
    while read -r a; do
      [ -n "$a" ] || continue
      gw_keys revoke --alias "$a"
    done <<<"$actives"
  else
    echo "key: no active key found for '$ALIAS'"
  fi
  sudo /usr/bin/python3 -I -c "$PY_CONFIG_OP" revoke "$HARNESS" "$HOME_DIR" "$CFG_REL" "$UID_N" "$GID_N" ""
  echo "revoked m5 MCP for $ACCT"
  exit 0
fi

# attach
if [ -z "$URL" ]; then
  read -r -p "Public M5 MCP URL (https://.../mcp): " URL
fi
/usr/bin/python3 -I -c "$PY_VALIDATE_URL" "$URL"

# Verify config parent/target path hygiene before mutating the keystore.
sudo /usr/bin/python3 -I -c '
import os, stat, sys
home_dir, cfg_rel = sys.argv[1:3]
st = os.lstat(home_dir)
if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
    sys.exit(f"ABORT: {home_dir} must be a real non-symlink directory")
cur = home_dir
for part in cfg_rel.split("/")[:-1]:
    cur = os.path.join(cur, part)
    if os.path.lexists(cur):
        s = os.lstat(cur)
        if stat.S_ISLNK(s.st_mode) or not stat.S_ISDIR(s.st_mode):
            sys.exit(f"ABORT: {cur} must be a real non-symlink directory")
target = os.path.join(home_dir, cfg_rel)
if os.path.lexists(target):
    s = os.lstat(target)
    if stat.S_ISLNK(s.st_mode) or not stat.S_ISREG(s.st_mode):
        sys.exit(f"ABORT: {target} must be a regular non-symlink file")
' "$HOME_DIR" "$CFG_REL"

actives=$(active_family_rows active)
if [ -n "$actives" ] && [ "$ROTATE" != 1 ]; then
  echo "ABORT: active key(s) already exist for '$ALIAS' ($(echo "$actives" | tr '\n' ' ')); re-run with --rotate to replace" >&2
  exit 1
fi

if [ "$ROTATE" = 1 ]; then
  out=$(gw_keys rotate --alias "$ALIAS" --tier owner --scope "$SCOPE")
else
  out=$(gw_keys mint --alias "$ALIAS" --tier owner --scope "$SCOPE")
fi
token=$(printf '%s\n' "$out" | grep -oE 'hs_[A-Za-z0-9_-]+' | head -n1 || true)
unset out
[ -n "$token" ] || { echo "ABORT: gateway CLI did not emit a bearer key"; exit 1; }

printf '%s\n' "$token" | sudo /usr/bin/python3 -I -c "$PY_CONFIG_OP" attach "$HARNESS" "$HOME_DIR" "$CFG_REL" "$UID_N" "$GID_N" "$URL"
unset token
echo "attached m5 MCP (scope=$SCOPE) for $ACCT at $TARGET"
