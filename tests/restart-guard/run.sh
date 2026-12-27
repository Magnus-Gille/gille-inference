#!/usr/bin/env bash
# INFER-681: installs deploy/restart-guard with the real installer in a disposable GitHub-hosted VM and
# proves, with the real needrestart and systemd, that a library upgrade leaves the gateway running and
# that Brokkr's nightly job reboots only while the M5 is idle. Never run this on M5 or a workstation.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted && $EUID == 0 ]] || {
  echo 'refusing: disposable GitHub-hosted root fixture required' >&2; exit 2; }
repo=$(cd "$(dirname "$0")/../.." && pwd -P)
export OWNER=${SUDO_USER:?}
uid=$(id -u "$OWNER")
sha=$(git -c safe.directory="$repo" -C "$repo" rev-parse HEAD)
as_owner() { runuser -u "$OWNER" -- env XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" "$@"; }
fail() { echo "FAIL: $*" >&2; exit 1; }
trap '(( $? == 0 )) || { cat /run/m5-restart-guard/* || true; journalctl -u "m5-restart-guard*" -u home-gateway --no-pager -n 40 || true
  as_owner systemctl --user --no-pager status brokkr-guarded-reboot || true; }' EXIT

echo '== a gateway and an ordinary service that map a private copy of a library, and a stand-in for Brokkr'
mkdir -p /opt/ci
cp "$(ldconfig -p | awk '/libexpat\.so\.1 .*x86-64/ {print $NF; exit}')" /opt/ci/libci.so.1
cat > /opt/ci/service.py <<'PY'
import ctypes, json, os, sys, time
ctypes.CDLL("/opt/ci/libci.so.1")
start = int(time.time() * 1000)
while True:
    if len(sys.argv) > 1:
        now = int(time.time() * 1000)
        doc = {"schema": "home-gateway-activity/v1", "written_at_ms": now, "started_at_ms": start,
               "last_inference_at_ms": now - 3600 * 1000, "inflight": 0, "queued": 0, "async_jobs": 0,
               "model_hold": os.path.exists("/opt/ci/hold"), "maintenance": "off"}
        with open(sys.argv[1] + ".tmp", "w") as f:
            json.dump(doc, f)
        os.replace(sys.argv[1] + ".tmp", sys.argv[1])
    time.sleep(1)
PY
unit() { printf '[Service]\nExecStart=/usr/bin/python3 -I /opt/ci/service.py %s\n%s\n' "$2" "$3" > "/etc/systemd/system/$1.service"; }
unit home-gateway /run/home-gateway/activity.json $'RuntimeDirectory=home-gateway\nRuntimeDirectoryMode=0700'
unit llama-swap '' ''
unit ci-ordinary '' ''
systemctl daemon-reload
systemctl start home-gateway llama-swap ci-ordinary
loginctl enable-linger "$OWNER"
for _ in $(seq 50); do [ -S "/run/user/$uid/bus" ] && break; sleep 0.2; done
mkdir -p /etc/systemd/user
cat > /etc/systemd/user/brokkr-guarded-reboot.service <<'UNIT'
[Service]
Type=oneshot
Environment=BROKKR_GUARDED_REBOOT_MODE=reboot
ExecStart=/bin/sh -c 'echo "$BROKKR_GUARDED_REBOOT_MODE" >> /opt/ci/nights'
UNIT
install -o "$OWNER" -m 0644 /dev/null /opt/ci/nights
as_owner systemctl --user daemon-reload
# The timer runs it once a minute; this test runs it faster than systemd's start limit allows.
guard_now() { systemctl reset-failed m5-restart-guard.service; systemctl start m5-restart-guard.service; }
night() { : > /opt/ci/nights; as_owner systemctl --user start brokkr-guarded-reboot.service || true; cat /opt/ci/nights; }
[ "$(night)" = reboot ] || fail 'the stand-in does not run'

