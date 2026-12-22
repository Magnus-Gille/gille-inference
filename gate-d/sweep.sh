#!/usr/bin/env bash
# Gate D sweep — run ARMS × TASKS × SEEDS through run.sh, sequentially. Resumable + corruption-safe.
#
# Usage (same env as run.sh — GW/GW_KEY required; the box 401s on a dummy key):
#   export GW=https://inference.example.com/v1 GW_KEY=<real-key> MODEL=qwen3-coder-next-80b
#   ARMS="aider pi" SEEDS=1 CAP_S=360 bash gate-d/sweep.sh
#
# Knobs: ARMS (default "aider pi"), SEEDS (default 1), CAP_S (per-run wall cap, default 600),
# GATE_D_OUT (default data/gate-d-results.jsonl).
# Holdouts are excluded by default; set GATE_D_INCLUDE_HOLDOUT=1 explicitly to select r2.
# GATE_D_TASKS_ROOT=<dir> sweeps an external corpus (INFER-521, see run.sh); the manifest is pinned
# for the whole sweep, and resume and the summary also key on each task's manifest digest, so rows
# for a re-generated task never count toward the new one.
#
# RESUMABLE: counts existing rows per (arm,model,task) in the output JSONL and runs only the
# shortfall — safe to re-launch after an interruption; already-done triples are skipped. Rows whose
# R3-io gate could not run (exitClass R3-io-error, a runner failure) stay in the JSONL as
# diagnostics but count neither as a done seed nor in the summary, so a repaired sweep completes.
#
# SEQUENTIAL, NEVER PARALLEL: the box GPU is serial (admission maxParallel=1); concurrent arms
# would contend and 503. NEVER kill a run mid-stream — see CORRUPTION SAFETY below.
#
# CORRUPTION SAFETY: an abrupt mid-stream disconnect (a gtimeout-kill at CAP_S, or a manual kill)
# can put this box's qwen3-coder-next-80b into a persistent degenerate "?????" state that poisons
# every later request (documented in docs/gate-d-execution-findings-2026-06-24.md). Clean
# completions do NOT corrupt it. So after any run that ends in `arm-error` (the timeout/kill class),
# this script resets the model — a `mellum` request swaps the 80b out, then a fresh request warms
# it — guaranteeing the next task starts on a clean model and bounding any window where a live user
# could hit the degenerate model.
set -u
set -o pipefail
unset CDPATH   # a relative CDPATH makes `cd` print, corrupting $(cd ... && pwd)
ROOT="$(cd "$(dirname "$0")" && pwd -P)"
REPO_ROOT="$(cd "$ROOT/.." && pwd -P)"
cd "$REPO_ROOT" || exit 3
CORPUS_TOOL="$ROOT/gate_d_corpus.py"
EXTERNAL=0; TASKS_DIR=""; MANIFEST_SHA=""; TASK_REVISIONS="{}"
# The corpus tool, aimed at the external root and pinned to one manifest digest when there is one.
# A plain function rather than an argument array: an empty "${arr[@]}" is an unbound-variable error
# under `set -u` in bash < 4.4, which is still macOS's /bin/bash.
gd_corpus(){
  if [ "$EXTERNAL" != 1 ]; then python3 "$CORPUS_TOOL" "$@"
  elif [ -n "$MANIFEST_SHA" ]; then python3 "$CORPUS_TOOL" "$@" --tasks-root "$TASKS_DIR" --expect-manifest-sha "$MANIFEST_SHA"
  else python3 "$CORPUS_TOOL" "$@" --tasks-root "$TASKS_DIR"; fi
}
if [ -n "${GATE_D_TASKS_ROOT+set}" ]; then
  TASKS_DIR="$(python3 "$CORPUS_TOOL" root --tasks-root "$GATE_D_TASKS_ROOT")" || exit 3
  EXTERNAL=1; GATE_D_TASKS_ROOT="$TASKS_DIR"; export GATE_D_TASKS_ROOT
  # Pinned before enumeration, so every task this sweep lists comes from these manifest bytes.
  MANIFEST_SHA="$(gd_corpus manifest-sha256)" || exit 3
