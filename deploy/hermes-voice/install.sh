#!/bin/bash
# Locked Hermes Agent environment for the gille-voice project on the M5 (INFER-613).
# Runbook and threat model: deploy/hermes-voice/README.md.
#
# Owner-run as root on the M5 (runbook: README "Owner steps"); the installer is fetched from GitHub
# at the accepted commit to /root/hermes-voice-install.sh, and install/plan re-fetch and stage it:
#   sudo bash /root/hermes-voice-install.sh plan <sha>      read-only preflight, changes nothing
#   sudo bash /root/hermes-voice-install.sh install <sha>   build, provision, mint keys, start, verify
#     (optional CLIENT_IPS="<tailnet IPv4> ..." admits direct API clients besides the phone page)
#   sudo bash /root/hermes-voice-install.sh verify          re-run every check on the running unit
#   sudo bash /root/hermes-voice-install.sh remove          stop and disable; data and keys stay
#   sudo bash /root/hermes-voice-install.sh pair            QR code of the phone pairing link
#
# What it builds: system account hermes-voice (no shell, no password, no groups, no sudo, no cron,
# no linger, no sshd, no tailscaled LocalAPI); Hermes Agent pinned to an upstream commit with
# hash-locked dependencies plus Piper and a pinned Swedish voice, root-owned under /opt; a 2 GiB
# ext4 image mounted at /var/lib/hermes-voice as the agent's only writable place (the disk quota);
# a system unit that runs ONLY Hermes's OpenAI-compatible API server on <tailnet-ip>:8642 for the
# listed client addresses, whose sole outbound destination is the gateway at <tailnet-ip>:8080
# (cgroup BPF address filter plus a UID nftables rule, both checked before every start); a guest
# gateway key that reaches only qwen4-35b-a3b and whisper-1, and a second guest key for the client
# that reaches only whisper-1; a phone page (INFER-617) served by tailscaled over tailnet HTTPS on
# port 8446 (owner's tailnet login only) that proxies /hermes to the API server and /stt to the gateway's transcription route.
# Touches no GPU, model, backend or gateway code.
#
# Direct clients only (CLIENT_IPS): the host guard (INFER-595) must allow the port first:
#   sudo ALLOW_TCP="22 8080 8642" m5-host-guard apply
set -euo pipefail
export LC_ALL=C
umask 022

ACTION=${1:-}
ACCEPTED_SHA=${2:-}
CLIENT_IPS=${CLIENT_IPS:-}
case $ACTION in plan|install|verify|remove|pair) ;; *) echo "usage: $0 plan|install <accepted-full-sha> | verify|remove|pair"; exit 2 ;; esac
[ "$(id -u)" = 0 ] || { echo "ABORT: run as root (sudo bash $0 $ACTION)"; exit 1; }

# ---- Pinned inputs (a change is a reviewed commit with an INFER ticket) ----
HERMES_REPO=https://github.com/NousResearch/hermes-agent.git
HERMES_COMMIT=f97608f178d1ffeca59860195ab7da295f7c8e5f   # tag v2026.9.24 (latest upstream release tag)
# Hermes needs Python 3.11-3.13 and the M5's Ubuntu ships only 3.14, so the release carries its own
# pinned CPython (astral-sh/python-build-standalone, the builds uv uses; OpenSSL and SQLite bundled).
PBS_TAG=20261211
PY_FULL=3.13.18
PY_SHA256_x86_64=611aa9224aa2888f72cb561e68938a16fd6fdfef92a2bbdaee439adf54b61dca
VOICE_URL=https://github.com/rhasspy/piper/releases/download/v0.0.2/voice-sv-se-nst-medium.tar.gz
VOICE_TGZ_SHA256=0d6cf357d55860162bf1bdd76bd4f0c396ff547e941bfb25df799d6f1866fda9
VOICE_ONNX_SHA256=df011f56825a59dd1efc080c38a65a1ef70407e60f63050e9246f43a3d7e471e   # CC0 (KBLab, NST)
VOICE_JSON_SHA256=14f349e8e9ef7734c77a24d63bbb28cec50404d6d4d3d0e7fa4b4c3a20ffa8c1

ACCT=hermes-voice
BUILD_ACCT=hermes-voice-build
UNIT=hermes-voice
UNIT_FILE=/etc/systemd/system/$UNIT.service
GUARD=$UNIT-guard
GUARD_FILE=/etc/systemd/system/$GUARD.service
ETC=/etc/hermes-voice
SECRETS=$ETC/secrets.env
HANDOVER=$ETC/handover/client.env
OPT=/opt/hermes-voice
STATE=/var/lib/hermes-voice
HOME_DIR=$STATE/home
IMAGE=/var/lib/hermes-voice.img
IMAGE_SIZE=2G
TABLE=hermes_voice
PORT=8642
WEB_PORT=8446     # phone page (INFER-617): tailscale serve on the tailnet; Funnel cannot publish 8446
WEB=$ETC/web
SERVED=$ETC/served   # "<web port> <tailnet IP> <API port> <gateway port>" of the last install (root-owned)
GATEWAY_PORT=8080
BACKEND_PORT=8091
LIVE_TREE=/home/magnus/home-server-eval   # constants: every action (staged or not) must agree
LIVE_DB=/var/lib/gille-inference/gateway/data/eval.db
KEY_TTL=7776000   # 90 days; rotation: README "Keys"
MEM_HIGH=3G MEM_MAX=4G CPU_QUOTA=400% TASKS=256
HERE=$(cd "$(dirname "$0")" && pwd -P)
SOURCE_REPO=https://github.com/Magnus-Gille/gille-inference.git
MAIN_DEPTH=500   # an accepted SHA must be among main's last MAIN_DEPTH commits

die() { echo "ABORT: $*" >&2; exit 1; }
need() { command -v "$1" >/dev/null || die "$1 missing"; }
if [ "$ACTION" = remove ]; then
  # remove is the stop path: it needs only systemd and nft, and works without Tailscale.
  for c in nft systemctl; do need "$c"; done
  TS_IP=$(timeout 5 tailscale ip -4 2>/dev/null | head -n1 || true)
else
  for c in nft nsenter systemctl systemd-run setpriv setfacl getfacl tailscale python3 git curl sha256sum mkfs.ext4 ss findmnt flock numfmt sudo sshd fallocate pgrep; do need "$c"; done
  TS_IP=$(tailscale ip -4 2>/dev/null | head -n1 || true)
  [[ $TS_IP =~ ^100\.([0-9]{1,3})\.[0-9]{1,3}\.[0-9]{1,3}$ ]] || die "no Tailscale IPv4"
fi
GATEWAY_URL=http://$TS_IP:$GATEWAY_PORT/v1

# Source identity (install and plan): root installs only bytes of the accepted commit.
# The checkout (owned by another user) is never trusted: its object store, config and attributes
# could hand root other bytes or run filters. Root fetches the commit from GitHub into a fresh
# root-owned repository with no foreign config (every object re-hashed by fsck), archives
# deploy/hermes-voice from it into /run, and re-executes the staged install.sh, which does the work.
if [ -n "${HV_STAGED_DIR:-}" ]; then
  # The staged child: refuse anything but a mktemp stage in /run holding this very script
  # (checked before any trap, so a stray HV_STAGED_DIR can never make root delete another directory).
  [[ $HV_STAGED_DIR =~ ^/run/hermes-voice-src\.[A-Za-z0-9]{6}$ ]] && [ ! -L "$HV_STAGED_DIR" ] \
    && [ "$0" = "$HV_STAGED_DIR/src/deploy/hermes-voice/install.sh" ] \
    || die "HV_STAGED_DIR is internal; run: $0 $ACTION <accepted-full-sha>"
  [ "$(stat -c '%u %a' "$HV_STAGED_DIR")" = "0 700" ] || die "stage $HV_STAGED_DIR is not root-only"
  STAGE=$HV_STAGED_DIR
  trap 'rm -rf "$STAGE"' EXIT
  echo "source: $ACCEPTED_SHA (fetched from $SOURCE_REPO, staged in $STAGE)"
