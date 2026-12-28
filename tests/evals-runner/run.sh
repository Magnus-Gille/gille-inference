#!/usr/bin/env bash
# INFER-677, INFER-748: installs deploy/evals-runner with the real installer in a disposable GitHub-hosted VM,
# with a fake gateway, and runs plans through the real units. Never run this on M5 or a workstation.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted && $EUID == 0 ]] || {
  echo 'refusing: disposable GitHub-hosted root fixture required' >&2; exit 2; }
repo=$(cd "$(dirname "$0")/../.." && pwd -P)
owner=${SUDO_USER:?}
sha=$(git -c safe.directory="$repo" -C "$repo" rev-parse HEAD)
as_owner() { runuser -u "$owner" -- "$@"; }
# More starts than systemd allows in ten seconds.
run_queue() { systemctl reset-failed gille-evals@run.service 2>/dev/null || true; systemctl start gille-evals@run.service; }
trap '(( $? == 0 )) || { systemctl --no-pager status "gille-evals*" || true; journalctl -u "gille-evals*" --no-pager -n 80
  journalctl -k -g DENIED --no-pager -n 20 || true; cat /var/lib/gille-evals/results/*/run.log || true; }' EXIT

echo '== fake gateway, on the address the installer is told about'
key=hs_owner_ci_$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')
printf '%s' "$key" > /root/ci-key
test_key=hs_owner_ci_$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')
printf '%s' "$test_key" > /root/ci-test-key
ip=$(hostname -I | awk '{print $1}')
systemd-run --quiet --unit=ci-gateway -p LoadCredential=key:/root/ci-key -p LoadCredential=test-key:/root/ci-test-key -p DynamicUser=yes \
  /usr/bin/python3 -I -c "$(cat "$repo/tests/evals-runner/gateway.py")" "$ip"
for _ in $(seq 50); do curl -fsS -o /dev/null "http://$ip:8080/healthz" 2>/dev/null && break; sleep 0.2; done

echo '== install'
stage=$(mktemp -d /run/evals-runner-src.XXXXXX)
mkdir "$stage/src"
git -c safe.directory="$repo" -C "$repo" archive "$sha" deploy/evals-runner | tar -x -C "$stage/src" --no-same-owner
export EVALS_STAGE=$stage OWNER=$owner IMAGE_SIZE=5G MIN_AVAILABLE_GIB=1 REPOS='munin-memory tokenatlas' KEY_FILE=/root/ci-key TEST_KEY_FILE=/root/ci-test-key GATEWAY_ADDR=$ip:8080
installer=$stage/src/deploy/evals-runner/install.sh
bash "$installer" install "$sha"
journalctl -u gille-evals@check.service --no-pager -o cat
[ "$(systemctl show -p Slice --value gille-evals@run.service)" = system.slice ]
# On a VM up for more than OnBootSec the new timer starts a run at once, and the installer rightly
# refuses while one is active. Starting the oneshot unit joins that run and waits for its end.
run_queue
# The second install must not follow a link that the owner account puts in its inbox.
mkdir -m 0755 /etc/ci-target
as_owner sh -c 'cd /var/lib/gille-evals/inbox && rmdir files && ln -s /etc/ci-target files'
echo older-list > /etc/gille-evals/key.models
KEY_FILE='' TEST_KEY_FILE='' bash "$installer" install "$sha" > /tmp/again.log || { cat /tmp/again.log; exit 1; }
grep -qx 'key kept' /tmp/again.log; grep -qx 'model-test-key kept' /tmp/again.log
grep -q '^NOTE: key is for older-list, ' /tmp/again.log
grep -qx 'verify OK' /tmp/again.log
[ "$(stat -c '%U %a' /etc/ci-target)" = 'root 755' ] || { echo 'root followed a link in the inbox'; exit 1; }
as_owner sh -c 'cd /var/lib/gille-evals/inbox && rm files && mkdir files'

# From here on only this script starts the queue.
systemctl stop gille-evals.timer
run_queue

echo '== a plan, submitted by the owner account'
work=$(as_owner mktemp -d)
mkdir -p "$work/tools/replay" "$work/tools/hard_tasks" "$work/tools/other"
cp "$repo/tests/evals-runner/fake_replay.py" "$work/tools/replay/run_replay.py"
cp "$repo/tests/evals-runner/fake_model_test.py" "$work/tools/hard_tasks/run.py"
cp "$repo/tests/evals-runner/fake_model_test.py" "$work/tools/other/run.py"
cp "$repo/gate-d/sandbox.py" "$work/tools/"
chown -R "$owner" "$work"
as_owner git -C "$work" init -q
as_owner git -C "$work" add -A
as_owner git -C "$work" -c user.name=ci -c user.email=ci@invalid commit -q -m plan
evals=$(as_owner git -C "$work" rev-parse HEAD)
as_owner sh -c "git -C '$work' archive HEAD | m5-evals stage $evals"
if as_owner sh -c "git -C '$work' archive HEAD^{tree} | m5-evals stage $(printf 'a%.0s' $(seq 40))"; then exit 1; fi
submit() { printf '{"evals": "%s", "args": %s}' "$evals" "$2" | as_owner m5-evals submit "$1"; }
printf 'tickets' | as_owner m5-evals file good tickets.jsonl
submit good '["--sandbox", "--file", "{plan}/tickets.jsonl", "--deps", "{deps}", "--exit", "0"]'
runuser -u gille-evals -- sh -c 'mkdir -p /var/lib/gille-evals/tmp/left/a/b && chmod 500 /var/lib/gille-evals/tmp/left/a/b /var/lib/gille-evals/tmp/left/a'
submit no-sandbox '["--exit", "0"]'
submit busy '["--sandbox", "--exit", "4"]'
submit after-busy '["--sandbox", "--exit", "0"]'
as_owner m5-evals pause
run_queue
as_owner m5-evals status | tee /tmp/status
grep -q '^PAUSED' /tmp/status; [ "$(grep -c '  queued' /tmp/status)" = 4 ]
as_owner m5-evals resume
run_queue
as_owner m5-evals status | tee /tmp/status
grep -q '^good  done .*pass=1' /tmp/status
grep -q '^no-sandbox  failed .*--sandbox' /tmp/status
grep -q '^busy  waiting .*exit 4' /tmp/status
grep -q '^after-busy  queued' /tmp/status
as_owner m5-evals log good
[ ! -e /var/lib/gille-evals/tmp/left ] || { echo 'a read-only leftover survived'; exit 1; }

echo '== a second start resumes the waiting plan and leaves finished ones alone'
run_queue
[ "$(as_owner m5-evals log good | grep -c 'replay starts')" = 1 ]
[ "$(as_owner m5-evals log busy | grep -c 'replay starts')" = 2 ]

echo '== model tests: approved scripts only, their own key, resumed after a busy GPU'
as_owner rm /var/lib/gille-evals/inbox/queue/{busy,after-busy}.json
submit_test() { printf '{"evals": "%s", "script": "%s", "args": ["--tasks", "{plan}/tasks"%s]}' "$evals" "$2" "${3:-}" | as_owner m5-evals submit "$1"; }
for name in unapproved replay-as-test own-out model-test; do printf 'tasks' | as_owner m5-evals file "$name" tasks; done
submit_test unapproved tools/other/run.py
submit_test replay-as-test tools/replay/run_replay.py
submit_test own-out tools/hard_tasks/run.py ', "--out", "/tmp/rows"'
submit_test model-test tools/hard_tasks/run.py
run_queue
as_owner m5-evals status | tee /tmp/status
grep -q '^unapproved  failed .*script must be one of' /tmp/status
grep -q '^replay-as-test  failed .*script must be one of' /tmp/status
grep -q '^own-out  failed .*sets --out itself' /tmp/status
grep -q '^model-test  waiting .*rows=1  exit 4' /tmp/status
run_queue
as_owner m5-evals status | tee /tmp/status
grep -q '^model-test  done .*rows=2' /tmp/status

echo '== a refused key for model tests holds up only model tests'
printf 'expired' > /etc/gille-evals/model-test-key
printf 'tasks' | as_owner m5-evals file model-test-2 tasks
submit_test model-test-2 tools/hard_tasks/run.py
submit after-refusal '["--sandbox", "--exit", "1"]'
run_queue
as_owner m5-evals status | tee /tmp/status
grep -q '^model-test-2  queued' /tmp/status
grep -q '^after-refusal  failed .*exit 1' /tmp/status
systemctl reset-failed gille-evals@check.service 2>/dev/null || true
if systemctl start gille-evals@check.service; then echo 'the check accepted a refused key'; exit 1; fi

echo '== the keys are in no log or result, and the timer starts the queue by itself'
journalctl -u 'gille-evals*' --no-pager > /tmp/journal
for k in "$key" "$test_key"; do
  if grep -rqF "$k" /var/lib/gille-evals/results; then echo 'key found in results'; exit 1; fi
  if grep -qF "$k" /tmp/journal; then echo 'key found in the journal'; exit 1; fi
done
systemctl start gille-evals.timer
systemctl is-active gille-evals.timer
systemctl show -p Unit --value gille-evals.timer | grep -qx gille-evals@run.service

echo '== remove'
bash "$installer" remove
[ ! -e /etc/systemd/system/gille-evals@.service ] && [ -s /etc/gille-evals/key ] && [ -s /etc/gille-evals/model-test-key ]
echo 'evals runner OK'
