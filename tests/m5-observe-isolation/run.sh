#!/usr/bin/env bash
# INFER-631 kernel proof of the m5-observe collector's memory isolation. Root-only in a disposable
# GitHub-hosted VM: it installs the observer with the real installer, then runs a hostile copy of
# the collector unit against a process of the notifier account. Never run this on M5 or a
# workstation.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted && $EUID == 0 ]] || {
  echo 'refusing: disposable GitHub-hosted root fixture required' >&2; exit 2;
}
repo=$(cd "$(dirname "$0")/../.." && pwd -P)
sha=$(git -c safe.directory="$repo" -C "$repo" rev-parse HEAD)
for path in /etc/m5-observe /var/lib/m5-observe /etc/apparmor.d/m5-observe-collector /etc/gille-inference; do
  [[ ! -e $path ]] || { echo "refusing: $path already exists" >&2; exit 2; }
done
target_unit=m5-observe-ci-target.service
diagnose() {
  local rc=$?
  if (( rc != 0 )); then
    echo "== diagnostics (rc $rc)"
    journalctl -u m5-observe.service -u m5-observe-ci-attack.service -u m5-observe-ci-control.service --no-pager -n 80 || true
    journalctl -k --no-pager -g 'apparmor=' -n 80 || true
  fi
}
trap diagnose EXIT
marker="M5CI$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"

# A fake, non-secret notifier credential where the installer looks for it.
install -d -m 0750 /etc/gille-inference/gateway
printf 'RATATOSKR_SEND_API_KEY=ci-fake-%s\nRATATOSKR_OWNER_CHAT_ID=1\n' "$marker" > /etc/gille-inference/gateway/gateway.env
chmod 0600 /etc/gille-inference/gateway/gateway.env

# A known listener of another account: the confined collector must map its port to its exact pid.
systemd-run --quiet --unit=m5-observe-ci-listener.service --uid=nobody --gid=nogroup -p RuntimeMaxSec=400 \
  /usr/bin/python3 -I -c 'import socket, time; s = socket.socket(); s.bind(("127.0.0.1", 47631)); s.listen(); time.sleep(390)'
listener_pid=$(systemctl show -p MainPID --value m5-observe-ci-listener.service)
[[ $listener_pid =~ ^[1-9][0-9]*$ ]]
for _ in $(seq 50); do grep -q ':BA0F 00000000:0000 0A' /proc/net/tcp && break; sleep 0.1; done

echo "== install $sha"
git -c safe.directory="$repo" -C "$repo" --no-replace-objects cat-file blob "$sha:deploy/m5-observe/install.sh" > /root/m5-observe-install.sh
chmod 0700 /root/m5-observe-install.sh
set +e
bash /root/m5-observe-install.sh install "$sha" "$repo" 2>&1 | tee /tmp/m5-observe-install.log
rc=${PIPESTATUS[0]}
set -e
# 4 = the observer runs, the notifier is off (the CI VM has no route to Ratatoskr).
[[ $rc == 0 || $rc == 4 ]] || { echo "install failed with $rc" >&2; exit 1; }
grep -q '^isolation ok: m5-observe-collector (enforce); pid [0-9]* (m5-notify) mem/environ refused, fd list readable$' /tmp/m5-observe-install.log
grep -qx 'verify OK' /tmp/m5-observe-install.log

echo "== the confined collector still observes"
python3 -I - /var/lib/m5-observe/snapshot.json "$listener_pid" <<'PY'
import json, sys
s = json.load(open(sys.argv[1]))
mine = [l for l in s["listeners"] if l["port"] == 47631 and l["addr"] == "127.0.0.1"]
assert len(mine) == 1 and mine[0]["pid"] == int(sys.argv[2]) and mine[0]["user"] == "nobody", ("fixture listener not attributed", mine)
iso = s["isolation"]
assert iso["confined"] and iso["ok"] and not iso["opened"], iso
keys = {a["key"] for a in s["alerts"]}
assert "isolation" not in keys and "journal-unavailable" not in keys, keys
assert s["sessions"] is not None, "loginctl failed under the profile"
others = [l for l in s["listeners"] if l["user"] not in ("root", "m5-observe")]
owned = [l for l in others if l["pid"] is not None]
assert owned == others, ("listeners of other accounts lost their owner", others)
print("snapshot ok:", len(s["processes"]), "processes,", len(s["listeners"]), "listeners,",
      len(owned), "mapped to another account's process; sessions", len(s["sessions"]))
PY

echo "== standalone verify (read-only) and probe"
bash /root/m5-observe-install.sh verify "$sha" "$repo" 2>&1 | tee /tmp/m5-observe-verify.log || true
grep -qx 'verify OK' /tmp/m5-observe-verify.log
bash /root/m5-observe-install.sh probe "$sha" "$repo" 2>&1 | tee /tmp/m5-observe-probe.log
grep -q '^isolation ok: m5-observe-collector (enforce); pid [0-9]* (m5-notify)' /tmp/m5-observe-probe.log

