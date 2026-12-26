#!/usr/bin/env bash
#
# Nightly offloadability trend over REAL chat/ask traffic, via scripts/gate-chat-replay.ts.
# READ-ONLY on the DB, no ledger writes, no frontier spend. Runbook:
# docs/nightly-offloadability-runbook.md.
#
# Since INFER-565 (ADR-010) the secondary model is called through the authenticated, admitted
# gateway with X-Content-Capture: none. The job takes no GPU lease and never calls llama-swap.
#
# Required settings, in the environment or in $REPO/.env (which the script reads itself):
#   REPLAY_GATEWAY_URL                   the gateway listener, ending in /v1
#   REPLAY_API_KEY_FILE                  mode-0600 file holding an owner inference key
#   HOMESERVER_DISAGREEMENT_GATE_MODEL   the secondary model; keep it equal to earlier trend rows
#
# When the replay added a trend row, the trend is pushed to Heimdall (best-effort; it never fails
# the replay). Without a new row nothing is pushed, so the panel goes stale instead of looking fresh.
#
# Track:  grep -E "=====|fire-rate" /home/magnus/home-server-eval/data/gate-chat-replay-trend.log
# Cron (the owner removes #PAUSED-INFER-563 once the runbook's restart steps are done):
#   0 3 * * *  /home/magnus/gate-chat-replay-nightly.sh
#
set -uo pipefail
export PATH=/usr/bin:/bin:/usr/local/bin
REPO="${REPLAY_REPO:-/home/magnus/home-server-eval}"
LOG="$REPO/data/gate-chat-replay-trend.log"
TREND="$REPO/data/gate-chat-replay-trend.jsonl"
LOCK="$REPO/data/.gate-chat-replay.flock"
N="${REPLAY_N:-60}"
cd "$REPO" || exit 1

skip() {
  echo "===== $(date -u +%Y-%m-%dT%H:%M:%SZ) SKIP: $1 =====" >> "$LOG"
  exit 0
}

# A replay or a lease waiter left by the pre-INFER-565 wrapper can outlive that wrapper and still
# reach llama-swap (INFER-563), so its presence blocks a new run.
if pgrep -f 'gate-chat-replay\.ts' >/dev/null 2>&1 || pgrep -f 'gpu run.*gate-chat-replay' >/dev/null 2>&1; then
  skip "a prior replay or lease-waiter process is still running"
fi
# The kernel drops this lock only when every process that inherited fd 9 has exited, so it also
# covers children that outlive the wrapper.
exec 9>"$LOCK" || exit 1
flock -n 9 || skip "lock held ($LOCK)"

trend_rows() { if [ -f "$TREND" ]; then wc -l < "$TREND"; else echo 0; fi; }

{
  echo "===== $(date -u +%Y-%m-%dT%H:%M:%SZ) ====="
  rows_before="$(trend_rows)"
  "$REPO/node_modules/.bin/tsx" scripts/gate-chat-replay.ts --n "$N" --recent 24h --trend-jsonl "$TREND" \
    2>&1 | grep -vE "punycode|trace-deprecation"
  rc="${PIPESTATUS[0]}"
  [ "$rc" -eq 0 ] || echo "[replay] FAILED or stopped early (exit $rc)"
  if [ "$(trend_rows)" -le "$rows_before" ]; then
    echo "[post-panel] no new trend row — skipping Heimdall push"
  elif [ -f "$HOME/.heimdall-push.env" ]; then
    set -a
    . "$HOME/.heimdall-push.env"
    set +a
    "$REPO/node_modules/.bin/tsx" scripts/post-offloadability-panel.ts --trend-jsonl "$TREND" \
      2>&1 | grep -vE "punycode|trace-deprecation" || true
  else
    echo "[post-panel] ~/.heimdall-push.env missing — skipping Heimdall push"
  fi
  echo
} >> "$LOG" 2>&1
exit "$rc"
