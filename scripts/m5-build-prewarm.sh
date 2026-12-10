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
      [[ $# -ge 2 && $2 =~ ^[A-Za-z0-9._/-]+$ ]] || fail "unsafe value for $1" 2
      options+=("$1" "$2"); shift 2 ;;
    *) fail "unknown option $1" 2 ;;
  esac
done
[[ ${#options[@]} -gt 0 ]] || fail 'name at least one --cargo-manifest or --npm-dir.' 2

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
[[ $(pwd -P) == "$root" && $(git rev-parse --show-toplevel) == "$root" && $(git rev-parse HEAD) == "$release" ]] ||
  fail 'invoked source, cwd and HEAD must match the accepted release.'
[[ -z $(git status --porcelain) ]] || fail 'gille-inference worktree must be clean.'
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

# Same repository identity as the m5 build client: the realpath of the git common directory,
# so every worktree of the project shares this one cache.
project_root=$(git -C "$checkout" rev-parse --show-toplevel) || fail 'project checkout is not a Git worktree.'
repo_id=$("$python" -I - "$project_root" <<'PY'
import hashlib, os, subprocess, sys
root = os.path.realpath(sys.argv[1])
common = subprocess.run(['git', '-C', root, 'rev-parse', '--git-common-dir'], check=True,
                        capture_output=True, text=True).stdout.strip()
print(hashlib.sha256(os.path.realpath(os.path.join(root, common)).encode()).hexdigest())
PY
)
[[ $(git -C "$project_root" cat-file -t "$project_sha" 2>/dev/null) == commit ]] || fail 'project revision not found in the checkout.'

scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
chmod 700 "$scratch"
mkdir -p "$scratch/payload/scripts"
git -C "$project_root" archive --format=tar -o "$scratch/payload/source.tar" "$project_sha"
size=$(wc -c < "$scratch/payload/source.tar")
(( size <= 128 * 1024 * 1024 )) || fail 'project snapshot exceeds 128 MiB.'
git show "$release:$host_script" > "$scratch/payload/$host_script"
printf '%s\n' "$release" > "$scratch/payload/.prewarm-release"

# Check the exact archive that would be sent with the host's own rules (forbidden paths such as
# .env* or secrets/, links, lockfile allowlist) before anything leaves this machine.
"$python" -I "$scratch/payload/$host_script" check --archive "$scratch/payload/source.tar" "${options[@]}" ||
  fail 'the project snapshot or its lockfiles are refused; nothing was sent.'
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
    "sudo -n /bin/bash -c 'set -euo pipefail; umask 077; stage=\$(mktemp -d /root/.m5-build-prewarm.XXXXXX); trap \"rm -rf -- \$stage\" EXIT; tar --no-same-owner -xf - -C \$stage; chown -R root:root \$stage; python3 -I \$stage/$host_script apply$remote_args < \$stage/source.tar'"
)
printf '%s\n' 'Prewarm finished. Verify with the project build command through m5 build (offline).'
