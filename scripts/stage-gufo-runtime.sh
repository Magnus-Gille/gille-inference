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
#     stage-gufo-runtime.sh prepare <image@sha256:digest> <new-staging-dir>
#       exports /nix/store from the pinned image, writes gufo-runtime.env, and prints the
#       sha256 of MANIFEST, a canonical inventory (type, mode, size/target, content hash) of the
#       store AND the env file. Only that hash, the launcher's sha256, and the image digest
#       need owner approval.
#   install (root, owner-approved):
#     stage-gufo-runtime.sh install <staging-dir> <manifest-sha256> <launcher> <launcher-sha256> <release-bin-dir>
#       copies the staging tree (never following links) into a fresh root-only snapshot,
#       verifies the SNAPSHOT against the approved manifest, rejects special files, checks that
#       GUFO_BIN is an executable regular file inside the closure, and publishes only from the
#       snapshot. A store path that already exists must match the manifest and be root-owned
#       with no write bits. Store paths are published with unique temporary names and an atomic
#       rename; the snapshot is always removed.
#   verify:
#     stage-gufo-runtime.sh verify <tree> <manifest-sha256>
#
# There is no Nix database on the host: never run nix-collect-garbage against this store.
set -euo pipefail
umask 022

die() { echo "stage-gufo-runtime: $*" >&2; exit 1; }

store_value_re='^/nix/store/[a-z0-9]{32}-[A-Za-z0-9._+-]+(/[A-Za-z0-9._+-]+)*$'

# Canonical inventory of <root>/nix/store plus <root>/gufo-runtime.env. One line per entry:
#   d <mode> <path> | f <mode> <size> <sha256> <path> | l <target> <path>
# Anything else (device, fifo, socket) is printed as `x` so verification fails.
inventory() {
  local root=$1
  (
    cd "$root"
    find nix/store gufo-runtime.env -printf '%y %m %s %p\0' | sort -z | while IFS= read -r -d '' entry; do
      type=${entry%% *}; rest=${entry#* }
      mode=${rest%% *}; rest=${rest#* }
      size=${rest%% *}; path=${rest#* }
      case "$type" in
        d) printf 'd %s %s\n' "$mode" "$path" ;;
        f) printf 'f %s %s %s %s\n' "$mode" "$size" "$(sha256sum < "$path" | cut -d' ' -f1)" "$path" ;;
        l) printf 'l %s %s\n' "$(readlink -- "$path")" "$path" ;;
        *) printf 'x %s %s\n' "$type" "$path" ;;
      esac
    done
  )
}

check_env_file() {
  local root=$1 name value
  while IFS='=' read -r name value; do
    case "$name" in GUFO_BIN|ROCM_PATH|GUFO_SDK_DIR|LOCALE_ARCHIVE) ;; *) die "unexpected env key: $name" ;; esac
    [[ $value =~ $store_value_re ]] || die "unexpected env value for $name"
    [[ $value != *'/../'* && $value != *'/./'* ]] || die "traversal in $name"
    [[ -e "$root$value" || -L "$root$value" ]] || die "$name not in staged store: $value"
  done < "$root/gufo-runtime.env"
  local bin
  bin=$(sed -n 's/^GUFO_BIN=//p' "$root/gufo-runtime.env")
  [[ -n $bin ]] || die "GUFO_BIN missing"
  # GUFO_BIN must name an executable regular file inside the closure with no symlink on the
  # way: store symlinks are absolute and would otherwise resolve against the host.
  local walk=$root part
  local IFS=/
  for part in ${bin#/}; do
    walk=$walk/$part
    [[ ! -L $walk ]] || die "GUFO_BIN path contains a symlink: $walk"
  done
  [[ -f $root$bin && -x $root$bin ]] || die "GUFO_BIN is not an executable regular file"
}

