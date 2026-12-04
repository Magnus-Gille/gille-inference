#!/usr/bin/env bash
# Stage the Gufo engine as a native, read-only Nix closure for llama-swap (INFER-545).
#
# Why: the llama-swap unit (NoNewPrivileges, no subuid, ProtectHome=tmpfs, no AF_NETLINK)
# cannot run a rootless container, and weakening that isolation is not acceptable. The Gufo
# image is a Nix closure whose binaries reference only /nix/store, and ProtectSystem=strict
# leaves /nix readable to the service. Extracting the digest-pinned closure to /nix/store
# lets llama-swap launch Gufo natively with the unit's existing /dev/kfd + render allow-list.
#
#   prepare (as the image owner, no root):
#     stage-gufo-runtime.sh prepare <image@sha256:digest> <staging-dir>
#       exports /nix/store from the pinned image into <staging-dir>/nix/store, writes
#       <staging-dir>/gufo-runtime.env and <staging-dir>/MANIFEST.sha256; prints its sha256.
#   install (root, owner-approved):
#     stage-gufo-runtime.sh install <staging-dir> <manifest-sha256> <release-bin-dir> <launcher>
#       re-verifies the manifest, copies only missing store paths into /nix/store (an existing
#       path must be byte-identical), makes them root-owned and read-only, and installs the
#       launcher plus env file into <release-bin-dir>.
#   verify:
#     stage-gufo-runtime.sh verify <staging-dir> <manifest-sha256>
#
# There is no Nix database on the host: never run nix-collect-garbage against this store.
set -euo pipefail

die() { echo "stage-gufo-runtime: $*" >&2; exit 1; }

manifest_of() {
  # Content manifest: every regular file's sha256 and every symlink's target, sorted.
  local root=$1
  (
    cd "$root"
    find nix/store -type f -print0 | sort -z | xargs -0 sha256sum
    find nix/store -type l -print0 | sort -z | while IFS= read -r -d '' link; do
      printf 'symlink %s -> %s\n' "$link" "$(readlink "$link")"
    done
  )
}

verify_staging() {
  local staging=$1 expected=$2
  [[ $expected =~ ^[0-9a-f]{64}$ ]] || die "manifest sha256 must be 64 hex characters"
  local actual
  actual=$(sha256sum "$staging/MANIFEST.sha256" | cut -d' ' -f1)
  [[ $actual == "$expected" ]] || die "manifest hash mismatch: $actual"
  diff -q <(manifest_of "$staging") "$staging/MANIFEST.sha256" >/dev/null \
    || die "staged files differ from MANIFEST.sha256"
}

cmd=${1:-}
case "$cmd" in
  prepare)
    image=${2:-}; staging=${3:-}
    [[ $image =~ @sha256:[0-9a-f]{64}$ ]] || die "image must be pinned by @sha256 digest"
    [[ -n $staging && ! -e $staging ]] || die "staging dir must be a new path"
    mkdir -p "$staging"
    cid=$(podman create --pull=never --network=none "$image" /bin/true)
    trap 'podman rm -f "$cid" >/dev/null 2>&1 || true' EXIT
    podman export "$cid" | tar -x -C "$staging" nix/store bin/gufo
    gufo_link=$(readlink "$staging/bin/gufo")
    rm -rf "$staging/bin"
    env_json=$(podman image inspect --format '{{json .Config.Env}}' "$image")
    pick() { printf '%s' "$env_json" | tr ',' '\n' | sed -n "s/^.*\"$1=\\([^\"]*\\)\".*$/\\1/p" | head -n1; }
    {
      printf 'GUFO_BIN=%s\n' "$gufo_link"
      printf 'ROCM_PATH=%s\n' "$(pick ROCM_PATH)"
      printf 'GUFO_SDK_DIR=%s\n' "$(pick GUFO_SDK_DIR)"
      printf 'LOCALE_ARCHIVE=%s\n' "$(pick LOCALE_ARCHIVE)"
    } > "$staging/gufo-runtime.env"
    while IFS='=' read -r _ value; do
      [[ $value =~ ^/nix/store/[a-z0-9]{32}-[A-Za-z0-9._+-]+(/[A-Za-z0-9._+/-]*)?$ ]] \
        || die "unexpected env value: $value"
      [[ -e "$staging$value" ]] || die "env path not in staged store: $value"
    done < "$staging/gufo-runtime.env"
    manifest_of "$staging" > "$staging/MANIFEST.sha256"
    sha256sum "$staging/MANIFEST.sha256" | cut -d' ' -f1
    ;;
  verify)
    verify_staging "${2:?staging dir}" "${3:?manifest sha256}"
    echo "verified"
    ;;
  install)
    staging=${2:?staging dir}; expected=${3:?manifest sha256}; release_bin=${4:?release bin dir}
    launcher=${5:?launcher path}
    [[ $(id -u) -eq 0 ]] || die "install must run as root"
    verify_staging "$staging" "$expected"
    mkdir -p /nix/store
    chmod 0755 /nix /nix/store
    for path in "$staging"/nix/store/*; do
      name=${path##*/}
      if [[ -e /nix/store/$name ]]; then
        diff -rq --no-dereference "$path" "/nix/store/$name" >/dev/null \
          || die "existing /nix/store/$name differs from the pinned closure"
        continue
      fi
      cp -a --no-preserve=ownership "$path" "/nix/store/$name.partial"
      chown -R -h root:root "/nix/store/$name.partial"
      chmod -R a-w,a+rX "/nix/store/$name.partial"
      mv -T "/nix/store/$name.partial" "/nix/store/$name"
    done
    install -d -m 0755 "$release_bin"
    install -m 0755 "$launcher" "$release_bin/gufo-server.sh"
    install -m 0644 "$staging/gufo-runtime.env" "$release_bin/gufo-runtime.env"
    echo "installed $(wc -l < "$staging/MANIFEST.sha256") manifest entries; launcher in $release_bin"
    ;;
  *)
    die "usage: prepare <image@sha256:...> <staging-dir> | verify <staging-dir> <sha> | install <staging-dir> <sha> <release-bin-dir> <launcher>"
    ;;
esac
