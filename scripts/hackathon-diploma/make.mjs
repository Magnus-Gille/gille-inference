#!/usr/bin/env node
/**
 * make.mjs — mint the Adventshackathon 2026 winner's key and print it into the diploma (INFER-585).
 *
 * Without --name the diploma gets a blank line to write the winner's name by hand (and, without
 * --project, one for the build too).
 *
 * After writing the file it runs `--check` on it in a fresh child process with an empty
 * environment apart from HOME (no Keychain helper or owner key; only the profile's public URL is read): the key and base URL are read back from
 * the printed file exactly as the winner would, and one GET /v1/models, one tiny chat completion
 * and GET /portal/me go to the public gateway. Only ok/fail lines are printed, never the key.
 * `npm run diploma -- --check <file> --profile <p>` repeats it; the key is only ever sent to that
 * profile's gateway, never to a URL read from the file.
 *
 * USAGE (on the owner's Mac, in ~/repos/gille-inference, Tailscale up so `ssh m5` works)
 *   npm run diploma -- --preview [--name "Namn"] [--project "Bygge"] [--motivation "…"]
 *   npm run diploma -- [--name "Namn"] [--project "Bygge"] [--motivation "…"] --profile codex
 *                      [--m5-host m5] [--out ~/Desktop/diplom-hackathon-2026.html]
 *
 * The key is a customer key with the least authority that is still useful: tier `guest`, scope
 * `inference` (no owner/agent/admin routes, content-blind logging), a lifetime token cap, a daily
 * cap, the standard customer rate limits and the longest lifetime the keystore allows for
 * `inference` (365 days). Those values are fixed here, not flags, so the printed key matches the
 * decision in INFER-585.
 *
 * Minting uses the reviewed SSH path of `m5 provision` (client/m5-provision.mjs): `ssh <host>
 * sudo -n /bin/sh -s`, nsenter into home-gateway.service and runuser -u gille-gateway. The bearer
 * goes from that stdout straight into the diploma, written once with mode 0600 to a file that must
 * not already exist. It is never printed, logged, passed in argv or written anywhere else. Any
 * failure after the mint revokes the alias (bounded retries).
 */
