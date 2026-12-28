#!/usr/bin/env bash
# Install or remove the Swedish text-to-speech sidecar (INFER-706). Owner step, run with sudo from
# a clean checkout of merged main; see deploy/tts/README.md for the order of the steps.
#
#   sudo bash deploy/tts/install.sh plan      read-only: what would be copied and from where
#   npm run maintenance:run -- --base-url <gateway> -- \
#     sudo --preserve-env=M5_MAINTENANCE_CHILD_DEADLINE_AT bash deploy/tts/install.sh install
#   sudo bash deploy/tts/install.sh verify    check the running unit
#   sudo bash deploy/tts/install.sh remove    stop and disable; files stay in /opt/gille-tts
#
# Python, the pinned Piper packages and the voice are copied from the installed Hermes release
# (INFER-613), so nothing is downloaded. They are copied, not linked, because the Hermes installer
# removes its old releases. The gateway uses the sidecar only once HOMESERVER_TTS_SOCKET names it.
set -euo pipefail
export LC_ALL=C
umask 022
ROOT=/opt/gille-tts
UNIT=gille-tts
UNIT_FILE=/etc/systemd/system/$UNIT.service
SOCK=/run/gille-tts/tts.sock
GATEWAY=gille-gateway   # the gateway's account and group, as in the unit
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
PINS=$HERE/../hermes-voice/requirements/piper.txt
VOICE=sv-se-nst-medium.onnx
# The same pins as deploy/hermes-voice/install.sh (a test keeps them equal).
VOICE_ONNX_SHA256=df011f56825a59dd1efc080c38a65a1ef70407e60f63050e9246f43a3d7e471e
VOICE_JSON_SHA256=14f349e8e9ef7734c77a24d63bbb28cec50404d6d4d3d0e7fa4b4c3a20ffa8c1

die() { echo "tts: $*" >&2; exit 1; }

hermes_release() {  # the release that the installed Hermes unit runs
  local r
  r=$(systemctl show -p ExecStart --value hermes-voice 2>/dev/null | sed -n 's#.*path=\(/opt/hermes-voice/[^ ;]*\)/venv/bin/python .*#\1#p' | head -n1)
  [[ $r =~ ^/opt/hermes-voice/[0-9a-f]{12}-py[0-9.]+-[0-9a-f]{16}$ && -f $r.complete ]] || die "no complete Hermes release found (deploy/hermes-voice)"
  [[ $(stat -c %u "$r") == 0 ]] || die "$r is not owned by root"
  printf '%s\n' "$r"
}

