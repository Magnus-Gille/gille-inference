#!/usr/bin/env node
/**
 * m5-keyvault — mint (or rotate) a gateway key on the M5 and put it straight into the macOS
 * login Keychain, so the operator never copies a secret by hand (INFER-588).
 *
 * Secret handling: the key travels only M5 -> ssh stdout -> this process memory -> `security`
 * stdin (via a pty, same proven path as m5-provision). It is never put in argv, a file, the
 * terminal or a log; only a short SHA-256 fingerprint is printed.
 *
 * Note: items land in the login Keychain (service `gille-inference-minted`), which does NOT
 * sync to iCloud or show in the Passwords app. `copy` places the key on the clipboard marked
 * concealed and clears it again, for pasting into the Passwords app or handing over.
 */
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  assertSshTarget,
  createCommandRunner,
  keychainItemExists,
  liveKeyCommand,
  revokeWithRetries,
  storeKeychainCredential,
} from "./m5-provision.mjs";
import { M5ClientError, redactText } from "./m5-client.mjs";

export const VAULT_SERVICE = "gille-inference-minted";
const ALIAS = /^[a-z][a-z0-9_-]{0,63}$/i;
const KEY = /(?<![A-Za-z0-9_-])hs_(?:owner|guest)_[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g;
const SAFE_VALUE = /^[A-Za-z0-9_,.-]{1,200}$/;
const MINT_FLAGS = ["scope", "ttl", "models", "credits", "rpm", "tpm", "daily", "parallel"];
const KNOWN_FLAGS = new Set(["alias", "m5-host", "tier", "replace", "clear-after", ...MINT_FLAGS]);
const MAX_STDIN_BYTES = 4096;

const CONCEAL_SCRIPT = `ObjC.import('AppKit');
const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
const s = $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding);
const pb = $.NSPasteboard.generalPasteboard;
pb.clearContents;
pb.setStringForType(s, 'public.utf8-plain-text');
pb.setStringForType('', 'org.nspasteboard.ConcealedType');
String(pb.changeCount);`;

const clearScript = (count) => `ObjC.import('AppKit');
const pb = $.NSPasteboard.generalPasteboard;
if (pb.changeCount === ${count}) { pb.clearContents; }
'ok';`;

export function fingerprint(token) {
  return createHash("sha256").update(token).digest("hex").slice(0, 12);
}

function assertAlias(alias) {
  if (typeof alias !== "string" || !ALIAS.test(alias)) {
    throw new M5ClientError("invalid_alias", "--alias must be a short name of letters, digits, '-' and '_'.");
  }
}

function onlyKey(text) {
  const found = [...new Set([...String(text).matchAll(KEY)].map((m) => m[0]))];
  if (found.length !== 1) throw new M5ClientError("key_output_invalid", "Expected exactly one gateway key in the input.");
  return found[0];
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (!arg.startsWith("--")) throw new M5ClientError("invalid_args", `Unexpected argument '${arg}'.`);
    const name = arg.slice(2);
    if (!KNOWN_FLAGS.has(name)) throw new M5ClientError("invalid_args", `Unknown flag --${name}.`);
    if (name === "replace") { flags.replace = true; continue; }
    const value = rest[++i];
    if (value === undefined || value.startsWith("--") || (!SAFE_VALUE.test(value) && name !== "m5-host")) {
      throw new M5ClientError("invalid_args", `--${name} needs a simple value.`);
    }
    flags[name] = value;
  }
  return { command, flags };
}

async function readKeychain(run, alias) {
  const result = await run("security", ["find-generic-password", "-s", VAULT_SERVICE, "-a", alias, "-w"], { timeoutMs: 5_000 });
  if (result.code === 44) throw new M5ClientError("keychain_item_missing", `No Keychain item for '${alias}'.`);
  if (result.code !== 0) throw new M5ClientError("keychain_read_failed", `Keychain read failed (exit ${result.code}).`);
  return onlyKey(result.stdout);
}

export async function concealedCopy(run, token, clearAfterSeconds = 30, wait = (ms) => new Promise((r) => setTimeout(r, ms)), notify = () => {}) {
  const set = await run("osascript", ["-l", "JavaScript", "-e", CONCEAL_SCRIPT], { input: token, timeoutMs: 10_000 });
  const count = Number.parseInt(set.stdout.trim(), 10);
  if (set.code !== 0 || !Number.isSafeInteger(count)) throw new M5ClientError("clipboard_failed", "Could not place the key on the clipboard.");
  notify();
  try {
    await wait(clearAfterSeconds * 1000);
  } finally {
    await run("osascript", ["-l", "JavaScript", "-e", clearScript(count)], { timeoutMs: 10_000 });
  }
}

async function store(run, alias, token, { replace }) {
  if (replace) {
    const del = await run("security", ["delete-generic-password", "-s", VAULT_SERVICE, "-a", alias], { captureStdout: false, timeoutMs: 5_000 });
    if (del.code !== 0 && del.code !== 44) throw new M5ClientError("keychain_replace_failed", `Could not remove the old Keychain item (exit ${del.code}).`);
  }
  await storeKeychainCredential(run, alias, token, VAULT_SERVICE);
  const back = await readKeychain(run, alias);
  if (fingerprint(back) !== fingerprint(token)) throw new M5ClientError("keychain_verify_failed", "Keychain read-back did not match.");
}