echo '== install'
installer=/root/restart-guard-install.sh
git -c safe.directory="$repo" -C "$repo" cat-file blob "$sha:deploy/restart-guard/install.sh" > "$installer"
bash "$installer" install "$sha" "$repo"
bash "$installer" verify "$sha" "$repo" | grep -qx 'verify OK'
[ "$(night)" = reboot ] || fail 'an idle M5 must keep its nightly restart'

echo '== verify never runs a program or configuration that is not the reviewed one'
bin=/usr/local/libexec/m5-restart-guard; nrconf=/etc/needrestart/conf.d/90-inference.conf
for f in "$bin" "$nrconf"; do
  cp -p "$f" /root/saved
  if [ "$f" = "$bin" ]; then printf '#!/bin/sh\ntouch /root/ran\n' > "$f"; else echo 'system("touch /root/ran");' >> "$f"; fi
  ! bash "$installer" verify "$sha" "$repo" || fail "verify accepted a changed $f"
  cp -p /root/saved "$f"
  chmod 0666 "$f"
  ! bash "$installer" verify "$sha" "$repo" || fail "verify accepted a writable $f"
  cp -p /root/saved "$f"
done
[ ! -e /root/ran ] || fail 'verify ran a changed file'
bash "$installer" verify "$sha" "$repo" | grep -qx 'verify OK'

echo '== a library upgrade'
pid() { systemctl show -p MainPID --value "$1"; }
before="$(pid home-gateway) $(pid llama-swap)"; ordinary=$(pid ci-ordinary)
cp /opt/ci/libci.so.1 /opt/ci/new && mv /opt/ci/new /opt/ci/libci.so.1
DEBIAN_FRONTEND=noninteractive needrestart -l -r a
[ "$(pid home-gateway) $(pid llama-swap)" = "$before" ] || fail 'needrestart restarted the gateway or llama-swap'
[ "$(pid ci-ordinary)" != "$ordinary" ] || fail 'needrestart did not restart the ordinary service, so this proves nothing'

echo '== the guard, inside its own unit, sees them'
rm /var/lib/m5-restart-guard/memory.json
guard_now
/usr/local/libexec/m5-restart-guard status | tee /tmp/status
grep -q 'old libraries: home-gateway.service' /tmp/status && grep -q 'old libraries: llama-swap.service' /tmp/status || fail 'not listed'
[ ! -e /run/reboot-required ] || rm /run/reboot-required
echo '== after three days it asks for the restart'
python3 - <<'PY'
import json
p = "/var/lib/m5-restart-guard/memory.json"
m = json.load(open(p))
m["since"] = {u: t - 3 * 86400 for u, t in m["since"].items()}
json.dump(m, open(p, "w"))
PY
guard_now
[ -e /run/reboot-required ] && grep -qx m5-restart-guard /run/reboot-required.pkgs || fail 'no restart requested'
[ "$(night)" = reboot ] || fail 'an idle M5 must take the restart it asked for'

echo '== a model hold, then a dead guard'
touch /opt/ci/hold; sleep 2; guard_now
[ "$(night)" = report ] || fail 'a held M5 must not reboot'
rm /opt/ci/hold; sleep 2
systemd-run --quiet --unit=canary-ci sleep 600
guard_now
[ "$(night)" = report ] || fail 'a running window must hold the reboot back'
systemctl stop canary-ci m5-restart-guard.timer
guard_now
[ "$(night)" = reboot ] || fail 'idle again'
python3 - <<'PY'
import json
p = "/run/m5-restart-guard/state.json"
s = json.load(open(p)); s["generated_at"] -= 600; json.dump(s, open(p, "w"))
PY
[ -z "$(night)" ] || fail 'an old state must skip the night'
rm -r /run/m5-restart-guard
[ -z "$(night)" ] || fail 'a missing state must skip the night'

echo '== remove'
bash "$installer" remove
bash "$installer" remove  # again, with nothing left
[ ! -e "$bin" ] && [ ! -e "$nrconf" ] || fail 'remove left files behind'
[ "$(night)" = reboot ] || fail 'remove must give Brokkr its job back'
[ "$(pid home-gateway) $(pid llama-swap)" = "$before" ] || fail 'a service was restarted along the way'
echo 'restart guard OK'
