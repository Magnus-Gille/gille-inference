#!/usr/bin/env bash
# Scan every ref and all history of a repository with Gitleaks, using this checkout's configuration.
# Exits non-zero on any finding, and says where it is without printing the matched text.
# Usage: scripts/scan-branch-secrets.sh <repository>
set -euo pipefail

repository="${1:?usage: scan-branch-secrets.sh <repository>}"
config="$(cd "$(dirname "$0")/.." && pwd)/.gitleaks.toml"
report="$(mktemp)"
trap 'rm -f "$report"' EXIT

# Gitleaks reports "no leaks" when git fails to read the history, so prove first that git can.
git -C "$repository" log --all -p -U0 > /dev/null

status=0
gitleaks detect --config "$config" --source "$repository" --log-opts='--all' \
  --redact=100 --no-banner --report-format json --report-path "$report" --exit-code 23 || status=$?
if [[ "$status" -eq 0 ]]; then exit 0; fi
if [[ "$status" -ne 23 ]]; then
  echo "gitleaks could not complete the scan (exit $status)" >&2
  exit "$status"
fi

while IFS=$'\t' read -r commit file line rule; do
  refs="$(git -C "$repository" for-each-ref --contains "$commit" --format='%(refname:short)' refs/remotes refs/heads refs/tags | paste -sd ' ' -)"
  refs="${refs//\`/?}"
  message="Possible secret: rule $rule, $file:$line, commit $commit, on: ${refs:-no ref}"
  echo "$message"
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    # shellcheck disable=SC2016 # The backticks are Markdown.
    printf -- '- `%s`\n' "$message" >> "$GITHUB_STEP_SUMMARY"
  fi
done < <(node -e '
  // Names come from the scanned branch: drop what a log or a Markdown summary would interpret.
  const plain = v => String(v).replace(/[\x00-\x1f\x7f`]/g, "?").replace(/##\[/g, "##?");
  for (const f of JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))) {
    console.log([f.Commit, f.File, f.StartLine, f.RuleID].map(plain).join("\t"));
  }' "$report")
exit 1
