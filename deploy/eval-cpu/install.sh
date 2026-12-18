#!/usr/bin/env bash
# Install or remove one CPU eval-lane sidecar (INFER-597). Owner step, run with sudo from a clean
# checkout of merged main. Nothing here touches llama-swap, the GPU or the gateway: the gateway
# only routes to a sidecar after HOMESERVER_EVAL_CPU_MODELS names it and the gateway is redeployed.
#
#   sudo bash deploy/eval-cpu/install.sh runtime <built llama-server> <sha256> <40-hex commit>
#   sudo bash deploy/eval-cpu/install.sh add <id> <port 8110-8119> <gguf> <gguf sha256>
#   sudo bash deploy/eval-cpu/install.sh remove <id>
#
# Every artifact is copied into root-owned /opt/gille-inference/eval-cpu and hashed AFTER the copy,
# so the unit only runs bytes root holds. `add` starts the unit, waits for /health, checks that no
# OOM kill happened, and writes the attestation the gateway publishes
# (/etc/gille-inference/attestations/<id>.json: file name, hashes, runtime commit; never a path).
set -euo pipefail
umask 022
ROOT=/opt/gille-inference/eval-cpu
ETC=/etc/gille-inference/eval-cpu
ATT=/etc/gille-inference/attestations
UNIT=gille-eval-cpu@.service
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
MIN_FREE_GIB=${EVAL_CPU_MIN_FREE_GIB:-16}

die() { echo "eval-cpu: $*" >&2; exit 1; }
[[ $(id -u) -eq 0 ]] || die "run with sudo"
hex64() { [[ $1 =~ ^[0-9a-f]{64}$ ]] || die "$2 must be 64 lowercase hex characters"; }
copy_verified() { # src dest sha: copy into a root-owned temp file, hash the copy, then rename
  local tmp; tmp=$(mktemp "$2.XXXXXX")
  cat -- "$1" >"$tmp"
  [[ $(sha256sum "$tmp" | cut -d' ' -f1) == "$3" ]] || { rm -f "$tmp"; die "sha256 of the copy of $1 does not match"; }
  chown root:root "$tmp"; chmod "$4" "$tmp"; mv -f "$tmp" "$2"
}
oom_kills() { awk '$1 == "oom_kill" { print $2 }' /proc/vmstat; }
usable_free_gib() { awk '$1=="MemAvailable:"{a=$2} $1=="CmaFree:"{c=$2} END{print int((a-c)/1048576)}' /proc/meminfo; }

install -d -o root -g root -m 0755 /opt/gille-inference "$ROOT" "$ROOT/runtime" "$ROOT/runtime/bin" "$ROOT/models" "$ETC"
[[ -d $ATT && $(stat -c %u "$ATT") -eq 0 ]] || install -d -o root -g root -m 0755 "$ATT"

case ${1:-} in
runtime)
  src=${2:?built llama-server}; sha=${3:?sha256}; commit=${4:?commit}
  hex64 "$sha" sha256; [[ $commit =~ ^[0-9a-f]{40}$ ]] || die "commit must be 40 hex characters"
  if ldd "$src" | grep -E 'libllama|libggml|not found' >/dev/null; then die "llama-server must be self-contained (build-runtime.sh)"; fi
  copy_verified "$src" "$ROOT/runtime/bin/llama-server" "$sha" 0755
  printf '%s\n' "$commit" >"$ROOT/runtime/COMMIT"; chmod 0644 "$ROOT/runtime/COMMIT"
  echo "runtime $commit installed: $("$ROOT/runtime/bin/llama-server" --version 2>&1 | head -1)"
  echo "Restart running sidecars to use it: systemctl restart 'gille-eval-cpu@*'"
  ;;
add)
  id=${2:?id}; port=${3:?port}; src=${4:?gguf}; sha=${5:?sha256}
  [[ $id =~ ^[a-z0-9][a-z0-9.-]{0,63}$ ]] || die "invalid id"
  [[ $port =~ ^81(1[0-9])$ ]] || die "port must be 8110-8119"
  hex64 "$sha" sha256
  file=$(basename -- "$src"); [[ $file =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.gguf$ ]] || die "unexpected GGUF file name"
  [[ -x $ROOT/runtime/bin/llama-server && -s $ROOT/runtime/COMMIT ]] || die "install the runtime first"
  commit=$(cat "$ROOT/runtime/COMMIT")
  if ss -Hltn "sport = :$port" | grep -q . && ! systemctl is-active --quiet "gille-eval-cpu@$id"; then die "port $port is in use"; fi
  free=$(usable_free_gib); (( free >= MIN_FREE_GIB )) || die "only ${free} GiB usable memory free (< ${MIN_FREE_GIB}); try when the GPU and job queue are quieter"
  copy_verified "$src" "$ROOT/models/$file" "$sha" 0644
  cmp -s "$HERE/$UNIT" "/etc/systemd/system/$UNIT" || install -o root -g root -m 0644 "$HERE/$UNIT" "/etc/systemd/system/$UNIT"
  printf 'MODEL=%s\nPORT=%s\nCTX=8192\nTHREADS=8\n' "$ROOT/models/$file" "$port" >"$ETC/$id.env.tmp"
  chmod 0644 "$ETC/$id.env.tmp"; mv -f "$ETC/$id.env.tmp" "$ETC/$id.env"
  rm -f "$ATT/$id.json"
  before=$(oom_kills)
  systemctl daemon-reload
  systemctl enable "gille-eval-cpu@$id" >/dev/null
  systemctl restart "gille-eval-cpu@$id"
  for _ in $(seq 120); do
    curl -fsS --max-time 2 "http://127.0.0.1:$port/health" >/dev/null 2>&1 && break
    systemctl is-active --quiet "gille-eval-cpu@$id" || { journalctl -u "gille-eval-cpu@$id" -n 20 --no-pager >&2; die "unit stopped"; }
    sleep 1
  done
  curl -fsS --max-time 2 "http://127.0.0.1:$port/health" >/dev/null || die "no /health after 120 s"
  [[ $(oom_kills) == "$before" ]] || die "an OOM kill happened during start; stop the unit and look"
  spec=$(cat "/etc/systemd/system/$UNIT" "$ETC/$id.env" | sha256sum | cut -d' ' -f1)
  tmp=$(mktemp "$ATT/.$id.XXXXXX")
  printf '{"schema":1,"model":"%s","ggufFile":"%s","ggufSha256":"%s","runtimeCommit":"%s","specSha256":"%s","attestedAt":"%s"}\n' \
    "$id" "$file" "$sha" "$commit" "$spec" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$tmp"
  chmod 0644 "$tmp"; mv -f "$tmp" "$ATT/$id.json"
  echo "gille-eval-cpu@$id serves $file on 127.0.0.1:$port ($(systemctl show -p MemoryCurrent --value "gille-eval-cpu@$id") bytes)."
  echo "Gateway env entry: $id=http://127.0.0.1:$port/v1  (HOMESERVER_EVAL_CPU_MODELS, comma-separated)"
  ;;
remove)
  id=${2:?id}; [[ $id =~ ^[a-z0-9][a-z0-9.-]{0,63}$ ]] || die "invalid id"
  echo "Remove $id from HOMESERVER_EVAL_CPU_MODELS and redeploy the gateway first."
  systemctl disable --now "gille-eval-cpu@$id" 2>/dev/null || true
  rm -f "$ETC/$id.env" "$ATT/$id.json"
  echo "stopped; model files stay in $ROOT/models"
  ;;
*) die "usage: install.sh runtime|add|remove ..." ;;
esac
