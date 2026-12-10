#!/usr/bin/env bash
# Owner-run dependency prewarm for one project's offline M5 build cache (INFER-572).
# Run from the operator machine in a clean gille-inference checkout at the accepted release.
# dry-run is local and offline; apply is the only networked step and needs the owner's go-ahead.
# See docs/m5-build-prewarm.md.
set -euo pipefail
usage() {
  printf '%s\n' \
    'm5-build-prewarm.sh dry-run|apply <accepted-full-sha> <project-checkout> <project-full-sha> [options]' \
    'Options (at least one): --cargo-manifest <rel path>  --npm-dir <rel dir>  --ort-target <triple>' \
    'Override (only after review): --replace-cargo-config' \
    'M5_BUILD_DEPLOY_HOST defaults to m5 (owner/operator SSH, NOT m5-build).' \
    'Builds stay offline; this fills only the named repository cache. No worker, SSH or image change.'
}
fail() { printf 'ERROR: %s\n' "$1" >&2; exit "${2:-1}"; }
[[ ${1:-} != --help && ${1:-} != -h ]] || { usage; exit 0; }
[[ $# -ge 4 ]] || { usage >&2; exit 2; }
mode=$1 release=$2 checkout=$3 project_sha=$4; shift 4
host=${M5_BUILD_DEPLOY_HOST:-m5}
[[ $mode == dry-run || $mode == apply ]] || { usage >&2; exit 2; }
[[ $release =~ ^[a-f0-9]{40}$ ]] || fail 'accepted full gille-inference release required.' 2
[[ $project_sha =~ ^[a-f0-9]{40}$ ]] || fail 'exact full project revision required.' 2
[[ $host =~ ^[a-zA-Z0-9][a-zA-Z0-9._@-]*$ ]] || fail 'unsafe SSH selector.' 2
options=()
while [[ $# -gt 0 ]]; do
  case $1 in
    --cargo-manifest|--npm-dir|--ort-target)
      [[ $# -ge 2 && $2 =~ ^[A-Za-z0-9._][A-Za-z0-9._/-]*$ ]] || fail "unsafe value for $1" 2
      options+=("$1" "$2"); shift 2 ;;
    --replace-cargo-config) options+=("$1"); shift ;;
    *) fail "unknown option $1" 2 ;;
  esac
done
[[ ${#options[@]} -gt 0 ]] || fail 'name at least one --cargo-manifest or --npm-dir.' 2

# Replacement objects and lazy fetches could make Git show other bytes than the named commits.
export GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
[[ $(pwd -P) == "$root" && $(git rev-parse --show-toplevel) == "$root" && $(git rev-parse HEAD) == "$release" ]] ||
  fail 'invoked source, cwd and HEAD must match the accepted release.'
status=$(git status --porcelain) || fail 'cannot read the gille-inference worktree status.'
[[ -z $status ]] || fail 'gille-inference worktree must be clean.'
host_script=scripts/m5-build-prewarm-host.py
[[ $(git ls-tree "$release" -- "$host_script") == 100644\ blob\ * || $(git ls-tree "$release" -- "$host_script") == 100755\ blob\ * ]] ||
  fail 'host script must be a regular tracked file.'

# The host check needs Python 3.11+ (tomllib) with lzma; macOS /usr/bin/python3 is older.
python=
for candidate in python3.14 python3.13 python3.12 python3.11 /opt/homebrew/bin/python3 python3; do
  if command -v "$candidate" >/dev/null &&
    "$candidate" -I -c 'import sys, lzma, tomllib, tarfile; sys.exit(not hasattr(tarfile, "data_filter"))' 2>/dev/null; then
    python=$(command -v "$candidate"); break
  fi
done
[[ -n $python ]] || fail 'need Python 3.11.4+ with lzma and tarfile filters (for example Homebrew python3).'

# Project Git runs without system/global config, hooks, fsmonitor or credential prompts, as in the
# m5 build client. Blobs are read raw (no smudge/LFS filters, no export-subst).
pgit() {
  env -i PATH="$PATH" HOME=/nonexistent GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
    GIT_TERMINAL_PROMPT=0 GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL= LC_ALL=C \
    git --no-replace-objects -c core.fsmonitor=false -C "$project_root" "$@"
}
project_root=$(cd -- "$checkout" && pwd -P) || fail 'project checkout not found.'
project_root=$(pgit rev-parse --show-toplevel) || fail 'project checkout is not a Git worktree.'
[[ $(pgit cat-file -t "$project_sha" 2>/dev/null) == commit ]] || fail 'project revision not found in the checkout.'
# Same repository identity as the m5 build client: the realpath of the git common directory,
# so every worktree of the project shares this one cache.
common=$(pgit rev-parse --git-common-dir) || fail 'cannot read the Git common directory.'
repo_id=$("$python" -I -c 'import hashlib, os, sys; print(hashlib.sha256(os.path.realpath(os.path.join(sys.argv[1], sys.argv[2])).encode()).hexdigest())' "$project_root" "$common")

scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
chmod 700 "$scratch"
mkdir -p "$scratch/payload/scripts"
# Only what the prewarm needs leaves this machine: Cargo.toml, Cargo.lock and *.rs files from each
# Cargo workspace root's subtree, the Cargo.toml of each ancestor (so the host sees an enclosing
# workspace), the root toolchain file, and the two npm lock files per npm directory. Built from the exact revision's tree. A
# project .cargo/config* or .npmrc is refused from tree metadata alone; its content is never read.
pgit ls-tree -r -z --full-tree "$project_sha" > "$scratch/tree"
"$python" -I - "$project_root" "$scratch/tree" "$scratch/payload/source.tar" "${options[@]}" <<'PY' || fail 'could not build the minimal project snapshot.'
import io, os, subprocess, sys, tarfile
root, tree, out, options = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4:]
cargo_roots, npm_dirs, ancestors = [], [], set()
for index, flag in enumerate(options[:-1]):
    value = options[index + 1]
    if flag == '--cargo-manifest':
        directory = value.rsplit('/', 1)[0] + '/' if '/' in value else ''
        cargo_roots.append(directory)
        parts = directory.rstrip('/').split('/') if directory else []
        ancestors.update('/'.join(parts[:i]) + '/' if i else '' for i in range(len(parts) + 1))
    elif flag == '--npm-dir':
        npm_dirs.append('' if value == '.' else value + '/')
npmrc_dirs = set(npm_dirs) | ({''} if npm_dirs else set())
npm_ancestors = set()
for d in npm_dirs:
    parts = d.rstrip('/').split('/') if d else []
    npm_ancestors.update('/'.join(parts[:i]) + '/' if i else '' for i in range(len(parts)))
wanted = []
for record in open(tree, 'rb').read().split(b'\0'):
    if not record:
        continue
    meta, path = record.split(b'\t', 1)
    mode, kind, blob = meta.decode().split()
    path = path.decode('utf8')
    directory, _, name = path.rpartition('/')
    directory = directory + '/' if directory else ''
    if any(path in (a + '.cargo/config', a + '.cargo/config.toml') for a in ancestors) or \
            (name == '.npmrc' and directory in npmrc_dirs) or \
            (name == 'npm-shrinkwrap.json' and directory in npm_dirs):
        sys.exit(f'refusing {path}: project Cargo/npm settings could change sources; not supported')
    # Inside a Cargo subtree only what Cargo reads to resolve and fetch is sent: manifests, the
    # lock and Rust sources (target discovery). Keystores, data, assets and the rest stay here.
    cargo_file = name in ('Cargo.toml', 'Cargo.lock') or name.endswith('.rs')
    selected = (any(path.startswith(root) for root in cargo_roots) and cargo_file
                or path in ('rust-toolchain.toml', 'rust-toolchain')
                or (name == 'Cargo.toml' and directory in ancestors)
                or any(path in (d + 'package.json', d + 'package-lock.json') for d in npm_dirs)
                or (name == 'package.json' and directory in npm_ancestors))
    if not selected or kind == 'commit':
        continue
    # Protected paths are refused from the tree listing, before any blob is read or sent (the
    # host rules: forbidden() in the host script).
    if any(part.lower().startswith('.env') or part.lower() in ('secrets', '.git', 'data', '.npmrc', '.netrc')
           for part in path.split('/')):
        sys.exit(f'refusing {path}: forbidden path in the selected snapshot; nothing was sent')
    if kind != 'blob' or mode not in ('100644', '100755'):
        sys.exit(f'refusing {path}: links and special entries are not sent')
    wanted.append((path, blob, mode))
env = {'PATH': os.environ['PATH'], 'HOME': '/nonexistent', 'GIT_CONFIG_NOSYSTEM': '1',
       'GIT_CONFIG_GLOBAL': '/dev/null', 'GIT_TERMINAL_PROMPT': '0', 'LC_ALL': 'C',
       'GIT_NO_REPLACE_OBJECTS': '1', 'GIT_NO_LAZY_FETCH': '1', 'GIT_ALLOW_PROTOCOL': ''}
git = ['git', '--no-replace-objects', '-c', 'core.fsmonitor=false', '-C', root]
sizes = subprocess.run([*git, 'cat-file', '--batch-check=%(objectsize)'],
                       input=''.join(b + '\n' for _, b, _ in wanted).encode(),
                       capture_output=True, check=True, env=env).stdout.split()
if sum(int(size) for size in sizes) > 128 * 1024 * 1024:
    sys.exit('project snapshot exceeds 128 MiB')
batch = subprocess.run([*git, 'cat-file', '--batch'],
                       input=''.join(b + '\n' for _, b, _ in wanted).encode(),
                       capture_output=True, check=True, env=env).stdout
view, offset = memoryview(batch), 0
with tarfile.open(out, 'w', format=tarfile.PAX_FORMAT) as archive:
    for path, blob, mode in wanted:
        end = batch.index(b'\n', offset)
        header = batch[offset:end].split()
        if header[0].decode() != blob or header[1] != b'blob':
            sys.exit(f'unexpected object for {path}')
        size = int(header[2])
        data = bytes(view[end + 1:end + 1 + size])
        offset = end + 1 + size + 1
        info = tarfile.TarInfo(path)
        info.size, info.mode = size, 0o755 if mode == '100755' else 0o644
        archive.addfile(info, io.BytesIO(data))
PY
size=$(wc -c < "$scratch/payload/source.tar")
(( size <= 128 * 1024 * 1024 )) || fail 'project snapshot exceeds 128 MiB.'
git --no-replace-objects show "$release:$host_script" > "$scratch/payload/$host_script"
printf '%s\n' "$release" > "$scratch/payload/.prewarm-release"

# Check the exact archive that would be sent with the host's own rules (forbidden paths such as
# .env* or secrets/, links, lockfile allowlist) before anything leaves this machine.
"$python" -I "$scratch/payload/$host_script" check --archive "$scratch/payload/source.tar" "${options[@]}" ||
  fail 'the project snapshot or its lockfiles are refused; nothing was sent.'
printf 'Snapshot files (only these leave this machine):\n'
tar -tf "$scratch/payload/source.tar" | sed 's/^/  /'
printf 'Plan: %s prewarm of repository cache %s at project revision %s (%s bytes) with release %s on %s.\n' \
  "$mode" "$repo_id" "$project_sha" "$size" "$release" "$host"
[[ $mode == apply ]] || exit 0

ssh_args=(-T -o BatchMode=yes -o ForwardAgent=no -o ClearAllForwardings=yes
  -o 'SendEnv=-*' -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=2)
remote_args=$(printf ' %q' --release "$release" --repo-id "$repo_id" "${options[@]}")
# Root unpacks only this allowlisted payload into a fresh private directory, runs the reviewed
# host script from it and removes it. No credential is accepted or forwarded.
tar -cf - -C "$scratch/payload" .prewarm-release "$host_script" source.tar | (
  for name in $(compgen -e); do
    case "$name" in HOME|PATH|SSH_AUTH_SOCK|USER|LOGNAME) ;; *) unset "$name" ;; esac
  done
  ssh "${ssh_args[@]}" -- "$host" \
    "sudo -n /bin/bash -c 'set -euo pipefail; umask 077; stage=\$(mktemp -d /root/.m5-build-prewarm.XXXXXX); trap \"rm -rf -- \$stage\" EXIT; tar --no-same-owner -xf - -C \$stage; chown -R root:root \$stage; chmod -R go-w \$stage; python3 -I \$stage/$host_script apply$remote_args < \$stage/source.tar'"
)
printf '%s\n' 'Prewarm finished. Verify with the project build command through m5 build (offline).'
