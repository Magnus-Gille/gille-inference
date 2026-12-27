#!/usr/bin/env node
/**
 * m5-keyvault — mint or rotate a gateway key on the M5 and put it straight into the macOS login
 * Keychain, so the operator never copies a secret by hand (INFER-588).
 *
 * Secret handling: a key travels M5 -> ssh stdout -> this process -> `security -i` stdin. It is
 * never put in argv, a file, the terminal or a log; only a short SHA-256 fingerprint is printed.
 *
 * Rotation overlaps: `rotate` stages a replacement next to the current key, `commit` retires the
 * old key once the consumer has used the new one, and `abort` withdraws the replacement. The
 * gateway-owner key has its own ceremony (`m5 rotate-owner`) and is refused here.
 *
 * Items land in the login Keychain, which does not sync to iCloud or show in the Passwords app.
 * `copy` puts a key on the clipboard, marked concealed, and clears it again.
 */
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  assertSshTarget,
  createCommandRunner,
  keychainItemExists,
  liveKeyCommand,
  revokeWithRetries,
  storeKeychainCredential,
} from "./m5-provision.mjs";
import { adminKeyCommand, assertYubikey, isTouchError } from "./m5-admin-touch.mjs";
import { KEYCHAIN_PROMPT_TIMEOUT_MS, OWNER_LOGICAL_ALIAS, planStatusFromRotations } from "./m5-rotate-owner.mjs";
import { M5ClientError, redactText } from "./m5-client.mjs";

export const VAULT_SERVICE = "gille-inference-minted";
/** A staged replacement waits here, so the current key stays untouched until `commit`. */
export const NEXT_SERVICE = "gille-inference-minted-next";

