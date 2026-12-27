#!/usr/bin/env bash
#
# Weekly research sweep (INFER-566): scripts/weekly-research-sweep.ts.
# Runbook: docs/weekly-research-sweep-runbook.md.
#
# Models are reached only through the authenticated, admitted gateway. The job takes no GPU lease and
# never calls llama-swap. It runs as deploy/systemd/gille-research-sweep.service, which sets the output
# directories and keeps two runs from overlapping; output goes to the journal.
#
# RESEARCH_SWEEP_SMOKE=1 proves the path with one short query, writes to directories of its own and
# pushes nothing.
#
# This process tree reads the open web, so it must never hold the Heimdall token: a parent's environment
# can be read by every process of the same user. gille-research-panel.service publishes the result
# afterwards. It is told how this unit ended, so the exit codes matter:
#   0   a list was written: publish it
#   75  skipped, or a smoke run that worked: publish nothing (counts as success in the unit)
#   76  a smoke run that failed: publish nothing
#   other, or killed: publish that the sweep failed
#
set -uo pipefail
export PATH=/usr/bin:/bin:/usr/local/bin
REPO="${RESEARCH_SWEEP_REPO:-/home/magnus/home-server-eval}"
: "${RESEARCH_SWEEP_OUT:?set by the unit}" "${RESEARCH_OUTPUT_DIR:?set by the unit}"
fail=1
[ -z "${RESEARCH_SWEEP_SMOKE:-}" ] || fail=76
if [ -n "${HEIMDALL_FLEET_TOKEN:-}" ]; then
  echo "research-sweep: HEIMDALL_FLEET_TOKEN belongs in research-panel.env, not in this unit" >&2
  exit "$fail"
fi
cd "$REPO" || exit "$fail"
TSX="$REPO/node_modules/.bin/tsx"

# A sweep, one of its research children or a lease waiter left by the old wrapper can outlive that
# wrapper and still reach llama-swap (INFER-563), so its presence blocks a new run.
left="$(bash scripts/check-paused-jobs.sh)"
if [ $? -gt 1 ]; then
  echo "research-sweep: cannot rule out an old sweep" >&2
  exit "$fail"
elif grep -qE '^RUNNING .*(research|gpu run)' <<<"$left"; then
  echo "research-sweep: SKIP: a prior sweep, research run or lease waiter is still running"
  exit 75
fi

if [ -n "${RESEARCH_SWEEP_SMOKE:-}" ]; then
  "$TSX" scripts/weekly-research-sweep.ts --smoke && exit 75
  exit "$fail"
fi

# Exit 0 must mean that this run wrote the list, so last week's goes first.
rm -f -- "$RESEARCH_SWEEP_OUT/proposals.json" || exit 1
"$TSX" scripts/weekly-research-sweep.ts
rc=$?
[ "$rc" -eq 0 ] || echo "research-sweep: FAILED or stopped early (exit $rc)" >&2
[ "$rc" -eq 75 ] || [ "$rc" -eq 76 ] && rc=1 # reserved for the cases above
exit "$rc"
