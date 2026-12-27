import { M5ClientError, validateProfileConfig } from "./m5-client.mjs";
import { adminKeyCommand, isTouchError } from "./m5-admin-touch.mjs";
import {
  KEYCHAIN_SERVICE,
  assertSshTarget,
  createCommandRunner,
  liveKeyCommand,
  storeKeychainCredential,
} from "./m5-provision.mjs";

// INFER-602: guided overlap rotation of the dedicated owner/admin key that m5-auth reads.
// The plaintext replacement and the retiring credential live only in this process: they travel
// to Keychain on stdin and to the gateway in an Authorization header, never in argv, output,
// errors, or the returned summary.

export const OWNER_LOGICAL_ALIAS = "gateway-owner";
export const OWNER_KEYCHAIN_ACCOUNT = "gateway-owner";
const OWNER_KEY_PATTERN = /\bhs_owner_[A-Za-z0-9_-]+\b/g;
const PLAN_PATTERN = /^\s*plan: (rot_[A-Za-z0-9_-]+)\s*$/m;
const REPLACEMENT_PATTERN = /✓ staged 'gateway-owner' → replacement '(gateway-owner-r[0-9]+)'/;
const RETIRED_PATTERN = /^\s*retired: (.+)$/m;
const PROBE_PATH = "/v1/capabilities/learning-task";
const DEFAULT_OVERLAP_SECONDS = 3_600;
const PROBE_TIMEOUT_MS = 10_000;
// macOS may show an "allow access" dialog for Keychain reads and updates; the owner must have
// time to answer it (INFER-602: a 15 s bound expired before the dialog was answered).
export const KEYCHAIN_PROMPT_TIMEOUT_MS = 180_000;

function fail(code, message) {
  return new M5ClientError(code, message);
}

/** Validate an overlap the keystore accepts (60 s – 24 h) before any credential access. */
export function parseOverlapSeconds(raw) {
  if (raw === undefined) return DEFAULT_OVERLAP_SECONDS;
  if (!/^[0-9]{2,5}$/.test(raw)) throw fail("invalid_args", "--overlap must be whole seconds between 60 and 86400.");
  const value = Number(raw);
  if (value < 60 || value > 86_400) throw fail("invalid_args", "--overlap must be whole seconds between 60 and 86400.");
  return value;
}

function tailnetHostFor(sshTarget) {
  return sshTarget.includes("@") ? sshTarget.slice(sshTarget.indexOf("@") + 1) : sshTarget;
}

/** Same resolution as m5-auth: the live tailscale IPv4, else the MagicDNS name, on :8080. */
export async function resolveTailnetGatewayUrl(run, host) {
  let ip = "";
  try {
    const result = await run("tailscale", ["ip", "-4", host], { timeoutMs: 5_000 });
    if (result.code === 0) ip = result.stdout.split("\n")[0].trim();
  } catch {
    // Fall back to the MagicDNS name exactly as m5-auth does.
  }
  const chosen = /^[0-9]{1,3}(?:\.[0-9]{1,3}){3}$/.test(ip) ? ip : host;
  return `http://${chosen}:8080`;
}

async function readKeychainToken(run, account) {
  const result = await run("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account, "-w"], {
    timeoutMs: KEYCHAIN_PROMPT_TIMEOUT_MS,
  });
  if (result.code === 44) throw fail("keychain_item_missing", "The owner Keychain item is missing; use the recovery runbook instead.");
  if (result.code !== 0) throw fail("keychain_read_failed", `Keychain lookup failed (exit ${result.code}).`);
  const token = result.stdout.replace(/\r?\n$/, "");
  if (!/^hs_owner_[A-Za-z0-9_-]+$/.test(token)) {
    throw fail("keychain_item_invalid", "The owner Keychain item does not hold an owner credential; use the recovery runbook.");
  }
  return token;
}

