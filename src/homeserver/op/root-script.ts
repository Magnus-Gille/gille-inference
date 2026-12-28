/**
 * The one shell script the operator tool runs as root (INFER-577, ADR-011).
 *
 * It is sent on stdin to `sudo -n /bin/sh -s -- <op> <args...>`, has no interpolation from the
 * tool, and validates every argument itself. Only system binaries run as root (`systemctl`,
 * `nsenter`, `install`, `rm`, `grep`, `mv`); the gateway CLI runs as `gille-gateway` inside the
 * gateway's mount namespace through `runuser`, the same reviewed path as
 * `client/m5-provision.mjs` (see `GATEWAY_KEYS_COMMAND`, which a test keeps in sync with it).
 *
 * A minted key goes from the gateway CLI's stdout straight into a root-only file under
 * /run/m5-op/<run-id>/ (tmpfs, 0700 directory, umask 077). The script prints only
 * `OP_RESULT=<code>` lines and, for `inventory`, a JSON list of op-* keys (alias, scope, expiry and
 * revocation time; no hashes). The key itself is never printed.
 */

/** The nsenter + runuser core, identical to the one in client/m5-provision.mjs. */
export const GATEWAY_KEYS_COMMAND = String.raw`exec nsenter -t "$pid" -m -- sh -c '
  shift
  set -a
  . /etc/gille-inference/gateway/gateway.env
  set +a
  cd /home/magnus/home-server-eval
  exec /usr/sbin/runuser -u gille-gateway -- \
    /home/magnus/home-server-eval/node_modules/.bin/tsx src/homeserver/cli.ts \
    keys "$@"
' sh "$alias" "$@"`;

/**
 * Key inventory for the operator tool, run as gille-gateway in the gateway's mount namespace on the
 * same path as GATEWAY_KEYS_COMMAND. `keys inventory` cannot be used: it reads a private copy of
 * the database and refuses while the live gateway holds a WAL sidecar ("cannot inspect a database
 * with an active WAL sidecar", first M5 run 2026-12-11), and `keys list` truncates aliases to 19
 * characters. This reads the keystore the way `keys list --all` does and prints only op-* rows
 * with four public fields (never a hash or a key).
 */
export const OP_INVENTORY_SNIPPET =
  'import("/home/magnus/home-server-eval/src/homeserver/keystore.ts").then((m) => {' +
  ' const keys = m.listKeys({ includeRevoked: true })' +
  '.filter((k) => typeof k.alias === "string" && k.alias.startsWith("op-"))' +
  '.map((k) => ({ alias: k.alias, scope: k.scope, expiresAt: k.expiresAt ?? null, revokedAt: k.revokedAt ?? null }));' +
  ' process.stdout.write(JSON.stringify({ keys }) + "\\n");' +
  ' }).catch(() => { process.exitCode = 1; });';

export const GATEWAY_OP_INVENTORY_COMMAND = String.raw`exec nsenter -t "$pid" -m -- sh -c '
  set -a
  . /etc/gille-inference/gateway/gateway.env
  set +a
  cd /home/magnus/home-server-eval
  exec /usr/sbin/runuser -u gille-gateway -- \
    /home/magnus/home-server-eval/node_modules/.bin/tsx -e "$1"
' sh "$snippet"`;

/** Model-header regex shared between gate-b and the single-read root snapshot helper. */
export const GATE_B_ROSTER_PATTERN = '^  "[^"]+":[[:space:]]*$';

/** The script with its tmpfs root; tests pass a scratch directory, production uses the default. */
export function rootScript(runRoot = "/run/m5-op"): string {
  if (!/^\/[A-Za-z0-9._/-]+$/.test(runRoot)) throw new Error("bad run root");
  return ROOT_SCRIPT_TEMPLATE.replaceAll("/run/m5-op", runRoot);
}

