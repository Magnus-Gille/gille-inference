#!/usr/bin/env bash
# INFER-588: run m5-keyvault against the real macOS Keychain and clipboard with invented keys.
# It replaces the default keychain, so it runs only on a disposable GitHub-hosted Mac.
set -euo pipefail
if [ "${GITHUB_ACTIONS:-}" != true ] || [ "${RUNNER_ENVIRONMENT:-}" != github-hosted ] || [ "$(uname)" != Darwin ]; then
  echo "refusing: only for a disposable GitHub-hosted macOS runner" >&2
  exit 2
fi
root="$(cd "$(dirname "$0")/../.." && pwd -P)"
work="$(mktemp -d)"
export FAKE_M5_STATE="$work/state"
mkdir -p "$work/bin" "$FAKE_M5_STATE"

security create-keychain -p test "$work/test.keychain-db"
security unlock-keychain -p test "$work/test.keychain-db"
security list-keychains -d user -s "$work/test.keychain-db"
security default-keychain -d user -s "$work/test.keychain-db"

# A stand-in for `ssh m5 ... keys <subcommand>`: invented keys, plan state in a file.
cat > "$work/bin/ssh" <<'SSH'
#!/usr/bin/env bash
set -euo pipefail
cat >/dev/null
while [ "$1" != "sudo -n /bin/sh -s --" ]; do shift; done
shift 2
plan=rot_abcdefghijklmnop
key() { printf 'hs_guest_%s' "$(printf "$1%.0s" {1..43})"; }
case "$1" in
  mint) printf '\n  %s\n' "$(key A)" ;;
  stage) echo staged > "$FAKE_M5_STATE/plan"; printf '  plan: %s\n\n  %s\n' "$plan" "$(key B)" ;;
  preflight) ;;
  commit) echo committed > "$FAKE_M5_STATE/plan" ;;
  abort) echo aborted > "$FAKE_M5_STATE/plan"; echo "✓ aborted plan '$plan'" ;;
  rotations) echo "$plan ci ci-r2 $(cat "$FAKE_M5_STATE/plan") pending" ;;
  *) exit 1 ;;
esac
SSH
chmod +x "$work/bin/ssh"
export PATH="$work/bin:$PATH"

vault() { node "$root/client/m5-keyvault.mjs" "$@" 2>&1 | tee -a "$work/output"; }
stored() { security find-generic-password -s "$1" -a ci-test -w; }
expect() { [ "$2" = "$3" ] || { echo "FAIL: $1" >&2; exit 1; }; echo "ok: $1"; }
a="hs_guest_$(printf 'A%.0s' {1..43})"
b="hs_guest_$(printf 'B%.0s' {1..43})"
main=gille-inference-minted
next=gille-inference-minted-next

vault mint --m5-host m5 --alias ci-test --tier guest --scope inference
expect "mint stored the key" "$(stored $main)" "$a"
vault rotate --m5-host m5 --alias ci-test
expect "rotate kept the current key" "$(stored $main)" "$a"
expect "rotate stored the replacement" "$(stored $next)" "$b"
vault abort --m5-host m5 --alias ci-test
if stored $next >/dev/null 2>&1; then echo "FAIL: abort left the replacement" >&2; exit 1; fi
vault rotate --m5-host m5 --alias ci-test
vault commit --m5-host m5 --alias ci-test
expect "commit moved the replacement" "$(stored $main)" "$b"
if stored $next >/dev/null 2>&1; then echo "FAIL: commit left the extra copy" >&2; exit 1; fi
printf '%s\n' "$a" | vault import --alias ci-test --replace
expect "import replaced the key" "$(stored $main)" "$a"
if vault rotate --m5-host m5 --alias ci-test; then echo "FAIL: import kept the old gateway name" >&2; exit 1; fi

vault copy --alias ci-test --clear-after 8 &
copy=$!
sleep 4
expect "copy filled the clipboard" "$(pbpaste)" "$a"
wait "$copy"
expect "copy cleared the clipboard" "$(pbpaste)" ""

vault copy --alias ci-test --clear-after 8 &
copy=$!
sleep 4
printf other | pbcopy
wait "$copy"
expect "copy left a newer clipboard alone" "$(pbpaste)" other

if grep -qE 'hs_guest_' "$work/output"; then echo "FAIL: a key was printed" >&2; exit 1; fi
echo "ok: no key was printed"
