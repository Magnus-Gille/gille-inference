#!/usr/bin/env bash
# Originally imported from Code Battle (CBATTLE-14). Gate D maintains this verifier here.
# Grader-derived verification metric (CBATTLE-14 §3, DECISIONS.md D7).
# Usage: at-stop.sh <TASKDIR> <WORKDIR>   (run BEFORE check.sh, which stages the hidden oracle)
#
# Re-runs the checks the agent itself had available, on the workspace as the agent left it:
# `tsc --noEmit -p tsconfig.json` and, when the task ships visible tests, `tsx --test test/*.test.ts`
# (the seed's `npm test`). Prints one content-blind JSON object:
#   {"atStopTypecheck":"passed|failed","atStopVisibleTests":"passed|failed|none",
#    "detectableFailureAtStop":true|false}
# detectableFailureAtStop = the run ended while a check available to the agent was red. Combined with
# check.sh's verdict it separates "never noticed" from "task/test gap" (green checks, hidden oracle red).
#
# Trust boundary (Codex review on PR #14): the workspace is candidate-controlled, so this script never
# runs its package.json scripts or its node_modules. It calls fixed toolchain binaries
# (AT_STOP_TOOLCHAIN, default: where WORKDIR/node_modules points) on a scratch copy of WORKDIR, so the
# checks cannot change the workspace check.sh grades next. The visible tests still execute candidate
# code, as any test run must: callers that hold secrets (the Harbor verifier) run this script as an
# unprivileged user that cannot read the hidden oracle. Exits 0 with the JSON; 2 on bad inputs; 3 with
# no output when a check hit AT_STOP_CAP_S (unmeasured, not red).
set -u
TASKDIR="${1:?usage: at-stop.sh <TASKDIR> <WORKDIR>}"
WORK="${2:?usage: at-stop.sh <TASKDIR> <WORKDIR>}"
[ -f "$TASKDIR/meta.json" ] && [ -d "$WORK" ] || { echo "at-stop: bad arguments" >&2; exit 2; }
TC="${AT_STOP_TOOLCHAIN:-$(readlink -f "$WORK/node_modules" 2>/dev/null || true)}"
[ -n "$TC" ] && [ -x "$TC/.bin/tsc" ] && [ -x "$TC/.bin/tsx" ] \
  || { echo "at-stop: no toolchain with tsc and tsx (set AT_STOP_TOOLCHAIN)" >&2; exit 2; }
VISIBLE="$(python3 -c "import json,sys;print(1 if json.load(open(sys.argv[1])).get('visibleTests') else 0)" "$TASKDIR/meta.json")" \
  || { echo "at-stop: unreadable meta.json" >&2; exit 2; }
CAP="${AT_STOP_CAP_S-120}"
[[ "$CAP" =~ ^[0-9]+$ ]] && [ "$((10#$CAP))" -gt 0 ] \
  || { echo "at-stop: AT_STOP_CAP_S must be a positive whole number of seconds" >&2; exit 2; }
CAP="$((10#$CAP))"
# AT_STOP_DEADLINE (whole seconds on the system-wide CLOCK_MONOTONIC, read with Python's
# time.clock_gettime, set by the runners) is when the caller's outer wall expires; a wall-clock step
# cannot move it (Codex review of #552). Why not time.monotonic(): on macOS Python 3.9 its origin is
# per process, so a fresh interpreter here would not see the time the runner already spent (Codex
# round 15 on #552). Set but empty is refused (exit 2): a runner whose clock read failed must not
# fall back to the full per-check cap; only an unset variable means standalone use. Each
# check gets min(CAP, time left - 10 s), so its own timeout process group (which the outer kill cannot
# reach) ends, kill grace included, before that wall, however long the copy below took (Codex review
# of #552). Why not have the runners supervise the inner groups: they never learn those group ids.
DEADLINE=""
if [ -n "${AT_STOP_DEADLINE+set}" ]; then
  DEADLINE="$AT_STOP_DEADLINE"
  [[ "$DEADLINE" =~ ^[0-9]+$ ]] || { echo "at-stop: AT_STOP_DEADLINE must be whole monotonic seconds" >&2; exit 2; }