build_release() {  # $1 Hermes release, $2 empty target directory
  local site
  cp -R --no-preserve=ownership "$1/python" "$2/python"
  site=$("$2/python/bin/python3" -I -c 'import sysconfig; print(sysconfig.get_path("purelib"))')
  [[ $site == "$2"/python/* ]] || die "unexpected site-packages $site"
  "$1/venv/bin/python" -I "$HERE/copy-packages.py" "$PINS" "$site"
  mkdir "$2/voice"
  cp "$1/voices/$VOICE" "$1/voices/$VOICE.json" "$2/voice/"
  printf '%s  %s\n%s  %s\n' "$VOICE_ONNX_SHA256" "$2/voice/$VOICE" "$VOICE_JSON_SHA256" "$2/voice/$VOICE.json" | sha256sum -c --quiet
  cp "$HERE/tts-server.py" "$2/tts-server.py"
  "$2/python/bin/python3" -I -m compileall -q "$site" >/dev/null || true   # the unit cannot write bytecode
  chmod -R u=rwX,go=rX "$2"
}

# Run a command in the background and wait for it, so that a TERM/INT/HUP trap runs at once instead
# of after the command (the maintenance window's SIGKILL follows 3 s after its SIGTERM).
bg_wait() { "$@" & wait $!; }

window_left() {  # $1 seconds must remain of the maintenance window; without a window there is no limit
  [[ -z ${deadline:-} ]] || (( deadline - $(date +%s%3N) >= $1 * 1000 )) || die "less than $1 s left in the maintenance window"
}

speaks() {  # one short text through the socket, as the gateway's own account, is answered with audio
  local got
  got=$(mktemp)
  bg_wait runuser -u "$GATEWAY" -- curl -fsS --max-time 30 --unix-socket "$SOCK" -H 'content-type: application/json' \
    -d '{"input":"Installationen fungerar."}' http://gille-tts/speak >"$got" 2>/dev/null || { rm -f "$got"; return 1; }
  [[ $(head -c 4 "$got") == RIFF ]] || { rm -f "$got"; return 1; }
  rm -f "$got"
}

verify() {
  local i
  for i in $(seq 60); do
    window_left 45
    [[ -S $SOCK ]] && speaks && break
    systemctl is-active --quiet "$UNIT" || { echo "tts: $UNIT is not running" >&2; return 1; }
    [[ $i != 60 ]] || { echo "tts: no speech after 60 tries" >&2; return 1; }
    bg_wait sleep 1
  done
  [[ $(stat -c '%G %a' "$(dirname "$SOCK")") == "$GATEWAY 750" ]] || { echo "tts: the socket directory is not $GATEWAY 750" >&2; return 1; }
  if bg_wait runuser -u nobody -- curl -s --max-time 5 -o /dev/null --unix-socket "$SOCK" http://gille-tts/health; then
    echo "tts: another account can reach the socket" >&2; return 1
  fi
  echo "$UNIT speaks on $SOCK ($(systemctl show -p MemoryCurrent --value "$UNIT") bytes of memory)"
}

[[ $# == 1 ]] || die "usage: install.sh plan|install|verify|remove"
[[ $(id -u) == 0 ]] || die "run with sudo"
case $1 in
plan)
  from=$(hermes_release)
  echo "copy Python, Piper and the voice from $from to $ROOT, then start $UNIT.service"
  ;;
install)
  # Loading a model happens inside the gateway's exclusive window (AGENTS.md, INFER-563). This
  # catches operator mistakes; it is no security boundary, since the owner already has sudo.
  deadline=${M5_MAINTENANCE_CHILD_DEADLINE_AT:-}
  [[ $deadline =~ ^[0-9]{13}$ ]] || die "run install inside the maintenance window; the command is at the top of this file"
  window_left 180
  getent passwd "$GATEWAY" >/dev/null && getent group "$GATEWAY" >/dev/null || die "the gateway account $GATEWAY does not exist"
  from=$(hermes_release)
  install -d -o root -g root -m 0755 "$ROOT"
  new=$(mktemp -d "$ROOT/release.XXXXXX")
  trap 'rm -rf "$new"' EXIT
  build_release "$from" "$new"
  old=$(readlink "$ROOT/current" 2>/dev/null || true)
  old_unit='' was_enabled=no was_active=no
  ! systemctl is-enabled --quiet "$UNIT" 2>/dev/null || was_enabled=yes
  ! systemctl is-active --quiet "$UNIT" || was_active=yes
  window_left 120
  if [[ -f $UNIT_FILE ]]; then old_unit=$ROOT/previous.service; cp "$UNIT_FILE" "$old_unit"; fi
  # From here a failure or a signal puts the earlier release back, or leaves the unit stopped.
  restore() {
    trap - EXIT; trap '' TERM INT HUP; set +e   # go through every step, also after a second signal
    journalctl -u "$UNIT" -n 20 --no-pager >&2 || true
    systemctl disable --now "$UNIT" >/dev/null 2>&1 || true
    if [[ -n $old && -d $ROOT/$old && -n $old_unit ]]; then
      ln -sfnT "$old" "$ROOT/current"; cp "$old_unit" "$UNIT_FILE"
      systemctl daemon-reload
      [[ $was_enabled == no ]] || systemctl enable --quiet "$UNIT"
      [[ $was_active == no ]] || systemctl start "$UNIT"
      echo "tts: the earlier release $old is back (running: $was_active)" >&2
    fi
    rm -rf "$new"
    die "install failed"
  }
  trap restore EXIT TERM INT HUP
  ln -sfnT "$(basename "$new")" "$ROOT/current"
  install -o root -g root -m 0644 "$HERE/$UNIT.service" "$UNIT_FILE"
  systemctl daemon-reload
  systemctl enable --quiet "$UNIT"
  systemctl restart "$UNIT"
  verify
  trap - EXIT TERM INT HUP
  for path in "$ROOT"/release.*; do [[ $path == "$new" ]] || rm -rf "$path"; done
  echo "Gateway: set HOMESERVER_TTS_SOCKET=$SOCK in gateway.env and restart it (deploy/tts/README.md)."
  ;;
verify) verify ;;
remove)
  echo "Remove HOMESERVER_TTS_SOCKET from gateway.env and restart the gateway as well."
  systemctl disable --now "$UNIT" 2>/dev/null || true
  ! systemctl is-active --quiet "$UNIT" || die "$UNIT is still running"
  ;;
*) die "usage: install.sh plan|install|verify|remove" ;;
esac
