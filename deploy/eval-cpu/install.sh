#!/usr/bin/env bash
# Install or remove one CPU eval-lane sidecar (INFER-597). Owner step, run with sudo from a clean
# checkout of merged main. Nothing here touches llama-swap, the GPU or the gateway: the gateway
# only routes to a sidecar after HOMESERVER_EVAL_CPU_MODELS names it and the gateway is redeployed.
#
#   sudo bash deploy/eval-cpu/install.sh runtime <built llama-server> <sha256> <40-hex commit>
#   npm run maintenance:run -- --base-url <gateway> -- \
#     sudo --preserve-env=M5_MAINTENANCE_CHILD_DEADLINE_AT bash deploy/eval-cpu/install.sh add <id> <gguf> <gguf sha256> <runtime commit>
#   sudo bash deploy/eval-cpu/install.sh remove <id>
#
# Every artifact is copied into root-owned /opt/gille-inference/eval-cpu and hashed AFTER the copy.
# A runtime is installed once per commit into its own directory and never replaced; each instance
# runs its own copy of one named runtime, so its attestation (/etc/gille-inference/attestations/
# <id>.json: file name, hashes, runtime commit, never a path) always names the bytes it runs.
# Only the gateway can use a sidecar: it serves on a UNIX socket in a directory only its unit can
# write and only root and the gateway's group can enter, and llama-server also demands a
# per-instance bearer key (root:<gateway group> 0640, handed to the unit as a systemd credential).
# The window check below guards against operator mistakes; it trusts the environment that
# `npm run maintenance:run` sets and is not a security boundary (the owner already has sudo).
set -euo pipefail
umask 022
ROOT=/opt/gille-inference/eval-cpu
ETC=/etc/gille-inference/eval-cpu
ATT=/etc/gille-inference/attestations
UNIT=gille-eval-cpu@.service
PERMITS=/run/gille-eval-cpu-permits  # read by start-check.sh
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
MIN_FREE_GIB=${EVAL_CPU_MIN_FREE_GIB:-16}
GATEWAY_GROUP=${EVAL_CPU_GATEWAY_GROUP:-gille-gateway}

ARMED=0  # once 1, every exit path goes through fail() (see add)
die() { if (( ARMED )); then fail "$*"; fi; echo "eval-cpu: $*" >&2; exit 1; }
# Run a long command in the background and wait for it, so a TERM/INT/HUP trap runs at once
# instead of after the command (the window's SIGKILL follows 3 s after its SIGTERM).
bg_wait() { "$@" & wait $!; }
[[ $(id -u) -eq 0 ]] || die "run with sudo"
hex64() { [[ $1 =~ ^[0-9a-f]{64}$ ]] || die "$2 must be 64 lowercase hex characters"; }
hex40() { [[ $1 =~ ^[0-9a-f]{40}$ ]] || die "$2 must be 40 lowercase hex characters"; }
# Ids name the unit's dynamic user gille-eval-cpu-<id>, which systemd limits to 31 characters.
valid_id() { [[ $1 =~ ^[a-z0-9][a-z0-9-]{0,15}$ ]] || die "invalid id (a-z, 0-9, '-', at most 16 characters)"; }
copy_verified() { # src dest sha mode: copy into a root-owned temp file, hash the copy, then rename
  local tmp; tmp=$(mktemp "$2.XXXXXX")
  bg_wait cp --no-preserve=all -- "$1" "$tmp"
  [[ $(bg_wait sha256sum "$tmp" | cut -d' ' -f1) == "$3" ]] || { rm -f "$tmp"; die "sha256 of the copy of $1 does not match"; }
  chown root:root "$tmp"; chmod "$4" "$tmp"; mv -f "$tmp" "$2"
}
oom_kills() { awk '$1 == "oom_kill" { print $2 }' /proc/vmstat; }
# Only the enabled states count: is-enabled also succeeds for "static", which is what a unit
# installed before INFER-803 reports, since it has no [Install] section.
starts_at_boot() { local state; state=$(systemctl is-enabled "$1" 2>/dev/null || true); [[ $state == enabled* ]]; }
usable_free_gib() { awk '$1=="MemAvailable:"{a=$2} $1=="CmaFree:"{c=$2} END{print int((a-c)/1048576)}' /proc/meminfo; }

