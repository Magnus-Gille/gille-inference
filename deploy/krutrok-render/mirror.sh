#!/bin/bash
# Mirror of the krutrok repo for the render runner (INFER-562). Runs as krutrok-mirror in its
# sandbox unit (internet only), never as root and never on job content.
#
#   mirror.sh MIRROR KEYDIR fetch          fetch every branch from origin
#   mirror.sh MIRROR KEYDIR gc             pack the mirror if git finds it due
#   mirror.sh MIRROR KEYDIR has SHA        exit 0 if the commit is present
#   mirror.sh MIRROR KEYDIR resolve BRANCH print the commit of the branch
#   mirror.sh MIRROR KEYDIR archive SHA    write `git archive` of the commit to stdout
#   mirror.sh MIRROR KEYDIR probe HOST:PORT...
#                                          self-test: print LEAK for every address that accepts a
#                                          connection and NET if origin cannot be reached
#
# KEYDIR may hold deploy_key (a read-only deploy key) and known_hosts for an SSH origin.
set -euo pipefail
export LC_ALL=C GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0
export HOME=/nonexistent GIT_CEILING_DIRECTORIES=/
m=$1 keys=$2 cmd=$3
if [ -r "$keys/deploy_key" ]; then
  export GIT_SSH_COMMAND="ssh -F none -i $keys/deploy_key -o IdentitiesOnly=yes -o BatchMode=yes -o UserKnownHostsFile=$keys/known_hosts -o StrictHostKeyChecking=yes"
fi
clean_stale() {
  # The dispatcher runs one mirror unit at a time, so a lock or temporary pack that is here now was
  # left by a unit that was killed. A left packed-refs.lock would make later fetches fail for good.
  find "$m/" -type f \( -name '*.lock' -o -name gc.pid -o -path '*/objects/pack/tmp_*' -o -path '*/objects/pack/.tmp-*' \) -delete
}
case $cmd in
fetch)
  clean_stale
  timeout -k 10 280 git -C "$m" -c gc.auto=0 -c maintenance.auto=false fetch --quiet --prune --no-tags origin '+refs/heads/*:refs/heads/*'
  ;;
# git would start this in the background after a fetch, where systemd kills it as soon as the fetch
# returns and its unit ends: the mirror was never packed and kept growing (INFER-564).
gc)
  clean_stale
  timeout -k 10 280 git -C "$m" -c gc.autoDetach=false -c pack.threads=2 -c pack.windowMemory=256m gc --auto --quiet
  ;;
has) [[ $4 =~ ^[0-9a-f]{40}$ ]] && git -C "$m" cat-file -e "$4^{commit}" ;;
resolve) git -C "$m" check-ref-format "refs/heads/$4" && git -C "$m" rev-parse --verify --quiet "refs/heads/$4^{commit}" ;;
archive) [[ $4 =~ ^[0-9a-f]{40}$ ]] && git -C "$m" archive --format=tar "$4" ;;
probe)
  shift 3
  /usr/bin/python3 -I - <<'PY_PROBE'
import errno
import socket
try:
    with socket.socket(socket.AF_UNIX):
        print("LEAK mirror can create AF_UNIX sockets")
except OSError as error:
    if error.errno not in {errno.EAFNOSUPPORT, errno.EPERM, errno.EACCES}:
        print("NET unexpected socket restriction error")
PY_PROBE
  for a in "$@"; do
    # shellcheck disable=SC2016  # expanded by the inner bash, from its own argument
    ! timeout 3 bash -c 'exec 3<>"/dev/tcp/${1%:*}/${1##*:}"' _ "$a" 2>/dev/null || echo "LEAK $a accepts connections"
  done
  timeout 60 git -C "$m" ls-remote --heads origin >/dev/null 2>&1 || echo "NET origin cannot be reached"
  echo probe-done
  ;;
*) echo "usage: see the header" >&2; exit 2 ;;
esac
