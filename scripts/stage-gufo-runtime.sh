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
export LC_ALL=C

die() { echo "stage-gufo-runtime: $*" >&2; exit 1; }

store_value_re='^/nix/store/[a-z0-9]{32}-[A-Za-z0-9._+-]+(/[A-Za-z0-9._+-]+)*$'

# Canonical inventory of <root>/nix/store plus <root>/gufo-runtime.env, sorted in the C locale.
# One line per entry (directory sizes are filesystem-dependent and therefore omitted):
#   d <mode> <path> | f <mode> <size> <sha256> <path> | l <target> <path>
# Anything else (device, fifo, socket) is printed as `x` so verification fails.
inventory() {
  local root=$1 scope=${2:-nix/store gufo-runtime.env}
  (
    cd "$root"
    # shellcheck disable=SC2086
    python3 -I - $scope <<'PY'
import hashlib, os, stat, sys

def file_type_name(mode):
    if stat.S_ISFIFO(mode):
        return "fifo"
    if stat.S_ISSOCK(mode):
        return "socket"
    if stat.S_ISBLK(mode):
        return "block special file"
    if stat.S_ISCHR(mode):
        return "character special file"
    return "special file"

def walk_paths(roots):
    seen = set()
    items = []
    for root in roots:
        if not os.path.lexists(root):
            sys.exit(f"missing path: {root}")
        stack = [root]
        while stack:
            p = stack.pop()
            if p in seen:
                continue
            seen.add(p)
            items.append(p)
            st = os.lstat(p)
            if stat.S_ISDIR(st.st_mode):
                with os.scandir(p) as it:
                    for entry in it:
                        stack.append(f"{p}/{entry.name}")
    # Sort strictly by raw path bytes to match LC_ALL=C sort -z without filesystem-dependent st_size.
    items.sort(key=lambda s: os.fsencode(s))
    return items

for path in walk_paths(sys.argv[1:]):
    st = os.lstat(path)
    mode = st.st_mode
    if stat.S_ISLNK(mode):
        print(f"l {os.readlink(path)} {path}")
    elif stat.S_ISDIR(mode):
        print(f"d {stat.S_IMODE(mode):o} {path}")
    elif stat.S_ISREG(mode):
        h = hashlib.sha256()
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(1024 * 1024), b""):
                h.update(chunk)
        print(f"f {stat.S_IMODE(mode):o} {st.st_size} {h.hexdigest()} {path}")
    else:
        print(f"x {file_type_name(mode)} {path}")
PY
  )
}