const DEFAULT_OVERLAP_SECONDS = 86_400;
const MAX_STDIN_BYTES = 4_096;
// Lowercase as the Keychain store requires; 48 leaves room for the "-<timestamp>" gateway suffix.
const ALIAS = /^[a-z][a-z0-9_-]{0,47}$/;
const GATEWAY_ALIAS = /^[A-Za-z][A-Za-z0-9_-]{0,79}$/;
const PLAN_ID = /^rot_[A-Za-z0-9_-]{16}$/;
const KEY = /(?<![A-Za-z0-9_-])hs_(?:owner|guest)_[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g;
// Values reach a remote shell through ssh, so they may not contain anything it would interpret.
const SAFE_VALUE = /^[A-Za-z0-9_,.-]{1,200}$/;
const LIMIT_FLAGS = ["ttl", "models", "credits", "rpm", "tpm", "daily", "parallel"];
const COMMAND_FLAGS = {
  mint: ["alias", "m5-host", "tier", "scope", "yubikey", ...LIMIT_FLAGS],
  rotate: ["alias", "m5-host", "gateway-alias", "overlap", "yubikey", ...LIMIT_FLAGS],
  commit: ["alias", "m5-host", "plan"],
  abort: ["alias", "m5-host", "plan"],
  import: ["alias", "gateway-alias", "replace"],
  copy: ["alias", "next", "clear-after"],
};
const BOOLEAN_FLAGS = new Set(["replace", "next"]);

const USAGE = `usage:
  m5-keyvault mint   --m5-host H --alias A --tier owner|guest --scope S [--ttl N --models a,b ...]
                     [--yubikey daily|backup]   which key to touch, if the M5 asks (admin keys)
  m5-keyvault rotate --m5-host H --alias A [--gateway-alias G] [--overlap ${DEFAULT_OVERLAP_SECONDS}] [--ttl N ...]
  m5-keyvault commit --m5-host H --alias A [--plan P]   retire the old key once the new one is in use
  m5-keyvault abort  --m5-host H --alias A [--plan P]   withdraw the staged key; the old one stays
  m5-keyvault import --alias A [--gateway-alias G] [--replace]   key on stdin
  m5-keyvault copy   --alias A [--next] [--clear-after 30]       concealed clipboard, auto-cleared
`;

const CONCEAL_SCRIPT = `ObjC.import('AppKit');
const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
const s = $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding);
const pb = $.NSPasteboard.generalPasteboard;
pb.prepareForNewContentsWithOptions(1); // this Mac only: not offered through Universal Clipboard
pb.setStringForType(s, 'public.utf8-plain-text');
pb.setStringForType('', 'org.nspasteboard.ConcealedType');
String(pb.changeCount);`;

// JXA returns an NSInteger as a string, so compare as numbers; then confirm that it was cleared.
const clearScript = (count) => `ObjC.import('AppKit');
const pb = $.NSPasteboard.generalPasteboard;
let result = 'changed';
if (Number(pb.changeCount) === ${count}) {
  pb.clearContents;
  result = Number(pb.changeCount) === ${count} ? 'failed' : 'cleared';
}
result;`;

function fail(code, message) {
  return new M5ClientError(code, message);
}

export function fingerprint(token) {
  return createHash("sha256").update(token).digest("hex").slice(0, 12);
}

/**
 * Keep running on Ctrl-C or a closed terminal while a key is half-way: the interrupted child fails,
 * and the normal failure path revokes, withdraws or clears. `interrupted` resolves on the signal.
 */
async function holdSignals(body) {
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  let onSignal;
  const interrupted = new Promise((resolve) => { onSignal = resolve; });
  for (const signal of signals) process.on(signal, onSignal);
  try {
    return await body(interrupted);
  } finally {
    for (const signal of signals) process.removeListener(signal, onSignal);
  }
}

async function waitOrInterrupt(ms, interrupted) {
  let timer;
  await Promise.race([new Promise((resolve) => { timer = setTimeout(resolve, ms); }), interrupted]);
  clearTimeout(timer);
}

function onlyKey(text) {
  const found = [...new Set([...String(text).matchAll(KEY)].map((match) => match[0]))];
  if (found.length !== 1) throw fail("key_output_invalid", "Expected exactly one gateway key in the input.");
  return found[0];
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (command === undefined || command === "help" || command === "--help" || command === "-h") {
    return { command: "help", flags: {} };
  }
  const allowed = Object.hasOwn(COMMAND_FLAGS, command) ? COMMAND_FLAGS[command] : undefined;
  // Unexpected arguments are never echoed: one could be a pasted key.
  if (!allowed) throw fail("invalid_args", "Unknown command; run m5-keyvault help.");
  const flags = {};
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    const name = arg.startsWith("--") ? arg.slice(2) : undefined;
    if (name === undefined || !allowed.includes(name)) {
      throw fail("invalid_args", `Argument ${index + 1} is not a flag that ${command} accepts; run m5-keyvault help.`);
    }
    if (Object.hasOwn(flags, name)) throw fail("invalid_args", `--${name} may be given only once.`);
    if (BOOLEAN_FLAGS.has(name)) {
      flags[name] = true;
      continue;
    }
    index += 1;
    const value = rest[index];
    if (value === undefined || value.startsWith("--") || (name !== "m5-host" && !SAFE_VALUE.test(value))) {
      throw fail("invalid_args", `--${name} needs a simple value.`);
    }
    flags[name] = value;
  }
  if (!ALIAS.test(flags.alias ?? "")) {
    throw fail("invalid_alias", "--alias must be 1-48 lowercase letters, digits, '-' and '_', starting with a letter.");
  }
  if (flags["gateway-alias"] !== undefined && !GATEWAY_ALIAS.test(flags["gateway-alias"])) {
    throw fail("invalid_alias", "--gateway-alias is not a gateway key name.");
  }
  if (flags.plan !== undefined && !PLAN_ID.test(flags.plan)) throw fail("invalid_args", "--plan is not a rotation plan id.");
  if (flags.yubikey !== undefined) assertYubikey(flags.yubikey);
  if (allowed.includes("m5-host")) assertSshTarget(flags["m5-host"]);
  return { command, flags };
}