fi
budget(){ # the cap for the next check; 0 when no time is left
  local left
  [ -n "$DEADLINE" ] || { echo "$CAP"; return; }
  local mono
  # -I: the working directory is the candidate's copy, so nothing may be imported from it.
  mono="$(python3 -I -c 'import time; print(int(time.clock_gettime(time.CLOCK_MONOTONIC)))')" || { echo 0; return; }
  [[ "$mono" =~ ^[0-9]+$ ]] || { echo 0; return; }
  left=$(( 10#$DEADLINE - mono - 10 ))
  if [ "$left" -lt 0 ]; then echo 0; elif [ "$left" -lt "$CAP" ]; then echo "$left"; else echo "$CAP"; fi
}
TIMEOUT_BIN="$(command -v timeout || command -v gtimeout || true)"
# Without timeout/gtimeout no per-check budget can be enforced, so nothing is measured (exit 3, no
# output) rather than a check that overran its budget being recorded (Codex review of #552). Why not a
# bash sleep-and-kill supervisor: background jobs share this script's process group, and reliably
# killing a check's descendants needs job control that differs between Linux and macOS bash.
[ -n "$TIMEOUT_BIN" ] || { echo "at-stop: no timeout or gtimeout binary; checks not measured" >&2; exit 3; }
run_capped(){ "$TIMEOUT_BIN" -k 5 "$EFF" "$@"; }
SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/at-stop.XXXXXX")" || { echo "at-stop: mktemp failed" >&2; exit 2; }
trap 'rm -rf "$SCRATCH"' EXIT
COPY="$SCRATCH/work"
mkdir "$COPY"
# Copy everything but node_modules (dotfiles included), then give the copy the trusted toolchain.
( cd "$WORK" && find . -mindepth 1 -maxdepth 1 ! -name node_modules -exec cp -R {} "$COPY/" \; ) 2>/dev/null
ln -s "$TC" "$COPY/node_modules"
# A check that hits the cap (timeout: 124, or 137 after its KILL) was not measured: it is neither
# green nor red. Exit 3 with no output so callers record "unmeasured" (ported from INFER-521).
# The status alone is not proof: candidate code can exit 124 itself or SIGKILL its runner (137), so a
# check counts as capped only if it also ran for at least CAP seconds (Codex review on #15).
now(){ printf '%s' "${EPOCHREALTIME:-$(date +%s)}"; }
capped(){ # <status> <start>
  { [ "$1" -eq 124 ] || [ "$1" -eq 137 ]; } || return 1
  awk -v s="$2" -v e="$(now)" -v c="$EFF" 'BEGIN { exit !(e - s >= c) }'
}
tc="failed"
EFF="$(budget)"
[ "$EFF" -gt 0 ] || { echo "at-stop: no time left before the caller's deadline" >&2; exit 3; }
t0="$(now)"
( cd "$COPY" && run_capped "$TC/.bin/tsc" --noEmit -p tsconfig.json ) >/dev/null 2>&1
rc=$?; capped "$rc" "$t0" && { echo "at-stop: typecheck hit the ${EFF}s cap" >&2; exit 3; }
[ "$rc" -eq 0 ] && tc="passed"
vt="none"
if [ "$VISIBLE" = 1 ]; then
  vt="failed"
  EFF="$(budget)"
  [ "$EFF" -gt 0 ] || { echo "at-stop: no time left before the caller's deadline" >&2; exit 3; }
  t0="$(now)"
  ( cd "$COPY" && shopt -s nullglob && files=(test/*.test.ts) && [ "${#files[@]}" -gt 0 ] \
      && run_capped "$TC/.bin/tsx" --test "${files[@]}" ) >/dev/null 2>&1
  rc=$?; capped "$rc" "$t0" && { echo "at-stop: visible tests hit the ${EFF}s cap" >&2; exit 3; }
  [ "$rc" -eq 0 ] && vt="passed"
fi
det=false
{ [ "$tc" = failed ] || [ "$vt" = failed ]; } && det=true
printf '{"atStopTypecheck":"%s","atStopVisibleTests":"%s","detectableFailureAtStop":%s}\n' "$tc" "$vt" "$det"