export async function runKeyvault(argv, { run = createCommandRunner(), readStdin, out = (s) => process.stdout.write(s), wait } = {}) {
  const { command, flags } = parseArgs(argv);
  const alias = flags.alias;
  if (!command || command === "help") {
    out("usage: m5-keyvault mint|rotate --m5-host H --alias A [--tier owner|guest] [--scope S --ttl N --models a,b ...] [--replace]\n" +
        "       m5-keyvault import --alias A   (key on stdin, e.g. ssh m5 'cat ~/key.txt' | m5-keyvault import --alias A)\n" +
        "       m5-keyvault copy --alias A [--clear-after 30]   (concealed clipboard, auto-cleared)\n");
    return 0;
  }
  assertAlias(alias);
  if (command === "copy") {
    const secs = flags["clear-after"] === undefined ? 30 : Number(flags["clear-after"]);
    if (!Number.isInteger(secs) || secs < 5 || secs > 300) throw new M5ClientError("invalid_args", "--clear-after must be 5-300 seconds.");
    await concealedCopy(run, await readKeychain(run, alias), secs, wait);
    out(`✓ copied '${alias}' (concealed); clipboard cleared after ${secs}s if unchanged\n`);
    return 0;
  }
  if (command === "import") {
    const token = onlyKey(await readStdin());
    if (!flags.replace && await keychainItemExists(run, alias, VAULT_SERVICE)) {
      throw new M5ClientError("keychain_item_exists", `Keychain already has '${alias}'; pass --replace to overwrite.`);
    }
    await store(run, alias, token, { replace: flags.replace === true });
    out(`✓ stored '${alias}' in Keychain, fingerprint ${fingerprint(token)}. Delete the source copy now.\n`);
    return 0;
  }
  if (command !== "mint" && command !== "rotate") throw new M5ClientError("invalid_args", `Unknown command '${command}'.`);
  const host = flags["m5-host"];
  assertSshTarget(host);
  const exists = await keychainItemExists(run, alias, VAULT_SERVICE);
  if (command === "mint" && exists) throw new M5ClientError("keychain_item_exists", `Keychain already has '${alias}'; use rotate, or pick another alias.`);
  if (command === "rotate" && exists && !flags.replace) throw new M5ClientError("keychain_item_exists", `Keychain has '${alias}'; rotate retires the old key, pass --replace to overwrite the stored copy.`);
  if (command === "rotate" && flags.tier !== undefined) throw new M5ClientError("invalid_args", "rotate inherits tier/scope/limits; do not pass --tier.");
  // Unique gateway alias per mint: a failed mint must only ever revoke the alias it created.
  const gatewayAlias = command === "mint" ? `${alias}-${new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "")}` : alias;
  const args = command === "mint"
    ? ["mint", "--alias", gatewayAlias, "--tier", flags.tier ?? ""]
    : ["rotate", "--alias", alias];
  if (command === "mint" && !["owner", "guest"].includes(flags.tier)) throw new M5ClientError("invalid_args", "mint needs --tier owner|guest.");
  for (const name of MINT_FLAGS) if (flags[name] !== undefined) args.push(`--${name}`, flags[name]);
  let token;
  try {
    token = onlyKey(await liveKeyCommand(run, host, gatewayAlias, args));
  } catch (error) {
    if (command === "mint") {
      const revoked = await revokeWithRetries(run, host, gatewayAlias, { wait });
      throw new M5ClientError("mint_failed", `Mint failed (${redactText(error.message)}); gateway alias '${gatewayAlias}' ${revoked ? "revoked" : "NOT confirmed revoked — check `keys list`"}.`);
    }
    throw new M5ClientError("rotate_outcome_unknown", `Rotate failed or its output was unusable (${redactText(error.message)}). The old key may already be retired: check \`keys list\` on the M5 before retrying.`);
  }
  try {
    await store(run, alias, token, { replace: flags.replace === true });
  } catch (error) {
    if (command === "mint") {
      const revoked = await revokeWithRetries(run, host, gatewayAlias, { wait });
      throw new M5ClientError("keychain_store_failed", `Keychain storage failed; new key ${revoked ? "revoked" : "NOT confirmed revoked — reconcile alias privately"}.`);
    }
    // Rotation already retired the old key: keep the new one reachable without printing it.
    try {
      await concealedCopy(run, token, 120, wait, () => process.stderr.write("Keychain storage failed AFTER rotation: the new key is on the clipboard (concealed) for 120s. Paste it into a safe place NOW.\n"));
    } catch {
      throw new M5ClientError("keychain_store_failed_key_lost", "Keychain storage failed AFTER rotation and the clipboard fallback failed; rotate again.");
    }
    throw new M5ClientError("keychain_store_failed_clipboard", "Keychain storage failed after rotation; the clipboard was cleared. Re-run `import` if you saved the key, otherwise rotate again.");
  }
  out(`✓ ${command} '${alias}' stored in Keychain (service ${VAULT_SERVICE}), fingerprint ${fingerprint(token)}${command === "mint" ? `, gateway alias ${gatewayAlias}` : ""}\n`);
  return 0;
}

async function readProcessStdin() {
  if (process.stdin.isTTY) throw new M5ClientError("stdin_required", "Pipe the key on stdin.");
  let size = 0;
  const chunks = [];
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > MAX_STDIN_BYTES) throw new M5ClientError("stdin_too_large", "Input too large.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runKeyvault(process.argv.slice(2), { readStdin: readProcessStdin }).then(
    (code) => process.exit(code),
    (error) => {
      process.stderr.write(`m5-keyvault: ${redactText(error instanceof Error ? error.message : String(error))}\n`);
      process.exit(1);
    },
  );
}
