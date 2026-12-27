#!/usr/bin/env bash
#
# Weekly research sweep (INFER-566): scripts/weekly-research-sweep.ts, then the Heimdall panel.
# Runbook: docs/weekly-research-sweep-runbook.md.
#
# Models are reached only through the authenticated, admitted gateway. The job takes no GPU lease and
# never calls llama-swap. It runs as deploy/systemd/gille-research-sweep.service, which sets the output
# directories and keeps two runs from overlapping; output goes to the journal.
#
# RESEARCH_SWEEP_SMOKE=1 proves the path with one short query, writes to a directory of its own and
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
for pattern in 'weekly-research-sweep\.(ts|sh)' 'deep-research-cli\.ts run' 'gpu run.*research-sweep'; do
  pgrep -f "$pattern" >/dev/null 2>&1
  case $? in
    0) echo "research-sweep: SKIP: a prior sweep, research run or lease waiter is still running"; exit 0 ;;
    1) ;; # no match
    *) echo "research-sweep: pgrep failed, cannot rule out an old sweep" >&2; exit 1 ;;
  esac
done

if [ -n "${RESEARCH_SWEEP_SMOKE:-}" ]; then
  export RESEARCH_SWEEP_OUT="$RESEARCH_SWEEP_OUT-smoke" RESEARCH_OUTPUT_DIR="$RESEARCH_OUTPUT_DIR-smoke"
  exec "$TSX" scripts/weekly-research-sweep.ts --smoke
fi

"$TSX" scripts/weekly-research-sweep.ts
rc=$?
[ "$rc" -eq 0 ] || echo "research-sweep: FAILED or stopped early (exit $rc)" >&2
# Also after a failure: without a new proposals.json the panel says that the sweep failed.
if [ -n "${HEIMDALL_PANELS_URL:-}" ]; then
  RESEARCH_API_KEY='' "$TSX" scripts/post-research-sweep-panel.ts --in "$RESEARCH_SWEEP_OUT/proposals.json" || true
else
  echo "research-sweep: no Heimdall settings, nothing pushed"
fi
exit "$rc"
