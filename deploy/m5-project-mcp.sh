#!/bin/bash
# Attach, inspect, or revoke a scoped M5 inference MCP entry for a hardened project account
# (agy-<project> or claude-<project>) over public HTTPS (INFER-665).
#
# Invariants:
#   - Never mints/rotates/stages keys with admin or agent scope (only inference or ask).
#   - Never prints bearer tokens or passes them in argv/env.
#   - Never spawns any process as the project account (guard.sh-safe).
#   - Drops effective uid/gid to the project account inside Python before touching $HOME,
#     walks every directory component with dir_fd + O_DIRECTORY|O_NOFOLLOW, verifies regular
#     single-link owned files via fstat, writes temp files with O_CREAT|O_EXCL|O_NOFOLLOW +
#     fchmod, and swaps atomically with dir_fd os.replace (no root symlink/TOCTOU race).
#   - Uses `keys inventory --all --json` for exact alias/logicalAlias matching and verifies
#     revocations with both stdout confirmation and a post-revoke inventory check.
#   - Uses staged rotation (`stage` -> HTTPS MCP initialize probe -> `preflight` -> config
#     write -> `commit`, aborting on any failure) so a failed rotation never causes an outage.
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
import ipaddress, re, sys, urllib.parse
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
if (
    host == "localhost"
    or host.endswith(".localhost")
    or host.endswith(".local")
    or host.endswith(".internal")
    or host.endswith(".ts.net")
    or host.endswith(".beta.tailscale.net")
):
    sys.exit("URL must not point at localhost, internal, or tailnet domains")
if all(re.fullmatch(r"(?:0x[0-9a-f]+|[0-9]+)", lbl) for lbl in host.split(".")):
    sys.exit("URL must use a public hostname, not a numeric/hex IP")
try:
    ipaddress.ip_address(host)
except ValueError:
    pass
else:
    sys.exit("URL must use a public hostname, not an IP literal")
if not (u.path.endswith("/mcp") or u.path.endswith("/mcp/")):
    sys.exit("URL path must end with /mcp")
PYURL

read -r -d '' PY_INVENTORY <<'PYINV' || true
import json, sys
want = sys.argv[1]
mode = sys.argv[2]
raw = sys.stdin.read()
report = json.loads(raw)
if not isinstance(report, dict) or not isinstance(report.get("keys"), list):
    sys.exit("unexpected keys inventory --json output")
for k in report["keys"]:
    if not isinstance(k, dict):
        continue
    alias = k.get("alias")
    logical = k.get("logicalAlias")
    if alias != want and logical != want:
        continue
    status = k.get("status")
    tier = k.get("tier")
    scope = k.get("scope")
    expires = k.get("expiresAt") or "never"
    if mode == "status":
        print(f"key: {alias} (tier={tier}, scope={scope}, status={status}, expires={expires})")
    elif mode == "active" and status == "active":
        print(alias)
    elif mode == "any":
        print(alias)
PYINV

read -r -d '' PY_CONFIG_OP <<'PYCFG' || true
import errno, json, os, secrets, stat, sys

mode, harness, home_dir, cfg_rel, uid_s, gid_s, url = sys.argv[1:8]
uid, gid = int(uid_s), int(gid_s)
invoked_as_root = os.geteuid() == 0

def fail(msg):
    print(f"ABORT: {msg}", file=sys.stderr)
    sys.exit(1)

if os.path.isabs(cfg_rel) or ".." in cfg_rel.split("/") or not cfg_rel:
    fail("unsafe config path")

# Drop effective identity before touching the project account's home directory so any
# concurrent symlink swap inside $HOME cannot escalate privileges or read root files.
if invoked_as_root:
    os.setgroups([])
    os.setegid(gid)
    os.seteuid(uid)

DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
FILE_RO_FLAGS = os.O_RDONLY | os.O_NOFOLLOW