const ROOT_SCRIPT_TEMPLATE = String.raw`set -eu
umask 077
op="$1"
shift
check_alias() {
  case "$1" in
    op-*) ;;
    *) echo "OP_RESULT=BAD_ARGS"; exit 0 ;;
  esac
  case "$1" in
    *[!a-z0-9-]*) echo "OP_RESULT=BAD_ARGS"; exit 0 ;;
  esac
}
check_name() {
  case "$1" in
    *[!a-z0-9-]*|"") echo "OP_RESULT=BAD_ARGS"; exit 0 ;;
  esac
}
gateway_pid() {
  pid=$(systemctl show home-gateway.service -p MainPID --value)
  case "$pid" in
    ""|*[!0-9]*|0) echo "OP_RESULT=GATEWAY_NO_PID"; exit 0 ;;
  esac
}
op_inventory() (
  snippet='${OP_INVENTORY_SNIPPET}'
  ${GATEWAY_OP_INVENTORY_COMMAND}
)
# keys <alias> <args...>: the gateway CLI as gille-gateway in the gateway's mount namespace.
gateway_keys() (
  alias="$1"
  shift
  ${GATEWAY_KEYS_COMMAND}
)
case "$op" in
  mint)
    # mint <run-id> <alias> <scope> <ttl-seconds> <credential-name>
    check_name "$1"; dir="/run/m5-op/$1"; alias="$2"; scope="$3"; ttl="$4"; name="$5"
    check_alias "$alias"; check_name "$name"
    case "$scope" in admin|agent|ask|inference|monitor|render|tts|maintenance) ;; *) echo "OP_RESULT=BAD_ARGS"; exit 0 ;; esac
    case "$ttl" in ""|*[!0-9]*) echo "OP_RESULT=BAD_ARGS"; exit 0 ;; esac
    gateway_pid
    install -d -m 0700 -o root -g root /run/m5-op
    install -d -m 0700 -o root -g root "$dir"
    out="$dir/.mint-out"
    err="$dir/.mint-err"
    trap 'rm -f "$out" "$err" "$dir/.key-tmp"' EXIT
    if ! gateway_keys "$alias" mint --alias "$alias" --tier owner --scope "$scope" --ttl "$ttl" >"$out" 2>"$err"; then
      if grep -qiE "chdir|can't cd|cannot cd" "$err"; then echo "OP_RESULT=KEY_MINT_CHDIR"; else echo "OP_RESULT=KEY_MINT_FAILED"; fi
      exit 0
    fi
    n=$(grep -oE 'hs_owner_[A-Za-z0-9_-]+' "$out" | wc -l)
    if [ "$n" -ne 1 ] || ! grep -qF "minted owner key '$alias'" "$out"; then
      echo "OP_RESULT=KEY_OUTPUT_INVALID"
      exit 0
    fi
    grep -oE 'hs_owner_[A-Za-z0-9_-]+' "$out" | tr -d '\n' >"$dir/.key-tmp"
    chmod 0600 "$dir/.key-tmp"
    mv -f "$dir/.key-tmp" "$dir/$name"
    echo "OP_RESULT=OK"
    ;;
  revoke)
    # revoke <alias>
    alias="$1"
    check_alias "$alias"
    gateway_pid
    res=$(gateway_keys "$alias" revoke --alias "$alias" 2>/dev/null) || { echo "OP_RESULT=KEY_REVOKE_FAILED"; exit 0; }
    case "$res" in
      *"revoked '$alias'"*) echo "OP_RESULT=REVOKED" ;;
      *"no such active key '$alias'"*) echo "OP_RESULT=ABSENT" ;;
      *) echo "OP_RESULT=KEY_REVOKE_FAILED" ;;
    esac
    ;;
  inventory)
    # inventory: op-* keys as JSON (alias, scope, expiresAt, revokedAt; no hashes, no keys)
    gateway_pid
    op_inventory 2>/dev/null || echo "OP_RESULT=KEY_INVENTORY_FAILED"
    ;;
  has-key)
    # has-key <run-id> <credential-name>: does the root-only key file exist and hold one key?
    check_name "$1"; dir="/run/m5-op/$1"; name="$2"
    check_name "$name"
    if [ -f "$dir/$name" ] && [ "$(grep -cE '^hs_owner_[A-Za-z0-9_-]+$' "$dir/$name")" -eq 1 ]; then echo "OP_RESULT=PRESENT"; else echo "OP_RESULT=MISSING"; fi
    ;;
  remove-key)
    # remove-key <run-id> <credential-name>: delete the source once systemd holds its copy
    check_name "$1"; dir="/run/m5-op/$1"; name="$2"
    check_name "$name"
    rm -f -- "$dir/$name"
    echo "OP_RESULT=OK"
    ;;
  remove-run)
    # remove-run <run-id>: delete the whole tmpfs directory of a run
    check_name "$1"; dir="/run/m5-op/$1"
    rm -rf -- "$dir"
    echo "OP_RESULT=OK"
    ;;
  list-runs)
    # list-runs: run ids that still have a /run/m5-op directory
    if [ -d /run/m5-op ]; then ls -1 /run/m5-op; fi
    echo "OP_RESULT=OK"
    ;;
  snapshot-config)
    # snapshot-config <file>: capture once into root-only tmpfs, print sha256 and sanitized roster keys
    if [ "$#" -ne 1 ]; then echo "OP_RESULT=BAD_ARGS"; exit 0; fi
    cfg="$1"
    case "$cfg" in
      /*) ;;
      *) echo "OP_RESULT=BAD_ARGS"; exit 0 ;;
    esac
    case "$cfg" in
      *[!A-Za-z0-9._/-]*|*/../*|*/..) echo "OP_RESULT=BAD_ARGS"; exit 0 ;;
    esac
    [ -f "$cfg" ] || { echo "OP_RESULT=SNAPSHOT_FAILED"; exit 0; }
    install -d -m 0700 -o root -g root /run/m5-op
    tmp=$(mktemp /run/m5-op/.snapshot-XXXXXX) || { echo "OP_RESULT=SNAPSHOT_FAILED"; exit 0; }
    trap 'rm -f "$tmp"' EXIT
    cat -- "$cfg" >"$tmp" 2>/dev/null || { echo "OP_RESULT=SNAPSHOT_FAILED"; exit 0; }
    sum=$(sha256sum "$tmp" 2>/dev/null | awk '{print $1}') || { echo "OP_RESULT=SNAPSHOT_FAILED"; exit 0; }
    case "$sum" in
      *[!0-9a-f]*|"") echo "OP_RESULT=SNAPSHOT_FAILED"; exit 0 ;;
    esac
    [ "$(printf '%s' "$sum" | wc -c | tr -d ' ')" -eq 64 ] || { echo "OP_RESULT=SNAPSHOT_FAILED"; exit 0; }
    echo "OP_SHA256=$sum"
    rc=0
    grep -E '${GATE_B_ROSTER_PATTERN}' "$tmp" || rc=$?
    if [ "$rc" -gt 1 ]; then echo "OP_RESULT=SNAPSHOT_FAILED"; exit 0; fi
    echo "OP_RESULT=OK"
    ;;
  *)
    echo "OP_RESULT=BAD_ARGS"
    ;;
esac
`;