function wholeNumber(raw, fallback, { flag, min, max }) {
  if (raw === undefined) return fallback;
  const value = /^[0-9]{1,6}$/.test(raw) ? Number(raw) : Number.NaN;
  if (!(value >= min && value <= max)) throw fail("invalid_args", `--${flag} must be whole seconds from ${min} to ${max}.`);
  return value;
}

const itemExists = (run, alias, service) =>
  keychainItemExists(run, alias, { service, timeoutMs: KEYCHAIN_PROMPT_TIMEOUT_MS });

async function readKey(run, alias, service) {
  const result = await run("security", ["find-generic-password", "-s", service, "-a", alias, "-w"], { timeoutMs: KEYCHAIN_PROMPT_TIMEOUT_MS });
  if (result.code === 44) throw fail("keychain_item_missing", `Keychain has no item '${alias}' (service ${service}).`);
  if (result.code !== 0) throw fail("keychain_read_failed", `Keychain read failed (exit ${result.code}).`);
  return onlyKey(result.stdout);
}

/** Non-secret notes kept in the item comment: which gateway key it is and any staged plan. */
async function readNotes(run, alias, service) {
  // Without -w or -g, `security` prints the attributes only, never the key.
  const result = await run("security", ["find-generic-password", "-s", service, "-a", alias], { timeoutMs: KEYCHAIN_PROMPT_TIMEOUT_MS });
  if (result.code !== 0) return {};
  const comment = /"icmt"<blob>="([^"]*)"/.exec(result.stdout)?.[1] ?? "";
  const notes = Object.fromEntries(comment.split(",").map((part) => part.split("=", 2)));
  return {
    ...(GATEWAY_ALIAS.test(notes.gateway ?? "") ? { gateway: notes.gateway } : {}),
    ...(PLAN_ID.test(notes.plan ?? "") ? { plan: notes.plan } : {}),
  };
}

function comment({ gateway, plan }) {
  const parts = [gateway && `gateway=${gateway}`, plan && `plan=${plan}`].filter(Boolean);
  // Always a value: an update without one would leave the previous key's notes in place.
  return parts.length > 0 ? parts.join(",") : "unrecorded";
}

async function store(run, alias, token, { service, update = false, notes = {} }) {
  await storeKeychainCredential(run, alias, token, {
    update,
    service,
    comment: comment(notes),
    timeoutMs: KEYCHAIN_PROMPT_TIMEOUT_MS,
  });
  if ((await readKey(run, alias, service)) !== token) throw fail("keychain_verify_failed", "Keychain read-back did not match.");
}

async function removeNext(run, alias) {
  const result = await run("security", ["delete-generic-password", "-s", NEXT_SERVICE, "-a", alias], {
    captureStdout: false,
    timeoutMs: KEYCHAIN_PROMPT_TIMEOUT_MS,
  });
  return result.code === 0 || result.code === 44;
}

export function concealedCopy(run, token, seconds, options) {
  return holdSignals((interrupted) => copyAndClear(run, token, seconds, interrupted, options));
}

async function copyAndClear(run, token, seconds, interrupted, { wait = waitOrInterrupt } = {}) {
  let set;
  try {
    set = await run("osascript", ["-l", "JavaScript", "-e", CONCEAL_SCRIPT], { input: token, timeoutMs: 10_000 });
  } catch {
    throw fail("clipboard_failed", "The clipboard step did not finish; clear the clipboard by copying something else.");
  }
  const count = Number.parseInt(set.stdout.trim(), 10);
  if (set.code !== 0 || !Number.isSafeInteger(count)) {
    throw fail("clipboard_failed", "Could not confirm the clipboard; clear it by copying something else.");
  }
  let result;
  try {
    await wait(seconds * 1_000, interrupted);
  } finally {
    try {
      result = (await run("osascript", ["-l", "JavaScript", "-e", clearScript(count)], { timeoutMs: 10_000 })).stdout.trim();
    } catch {
      // Reported below.
    }
  }
  if (result !== "cleared" && result !== "changed") {
    throw fail("clipboard_not_cleared", "The key may still be on the clipboard; copy something else now.");
  }
  return result;
}

