#!/bin/bash
# Attach, inspect, or revoke a scoped M5 inference MCP entry for a hardened project account
# (agy-<project> or claude-<project>) over public HTTPS (INFER-665).
#
# Invariants:
#   - Defaults to --tier guest --scope inference (never admin or agent). Owner tier is used
#     only when explicitly requested via --tier owner (required for --scope ask).
#   - Rotation inherits existing tier/scope unless explicitly overridden.
#   - Never prints bearer tokens or passes them in argv/env.
#   - Never spawns any process as the project account (guard.sh-safe).
#   - Drops effective uid/gid to the project account inside Python before touching $HOME,
#     walks every directory component with dir_fd + O_DIRECTORY|O_NOFOLLOW, verifies regular
#     single-link owned files via fstat, writes temp files with O_CREAT|O_EXCL|O_NOFOLLOW +
#     fchmod, and swaps atomically with dir_fd os.replace (no root symlink/TOCTOU race).
#   - Uses `keys inventory --all --json` for exact alias/logicalAlias matching and verifies
#     revocations with both stdout confirmation and a post-revoke inventory check.
#   - Uses staged rotation (`stage` -> HTTPS MCP initialize probe -> `preflight` -> config
#     write -> config fingerprint re-check -> `commit`, aborting on any failure). Running
#     sessions keep their startup MCP headers and must be restarted to load the new token.
#
# Usage (owner, needs sudo):
#   bash deploy/m5-project-mcp.sh attach <agy|claude> <project> [--tier guest|owner] [--scope inference|ask] [--rotate] [--url https://.../mcp]
#   bash deploy/m5-project-mcp.sh status <agy|claude> <project>
#   bash deploy/m5-project-mcp.sh revoke <agy|claude> <project>
set -euo pipefail
export LC_ALL=C

usage() {
  echo "usage: $0 attach <agy|claude> <project> [--tier guest|owner] [--scope inference|ask] [--rotate] [--url https://.../mcp]" >&2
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

TIER=guest
TIER_SET=0
SCOPE=inference
SCOPE_SET=0
ROTATE=0
URL=""
while [ $# -gt 0 ]; do
  case $1 in
    --tier)
      [ "$ACTION" = attach ] && [ $# -ge 2 ] || usage
      TIER=$2; TIER_SET=1; shift 2 ;;
    --scope)
      [ "$ACTION" = attach ] && [ $# -ge 2 ] || usage
      SCOPE=$2; SCOPE_SET=1; shift 2 ;;
    --rotate)
      [ "$ACTION" = attach ] || usage
      ROTATE=1; shift ;;
    --url)
      [ "$ACTION" = attach ] && [ $# -ge 2 ] || usage
      URL=$2; shift 2 ;;
    *) usage ;;
  esac
done

case $TIER in guest|owner) ;; *) echo "ABORT: --tier must be 'guest' or 'owner'"; exit 1 ;; esac
case $SCOPE in inference|ask) ;; *) echo "ABORT: --scope must be 'inference' or 'ask' (never admin/agent)"; exit 1 ;; esac
if [ "$SCOPE" = ask ] && [ "$TIER" != owner ]; then
  echo "ABORT: --scope ask requires explicit --tier owner (owner-tier traffic enters the owner content log)" >&2
  exit 1
fi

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
exec nsenter -t "$pid" -m -- sh -c "set -a; . /etc/gille-inference/gateway/gateway.env; set +a; cd /home/magnus/home-server-eval; exec /usr/sbin/runuser -u gille-gateway -- /home/magnus/home-server-eval/node_modules/.bin/tsx src/homeserver/cli.ts keys \"\$@\"" sh "$@"' sh "$@" </dev/null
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
    status = k.get("status")
    if mode == "all_active":
        if status == "active":
            print(alias)
        continue
    if alias != want and logical != want:
        continue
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

read -r -d '' PY_MATCH_STAGED <<'PYSTG' || true
import sys
want = sys.argv[1]
actives = set(a for a in sys.argv[2].splitlines() if a)
all_actives = [a for a in sys.argv[3].splitlines() if a]
lines = sys.stdin.read().splitlines()
if not lines or lines[0].startswith("No "):
    sys.exit(0)
hdr = lines[0]
i_log, i_rep, i_stat = hdr.find("LOGICAL"), hdr.find("REPLACEMENT"), hdr.find("STATUS")
if min(i_log, i_rep, i_stat) < 0:
    print("HDRERR:rotations")
    sys.exit(0)