check_env_path_no_symlinks() {
  local root=$1 key=$2 value=$3
  local walk=$root part
  local IFS=/
  for part in ${value#/}; do
    walk=$walk/$part
    [[ ! -L $walk ]] || die "$key path contains a symlink: $walk"
  done
}

check_env_file() {
  local root=$1 name value
  while IFS='=' read -r name value; do
    case "$name" in GUFO_BIN|ROCM_PATH|GUFO_SDK_DIR|LOCALE_ARCHIVE) ;; *) die "unexpected env key: $name" ;; esac
    [[ $value =~ $store_value_re ]] || die "unexpected env value for $name"
    [[ $value != *'/../'* && $value != *'/./'* ]] || die "traversal in $name"
    # Walk every component before existence checks (not just GUFO_BIN): absolute store symlinks
    # would resolve against the host or look dangling inside the staging tree.
    check_env_path_no_symlinks "$root" "$name" "$value"
    [[ -e "$root$value" || -L "$root$value" ]] || die "$name not in staged store: $value"
  done < "$root/gufo-runtime.env"
  local bin
  bin=$(sed -n 's/^GUFO_BIN=//p' "$root/gufo-runtime.env")
  [[ -n $bin ]] || die "GUFO_BIN missing"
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
    rm -r -- "${staging:?}/bin"
    env_json=$(podman image inspect --format '{{json .Config.Env}}' "$image")
    pick() { printf '%s' "$env_json" | tr ',' '\n' | sed -n "s/^.*\"$1=\\([^\"]*\\)\".*$/\\1/p" | head -n1; }
    {
      printf 'GUFO_BIN=%s\n' "$gufo_link"
      printf 'ROCM_PATH=%s\n' "$(pick ROCM_PATH)"
      printf 'GUFO_SDK_DIR=%s\n' "$(pick GUFO_SDK_DIR)"
      printf 'LOCALE_ARCHIVE=%s\n' "$(pick LOCALE_ARCHIVE)"
    } > "$staging/gufo-runtime.env"
    check_env_file "$staging"
    # Normalize to the published form (no write bits) so the manifest also describes the
    # installed tree and can be re-checked after publishing.
    chmod -R a-w -- "$staging/nix" "$staging/gufo-runtime.env"
    listing=$(inventory "$staging")
    ! grep -q '^x ' <<< "$listing" || die "special files in image store"
    printf '%s\n' "$listing" > "$staging/MANIFEST"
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
    [[ $release_bin = /* && $release_bin != *'/../'* && $release_bin != *'/./'* ]] \
      || die "release dir must be a normalized absolute path"
    exec 9> /run/stage-gufo-runtime.lock
    flock -n 9 || die "another install is running"

    # Root must never write through a path another user controls: every existing ancestor of
    # the release directory must be a root-owned real directory without group/other write.
    release_parent=${release_bin%/*}
    walk=""
    IFS=/ read -r -a parts <<< "${release_parent#/}"
    for part in "${parts[@]}"; do
      walk=$walk/$part
      [[ -e $walk ]] || break
      [[ ! -L $walk && -d $walk ]] || die "untrusted release ancestor (symlink or not a dir): $walk"
      [[ $(stat -c %u "$walk") == 0 ]] || die "untrusted release ancestor (not root-owned): $walk"
      [[ -z $(find "$walk" -maxdepth 0 -perm /022 -print) ]] || die "untrusted release ancestor (group/other writable): $walk"
    done
    [[ ! -e $release_bin && ! -L $release_bin ]] || die "release dir already exists: $release_bin"

    mkdir -p /nix/store
    chown root:root /nix /nix/store
    chmod 0755 /nix /nix/store
    snapshot=$(mktemp -d /nix/.gufo-import.XXXXXXXX)
    trap 'chmod -R u+w -- "$snapshot" 2>/dev/null; rm -rf --one-file-system -- "$snapshot"' EXIT
    [[ $(stat -c %d "$snapshot") == $(stat -c %d /nix/store) ]] || die "/nix/store is on another filesystem"
    [[ -f $staging/gufo-runtime.env && ! -L $staging/gufo-runtime.env ]] || die "env file must be a regular file"
    [[ -f $launcher && ! -L $launcher && $(stat -c %s "$launcher") -lt 65536 ]] || die "launcher must be a small regular file"
    [[ -d $staging/nix/store && ! -L $staging/nix && ! -L $staging/nix/store ]] || die "staging store must be a real directory"
    # Snapshot first, verify the snapshot: later changes to the staging tree cannot reach root.
    mkdir -m 0700 "$snapshot/nix"
    cp -a --no-dereference --no-preserve=ownership -- "$staging/nix/store" "$snapshot/nix/store"
    cp -a --no-dereference --no-preserve=ownership -- "$staging/gufo-runtime.env" "$snapshot/gufo-runtime.env"
    chmod 0755 "$snapshot/nix"
    chown -R -h root:root -- "$snapshot"
    install -m 0644 -o root -g root -- "$launcher" "$snapshot/gufo-server.sh"
    [[ $(sha256sum < "$snapshot/gufo-server.sh" | cut -d' ' -f1) == "$launcher_sha" ]] \
      || die "launcher does not match the approved sha256"
    verify_tree "$snapshot" "$expected"

    names=()
    for path in "$snapshot"/nix/store/*; do names+=("nix/store/${path##*/}"); done
    approved_store=$(inventory "$snapshot" "${names[*]}")
    for rel in "${names[@]}"; do
      path=$snapshot/$rel
      target=/$rel
      if [[ -e $target || -L $target ]]; then
        [[ -z $(find "$target" ! -user root -print -quit) ]] || die "$target is not root-owned"
        continue  # contents, modes and exec bits are checked against the manifest below
      fi
      # Same filesystem (checked above): one atomic rename publishes the whole store path.
      mv -T --no-clobber -- "$path" "$target"
      [[ ( -e $target || -L $target ) && ! ( -e $path || -L $path ) ]] || die "failed to publish $target"
    done
    # Re-check what is now live, reused paths included, against the approved inventory.
    live_store=$(inventory / "${names[*]}")
    [[ $live_store == "$approved_store" ]] || die "published /nix/store paths differ from the approved manifest"

    # Publish the release directory with one rename.
    install -d -m 0755 -o root -g root -- "$release_parent"
    staged_release=$(mktemp -d "$release_parent/.gufo-release.XXXXXXXX")
    install -m 0755 -o root -g root -- "$snapshot/gufo-server.sh" "$staged_release/gufo-server.sh"
    install -m 0644 -o root -g root -- "$snapshot/gufo-runtime.env" "$staged_release/gufo-runtime.env"
    chmod 0755 "$staged_release"
    mv -T --no-clobber -- "$staged_release" "$release_bin"
    echo "installed closure $expected; launcher $launcher_sha in $release_bin"
    ;;
  *)
    die "usage: prepare <image@sha256:...> <staging-dir> | verify <tree> <sha> | install <staging-dir> <sha> <launcher> <launcher-sha> <release-bin-dir>"
    ;;
esac
