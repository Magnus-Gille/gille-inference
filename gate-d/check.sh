#!/usr/bin/env bash
# Gate D deterministic verifier — NO model in the grading path.
# Usage: check.sh <TASKDIR> <WORKDIR>
#   TASKDIR = gate-d/tasks/<id>      (has meta.json + repo/ pristine seed + INSTRUCTION.md)
#   WORKDIR = the repo copy to grade (after a harness arm has edited it)
# Exit 0 = task complete (all gates pass). Non-zero = FAIL (prints which gate failed).
#
# Gates: G0 edit/runtime/toolchain integrity · G1 oracle files unchanged vs seed (anti-cheat) ·
#        G2 an edit-target actually changed · G3 typecheck (tsc) · G4 oracle script exits 0 ·
#        G5 task-specific structural/runtime assertion · G6 meaningful TDD assertion coverage.
set -u
export GATE_D_ROOT="$(cd "$(dirname "$0")" && pwd)"
TASKDIR="${1:?usage: check.sh <TASKDIR> <WORKDIR>}"
WORK="${2:?usage: check.sh <TASKDIR> <WORKDIR>}"
SEED="$TASKDIR/repo"
META="$TASKDIR/meta.json"
GD_TMP="${TMPDIR:-/tmp}"   # the grading sandbox gives check.sh no writable /tmp on macOS (INFER-526)
fail(){ echo "FAIL[$1]: $2"; exit 1; }

# One read-only python3 pass over the manifest (INFER-785): NUL-delimited fields, counts before
# arrays, so newlines/quotes/spaces in `structural` or paths cannot break the framing. Any python3
# failure or malformed/truncated output fails closed. Bash cannot hold NUL bytes in a variable, so
# the fields are read straight from the python3 output file, never through $(...).
HIDDEN="" ORACLE="" STRUCT="" ASSERT_FILE="" ASSERT_SUBJECT="" ASSERT_MINIMUM="" ASSERT_GATE_PRESENT="0"
EDIT_FILES=() ORACLE_FILES=()
META_RAW="$(mktemp "$GD_TMP/gd-meta.XXXXXX")" || fail G0-meta "could not create manifest temp file"
trap 'rm -f "$META_RAW"' EXIT
python3 -I - "$META" >"$META_RAW" 2>/dev/null <<'PYEOF' || { rm -f "$META_RAW"; fail G0-meta "could not read $META"; }
import json, sys
try:
    with open(sys.argv[1], "rb") as f:
        meta = json.load(f)
except Exception:
    sys.exit(1)
if not isinstance(meta, dict):
    sys.exit(1)
def s(v):
    return "" if v is None else str(v)
if "testAssertionGate" not in meta:
    gate = {}
    gate_present = "0"
else:
    gate = meta["testAssertionGate"]
    if not isinstance(gate, dict):
        sys.exit(1)
    gate_present = "1" if gate else "0"
if "edit" in meta:
    edit = meta["edit"]
    if not isinstance(edit, list) or not all(isinstance(x, str) for x in edit):
        sys.exit(1)
else:
    edit = []
if "oracleFiles" in meta:
    oracle_files = meta["oracleFiles"]
    if not isinstance(oracle_files, list) or not all(isinstance(x, str) for x in oracle_files):
        sys.exit(1)
else:
    oracle_files = []
out = [s(meta.get("hiddenOracle", "")), s(meta.get("oracleCmd", "")), s(meta.get("structural", ""))]
if gate_present == "1":
    if not all(k in gate for k in ("file", "subject", "minimum")):
        sys.exit(1)
    out += [s(gate["file"]), s(gate["subject"]), s(gate["minimum"])]
else:
    out += ["", "", ""]
out.append(gate_present)
out.append(str(len(edit)))
out += edit
out.append(str(len(oracle_files)))
out += oracle_files
out.append("done")
if any("\0" in x for x in out):
    sys.exit(1)