import { spawnSync } from "node:child_process";
import { constants, existsSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync, closeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { M5ClientError, redactText, validateProfileConfig } from "../../client/m5-client.mjs";
import { assertSshTarget, createCommandRunner, liveKeyCommand, revokeWithRetries } from "../../client/m5-provision.mjs";
import { PREVIEW_KEY, renderDiploma } from "./diploma.mjs";

export const KEY_ALIAS = "hackathon-2026-vinnare";
export const KEY_POLICY = Object.freeze({
  tier: "guest",
  scope: "inference",
  credits: 100_000_000,
  daily: 2_000_000,
  rpm: 30,
  tpm: 60_000,
  parallel: 1,
  ttlSeconds: 365 * 24 * 60 * 60,
});

export function mintArgs(alias = KEY_ALIAS, p = KEY_POLICY) {
  return [
    "mint", "--alias", alias, "--tier", p.tier, "--scope", p.scope,
    "--credits", String(p.credits), "--daily", String(p.daily), "--rpm", String(p.rpm),
    "--tpm", String(p.tpm), "--parallel", String(p.parallel), "--ttl", String(p.ttlSeconds),
  ];
}

const GUEST_KEY = /\bhs_guest_[A-Za-z0-9_-]+/g;
const PREVIEW_GATEWAY = "https://din-gateway.example";
const DEFAULT_OUT = join(homedir(), "Desktop", "diplom-hackathon-2026.html");
const DEFAULT_PREVIEW_OUT = join(homedir(), "Desktop", "diplom-hackathon-2026-EXEMPEL.html");

export function parseArgs(argv) {
  const known = new Set(["name", "project", "motivation", "profile", "m5-host", "out", "preview", "check", "model"]);
  const out = { preview: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) throw new Error(`okänt argument: ${a}`);
    const key = a.slice(2);
    if (!known.has(key)) throw new Error(`okänd flagga: ${a}`);
    if (key === "preview") { out.preview = true; continue; }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${a} behöver ett värde`);
    out[key] = value;
    i++;
  }
  if (out.check) return out;
  if (!out.preview && !out.profile) throw new Error("--profile krävs (m5-profilen vars publicGatewayUrl skrivs på diplomet)");
  return out;
}

function expandHome(p) {
  return p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p;
}

function gatewayUrlFor(profile, configPath) {
  if (!/^[a-z][a-z0-9_-]{0,31}$/i.test(profile)) throw new Error("ogiltigt profilnamn");
  let config;
  try {
    config = JSON.parse(readFileSync(configPath, "utf8"));
  } catch {
    throw new Error(`kunde inte läsa ${configPath}`);
  }
  const entry = config?.profiles?.[profile];
  if (!entry) throw new Error(`profilen '${profile}' finns inte i ${configPath}`);
  return validateProfileConfig(entry).publicGatewayUrl;
}

/** Write `content` to a new file only (O_EXCL), mode 0600. */
export function writeNewPrivateFile(path, content) {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    // writeFileSync on a descriptor loops until every byte is written or throws, so a short
    // write can never be reported as success (the caller revokes the key on a throw).
    writeFileSync(fd, content);
    closeSync(fd);
  } catch (error) {
    // A partial file may already hold the key: remove it before the caller revokes.
    try { closeSync(fd); } catch { /* already closed */ }
    try { unlinkSync(path); } catch { /* best effort; the caller still revokes */ }
    throw error;
  }
}

const PREFERRED_CHECK_MODELS = ["qwen3-30b-instruct", "gpt-oss-120b"];

/**
 * Use the printed diploma like the winner will: read the key and base URL back from the file and
 * call the public gateway. Prints status lines only; the key never leaves the Authorization header.
 */
export async function checkDiploma(file, { expectedGateway, fetchImpl = globalThis.fetch, log = (l) => console.log(l), model, timeoutMs = 180_000 } = {}) {
  let html;
  try {
    html = readFileSync(file, "utf8");
  } catch {
    log(`FEL: kunde inte läsa ${file}`);
    return 1;
  }
  const keys = [...new Set(html.match(GUEST_KEY) ?? [])];
  const gw = /data-gateway="([^"]+)"/.exec(html);
  if (keys.length !== 1 || !gw) {
    log("FEL: filen innehåller inte exakt en nyckel och en bas-URL");
    return 1;
  }
  const base = gw[1].replace(/&amp;/g, "&");
  // Never trust the file for the destination: the key only goes to the configured gateway.
  let expected;
  try {
    expected = validateProfileConfig({ publicGatewayUrl: expectedGateway }).publicGatewayUrl.replace(/\/+$/, "");
  } catch {
    log("FEL: ingen betrodd gateway-adress angiven (--profile)");
    return 1;
  }
  if (base !== expected) {
    log("FEL: bas-URL:en i filen är inte profilens gateway; ingen begäran skickades");
    return 1;
  }
  const headers = { authorization: `Bearer ${keys[0]}` };
  keys.length = 0;
  const call = async (path, init = {}) => {
    const res = await fetchImpl(`${base}${path}`, { ...init, headers: { ...headers, ...(init.headers ?? {}) }, signal: AbortSignal.timeout(timeoutMs) });
    let body = null;
    try { body = await res.json(); } catch { body = null; }
    return { status: res.status, body };
  };
  let failed = false;
  try {
    const models = await call("/v1/models");
    const ids = Array.isArray(models.body?.data)
      ? models.body.data.filter((m) => m?.owned_by === "home-gateway" && typeof m.id === "string").map((m) => m.id)
      : [];
    if (models.status !== 200 || ids.length === 0) {
      log(`✗ GET /v1/models: HTTP ${models.status}`);
      return 1;
    }
    log(`✓ GET /v1/models: ${ids.length} modeller`);
    const chosen = model ?? PREFERRED_CHECK_MODELS.find((id) => ids.includes(id)) ?? ids[0];
    const chat = await call("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: chosen, max_tokens: 16, messages: [{ role: "user", content: "Svara med ett ord: fungerar nyckeln?" }] }),
    });
    const text = chat.body?.choices?.[0]?.message?.content;
    if (chat.status === 200 && (typeof text === "string" || chat.body?.choices?.[0]?.message?.reasoning_content !== undefined)) {
      log(`✓ POST /v1/chat/completions (${chosen}): svar mottaget`);
    } else {
      failed = true;
      const code = typeof chat.body?.error?.code === "string" ? ` ${chat.body.error.code}` : "";
      log(`✗ POST /v1/chat/completions (${chosen}): HTTP ${chat.status}${code}`);
    }
    const me = await call("/portal/me");
    const remaining = me.body?.credits?.remaining;
    if (me.status === 200 && me.body?.tier === "guest" && me.body?.scope === "inference") {
      log(`✓ GET /portal/me: guest/inference${typeof remaining === "number" ? `, ${remaining.toLocaleString("sv-SE")} tokens kvar` : ""}`);
    } else {
      failed = true;
      log(`✗ GET /portal/me: HTTP ${me.status}${me.status === 200 ? " (fel behörighet på nyckeln)" : ""}`);
    }
  } catch (error) {
    log(`✗ nätverksfel mot gatewayen (${error instanceof Error ? error.name : "okänt"})`);
    return 1;
  }
  return failed ? 1 : 0;
}

/** Run --check in a fresh child process with an empty environment, as an outside user would. */
function checkInFreshProcess(file, model, profile) {
  // The child derives the destination from the same profile; there is no flag that names a URL.
  // HOME is kept only so it can read ~/.config/m5/config.json, which holds no credentials.
  const args = [fileURLToPath(import.meta.url), "--check", file, "--profile", profile, ...(model ? ["--model", model] : [])];
  const result = spawnSync(process.execPath, args, {
    env: { PATH: "/usr/bin:/bin", HOME: homedir(), LANG: process.env.LANG ?? "sv_SE.UTF-8" },
    stdio: ["ignore", "inherit", "inherit"],
    timeout: 300_000,
  });
  return result.status ?? 1;
}

/**
 * Returns a process exit code. `deps` exists for tests; production uses the defaults.
 */
export async function makeDiploma(argv, deps = {}) {
  const log = deps.log ?? ((line) => console.log(line));
  const run = deps.run ?? createCommandRunner();
  const now = deps.now ?? new Date();
  const configPath = deps.configPath ?? join(homedir(), ".config", "m5", "config.json");
  const writeFile = deps.writeFile ?? writeNewPrivateFile;
  const wait = deps.wait;

  let args;
  try {
    args = parseArgs(argv);
    if (args.check) {
      if (!args.profile) throw new Error("--check kräver --profile (gatewayn nyckeln får skickas till)");
      const expectedGateway = gatewayUrlFor(args.profile, configPath);
      return await (deps.check ?? checkDiploma)(resolve(expandHome(args.check)), { log, model: args.model, expectedGateway, ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) });
    }
  } catch (error) {
    log(`FEL: ${error.message}`);
    log('Användning: npm run diploma -- [--name "Namn"] [--project "Bygge"] [--motivation "…"] --profile <m5-profil> [--m5-host m5] [--out fil.html] [--preview]');
    return 2;
  }
  const out = resolve(expandHome(args.out ?? (args.preview ? DEFAULT_PREVIEW_OUT : DEFAULT_OUT)));
  const expiresAt = new Date(now.getTime() + KEY_POLICY.ttlSeconds * 1000).toISOString();
  const common = {
    name: args.name, project: args.project, motivation: args.motivation,
    expiresAt, credits: KEY_POLICY.credits, daily: KEY_POLICY.daily,
  };

  let gatewayUrl;
  let sshTarget;
  try {
    if (!isAbsolute(out) || !existsSync(dirname(out)) || !statSync(dirname(out)).isDirectory()) {
      throw new Error(`mappen för ${out} finns inte`);
    }
    if (existsSync(out)) throw new Error(`${out} finns redan; välj en annan --out eller flytta den gamla filen`);

    if (args.preview) {
      const gateway = args.profile ? gatewayUrlFor(args.profile, configPath) : PREVIEW_GATEWAY;
      writeFile(out, renderDiploma({ ...common, key: PREVIEW_KEY, gatewayUrl: gateway, preview: true }));
      log(`✓ Exempeldiplom (ingen nyckel präglad): ${out}`);
      return 0;
    }

    gatewayUrl = gatewayUrlFor(args.profile, configPath);
    sshTarget = args["m5-host"] ?? "m5";
    assertSshTarget(sshTarget);
    // Validate every input by rendering the example first, so a typo never costs a minted key.
    renderDiploma({ ...common, key: PREVIEW_KEY, gatewayUrl, preview: true });
  } catch (error) {
    log(`FEL: ${redactText(error instanceof Error ? error.message : String(error))}`);
    return 1;
  }

  log(`Präglar ${KEY_POLICY.tier}/${KEY_POLICY.scope}-nyckeln '${KEY_ALIAS}' på ${sshTarget} …`);
  let minted;
  try {
    minted = await liveKeyCommand(run, sshTarget, KEY_ALIAS, mintArgs());
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message.includes("already exists")) {
      log(`FEL: aliaset '${KEY_ALIAS}' finns redan på M5:an, så en nyckel är redan präglad. Ingenting ändrades.`);
      log("Har diplomet kommit bort, be Claude om en rotation under INFER-585 i stället för att prägla igen.");
      return 1;
    }
    const revoked = await revokeWithRetries(run, sshTarget, KEY_ALIAS, { wait });
    log(`FEL: präglingen misslyckades (${redactText(message)}). ${revoked ? "Aliaset är återkallat." : "Kunde inte bekräfta återkallning; kontrollera aliaset på M5:an."}`);
    return 1;
  }

  const found = [...new Set(String(minted).match(GUEST_KEY) ?? [])];
  minted = undefined;
  if (found.length !== 1) {
    const revoked = await revokeWithRetries(run, sshTarget, KEY_ALIAS, { wait });
    log(`FEL: präglingen gav inte exakt en guest-nyckel. ${revoked ? "Aliaset är återkallat." : "Kunde inte bekräfta återkallning; kontrollera aliaset på M5:an."}`);
    return 1;
  }

  try {
    writeFile(out, renderDiploma({ ...common, key: found[0], gatewayUrl }));
  } catch (error) {
    found.length = 0;
    const revoked = await revokeWithRetries(run, sshTarget, KEY_ALIAS, { wait });
    log(`FEL: kunde inte skriva diplomet (${redactText(error instanceof Error ? error.message : "")}). ${revoked ? "Nyckeln är återkallad." : "Kunde inte bekräfta återkallning; kontrollera aliaset på M5:an."}`);
    return 1;
  }
  found.length = 0;

  log(`✓ Nyckeln '${KEY_ALIAS}' är präglad: ${KEY_POLICY.credits.toLocaleString("sv-SE")} tokens, giltig till ${expiresAt.slice(0, 10)}.`);
  log(`✓ Diplomet (med nyckeln, bara läsbart för dig): ${out}`);
  log("");
  log("Provar nyckeln som vinnaren kommer att göra (ny process, utan dina inställningar, mot den publika adressen) …");
  const checked = (deps.freshCheck ?? checkInFreshProcess)(out, args.model, args.profile);
  if (checked === 0) {
    log("✓ Nyckeln fungerar.");
  } else {
    log("✗ Provet misslyckades. Nyckeln är kvar och diplomet är skrivet; kör provet igen med:");
    log(`  npm run diploma -- --check "${out}" --profile ${args.profile}`);
  }
  log("");
  log("Skriv ut: öppna filen i Safari eller Chrome → Skriv ut → A4, marginaler Inga, slå på bakgrundsgrafik.");
  log(`När det är utskrivet: rm "${out}"`);
  log(`Återkalla vid behov (på M5:an): keys revoke --alias ${KEY_ALIAS}`);
  return checked === 0 ? 0 : 3;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  makeDiploma(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error) => {
      console.log(`FEL: ${error instanceof M5ClientError ? error.code : "oväntat fel"}`);
      process.exitCode = 1;
    },
  );
}