install -d -o root -g root -m 0755 /opt/gille-inference "$ROOT" "$ROOT/runtime" "$ROOT/models" "$ROOT/instances" "$ETC"
[[ -d $ATT && $(stat -c %u "$ATT") -eq 0 ]] || install -d -o root -g root -m 0755 "$ATT"

case ${1:-} in
runtime)
  src=${2:?built llama-server}; sha=${3:?sha256}; commit=${4:?commit}
  hex64 "$sha" sha256; hex40 "$commit" commit
  [[ ! -e $ROOT/runtime/$commit ]] || die "runtime $commit is already installed (runtimes are never replaced)"
  # Copy and hash first; nothing caller-supplied is ever executed. Probes run on the verified
  # root-owned copy, as nobody.
  stage=$(mktemp -d "$ROOT/runtime/.$commit.XXXXXX"); chmod 0755 "$stage"
  copy_verified "$src" "$stage/llama-server" "$sha" 0755
  as_nobody() { runuser -u nobody -- "$@"; }
  if as_nobody ldd "$stage/llama-server" | grep -E 'libllama|libggml|not found' >/dev/null; then
    rm -rf "$stage"; die "llama-server must be self-contained (build-runtime.sh)"
  fi
  help=$(as_nobody "$stage/llama-server" --help 2>&1 || true)
  [[ $help == *--api-key-file* ]] || { rm -rf "$stage"; die "this build has no --api-key-file"; }
  printf '%s\n' "$sha" >"$stage/SHA256"; chmod 0644 "$stage/SHA256"
  mv -T "$stage" "$ROOT/runtime/$commit"
  echo "runtime $commit installed: $(runuser -u nobody -- "$ROOT/runtime/$commit/llama-server" --version 2>&1 | head -1)"
  ;;
