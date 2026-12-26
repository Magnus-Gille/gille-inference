#!/usr/bin/env bash
#
# Nightly HARVEST: turn REAL delegation traffic into REAL capability evidence.
#
# For each recent (prompt, answer) pair in owner_request_log, a CALIBRATED local judge (gpt-oss-120b
# — response_format {json_object} makes it reliable + it grades every model incl. qwen-coder's own;
# see docs/harvest-judge-calibration-2026-07-06.md) grades whether the local model's answer
# accomplished the task, and the verdict lands in the capability ledger. This closes the loop
# the audit found open: the Claude->M5 mcp-ask channel records everything `unverified`, so real usage
# never moved routing. Everything is LOCAL (owner's own consented content, judged via the admitted
# gateway — nothing leaves the machine) and free (local compute). Since INFER-567 (ADR-010), judge
# calls route through the authenticated gateway (HARVEST_GATEWAY_URL + HARVEST_API_KEY_FILE) with
# X-Content-Capture: none / suppressed anti-recursion enforcement instead of calling llama-swap
# directly under `gpu run`.
#
# Track:  grep -E "=====|graded|ledger writes" /home/magnus/home-server-eval/data/harvest-trend.log
# Modes:
#   HARVEST_MODE=shadow (default): records intended verdicts as `unverified` (zero routing impact).
#   HARVEST_MODE=on              : writes live verdicts for non-excluded task types once calibrated.
#   After a HARVEST_JUDGE_POLICY bump, run once with --rejudge-existing via the admitted gateway
#   (scripts/harvest-verdicts.ts --mode "$MODE" --rejudge-existing --n "$N" --recent 24h) to
#   supersede stale-epoch rows before resuming the nightly cron.
# Suggested cron (after gate-chat-replay's 03:00; owner uncomments #PAUSED-INFER-563 once ready):
#   30 4 * * *  /home/magnus/harvest-nightly.sh
#
set -uo pipefail
export PATH=/usr/bin:/bin:/usr/local/bin
REPO="${HARVEST_REPO:-/home/magnus/home-server-eval}"
LOG="$REPO/data/harvest-trend.log"
MODE="${HARVEST_MODE:-shadow}"
JUDGE="${HARVEST_JUDGE:-gpt-oss-120b}"
N="${HARVEST_N:-40}"
LOCK_DIR="${HARVEST_LOCK_DIR:-$REPO/data/.harvest-nightly.lock}"
cd "$REPO" || exit 1
# Refuse overlapping runs or lingering harvest/lease-waiter descendants (INFER-563 / INFER-567).
if pgrep -f 'harvest-verdicts\.ts' >/dev/null 2>&1 || pgrep -f 'gpu run.*harvest' >/dev/null 2>&1; then
  echo "===== $(date -u +%Y-%m-%dT%H:%M:%SZ) SKIP: prior harvest-verdicts or lease-waiter process still running =====" >> "$LOG"
  exit 0
fi
# Refuse overlapping runs using kernel-released flock when available (immune to SIGKILL/OOM stale
# locks); fall back to LOCK_DIR with dead-PID reclamation where flock is absent.
if command -v flock >/dev/null 2>&1; then
  exec 9>"${LOCK_DIR}.flock"
  if ! flock -n 9; then
    echo "===== $(date -u +%Y-%m-%dT%H:%M:%SZ) SKIP: lock held (${LOCK_DIR}.flock) =====" >> "$LOG"
    exit 0
  fi
else
  if ! mkdir "$LOCK_DIR" 2>/dev/null; then
    _lock_pid="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
    if [ -n "$_lock_pid" ] && ! kill -0 "$_lock_pid" 2>/dev/null; then
      echo "===== $(date -u +%Y-%m-%dT%H:%M:%SZ) WARN: reclaiming stale lock ($LOCK_DIR, dead pid=$_lock_pid) =====" >> "$LOG"
      rm -rf "$LOCK_DIR"
    fi
    if ! mkdir "$LOCK_DIR" 2>/dev/null; then
      echo "===== $(date -u +%Y-%m-%dT%H:%M:%SZ) SKIP: lock held ($LOCK_DIR) =====" >> "$LOG"
      exit 0
    fi
  fi
  printf '%s\n' "$$" > "$LOCK_DIR/pid"
  trap 'rm -rf "$LOCK_DIR" 2>/dev/null || true' EXIT
fi
# Pull an explicit allow-list of harvest knobs from .env (no full-source eval; never LMSTUDIO_BASE_URL).
# Semantics (codex review of #218): PRESENCE wins over content — an ambient var that is
# set-but-empty still beats .env; an `.env` line with an empty RHS is exported as empty; one
# matching pair of surrounding dotenv quotes is stripped without eval.
# --- env-allowlist start ---
for _v in HARVEST_GATEWAY_URL HARVEST_API_KEY_FILE HARVEST_JUDGE_CONTEXT_CHARS HARVEST_JUDGE_CTX_WINDOW \
          HARVEST_JUDGE_MAX_TOKENS HARVEST_JUDGE_CHARS_PER_TOKEN HARVEST_CALL_TIMEOUT_MS \
          HOMESERVER_HARVEST_EXCLUDED_TASK_TYPES; do
  if declare -p "$_v" >/dev/null 2>&1; then
    # presence test compatible with bash 3.2 (macOS) — [[ -v ]] needs 4.2+
    export "$_v=${!_v}"
    continue
  fi
  _line="$(grep -E "^${_v}=" "$REPO/.env" 2>/dev/null | head -1)"
  if [ -n "$_line" ]; then
    _val="${_line#*=}"
    case "$_val" in
      '"'*'"') _val="${_val#\"}"; _val="${_val%\"}" ;;
      "'"*"'") _val="${_val#\'}"; _val="${_val%\'}" ;;
    esac
    export "$_v=$_val"
  fi
done
# --- env-allowlist end ---
{
  echo "===== $(date -u +%Y-%m-%dT%H:%M:%SZ) mode=$MODE judge=$JUDGE n=$N recent=24h ====="
  "$REPO/node_modules/.bin/tsx" scripts/harvest-verdicts.ts --mode "$MODE" --judge-model "$JUDGE" --n "$N" --recent 24h \
    2>&1 | grep -vE "punycode|trace-deprecation"
  if [ -f "$HOME/.heimdall-push.env" ]; then
    # Best-effort status panel on /services/m5-inference: shows GO / HARVEST_MORE / HOLD and the
    # counts behind it. Plain HTTP after the admitted harvest; never affects harvest success.
    set -a
    . "$HOME/.heimdall-push.env"
    set +a
    "$REPO/node_modules/.bin/tsx" scripts/post-harvest-decision-panel.ts --db data/eval.db --harvest-log "$LOG" \
      2>&1 | grep -vE "punycode|trace-deprecation" || true
  else
    echo "[harvest-panel] ~/.heimdall-push.env missing — skipping Heimdall push"
  fi
  echo
} >> "$LOG" 2>&1
