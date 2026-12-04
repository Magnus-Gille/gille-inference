#!/bin/sh
# Reviewed llama-swap launcher for the Gufo engine (INFER-545).
#
# Installed beside a pinned `gufo-runtime.env` in a runtime release directory, e.g.
#   <llama-runtime>/releases/gufo-0.38.1-<digest12>/bin/{gufo-server.sh,gufo-runtime.env}
# scripts/stage-gufo-runtime.sh writes that env file from the digest-pinned image. It holds
# only absolute /nix/store paths, which this launcher validates instead of sourcing, so the
# file can never inject code.
#
# llama-swap calls:  gufo-server.sh --port <PORT> <gufo llm options...>
# The launcher binds loopback, keeps all engine state under the unit's writable state
# directory (the service's HOME is an empty tmpfs), and execs Gufo so llama-swap signals it
# directly.
set -eu

script_dir=$(CDPATH= cd "$(dirname "$0")" && pwd)
env_file="$script_dir/gufo-runtime.env"
state_dir="${GUFO_STATE_DIR:-/var/lib/gille-inference/llama-swap/gufo}"

store_re='^/nix/store/[a-z0-9]\{32\}-[A-Za-z0-9._+-]\{1,200\}\(/[A-Za-z0-9._+/-]*\)\{0,1\}$'

gufo_bin=""
rocm_path=""
sdk_dir=""
locale_archive=""
while IFS='=' read -r name value; do
  case "$name" in
    ''|'#'*) continue ;;
  esac
  if ! printf '%s\n' "$value" | grep -q "$store_re"; then
    echo "gufo-server: invalid store path for $name in $env_file" >&2
    exit 64
  fi
  case "$name" in
    GUFO_BIN) gufo_bin=$value ;;
    ROCM_PATH) rocm_path=$value ;;
    GUFO_SDK_DIR) sdk_dir=$value ;;
    LOCALE_ARCHIVE) locale_archive=$value ;;
    *) echo "gufo-server: unknown key $name in $env_file" >&2; exit 64 ;;
  esac
done < "$env_file"

for required in "$gufo_bin" "$rocm_path" "$sdk_dir"; do
  if [ -z "$required" ] || [ ! -e "$required" ]; then
    echo "gufo-server: pinned runtime path missing: ${required:-<unset>}" >&2
    exit 66
  fi
done

if [ "$#" -lt 2 ] || [ "$1" != "--port" ]; then
  echo "usage: gufo-server.sh --port <PORT> <gufo llm options...>" >&2
  exit 64
fi
port=$2
shift 2
case "$port" in
  ''|*[!0-9]*) echo "gufo-server: invalid port" >&2; exit 64 ;;
esac

mkdir -p "$state_dir"
export HOME="$state_dir"
export ROCM_PATH="$rocm_path"
export HIP_PLATFORM=amd
export GUFO_SDK_DIR="$sdk_dir"
export GUFO_HIPBLASLT_PLAN_CACHE="$state_dir/hipblaslt-plans"
if [ -n "$locale_archive" ]; then
  export LOCALE_ARCHIVE="$locale_archive"
fi
export LANG=C.UTF-8

exec "$gufo_bin" serve --host 127.0.0.1 --port "$port" llm "$@"