for line in lines[1:]:
    plan_id = line[:i_log].strip()
    logical = line[i_log:i_rep].strip()
    rep = line[i_rep:i_stat].strip()
    status = line[i_stat:].strip().split()[0] if line[i_stat:].strip() else ""
    if status != "staged":
        continue
    if len(want) < 17:
        if logical == want:
            print(f"EXACT:{plan_id}")
        continue
    if logical != want[:17]:
        continue
    # Possibly truncated LOGICAL (len >= 17): abort ONLY if exactly one active alias
    # globally matches the displayed REPLACEMENT column and that alias belongs to us.
    matches = [a for a in all_actives if (a == rep if len(rep) < 19 else a[:19] == rep)]
    if len(matches) == 1 and matches[0] in actives:
        print(f"EXACT:{plan_id}")
    else:
        print(f"TRUNC:{plan_id}")
PYSTG

read -r -d '' PY_CONFIG_OP <<'PYCFG' || true
import errno, hashlib, hmac, json, os, secrets, stat, sys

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

    if mode == "verify_token":
        token = sys.stdin.read().strip()
        if not token.startswith("hs_"):
            fail("stdin did not contain a valid bearer key")
        if data is None:
            fail(f"{target} disappeared before commit")
        entry = (data.get("mcpServers") or {}).get("m5")
        auth = (entry.get("headers") or {}).get("Authorization") if isinstance(entry, dict) else None
        if not isinstance(auth, str) or not auth.startswith("Bearer "):
            fail("mcpServers.m5 Authorization header missing before commit")
        got_digest = hashlib.sha256(auth[len("Bearer "):].encode("utf-8")).digest()
        want_digest = hashlib.sha256(token.encode("utf-8")).digest()
        if not hmac.compare_digest(got_digest, want_digest):
            fail("mcpServers.m5 token changed on disk before commit (concurrent rewrite?)")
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
  STAGED_WARN=0
  STAGED_NOTES=""
  actives=$(inventory_query active)
  all_actives=$(inventory_query all_active)
  if rot_out=$(gw_keys rotations); then
    staged_plans=$(printf '%s\n' "$rot_out" | /usr/bin/python3 -I -c "$PY_MATCH_STAGED" "$ALIAS" "$actives" "$all_actives")
  else
    staged_plans="HDRERR:rotations"
  fi
  if [ -n "$staged_plans" ]; then
    while read -r entry; do
      [ -n "$entry" ] || continue
      kind=${entry%%:*}
      pid=${entry#*:}
      if [ "$kind" = EXACT ]; then
        if ab_out=$(gw_keys abort --plan "$pid" 2>&1) && [[ $ab_out == *"✓ aborted"* ]]; then
          printf '%s\n' "$ab_out"
        else
          echo "WARNING: could not abort staged plan '$pid' (continuing to revoke active keys): $ab_out" >&2
          STAGED_WARN=1
          STAGED_NOTES+=" plan:$pid"
        fi
      elif [ "$kind" = HDRERR ]; then
        echo "WARNING: could not list staged rotation plans (continuing to revoke active keys); check 'keys rotations' afterwards" >&2
        STAGED_WARN=1
        STAGED_NOTES+=" rotations-unreadable"
      else
        echo "WARNING: truncated LOGICAL match in keys rotations for '$ALIAS' (continuing to revoke active keys); plan '$pid' cannot be aborted after revocation and may need keystore-level cleanup" >&2
        STAGED_WARN=1
        STAGED_NOTES+=" truncated-plan:$pid"
      fi
    done <<<"$staged_plans"
    # Re-read active keys because aborting a staged plan already revokes its replacement key.
    actives=$(inventory_query active)
  fi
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
  if [ "$STAGED_WARN" = 1 ]; then
    echo "revoked active keys and removed config for $ACCT, but staged plan cleanup needs manual attention:${STAGED_NOTES}" >&2
    exit 1
  fi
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

PLAN_ID=""
NEW_ALIAS=""
COMMITTED=0
TOKEN=""
cleanup_on_exit() {
  local rc=$?
  unset TOKEN || true
  if [ "$COMMITTED" = 1 ]; then
    return "$rc"
  fi
  if [ -n "$PLAN_ID" ]; then
    local ab_out
    if ab_out=$(gw_keys abort --plan "$PLAN_ID" 2>&1) && [[ $ab_out == *"✓ aborted"* ]]; then
      echo "note: aborted pending rotation plan '$PLAN_ID'" >&2
      PLAN_ID=""
    else
      echo "WARNING: could not confirm abort of plan '$PLAN_ID'; recover manually with: keys abort --plan $PLAN_ID" >&2
    fi
  elif [ -n "$NEW_ALIAS" ]; then
    local rv_out
    if rv_out=$(gw_keys revoke --alias "$NEW_ALIAS" 2>&1) && [[ $rv_out == *"✓ revoked"* ]]; then
      echo "note: revoked unattached key '$NEW_ALIAS'" >&2
      NEW_ALIAS=""
    else
      echo "WARNING: could not confirm revoke of key '$NEW_ALIAS'; recover manually with: keys revoke --alias $NEW_ALIAS" >&2
    fi
  fi
  return "$rc"
}
trap cleanup_on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

if [ "$ROTATE" = 1 ] && [ -n "$actives" ]; then
  # Staged rotation: inherit existing tier/scope unless explicitly passed.
  stage_args=(stage --alias "$ALIAS")
  if [ "$TIER_SET" = 1 ]; then
    stage_args+=(--tier "$TIER")
    [ "$TIER" = owner ] && echo "note: using explicit --tier owner (requests enter owner content log and compete at owner priority)" >&2
  fi
  if [ "$SCOPE_SET" = 1 ]; then
    stage_args+=(--scope "$SCOPE")
  fi
  out=$(gw_keys "${stage_args[@]}")
  PLAN_ID=$(printf '%s\n' "$out" | sed -n 's/^  plan: //p' | head -n1)
  TOKEN=$(printf '%s\n' "$out" | sed -nE 's/^  (hs_[A-Za-z0-9_-]+)$/\1/p' | head -n1 || true)
  unset out
  [ -n "$PLAN_ID" ] && [ -n "$TOKEN" ] || { echo "ABORT: gateway CLI did not emit plan id and bearer key"; exit 1; }

  # Probe the public HTTPS MCP endpoint with the replacement key (header via stdin, never argv).
  if ! printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" \
    | curl -fsS --max-time 15 -K - -X POST \
      -H 'Content-Type: application/json' \
      -H 'Accept: application/json, text/event-stream' \
      -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"m5-project-mcp","version":"1"}}}' \
      "$URL" >/dev/null; then
    echo "ABORT: replacement key probe to $URL failed" >&2
    exit 1
  fi
  if ! gw_keys preflight --plan "$PLAN_ID" >/dev/null; then
    echo "ABORT: rotation preflight failed" >&2
    exit 1
  fi
  if ! printf '%s\n' "$TOKEN" | sudo /usr/bin/python3 -I -c "$PY_CONFIG_OP" attach "$HARNESS" "$HOME_DIR" "$CFG_REL" "$UID_N" "$GID_N" "$URL"; then
    echo "ABORT: config write failed" >&2
    exit 1
  fi
  # Re-verify the written token fingerprint before retiring the old key (catches concurrent rewrites).
  if ! printf '%s\n' "$TOKEN" | sudo /usr/bin/python3 -I -c "$PY_CONFIG_OP" verify_token "$HARNESS" "$HOME_DIR" "$CFG_REL" "$UID_N" "$GID_N" "$URL"; then
    echo "ABORT: config token verification failed before commit; config may reference a revoked key — re-run attach --rotate" >&2
    exit 1
  fi
  unset TOKEN
  COMMITTED=1
  if ! commit_out=$(gw_keys commit --plan "$PLAN_ID"); then
    echo "ABORT: config holds the replacement key, but commit failed for plan '$PLAN_ID'." >&2
    echo "       Recover manually with: keys commit --plan $PLAN_ID (do NOT abort; the new key is already written)." >&2
    exit 1
  fi
  printf '%s\n' "$commit_out"
  echo "rotated and attached m5 MCP for $ACCT at $TARGET (restart running sessions so they load the new token)"
  exit 0
fi

# Fresh attach (or --rotate after prior revoke with no active key).
if [ "$TIER" = owner ]; then
  echo "note: using explicit --tier owner (requests enter owner content log and compete at owner priority)" >&2
fi
if [ -n "$any_rows" ]; then
  # Fresh attach after a prior revoke must NEVER inherit the revoked row's tier/scope.
  out=$(gw_keys rotate --alias "$ALIAS" --tier "$TIER" --scope "$SCOPE")
  NEW_ALIAS=$(printf '%s\n' "$out" | sed -n "s/.*new active key '\([^']*\)'.*/\1/p" | head -n1)
else
  out=$(gw_keys mint --alias "$ALIAS" --tier "$TIER" --scope "$SCOPE")
  NEW_ALIAS=$(printf '%s\n' "$out" | sed -n "s/^✓ minted [^ ]* key '\([^']*\)'.*/\1/p" | head -n1)
fi
TOKEN=$(printf '%s\n' "$out" | sed -nE 's/^  (hs_[A-Za-z0-9_-]+)$/\1/p' | head -n1 || true)
unset out
[ -n "$TOKEN" ] && [ -n "$NEW_ALIAS" ] || { echo "ABORT: gateway CLI did not emit alias and bearer key"; exit 1; }

if ! printf '%s\n' "$TOKEN" | sudo /usr/bin/python3 -I -c "$PY_CONFIG_OP" attach "$HARNESS" "$HOME_DIR" "$CFG_REL" "$UID_N" "$GID_N" "$URL"; then
  echo "ABORT: config write failed" >&2
  exit 1
fi
unset TOKEN
COMMITTED=1
echo "attached m5 MCP (tier=${TIER}, scope=${SCOPE}) for $ACCT at $TARGET"
