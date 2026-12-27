#!/usr/bin/env node
/**
 * Security-key (YubiKey) approval of admin gateway keys, Mac side (INFER-341).
 *
 * `adminKeyCommand` runs a `keys mint|rotate|stage` on the gateway host as before. Only if the host
 * answers that a touch is needed does it fetch a challenge, check that the challenge describes the
 * operation that was asked for, let `ssh-keygen` sign it (one touch), and run the command again
 * with the approval. A host without the gate, or with it switched off, never triggers a touch.
 *
 * Run directly, `test` proves that an enrolled key works; it changes nothing on the host.
 */
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { M5ClientError, redactText } from "./m5-client.mjs";
import { assertSshTarget, createCommandRunner, liveKeyCommand } from "./m5-provision.mjs";

export const APPROVAL_NAMESPACE = "gille-inference-admin-key";
export const YUBIKEYS = ["daily", "backup"];
const TOUCH_TIMEOUT_MS = 90_000;
const MESSAGE_HEAD = /^Gille Inference admin key approval, version 1\nchallenge: (akc_[A-Za-z0-9_-]{32})\nexpires: (\S+)\noperation: (\{.*\})\n$/;
// Homebrew's openssh-sk-provider; the ssh-keygen that ships with macOS has no FIDO support built in.
const SK_PROVIDERS = ["/opt/homebrew", "/usr/local"].map((prefix) => `${prefix}/opt/openssh-sk-provider/lib/sk-libfido2.dylib`);

const fail = (code, message) => new M5ClientError(code, message);

export function assertYubikey(name) {
  if (!YUBIKEYS.includes(name)) throw fail("invalid_args", `--yubikey must be ${YUBIKEYS.join(" or ")}.`);
  return name;
}

/** The key handle file. It is useless without the YubiKey, and the YubiKey is useless without it. */
export function handlePath(yubikey, home = homedir()) {
  return join(home, ".ssh", `gille-admin-${yubikey}`);
}

function signingEnvironment(env = process.env, exists = existsSync) {
  if (env.SSH_SK_PROVIDER) return env;
  const provider = SK_PROVIDERS.find((path) => exists(path));
  return provider === undefined ? env : { ...env, SSH_SK_PROVIDER: provider };
}

/** Parse the host's challenge. The signed text must be the one we understand, not just any text. */
export function parseChallenge(stdout) {
  const encoded = /^message: ([A-Za-z0-9_-]+)$/m.exec(stdout)?.[1];
  const message = encoded === undefined ? "" : Buffer.from(encoded, "base64url").toString("utf8");
  const match = MESSAGE_HEAD.exec(message);
  if (match === null) throw fail("touch_challenge_invalid", "The M5 returned an approval request this client does not understand. Nothing was signed.");
  let operation;
  try {
    operation = JSON.parse(match[3]);
  } catch {
    throw fail("touch_challenge_invalid", "The M5 returned an unreadable approval request. Nothing was signed.");
  }
  return { challenge: match[1], message, operation };
}

/** True for a missing touch or a refusal by the gate: nothing was written on the host. */
export const isTouchError = (error) => error instanceof M5ClientError && /^(?:touch|yubikey)_/.test(error.code);

/** Sign with one touch. Returns the signature as base64url, which is safe as a plain argument. */
export async function signWithTouch(run, message, { yubikey = "daily", log = () => {}, home, exists = existsSync } = {}) {
  const handle = handlePath(assertYubikey(yubikey), home);
  if (!exists(handle)) {
    throw fail("yubikey_not_enrolled", `There is no key handle at ${handle}. Restore it from its backup, or enrol the YubiKey again.`);
  }
  log(`touch the ${yubikey} YubiKey now (it blinks; you have 90 seconds)`);
  let result;
  try {
    result = await run("ssh-keygen", ["-Y", "sign", "-n", APPROVAL_NAMESPACE, "-f", handle], {
      input: message, timeoutMs: TOUCH_TIMEOUT_MS, env: signingEnvironment(process.env, exists),
    });
  } catch {
    throw fail("touch_missing", "The YubiKey was not touched in time, or ssh-keygen could not run. Nothing was changed.");
  }
  const armored = /-----BEGIN SSH SIGNATURE-----([A-Za-z0-9+/=\s]+)-----END SSH SIGNATURE-----/.exec(result.stdout)?.[1];
  if (result.code !== 0 || armored === undefined) {
    throw fail("touch_failed", `The YubiKey did not sign (${redactText(String(result.stderr ?? "").trim()) || `exit ${result.code}`}). Nothing was changed.`);
  }
  return Buffer.from(armored.replace(/\s/g, ""), "base64").toString("base64url");
}

const flagValue = (args, name) => {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};

const LIMITS = { rpm: "rpm", tpm: "tpm", daily: "dailyTokenBudget", parallel: "maxParallel", credits: "creditLimit" };
const modelSet = (models) => [...new Set(models.map((model) => model.trim()).filter(Boolean))].sort().join(",");

