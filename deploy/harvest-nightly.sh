#!/usr/bin/env bash
#
# Nightly harvest: turns real delegation traffic into capability evidence, via
# scripts/harvest-verdicts.ts. Runbook: docs/nightly-harvest-runbook.md.
#
# A calibrated local judge (docs/harvest-judge-calibration-2026-07-06.md) grades recent answers from
# owner_request_log, and the verdicts land in the capability ledger. Everything stays on this machine.
# The judge is called through the authenticated, admitted gateway with X-Content-Capture: none
# (INFER-567 / ADR-010). The job takes no GPU lease and never calls llama-swap.
#
# On the isolated M5 it runs as deploy/systemd/gille-harvest.service: the owner account can neither
# read the live database nor write $REPO/data there, so a crontab entry of the owner fails.
#
# Required settings, in the environment (the unit reads /etc/gille-inference/gateway/harvest.env):
#   HARVEST_GATEWAY_URL    the gateway listener, ending in /v1
#   HARVEST_API_KEY_FILE   mode-0600 file holding an owner inference key for the judge model only
#
# Modes:
#   HARVEST_MODE=shadow (default): records intended verdicts as `unverified` (no routing impact).
#   HARVEST_MODE=on              : writes live verdicts; a separate owner decision.
#   HARVEST_REJUDGE=1            : also regrades verdicts from an older HARVEST_JUDGE_POLICY.
#   HARVEST_SMOKE=1              : judges two rows, writes no ledger row and pushes nothing.
#
# Heimdall settings (optional): HEIMDALL_PANELS_URL and HEIMDALL_FLEET_TOKEN in the same place. The
# push is best-effort. A run without a summary pushes nothing, so the panel goes stale instead of
# repeating the run before.
#
set -uo pipefail
export PATH=/usr/bin:/bin:/usr/local/bin
REPO="${HARVEST_REPO:-/home/magnus/home-server-eval}"
LOG="$REPO/data/harvest-trend.log"
LOCK="$REPO/data/.harvest-nightly.flock"
MODE="${HARVEST_MODE:-shadow}"
JUDGE="${HARVEST_JUDGE:-gpt-oss-120b}"
N="${HARVEST_N:-40}"
SMOKE=""
if [ "${HARVEST_SMOKE:-0}" = 1 ]; then
  SMOKE=1
  N=2
fi
REJUDGE=""
[ "${HARVEST_REJUDGE:-0}" != 1 ] || REJUDGE=1
cd "$REPO" || exit 1

# Not a "=====" line: a run may be writing its own block, and the panel splits the log at those.
skip() {
  echo "[harvest] $(date -u +%Y-%m-%dT%H:%M:%SZ) SKIP: $1" >> "$LOG"
  exit 0
}

# The kernel drops this lock only when every process that inherited fd 9 has exited, so it also
# covers children that outlive the wrapper.
if ! { exec 9>"$LOCK"; } 2>/dev/null; then
  echo "harvest: cannot write $LOCK; on the isolated M5 start gille-harvest.service instead" >&2
  exit 1
fi
flock -n -E 75 9
case $? in
  0) ;;
  75) skip "lock held ($LOCK)" ;;
  *) echo "harvest: flock failed on $LOCK" >&2; exit 1 ;;
esac

# A harvest or a lease waiter left by the old wrapper can outlive that wrapper and still reach
# llama-swap (INFER-563), so its presence blocks a new run.
for pattern in 'harvest-verdicts\.ts' 'gpu run.*harvest'; do
  pgrep -f "$pattern" >/dev/null 2>&1
  case $? in
    0) skip "a prior harvest or lease-waiter process is still running" ;;
    1) ;; # no match
    *) echo "harvest: pgrep failed, cannot rule out an old harvest" >&2; exit 1 ;;
  esac
done

summaries() { grep -c '^sampled / graded ' "$LOG" 2>/dev/null || true; }

{
  # post-harvest-decision-panel.ts parses this line; with SMOKE in it, it is not taken for a real run.
  echo "===== $(date -u +%Y-%m-%dT%H:%M:%SZ)${SMOKE:+ SMOKE} mode=$MODE judge=$JUDGE n=$N recent=24h ====="
  before="$(summaries)"
  "$REPO/node_modules/.bin/tsx" scripts/harvest-verdicts.ts --mode "$MODE" --judge-model "$JUDGE" --n "$N" --recent 24h \
    ${REJUDGE:+--rejudge-existing} ${SMOKE:+--dry-run} 2>&1 | grep -vE "punycode|trace-deprecation"
  rc="${PIPESTATUS[0]}"
  [ "$rc" -eq 0 ] || echo "[harvest] FAILED or stopped early (exit $rc)"
  if [ -n "$SMOKE" ]; then
    echo "[harvest-panel] smoke run — not pushed to Heimdall"
  elif [ "$(summaries)" -le "$before" ]; then
    echo "[harvest-panel] no summary from this run — skipping Heimdall push"
  elif [ -n "${HEIMDALL_PANELS_URL:-}" ]; then
    "$REPO/node_modules/.bin/tsx" scripts/post-harvest-decision-panel.ts --db data/eval.db --harvest-log "$LOG" \
      2>&1 | grep -vE "punycode|trace-deprecation" || true
  else
    echo "[harvest-panel] no Heimdall settings — skipping Heimdall push"
  fi
  echo
} >> "$LOG" 2>&1
exit "$rc"