elif [ "$ACTION" = install ] || [ "$ACTION" = plan ]; then
  [[ $ACCEPTED_SHA =~ ^[0-9a-f]{40}$ ]] || die "usage: $0 $ACTION <accepted-full-sha> (40 hex)"
  STAGE=''
  trap 'rm -rf "${STAGE:-/nonexistent}"' EXIT
  STAGE=$(mktemp -d /run/hermes-voice-src.XXXXXX); chmod 0700 "$STAGE"
  cleangit() { env -i PATH=/usr/bin:/bin HOME=/nonexistent GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
    git -C "$STAGE/repo" -c transfer.fsckObjects=true -c fetch.fsckObjects=true "$@"; }
  env -i PATH=/usr/bin:/bin HOME=/nonexistent GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
    git init -q --bare --template= "$STAGE/repo"
  # Fetch recent main, not the SHA itself: GitHub serves any fork-network commit by SHA, so only a
  # commit reachable from main counts as accepted.
  cleangit fetch -q --depth "$MAIN_DEPTH" "$SOURCE_REPO" refs/heads/main:refs/remotes/main \
    || die "cannot fetch main from $SOURCE_REPO"
  [ "$(cleangit rev-parse --verify -q "$ACCEPTED_SHA^{commit}")" = "$ACCEPTED_SHA" ] \
    && cleangit merge-base --is-ancestor "$ACCEPTED_SHA" refs/remotes/main \
    || die "$ACCEPTED_SHA is not among the last $MAIN_DEPTH commits on main"
  mkdir "$STAGE/src"
  cleangit archive "$ACCEPTED_SHA" deploy/hermes-voice | tar -x -C "$STAGE/src" --no-same-owner \
    || die "cannot stage $ACCEPTED_SHA:deploy/hermes-voice"
  rm -rf "$STAGE/repo"; unset -f cleangit
  trap - EXIT   # the staged child owns the stage now and removes it
  exec env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin HOME=/root LANG=C.UTF-8 \
    HV_STAGED_DIR="$STAGE" CLIENT_IPS="$CLIENT_IPS" OWNER_LOGIN="${OWNER_LOGIN:-}" \
    bash "$STAGE/src/deploy/hermes-voice/install.sh" "$ACTION" "$ACCEPTED_SHA"
fi

serve_off() {  # best effort: turn off only this script's three mounts on port $1 (default $WEB_PORT)
  local m port=${1:-$WEB_PORT}
  command -v tailscale >/dev/null || return 0
  for m in /hermes /stt /; do timeout 10 tailscale serve --https="$port" --set-path "$m" off >/dev/null 2>&1 || true; done
}

# The phone page is served by tailscaled on https://<M5 MagicDNS name>:$WEB_PORT (INFER-617), and
# Hermes admits proxied requests only from the owner's tailnet login. remove needs neither.
TS_DNS='' WEB_ORIGIN='' OWNER_LOGIN=${OWNER_LOGIN:-}
if [ "$ACTION" != remove ]; then
  ts_json=$(tailscale status --json 2>/dev/null) || die "tailscale status failed"
  TS_DNS=$(printf '%s' "$ts_json" | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))' 2>/dev/null || true)
  [[ $TS_DNS =~ ^[a-z0-9-]+(\.[a-z0-9-]+)*\.ts\.net$ ]] || die "no MagicDNS name for this node (got '$TS_DNS')"
  WEB_ORIGIN=https://$TS_DNS:$WEB_PORT
  # Owner = OWNER_LOGIN=<login> if given (install only; e.g. a tagged node), else the one install
  # recorded, else the tailnet user this node belongs to.
  [ "$ACTION" = install ] || [ ! -f "$ETC/owner" ] || OWNER_LOGIN=$(cat "$ETC/owner")
  [ -n "$OWNER_LOGIN" ] || [ ! -f "$ETC/owner" ] || OWNER_LOGIN=$(cat "$ETC/owner")
  [ -n "$OWNER_LOGIN" ] || OWNER_LOGIN=$(printf '%s' "$ts_json" | python3 -I -c '
import json, sys
d = json.load(sys.stdin)
print(((d.get("User") or {}).get(str(d["Self"].get("UserID"))) or {}).get("LoginName", ""))' 2>/dev/null || true)
  [[ $OWNER_LOGIN =~ ^[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+$ ]] && [[ $OWNER_LOGIN != tagged-devices* ]] \
    || die "cannot tell the owner's tailnet login (got '$OWNER_LOGIN'); set OWNER_LOGIN=<login>"
  unset ts_json
fi
ARCH=$(uname -m)
case $ARCH in
  x86_64) PY_SHA256=$PY_SHA256_x86_64 ;;
  *) die "no pinned Python build for $ARCH" ;;
esac
PY_URL=https://github.com/astral-sh/python-build-standalone/releases/download/$PBS_TAG/cpython-$PY_FULL+$PBS_TAG-$ARCH-unknown-linux-gnu-install_only_stripped.tar.gz
PYV="$PY_FULL (pinned build $PBS_TAG, bundled in the release)"
# What the build account runs. $0 release, $1 repo, $2 commit, $3 Python URL, $4 voice URL,
# $5-$7 voice hashes, $8 Python hash.
# shellcheck disable=SC2016
BUILD_SCRIPT='cd "$0"
git init -q src && git -C src fetch -q --depth 1 "$1" "$2" && git -C src -c advice.detachedHead=false checkout -q FETCH_HEAD
[ "$(git -C src rev-parse HEAD)" = "$2" ] || { echo "commit mismatch"; exit 1; }
rm -rf src/.git
# Upstream pins these exactly, at versions with published advisories (INFER-756). The new versions are
# the ones in requirements/; pip check below fails when they differ. Drop this at a Hermes upgrade.
repin() {
  [ "$(grep -cE "^ *\"$1(\[[a-z]+\])?==$2\"," src/pyproject.toml)" = 1 ] || { echo "Hermes no longer pins $1 $2"; exit 1; }
  sed -i -E "s/^( *\"$1(\[[a-z]+\])?==)$2\",/\1$3\",/" src/pyproject.toml
}
repin certifi 2026.5.20 2026.11.20
repin PyJWT 2.13.0 2.15.1
repin Pillow 12.3.0 13.0.0
curl -fsSL --max-time 300 -o python.tgz "$3"
echo "$8  python.tgz" | sha256sum -c --quiet
tar -xzf python.tgz --no-same-owner python/
rm python.tgz
[ -x python/bin/python3 ]
python/bin/python3 -I -m venv venv
venv/bin/pip install -q --no-deps --require-hashes -r hermes.txt -r piper.txt -r build.txt
venv/bin/pip install -q --no-deps --no-build-isolation -e src
venv/bin/pip check
mkdir voices
curl -fsSL --max-time 300 -o voices/voice.tgz "$4"
echo "$5  voices/voice.tgz" | sha256sum -c --quiet
tar -xzf voices/voice.tgz -C voices sv-se-nst-medium.onnx sv-se-nst-medium.onnx.json MODEL_CARD
rm voices/voice.tgz
printf "%s  voices/sv-se-nst-medium.onnx\n%s  voices/sv-se-nst-medium.onnx.json\n" "$6" "$7" | sha256sum -c --quiet'
# The release path names every build input (Hermes commit, Python build, lock files, voice, build
# script), so a changed input builds a new release instead of reusing an old one.
if [ -n "${HV_STAGED_DIR:-}" ]; then
BUILD_ID=$( { printf '%s\n' "$HERMES_COMMIT" "$PY_URL" "$PY_SHA256" "$VOICE_URL" "$VOICE_TGZ_SHA256" "$VOICE_ONNX_SHA256" "$VOICE_JSON_SHA256" "$BUILD_SCRIPT"
              cat "$HERE"/requirements/{hermes,piper,build}.txt; } | sha256sum | cut -c1-16)
RELEASE=$OPT/${HERMES_COMMIT:0:12}-py$PY_FULL-$BUILD_ID
else
  # verify, pair, remove: the release is whatever the installed unit runs (no source tree needed).
  RELEASE=$(systemctl show -p ExecStart --value "$UNIT" 2>/dev/null | sed -n 's#.*path=\(/opt/hermes-voice/[^ ;]*\)/venv/bin/python .*#\1#p' | head -n1)
  [[ $RELEASE =~ ^/opt/hermes-voice/[0-9a-f]{12}-py[0-9.]+-[0-9a-f]{16}$ ]] || RELEASE=$OPT/not-installed
fi
MARKER=$RELEASE.complete   # root-owned, in root-owned $OPT, written only after the smoke test passed

release_ready() {  # the marker alone is not enough: an interrupted cleanup can leave it without a tree
  [ -f "$MARKER" ] && [ ! -L "$MARKER" ] && [ -d "$RELEASE" ] && [ -x "$RELEASE/venv/bin/python" ]
}

