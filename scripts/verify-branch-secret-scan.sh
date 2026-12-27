#!/usr/bin/env bash
# Proves the split between the two secret scans: a secret that only another branch has is found by
# the all-branches scan, which names that branch and hides the text, and not by the scan of HEAD.
set -euo pipefail
# The findings below are planted, so they must not reach the job summary.
unset GITHUB_STEP_SUMMARY

scripts="$(cd "$(dirname "$0")" && pwd)"
root="$(mktemp -d)"
trap 'rm -rf "$root"' EXIT
repository="$root/repository"
# Assembled so that this file is not itself a finding in the history scan.
secret="$(printf '%s%s' 'gitleaks-test-secret-' '0123456789abcdef0123456789abcdef')"
fail() { echo "branch secret scan: $1" >&2; exit 1; }

git init --quiet --initial-branch=main "$repository"
commit() { git -C "$repository" add -A; git -C "$repository" -c user.name=test -c user.email=test@example.invalid commit --quiet --message "$1"; }
echo clean > "$repository/clean.txt"; commit clean
"$scripts/scan-branch-secrets.sh" "$repository" > "$root/clean.log" 2>&1 || fail "a clean repository was reported"

if "$scripts/scan-branch-secrets.sh" "$root/missing" > "$root/missing.log" 2>&1; then fail "an unreadable repository passed as clean"; fi

git -C "$repository" checkout --quiet -b leaky
printf '%s\n' "$secret" > "$repository/leak.txt"; commit leak
rm "$repository/leak.txt"; commit "remove leak"
git -C "$repository" checkout --quiet main

if "$scripts/scan-branch-secrets.sh" "$repository" > "$root/leak.log" 2>&1; then fail "a secret in another branch's history was missed"; fi
grep -q 'leak.txt:1.*on: leaky$' "$root/leak.log" || fail "the finding does not name its file and branch"
if grep -qF "$secret" "$root/leak.log"; then fail "the finding prints the secret"; fi

gitleaks detect --config "$scripts/../.gitleaks.toml" --source "$repository" --log-opts='HEAD' --redact=100 --no-banner > "$root/head.log" 2>&1 \
  || fail "main was reported for a secret it does not contain"
git -C "$repository" -c user.name=test -c user.email=test@example.invalid merge --quiet --no-ff --no-edit leaky
if gitleaks detect --config "$scripts/../.gitleaks.toml" --source "$repository" --log-opts='HEAD' --redact=100 --no-banner > "$root/merged.log" 2>&1; then
  fail "a secret merged into main's history was missed"
fi