add)
  id=${2:?id}; src=${3:?gguf}; sha=${4:?sha256}; commit=${5:?runtime commit}
  valid_id "$id"; hex64 "$sha" sha256; hex40 "$commit" "runtime commit"
  # Loading a model is done only inside the gateway's verified exclusive maintenance window
  # (AGENTS.md, INFER-563): run this as the child of `npm run maintenance:run`, which drains and
  # fences all inference (GPU and CPU lanes) until this command has exited.
  deadline=${M5_MAINTENANCE_CHILD_DEADLINE_AT:-}
  [[ $deadline =~ ^[0-9]{13}$ ]] || die "run add inside the exclusive window: npm run maintenance:run -- ... -- sudo --preserve-env=M5_MAINTENANCE_CHILD_DEADLINE_AT bash $0 add ..."
  window_left() { (( deadline - $(date +%s%3N) >= $1 * 1000 )) || die "less than $1 s left in the maintenance window"; }
  window_left 300
  getent group "$GATEWAY_GROUP" >/dev/null || die "group $GATEWAY_GROUP does not exist"
  grep -qx "Group=$GATEWAY_GROUP" "$HERE/$UNIT" || die "the unit template grants the socket to another group than $GATEWAY_GROUP"
  getent passwd "$GATEWAY_GROUP" >/dev/null || die "user $GATEWAY_GROUP (the gateway) does not exist"
  command -v node >/dev/null || die "node is needed to check the decision"
  file=$(basename -- "$src"); [[ $file =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.gguf$ ]] || die "unexpected GGUF file name"
  rt=$ROOT/runtime/$commit
  [[ -x $rt/llama-server && -s $rt/SHA256 ]] || die "install runtime $commit first"
  rtsha=$(cat "$rt/SHA256"); hex64 "$rtsha" "runtime sha256"
  free=$(usable_free_gib); (( free >= MIN_FREE_GIB )) || die "only ${free} GiB usable memory free (< ${MIN_FREE_GIB}); try when the GPU and job queue are quieter"
  unit=gille-eval-cpu@$id
  sock=/run/gille-eval-cpu/$id/llama.sock

  # From here every failure, error or signal stops the instance and leaves no attestation: no
  # half-installed or unverified instance keeps serving, now or after a reboot.
  fail() {
    # With set -E a failing $( ) runs this in the subshell first: leave the cleanup to the parent.
    [[ $BASHPID == "$$" ]] || exit 1
    ARMED=0
    trap - ERR TERM INT HUP
    # start-check.sh refuses a boot start without the attestation, so each of these is enough alone.
    systemctl disable "$unit" >/dev/null 2>&1 || true
    rm -f "$ATT/$id.json" "$PERMITS/$id"
    journalctl -u "$unit" -n 20 --no-pager >&2 || true
    systemctl stop "$unit" >/dev/null 2>&1 || true
    systemctl is-active --quiet "$unit" && die "$1; and $unit could NOT be stopped: look at it now"
    starts_at_boot "$unit" && die "$1; $unit stopped, but it could NOT be disabled and would start at boot: look at it now"
    die "$1; $unit stopped, no attestation left"
  }
  set -E
  trap 'fail "a command failed (line $LINENO)"' ERR
  trap 'fail "interrupted (window expired or stopped)"' TERM INT HUP
  ARMED=1
  # Not started at boot until this run has passed: a power cut halfway must not leave it enabled.
  systemctl disable "$unit" >/dev/null 2>&1 || true
  if starts_at_boot "$unit"; then fail "$unit could not be disabled"; fi
  rm -f "$ATT/$id.json"

  # Content-addressed: one directory per GGUF hash, so another instance's model with the same file
  # name can never replace this one's bytes.
  install -d -o root -g root -m 0755 "$ROOT/models/$sha"
  model=$ROOT/models/$sha/$file
  [[ -f $model && $(sha256sum "$model" | cut -d' ' -f1) == "$sha" ]] || copy_verified "$src" "$model" "$sha" 0644
  install -d -o root -g root -m 0755 "$ROOT/instances/$id"
  copy_verified "$rt/llama-server" "$ROOT/instances/$id/llama-server" "$rtsha" 0755
  install -d -o root -g "$GATEWAY_GROUP" -m 0750 "$ETC/keys"
  if [[ ! -s $ETC/keys/$id.key ]]; then
    tmp=$(mktemp "$ETC/keys/.$id.XXXXXX"); head -c 32 /dev/urandom | sha256sum | cut -d' ' -f1 >"$tmp"
    chown "root:$GATEWAY_GROUP" "$tmp"; chmod 0640 "$tmp"; mv -f "$tmp" "$ETC/keys/$id.key"
  fi
  install -o root -g root -m 0755 "$HERE/start-check.sh" "$ROOT/.start-check.new"; mv -f "$ROOT/.start-check.new" "$ROOT/start-check"
  cmp -s "$HERE/$UNIT" "/etc/systemd/system/$UNIT" || install -o root -g root -m 0644 "$HERE/$UNIT" "/etc/systemd/system/$UNIT"
  printf 'MODEL=%s\nCTX=8192\nTHREADS=8\n' "$model" >"$ETC/$id.env.tmp"
  chmod 0644 "$ETC/$id.env.tmp"; mv -f "$ETC/$id.env.tmp" "$ETC/$id.env"

  window_left 240
  before=$(oom_kills)
  systemctl daemon-reload
  # The permit ends with the window, so one left by a killed run opens nothing later.
  install -d -o root -g root -m 0700 "$PERMITS"
  printf '%s\n' "$deadline" >"$PERMITS/$id"
  bg_wait systemctl restart "$unit"
  rm -f "$PERMITS/$id"
  ucurl() { bg_wait curl --unix-socket "$sock" "$@"; }
  up=no
  for _ in $(seq 120); do
    window_left 60
    if ucurl -fsS --max-time 2 http://eval-cpu/health >/dev/null 2>&1; then up=yes; break; fi
    systemctl is-active --quiet "$unit" || fail "unit stopped"
    bg_wait sleep 1
  done
  [[ $up == yes ]] || fail "no /health after 120 tries"
  # The socket must be served by this unit's process and reachable only by root and the gateway.
  main=$(systemctl show -p MainPID --value "$unit")
  # PrivateNetwork: UNIX sockets are listed per network namespace, so look inside the unit's.
  owner=$(nsenter -t "$main" -n ss -Hxlp "src $sock" | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u || true)
  [[ $owner == "$main" ]] || fail "$sock is not served by $unit (MainPID $main)"
  [[ $(stat -c '%G %a' "$(dirname "$sock")") == "$GATEWAY_GROUP 750" ]] || fail "socket directory is not $GATEWAY_GROUP 750"
  [[ $(stat -c '%G' "$sock") == "$GATEWAY_GROUP" && $(( 0$(stat -c '%a' "$sock") & 07 )) == 0 ]] || fail "socket is not group $GATEWAY_GROUP without world access"
  # Prove access the way it is used: the gateway's account can connect, nobody else can.
  bg_wait runuser -u "$GATEWAY_GROUP" -- curl -fsS --max-time 5 --unix-socket "$sock" http://eval-cpu/health >/dev/null \
    || fail "the gateway account cannot reach $sock"
  if bg_wait runuser -u nobody -- curl -fsS --max-time 5 --unix-socket "$sock" http://eval-cpu/health >/dev/null 2>&1; then
    fail "nobody can reach $sock"
  fi
  code=$(ucurl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST -H 'content-type: application/json' \
    -d '{"model":"'"$id"'","state":"x","questions":{"q":{"type":"noul","instructions":"?"}}}' http://eval-cpu/v1/systemone)
  [[ $code == 401 ]] || fail "/v1/systemone without the key answered $code, not 401"
  body=$(ucurl -fsS --max-time 60 -X POST -H 'content-type: application/json' -H @<(printf 'authorization: Bearer %s\n' "$(cat "$ETC/keys/$id.key")") \
    -d '{"model":"'"$id"'","state":"install check","questions":{"q":{"type":"noul","instructions":"Is this a test?"}}}' \
    http://eval-cpu/v1/systemone) || fail "an authenticated decision failed"
  node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const p=JSON.parse(s)?.answers?.q?.noul;process.exit(typeof p==="number"&&p>=0&&p<=1?0:1)})' <<<"$body" \
    || fail "the authenticated decision returned no noul probability in [0,1]"
  [[ $(oom_kills) == "$before" ]] || fail "an OOM kill happened during start"
  window_left 30
  spec=$(cat "/etc/systemd/system/$UNIT" "$ETC/$id.env" | sha256sum | cut -d' ' -f1)
  tmp=$(mktemp "$ATT/.$id.XXXXXX")
  printf '{"schema":1,"model":"%s","ggufFile":"%s","ggufSha256":"%s","runtimeCommit":"%s","specSha256":"%s","attestedAt":"%s"}\n' \
    "$id" "$file" "$sha" "$commit" "$spec" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$tmp"
  chmod 0644 "$tmp"; mv -f "$tmp" "$ATT/$id.json"
  # Proven and attested: start it at boot from now on (INFER-803), ahead of the gateway.
  systemctl enable "$unit"
  starts_at_boot "$unit" || fail "$unit could not be enabled"
  trap - ERR TERM INT HUP
  echo "$unit serves $file with runtime $commit on $sock ($(systemctl show -p MemoryCurrent --value "$unit") bytes)."
  echo "Gateway env: add $id to HOMESERVER_EVAL_CPU_MODELS (comma-separated ids)."
  ;;
remove)
  id=${2:?id}; valid_id "$id"
  echo "Remove $id from HOMESERVER_EVAL_CPU_MODELS and redeploy the gateway first."
  systemctl disable "gille-eval-cpu@$id" 2>/dev/null || true
  rm -f "$ATT/$id.json"
  systemctl stop "gille-eval-cpu@$id" 2>/dev/null || true
  rm -f "$ETC/$id.env" "$ETC/keys/$id.key"
  if systemctl is-active --quiet "gille-eval-cpu@$id"; then die "gille-eval-cpu@$id could NOT be stopped: look at it now"; fi
  if starts_at_boot "gille-eval-cpu@$id"; then die "gille-eval-cpu@$id could NOT be disabled: look at it now"; fi
  echo "stopped; model and runtime files stay in $ROOT"
  ;;
*) die "usage: install.sh runtime|add|remove ..." ;;
esac