drop_release() {  # marker first, so an interruption leaves an incomplete tree, never a marker without one
  rm -f "$1.complete" "$1.used" && rm -rf "$1"
}

mark_used() {  # $1 passed verification: its .used time orders the releases for prune_releases
  [ ! -d "$1" ] || touch "$1.used"
}

prune_releases() {  # keep the current release and the last one before it that passed verification
  local path name keep='' newest=''
  local re='^[0-9a-f]{12}-py[0-9.]+-[0-9a-f]{16}$'
  local kind
  for kind in used complete; do   # without any verified release, the last one that was built
    [ -z "$keep" ] || break
    for path in "$OPT"/*."$kind"; do
      name=$(basename "$path" ".$kind")
      [[ $name =~ $re ]] && [ "$OPT/$name" != "$RELEASE" ] && [ -d "$OPT/$name" ] || continue
      if [ -z "$newest" ] || [ "$path" -nt "$newest" ]; then newest=$path keep=$OPT/$name; fi
    done
  done
  for path in "$OPT"/*; do
    name=$(basename "$path"); name=${name%.complete}; name=${name%.used}
    [[ $name =~ $re ]] || continue
    case $OPT/$name in "$RELEASE"|"$keep") continue ;; esac
    [ -e "$path" ] || continue   # already removed together with its marker or tree
    drop_release "$OPT/$name" || return 1
    echo "removed old release $name"
  done
}

account_ok() {  # the account exists and has no group, shell, password or sudo
  id "$ACCT" >/dev/null 2>&1 || return 1
  [ "$(id -nG "$ACCT")" = "$ACCT" ] || die "$ACCT has extra groups: $(id -nG "$ACCT")"
  [ "$(getent passwd "$ACCT" | cut -d: -f7)" = /usr/sbin/nologin ] || die "$ACCT has a login shell"
  local l; l=$(sudo -n -l -U "$ACCT" 2>&1 || true)
  case $l in *"is not allowed to run sudo"*) ;; *) die "$ACCT may run sudo" ;; esac
}

check_clients() {
  CLIENT_IPS=${CLIENT_IPS:-}
  # Empty = no remote client yet: only the M5's own tailnet address may connect. Re-run install
  # with CLIENT_IPS="<tailnet IPv4> ..." (e.g. CLIENT_IPS="100.64.1.2") to admit the voice client.
  [ -n "$CLIENT_IPS" ] || echo "NOTE: CLIENT_IPS empty: no remote client can reach Hermes until install is re-run with it"
  local ip
  for ip in $CLIENT_IPS; do
    [[ $ip =~ ^100\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]] && [ "${BASH_REMATCH[1]}" -ge 64 ] && [ "${BASH_REMATCH[1]}" -le 127 ] \
      && [ "${BASH_REMATCH[2]}" -le 255 ] && [ "${BASH_REMATCH[3]}" -le 255 ] || die "client $ip is not a tailnet (100.64.0.0/10) IPv4 address"
    [ "$ip" != "$TS_IP" ] || die "client $ip is the M5 itself"
  done
  CLIENT_IPS=$(printf '%s\n' $CLIENT_IPS | sort -u | xargs)
}

read_served() {  # what the last install served; before the record existed the ports were 8446, 8642 and 8080
  OLD_WEB_PORT=8446 OLD_IP=$TS_IP OLD_PORT=8642 OLD_GW=8080
  [ -f "$SERVED" ] || return 0
  local line; line=$(cat "$SERVED" 2>/dev/null || true)
  [[ $line =~ ^([0-9]{1,5})\ ([0-9.]{7,15})\ ([0-9]{1,5})\ ([0-9]{1,5})$ ]] || {
    echo "NOTE: $SERVED is damaged; assuming the original ports"; return 0; }   # never blocks remove
  OLD_WEB_PORT=${BASH_REMATCH[1]} OLD_IP=${BASH_REMATCH[2]} OLD_PORT=${BASH_REMATCH[3]} OLD_GW=${BASH_REMATCH[4]}
}

serve_off_old() {  # after a port change: turn off our page on the old port; fails when it may still be there
  [ "$OLD_WEB_PORT" != "$WEB_PORT" ] || return 0
  local other ours
  if other=$(serve_check "" "$OLD_WEB_PORT") && [ -z "$other" ]; then
    serve_off "$OLD_WEB_PORT"
    other=$(serve_check ours "$OLD_WEB_PORT") && [ -z "$other" ] && return 0
    echo "NOTE: could not turn off the page on old tailscale serve port $OLD_WEB_PORT: tailscale serve status"
  elif [ -n "$other" ] && ours=$(serve_check ours "$OLD_WEB_PORT") && [ -z "$ours" ]; then
    return 0   # someone else uses the port now, and nothing of ours is left there
  else echo "NOTE: old tailscale serve port $OLD_WEB_PORT holds other entries (${other:-status unreadable}); left as is: tailscale serve status"; fi
  return 1
}

# Prints problems with port $2 (default $WEB_PORT): foreign handlers, Funnel, and (with "full")
# missing mounts. Handlers of the last install count as ours, but not as present. "ours" prints our
# handlers that serve_off can turn off.
serve_check() {
  local st; st=$(timeout 10 tailscale serve status --json 2>/dev/null) || return 1
  printf '%s' "$st" | MODE=${1:-} WEB_PORT=${2:-$WEB_PORT} OLD_IP=$OLD_IP OLD_PORT=$OLD_PORT OLD_GW=$OLD_GW WEB=$WEB TS_IP=$TS_IP PORT=$PORT GW=$GATEWAY_PORT HOSTPORT="$TS_DNS:${2:-$WEB_PORT}" python3 -I -c '
import json, os, sys
raw = sys.stdin.read().strip()
cfg = json.loads(raw) if raw else {}
e = os.environ
def mounts(ip, port, gw):
    return {"/": {"Path": e["WEB"]},
            "/hermes": {"Proxy": "http://%s:%s/v1" % (ip, port)},
            "/stt": {"Proxy": "http://%s:%s/v1/audio/transcriptions" % (ip, gw)}}
mine = mounts(e["TS_IP"], e["PORT"], e["GW"])
old = mounts(e["OLD_IP"], e["OLD_PORT"], e["OLD_GW"])
bad = []
for hp, on in (cfg.get("AllowFunnel") or {}).items():
    if on and hp.endswith(":" + e["WEB_PORT"]):
        bad.append("funnel:%s" % hp)
tcp = (cfg.get("TCP") or {}).get(e["WEB_PORT"])
if tcp is not None and {k for k, v in tcp.items() if v} != {"HTTPS"}:
    bad.append("tcp:%s %s" % (e["WEB_PORT"], sorted(tcp)))
seen, stale, ours = {}, [], []
if tcp is not None:
    for hp, web in (cfg.get("Web") or {}).items():
        if not hp.endswith(":" + e["WEB_PORT"]):
            continue
        for mount, h in (web.get("Handlers") or {}).items():
            h = {k: v for k, v in h.items() if v}
            if h not in (mine.get(mount), old.get(mount)):
                bad.append("%s%s" % (hp, mount))
            elif hp != e["HOSTPORT"]:
                stale.append("%s%s" % (hp, mount))  # ours under an old MagicDNS name (rename)
            else:
                ours.append("%s%s" % (hp, mount))
                if mine[mount] == h:
                    seen[mount] = True
if e["MODE"] == "stale":
    bad = stale
if e["MODE"] == "ours":
    bad = ours
if e["MODE"] == "full":
    bad += ["missing:%s" % m for m in sorted(mine) if m not in seen]
print(" ".join(bad))'
}

read_served

preflight() {
  echo "== Preflight (read-only)"
  echo "tailnet IP $TS_IP, python $PYV, Hermes $HERMES_COMMIT"
  curl -fsS --max-time 5 -o /dev/null "http://$TS_IP:$GATEWAY_PORT/healthz" || die "gateway not healthy at $TS_IP:$GATEWAY_PORT"
  [ -d "$LIVE_TREE" ] && [ -f "$LIVE_DB" ] || die "live gateway tree or keystore missing ($LIVE_TREE, $LIVE_DB)"
  if ss -Hltn "sport = :$PORT" | grep -q .; then
    systemctl is-active --quiet "$UNIT" || die "port $PORT is already in use by something else"
  fi
  # The host guard drops new inbound tailnet connections except the allowed ports. Only direct
  # clients need the port; the phone page goes through tailscaled, which connects from $TS_IP.
  if [ -n "$CLIENT_IPS" ] && nft list table inet m5_host_guard >/dev/null 2>&1 \
     && ! nft list table inet m5_host_guard | grep -Eq "tcp dport .*\b$PORT\b"; then
    msg="host guard (INFER-595) drops tailnet connections to $PORT: first sudo ALLOW_TCP=\"22 8080 $PORT\" m5-host-guard apply"
    [ "$ACTION" = plan ] && echo "WARN: $msg" || die "$msg"
  fi
  # HTTPS certificates must be enabled for the tailnet (admin console: DNS > HTTPS Certificates).
  if ! tailscale status --json | python3 -I -c 'import json,sys; sys.exit(0 if json.load(sys.stdin).get("CertDomains") else 1)'; then
    msg="tailnet HTTPS certificates are off: enable them in the Tailscale admin console (DNS > HTTPS Certificates)"
    [ "$ACTION" = plan ] && echo "WARN: $msg" || die "$msg"
  fi
  # Port $WEB_PORT of tailscale serve is ours alone; never overwrite someone else's config.
  local other; other=$(serve_check) || die "cannot read tailscale serve status"
  [ -z "$other" ] || die "tailscale serve port $WEB_PORT holds something else: $other"
  local avail; avail=$(df -BG --output=avail /var/lib | tail -n1 | tr -dc 0-9)
  [ "$avail" -ge 8 ] || die "less than 8 GiB free on /var/lib"
  echo "preflight OK"
}

if [ "$ACTION" = plan ]; then
  preflight
  if id "$ACCT" >/dev/null 2>&1; then account_ok; echo "account $ACCT exists"; else echo "would create system account $ACCT"; fi
  release_ready && echo "release $RELEASE present" || echo "would build $RELEASE (network: github.com, pypi)"
  [ -f "$IMAGE" ] && echo "image $IMAGE present" || echo "would create $IMAGE_SIZE image $IMAGE"
  [ -f "$SECRETS" ] && echo "keys present ($SECRETS)" || echo "would mint 2 guest keys (hermes: qwen4-35b-a3b,whisper-1; client: whisper-1)"
  echo "would install $UNIT_FILE (API server on $TS_IP:$PORT for CLIENT_IPS, egress only $TS_IP:$GATEWAY_PORT)"
  echo "would serve the phone page at $WEB_ORIGIN/ (tailscale serve; /hermes -> :$PORT/v1, /stt -> gateway transcriptions)"
  exit 0
fi

if [ "$ACTION" = remove ]; then
  # Stops the agent at once. Keys, data and the account stay until the owner deletes them (README).
  systemctl disable --now "$UNIT" "$GUARD" 2>/dev/null || true
  ! systemctl is-active --quiet "$UNIT" || die "$UNIT still active"
  # Then the phone page, best effort: needs Tailscale up; never blocks the stop above.
  if [ -z "$TS_IP" ] || ! command -v python3 >/dev/null; then
    echo "NOTE: Tailscale or python3 unavailable; turn the page off later: tailscale serve --https=$WEB_PORT off"
    [ "$OLD_WEB_PORT" = "$WEB_PORT" ] || echo "NOTE: and on its old port: tailscale serve --https=$OLD_WEB_PORT off"
  else
    if other=$(serve_check) && [ -z "$other" ]; then serve_off
    else echo "NOTE: tailscale serve port $WEB_PORT holds other entries (${other:-status unreadable}); left as is: tailscale serve status"; fi
    serve_off_old || true
  fi
  nft delete table inet $TABLE 2>/dev/null || true
  nft delete table inet ${TABLE}_in 2>/dev/null || true
  rm -f "$UNIT_FILE" "$GUARD_FILE"; systemctl daemon-reload
  echo "== $UNIT stopped and removed. Revoke its keys (README \"Remove\") to cut gateway access too."
  exit 0
fi

# ---------------------------------------------------------------- verify (also the end of install)
probe_tcp() {  # $1 user, $2 host, $3 port -> prints connected|refused|other:<msg>
  local out rc=0
  out=$(setpriv --reuid="$(id -u "$1")" --regid="$(id -g "$1")" --clear-groups -- \
    timeout 3 /bin/bash -c 'exec 3<>/dev/tcp/$0/$1' "$2" "$3" 2>&1) || rc=$?
  if [ $rc = 0 ]; then echo connected; else
    case $out in *refused*|*unreachable*|*"not permitted"*) echo refused ;; *) echo "other:rc=$rc ${out//$'\n'/ }" ;; esac
  fi
}

collect_protected_paths() {
  local root=${1:-} p e sub
  for p in "$root/etc/gille-inference" "$root/var/lib/gille-inference" "$root/var/lib/gille-inference-accounted"; do
    [ -d "$p" ] || continue
    while IFS= read -r -d '' e; do
      case ${e#"$root"} in
        /etc/gille-inference/attestations)
          [ -d "$e" ] && [ ! -L "$e" ] && continue ;;   # public model attestations published in GET /v1/models (no secrets)
        /etc/gille-inference/eval-cpu)
          if [ -d "$e" ] && [ ! -L "$e" ]; then
            # eval-cpu/*.env holds only MODEL/CTX/THREADS; any other entry (including keys/, 0750) must stay unreadable.
            while IFS= read -r -d '' sub; do
              case ${sub#"$e"/} in *.env) [ -f "$sub" ] && [ ! -L "$sub" ] && continue ;; esac
              printf '%s\0' "$sub"
            done < <(find "$e" -mindepth 1 -maxdepth 1 -print0)
            continue
          fi ;;
      esac
      case ${e#"$p"/} in blind-context|*.lock) continue ;; esac   # public repo source copy, lock files
      printf '%s\0' "$e"
    done < <(find "$p" -mindepth 1 -maxdepth 1 -print0)
  done
}

verify() {
  echo "== Verify"
  local fail=0 uidn; uidn=$(id -u "$ACCT")
  account_ok
  systemctl is-active --quiet "$UNIT" || { echo "FAIL: $UNIT not active"; return 1; }
  want() { local got; got=$(systemctl show -p "$1" --value "$UNIT")
    [ "$got" = "$2" ] || { echo "FAIL $1: got '$got', want '$2'"; fail=1; }; }
  want User "$ACCT"; want MemoryMax "$(numfmt --from=iec "$MEM_MAX")"; want MemorySwapMax 0
  want NoNewPrivileges yes; want PrivateDevices yes; want ProtectHome yes; want ProtectSystem strict
  [ -n "$(systemctl show -p IPAddressDeny --value "$UNIT")" ] || { echo "FAIL: IPAddressDeny not applied"; fail=1; }
  local u
  for u in "$UNIT" "$GUARD"; do
    [ -z "$(systemctl show -p DropInPaths --value "$u")" ] || { echo "FAIL: $u has drop-ins"; fail=1; }
  done
  systemctl is-active --quiet "$GUARD" || { echo "FAIL: $GUARD not active"; fail=1; }
  want BindsTo "$GUARD.service"
  # Nothing of the account runs outside the unit.
  local pid
  for pid in $(pgrep -u "$uidn" || true); do
    grep -Eq "^0::/system\.slice/$UNIT\.service(/|$)" "/proc/$pid/cgroup" 2>/dev/null \
      || { ! test -e "/proc/$pid" || { echo "FAIL: pid $pid of $ACCT outside $UNIT"; fail=1; }; }
  done
  # The installed tree is root-owned and not writable by the account.
  [ -f "$MARKER" ] && [ -x "$RELEASE/venv/bin/python" ] || { echo "FAIL: release $RELEASE missing or incomplete"; fail=1; }
  [[ "$(systemctl show -p ExecStart --value "$UNIT")" == *"path=$RELEASE/venv/bin/python "* ]] \
    || { echo "FAIL: $UNIT does not run $RELEASE"; fail=1; }
  local bad_files
  if [ ! -d "$RELEASE" ]; then :   # reported above
  elif ! bad_files=$(find "$RELEASE" ! -type l \( ! -user root -o -perm -o+w -o -perm -g+w \) -print -quit); then
    echo "FAIL: cannot scan $RELEASE"; fail=1
  elif [ -n "$bad_files" ]; then echo "FAIL: $RELEASE has files not owned by root or group/other-writable"; fail=1; fi
  # File boundary as the account (DAC, outside the unit's extra masks). /etc/gille-inference and
  # /var/lib/gille-inference are 0755 on the M5 and show only names; every entry under them must be
  # neither readable nor enterable by the account, except the listed public ones, so a new
  # directory with lax permissions fails closed. Inside the unit both trees are hidden anyway
  # (InaccessiblePaths, TemporaryFileSystem=/var/lib).
  as_acct() { setpriv --reuid="$uidn" --regid="$(id -g "$ACCT")" --clear-groups -- "$@"; }
  as_acct test -r "$RELEASE/venv/bin/python" || { echo "FAIL: setpriv control (account cannot read its release)"; fail=1; }
  local p paths=()
  while IFS= read -r -d '' p; do paths+=("$p"); done < <(collect_protected_paths)
  for p in /etc/gille-inference/gateway /var/lib/gille-inference/gateway; do
    [ -e "$p" ] || { echo "FAIL: expected protected path $p is missing"; fail=1; }
  done
  # /etc/claude-op is world-readable by design (project-rc.sh: root-owned binary copies the project
  # accounts execute, policy, nft rules, hashes; no secrets) and is hidden inside the unit.
  paths+=(/var/lib/m5-observe /home/magnus /home/claude-op "$SECRETS" "$ETC/handover")
  for p in "${paths[@]}"; do
    [ -e "$p" ] || continue
    if as_acct test -r "$p"; then echo "FAIL: $ACCT can read $p"; fail=1; fi
    if [ -d "$p" ] && as_acct test -x "$p"; then echo "FAIL: $ACCT can enter $p"; fail=1; fi
  done
  # Egress as the account (nftables UID rule): only the gateway port on the tailnet IP.
  [ "$(probe_tcp "$ACCT" "$TS_IP" "$GATEWAY_PORT")" = connected ] || { echo "FAIL: $ACCT cannot reach the gateway"; fail=1; }
  local t r
  for t in "$TS_IP 22" "127.0.0.1 $BACKEND_PORT" "127.0.0.1 $GATEWAY_PORT" "$TS_IP $BACKEND_PORT" "1.1.1.1 443"; do
    # shellcheck disable=SC2086
    r=$(probe_tcp "$ACCT" $t); [ "$r" = refused ] || { echo "FAIL: $ACCT -> $t: $r"; fail=1; }
  done
  # The API server answers on the tailnet port and refuses requests without its key.
  local code
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "http://$TS_IP:$PORT/v1/models" || true)
  [ "$code" = 401 ] || { echo "FAIL: unauthenticated /v1/models answered $code, want 401"; fail=1; }
  # Only the memory toolset is enabled (terminal/file/code/browser/web stay off).
  local key; key=$(sed -n 's/^API_SERVER_KEY=//p' "$SECRETS")
  local enabled
  # The key goes through a file descriptor, never argv (argv is world-readable in /proc).
  enabled=$(curl -fsS --max-time 10 -H @<(printf 'Authorization: Bearer %s\n' "$key") "http://$TS_IP:$PORT/v1/toolsets" \
    | python3 -I -c 'import json,sys; print(",".join(sorted(t["name"] for t in json.load(sys.stdin)["data"] if t.get("enabled"))))' || echo "?")
  [ "$enabled" = memory ] || { echo "FAIL: enabled toolsets '$enabled', want 'memory'"; fail=1; }
  # Only the launcher's allow-listed routes exist (no runs, jobs, sessions, artifacts, ingress).
  local route
  for route in "POST /v1/runs" "GET /api/jobs" "POST /api/jobs" "GET /api/sessions" "POST /v1/responses" "POST /v1/artifacts/upload" "POST /p/x/y" "POST /p/default/v1/runs"; do
    # shellcheck disable=SC2086
    set -- $route
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X "$1" -H @<(printf 'Authorization: Bearer %s\n' "$key") \
      -H 'content-type: application/json' -d '{}' "http://$TS_IP:$PORT$2" || true)
    [ "$code" = 404 ] || { echo "FAIL: $route answered $code, want 404"; fail=1; }
  done
  # The config the agent sees is the read-only root copy.
  setpriv --reuid="$uidn" --regid="$(id -g "$ACCT")" --clear-groups -- test -w "$ETC/config.yaml" && { echo "FAIL: config writable by $ACCT"; fail=1; }
  [ "$fail" = 0 ] || return 1
  echo "verify OK: $UNIT on $TS_IP:$PORT, egress gateway only, toolsets: memory (installed release $(basename "$RELEASE"))"
}

verify_web() {  # the phone page: our serve config on $WEB_PORT and the root-owned page
  local fail=0
  local problems
  if problems=$(serve_check full); then
    [ -z "$problems" ] || { echo "FAIL: tailscale serve on $WEB_PORT: $problems"; fail=1; }
  else echo "FAIL: cannot read tailscale serve status"; fail=1; fi
  [ -z "$(find "$WEB" \( ! -user root -o -perm -o+w -o -perm -g+w \) -print -quit 2>/dev/null)" ] && [ -f "$WEB/index.html" ] \
    || { echo "FAIL: $WEB missing or not root-owned"; fail=1; }
  local envs; envs=$(systemctl show -p Environment --value "$UNIT")
  [[ " $envs " == *" API_SERVER_CORS_ORIGINS=$WEB_ORIGIN "* ]] || { echo "FAIL: $UNIT allows another browser origin than $WEB_ORIGIN"; fail=1; }
  [[ " $envs " == *" HERMES_VOICE_OWNER_LOGIN=$OWNER_LOGIN "* ]] || { echo "FAIL: $UNIT owner login is not $OWNER_LOGIN"; fail=1; }
  # Behaviour, not just config: a request that looks proxied needs the owner's login, and every
  # API response carries the deny-all CSP (launch.py). The key goes through a file descriptor.
  local key code who; key=$(sed -n 's/^API_SERVER_KEY=//p' "$SECRETS")
  for who in "" "nobody@invalid.example" "$OWNER_LOGIN"; do
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -H 'X-Forwarded-Proto: https' \
      ${who:+-H "Tailscale-User-Login: $who"} -H @<(printf 'Authorization: Bearer %s\n' "$key") "http://$TS_IP:$PORT/v1/models" || true)
    if [ "$who" = "$OWNER_LOGIN" ]; then [ "$code" = 200 ] || { echo "FAIL: proxied request as owner answered $code"; fail=1; }
    else [ "$code" = 403 ] || { echo "FAIL: proxied request as '${who:-nobody}' answered $code, want 403"; fail=1; }; fi
  done
  local hdrs; hdrs=$(curl -s -D - -o /dev/null --max-time 5 -H @<(printf 'Authorization: Bearer %s\n' "$key") "http://$TS_IP:$PORT/v1/models" || true)
  grep -qi "^content-security-policy: default-src 'none'" <<<"$hdrs" || { echo "FAIL: API responses lack the deny-all CSP"; fail=1; }
  [ "$fail" = 0 ] && echo "verify OK: phone page $WEB_ORIGIN/"
}

if [ "$ACTION" = verify ]; then verify && verify_web; exit $?; fi

if [ "$ACTION" = pair ]; then
  # Shows the pairing link as a QR code for the phone's camera, so the keys never pass through a
  # clipboard, chat or notes app. The link itself is not printed.
  need qrencode
  url=$(sed -n 's/^PHONE_PAIR_URL=//p' "$HANDOVER" 2>/dev/null || true)
  [ -n "$url" ] || die "no PHONE_PAIR_URL in $HANDOVER: run install first"
  printf '%s' "$url" | qrencode -t ansiutf8
  unset url
  echo "Scan with the phone's camera and open in Safari. Clear the terminal afterwards (clear)."
  exit 0
fi

# ---------------------------------------------------------------- install
check_clients
preflight
exec 8>/run/lock/hermes-voice-install.lock
flock -n 8 || die "another install is running"
trap 'echo "aborting: stopping $UNIT"; serve_off; serve_off_old || true; systemctl disable --now "$UNIT" "$GUARD" 2>/dev/null || true; rm -rf "${STAGE:-/nonexistent}"' EXIT
# The unit is enabled only after a finished install, so the release it runs now passed verification.
if systemctl is-enabled --quiet "$UNIT" 2>/dev/null; then
  running=$(systemctl show -p ExecStart --value "$UNIT" | sed -n 's#.*path=\(/opt/hermes-voice/[0-9a-z.-]*\)/venv/bin/python .*#\1#p' | head -n1)
  [ -z "$running" ] || mark_used "$running"
fi
systemctl disable --now "$UNIT" "$GUARD" 2>/dev/null || true

echo "== 1. Accounts"
if ! id "$ACCT" >/dev/null 2>&1; then
  useradd --system --user-group --home-dir "$HOME_DIR" --no-create-home --shell /usr/sbin/nologin "$ACCT"
fi
usermod -L -s /usr/sbin/nologin "$ACCT"
account_ok || die "account $ACCT not usable"
if ! id "$BUILD_ACCT" >/dev/null 2>&1; then
  useradd --system --user-group --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin "$BUILD_ACCT"
fi
usermod -L -s /usr/sbin/nologin "$BUILD_ACCT"
UID_N=$(id -u "$ACCT")
for a in "$ACCT" "$BUILD_ACCT"; do
  grep -qx "$a" /etc/cron.deny 2>/dev/null || echo "$a" >> /etc/cron.deny
  ! test -e "/var/lib/systemd/linger/$a" || die "$a lingers"
done
install -d -m 0755 /etc/polkit-1/rules.d
cat > /etc/polkit-1/rules.d/49-$ACCT-no-linger.rules <<RULE
// INFER-613: $ACCT may not enable linger (a user manager outside its unit).
polkit.addRule(function(action, subject) {
  if ((action.id == "org.freedesktop.login1.set-self-linger" ||
       action.id == "org.freedesktop.login1.set-user-linger") && subject.user == "$ACCT") {
    return polkit.Result.NO;
  }
});
RULE
if [ -d /etc/ssh/sshd_config.d ]; then
  printf '# INFER-613: service account, no interactive login\nDenyUsers %s %s\n' "$ACCT" "$BUILD_ACCT" > /etc/ssh/sshd_config.d/49-$ACCT.conf
  sshd -t || { rm -f /etc/ssh/sshd_config.d/49-$ACCT.conf; die "sshd config invalid"; }
  systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true
fi
install -d -m 0755 "/etc/systemd/system/user-$UID_N.slice.d"
printf '[Slice]\nMemoryMax=256M\nMemorySwapMax=0\nTasksMax=32\nIPAddressDeny=any\n' > "/etc/systemd/system/user-$UID_N.slice.d/49-$ACCT.conf"
# tailscaled's LocalAPI can open connections as root for any local user (same rule as project-rc.sh).
install -d -m 0755 /etc/systemd/system/tailscaled.service.d
printf '%s\n' "# INFER-613: $ACCT may not use the tailscaled LocalAPI." '[Service]' \
  "ExecStartPre=-$(command -v setfacl) -m u:$ACCT:--- /run/tailscale" > /etc/systemd/system/tailscaled.service.d/49-$ACCT-no-localapi.conf
systemctl daemon-reload
if [ -e /run/tailscale ]; then setfacl -m "u:$ACCT:---" /run/tailscale; fi
echo "accounts OK ($ACCT uid $UID_N)"

echo "== 2. Disk quota: $IMAGE_SIZE ext4 image at $STATE"
MOUNT_UNIT=$(systemd-escape -p --suffix=mount "$STATE")
if [ ! -f "$IMAGE" ]; then
  fallocate -l "$IMAGE_SIZE" "$IMAGE.new" && chmod 0600 "$IMAGE.new"
  mkfs.ext4 -q -F -m 0 -L hermes-voice "$IMAGE.new" && mv "$IMAGE.new" "$IMAGE"
fi
cat > "/etc/systemd/system/$MOUNT_UNIT" <<MNT
[Unit]
Description=Hermes Agent (gille-voice) state, size-capped (INFER-613)
[Mount]
What=$IMAGE
Where=$STATE
Type=ext4
Options=loop,nosuid,nodev,noexec
[Install]
WantedBy=local-fs.target
MNT
install -d -m 0755 "$STATE"
systemctl daemon-reload
systemctl enable --now "$MOUNT_UNIT"
findmnt -n -o OPTIONS "$STATE" | grep -q noexec || die "$STATE not mounted noexec"
install -d -o "$ACCT" -g "$ACCT" -m 0700 "$HOME_DIR"
echo "state OK ($(df -h --output=size "$STATE" | tail -n1 | tr -d ' '))"

echo "== 3. Build Hermes $HERMES_COMMIT (as $BUILD_ACCT, then owned by root)"
if ! release_ready; then
  # Built at its final path (venvs are not relocatable) while the unit is stopped. A tree without
  # its .complete marker (an interrupted or failed earlier run) is deleted and rebuilt.
  drop_release "$RELEASE"
  install -d -m 0755 "$OPT"
  install -d -o "$BUILD_ACCT" -g "$BUILD_ACCT" -m 0755 "$RELEASE"
  install -m 0644 "$HERE"/requirements/{hermes,piper,build}.txt "$RELEASE/"
  # Network for the build only; the build account owns nothing afterwards.
  systemd-run --wait --pipe --collect --quiet --unit=hermes-voice-build \
    --uid="$BUILD_ACCT" --gid="$BUILD_ACCT" -E HOME="$RELEASE" -E PIP_NO_CACHE_DIR=1 -E PIP_DISABLE_PIP_VERSION_CHECK=1 \
    -p NoNewPrivileges=yes -p ProtectSystem=strict -p ProtectHome=yes -p PrivateTmp=yes \
    -p PrivateDevices=yes -p ReadWritePaths="$RELEASE" -p MemoryMax=4G -p InaccessiblePaths=-/run/tailscale \
    -p "IPAddressDeny=127.0.0.0/8 10.0.0.0/8 100.64.0.0/10 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16 224.0.0.0/4 ::/0" \
    -p "IPAddressAllow=127.0.0.53 127.0.0.54" \
    /bin/bash -euo pipefail -c "$BUILD_SCRIPT" "$RELEASE" "$HERMES_REPO" "$HERMES_COMMIT" "$PY_URL" "$VOICE_URL" "$VOICE_TGZ_SHA256" "$VOICE_ONNX_SHA256" "$VOICE_JSON_SHA256" "$PY_SHA256" \
    || { rm -rf "$RELEASE"; die "build failed"; }
fi
# Always (an interrupted earlier run may have stopped between build and chown).
chown -R root:root "$RELEASE"; chmod -R go-w "$RELEASE"
# Upstream code never runs as root: the smoke test runs as nobody, without network.
systemd-run --wait --pipe --collect --quiet --uid=65534 --gid=65534 -p IPAddressDeny=any -p ProtectSystem=strict \
  -p PrivateTmp=yes -E HOME=/nonexistent "$RELEASE/venv/bin/python" -I -c 'import piper, aiohttp, gateway.platforms.api_server' \
  || { drop_release "$RELEASE"; die "release smoke test failed; removed, run install again"; }
[ -f "$MARKER" ] || : > "$MARKER"
echo "release OK ($RELEASE)"

echo "== 4. Config and keys"
install -d -m 0755 "$ETC"; install -d -m 0700 "$ETC/handover"
install -m 0644 "$HERE/launch.py" "$ETC/launch.py"
: > "$ETC/empty"; chmod 0644 "$ETC/empty"
sed -e "s#@GATEWAY_URL@#$GATEWAY_URL#g" -e "s#@RELEASE@#$RELEASE#g" "$HERE/config.yaml" > "$ETC/config.yaml.new"
chmod 0644 "$ETC/config.yaml.new"; mv "$ETC/config.yaml.new" "$ETC/config.yaml"
if [ ! -f "$SECRETS" ]; then
  stamp=$(date -u +%Y%m%d%H%M)
  mint() {  # $1 alias, $2 models -> prints the plaintext key only
    # The live tree sits under /home/magnus (0750), which gille-gateway reaches only the way
    # home-gateway.service does: ProtectHome=tmpfs plus a read-only bind of the tree. --pipe keeps
    # the key on stdout and out of the journal. The live data directory is also bound over ./data
    # as in the unit, and EVAL_DB_PATH is set by env(1) after systemd applied gateway.env (an
    # EnvironmentFile would override -E), so the keystore is the live one.
    systemd-run --wait --pipe --collect --quiet --uid=gille-gateway --gid=gille-gateway \
      -p ProtectHome=tmpfs -p BindReadOnlyPaths="$LIVE_TREE" -p WorkingDirectory="$LIVE_TREE" \
      -p BindPaths="$(dirname "$LIVE_DB"):$LIVE_TREE/data" \
      -p NoNewPrivileges=yes -p PrivateTmp=yes -p ProtectSystem=strict -p ReadWritePaths="$(dirname "$LIVE_DB")" \
      -p EnvironmentFile=-/etc/gille-inference/gateway/gateway.env -p UMask=0077 -p PrivateNetwork=yes \
      -p PrivateDevices=yes -p CapabilityBoundingSet= -p RestrictSUIDSGID=yes \
      /usr/bin/env EVAL_DB_PATH="$LIVE_DB" HOME=/tmp "$LIVE_TREE/node_modules/.bin/tsx" src/homeserver/cli.ts \
        keys mint --alias "$1" --tier guest --scope inference --models "$2" --ttl "$KEY_TTL" \
      | grep -Eo '^ *hs_guest_[A-Za-z0-9_-]{43} *$' | tr -d ' '
  }
  hk=$(mint "gille-voice-hermes-$stamp" qwen4-35b-a3b,whisper-1) && [ -n "$hk" ] || die "could not mint the hermes key"
  ck=$(mint "gille-voice-client-$stamp" whisper-1) && [ -n "$ck" ] || die "could not mint the client key (hermes key gille-voice-hermes-$stamp exists: revoke it)"
  ak=$(python3 -I -c 'import secrets; print(secrets.token_urlsafe(32))')
  ( umask 077
    printf 'OPENAI_API_KEY=%s\nOPENAI_BASE_URL=%s\nAPI_SERVER_KEY=%s\n' "$hk" "$GATEWAY_URL" "$ak" > "$SECRETS.new"
    printf '# gille-voice client handover (INFER-613). Copy to the client out of band; never into a ticket or chat.\nHERMES_URL=http://%s:%s/v1\nHERMES_API_KEY=%s\nGATEWAY_URL=%s\nGATEWAY_STT_KEY=%s\n# keys: gille-voice-hermes-%s, gille-voice-client-%s (expire in 90 days)\n' \
      "$TS_IP" "$PORT" "$ak" "$GATEWAY_URL" "$ck" "$stamp" "$stamp" > "$HANDOVER" )
  mv "$SECRETS.new" "$SECRETS"
  unset hk ck ak
  echo "minted gille-voice-hermes-$stamp and gille-voice-client-$stamp"
else
  sed -i "s#^OPENAI_BASE_URL=.*#OPENAI_BASE_URL=$GATEWAY_URL#" "$SECRETS"
  echo "keys kept ($SECRETS)"
fi
chown root:root "$SECRETS" "$HANDOVER" 2>/dev/null || true; chmod 0600 "$SECRETS" "$HANDOVER" 2>/dev/null || true
# Phone pairing link (INFER-617): both keys ride in the URL fragment, which the browser never sends
# to a server; the page stores them on the phone and strips the fragment. Root-only, out of band.
if [ ! -f "$HANDOVER" ]; then
  echo "WARN: $HANDOVER is missing, so no pairing link: rotate the keys (README \"Keys\")"
else
  ( umask 077
    ak=$(sed -n 's/^HERMES_API_KEY=//p' "$HANDOVER"); ck=$(sed -n 's/^GATEWAY_STT_KEY=//p' "$HANDOVER")
    [ -n "$ak" ] && [ -n "$ck" ] || die "handover file lacks keys; see README \"Keys\""
    grep -v '^PHONE_PAIR_URL=' "$HANDOVER" > "$HANDOVER.new"
    printf 'PHONE_PAIR_URL=%s/#k=%s.%s\n' "$WEB_ORIGIN" "$ak" "$ck" >> "$HANDOVER.new"
    mv "$HANDOVER.new" "$HANDOVER" )
fi

echo "== 5. Egress policy and precheck"
# The M5's own tailnet address is a client too (install/verify checks and the owner's own tests).
CLIENT_SET=$(echo "$TS_IP" $CLIENT_IPS | sed 's/ /, /g')
cat > "$ETC/egress.nft" <<NFT
table inet $TABLE
delete table inet $TABLE
table inet $TABLE {
  chain out {
    type filter hook output priority 0; policy accept;
    meta skuid $UID_N ct state established,related accept
    meta skuid $UID_N ip daddr $TS_IP tcp dport $GATEWAY_PORT accept
    meta skuid $UID_N reject
  }
}
NFT
cat > "$ETC/check.sh" <<CHK
#!/bin/sh
# Runs as root inside $UNIT's cgroup before every start (INFER-613); any failure blocks the start.
set -eu
/usr/sbin/nft -f $ETC/egress.nft
rules=\$(/usr/sbin/nft list chain inet $TABLE out)
echo "\$rules" | grep -Eq 'meta skuid ("$ACCT"|$UID_N) reject\$'
test "\$(id -u $ACCT)" = $UID_N && test "\$(id -nG $ACCT)" = $ACCT
grep -qx '0::/system.slice/$UNIT.service' /proc/self/cgroup
findmnt -n -o OPTIONS $STATE | grep -q noexec
test "\$(stat -c '%u %a' $ETC/config.yaml)" = "0 644"
test "\$(stat -c '%u %a' $SECRETS)" = "0 600"
# Bind targets in the agent-writable home must not be symlinks (systemd would follow them).
for p in config.yaml .env hooks profiles plugins skills; do test ! -L "$HOME_DIR/\$p"; done
for p in hooks profiles plugins skills; do test ! -e "$HOME_DIR/\$p" || test -d "$HOME_DIR/\$p"; done
for p in config.yaml .env; do test ! -d "$HOME_DIR/\$p"; done
if [ -e /run/tailscale ]; then
  getfacl -cp /run/tailscale 2>/dev/null | grep -Eqx "user:($ACCT|$UID_N):---"
fi
# The cgroup address filter must be enforced. As nobody (no nft rule matches) a connection from
# this cgroup must fail with EPERM or, on kernels where the BPF drop is silent, time out; it must
# never connect or be refused. A timeout alone could be a dead target, so the loopback probe is
# paired with a control from a transient unit outside this cgroup, which must get a fast answer
# (connected or refused) from the same target.
filtered() {  # \$1 host \$2 port -> ok if blocked (EPERM or timeout), else a reason
  local out rc=0
  out=\$(env -i PATH=/usr/bin:/bin setpriv --reuid=65534 --regid=65534 --clear-groups -- timeout 3 /bin/bash -c 'exec 3<>/dev/tcp/\$0/\$1' "\$1" "\$2" 2>&1) || rc=\$?
  if [ \$rc = 0 ]; then echo "reachable"; return; fi
  case \$rc:\$out in 1:*"connect: Operation not permitted"*|124:*) echo ok ;; *) echo "rc=\$rc \$out" ;; esac
}
control() {  # \$1 host \$2 port -> fast (connected or refused) or why not, probed outside this cgroup as nobody
  local out rc=0
  out=\$(timeout 20 /usr/bin/systemd-run --wait --pipe --collect --quiet --uid=65534 --gid=65534 -p PrivateTmp=yes \\
    /bin/bash -c 'e=\$(timeout 3 /bin/bash -c "exec 3<>/dev/tcp/\$0/\$1" 2>&1) && echo PROBE=connected \\
      || case \$e in *"Connection refused"*) echo PROBE=refused ;; *) echo PROBE=other ;; esac' "\$1" "\$2" 2>&1) || rc=\$?
  if [ \$rc = 0 ] && { [ "\$out" = PROBE=connected ] || [ "\$out" = PROBE=refused ]; }; then echo fast; else echo "rc=\$rc \$out"; fi
}
r=\$(filtered 127.0.0.1 $BACKEND_PORT); [ "\$r" = ok ] || { echo "cgroup filter not proven for 127.0.0.1:$BACKEND_PORT: \$r" >&2; exit 1; }
r=\$(control 127.0.0.1 $BACKEND_PORT); [ "\$r" = fast ] \\
  || { echo "cgroup filter not proven: 127.0.0.1:$BACKEND_PORT gives no answer outside the unit either (\$r)" >&2; exit 1; }
# The internet probe only shows that 1.1.1.1 is not reached or refused; with silent drops it has
# no control (that would make the start depend on internet egress). The loopback pair above proves
# the filter is attached.
r=\$(filtered 1.1.1.1 443); [ "\$r" = ok ] || { echo "cgroup filter not proven for 1.1.1.1:443: \$r" >&2; exit 1; }
# Inbound: new connections to this unit only from the clients, only to the API port.
/usr/sbin/nft -f - <<NFTIN
table inet ${TABLE}_in
delete table inet ${TABLE}_in
table inet ${TABLE}_in {
  chain in {
    type filter hook input priority 0; policy accept;
    ct state new socket cgroupv2 level 2 "system.slice/$UNIT.service" ip saddr { $CLIENT_SET } tcp dport $PORT accept
    ct state new socket cgroupv2 level 2 "system.slice/$UNIT.service" drop
  }
}
NFTIN
CHK
cat > "$ETC/guard.sh" <<GRD
#!/bin/bash
# Kills $UNIT as soon as its egress or inbound rules are gone (an nftables flush or reload while it
# runs); the unit's restart then reloads and re-proves them in check.sh (INFER-613).
sleep 3
while :; do
  if systemctl is-active --quiet $UNIT.service; then
    ok=1
    /usr/sbin/nft list chain inet $TABLE out 2>/dev/null | grep -Eq 'meta skuid ("$ACCT"|$UID_N) reject\$' || ok=0
    /usr/sbin/nft list chain inet ${TABLE}_in in 2>/dev/null | grep -q 'socket cgroupv2 level 2 .* drop' || ok=0
    if [ \$ok = 0 ]; then
      echo "rules for $UNIT missing: killing it"
      systemctl kill --signal=SIGKILL $UNIT.service || true
    fi
  fi
  sleep 1
done
GRD
chmod 0755 "$ETC/check.sh" "$ETC/guard.sh"; chmod 0644 "$ETC/egress.nft"
nft -f "$ETC/egress.nft"

echo "== 6. Unit"
ALLOW_IPS="$TS_IP/32"; for ip in $CLIENT_IPS; do ALLOW_IPS+=" $ip/32"; done
cat > "$GUARD_FILE" <<GUNIT
[Unit]
Description=Rule guard for $UNIT (INFER-613)
PartOf=$UNIT.service
[Service]
Type=simple
ExecStart=$ETC/guard.sh
Restart=always
RestartSec=1
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
GUNIT
cat > "$UNIT_FILE" <<UNIT
[Unit]
Description=Hermes Agent for gille-voice, API server only (INFER-613)
After=network-online.target tailscaled.service $GUARD.service
Wants=network-online.target
BindsTo=$GUARD.service
RequiresMountsFor=$STATE
[Service]
Type=simple
User=$ACCT
Group=$ACCT
WorkingDirectory=$HOME_DIR
Environment=HOME=$HOME_DIR HERMES_HOME=$HOME_DIR
Environment=API_SERVER_ENABLED=true API_SERVER_HOST=$TS_IP API_SERVER_PORT=$PORT
# Browsers send Origin; Hermes refuses any origin not listed (the phone page is the only one).
Environment=API_SERVER_CORS_ORIGINS=$WEB_ORIGIN
# Requests proxied by tailscale serve must come from this tailnet login (launch.py).
Environment=HERMES_VOICE_OWNER_LOGIN=$OWNER_LOGIN
EnvironmentFile=$SECRETS
# "+" drops User= and capability limits but (systemd 259) still runs in the unit's mount namespace,
# where TemporaryFileSystem= hides the state mount; check.sh must see the host's mounts and files,
# so it joins PID 1's mount namespace. It stays in this unit's cgroup, which the probes need.
ExecStartPre=+$(command -v nsenter) --mount=/proc/1/ns/mnt -- $ETC/check.sh
ExecStart=$RELEASE/venv/bin/python -I $ETC/launch.py
ProtectSystem=strict
ProtectHome=yes
# Allow-list for the data trees: everything under /var/lib, /opt, /srv, /mnt and /media is hidden
# except the release (read-only) and the agent's own state; /tmp is small and RAM-backed.
TemporaryFileSystem=/var/lib:ro /opt:ro /srv:ro /mnt:ro /media:ro /tmp:size=256M,mode=1777,noexec,nosuid,nodev /var/tmp:size=64M,mode=1777,noexec,nosuid,nodev
BindReadOnlyPaths=$RELEASE $ETC/config.yaml:$HOME_DIR/config.yaml $ETC/empty:$HOME_DIR/.env
BindPaths=$HOME_DIR
ReadWritePaths=$HOME_DIR
# Upstream treats these state paths as code or config (hooks run handlers, a profile switches the
# gateway to multiplexing with that profile's own config and .env); they stay empty and read-only.
TemporaryFileSystem=$HOME_DIR/hooks:ro $HOME_DIR/profiles:ro $HOME_DIR/plugins:ro $HOME_DIR/skills:ro
TemporaryFileSystem=/dev/shm:size=64M,mode=1777,noexec,nosuid,nodev
PrivateIPC=yes
# Host UNIX sockets that would carry traffic out (resolved DNS, D-Bus, snapd) or reach tailscaled.
InaccessiblePaths=-/run/tailscale -/run/systemd/resolve -/run/dbus -/run/snapd.socket -/run/snapd-snap.socket -/etc/gille-inference -/etc/claude-op -$ETC/handover
PrivateDevices=yes
ProtectProc=invisible
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
LockPersonality=yes
RestrictRealtime=yes
RestrictNamespaces=yes
RestrictSUIDSGID=yes
NoNewPrivileges=yes
CapabilityBoundingSet=
AmbientCapabilities=
SystemCallArchitectures=native
SystemCallFilter=@system-service
UMask=0077
RestrictAddressFamilies=AF_UNIX AF_INET
SocketBindAllow=tcp:$PORT
SocketBindDeny=any
IPAddressDeny=any
IPAddressAllow=$ALLOW_IPS
MemoryHigh=$MEM_HIGH
MemoryMax=$MEM_MAX
MemorySwapMax=0
CPUQuota=$CPU_QUOTA
TasksMax=$TASKS
Nice=10
OOMScoreAdjust=800
Restart=on-failure
RestartSec=15
[Install]
WantedBy=multi-user.target
UNIT
chmod 0644 "$UNIT_FILE"
chmod 0644 "$GUARD_FILE"
systemctl daemon-reload
# No drop-in may change either unit (sandbox, ExecStartPre, BindsTo) before it first starts.
for u in "$UNIT" "$GUARD"; do
  [ -z "$(systemctl show -p DropInPaths --value "$u")" ] || die "$u has drop-ins: $(systemctl show -p DropInPaths --value "$u")"
done
systemctl start "$UNIT"
for _ in $(seq 1 30); do
  curl -s -o /dev/null --max-time 2 "http://$TS_IP:$PORT/v1/models" && break; sleep 2
done
verify || die "verification failed (journalctl -u $UNIT)"

echo "== 7. Phone page (INFER-617)"
install -d -m 0755 -o root -g root "$WEB"
install -m 0644 -o root -g root "$HERE/web/index.html" "$WEB/index.html.new"; mv "$WEB/index.html.new" "$WEB/index.html"
printf '%s\n' "$OWNER_LOGIN" > "$ETC/owner.new"; chmod 0644 "$ETC/owner.new"; mv "$ETC/owner.new" "$ETC/owner"
# While the old port is not confirmed clear, the record keeps it, so the next install or remove tries again.
if serve_off_old; then
  printf '%s\n' "$WEB_PORT $TS_IP $PORT $GATEWAY_PORT" > "$SERVED.new"; chmod 0644 "$SERVED.new"; mv "$SERVED.new" "$SERVED"
fi
serve_off   # preflight proved port $WEB_PORT holds nothing foreign; re-adding is version-independent
tailscale serve --bg --https="$WEB_PORT" --set-path / "$WEB" >/dev/null
tailscale serve --bg --https="$WEB_PORT" --set-path /hermes "http://$TS_IP:$PORT/v1" >/dev/null
tailscale serve --bg --https="$WEB_PORT" --set-path /stt "http://$TS_IP:$GATEWAY_PORT/v1/audio/transcriptions" >/dev/null
verify_web || die "phone page verification failed"
stale=$(serve_check stale || true)
[ -z "$stale" ] || echo "NOTE: old serve entries from before a rename (harmless, unreachable name): $stale. Clear with tailscale serve get-config/set-config if wanted."
systemctl enable "$UNIT"
trap 'rm -rf "${STAGE:-/nonexistent}"' EXIT
mark_used "$RELEASE"
prune_releases || echo "NOTE: old releases in $OPT could not be removed; the installation itself is complete"
echo "== Done. Hermes API server: http://$TS_IP:$PORT/v1 (direct clients: ${CLIENT_IPS:-none})."
echo "   Phone page: $WEB_ORIGIN/  (tailnet only)"
echo "   Pair the phone: sudo bash /root/hermes-voice-install.sh pair   (QR code; owner's tailnet login: $OWNER_LOGIN)"
