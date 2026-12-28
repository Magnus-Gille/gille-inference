#!/usr/bin/env bash
# harness-session.sh — run a long, multi-turn pi agent session against any gateway model.
#
# Gate D (gate-d/run.sh) drives harnesses on small graded fixtures; code_loop runs a bounded pi leaf
# inside the M5 cage with one configured model. This script is the operator's open-ended path: one
# pi session, any served model (default qwen4-35b-a3b-loom), a fresh workspace, and follow-up turns.
#
# Usage:
#   harness-session.sh start [--model ID] [--name NAME] [--profile long --done TEXT] [--cap-s N]
#                            [--max-turns N] [--context N] [--max-tokens N]
#                            (--context defaults to ctx in deploy/specs/<model>.yaml; required otherwise)
#                            (--prompt TEXT | --prompt-file FILE)
#   harness-session.sh continue <session-dir> [--cap-s N] [--max-turns N] (--prompt TEXT | --prompt-file FILE)
#   harness-session.sh show <session-dir>
#
# --cap-s bounds one run's wall time (default 3600 s). --max-turns N lets a run make at most N
# model calls: the relay refuses call N+1 before it reaches the gateway (status turn-cap); a run
# that finishes on call N is not capped. --profile long is for unattended, overnight tasks: a
# 12-hour cap per run, at most 600 model calls, and a required --done criterion. The criterion is
# stored in meta.json and appended to every prompt of the session, asking the model to check it
# and end with "DONE:" (status done) or "BLOCKED:" (status blocked); a final answer with neither
# is "unverified". DONE is the model's own claim, not an independent check.
# A `continue` of a long session keeps those defaults. pi streams every model response, so a long
# turn keeps bytes flowing through proxies; the gateway's own per-call deadline is
# HOMESERVER_CALL_TIMEOUT_MS.
#
# Environment:
#   GW_KEY                 a real gateway key (required for start/continue). The runner stops
#                          exporting it at once and hands it only to a loopback relay
#                          (scripts/harness-session-proxy.mjs) on stdin. It is never in argv, on disk,
#                          or in the environment of pi or any other child, so pi's tools cannot print
#                          it. pi authenticates to the relay with a random per-run token. This is not
#                          isolation from other processes of the same user, which may be able to read
#                          the runner's own initial environment; use a short-lived key on shared hosts.
#   GW                     gateway /v1 base, e.g. https://inference.example.com/v1 (required). A
#                          session is bound to the gateway it started with; `continue` refuses another.
#   HARNESS_SESSION_ROOT   where sessions live (default ~/harness-sessions); must be outside this
#                          checkout so pi cannot discover the repository by walking up.
#   PI_BIN                 pi executable (default: `pi` on PATH)
#
# Thinking follows the served model's default (both qwen4-35b-a3b variants think unless told otherwise).
#
# Session layout (<root>/<utc-stamp>-<model>[-<name>]/):
#   workspace/   the agent's working directory (its own git repo; GIT_CEILING_DIRECTORIES applies)
#   home/        HOME for the agent, so it does not pick up the operator's dotfiles
#   pi-agent/    private pi config (models.json points at the run's loopback relay; no key)
#   sessions/    pi session files; `continue` resumes the latest one
#   runs/NNN/    prompt.md, events.ndjson (pi stream without per-token message_update events),
#                stderr.log, proxy.log, telemetry.json (counters only)
#   meta.json    model, gateway, harness version, and one entry per run (status, exit, wall, tokens)
#
# This is NOT a security boundary. pi runs as the invoking user with read/write/edit/bash tools; the
# workspace, HOME, and git ceiling only stop accidental escapes. Run untrusted tasks in a VM or
# container. Each run consumes the serial M5 GPU through the normal metered gateway path: respect
# owner preemption and do not run this beside a benchmark window.
set -euo pipefail
unset CDPATH GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY \
      GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_NAMESPACE