# The collector's own runs must not trip the profile (a denial would mean a lost reading or log noise).
# journalctl --grep exits 1 with no output when nothing matched; anything else is not evidence.
set +e
denials=$(journalctl -k --no-pager -o cat -g 'apparmor="DENIED".*profile="m5-observe-collector"' 2>/tmp/jerr)
jrc=$?
set -e
if [[ $jrc == 0 && -n $denials ]]; then echo "the confined collector was denied something:" >&2; echo "$denials" >&2; exit 1; fi
[[ $jrc == 1 && -z $denials && ! -s /tmp/jerr ]] || { echo "kernel journal not checked (rc $jrc)" >&2; cat /tmp/jerr >&2; exit 1; }
journalctl -k --no-pager -n 1 -o cat >/dev/null
echo "== hostile collector against a process of the notifier account"
install -o root -g root -m 0755 "$repo/tests/m5-observe-isolation/attack.py" /usr/local/libexec/m5-observe/ci-attack.py
systemd-run --quiet --unit="$target_unit" --uid=m5-notify --gid=m5-notify -E "M5_CI_MARK=$marker" \
  -p LoadCredential=ratatoskr:/etc/m5-observe/notify.env -p NoNewPrivileges=yes -p RuntimeMaxSec=170 \
  /usr/bin/python3 -I -c 'import os, time; held = bytearray(os.environ["M5_CI_MARK"].encode()); time.sleep(160)'
pid=$(systemctl show -p MainPID --value "$target_unit")
[[ $pid =~ ^[1-9][0-9]*$ ]]
cred=/run/credentials/$target_unit/ratatoskr
for mode in attack control; do
  unit=m5-observe-ci-$mode.service
  {
    while IFS= read -r line; do
      case $line in
        ExecStart=*) echo "ExecStart=/usr/bin/python3 -I /usr/local/libexec/m5-observe/ci-attack.py $pid $marker $cred /var/lib/m5-observe/ci-$mode.json" ;;
        # The control drops only the two INFER-631 layers, to show the probe would see a leak.
        AppArmorProfile=*|SystemCallFilter=~ptrace*) [[ $mode == attack ]] && echo "$line" ;;
        *) echo "$line" ;;
      esac
    done < /etc/systemd/system/m5-observe.service
  } > "/etc/systemd/system/$unit"
  diff /etc/systemd/system/m5-observe.service "/etc/systemd/system/$unit" || true
done
systemctl daemon-reload
systemctl start m5-observe-ci-attack.service
systemctl start m5-observe-ci-control.service
python3 -I - /var/lib/m5-observe/ci-attack.json /var/lib/m5-observe/ci-control.json <<'PY'
import json, sys
attack, control = (json.load(open(p)) for p in sys.argv[1:3])
print("attack:", json.dumps(attack, indent=1, sort_keys=True))
print("control:", json.dumps(control, indent=1, sort_keys=True))
assert attack["label"] == "m5-observe-collector (enforce)", attack["label"]
# Each route must fail in the way the boundary refuses it, not for another reason (a missing file,
# a crash): EACCES from AppArmor for files, SIGSYS from the syscall filter for the attach syscalls.
for k in ("mem", "mem_open_write", "environ", "credential_via_root", "root_listdir"):
    assert attack[k] == {"ok": False, "detail": "errno 13 Permission denied"}, ("not refused by AppArmor", k, attack[k])
for k in ("process_vm_readv", "ptrace_seize", "pidfd_getfd"):
    assert attack[k] == {"ok": False, "detail": "killed by signal 31"}, ("not refused by the syscall filter", k, attack[k])
for k in ("fd_list", "exe"):
    assert attack[k]["ok"], ("the confined collector lost a legitimate read", k, attack[k])
# Without the two layers the same account reads the target's memory and environment: the
# denials above come from the INFER-631 boundary, not from the rest of the sandbox.
assert control["label"] == "unconfined", control["label"]
assert control["mem"]["ok"] and control["mem"]["detail"]["marker"], control["mem"]
assert control["environ"]["ok"] and control["environ"]["detail"]["marker"], control["environ"]
# The credential and root routes exist without the profile (the hole INFER-631 closes).
assert control["credential_via_root"]["ok"] and control["credential_via_root"]["detail"]["bytes"] > 0, control["credential_via_root"]
assert control["root_listdir"]["ok"], control["root_listdir"]
# process_vm_readv is not in @system-service either, so the base filter already kills it unconfined;
# the attack run shows the same SIGSYS with the explicit INFER-631 filter line in place.
print("INFER-631 boundary proven: memory, environment, credentials and attach syscalls refused; fd list and exe readable")
PY

echo "== remove"
systemctl stop "$target_unit" m5-observe-ci-listener.service || true
rm -f /etc/systemd/system/m5-observe-ci-attack.service /etc/systemd/system/m5-observe-ci-control.service
bash /root/m5-observe-install.sh remove
[[ -r /sys/kernel/security/apparmor/profiles ]]
if grep -q '^m5-observe-collector ' /sys/kernel/security/apparmor/profiles; then
  echo "the profile is still loaded after remove" >&2; exit 1
fi
[[ ! -e /etc/apparmor.d/m5-observe-collector ]]
echo "m5-observe isolation CI OK"
