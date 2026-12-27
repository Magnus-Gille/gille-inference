#!/usr/bin/env bash
#
# Weekly research sweep (INFER-566): scripts/weekly-research-sweep.ts, then the Heimdall panel.
# Runbook: docs/weekly-research-sweep-runbook.md.
#
# Models are reached only through the authenticated, admitted gateway. The job takes no GPU lease and
# never calls llama-swap. It runs as deploy/systemd/gille-research-sweep.service, which sets the output
# directories and keeps two runs from overlapping; output goes to the journal.
#
# RESEARCH_SWEEP_SMOKE=1 proves the path with one short query, writes to directories of its own and
# pushes nothing.
#
set -uo pipefail
export PATH=/usr/bin:/bin:/usr/local/bin
REPO="${RESEARCH_SWEEP_REPO:-/home/magnus/home-server-eval}"
: "${RESEARCH_SWEEP_OUT:?set by the unit}" "${RESEARCH_OUTPUT_DIR:?set by the unit}"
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
  HEIMDALL_FLEET_TOKEN='' exec "$TSX" scripts/weekly-research-sweep.ts --smoke
fi

# A sweep that fails before its first line must not leave last week's list to be published again.
rm -f -- "$RESEARCH_SWEEP_OUT/proposals.json" || exit 1
# The sweep reads the open web and never needs the token; only the panel publisher does.
HEIMDALL_FLEET_TOKEN='' "$TSX" scripts/weekly-research-sweep.ts
rc=$?
[ "$rc" -eq 0 ] || echo "research-sweep: FAILED or stopped early (exit $rc)" >&2
# Also after a failure: without a new proposals.json the panel says that the sweep failed.
if [ -n "${HEIMDALL_PANELS_URL:-}" ]; then
  RESEARCH_API_KEY='' "$TSX" scripts/post-research-sweep-panel.ts --in "$RESEARCH_SWEEP_OUT/proposals.json" || true
else
  echo "research-sweep: no Heimdall settings, nothing pushed"
fi
exit "$rc"