async function planStatus(run, host, alias, plan) {
  try {
    return planStatusFromRotations(await liveKeyCommand(run, host, alias, ["rotations"]), plan);
  } catch {
    return undefined;
  }
}

async function abortPlan(run, host, alias, plan) {
  try {
    if ((await liveKeyCommand(run, host, alias, ["abort", "--plan", plan])).includes(`✓ aborted plan '${plan}'`)) return "aborted";
  } catch {
    // An unclear answer is settled by the keystore's own plan state.
  }
  return planStatus(run, host, alias, plan);
}

/** Used only if the gateway requires a YubiKey touch, which it does for admin keys (INFER-341). */
const touchOptions = (flags, out) => ({ yubikey: flags.yubikey ?? "daily", log: (line) => out(`${line}\n`) });

async function mint({ run, flags, wait, now, out }) {
  const { alias, tier, scope, "m5-host": host } = flags;
  if (tier !== "owner" && tier !== "guest") throw fail("invalid_args", "mint needs --tier owner|guest.");
  // The gateway's default for an owner key is admin; authority must be chosen, not defaulted.
  if (scope === undefined) throw fail("invalid_args", "mint needs an explicit --scope.");
  if (await itemExists(run, alias, VAULT_SERVICE)) {
    throw fail("keychain_item_exists", `Keychain already has '${alias}'; use rotate, or pick another alias.`);
  }
  // A unique gateway alias, so a failed mint can only ever revoke the key it created.
  const gateway = `${alias}-${now().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "")}`;
  const args = ["mint", "--alias", gateway, "--tier", tier, "--scope", scope];
  for (const name of LIMIT_FLAGS) if (flags[name] !== undefined) args.push(`--${name}`, flags[name]);
  out(`minting gateway key ${gateway}; if this stops without a result, revoke that alias on the M5\n`);
  let token;
  try {
    token = onlyKey(await adminKeyCommand(run, host, gateway, args, touchOptions(flags, out)));
    if (!token.startsWith(`hs_${tier}_`)) throw fail("key_output_invalid", "The minted key has the wrong tier.");
    await store(run, alias, token, { service: VAULT_SERVICE, notes: { gateway } });
  } catch (error) {
    if (isTouchError(error)) throw error; // refused before anything was minted
    const revoked = await revokeWithRetries(run, host, gateway, { wait });
    throw fail(
      revoked ? "mint_failed_revoked" : "mint_failed_revocation_unknown",
      `${token === undefined ? "Mint" : "Keychain storage"} failed (${redactText(error.message, token ? [token] : [])}). Gateway key '${gateway}' ${revoked
        ? "was revoked."
        : "could not be confirmed revoked, or was never created; check `keys list` on the M5."}${token === undefined ? "" : ` If Keychain now has '${alias}', it holds that key; delete it before trying again.`}`,
    );
  }
  out(`✓ minted '${alias}' into Keychain (service ${VAULT_SERVICE}), fingerprint ${fingerprint(token)}, gateway alias ${gateway}\n`);
}

