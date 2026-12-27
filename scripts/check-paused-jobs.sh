#!/usr/bin/env bash
# Read-only check that paused scheduled jobs have really stopped (INFER-563).
#
# Commenting out a cron line or killing a wrapper stops neither a running job nor a `gpu run`
# waiter it left behind; such a process can still reach a model later. This lists every process of
# those jobs, and every process that holds or waits for the GPU lease through `gpu run`.
# It prints PID, user and job only, never a command line, and stops or changes nothing.
#
# Exit: 0 = none left, 1 = at least one left, 2 = the process list could not be read completely.
set -uo pipefail

for tool in pgrep ps grep; do
  command -v "$tool" >/dev/null || { echo "check-paused-jobs: $tool is missing" >&2; exit 2; }
done
# With hidepid, /proc shows only the caller's own processes, so "none" would prove nothing.
if [[ -d /proc/self ]] && (( EUID != 0 )); then
  mounts="$(grep -E ' /proc ' /proc/self/mountinfo)" ||
    { echo "check-paused-jobs: cannot tell whether /proc hides processes; run as root" >&2; exit 2; }
  if [[ "$mounts" =~ hidepid=(1|2|4|noaccess|invisible|ptraceable) ]]; then
    echo "check-paused-jobs: /proc hides other users' processes; run as root" >&2
    exit 2
  fi
fi

found=0
check() {
  local label="$1" pattern="$2" pids again rc pid user
  pids="$(pgrep -f -- "$pattern")"
  rc=$?
  (( rc <= 1 )) || { echo "check-paused-jobs: pgrep failed (rc=$rc)" >&2; exit 2; }
  for pid in $pids; do
    if ! user="$(ps -o user= -p "$pid" 2>/dev/null)"; then
      # Gone between the two reads, or ps itself failed: only a second look tells which.
      again="$(pgrep -f -- "$pattern")"
      rc=$?
      (( rc <= 1 )) || { echo "check-paused-jobs: pgrep failed (rc=$rc)" >&2; exit 2; }
      [[ $'\n'"$again"$'\n' == *$'\n'"$pid"$'\n'* ]] || continue
      user=unknown
    fi
    printf 'RUNNING pid=%s user=%s %s\n' "$pid" "$user" "$label"
    found=1
  done
}

check "nightly replay (INFER-565)" 'gate-chat-replay(\.ts|-nightly\.sh)'
check "nightly harvest (INFER-567)" 'harvest-(verdicts\.ts|nightly\.sh)'
check "weekly research sweep (INFER-566)" '(weekly-research-sweep\.(ts|sh)|research-sweep-weekly\.sh)'
check "deep-research run (child of the sweep, or started by hand)" '(deep-research-cli\.ts run|(^|[ /])cli\.ts deep-research)'
check "GPU lease holder or waiter (gpu run)" 'cli\.ts gpu run'

(( found == 0 )) && echo "OK: no paused-job process and no gpu run process is left"
exit "$found"