/** What `plan` shows for the root script: operation, arguments and what it does as root. */
export const ROOT_COMMAND_DISPLAY: readonly string[] = [
  "mint <körning> <alias> <scope> <ttl> <namn>: prägla nyckel via nsenter -t <gateway-MainPID> -m + runuser -u gille-gateway; skriv den till /run/m5-op/<körning>/<namn> (0600)",
  "revoke <alias>: återkalla en op-nyckel på samma väg",
  "inventory: läs nyckelinventariet (alias, scope, utgång; inga nycklar eller hashar)",
  "has-key <körning> <namn>: finns nyckelfilen?",
  "remove-key <körning> <namn>: ta bort nyckelfilen när systemd har sin kopia",
  "remove-run <körning>: ta bort /run/m5-op/<körning>",
  "list-runs: lista kataloger i /run/m5-op",
  "snapshot-config <fil>: läs filen en gång till root-ägd tmpfs, skriv ut sha256 och sanerade roster-nycklar",
];

/** Last `OP_RESULT=` code in the script's stdout, or null. */
export function rootResult(stdout: string): string | null {
  const matches = [...stdout.matchAll(/^OP_RESULT=([A-Z_]+)$/gm)];
  return matches.length === 0 ? null : matches[matches.length - 1]![1]!;
}
