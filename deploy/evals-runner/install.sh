#!/bin/bash
# Eval replays on the M5 without the owner's Mac (INFER-677). Runbook and design: README.md here.
#
# Owner-run as root on the M5, from a copy of this file at the accepted commit:
#   sudo bash /root/evals-runner-install.sh plan <sha>      read-only preflight, changes nothing
#   sudo bash /root/evals-runner-install.sh install <sha>   provision, mint the keys, start, verify
#   sudo bash /root/evals-runner-install.sh verify          re-run the checks
#   sudo bash /root/evals-runner-install.sh remove          stop and remove the units; data and keys stay
set -euo pipefail
export LC_ALL=C
umask 022

ACTION=${1:-}
SHA=${2:-}
case $ACTION in plan|install) [[ $SHA =~ ^[0-9a-f]{40}$ ]] || { echo "usage: $0 $ACTION <accepted-full-sha>"; exit 2; } ;;
  verify|remove) ;; *) echo "usage: $0 plan|install <accepted-full-sha> | verify | remove"; exit 2 ;; esac
[ "$(id -u)" = 0 ] || { echo "ABORT: run as root"; exit 1; }

ACCT=gille-evals
FETCH=gille-evals-fetch
ETC=/etc/gille-evals
LIB=/usr/local/lib/gille-evals
STATE=/var/lib/gille-evals
IMAGE=/var/lib/gille-evals.img
UNITS=/etc/systemd/system
SOURCE_REPO=https://github.com/Magnus-Gille/gille-inference.git
LIVE_TREE=/home/magnus/home-server-eval
LIVE_DB=/var/lib/gille-inference/gateway/data/eval.db
MODELS=qwen4-35b-a3b,muse-glimmer-1.5-30b,nemochonk-nano-95b-a7b
# For model tests (MODEL_TESTS in runner.py). A separate key, so that the one replays use stays as
# narrow as it is and need not be replaced.
TEST_MODELS=$MODELS,nemochonk-nano-95b-a7b-gufo,qwen38-27b,qwen4-35b-a3b-loom,mellum,clef-flash,vibethinker-3b
KEY_TTL=7776000   # 90 days
# Defaults for the M5; CI installs with other values.
OWNER=${OWNER:-magnus}
IMAGE_SIZE=${IMAGE_SIZE:-20G}
MIN_AVAILABLE_GIB=${MIN_AVAILABLE_GIB:-32}   # this unit's 12 GiB cap plus the host's 20 GiB reserve
REPOS=${REPOS:-gille-inference munin-memory hugin grimnir tokenatlas}
KEY_FILE=${KEY_FILE:-}                       # use these keys instead of minting them
TEST_KEY_FILE=${TEST_KEY_FILE:-}
GATEWAY_ADDR=${GATEWAY_ADDR:-}

die() { echo "ABORT: $*" >&2; exit 1; }

if [ "$ACTION" = remove ]; then
  systemctl disable --now gille-evals.timer 2>/dev/null || true
  systemctl stop 'gille-evals@*.service' gille-evals-fetch.service gille-evals-gw.socket gille-evals-gw.service 2>/dev/null || true
  rm -f "$UNITS"/gille-evals{@.service,.timer,-gw.socket,-gw.service,-fetch.service}
  systemctl daemon-reload
  echo "== removed the units. Left: $STATE, $IMAGE, the accounts and the keys (revoke them: README \"Remove\")"
  exit 0
fi

verify() {
  local a problem
  for a in "$ACCT" "$FETCH"; do
    [ "$(id -nG "$a")" = "$a" ] || die "$a has extra groups"
    [ "$(getent passwd "$a" | cut -d: -f7)" = /usr/sbin/nologin ] || die "$a has a login shell"
    case $(sudo -n -l -U "$a" 2>&1 || true) in *"not allowed to run sudo"*) ;; *) die "$a may run sudo" ;; esac
  done
  for a in key model-test-key; do
    [ "$(stat -c '%u %a' "$ETC/$a")" = "0 600" ] || die "$ETC/$a is not root-only"
  done
  findmnt -n -o OPTIONS "$STATE" | grep -q nosuid || die "$STATE is not mounted"
  problem=$(find "$LIB" /usr/local/bin/m5-evals \( ! -user root -o -perm /022 \) -print -quit)
  [ -z "$problem" ] || die "$problem is not root-owned"
  problem=$(systemctl show -p DropInPaths --value gille-evals@run.service gille-evals-gw.socket gille-evals-gw.service | tr -d '\n')
  [ -z "$problem" ] || die "drop-ins change the units: $problem"
  # The rest is checked from inside the real unit: gateway, no other network, hidden files, bwrap.
  if ! systemctl start gille-evals@check.service; then
    journalctl -u gille-evals@check.service -n 30 --no-pager -o cat >&2
    die "the check inside the unit failed"
  fi
  echo "verify OK"
}
if [ "$ACTION" = verify ]; then
  verify
  systemctl is-active --quiet gille-evals.timer || die "gille-evals.timer is not active"
  exit 0