/** The approval request must be for the command we are running, as far as its flags say. */
function assertSameOperation(operation, args) {
  const alias = flagValue(args, "--alias");
  const scope = flagValue(args, "--scope");
  const tier = flagValue(args, "--tier");
  const overlap = flagValue(args, "--overlap");
  const ttl = flagValue(args, "--ttl");
  const models = flagValue(args, "--models");
  const sameLimits = Object.entries(LIMITS).every(([flag, field]) => {
    const value = flagValue(args, `--${flag}`);
    return value === undefined || operation[field] === Number(value);
  });
  const same = operation.action === args[0]
    && (operation.logicalAlias ?? operation.alias) === alias
    && operation.scope === "admin" && (scope === undefined || scope === "admin")
    && (tier === undefined || operation.tier === tier)
    && (overlap === undefined || operation.overlapSeconds === Number(overlap))
    && (ttl === undefined || operation.ttlSeconds === Number(ttl))
    && (models === undefined || (Array.isArray(operation.modelAllowList) && modelSet(operation.modelAllowList) === modelSet(models.split(","))))
    && sameLimits
    && Array.isArray(operation.replaces) && (args[0] !== "mint" || operation.replaces.length === 0);
  if (!same) throw fail("touch_challenge_mismatch", "The M5 asked for approval of a different operation than the one requested. Nothing was signed.");
}

/** A refusal by the host's gate, which comes before anything is written. `used` is left out: that key exists. */
const GATE_REFUSAL = /\badmin_(?:approval_(?:required|invalid|expired|mismatch)|signers_unusable): [^\n]*/;

async function gatedCommand(run, sshTarget, alias, args) {
  try {
    return await liveKeyCommand(run, sshTarget, alias, args);
  } catch (error) {
    const refusal = GATE_REFUSAL.exec(error instanceof Error ? error.message : "")?.[0];
    if (refusal === undefined) throw error;
    throw fail("touch_refused", `The M5 refused the admin key change (${refusal}). Nothing was changed.`);
  }
}

/** Run `keys <args>` on the host; if the host requires it, approve with one touch and run it again. */
export async function adminKeyCommand(run, sshTarget, alias, args, options = {}) {
  try {
    return await gatedCommand(run, sshTarget, alias, args);
  } catch (error) {
    // The gate refuses before anything is written, so running the command again is safe.
    if (!/\badmin_approval_required:/.test(error instanceof Error ? error.message : "")) throw error;
  }
  const { challenge, message, operation } = parseChallenge(await gatedCommand(run, sshTarget, alias, ["authorize", ...args]));
  assertSameOperation(operation, args);
  options.log?.(`approval needed: ${operation.action} admin key '${operation.alias}', valid ${Math.round(operation.ttlSeconds / 86_400)} days${operation.replaces.length > 0 ? `, replaces ${operation.replaces.join(", ")}` : ""}`);
  const approval = await signWithTouch(run, message, options);
  return gatedCommand(run, sshTarget, alias, [...args, "--challenge", challenge, "--approval", approval]);
}

/** Prove one enrolled key end to end without changing anything. */
export async function touchTest(run, sshTarget, options = {}) {
  assertSshTarget(sshTarget);
  const { challenge, message, operation } = parseChallenge(await liveKeyCommand(run, sshTarget, "touch-test", ["touch-test"]));
  if (operation.action !== "test") throw fail("touch_challenge_mismatch", "The M5 did not return a test request. Nothing was signed.");
  const approval = await signWithTouch(run, message, options);
  return liveKeyCommand(run, sshTarget, "touch-test", ["touch-test", "--challenge", challenge, "--approval", approval]);
}

const USAGE = "usage: node client/m5-admin-touch.mjs test --m5-host H [--yubikey daily|backup]\n";

export async function runAdminTouch(argv, { run = createCommandRunner(), out = (t) => process.stdout.write(t), err = (t) => process.stderr.write(t), home, exists } = {}) {
  const [command, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i += 2) {
    if (!["--m5-host", "--yubikey"].includes(rest[i]) || rest[i + 1] === undefined || Object.hasOwn(flags, rest[i])) throw fail("invalid_args", USAGE.trim());
    flags[rest[i]] = rest[i + 1];
  }
  if (command !== "test" || flags["--m5-host"] === undefined) throw fail("invalid_args", USAGE.trim());
  out(await touchTest(run, flags["--m5-host"], {
    yubikey: assertYubikey(flags["--yubikey"] ?? "daily"),
    log: (line) => err(`${line}\n`),
    ...(home ? { home } : {}),
    ...(exists ? { exists } : {}),
  }));
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runAdminTouch(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`m5-admin-touch: ${redactText(error instanceof Error ? error.message : String(error))}\n`);
    process.exitCode = 1;
  });
}
