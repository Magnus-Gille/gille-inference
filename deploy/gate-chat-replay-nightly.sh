#!/usr/bin/env bash
#
# Nightly offloadability trend over REAL chat/ask traffic, via scripts/gate-chat-replay.ts.
# READ-ONLY on the DB, no ledger writes, no frontier spend. Runbook:
# docs/nightly-offloadability-runbook.md.
#
# Since INFER-565 (ADR-010) the secondary model is called through the authenticated, admitted
# gateway with X-Content-Capture: none. The job takes no GPU lease and never calls llama-swap.
#
# On the isolated M5 it runs as deploy/systemd/gille-gate-chat-replay.service: the owner account can
# neither read the live database nor write $REPO/data there, so a crontab entry of the owner fails.
#
# Required settings, in the environment (the unit reads /etc/gille-inference/gateway/replay.env):
#   REPLAY_GATEWAY_URL                   the gateway listener, ending in /v1
#   REPLAY_API_KEY_FILE                  mode-0600 file holding an owner inference key
#   HOMESERVER_DISAGREEMENT_GATE_MODEL   the secondary model; keep it equal to earlier trend rows
#
# When the replay added a trend row, the trend is pushed to Heimdall (best-effort; it never fails
# the replay). Without a new row nothing is pushed, so the panel goes stale instead of looking fresh.
#
# Heimdall settings (optional): HEIMDALL_PANELS_URL and HEIMDALL_FLEET_TOKEN in the same place, or
# in ~/.heimdall-push.env.
#
set -uo pipefail
export PATH=/usr/bin:/bin:/usr/local/bin
REPO="${REPLAY_REPO:-/home/magnus/home-server-eval}"
LOG="$REPO/data/gate-chat-replay-trend.log"
TREND="$REPO/data/gate-chat-replay-trend.jsonl"
LOCK="$REPO/data/.gate-chat-replay.flock"
N="${REPLAY_N:-60}"
# REPLAY_SMOKE=1 proves the path with two requests; it adds no trend row and pushes nothing.
SMOKE="${REPLAY_SMOKE:-}"
if [ -n "$SMOKE" ]; then
  TREND="$REPO/data/gate-chat-replay-smoke.jsonl"
  N=2
fi
cd "$REPO" || exit 1

skip() {
  echo "===== $(date -u +%Y-%m-%dT%H:%M:%SZ) SKIP: $1 =====" >> "$LOG"
  exit 0
}

# A replay or a lease waiter left by the pre-INFER-565 wrapper can outlive that wrapper and still
# reach llama-swap (INFER-563), so its presence blocks a new run.
for pattern in 'gate-chat-replay\.ts' 'gpu run.*gate-chat-replay'; do
  pgrep -f "$pattern" >/dev/null 2>&1
  case $? in
    0) skip "a prior replay or lease-waiter process is still running" ;;
    1) ;; # no match
    *) echo "gate-chat-replay: pgrep failed, cannot rule out an old replay" >&2; exit 1 ;;
  esac
done
# The kernel drops this lock only when every process that inherited fd 9 has exited, so it also
# covers children that outlive the wrapper.
if ! { exec 9>"$LOCK"; } 2>/dev/null; then
  echo "gate-chat-replay: cannot write $LOCK; on the isolated M5 start gille-gate-chat-replay.service instead" >&2
  exit 1
fi
flock -n -E 75 9
case $? in
  0) ;;
  75) skip "lock held ($LOCK)" ;;
  *) echo "gate-chat-replay: flock failed on $LOCK" >&2; exit 1 ;;
esac

trend_rows() { if [ -f "$TREND" ]; then wc -l < "$TREND"; else echo 0; fi; }

{
  echo "===== $(date -u +%Y-%m-%dT%H:%M:%SZ)${SMOKE:+ SMOKE} ====="
  rows_before="$(trend_rows)"
  "$REPO/node_modules/.bin/tsx" scripts/gate-chat-replay.ts --n "$N" --recent 24h --trend-jsonl "$TREND" \
    2>&1 | grep -vE "punycode|trace-deprecation"
  rc="${PIPESTATUS[0]}"
  [ "$rc" -eq 0 ] || echo "[replay] FAILED or stopped early (exit $rc)"
  if [ -n "$SMOKE" ]; then
    echo "[post-panel] smoke run — not pushed to Heimdall"
  elif [ "$(trend_rows)" -le "$rows_before" ]; then
    echo "[post-panel] no new trend row — skipping Heimdall push"
  elif [ -n "${HEIMDALL_PANELS_URL:-}" ] || [ -f "$HOME/.heimdall-push.env" ]; then
    if [ -z "${HEIMDALL_PANELS_URL:-}" ]; then
      set -a
      . "$HOME/.heimdall-push.env"
      set +a
    fi
    "$REPO/node_modules/.bin/tsx" scripts/post-offloadability-panel.ts --trend-jsonl "$TREND" \
      2>&1 | grep -vE "punycode|trace-deprecation" || true
  else
    echo "[post-panel] no Heimdall settings — skipping Heimdall push"
  fi
  echo
} >> "$LOG" 2>&1
exit "$rc"