fi
if [ "${1:-}" = "--list-tasks" ]; then gd_corpus tasks; exit $?; fi
CORPUS_REVISION="$(gd_corpus revision)" || exit 3
TASKS="$(gd_corpus tasks)" || { rc=$?; [ "$rc" = 9 ] || rc=3; exit "$rc"; }  # 9: a task failed its digest check
if [ "$EXTERNAL" = 1 ]; then
  GATE_D_EXPECT_MANIFEST_SHA="$MANIFEST_SHA"; export GATE_D_EXPECT_MANIFEST_SHA
  # id -> [digest, holdout, sealedInRoot]: the same task bytes can be validation in one manifest
  # and sealed in another, so a validation row must never count as (or toward) a sealed result; and
  # a row whose arm could read sealed siblings (an owner-accepted unisolated run) never pools with
  # rows from a root that held none (Codex review, INFER-521).
  TASK_REVISIONS="$(gd_corpus describe | python3 -c 'import json,sys
d=json.load(sys.stdin);print(json.dumps({t:[v,d["taskHoldout"][t],d["sealedInRoot"]>0] for t,v in d["taskRevisions"].items()}))')" || exit 3
else
  unset GATE_D_EXPECT_MANIFEST_SHA
fi
: "${GW:=https://inference.example.com/v1}"
: "${GW_KEY:?set GW_KEY to a real gateway token (mint via bin/invite)}"
: "${MODEL:=qwen3-coder-next-80b}"
export GW GW_KEY MODEL
ARMS="${ARMS:-aider pi}"
SEEDS="${SEEDS:-1}"
export CAP_S="${CAP_S:-600}"
OUT="${GATE_D_OUT:-$REPO_ROOT/data/gate-d-results.jsonl}"; mkdir -p "$(dirname "$OUT")"
export GATE_D_OUT="$OUT"
LOG="${GATE_D_LOG:-$REPO_ROOT/data/gate-d-sweep.log}"
# Prompt variant (INFER-519): resolve once, refuse non-pi arms up front, and pin the digest so every
# run.sh invocation in this sweep fails closed if the committed prompt changes mid-sweep. Resume
# counts and the summary key on (arm, model, task, promptVariant, promptSha256); legacy rows
# without those fields count as the baseline ("none", no digest).
. "$ROOT/prompt-identity.sh"
if [ -n "${GATE_D_PI_APPEND_SYSTEM:-}" ]; then
  for arm in $ARMS; do
    [ "$arm" = "pi" ] || { echo "error: GATE_D_PI_APPEND_SYSTEM is supported for the pi arm only (ARMS=\"$ARMS\")" >&2; exit 3; }
  done
fi
resolve_prompt_variant "$REPO_ROOT" || exit 3
if [ -n "$PROMPT_SHA" ]; then export GATE_D_EXPECT_PROMPT_SHA="$PROMPT_SHA"; else unset GATE_D_EXPECT_PROMPT_SHA; fi

