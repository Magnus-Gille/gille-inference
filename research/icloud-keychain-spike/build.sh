#!/usr/bin/env bash
# Build + sign the spike as a minimal .app bundle (macOS only). Run on the Mac.
# Prereq: an App ID <BUNDLE_ID> in developer.apple.com (Keychain Sharing not needed for the
# default group) and a macOS *Development* provisioning profile for it that includes this Mac,
# downloaded to PROFILE. Usage: TEAM=ABCDE12345 BUNDLE_ID=ai.gille.keychainspike \
#   PROFILE=~/Downloads/spike.provisionprofile SIGN_ID="Apple Development: Name (XXXX)" ./build.sh
set -euo pipefail
: "${TEAM:?}" "${BUNDLE_ID:?}" "${PROFILE:?}" "${SIGN_ID:?}"
cd "$(dirname "$0")"
APP=build/KeychainSpike.app
rm -rf build && mkdir -p "$APP/Contents/MacOS"
swiftc -O KeychainSpike.swift -o "$APP/Contents/MacOS/keychain-spike"
sed "s/__BUNDLE_ID__/$BUNDLE_ID/g" Info.plist > "$APP/Contents/Info.plist"
cp "$PROFILE" "$APP/Contents/embedded.provisionprofile"
sed -e "s/__TEAM__/$TEAM/g" -e "s/__BUNDLE_ID__/$BUNDLE_ID/g" entitlements.plist > build/ent.plist
codesign --force --options runtime --entitlements build/ent.plist --sign "$SIGN_ID" "$APP"
codesign -dv --entitlements - "$APP" 2>&1 | head -20
echo "built $APP"
echo 'test: printf %s "dummy-secret-123" | '"$APP"'/Contents/MacOS/keychain-spike m5.gille.ai spike-test'