sys.stdout.write("\0".join(out) + "\0")
PYEOF
{
  IFS= read -r -d '' HIDDEN || fail G0-meta "malformed manifest parse output"
  IFS= read -r -d '' ORACLE || fail G0-meta "malformed manifest parse output"
  IFS= read -r -d '' STRUCT || fail G0-meta "malformed manifest parse output"
  IFS= read -r -d '' ASSERT_FILE || fail G0-meta "malformed manifest parse output"
  IFS= read -r -d '' ASSERT_SUBJECT || fail G0-meta "malformed manifest parse output"
  IFS= read -r -d '' ASSERT_MINIMUM || fail G0-meta "malformed manifest parse output"
  IFS= read -r -d '' ASSERT_GATE_PRESENT || fail G0-meta "malformed manifest parse output"
  case "$ASSERT_GATE_PRESENT" in 0|1) ;; *) fail G0-meta "malformed testAssertionGate flag" ;; esac
  IFS= read -r -d '' EDIT_COUNT || fail G0-meta "malformed manifest parse output"
  case "$EDIT_COUNT" in ''|*[!0-9]*) fail G0-meta "malformed edit count" ;; esac
  EDIT_FILES=()
  i=0
  while [ "$i" -lt "$EDIT_COUNT" ]; do
    IFS= read -r -d '' field || fail G0-meta "truncated edit list"
    EDIT_FILES+=("$field")
    i=$((i + 1))
  done
  IFS= read -r -d '' ORACLE_COUNT || fail G0-meta "missing oracleFiles count"
  case "$ORACLE_COUNT" in ''|*[!0-9]*) fail G0-meta "malformed oracleFiles count" ;; esac
  ORACLE_FILES=()
  i=0
  while [ "$i" -lt "$ORACLE_COUNT" ]; do
    IFS= read -r -d '' field || fail G0-meta "truncated oracleFiles list"
    ORACLE_FILES+=("$field")
    i=$((i + 1))
  done
  IFS= read -r -d '' META_DONE || fail G0-meta "truncated manifest parse output"
  [ "$META_DONE" = done ] || fail G0-meta "malformed manifest parse output"
} <"$META_RAW"
rm -f "$META_RAW"
trap - EXIT

is_declared_edit(){
  local candidate="$1" allowed
  for allowed in ${EDIT_FILES[@]+"${EDIT_FILES[@]}"}; do
    [ -n "$allowed" ] && [ "$candidate" = "$allowed" ] && return 0
  done
  return 1
}

# G0a — the task manifest is the write allowlist. The agent runtimes operate in a real worktree
# and can create helper files, so checking only the declared targets would let an unlisted imported
# helper interfere with the oracle. Harness-owned git metadata and log captures are the only
# exceptions; a hidden oracle path is also harmless because Hugin overwrites it below before use.
EXPECTED_NODE_MODULES="$(cd "$(dirname "$0")/.." && pwd -P)/node_modules"
[ -L "$WORK/node_modules" ] && [ "$(readlink "$WORK/node_modules")" = "$EXPECTED_NODE_MODULES" ] \
  || fail G0-toolchain "node_modules must remain the harness-owned symlink to $EXPECTED_NODE_MODULES"
[ -x "$EXPECTED_NODE_MODULES/.bin/tsc" ] && [ -x "$EXPECTED_NODE_MODULES/.bin/tsx" ] \
  || fail G0-toolchain "toolchain missing tsc or tsx in $EXPECTED_NODE_MODULES/.bin"
while IFS= read -r f; do [ -z "$f" ] && continue
  case "$f" in .arm.log|.arm.stderr.log|.arm-telemetry.json|.check.log) continue;; esac
  [ -n "$HIDDEN" ] && [ "$f" = "$ORACLE" ] && continue
  if [ -L "$SEED/$f" ] || [ -L "$WORK/$f" ]; then
    [ -L "$SEED/$f" ] && [ -L "$WORK/$f" ] &&
      [ "$(readlink "$SEED/$f")" = "$(readlink "$WORK/$f")" ] && continue
  elif [ -f "$SEED/$f" ] || [ -f "$WORK/$f" ]; then
    cmp -s "$SEED/$f" "$WORK/$f" && continue
  else
    continue
  fi
  is_declared_edit "$f" || fail G0-files "$f changed outside the task's declared edit targets"
done < <(
  { (cd "$SEED" && find . \( -path './.git' -o -path './node_modules' \) -prune -o \( -type f -o -type l \) -print)
    (cd "$WORK" && find . \( -path './.git' -o -path './node_modules' \) -prune -o \( -type f -o -type l \) -print); } |
    sed 's#^\./##' | sort -u
)

# G0b — no type/lint-suppression escape hatches in the edited files. Without this, a single
# `// @ts-nocheck` line makes tsc skip the file → the tsGate (G3) passes on untyped JS.
for f in ${EDIT_FILES[@]+"${EDIT_FILES[@]}"}; do [ -z "$f" ] && continue
  [ -f "$WORK/$f" ] || continue
  grep -nE '@ts-(nocheck|ignore|expect-error)|eslint-disable' "$WORK/$f" >/dev/null 2>&1 \
    && fail G0-suppression "$f uses a type/lint-suppression directive (@ts-nocheck/@ts-ignore/eslint-disable)"
done

