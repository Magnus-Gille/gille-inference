#!/usr/bin/env bash
# harness-session.sh — run a long, multi-turn pi agent session against any gateway model.
#
# Gate D (gate-d/run.sh) drives harnesses on small graded fixtures; code_loop runs a bounded pi leaf
# inside the M5 cage with one configured model. This script is the operator's open-ended path: one
# pi session, any served model (for example qwen4-35b-a3b), a fresh workspace, and follow-up turns.
#
# Usage:
#   harness-session.sh start [--model ID] [--name NAME] [--cap-s N] [--context N] [--max-tokens N]
#                            (--prompt TEXT | --prompt-file FILE)
#   harness-session.sh continue <session-dir> [--cap-s N] (--prompt TEXT | --prompt-file FILE)
#   harness-session.sh show <session-dir>
#
# Environment:
#   GW_KEY                 a real gateway key (required for start/continue; never written to disk).
#                          Prefer a short-lived restricted key: the agent's bash tool can read it.
#   GW                     gateway /v1 base, e.g. https://inference.example.com/v1 (required)
#   HARNESS_SESSION_ROOT   where sessions live (default ~/harness-sessions); must be outside this
#                          checkout so pi cannot discover the repository by walking up.
#   PI_BIN                 pi executable (default: `pi` on PATH)
#
# Thinking follows the served model's default (qwen4-35b-a3b thinks unless told otherwise).
#
# Session layout (<root>/<utc-stamp>-<model>[-<name>]/):
#   workspace/   the agent's working directory (its own git repo; GIT_CEILING_DIRECTORIES applies)
#   home/        HOME for the agent, so it does not pick up the operator's dotfiles
#   pi-agent/    private pi config (models.json names the key's env var, not the key)
#   sessions/    pi session files; `continue` resumes the latest one
#   runs/NNN/    prompt.md, events.ndjson (raw pi stream), stderr.log, telemetry.json (counters only)
#   meta.json    model, gateway, harness version, and one entry per run (status, exit, wall, tokens)
#
# This is NOT a security boundary. pi runs as the invoking user with read/write/edit/bash tools; the
# workspace, HOME, and git ceiling only stop accidental escapes. Run untrusted tasks in a VM or
# container. Each run consumes the serial M5 GPU through the normal metered gateway path: respect
# owner preemption and do not run this beside a benchmark window.
set -euo pipefail
unset CDPATH GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY \
      GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_NAMESPACE

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
GW="${GW:-}"
PI_BIN="${PI_BIN:-pi}"

die(){ echo "harness-session: $*" >&2; exit 2; }
usage(){ sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }

TIMEOUT_BIN="$(command -v timeout || command -v gtimeout || true)"

positive_int(){ [[ "$2" =~ ^[0-9]+$ ]] && [ "$((10#$2))" -gt 0 ] || die "$1 must be a positive whole number (got '$2')"; }

# Fills PROMPT_TEXT from --prompt / --prompt-file; other flags are handled by the caller.
read_prompt(){ # <kind> <value>
  case "$1" in
    --prompt) PROMPT_TEXT="$2" ;;
    --prompt-file) [ -f "$2" ] || die "no such prompt file: $2"; PROMPT_TEXT="$(cat "$2")" ;;
  esac
}

# Refuse a path inside this checkout (Gate D #172: a harness walking up to the outer repo once
# corrupted fixtures). path-inside.py resolves symlinks and compares directory identities.
check_outside_repo(){ # <path> <what>
  python3 "$REPO_ROOT/gate-d/path-inside.py" "$1" "$REPO_ROOT" \
    || die "$2 $1 is inside $REPO_ROOT (or could not be checked); keep sessions outside the checkout"
}