fi

# plan and install use only bytes of a commit on main, fetched by root, never a user's checkout.
if [ -z "${EVALS_STAGE:-}" ]; then
  stage=$(mktemp -d /run/evals-runner-src.XXXXXX)
  trap 'rm -rf "$stage"' EXIT
  cleangit() { env -i PATH=/usr/bin:/bin HOME=/nonexistent GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
    git -c init.defaultBranch=main -c fetch.fsckObjects=true "$@"; }
  cleangit init -q --bare "$stage/repo"
  cleangit -C "$stage/repo" fetch -q --depth 500 "$SOURCE_REPO" refs/heads/main:refs/remotes/main
  cleangit -C "$stage/repo" merge-base --is-ancestor "$SHA" refs/remotes/main || die "$SHA is not a recent commit on main"
  mkdir "$stage/src"
  cleangit -C "$stage/repo" archive "$SHA" deploy/evals-runner | tar -x -C "$stage/src" --no-same-owner
  EVALS_STAGE=$stage OWNER=$OWNER IMAGE_SIZE=$IMAGE_SIZE MIN_AVAILABLE_GIB=$MIN_AVAILABLE_GIB REPOS=$REPOS \
    KEY_FILE=$KEY_FILE TEST_KEY_FILE=$TEST_KEY_FILE GATEWAY_ADDR=$GATEWAY_ADDR bash "$stage/src/deploy/evals-runner/install.sh" "$ACTION" "$SHA"
  exit
fi
SRC=$(cd "$(dirname "$0")" && pwd -P)
echo "source: $SHA"

echo "== Preflight"
for c in systemd-run setpriv mkfs.ext4 findmnt fallocate sudo git curl npm node python3 /usr/bin/bwrap /usr/lib/systemd/systemd-socket-proxyd; do
  command -v "$c" >/dev/null || die "$c is missing"
done
id "$OWNER" >/dev/null || die "no account $OWNER"
[ -n "$GATEWAY_ADDR" ] || GATEWAY_ADDR=$(tailscale ip -4 | head -n1):8080
[[ $GATEWAY_ADDR =~ ^([0-9]{1,3}(\.[0-9]{1,3}){3}):[0-9]+$ ]] || die "no gateway address (got '$GATEWAY_ADDR')"
GATEWAY_IP=${BASH_REMATCH[1]}
curl -fsS --max-time 5 -o /dev/null "http://$GATEWAY_ADDR/healthz" || die "the gateway at $GATEWAY_ADDR does not answer"
{ [ -n "$KEY_FILE" ] || [ -f "$ETC/key" ]; } && { [ -n "$TEST_KEY_FILE" ] || [ -f "$ETC/model-test-key" ]; } \
  || [ -f "$LIVE_DB" ] || die "no gateway keystore at $LIVE_DB"
if [ ! -f "$IMAGE" ]; then
  free=$(df -B1 --output=avail /var/lib | tail -n1)
  [ "$free" -gt $(( $(numfmt --from=iec "$IMAGE_SIZE") + 5 * 1024 ** 3 )) ] || die "too little disk for $IMAGE_SIZE"
fi
run_active() { case $(systemctl show -p ActiveState --value gille-evals@run.service) in active|activating) ;; *) return 1 ;; esac; }
ACTIVE="a run is active: m5-evals pause, wait for it to end, then install"
! run_active || die "$ACTIVE"
echo "preflight OK: gateway $GATEWAY_ADDR, owner $OWNER, state $IMAGE_SIZE, repos $REPOS"
[ "$ACTION" = install ] || exit 0
# First, so that a failed mint leaves the installed queue as it was.
echo "== Keys"
install -d -m 0700 "$ETC"
provide_key() {   # file in $ETC, key file to use instead of minting, alias prefix, models
  local alias
  if [ -n "$2" ]; then install -m 0600 "$2" "$ETC/$1"; rm -f "$ETC/$1.models"; return; fi
  if [ -f "$ETC/$1" ]; then
    echo "$1 kept"
    # A key keeps the models it was minted with. No record: minted before this was written down.
    [ ! -f "$ETC/$1.models" ] || [ "$(cat "$ETC/$1.models")" = "$4" ] \
      || echo "NOTE: $1 is for $(cat "$ETC/$1.models"), this version wants $4: rotate it (README, \"Keys\")"
    return
  fi
  # Owner tier because guests are refused instead of queued and see no occupancy; scope inference
  # because the runner needs nothing else. Same mint sandbox as deploy/hermes-voice/install.sh.
  alias=$3-$(date -u +%Y%m%d%H%M)
  ( umask 077
    systemd-run --wait --pipe --collect --quiet --uid=gille-gateway --gid=gille-gateway \
      -p ProtectHome=tmpfs -p BindReadOnlyPaths="$LIVE_TREE" -p WorkingDirectory="$LIVE_TREE" \
      -p BindPaths="$(dirname "$LIVE_DB"):$LIVE_TREE/data" \
      -p NoNewPrivileges=yes -p PrivateTmp=yes -p ProtectSystem=strict -p ReadWritePaths="$(dirname "$LIVE_DB")" \
      -p EnvironmentFile=-/etc/gille-inference/gateway/gateway.env -p UMask=0077 -p PrivateNetwork=yes \
      -p PrivateDevices=yes -p CapabilityBoundingSet= -p RestrictSUIDSGID=yes \
      /usr/bin/env EVAL_DB_PATH="$LIVE_DB" HOME=/tmp "$LIVE_TREE/node_modules/.bin/tsx" src/homeserver/cli.ts \
        keys mint --alias "$alias" --tier owner --scope inference --models "$4" \
        --rpm 600 --tpm 0 --daily 0 --parallel 2 --ttl "$KEY_TTL" \
      | grep -Eo '^ *hs_owner_[A-Za-z0-9_-]{43} *$' | tr -d ' \n' > "$ETC/$1.new" ) \
    || { rm -f "$ETC/$1.new"; die "could not mint $1; if keys list shows $alias, revoke it"; }
  echo "$4" > "$ETC/$1.models"
  mv "$ETC/$1.new" "$ETC/$1"
  echo "minted $alias (90 days)"
}
provide_key key "$KEY_FILE" gille-evals "$MODELS"
provide_key model-test-key "$TEST_KEY_FILE" gille-evals-models "$TEST_MODELS"