count_rows() {
  [ -f "$OUT" ] || { echo 0; return; }
  GD_A="$1" GD_M="$2" GD_T="$3" GD_R="$CORPUS_REVISION" GD_OUT="$OUT" GD_TR="$TASK_REVISIONS" \
    GD_V="$PROMPT_VARIANT" GD_S="$PROMPT_SHA" python3 -c "import json,os
a=os.environ['GD_A'];m=os.environ['GD_M'];t=os.environ['GD_T'];rev=os.environ['GD_R'];n=0
digest=json.loads(os.environ['GD_TR']).get(t)
want=(os.environ['GD_V'], os.environ['GD_S'] or None)
for l in open(os.environ['GD_OUT']):
    try: r=json.loads(l)
    except: continue
    if not isinstance(r,dict): continue
    rowrev=r.get('corpusRevision','gate-d-r1')
    variant=(r.get('promptVariant','none'), r.get('promptSha256'))
    if digest is not None and [r.get('taskRevision'),r.get('holdout'),r.get('sealedInRoot')]!=digest: continue
    if r.get('exitClass') in ('R3-io-error','grade-error','arm-infra-error'): continue  # runner/infra failure: a diagnostic row, not a seed
    if rowrev==rev and r.get('arm')==a and r.get('model')==m and r.get('task')==t and variant==want: n+=1
print(n)"
}
last_exit() { [ -f "$OUT" ] && tail -1 "$OUT" | python3 -c "import json,sys
try: print(json.load(sys.stdin).get('exitClass',''))
except: print('')" 2>/dev/null || echo ""; }
reset_model() {
  echo "    [reset] swap out + warm fresh 80b ($(date +%T))" | tee -a "$LOG"
  local warm_payload
  warm_payload="$(python3 -I -c 'import json,sys; print(json.dumps({"model":sys.argv[1],"messages":[{"role":"user","content":"reply ok"}],"max_tokens":5}))' "$MODEL")" || return 0
  # Never put GW_KEY in curl argv (/proc/*/cmdline is readable by other local users, INFER-619).
  curl -s -m 60  -H @<(printf 'Authorization: Bearer %s\n' "$GW_KEY") -H "Content-Type: application/json" "$GW/chat/completions" \
    -d '{"model":"mellum","messages":[{"role":"user","content":"hi"}],"max_tokens":3}' >/dev/null 2>&1 || true
  curl -s -m 120 -H @<(printf 'Authorization: Bearer %s\n' "$GW_KEY") -H "Content-Type: application/json" "$GW/chat/completions" \
    -d "$warm_payload" >/dev/null 2>&1 || true
}

MAX_CONSEC_INFRA="${GATE_D_MAX_CONSECUTIVE_INFRA:-3}"
CONSEC_INFRA=0
echo "=== SWEEP start $(date) | corpus=$CORPUS_REVISION arms=[$ARMS] seeds=$SEEDS cap=${CAP_S}s model=$MODEL ===" | tee -a "$LOG"
for arm in $ARMS; do
  for t in $TASKS; do
    have=$(count_rows "$arm" "$MODEL" "$t"); need=$(( SEEDS - have ))
    if [ "$need" -le 0 ]; then echo "[skip] $arm/$MODEL/$t (have $have ≥ $SEEDS)" | tee -a "$LOG"; continue; fi
    for i in $(seq 1 "$need"); do
      echo "[run ] $arm/$MODEL/$t (seed $((have+i))/$SEEDS) $(date +%T)" | tee -a "$LOG"
      bash "$ROOT/run.sh" "$arm" "$t" 2>&1 | tee -a "$LOG"
      rc="${PIPESTATUS[0]}"
      # A failed runner wrote no row for this invocation, so the last row belongs to an earlier run:
      # stop before consulting it rather than acting on stale state.
      if [ "$rc" -ne 0 ]; then echo "=== SWEEP aborted: run.sh exited $rc on $arm/$MODEL/$t ===" | tee -a "$LOG"; exit "$rc"; fi
      # Runner-failure rows (R3-io-error, grade-error) can hide an arm-error (the grader failure wins
      # in the row), so reset then too. Consecutive arm-infra-error rows abort after the cap so a
      # persistent 401/402/5xx does not spin over the whole corpus.
      le="$(last_exit)"
      if [ "$le" = "arm-infra-error" ]; then
        CONSEC_INFRA=$((CONSEC_INFRA + 1))
        if [ "$CONSEC_INFRA" -ge "$MAX_CONSEC_INFRA" ]; then
          echo "=== SWEEP aborted: $CONSEC_INFRA consecutive arm-infra-error rows (last: $arm/$MODEL/$t) ===" | tee -a "$LOG"
          exit 4
        fi
        reset_model
      else
        CONSEC_INFRA=0
        case "$le" in arm-error|R3-io-error|grade-error) reset_model;; esac
      fi
    done
  done
done
echo "=== SWEEP done $(date) ===" | tee -a "$LOG"
GD_R="$CORPUS_REVISION" GD_TASKS="$TASKS" GD_OUT="$OUT" GD_TR="$TASK_REVISIONS" python3 -c "import json,collections,os
rev=os.environ['GD_R']; allowed=set(os.environ['GD_TASKS'].split()); digests=json.loads(os.environ['GD_TR'])
c=collections.Counter(); p=collections.Counter()
for l in open(os.environ['GD_OUT']):
    try: r=json.loads(l)
    except: continue
    if r.get('corpusRevision','gate-d-r1') != rev or r.get('task') not in allowed: continue
    if r.get('task') in digests and [r.get('taskRevision'),r.get('holdout'),r.get('sealedInRoot')] != digests[r.get('task')]: continue
    if r.get('exitClass') in ('R3-io-error', 'grade-error', 'arm-infra-error'): continue
    digest=r.get('promptSha256') or ''
    k=(r.get('arm') or '',r.get('model') or '',r.get('promptVariant','none') or 'none',digest)
    c[k]+=1; p[k]+= 1 if r.get('pass') else 0
for k in sorted(c):
    arm,model,variant,digest=k
    label=variant if not digest else f'{variant}@{digest.split(\":\")[-1][:12]}'
    print(f'{rev} {arm}/{model} [prompt={label}]: {p[k]}/{c[k]} pass')" | tee -a "$LOG"