async function rotate({ run, flags, out }) {
  const { alias, "m5-host": host } = flags;
  const overlap = wholeNumber(flags.overlap, DEFAULT_OVERLAP_SECONDS, { flag: "overlap", min: 60, max: 86_400 });
  const gateway = flags["gateway-alias"] ?? (await readNotes(run, alias, VAULT_SERVICE)).gateway;
  if (!gateway) {
    throw fail("gateway_alias_required", `Keychain does not record which gateway key '${alias}' is; pass --gateway-alias: its full LOGICAL name, or its ALIAS if it was never rotated (\`keys list\` shortens both).`);
  }
  if (new RegExp(`^${OWNER_LOGICAL_ALIAS}(?:-r[0-9]+)?$`).test(gateway)) {
    throw fail("owner_key_refused", "The gateway owner key is rotated with `m5 rotate-owner`.");
  }
  if (await itemExists(run, alias, NEXT_SERVICE)) {
    throw fail("rotation_pending", `'${alias}' already has a staged replacement; run commit or abort first.`);
  }
  const args = ["stage", "--alias", gateway, "--overlap", String(overlap)];
  for (const name of LIMIT_FLAGS) if (flags[name] !== undefined) args.push(`--${name}`, flags[name]);
  let staged;
  try {
    staged = await adminKeyCommand(run, host, gateway, args, touchOptions(flags, out));
  } catch (error) {
    if (isTouchError(error)) throw error; // refused before anything was staged
    throw fail("stage_failed", `Staging failed or its result is unknown (${redactText(error.message)}). The current key still works. Check \`keys rotations\` on the M5 and abort any staged '${gateway}' plan before retrying.`);
  }
  const plan = /^\s*plan: (\S+)\s*$/m.exec(staged)?.[1];
  if (!PLAN_ID.test(plan ?? "")) {
    throw fail("stage_output_invalid", `Staging returned no plan id. The current key still works. Check \`keys rotations\` on the M5 and abort any staged '${gateway}' plan.`);
  }
  let token;
  try {
    token = onlyKey(staged);
    await store(run, alias, token, { service: NEXT_SERVICE, notes: { gateway, plan } });
  } catch (error) {
    const aborted = (await abortPlan(run, host, gateway, plan)) === "aborted";
    // Remove a replacement that was written but could not be read back.
    let removed = false;
    if (aborted) try { removed = await removeNext(run, alias); } catch { /* reported below */ }
    throw fail(
      aborted ? "rotate_failed_aborted" : "rotate_failed_abort_unknown",
      `Storing the replacement failed (${redactText(error.message, token ? [token] : [])}). The current key still works. ${aborted
        ? `The replacement was withdrawn.${removed ? "" : ` Delete the Keychain item '${alias}' (service ${NEXT_SERVICE}) if it exists.`}`
        : `Plan ${plan} could not be confirmed aborted; run abort --plan ${plan}.`}`,
    );
  }
  out(`✓ staged a replacement for '${alias}', fingerprint ${fingerprint(token)}, plan ${plan}\n` +
    "  The current key keeps working. Hand over the new one with `copy --next`, let the consumer make\n" +
    `  a successful call with it, then run commit within ${overlap} seconds. abort withdraws it.\n`);
}

async function pendingPlan(run, flags) {
  const notes = await readNotes(run, flags.alias, NEXT_SERVICE);
  if (flags.plan !== undefined && notes.plan !== undefined && flags.plan !== notes.plan) {
    throw fail("plan_mismatch", `Keychain's staged replacement for '${flags.alias}' belongs to plan ${notes.plan}, not the plan given.`);
  }
  const plan = flags.plan ?? notes.plan;
  if (!plan) throw fail("no_rotation", `'${flags.alias}' has no staged replacement in Keychain; pass --plan to name one.`);
  return { plan, gateway: notes.gateway };
}

async function commit({ run, flags, out }) {
  const { alias, "m5-host": host } = flags;
  const { plan, gateway } = await pendingPlan(run, flags);
  // Read first: the old key must not be retired unless its replacement is in hand.
  const token = await readKey(run, alias, NEXT_SERVICE);
  // A rerun after an interrupted commit continues with the Keychain step.
  if ((await planStatus(run, host, alias, plan)) !== "committed") {
    let reason = "";
    try {
      await liveKeyCommand(run, host, alias, ["preflight", "--plan", plan]);
      await liveKeyCommand(run, host, alias, ["commit", "--plan", plan]);
    } catch (error) {
      reason = ` (${redactText(error.message, [token])})`;
    }
    const status = await planStatus(run, host, alias, plan);
    if (status !== "committed") {
      throw fail(
        status === undefined ? "commit_unknown" : "commit_refused",
        `Plan ${plan} is ${status ?? "in an unknown state"}${reason}. Keychain is unchanged. ${status === "staged"
          ? "Both keys work; the consumer must have made a successful call with the new key before commit."
          : "Check `keys rotations` on the M5, then run commit again."}`,
      );
    }
  }
  try {
    await store(run, alias, token, { service: VAULT_SERVICE, update: true, notes: { gateway } });
  } catch (error) {
    throw fail("keychain_store_failed", `The old key is retired, but moving the new one failed (${redactText(error.message, [token])}). It is safe in Keychain service ${NEXT_SERVICE}; run commit again.`);
  }
  const removed = await removeNext(run, alias);
  out(`✓ committed: '${alias}' in Keychain is now the new key, fingerprint ${fingerprint(token)}; the old key is retired\n${removed
    ? ""
    : `  The extra copy in service ${NEXT_SERVICE} could not be removed; run commit again.\n`}`);
}