/** Content-free authenticated probe; returns only an HTTP status or "unreachable". */
export async function probeStatus(fetchImpl, baseUrl, token) {
  try {
    const response = await fetchImpl(`${baseUrl}${PROBE_PATH}`, {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
      redirect: "manual",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    try { await response.body?.cancel(); } catch { /* the body is never read */ }
    return response.status;
  } catch {
    return "unreachable";
  }
}

const ok = (status) => typeof status === "number" && status >= 200 && status < 300;

function parseStage(stdout) {
  const plan = PLAN_PATTERN.exec(stdout)?.[1];
  const replacementAlias = REPLACEMENT_PATTERN.exec(stdout)?.[1];
  const tokens = [...stdout.matchAll(OWNER_KEY_PATTERN)].map((match) => match[0]);
  return { plan, replacementAlias, token: tokens.length === 1 ? tokens[0] : undefined };
}

/** Status of one plan from the sanitized `keys rotations` table, or undefined if absent. */
export function planStatusFromRotations(stdout, planId) {
  for (const line of stdout.split("\n")) {
    const columns = line.trim().split(/\s+/);
    if (columns[0] === planId && ["staged", "committed", "aborted"].includes(columns[3])) return columns[3];
  }
  return undefined;
}

function expiryFromList(stdout, alias) {
  for (const line of stdout.split("\n")) {
    const columns = line.trim().split(/\s+/);
    if (columns[0] === alias) {
      const iso = columns.find((value) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value));
      return iso;
    }
  }
  return undefined;
}

async function runAuthCheck(run, authHelper, publicGatewayUrl, tailnet) {
  const env = { ...process.env, M5_GATEWAY_URL: publicGatewayUrl };
  delete env.M5_OPENAI_BASE_URL;
  delete env.M5_BASE_URL;
  delete env.GILLE_KEYCHAIN_SERVICE;
  delete env.GILLE_KEYCHAIN_ACCOUNT;
  try {
    const result = await run(authHelper, tailnet ? ["--check", "--tailnet"] : ["--check"], {
      captureStdout: false,
      timeoutMs: 30_000,
      env,
    });
    return result.code;
  } catch {
    return "unavailable";
  }
}

/**
 * Rotate the dedicated gateway-owner credential with the overlap workflow:
 * stage → probe both paths → preflight → Keychain update → m5-auth checks → commit → retired 401.
 * Returns a sanitized summary only (aliases, plan id, expiry, statuses).
 */
export async function rotateOwnerKey({
  sshTarget,
  profileConfig,
  authHelper,
  overlapSeconds = DEFAULT_OVERLAP_SECONDS,
  yubikey = "daily",
  run = createCommandRunner(),
  fetch: fetchImpl = globalThis.fetch,
  log = () => {},
} = {}) {
  assertSshTarget(sshTarget);
  const { publicGatewayUrl } = validateProfileConfig(profileConfig);
  const tailnetGatewayUrl = await resolveTailnetGatewayUrl(run, tailnetHostFor(sshTarget));
  const paths = { public: publicGatewayUrl, tailnet: tailnetGatewayUrl };
  const summary = { logical_alias: OWNER_LOGICAL_ALIAS, steps: [] };
  const step = (name, detail) => {
    summary.steps.push(detail === undefined ? name : `${name}: ${detail}`);
    log(detail === undefined ? name : `${name}: ${detail}`);
  };

  // 1. The current credential must work on both paths before anything changes (source-of-truth
  //    drift is reconciled, never rotated over).
  log("reading the owner Keychain item; if macOS asks, allow access");
  let previous = await readKeychainToken(run, OWNER_KEYCHAIN_ACCOUNT);
  for (const [name, url] of Object.entries(paths)) {
    const status = await probeStatus(fetchImpl, url, previous);
    if (!ok(status)) {
      throw fail("current_credential_not_accepted", `The current owner credential is not accepted on the ${name} path (${status}); reconcile the gateway target before rotating. Nothing changed.`);
    }
  }
  step("current credential accepted", "public and tailnet");

  // 2. Stage an explicit owner/admin replacement; the predecessor stays active during overlap.
  //    If the gateway requires it, this is the one step that needs a YubiKey touch (INFER-341).
  let stageOut;
  try {
    stageOut = await adminKeyCommand(run, sshTarget, OWNER_LOGICAL_ALIAS, [
      "stage", "--alias", OWNER_LOGICAL_ALIAS, "--tier", "owner", "--scope", "admin", "--overlap", String(overlapSeconds),
    ], { yubikey, log });
  } catch (error) {
    // These happen before anything is staged, so the generic "result unknown" advice would mislead.
    if (isTouchError(error)) throw error;
    throw fail("stage_failed", "Staging failed or its result is unknown; run `keys rotations` on the M5 and abort any staged gateway-owner plan before retrying. Keychain unchanged.");
  }
  const staged = parseStage(stageOut);
  stageOut = undefined;
  if (!staged.plan) {
    throw fail("stage_output_invalid", "Staging returned no plan id; run `keys rotations` on the M5 and abort any staged gateway-owner plan. Keychain unchanged.");
  }
  summary.plan = staged.plan;
  const abort = async () => {
    try {
      const out = await liveKeyCommand(run, sshTarget, OWNER_LOGICAL_ALIAS, ["abort", "--plan", staged.plan]);
      return out.includes(`✓ aborted plan '${staged.plan}'`);
    } catch {
      return false;
    }
  };
  const abortAndThrow = async (code, message) => {
    const aborted = await abort();
    throw fail(
      aborted ? `${code}_aborted` : `${code}_abort_unknown`,
      `${message} ${aborted
        ? "The staged plan was aborted; the prior credential remains active."
        : `Abort could not be confirmed. The plan was not committed, so the prior credential (in Keychain) stays active; run \`keys rotations\` and \`keys abort --plan ${staged.plan}\` on the M5.`}`,
    );
  };
  if (!staged.token || !staged.replacementAlias) {
    await abortAndThrow("stage_output_invalid", "Staging did not return exactly one owner credential.");
  }
  const replacement = staged.token;
  summary.replacement_alias = staged.replacementAlias;
  step("staged", `${staged.replacementAlias} (overlap ${overlapSeconds}s)`);

  // 3. Gateway-observed proof on both paths before Keychain changes.
  for (const [name, url] of Object.entries(paths)) {
    const status = await probeStatus(fetchImpl, url, replacement);
    if (!ok(status)) {
      await abortAndThrow("replacement_probe_failed", `The replacement was not accepted on the ${name} path (${status}). Keychain unchanged.`);
    }
  }
  step("replacement accepted", "public and tailnet");
  try {
    const out = await liveKeyCommand(run, sshTarget, OWNER_LOGICAL_ALIAS, ["preflight", "--plan", staged.plan]);
    if (!out.includes("✓ replacement preflight passed")) throw new Error("no preflight marker");
  } catch {
    await abortAndThrow("preflight_failed", "Gateway preflight did not pass. Keychain unchanged.");
  }
  step("preflight passed");

  // 4. Keychain update through the prompt (stdin only), then the canonical m5-auth checks.
  // Restoration counts only when a read-back shows the prior value in Keychain.
  const restorePrevious = async () => {
    try {
      await storeKeychainCredential(run, OWNER_KEYCHAIN_ACCOUNT, previous, { update: true, timeoutMs: KEYCHAIN_PROMPT_TIMEOUT_MS });
      return (await readKeychainToken(run, OWNER_KEYCHAIN_ACCOUNT)) === previous;
    } catch {
      return false;
    }
  };
  // After Keychain may have changed: abort only once the prior value is confirmed back in
  // Keychain. Otherwise leave the plan staged so the replacement (possibly the only Keychain
  // value) stays valid, and report it for recovery.
  const restoreThenAbort = async (code, message) => {
    if (await restorePrevious()) {
      await abortAndThrow(code, `${message} The prior credential was restored to Keychain.`);
    }
    throw fail(
      `${code}_restore_failed`,
      `${message} Restoring the prior Keychain value could not be confirmed, so plan ${staged.plan} was left staged and both credentials stay active. Check which value Keychain holds (m5-auth --check), then commit or abort the plan on the M5.`,
    );
  };
  log("updating the owner Keychain item now; if macOS asks, allow access (up to 3 minutes)");
  try {
    await storeKeychainCredential(run, OWNER_KEYCHAIN_ACCOUNT, replacement, { update: true, timeoutMs: KEYCHAIN_PROMPT_TIMEOUT_MS });
    if ((await readKeychainToken(run, OWNER_KEYCHAIN_ACCOUNT)) !== replacement) throw new Error("read-back mismatch");
  } catch {
    await restoreThenAbort("keychain_store_failed", "Keychain update failed.");
  }
  step("keychain updated");
  for (const tailnet of [false, true]) {
    const code = await runAuthCheck(run, authHelper, publicGatewayUrl, tailnet);
    if (code !== 0) {
      await restoreThenAbort("m5_auth_check_failed", `m5-auth --check${tailnet ? " --tailnet" : ""} returned ${code}.`);
    }
  }
  summary.m5_auth_check = { public: 0, tailnet: 0 };
  step("m5-auth --check", "public 0, tailnet 0");

  // 5. Commit inside the overlap. An ambiguous result is settled only by the keystore's own plan
  //    state, never by a probe (a 401 could come from a different gateway or an unrelated revoke).
  let committedOut = "";
  let commitConfirmed = false;
  try {
    committedOut = await liveKeyCommand(run, sshTarget, OWNER_LOGICAL_ALIAS, ["commit", "--plan", staged.plan]);
    commitConfirmed = committedOut.includes(`✓ committed plan '${staged.plan}'`);
  } catch {
    commitConfirmed = false;
  }
  if (commitConfirmed) {
    const retired = RETIRED_PATTERN.exec(committedOut)?.[1];
    if (retired) summary.retired_aliases = retired.split(",").map((value) => value.trim()).filter(Boolean);
    step("committed", summary.retired_aliases?.join(", "));
  } else {
    let planStatus;
    try {
      planStatus = planStatusFromRotations(
        await liveKeyCommand(run, sshTarget, OWNER_LOGICAL_ALIAS, ["rotations"]),
        staged.plan,
      );
    } catch {
      planStatus = undefined;
    }
    if (planStatus === "committed") {
      step("committed", "confirmed from the keystore's plan state after ambiguous commit output");
    } else if (planStatus === "staged") {
      await restoreThenAbort("commit_failed", "Commit did not complete; the plan is still staged.");
    } else {
      // Unknown outcome: the replacement is valid whether or not the plan committed (a staged
      // replacement stays active), so Keychain keeps it and nothing is aborted blindly.
      throw fail(
        "commit_unknown",
        `The commit outcome of plan ${staged.plan} could not be confirmed (plan state: ${planStatus ?? "unreadable"}). Keychain holds the replacement, which passed both m5-auth checks and is valid in either state. Run \`keys rotations\` on the M5: commit the plan if it is still staged, then re-check the retired credential.`,
      );
    }
  }

  // 6. Retired-credential proof on both paths. If it fails, reconcile Keychain explicitly.
  summary.retired_probe = {};
  for (const [name, url] of Object.entries(paths)) {
    summary.retired_probe[name] = await probeStatus(fetchImpl, url, previous);
  }
  if (summary.retired_probe.public !== 401 || summary.retired_probe.tailnet !== 401) {
    const replacementProbe = {};
    for (const [name, url] of Object.entries(paths)) replacementProbe[name] = await probeStatus(fetchImpl, url, replacement);
    const retiredStatus = `public ${summary.retired_probe.public}, tailnet ${summary.retired_probe.tailnet}`;
    let keychainState;
    if (ok(replacementProbe.public) && ok(replacementProbe.tailnet)) {
      keychainState = "Keychain keeps the committed replacement, which is accepted on both paths.";
    } else if (ok(summary.retired_probe.public) && ok(summary.retired_probe.tailnet)) {
      const restored = await restorePrevious();
      keychainState = restored
        ? `The replacement is no longer accepted on both paths (public ${replacementProbe.public}, tailnet ${replacementProbe.tailnet}) while the retired credential is, so the retired credential was restored to Keychain.`
        : "Neither Keychain value could be confirmed; use the recovery runbook.";
    } else {
      keychainState = `Keychain keeps the replacement (public ${replacementProbe.public}, tailnet ${replacementProbe.tailnet}); neither credential works on both paths, so use the recovery runbook with an independent owner/admin credential.`;
    }
    previous = undefined;
    throw fail(
      "retired_credential_not_rejected",
      `The rotation committed but the retired credential was not rejected on both paths (${retiredStatus}); a path may reach a different gateway or keystore. ${keychainState}`,
    );
  }
  previous = undefined;
  step("retired credential rejected", "public 401, tailnet 401");

  // 7. Non-secret expiry of the new key from the redacted inventory.
  try {
    const listOut = await liveKeyCommand(run, sshTarget, OWNER_LOGICAL_ALIAS, ["list"]);
    summary.expires_at = expiryFromList(listOut, summary.replacement_alias) ?? null;
  } catch {
    summary.expires_at = null;
  }
  summary.status = "rotated";
  return summary;
}