def open_walk(create_dirs):
    fds = []
    try:
        try:
            cur_fd = os.open(home_dir, DIR_FLAGS)
        except OSError as exc:
            fail(f"cannot safely open {home_dir}: {exc.strerror}")
        fds.append(cur_fd)
        st = os.fstat(cur_fd)
        if not stat.S_ISDIR(st.st_mode) or (invoked_as_root and st.st_uid != uid):
            fail(f"{home_dir} must be a non-symlink directory owned by uid {uid}")
        parts = cfg_rel.split("/")
        for part in parts[:-1]:
            try:
                nxt_fd = os.open(part, DIR_FLAGS, dir_fd=cur_fd)
            except FileNotFoundError:
                if not create_dirs:
                    return None, fds, parts[-1]
                try:
                    os.mkdir(part, 0o700, dir_fd=cur_fd)
                except FileExistsError:
                    pass
                nxt_fd = os.open(part, DIR_FLAGS, dir_fd=cur_fd)
            except OSError as exc:
                fail(f"cannot safely open directory component {part}: {exc.strerror}")
            fds.append(nxt_fd)
            nst = os.fstat(nxt_fd)
            if not stat.S_ISDIR(nst.st_mode) or (invoked_as_root and nst.st_uid != uid):
                fail(f"directory component {part} must be non-symlink and owned by uid {uid}")
            cur_fd = nxt_fd
        return cur_fd, fds, parts[-1]
    except Exception:
        for fd in reversed(fds):
            try:
                os.close(fd)
            except OSError:
                pass
        raise

def read_existing_json(parent_fd, base):
    try:
        fd = os.open(base, FILE_RO_FLAGS, dir_fd=parent_fd)
    except FileNotFoundError:
        return None, None
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            fail(f"{base} must not be a symlink")
        fail(f"cannot safely open {base}: {exc.strerror}")
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            fail(f"{base} must be a regular non-symlink file")
        if st.st_nlink != 1:
            fail(f"{base} must not be hardlinked (nlink={st.st_nlink})")
        if invoked_as_root and st.st_uid != uid:
            fail(f"{base} must be owned by uid {uid}")
        chunks = []
        while True:
            b = os.read(fd, 65536)
            if not b:
                break
            chunks.append(b)
        raw = b"".join(chunks).decode("utf-8")
        try:
            data = json.loads(raw)
        except json.JSONDecodeError as exc:
            fail(f"{base} is invalid JSON: {exc.msg}")
        if not isinstance(data, dict):
            fail(f"{base} root must be a JSON object")
        servers = data.get("mcpServers")
        if servers is not None and not isinstance(servers, dict):
            fail(f"{base} mcpServers must be a JSON object")
        return data, st
    finally:
        os.close(fd)

def atomic_write_json(parent_fd, base, data):
    payload = (json.dumps(data, indent=2) + "\n").encode("utf-8")
    tmp_name = f".mcp-tmp.{secrets.token_hex(8)}"
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
    fd = os.open(tmp_name, flags, 0o600, dir_fd=parent_fd)
    try:
        os.fchmod(fd, 0o600)
        view = memoryview(payload)
        while view:
            written = os.write(fd, view)
            view = view[written:]
        os.fsync(fd)
        os.close(fd)
        fd = -1
        os.replace(tmp_name, base, src_dir_fd=parent_fd, dst_dir_fd=parent_fd)
    except Exception:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass
        try:
            os.unlink(tmp_name, dir_fd=parent_fd)
        except OSError:
            pass
        raise

