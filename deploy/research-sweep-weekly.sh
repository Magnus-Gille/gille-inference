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
# afterwards, and only when this wrapper left the file `publish-due`.
#
set -uo pipefail
export PATH=/usr/bin:/bin:/usr/local/bin
REPO="${RESEARCH_SWEEP_REPO:-/home/magnus/home-server-eval}"
: "${RESEARCH_SWEEP_OUT:?set by the unit}" "${RESEARCH_OUTPUT_DIR:?set by the unit}"
DUE="$RESEARCH_SWEEP_OUT/publish-due"
rm -f -- "$DUE" || exit 1
if [ -n "${HEIMDALL_FLEET_TOKEN:-}" ]; then
  echo "research-sweep: HEIMDALL_FLEET_TOKEN belongs in research-panel.env, not in this unit" >&2
  exit 1
fi
cd "$REPO" || exit 1
TSX="$REPO/node_modules/.bin/tsx"

# A sweep, one of its research children or a lease waiter left by the old wrapper can outlive that
# wrapper and still reach llama-swap (INFER-563), so its presence blocks a new run.
left="$(bash scripts/check-paused-jobs.sh)"
if [ $? -gt 1 ]; then
  echo "research-sweep: cannot rule out an old sweep" >&2
  exit 1
elif grep -qE '^RUNNING .*(research|gpu run)' <<<"$left"; then
  echo "research-sweep: SKIP: a prior sweep, research run or lease waiter is still running"
  exit 0
fi

if [ -n "${RESEARCH_SWEEP_SMOKE:-}" ]; then
  exec "$TSX" scripts/weekly-research-sweep.ts --smoke
fi

# A sweep that fails before its first line must not leave last week's list to be published again.
rm -f -- "$RESEARCH_SWEEP_OUT/proposals.json" || exit 1
# Set before the sweep, so that a failed or killed sweep is published as a failure.
mkdir -p -- "$RESEARCH_SWEEP_OUT" && : > "$DUE" || exit 1
"$TSX" scripts/weekly-research-sweep.ts
rc=$?
[ "$rc" -eq 0 ] || echo "research-sweep: FAILED or stopped early (exit $rc)" >&2
exit "$rc"