meta_get(){ python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$1/meta.json" "$2"; }

# Checks everything a run needs before any session state is created or changed.
preflight(){
  [ -n "$PROMPT_TEXT" ] || die "give --prompt or --prompt-file"
  [ -n "${GW_KEY:-}" ] || die "set GW_KEY to a real gateway key"
  [[ "$GW" =~ ^https?://[^[:space:]]+$ ]] || die "set GW to the gateway /v1 base URL"
  [ -n "$TIMEOUT_BIN" ] || die "need GNU timeout (Linux) or gtimeout (macOS: brew install coreutils)"
  PI_BIN="$(command -v "$PI_BIN")" || die "pi not found; npm i -g @mariozechner/pi-coding-agent or set PI_BIN"
  # Absolute, so the path still resolves after the run changes into the workspace.
  case "$PI_BIN" in /*) ;; *) PI_BIN="$(cd "$(dirname "$PI_BIN")" && pwd -P)/$(basename "$PI_BIN")" ;; esac
  [ -x "$REPO_ROOT/node_modules/.bin/tsx" ] || die "run npm install in $REPO_ROOT first (telemetry needs tsx)"
}

# Runs one pi turn-batch (a user prompt until pi stops) inside session dir $1. One run per session
# at a time: a mkdir lock covers run allocation through the meta.json update.
run_pi(){ # <session-dir> <cap-s> <continue:0|1>
  local s="$1" cap="$2" cont="$3" model runs n run t0 t1 rc=0 status
  check_outside_repo "$s" "session"
  check_outside_repo "$s/workspace" "workspace"
  mkdir "$s/.lock" 2>/dev/null \
    || die "another run holds $s/.lock (pid $(cat "$s/.lock/pid" 2>/dev/null || echo '?')); remove it only if no run is active"
  LOCK_DIR="$s/.lock"; echo $$ > "$LOCK_DIR/pid"
  trap 'rm -rf "$LOCK_DIR"' EXIT
  model="$(meta_get "$s" model)"
  runs="$s/runs"; mkdir -p "$runs"
  n=$(( $(find "$runs" -mindepth 1 -maxdepth 1 -type d | wc -l) + 1 ))
  run="$runs/$(printf '%03d' "$n")"; mkdir -m 700 "$run"
  printf '%s\n' "$PROMPT_TEXT" > "$run/prompt.md"
  local cont_flag=""; [ "$cont" = 1 ] && cont_flag=--continue
  t0=$(date +%s)
  set +e
  # pi gets an allowlisted environment built with shell builtins, so the key never appears in any
  # process's argv. The prompt goes in on stdin: no argv exposure, no size limit, and no `@file`
  # or `-flag` interpretation of the prompt text.
  ( key="$GW_KEY" path="$PATH" lang="${LANG:-C.UTF-8}" pibin="$PI_BIN" tmo="$TIMEOUT_BIN"
    unset GW_KEY
    while IFS= read -r v; do unset "$v" 2>/dev/null || true; done < <(compgen -e)
    export PATH="$path" HOME="$s/home" TMPDIR="$s/home/tmp" LANG="$lang" TERM=dumb \
           GIT_CEILING_DIRECTORIES="$s" PI_CODING_AGENT_DIR="$s/pi-agent" PI_OFFLINE=1 PI_TELEMETRY=0 \
           HS_API_KEY="$key"
    cd "$s/workspace" \
      && exec "$tmo" -k 15 "$cap" "$pibin" --provider m5 --model "$model" \
           --session-dir "$s/sessions" $cont_flag --no-extensions --no-skills --no-prompt-templates \
           --no-context-files --print --mode json <"$run/prompt.md" 2>"$run/stderr.log" ) \
    | ( cd "$REPO_ROOT" && "$REPO_ROOT/node_modules/.bin/tsx" scripts/pi-benchmark-telemetry.ts \
          --log "$run/events.ndjson" --summary "$run/telemetry.json" )
  rc=$?
  set -e
  t1=$(date +%s)
  case "$rc" in 0) status=done ;; 124|137) status=wall-cap ;; *) status=error ;; esac
  status="$(python3 - "$s/meta.json" "$run" "$n" "$status" "$rc" "$t0" "$t1" <<'PY'
import json, os, sys
meta_path, run, n, status, rc, t0, t1 = sys.argv[1:]
meta = json.load(open(meta_path))
tel = {}
try:
    tel = json.load(open(os.path.join(run, "telemetry.json")))
except (OSError, ValueError):
    pass
# pi can exit 0 after a mid-stream gateway abort; its last turn_end then carries stopReason
# "error" (see turnErrorOf in src/homeserver/pi-engine.ts). That run is not done.
last_stop = None
try:
    with open(os.path.join(run, "events.ndjson")) as f:
        for line in f:
            try:
                ev = json.loads(line)
            except ValueError:
                continue
            if isinstance(ev, dict) and ev.get("type") == "turn_end":
                msg = ev.get("message")
                last_stop = msg.get("stopReason") if isinstance(msg, dict) else None
except OSError:
    pass
if status == "done" and last_stop in ("error", "aborted"):
    status = "turn-error"
meta["runs"].append({
    "run": int(n), "status": status, "exit": int(rc), "started": int(t0), "wall_s": int(t1) - int(t0),
    "last_stop_reason": last_stop,
    "turns": tel.get("turns"), "tool_calls": tel.get("toolCalls"),
    "prompt_tokens": tel.get("promptTokens"), "completion_tokens": tel.get("completionTokens"),
})
tmp = meta_path + ".tmp"
json.dump(meta, open(tmp, "w"), indent=2)
os.replace(tmp, meta_path)
print(status)
PY
)"
  echo "run $n: $status (exit $rc, $((t1 - t0)) s) — $s" >&2
  [ "$status" = done ]
}

cmd_start(){
  local model="qwen4-35b-a3b" name="" cap=3600 ctx=131072 maxtok=32768 root s stamp
  PROMPT_TEXT=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --model) model="${2:?}"; shift 2 ;;
      --name) name="${2:?}"; shift 2 ;;
      --cap-s) cap="${2:?}"; shift 2 ;;
      --context) ctx="${2:?}"; shift 2 ;;
      --max-tokens) maxtok="${2:?}"; shift 2 ;;
      --prompt|--prompt-file) read_prompt "$1" "${2:?}"; shift 2 ;;
      *) usage ;;
    esac
  done
  preflight
  [[ "$model" =~ ^[A-Za-z0-9._:-]+$ ]] || die "invalid model id '$model'"
  [[ -z "$name" || "$name" =~ ^[A-Za-z0-9._-]+$ ]] || die "invalid name '$name'"
  positive_int --cap-s "$cap"; positive_int --context "$ctx"; positive_int --max-tokens "$maxtok"
  root="${HARNESS_SESSION_ROOT:-$HOME/harness-sessions}"
  mkdir -p "$root"; root="$(cd "$root" && pwd -P)"
  check_outside_repo "$root" "session root"
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  s="$root/$stamp-$model${name:+-$name}"
  mkdir -m 700 "$s"
  mkdir -p "$s/workspace" "$s/home/tmp" "$s/pi-agent" "$s/sessions" "$s/runs"
  chmod 700 "$s/pi-agent"
  git -C "$s/workspace" init -q
  # models.json reads the key from the HS_API_KEY env var at request time ("!" = command form,
  # which every pi release supports; bare-name and "$NAME" env references differ between releases).
  # The key itself never lands on disk.
  python3 - "$s/pi-agent/models.json" "$GW" "$model" "$ctx" "$maxtok" <<'PY'
import json, sys
path, gw, model, ctx, maxtok = sys.argv[1:]
cfg = {"providers": {"m5": {
    "baseUrl": gw, "api": "openai-completions", "apiKey": "!printf %s \"$HS_API_KEY\"", "authHeader": True,
    "compat": {"supportsDeveloperRole": False, "supportsReasoningEffort": False},
    "models": [{"id": model, "contextWindow": int(ctx), "maxTokens": int(maxtok)}],
}}}
json.dump(cfg, open(path, "w"), indent=2)
PY
  chmod 600 "$s/pi-agent/models.json"
  local piver; piver="$("$PI_BIN" --version 2>&1 | head -n 1)"; [ -n "$piver" ] || piver=unknown
  python3 - "$s/meta.json" "$model" "$GW" "$ctx" "$maxtok" "$piver" "$stamp" <<'PY'
import json, sys
path, model, gw, ctx, maxtok, piver, stamp = sys.argv[1:]
json.dump({"schema": 1, "harness": "pi", "harness_version": piver, "model": model, "gateway": gw,
           "context": int(ctx), "max_tokens": int(maxtok), "created": stamp,
           "runs": []}, open(path, "w"), indent=2)
PY
  echo "$s"
  run_pi "$s" "$cap" 0
}

cmd_continue(){
  local s="${1:-}" cap=3600; [ -n "$s" ] || usage; shift
  [ -f "$s/meta.json" ] || die "not a session directory: $s"
  s="$(cd "$s" && pwd -P)"
  PROMPT_TEXT=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --cap-s) cap="${2:?}"; shift 2 ;;
      --prompt|--prompt-file) read_prompt "$1" "${2:?}"; shift 2 ;;
      *) usage ;;
    esac
  done
  preflight
  positive_int --cap-s "$cap"
  run_pi "$s" "$cap" 1
}

cmd_show(){
  local s="${1:-}"; [ -f "$s/meta.json" ] || die "not a session directory: $s"
  python3 - "$s/meta.json" <<'PY'
import json, sys
m = json.load(open(sys.argv[1]))
print(f"{m['harness']} {m['harness_version']}  model={m['model']}")
tot_p = tot_c = 0
for r in m["runs"]:
    tot_p += r.get("prompt_tokens") or 0; tot_c += r.get("completion_tokens") or 0
    print(f"  run {r['run']:>3}: {r['status']:<8} {r['wall_s']:>6}s  turns={r['turns']} tools={r['tool_calls']}"
          f"  in={r['prompt_tokens']} out={r['completion_tokens']}")
print(f"total tokens: in={tot_p} out={tot_c}")
PY
}

case "${1:-}" in
  start) shift; cmd_start "$@" ;;
  continue) shift; cmd_continue "$@" ;;
  show) shift; cmd_show "$@" ;;
  *) usage ;;
esac
