/** LOCAL candidate entry point. Deliberately no file/envelope/provider/credential CLI input.
 * A reviewed real provider, durable root CAS and atomic no-replace publisher are not installed.
 *
 * BUILD MAPPING — CLOSED ENTRY (do not bundle as the live artifact):
 * This file, `scripts/accounted-host-issuer.ts`, is the closed entry: it
 * performs no host I/O, accepts no `--self-test` branch, and refuses with
 * `providers_unavailable`. It must NEVER be bundled as the release artifact
 * `accounted-host-issuer.mjs`. The live bundle is built only from
 * `scripts/accounted-host-issuer-live.ts` (the `-live` suffix is the live
 * marker, not a variant of this file); that entry alone binds the installed
 * `/opt/gille-inference-accounted/releases/<digest>/accounted-host-issuer.mjs`
 * path and implements `--self-test`. Selecting this file for the release
 * bundle would mis-bundle a closed refusal as the live issuer. There is no
 * in-repo bundler script for this mapping; the release process must select
 * the `-live` file explicitly by name.
 */
import { pathToFileURL } from "node:url";
import { issueAccountedHostAdmission } from "../src/homeserver/accounted-host-issuer.js";

export async function main(): Promise<number> {
  const result = await issueAccountedHostAdmission({}, undefined);
  process.stdout.write(JSON.stringify(result) + "\n");
  return 2;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