verify_tree() {
  local root=$1 expected=$2
  [[ $expected =~ ^[0-9a-f]{64}$ ]] || die "manifest sha256 must be 64 hex characters"
  local listing actual
  listing=$(inventory "$root")
  actual=$(printf '%s\n' "$listing" | sha256sum | cut -d' ' -f1)
  [[ $actual == "$expected" ]] || die "tree does not match the approved manifest ($actual)"
  ! grep -q '^x ' <<< "$listing" || die "special files present"
  check_env_file "$root"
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
    rm -r -- "$staging/bin"
    env_json=$(podman image inspect --format '{{json .Config.Env}}' "$image")
    pick() { printf '%s' "$env_json" | tr ',' '\n' | sed -n "s/^.*\"$1=\\([^\"]*\\)\".*$/\\1/p" | head -n1; }
    {
      printf 'GUFO_BIN=%s\n' "$gufo_link"
      printf 'ROCM_PATH=%s\n' "$(pick ROCM_PATH)"
      printf 'GUFO_SDK_DIR=%s\n' "$(pick GUFO_SDK_DIR)"
      printf 'LOCALE_ARCHIVE=%s\n' "$(pick LOCALE_ARCHIVE)"
    } > "$staging/gufo-runtime.env"
    check_env_file "$staging"
    ! inventory "$staging" | grep -q '^x ' || die "special files in image store"
    printf '%s\n' "$(inventory "$staging")" > "$staging/MANIFEST"
    sha256sum < "$staging/MANIFEST" | cut -d' ' -f1
    ;;
  verify)
    verify_tree "${2:?tree}" "${3:?manifest sha256}"
    echo "verified"
    ;;
  install)
    staging=${2:?staging dir}; expected=${3:?manifest sha256}; launcher=${4:?launcher}
    launcher_sha=${5:?launcher sha256}; release_bin=${6:?release bin dir}
    [[ $(id -u) -eq 0 ]] || die "install must run as root"
    [[ $launcher_sha =~ ^[0-9a-f]{64}$ ]] || die "launcher sha256 must be 64 hex characters"
    [[ $release_bin = /* && $release_bin != *'/../'* ]] || die "release dir must be an absolute path"
    exec 9> /run/stage-gufo-runtime.lock
    flock -n 9 || die "another install is running"

    mkdir -p /nix/store
    chown root:root /nix /nix/store
    chmod 0755 /nix /nix/store
    snapshot=$(mktemp -d /nix/.gufo-import.XXXXXXXX)
    trap 'rm -rf --one-file-system -- "$snapshot"' EXIT
    # Snapshot first, verify the snapshot: later changes to the staging tree cannot reach root.
    cp -a --no-dereference --no-preserve=ownership -- "$staging/nix" "$staging/gufo-runtime.env" "$snapshot/"
    chown -R -h root:root -- "$snapshot"
    install -m 0644 -o root -g root -- "$launcher" "$snapshot/gufo-server.sh"
    [[ $(sha256sum < "$snapshot/gufo-server.sh" | cut -d' ' -f1) == "$launcher_sha" ]] \
      || die "launcher does not match the approved sha256"
    verify_tree "$snapshot" "$expected"

    for path in "$snapshot"/nix/store/*; do
      name=${path##*/}
      target=/nix/store/$name
      if [[ -e $target || -L $target ]]; then
        [[ -z $(find "$target" ! -user root -print -quit) ]] || die "$target is not root-owned"
        [[ -z $(find "$target" ! -type l -perm /222 -print -quit) ]] || die "$target has write bits"
        diff -r --no-dereference -q -- "$path" "$target" >/dev/null || die "$target differs from the closure"
        continue
      fi
      chmod -R a-w,a+rX -- "$path"
      # Same filesystem: one atomic rename publishes the whole store path.
      mv -T --no-clobber -- "$path" "$target"
      [[ -e $target && ! -e $path ]] || die "failed to publish $target"
    done

    install -d -m 0755 -o root -g root -- "$release_bin"
    install -m 0755 -o root -g root -- "$snapshot/gufo-server.sh" "$release_bin/gufo-server.sh"
    install -m 0644 -o root -g root -- "$snapshot/gufo-runtime.env" "$release_bin/gufo-runtime.env"
    echo "installed closure $expected; launcher $launcher_sha in $release_bin"
    ;;
  *)
    die "usage: prepare <image@sha256:...> <staging-dir> | verify <tree> <sha> | install <staging-dir> <sha> <launcher> <launcher-sha> <release-bin-dir>"
    ;;
esac
