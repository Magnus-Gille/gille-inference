# iCloud Keychain spike (INFER-589)

Throwaway spike, not production. Question: does a synchronizable internet password written by
our own signed code (a) sync to iPhone, (b) show up in the macOS Passwords app?

Run on the Mac (needs Xcode CLT, Apple Developer account, a macOS dev provisioning profile
for BUNDLE_ID). `./build.sh` (see header), then:

    printf %s "dummy-secret-123" | build/KeychainSpike.app/Contents/MacOS/keychain-spike m5.gille.ai spike-test

Expect stderr `status=0 readback=0 match=true`; -34018 means entitlement/profile mismatch.
Then check: Keychain Access > iCloud, Passwords app (Mac + iPhone). Use a dummy secret only.
Cleanup: delete the entry in Keychain Access/Passwords (deletes propagate to all devices).
Not compiled or run in the cloud container (no macOS/Swift here).