async function abort({ run, flags, out }) {
  const { alias, "m5-host": host } = flags;
  const { plan } = await pendingPlan(run, flags);
  const status = await abortPlan(run, host, alias, plan);
  if (status === "committed") throw fail("already_committed", `Plan ${plan} is already committed; run commit to finish in Keychain.`);
  if (status !== "aborted") throw fail("abort_unknown", `Plan ${plan} could not be confirmed aborted; nothing changed in Keychain. Try again.`);
  if (!(await removeNext(run, alias))) {
    throw fail("keychain_delete_failed", `Plan ${plan} is aborted, but its key is still in Keychain service ${NEXT_SERVICE}; run abort again.`);
  }
  out(`✓ aborted plan ${plan}; the replacement is revoked and the current key for '${alias}' still works\n`);
}

async function importKey({ run, flags, readStdin, out }) {
  const { alias } = flags;
  const token = onlyKey(await readStdin());
  if (!flags.replace && await itemExists(run, alias, VAULT_SERVICE)) {
    throw fail("keychain_item_exists", `Keychain already has '${alias}'; pass --replace to overwrite it.`);
  }
  await store(run, alias, token, {
    service: VAULT_SERVICE,
    update: flags.replace === true,
    notes: { gateway: flags["gateway-alias"] },
  });
  out(`✓ stored '${alias}' in Keychain, fingerprint ${fingerprint(token)}. Delete the source copy now.\n`);
}

async function copy({ run, flags, wait, out }) {
  const seconds = wholeNumber(flags["clear-after"], 30, { flag: "clear-after", min: 5, max: 300 });
  const token = await readKey(run, flags.alias, flags.next ? NEXT_SERVICE : VAULT_SERVICE);
  out(`copying '${flags.alias}' (fingerprint ${fingerprint(token)}) for ${seconds} s; paste it now\n`);
  const result = await concealedCopy(run, token, seconds, { wait });
  out(result === "cleared" ? "✓ clipboard cleared\n" : "✓ something else was copied meanwhile; that was left in place\n");
}

const COMMANDS = { mint, rotate, commit, abort, import: importKey, copy };

export async function runKeyvault(argv, {
  run = createCommandRunner(),
  readStdin = readProcessStdin,
  out = (text) => process.stdout.write(text),
  wait,
  now = () => new Date(),
} = {}) {
  const { command, flags } = parseArgs(argv);
  if (command === "help") {
    out(USAGE);
    return 0;
  }
  const execute = () => COMMANDS[command]({ run, flags, readStdin, out, wait, now });
  // Only these two leave a new key behind. Elsewhere Ctrl-C must stop at once: commit in particular
  // may not go on to retire the old key, and both commit and abort can simply be run again.
  await (command === "mint" || command === "rotate" ? holdSignals(execute) : execute());
  return 0;
}

async function readProcessStdin() {
  if (process.stdin.isTTY) throw fail("stdin_required", "Pipe the key on stdin.");
  let size = 0;
  const chunks = [];
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > MAX_STDIN_BYTES) throw fail("stdin_too_large", "Input too large.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runKeyvault(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error) => {
      process.stderr.write(`m5-keyvault: ${redactText(error instanceof Error ? error.message : String(error))}\n`);
      process.exitCode = 1;
    },
  );
}