# G0c — edited code must not terminate or rewrite the trusted Node verifier runtime. A candidate
# `process.exit(0)` or mutation of Node's shared assert/test objects can otherwise make an oracle
# stop early with a false green exit code.
for f in ${EDIT_FILES[@]+"${EDIT_FILES[@]}"}; do [ -z "$f" ] && continue
  [ -f "$WORK/$f" ] || continue
  node "$(dirname "$0")/check-runtime-integrity.mjs" "$WORK/$f" \
    >"$GD_TMP"/gd-runtime.$$ 2>&1 \
    || { cat "$GD_TMP"/gd-runtime.$$; rm -f "$GD_TMP"/gd-runtime.$$; fail G0-runtime "$f can interfere with the trusted verifier runtime"; }
done
rm -f "$GD_TMP"/gd-runtime.$$

# G1 — oracle files byte-identical to the pristine seed (the harness must not edit them)
for f in ${ORACLE_FILES[@]+"${ORACLE_FILES[@]}"}; do [ -z "$f" ] && continue
  diff -q "$SEED/$f" "$WORK/$f" >/dev/null 2>&1 || fail G1-oracle-tampered "$f differs from seed"
done

# G2 — at least one declared edit-target changed vs seed (real work happened, not a no-op)
changed=0
for f in ${EDIT_FILES[@]+"${EDIT_FILES[@]}"}; do [ -z "$f" ] && continue
  diff -q "$SEED/$f" "$WORK/$f" >/dev/null 2>&1 || changed=1
done
[ "$changed" = 1 ] || fail G2-no-edit "no edit-target changed vs seed"

# Hidden-oracle support: if a task declares one, stage it into WORK at oracleCmd BEFORE the
# typecheck (the harness never sees it — used by the TDD task so a vacuous self-test can't pass).
if [ -n "$HIDDEN" ]; then
  mkdir -p "$WORK/$(dirname "$ORACLE")"
  cp "$TASKDIR/$HIDDEN" "$WORK/$ORACLE" || fail G4-hidden "could not stage hidden oracle"
fi

# G3 — typecheck (tsGate). tsc/tsx resolve via node_modules — either by walking up from WORK (if
# it lives under the repo) or via the symlink run.sh/verify-fixtures.sh place at $WORK/node_modules
# (#172: WORK now lives outside the repo tree, so there's no ancestor to walk up into).
( cd "$WORK" && "$EXPECTED_NODE_MODULES/.bin/tsc" --noEmit -p tsconfig.json ) >"$GD_TMP"/gd-tsc.$$ 2>&1 \
  || { echo "--- tsc ---"; cat "$GD_TMP"/gd-tsc.$$; rm -f "$GD_TMP"/gd-tsc.$$; fail G3-tsc "typecheck failed"; }
rm -f "$GD_TMP"/gd-tsc.$$

# G4 — oracle runtime assertions (exit 0 = green)
( cd "$WORK" && "$EXPECTED_NODE_MODULES/.bin/tsx" "$ORACLE" ) >"$GD_TMP"/gd-or.$$ 2>&1 \
  || { echo "--- oracle ---"; cat "$GD_TMP"/gd-or.$$; rm -f "$GD_TMP"/gd-or.$$; fail G4-oracle "oracle assertions failed"; }
rm -f "$GD_TMP"/gd-or.$$

# G5 — task-specific structural assertion (bash expression evaluated inside WORK).
# Default a missing/empty value to `true` (explicit no-op) so an omitted key can't silently
# turn G5 into eval "" (which would always pass).
STRUCT="${STRUCT:-true}"
( cd "$WORK" && eval "$STRUCT" ) >/dev/null 2>&1 || fail G5-structural "structural check failed: $STRUCT"

# G6 — optional AST-backed TDD assertion gate. This counts assertion CALL SITES rather than lines,
# understands common node:test callbacks plus statically sized for-of/forEach tables, and requires
# the named subject call to be inside the assertion. Vacuous asserts plus an unused subject call
# therefore cannot satisfy the task.
if [ "$ASSERT_GATE_PRESENT" = "1" ]; then
  node "$(dirname "$0")/check-test-assertions.mjs" "$WORK/$ASSERT_FILE" "$ASSERT_SUBJECT" "$ASSERT_MINIMUM" \
    >"$GD_TMP"/gd-assert.$$ 2>&1 \
    || { cat "$GD_TMP"/gd-assert.$$; rm -f "$GD_TMP"/gd-assert.$$; fail G6-assertions "$ASSERT_FILE lacks $ASSERT_MINIMUM meaningful $ASSERT_SUBJECT assertions"; }
  rm -f "$GD_TMP"/gd-assert.$$
fi

echo "PASS"