parent_fd, open_fds, base = open_walk(create_dirs=(mode == "attach"))
try:
    target = os.path.join(home_dir, cfg_rel)
    if parent_fd is None:
        if mode == "status":
            print(f"config: missing ({target})")
            sys.exit(0)
        if mode == "revoke":
            print(f"config: absent ({target}), nothing to remove")
            sys.exit(0)
        sys.exit(0)

    data, st = read_existing_json(parent_fd, base)

    if mode == "precheck":
        sys.exit(0)

    if mode == "status":
        if data is None:
            print(f"config: missing ({target})")
            sys.exit(0)
        perms = oct(stat.S_IMODE(st.st_mode))
        entry = (data.get("mcpServers") or {}).get("m5")
        if not isinstance(entry, dict):
            print(f"config: present ({perms}), mcpServers.m5 not configured")
        else:
            shown_url = entry.get("serverUrl") if harness == "agy" else entry.get("url")
            has_auth = isinstance((entry.get("headers") or {}).get("Authorization"), str)
            print(f"config: present ({perms}), mcpServers.m5 url={shown_url!r}, auth={'set' if has_auth else 'missing'}")
        sys.exit(0)

    if mode == "revoke":
        if data is None:
            print(f"config: absent ({target}), nothing to remove")
            sys.exit(0)
        servers = data.get("mcpServers")
        if not isinstance(servers, dict) or "m5" not in servers:
            print(f"config: mcpServers.m5 absent ({target})")
            sys.exit(0)
        servers.pop("m5", None)
        atomic_write_json(parent_fd, base, data)
        sys.exit(0)

    if mode == "attach":
        token = sys.stdin.read().strip()
        if not token.startswith("hs_"):
            fail("stdin did not contain a valid bearer key")
        if data is None:
            data = {}
        servers = data.setdefault("mcpServers", {})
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
        atomic_write_json(parent_fd, base, data)
        sys.exit(0)

    fail(f"unknown mode {mode}")
finally:
    for fd in reversed(open_fds):
        try:
            os.close(fd)
        except OSError:
            pass
PYCFG

inventory_query() {
  local mode=$1
  gw_keys inventory --all --json | /usr/bin/python3 -I -c "$PY_INVENTORY" "$ALIAS" "$mode"
}

if [ "$ACTION" = status ]; then
  rows=$(inventory_query status)
  if [ -n "$rows" ]; then
    printf '%s\n' "$rows"
  else
    echo "key: none for alias '$ALIAS'"
  fi
  sudo /usr/bin/python3 -I -c "$PY_CONFIG_OP" status "$HARNESS" "$HOME_DIR" "$CFG_REL" "$UID_N" "$GID_N" ""
  exit 0
fi

if [ "$ACTION" = revoke ]; then
  actives=$(inventory_query active)
  if [ -n "$actives" ]; then
    while read -r a; do
      [ -n "$a" ] || continue
      rev_out=$(gw_keys revoke --alias "$a")
      printf '%s\n' "$rev_out"
      case "$rev_out" in
        *"✓ revoked"*) ;;
        *) echo "ABORT: gateway did not confirm revocation of '$a'" >&2; exit 1 ;;
      esac
    done <<<"$actives"
  else
    echo "key: no active key found for '$ALIAS'"
  fi
  remaining=$(inventory_query active)
  [ -z "$remaining" ] || { echo "ABORT: active key(s) still remain for '$ALIAS': $remaining" >&2; exit 1; }
  sudo /usr/bin/python3 -I -c "$PY_CONFIG_OP" revoke "$HARNESS" "$HOME_DIR" "$CFG_REL" "$UID_N" "$GID_N" ""
  echo "revoked m5 MCP for $ACCT"
  exit 0
fi

# attach
if [ -z "$URL" ]; then
  read -r -p "Public M5 MCP URL (https://.../mcp): " URL
fi
/usr/bin/python3 -I -c "$PY_VALIDATE_URL" "$URL"

# Verify home/parent/target hygiene and existing JSON validity before touching the keystore.
sudo /usr/bin/python3 -I -c "$PY_CONFIG_OP" precheck "$HARNESS" "$HOME_DIR" "$CFG_REL" "$UID_N" "$GID_N" ""