# Before any external command runs: keep the key in an unexported shell variable so no child
# process inherits it (builtins only up to here).
unset GW_KEY_VALUE
GW_KEY_VALUE="${GW_KEY:-}"
unset GW_KEY

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
GW="${GW:-}"
PI_BIN="${PI_BIN:-pi}"

die(){ echo "harness-session: $*" >&2; exit 2; }
usage(){ sed -n '2,25p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }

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

meta_get(){ python3 -c 'import json,sys;v=json.load(open(sys.argv[1]))[sys.argv[2]];print("" if v is None else v)' "$1/meta.json" "$2"; }

# Checks everything a run needs before any session state is created or changed.
preflight(){
  [ -n "$PROMPT_TEXT" ] || die "give --prompt or --prompt-file"
  [ -n "$GW_KEY_VALUE" ] || die "set GW_KEY to a real gateway key"
  # A plain http(s) URL only: userinfo, query or fragment could carry a credential into meta.json
  # or an error message, so the rejected value is never echoed.
  # The unvalidated value goes in on stdin, never argv.
  printf '%s' "$GW" | python3 -c '
import sys
from urllib.parse import urlsplit
raw = sys.stdin.read()
try:
    u = urlsplit(raw)
    ok = (u.scheme in ("http", "https") and bool(u.hostname) and not u.username and not u.password
          and not u.query and not u.fragment and "@" not in u.netloc and not any(c.isspace() for c in raw))
    # The relay sends the real key upstream: plaintext http only to a loopback gateway or tunnel.
    if ok and u.scheme == "http" and u.hostname not in ("127.0.0.1", "localhost", "::1"):
        ok = False
    u.port  # raises on a malformed port
except ValueError:
    ok = False
sys.exit(0 if ok else 1)' || die "set GW to a plain gateway /v1 base URL: https, or http only on loopback (no credentials, query or fragment)"
  [ -n "$TIMEOUT_BIN" ] || die "need GNU timeout (Linux) or gtimeout (macOS: brew install coreutils)"
  PI_BIN="$(command -v "$PI_BIN")" || die "pi not found; npm i -g @mariozechner/pi-coding-agent or set PI_BIN"
  # Absolute, so the path still resolves after the run changes into the workspace.
  case "$PI_BIN" in /*) ;; *) PI_BIN="$(cd "$(dirname "$PI_BIN")" && pwd -P)/$(basename "$PI_BIN")" ;; esac
  [ -d "$REPO_ROOT/node_modules/tsx" ] || die "run npm install in $REPO_ROOT first (telemetry needs tsx)"
  command -v node >/dev/null || die "node not found"
}

# Starts the loopback auth relay for one run and sets PROXY_PORT and RELAY_TOKEN. The key and the
# per-run token reach it on stdin through a pipe from the printf builtin; its environment holds only
# PATH. It exits by itself if this runner disappears without running its EXIT trap.
PROXY_PID=""
start_proxy(){ # <run-dir> <model> <max model calls, 0 = unlimited>
  local run="$1" model="$2" calls="$3" i
  RELAY_TOKEN="$(python3 -c 'import secrets;print(secrets.token_urlsafe(32))')"
  printf '%s\n%s\n' "$GW_KEY_VALUE" "$RELAY_TOKEN" \
    | env -i PATH="$PATH" node "$REPO_ROOT/scripts/harness-session-proxy.mjs" "$GW" "$$" "$model" "$calls" "$run/turn-cap" \
        >"$run/proxy.port" 2>"$run/proxy.log" &
  PROXY_PID=$!
  for i in $(seq 1 100); do
    PROXY_PORT="$(head -n 1 "$run/proxy.port" 2>/dev/null || true)"
    [[ "$PROXY_PORT" =~ ^[0-9]+$ ]] && return 0
    kill -0 "$PROXY_PID" 2>/dev/null || break
    sleep 0.1
  done
  die "auth relay did not start (see $run/proxy.log)"
}
# Stops the active pi run (timeout forwards TERM to pi, then KILLs it) and waits for the pipeline.
PIPE_PID=""; PI_PID_FILE=""
stop_pi(){
  [ -n "$PIPE_PID" ] || return 0
  local pid; pid="$(cat "$PI_PID_FILE" 2>/dev/null || true)"
  [ -n "$pid" ] && kill -TERM "$pid" 2>/dev/null || true
  wait "$PIPE_PID" 2>/dev/null || true
  PIPE_PID=""
}
stop_proxy(){ [ -z "$PROXY_PID" ] || { kill "$PROXY_PID" 2>/dev/null || true; wait "$PROXY_PID" 2>/dev/null || true; PROXY_PID=""; }; }

# pi's provider points at this run's relay with the run's relay token; the file carries no gateway
# URL and no gateway key. The token goes to this one python child by environment, not argv.
write_models_json(){ # <session-dir> <port>
  RELAY_TOKEN="$RELAY_TOKEN" python3 - "$1/pi-agent/models.json" "$1/meta.json" "$2" <<'PY'
import json, os, sys
path, meta_path, port = sys.argv[1:]
token = os.environ["RELAY_TOKEN"]
meta = json.load(open(meta_path))
cfg = {"providers": {"m5": {
    "baseUrl": f"http://127.0.0.1:{int(port)}/v1", "api": "openai-completions",
    "apiKey": token, "authHeader": True,
    # max_tokens is the gateway's primary name for the output cap (pi defaults to max_completion_tokens).
    "compat": {"supportsDeveloperRole": False, "supportsReasoningEffort": False, "maxTokensField": "max_tokens"},
    "models": [{"id": meta["model"], "contextWindow": meta["context"], "maxTokens": meta["max_tokens"]}],
}}}
tmp = path + ".tmp"
with open(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
    json.dump(cfg, f, indent=2)
os.replace(tmp, path)
# Compaction sized to this window: reserve room for one full answer, keep a quarter as recent.
settings = {"compaction": {"enabled": True, "reserveTokens": meta["max_tokens"],
                           "keepRecentTokens": meta["context"] // 4}}
spath = os.path.join(os.path.dirname(path), "settings.json")
json.dump(settings, open(spath + ".tmp", "w"), indent=2)
os.replace(spath + ".tmp", spath)
PY
}

# Runs a command with an empty environment plus an explicit allowlist: the same launcher for the
# version probe and every run.
pi_env_vars(){ # <session-dir>  → PI_ENV
  PI_ENV=(PATH="$PATH" HOME="$1/home" TMPDIR="$1/home/tmp" LANG="${LANG:-C.UTF-8}" TERM=dumb
    GIT_CEILING_DIRECTORIES="$1" PI_CODING_AGENT_DIR="$1/pi-agent" PI_OFFLINE=1 PI_TELEMETRY=0)
}
pi_env(){ # <session-dir> <command...>
  pi_env_vars "$1"; shift
  env -i "${PI_ENV[@]}" "$@"
}

# Records which pi session file the first run created, so `continue` resumes exactly that history.
record_pi_session(){ # <session-dir>
  python3 - "$1" <<'PY'
import json, os, sys
s = sys.argv[1]
root = os.path.join(s, "sessions")
files = [os.path.join(d, f) for d, _, fs in os.walk(root) for f in fs if f.endswith(".jsonl")]
meta_path = os.path.join(s, "meta.json")
meta = json.load(open(meta_path))
# Bind only an unambiguous history: a fresh session has exactly one pi session file.
meta["pi_session"] = os.path.relpath(files[0], root) if len(files) == 1 else None
tmp = meta_path + ".tmp"
json.dump(meta, open(tmp, "w"), indent=2)
os.replace(tmp, meta_path)
PY
}

# Line filter between pi and the telemetry reader (unbuffered, so events pass as they arrive):
# drops per-token message_update events. The turn budget is enforced by the relay instead, before
# a request reaches the gateway.
EVENT_FILTER='
import sys
for line in iter(sys.stdin.readline, ""):
    if "\"type\":\"message_update\"" not in line:
        sys.stdout.write(line); sys.stdout.flush()
'

# Appends run <n> to meta.json under the lock and prints its final status.
finalize_run(){ # <session-dir> <run-dir> <n> <status> <exit> <t0>
  local s="$1" run="$2" n="$3" status="$4" rc="$5" t0="$6" t1
  [ -n "$(meta_get "$s" pi_session 2>/dev/null || true)" ] || record_pi_session "$s"
  t1=$(date +%s)
  [ -e "$run/turn-cap" ] && status=turn-cap
  python3 - "$s/meta.json" "$run" "$n" "$status" "$rc" "$t0" "$t1" <<'PY'
import json, os, sys
meta_path, run, n, status, rc, t0, t1 = sys.argv[1:]
last_text = ""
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
            if isinstance(ev, dict) and ev.get("type") == "turn_start":
                last_stop = None  # a turn that never closes leaves no stop reason
            if isinstance(ev, dict) and ev.get("type") == "turn_end":
                msg = ev.get("message")
                last_stop = msg.get("stopReason") if isinstance(msg, dict) else None
                content = msg.get("content") if isinstance(msg, dict) else None
                last_text = "".join(b.get("text", "") for b in content
                                    if isinstance(b, dict) and b.get("type") == "text"
                                    and isinstance(b.get("text"), str)) if isinstance(content, list) else ""
except OSError:
    pass
# A zero exit only counts as done when the last turn closed with a final answer ("stop").
if status == "done":
    if last_stop in ("error", "aborted"):
        status = "turn-error"
    elif last_stop == "length":
        status = "truncated"
    elif last_stop is None:
        status = "no-turn"
    elif last_stop != "stop":
        status = "unfinished"
    elif meta.get("done_criterion"):
        # A session with a done criterion is done only when the agent says it verified it.
        final = last_text.lstrip()
        if final.startswith("BLOCKED:"):
            status = "blocked"
        elif not final.startswith("DONE:"):
            status = "unverified"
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
}
# EXIT path: a run that a signal interrupted is still recorded, after pi has stopped.
RUN_PENDING=()
finalize_interrupted(){ # <exit code>
  [ "${#RUN_PENDING[@]}" -gt 0 ] || return 0
  finalize_run "${RUN_PENDING[@]}" interrupted "$1" "$RUN_T0" >/dev/null 2>&1 || true
}

# Runs one pi turn-batch (a user prompt until pi stops) inside session dir $1. One run per session
# at a time: a mkdir lock covers run allocation through the meta.json update.
run_pi(){ # <session-dir> <cap-s> <continue:0|1> <max-turns, 0 = unlimited>
  local s="$1" cap="$2" cont="$3" maxturns="$4" model runs n run t0 t1 rc=0 status done_text
  check_outside_repo "$s" "session"
  check_outside_repo "$s/workspace" "workspace"
  mkdir "$s/.lock" 2>/dev/null \
    || die "another run holds $s/.lock (pid $(cat "$s/.lock/pid" 2>/dev/null || echo '?')); remove it only if no run is active"
  LOCK_DIR="$s/.lock"; echo $$ > "$LOCK_DIR/pid"
  trap 'rc=$?; stop_pi; stop_proxy; finalize_interrupted "$rc"; rm -rf "$LOCK_DIR"; exit $rc' EXIT
  # A signal to the runner stops pi and waits for it before the lock is released (EXIT trap).
  trap 'exit 143' TERM
  trap 'exit 130' INT
  trap 'exit 129' HUP
  model="$(meta_get "$s" model)"
  runs="$s/runs"; mkdir -p "$runs"
  # Next id above every id in meta.json and every remaining run directory, so deleting old run
  # logs never makes an id collide or repeat.
  n="$(python3 - "$s/meta.json" "$runs" <<'PY'
import json, os, sys
meta, runs = sys.argv[1:]
ids = [r.get("run", 0) for r in json.load(open(meta)).get("runs", []) if isinstance(r.get("run"), int)]
ids += [int(d) for d in os.listdir(runs) if d.isdigit()]
print(max(ids, default=0) + 1)
PY
)"
  run="$runs/$(printf '%03d' "$n")"; mkdir -m 700 "$run"
  printf '%s\n' "$PROMPT_TEXT" > "$run/prompt.md"
  done_text="$(meta_get "$s" done_criterion 2>/dev/null || true)"
  if [ -n "$done_text" ]; then
    printf '\n---\nDone criterion for this task: %s\nKeep working until the criterion is met, check it yourself (run the tests or open the result), then stop with a final message that starts with "DONE:" and says how you verified it. If it cannot be met, stop with a final message that starts with "BLOCKED:" and says why.\n' \
      "$done_text" >> "$run/prompt.md"
  fi
  # Resume the exact pi session file recorded after the first run; never let pi start a fresh one.
  local session_args=()
  if [ "$cont" = 1 ]; then
    local pi_session; pi_session="$(meta_get "$s" pi_session 2>/dev/null || true)"
    if [ -z "$pi_session" ]; then
      # An interrupted first run may have saved history before it could be recorded; adopt it
      # (under the lock) when it is unambiguous.
      record_pi_session "$s"; pi_session="$(meta_get "$s" pi_session 2>/dev/null || true)"
    fi
    [ -n "$pi_session" ] && [ -f "$s/sessions/$pi_session" ] \
      || die "no saved pi history for this session (sessions/${pi_session:-?}); start a new session instead"
    session_args=(--session "$s/sessions/$pi_session")
  fi
  start_proxy "$run" "$model" "$maxturns"
  write_models_json "$s" "$PROXY_PORT"
  t0=$(date +%s)
  RUN_PENDING=("$s" "$run" "$n"); RUN_T0="$t0"
  set +e
  # pi runs under env -i with PI_ENV (an explicit allowlist; no credential, since the
  # relay adds it). The prompt goes in on stdin: no argv exposure, no size limit, no `@file` or
  # `-flag` interpretation.
  PI_PID_FILE="$run/pi.pid"; pi_env_vars "$s"
  # sh records the pid that becomes timeout(pi) so a signal to the runner can stop it.
  ( cd "$s/workspace" \
      && exec sh -c 'echo $$ > "$0"; exec "$@"' "$PI_PID_FILE" env -i "${PI_ENV[@]}" \
           "$TIMEOUT_BIN" -k 15 "$cap" "$PI_BIN" --provider m5 --model "$model" \
           --session-dir "$s/sessions" ${session_args[@]+"${session_args[@]}"} --no-extensions --no-skills \
           --no-prompt-templates --no-context-files --print --mode json <"$run/prompt.md" 2>"$run/stderr.log" ) \
    | python3 -u -c "$EVENT_FILTER" \
    | ( cd "$REPO_ROOT" && exec env -i PATH="$PATH" node --import tsx scripts/pi-benchmark-telemetry.ts \
          --log "$run/events.ndjson" --summary "$run/telemetry.json" ) &
  PIPE_PID=$!
  # `wait` returns at once when a trapped signal arrives, so the trap can stop pi.
  wait "$PIPE_PID"; rc=$?
  PIPE_PID=""
  set -e
  stop_proxy
  case "$rc" in 0) status=done ;; 124|137) status=wall-cap ;; *) status=error ;; esac
  RUN_PENDING=()   # recorded below; the EXIT trap must not record it again
  status="$(finalize_run "$s" "$run" "$n" "$status" "$rc" "$t0")"
  t1=$(date +%s)
  echo "run $n: $status (exit $rc, $((t1 - t0)) s) — $s" >&2
  [ "$status" = done ]
}

cmd_start(){
  local model="qwen4-35b-a3b-loom" name="" cap="" maxturns="" profile="" done_text="" ctx="" maxtok="" root s stamp spec
  PROMPT_TEXT=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --model) model="${2:?}"; shift 2 ;;
      --name) name="${2:?}"; shift 2 ;;
      --profile) profile="${2:?}"; shift 2 ;;
      --done) done_text="${2:?}"; shift 2 ;;
      --cap-s) cap="${2:?}"; shift 2 ;;
      --max-turns) maxturns="${2:?}"; shift 2 ;;
      --context) ctx="${2:?}"; shift 2 ;;
      --max-tokens) maxtok="${2:?}"; shift 2 ;;
      --prompt|--prompt-file) read_prompt "$1" "${2:?}"; shift 2 ;;
      *) usage ;;
    esac
  done
  case "$profile" in
    "") [ -z "$done_text" ] || die "--done needs --profile long" ;;
    long) [ -n "$done_text" ] || die "--profile long needs --done <criterion>: how the agent can tell it is finished" ;;
    *) die "unknown profile '$profile' (known: long)" ;;
  esac
  [ -n "$cap" ] || { [ "$profile" = long ] && cap=43200 || cap=3600; }
  [ -n "$maxturns" ] || { [ "$profile" = long ] && maxturns=600 || maxturns=0; }
  preflight
  [[ "$model" =~ ^[A-Za-z0-9._:-]+$ ]] || die "invalid model id '$model'"
  [[ -z "$name" || "$name" =~ ^[A-Za-z0-9._-]+$ ]] || die "invalid name '$name'"
  spec="$REPO_ROOT/deploy/specs/$model.yaml"
  # pi talks streaming chat completions; a spec that declares another API (for example a
  # systemone decision model) cannot serve this session.
  if [ -f "$spec" ]; then
    local api; api="$(sed -n 's/^api:[[:space:]]*\([A-Za-z0-9_-]*\)[[:space:]]*$/\1/p' "$spec" | head -n 1)"
    [ -z "$api" ] || [ "$api" = chat ] || die "model '$model' is served as api: $api; harness sessions need a chat model"
  fi
  if [ -z "$ctx" ]; then
    # The served context window from the model's spec, so pi compacts before the server refuses.
    [ -f "$spec" ] && ctx="$(sed -n 's/^ctx:[[:space:]]*\([0-9][0-9]*\)[[:space:]]*$/\1/p' "$spec" | head -n 1)"
    [ -n "$ctx" ] || die "no deploy/specs/$model.yaml with a ctx: line; pass --context <served window>"
    # llama-server splits -c across its -np slots; one request only ever gets one slot's share.
    local np; np="$(sed -n 's/^np:[[:space:]]*\([0-9][0-9]*\)[[:space:]]*$/\1/p' "$spec" | head -n 1)"
    # Any other spelling of np (quoted, commented) must not silently count as one slot.
    if [ -z "$np" ] && grep -q '^np:' "$spec"; then
      die "deploy/specs/$model.yaml has an np: line this script cannot read; pass --context <per-slot window>"
    fi
    if [ -n "$np" ]; then
      positive_int np "$np"
      ctx=$(( ctx / np ))
    fi
  fi
  positive_int --context "$ctx"
  # Output budget defaults to a quarter of the window (at most 32768); a larger explicit budget
  # would leave pi no room to compact before the server refuses the next turn.
  [ -n "$maxtok" ] || maxtok=$(( ctx / 4 < 32768 ? ctx / 4 : 32768 ))
  positive_int --cap-s "$cap"; positive_int --max-tokens "$maxtok"
  [ "$maxturns" = 0 ] || positive_int --max-turns "$maxturns"
  [ "$maxtok" -le $(( ctx / 4 )) ] || die "--max-tokens must be at most a quarter of the context window ($(( ctx / 4 )))"
  root="${HARNESS_SESSION_ROOT:-$HOME/harness-sessions}"
  check_outside_repo "$root" "session root"   # before mkdir, so a refused root is never created
  mkdir -p "$root"; root="$(cd "$root" && pwd -P)"
  check_outside_repo "$root" "session root"
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  # Atomic, unique allocation: a second start in the same second gets a numeric suffix.
  s="$root/$stamp-$model${name:+-$name}"
  local base="$s" i=1
  until mkdir -m 700 "$s" 2>/dev/null; do
    i=$((i + 1)); [ "$i" -le 100 ] || die "could not allocate a session directory under $root"
    s="$base-$i"
  done
  mkdir -p "$s/workspace" "$s/home/tmp" "$s/pi-agent" "$s/sessions" "$s/runs"
  chmod 700 "$s/pi-agent"
  git -C "$s/workspace" init -q
  local piver; piver="$(pi_env "$s" "$PI_BIN" --version 2>&1 </dev/null | head -n 1)"; [ -n "$piver" ] || piver=unknown
  python3 - "$s/meta.json" "$model" "$GW" "$ctx" "$maxtok" "$piver" "$stamp" "$profile" "$done_text" "$cap" "$maxturns" <<'PY'
import json, sys
path, model, gw, ctx, maxtok, piver, stamp, profile, done, cap, maxturns = sys.argv[1:]
json.dump({"schema": 1, "harness": "pi", "harness_version": piver, "model": model, "gateway": gw,
           "context": int(ctx), "max_tokens": int(maxtok), "created": stamp,
           "profile": profile or None, "done_criterion": done or None,
           "cap_s": int(cap), "max_turns": int(maxturns),
           "runs": []}, open(path, "w"), indent=2)
PY
  echo "$s"
  run_pi "$s" "$cap" 0 "$maxturns"
}

cmd_continue(){
  local s="${1:-}" cap="" maxturns=""; [ -n "$s" ] || usage; shift
  [ -f "$s/meta.json" ] || die "not a session directory: $s"
  s="$(cd "$s" && pwd -P)"
  PROMPT_TEXT=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --cap-s) cap="${2:?}"; shift 2 ;;
      --max-turns) maxturns="${2:?}"; shift 2 ;;
      --prompt|--prompt-file) read_prompt "$1" "${2:?}"; shift 2 ;;
      *) usage ;;
    esac
  done
  preflight
  # Defaults come from the session (a long session stays long); older sessions have none.
  [ -n "$cap" ] || cap="$(meta_get "$s" cap_s 2>/dev/null || true)"; [ -n "$cap" ] || cap=3600
  [ -n "$maxturns" ] || maxturns="$(meta_get "$s" max_turns 2>/dev/null || true)"; [ -n "$maxturns" ] || maxturns=0
  positive_int --cap-s "$cap"
  [ "$maxturns" = 0 ] || positive_int --max-turns "$maxturns"
  # A session stays bound to the gateway it started with: a key for another gateway must never be
  # paired with this session's history (destination eligibility).
  [ "$(meta_get "$s" gateway)" = "$GW" ] \
    || die "GW differs from the gateway this session started with (see meta.json); refusing to continue"
  run_pi "$s" "$cap" 1 "$maxturns"
}

cmd_show(){
  local s="${1:-}"; [ -f "$s/meta.json" ] || die "not a session directory: $s"
  python3 - "$s/meta.json" <<'PY'
import json, sys
m = json.load(open(sys.argv[1]))
print(f"{m['harness']} {m['harness_version']}  model={m['model']}"
      + (f"  profile={m['profile']}" if m.get("profile") else ""))
if m.get("done_criterion"):
    print(f"  done when: {m['done_criterion']}")
tot_p = tot_c = 0
for r in m["runs"]:
    tot_p += r.get("prompt_tokens") or 0; tot_c += r.get("completion_tokens") or 0
    print(f"  run {r['run']:>3}: {r['status']:<8} {r['wall_s']:>6}s  turns={r['turns']} tools={r['tool_calls']}"
          f"  in={r['prompt_tokens']} out={r['completion_tokens']}")
print(f"turn tokens (uncached input/output reported on turn_end; excludes cache reads and compaction calls): in={tot_p} out={tot_c}")
PY
}

case "${1:-}" in
  start) shift; cmd_start "$@" ;;
  continue) shift; cmd_continue "$@" ;;
  show) shift; cmd_show "$@" ;;
  *) usage ;;
esac