# No plan may start until the new install is fetched and verified.
systemctl stop gille-evals.timer 2>/dev/null || true
! run_active || { systemctl start gille-evals.timer; die "$ACTIVE"; }   # started since the preflight

echo "== Accounts"
for a in "$ACCT" "$FETCH"; do
  id "$a" >/dev/null 2>&1 || useradd --system --user-group --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin "$a"
  usermod -L -s /usr/sbin/nologin "$a"
done

echo "== State"
if [ ! -f "$IMAGE" ]; then
  fallocate -l "$IMAGE_SIZE" "$IMAGE.new"; chmod 0600 "$IMAGE.new"
  mkfs.ext4 -q -m 0 "$IMAGE.new"
  mv "$IMAGE.new" "$IMAGE"
fi
mkdir -p "$STATE"
mount_unit=$(systemd-escape -p --suffix=mount "$STATE")
cat > "$UNITS/$mount_unit" <<U
[Unit]
Description=Size-capped state for eval replays (INFER-677)
[Mount]
What=$IMAGE
Where=$STATE
Type=ext4
Options=loop,nosuid,nodev
[Install]
WantedBy=local-fs.target
U
systemctl daemon-reload
systemctl enable -q --now "$mount_unit"
group=$(id -gn "$OWNER")
install -d -o "$OWNER" -g "$ACCT" -m 2750 "$STATE/inbox"
# As the owner: root would follow a link that the owner account put in its own inbox.
setpriv --reuid="$OWNER" --regid="$ACCT" --clear-groups mkdir -p -m 2750 "$STATE"/inbox/{incoming,evals,queue,files}
install -d -o "$ACCT" -g "$group" -m 2750 "$STATE/results"
install -d -o "$ACCT" -g "$ACCT" -m 0700 "$STATE/tmp"
install -d -o "$FETCH" -g "$FETCH" -m 0755 "$STATE/fetched"

echo "== Files"
install -d -m 0755 "$LIB" "$LIB/opencode"
install -m 0644 "$SRC/runner.py" "$SRC/fetch.sh" "$LIB/"
install -m 0644 "$SRC/opencode.json" "$LIB/opencode/"
install -m 0755 "$SRC/m5-evals" /usr/local/bin/m5-evals
version=$(sed -n 's/^OPENCODE_VERSION=//p' "$SRC/fetch.sh")
for u in gille-evals@.service gille-evals.timer gille-evals-gw.socket gille-evals-gw.service gille-evals-fetch.service; do
  sed -e "s|@OPENCODE_VERSION@|$version|" -e "s|@MIN_AVAILABLE_GIB@|$MIN_AVAILABLE_GIB|" -e "s|@GATEWAY_ADDR@|$GATEWAY_ADDR|" \
    -e "s|@GATEWAY_IP@|$GATEWAY_IP|" -e "s|@REPOS@|$REPOS|" "$SRC/$u" > "$UNITS/$u.new"
  chmod 0644 "$UNITS/$u.new"; mv "$UNITS/$u.new" "$UNITS/$u"
done

echo "== Start"
systemctl daemon-reload
systemctl stop gille-evals-gw.service gille-evals-gw.socket
systemctl start gille-evals-gw.socket
echo "fetching repositories, packages and OpenCode (journalctl -fu gille-evals-fetch)"
systemctl start gille-evals-fetch.service || { journalctl -u gille-evals-fetch -n 30 --no-pager -o cat >&2; die "the fetch failed"; }
verify
systemctl enable -q --now gille-evals.timer
echo "== Done. As $OWNER: m5-evals --help"