actives=$(inventory_query active)
any_rows=$(inventory_query any)
if [ -n "$actives" ] && [ "$ROTATE" != 1 ]; then
  echo "ABORT: active key(s) already exist for '$ALIAS' ($(echo "$actives" | tr '\n' ' ')); re-run with --rotate to replace" >&2
  exit 1
fi

if [ "$ROTATE" = 1 ] && [ -n "$actives" ]; then
  # Zero-outage staged rotation: probe & write new config BEFORE retiring the old key.
  out=$(gw_keys stage --alias "$ALIAS" --tier owner --scope "$SCOPE")
  plan_id=$(printf '%s\n' "$out" | sed -n 's/^  plan: //p' | head -n1)
  token=$(printf '%s\n' "$out" | grep -oE 'hs_[A-Za-z0-9_-]+' | head -n1 || true)
  unset out
  [ -n "$plan_id" ] && [ -n "$token" ] || { echo "ABORT: gateway CLI did not emit plan id and bearer key"; exit 1; }

  abort_plan() {
    unset token || true
    gw_keys abort --plan "$plan_id" >/dev/null 2>&1 || true
  }

  # Probe the public HTTPS MCP endpoint with the replacement key (header via stdin, never argv).
  if ! printf 'header = "Authorization: Bearer %s"\n' "$token" \
    | curl -fsS --max-time 15 -K - -X POST \
      -H 'Content-Type: application/json' \
      -H 'Accept: application/json, text/event-stream' \
      -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"m5-project-mcp","version":"1"}}}' \
      "$URL" >/dev/null; then
    abort_plan
    echo "ABORT: replacement key probe to $URL failed; rotation aborted and old key kept active" >&2
    exit 1
  fi
  if ! gw_keys preflight --plan "$plan_id" >/dev/null; then
    abort_plan
    echo "ABORT: rotation preflight failed; rotation aborted and old key kept active" >&2
    exit 1
  fi
  if ! printf '%s\n' "$token" | sudo /usr/bin/python3 -I -c "$PY_CONFIG_OP" attach "$HARNESS" "$HOME_DIR" "$CFG_REL" "$UID_N" "$GID_N" "$URL"; then
    abort_plan
    echo "ABORT: config write failed; rotation aborted and old key kept active" >&2
    exit 1
  fi
  unset token
  gw_keys commit --plan "$plan_id"
  echo "rotated and attached m5 MCP (scope=$SCOPE) for $ACCT at $TARGET"
  exit 0
fi

# Fresh attach (or --rotate after prior revoke with no active key).
if [ -n "$any_rows" ]; then
  out=$(gw_keys rotate --alias "$ALIAS" --tier owner --scope "$SCOPE")
  new_alias=$(printf '%s\n' "$out" | sed -n "s/.*new active key '\([^']*\)'.*/\1/p" | head -n1)
else
  out=$(gw_keys mint --alias "$ALIAS" --tier owner --scope "$SCOPE")
  new_alias=$(printf '%s\n' "$out" | sed -n "s/^✓ minted [^ ]* key '\([^']*\)'.*/\1/p" | head -n1)
fi
token=$(printf '%s\n' "$out" | grep -oE 'hs_[A-Za-z0-9_-]+' | head -n1 || true)
unset out
[ -n "$token" ] && [ -n "$new_alias" ] || { echo "ABORT: gateway CLI did not emit alias and bearer key"; exit 1; }

if ! printf '%s\n' "$token" | sudo /usr/bin/python3 -I -c "$PY_CONFIG_OP" attach "$HARNESS" "$HOME_DIR" "$CFG_REL" "$UID_N" "$GID_N" "$URL"; then
  unset token
  gw_keys revoke --alias "$new_alias" >/dev/null 2>&1 || true
  echo "ABORT: config write failed; revoked newly minted key '$new_alias'" >&2
  exit 1
fi
unset token
echo "attached m5 MCP (scope=$SCOPE) for $ACCT at $TARGET"
