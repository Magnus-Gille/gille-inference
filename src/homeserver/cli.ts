import { loadConfig } from "./config.js";
import { describeKeyScopedBlindContextAvailability } from "./blind-context.js";
import * as modelAdmin from "./model-admin.js";
import { listModels, loadModel, unloadModel, downloadModel, ensureLoaded, getLoaded } from "./model-admin.js";
import { getLatestSuccessfulModelUse, type LatestSuccessfulModelUse } from "./request-log.js";
import { getCurrentModelLifecycleStartAtMsByModel } from "./model-lifecycle.js";
import {
  diagnoseModelResidency,
  type ModelResidencyDiagnostic,
  type ModelResidencyFacts,
} from "./model-residency.js";
import { delegate } from "./orchestrator.js";
import { ledgerReport, recentDelegations } from "./ledger.js";
import { findUnpricedDelegatorModels, type UnpricedDelegatorModel } from "./delegation-cost.js";
import { PROBES, getProbe } from "./probes.js";
import { startGateway } from "./gateway.js";
import {
  mintKey,
  rotateKey,
  stageKeyRotation,
  preflightKeyRotation,
  commitKeyRotation,
  abortKeyRotation,
  listKeyRotations,
  credentialInventoryReadOnly,
  buildCredentialPlan,
  restrictKey,
  updateKeyLimits,
  setKeyFileRoots,
  getKeyFileRootsByAlias,
  listKeys,
  revokeKey,
  revokeKeysByScope,
  KeyAliasExistsError,
  createInvite,
  listInvites,
  type KeyScope,
  type Tier,
  type InvitePublic,
  authorizeAdminKeyOperation,
  touchState,
  createTouchTest,
  verifyTouchTest,
} from "./keystore.js";
import { SIGNERS_FILE_ENV, loadSigners, type AdminKeyApproval, type AdminKeyAuthorization, type AdminKeyChallenge } from "./admin-key-gate.js";
import {
  STATIC_KEY_SWITCH_ENV,
  countStaticCredentials,
  disabledStaticLists,
  parseStaticKeyKillSwitch,
  type StaticKeyCounts,
  type StaticKeyKillSwitch,
} from "./static-keys.js";
import { loadEnv } from "../env.js";
import {
  createConsentCode,
  listClients,
  listGrants,
  OAuthError,
  revokeClient,
  revokeGrant,
  revokeGrantsForKey,
  countActiveGrantsForKey,
} from "./oauth.js";
import { runCli as runDeepResearch } from "./deep-research-cli.js";
import { acquireGpuLease, gpuLeaseStatus, type HolderSelection } from "./gpu-lease.js";
import { observeGpuLeaseMutex, type GpuMutexObservation } from "./gpu-lease-observation.js";
import { buildCageArgv } from "./code-loop-cage.js";
import { codeLoopSecretPath, resolveNodeModulesDir, runCageSelfTestWithRelay, piVisibilityBinds } from "./code-loop-runtime.js";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

/**
 * Home-server scaffold CLI.
 *
 *   tsx src/homeserver/cli.ts <command> [options]
 *
 * Commands:
 *   serve                         Start the authenticated gateway (LAN inference endpoint)
 *   models                        List models on disk + which is loaded
 *   load <key> [--ctx N]          Load/swap the active model
 *   unload [<key>|--all]          Unload model(s)
 *   ensure-ctx [--ctx N]          Reload the active model at >= N context (fixes 4096)
 *   download <key> [--wait]       Download a model from the catalogue
 *   probe [--all|--id X|--type T] Run the experiment battery through the orchestrator
 *   delegate --prompt "..."       One-off delegation (--type T, --model local-id, --delegator cloud-id)
 *   ledger                        Print the learning report (verdicts per task type × model)
 *   residency [--json]            Show read-only model residency diagnostics
 */

/**
 * Build a copy-pasteable "Share with <name>:" block for an invite code.
 *
 * Pure function — no side effects, no DB access, safe to unit-test.
 *
 * @param name      Friend's name (alias prefix used when creating the invite)
 * @param code      The one-time invite code (plaintext, shown once)
 * @param credits   Lifetime token budget (0 = unlimited)
 * @param baseUrl   Public base URL of the inference gateway (no trailing slash)
 */
export function shareBlock(name: string, code: string, credits: number, baseUrl: string): string {
  const formatted = credits === 0 ? "unlimited" : credits.toLocaleString("en-US");
  const url = baseUrl.replace(/\/$/, "");
  return [
    `Share with ${name}:`,
    `  URL:      ${url}`,
    `  Credits:  ${formatted} tokens (lifetime cap)`,
    `  Redeem:   Go to ${url}/portal → "Have an invite code?" → Create my key`,
    `  Code:     ${code}`,
    `  Docs:     See the "How to use it" section on the portal page.`,
  ].join("\n");
}

/**
 * Format a list of invites as an aligned table string.
 *
 * Pure function — no side effects, no DB access, safe to unit-test.
 * Returns the full table (header + rows) as a single string, or a
 * "no invites yet" line when the list is empty.
 */
export function formatInvitesTable(invites: InvitePublic[]): string {
  if (invites.length === 0) return "No invites yet. Use `keys invite --credits N` to create one.";

  const header =
    `${"LABEL".padEnd(24)} ${"TIER".padEnd(6)} ${"CREDITS".padEnd(12)} ${"CREATED".padEnd(12)} STATUS`;
  const rows = invites.map((inv) => {
    const credits = inv.creditLimit === 0 ? "unlimited" : String(inv.creditLimit);
    const created = inv.createdAt.slice(0, 10); // YYYY-MM-DD
    const status =
      inv.redeemedKeyAlias !== null ? `redeemed → ${inv.redeemedKeyAlias}` : "unused";
    return (
      `${inv.label.slice(0, 23).padEnd(24)} ${inv.tier.padEnd(6)} ${credits.padEnd(12)} ${created.padEnd(12)} ${status}`
    );
  });

  return [header, ...rows].join("\n");
}

export interface ParsedArgs {
  positional: string[];
  flags: Record<string, string | boolean>;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const equal = a.indexOf("=");
      if (equal > 2) {
        flags[a.slice(2, equal)] = a.slice(equal + 1);
        continue;
      }
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function numFlag(flags: Record<string, string | boolean>, name: string): number | undefined {
  const v = flags[name];
  if (typeof v === "string") {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/**
 * Strict numeric flag for key-management commands (#99 Codex follow-up). ABSENT → undefined
 * (caller inherits / applies a default). PRESENT → must carry a finite numeric value; a bare
 * `--credits` (boolean) or a non-numeric `--credits abc` THROWS rather than silently collapsing
 * to undefined. The silent path is dangerous on rotate: `--credits` was meant to CAP a key, but
 * an invalid value would "inherit the current cap" and leave e.g. an unlimited key uncapped.
 * mintKey/rotateKey still enforce the non-negative-integer rule on the parsed value.
 */
export function strictNumFlag(
  flags: Record<string, string | boolean>,
  name: string
): number | undefined {
  if (!(name in flags)) return undefined;
  const v = flags[name];
  if (typeof v !== "string") throw new Error(`keys: --${name} requires a numeric value`);
  // Trim and reject empty FIRST: Number("") and Number("   ") are both 0, which is the
  // unlimited-credits sentinel — so `--credits "$UNSET_VAR"` would silently uncap a key.
  const raw = v.trim();
  if (raw === "") throw new Error(`keys: --${name} requires a numeric value`);
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`keys: --${name} must be a finite number`);
  return n;
}

/**
 * Strict route-scope flag for key-management commands. ABSENT preserves mint defaults and rotate
 * inheritance; PRESENT must carry one of the explicit, valid scopes. In particular, the parser
 * represents a bare `--scope` as boolean true, which must never be silently treated as absent:
 * that would mint a default-admin key or rotate while inheriting admin scope.
 */
export function strictScopeFlag(flags: Record<string, string | boolean>): KeyScope | undefined {
  if (!("scope" in flags)) return undefined;
  const value = flags["scope"];
  if (typeof value !== "string") {
    throw new Error("keys: --scope requires a value (admin|agent|ask|inference|monitor|render|tts|maintenance)");
  }
  if (value !== "admin" && value !== "agent" && value !== "ask" && value !== "inference" && value !== "monitor" && value !== "render" && value !== "tts" && value !== "maintenance") {
    throw new Error("keys: --scope must be admin|agent|ask|inference|monitor|render|tts|maintenance");
  }
  return value;
}

const KEY_MUTATION_FLAGS = new Set([
  "alias", "tier", "scope", "models", "rpm", "tpm", "daily", "parallel", "credits", "ttl",
  "challenge", "approval",
]);

/**
 * Key creation and rotation are authority-bearing operations, so an ignored typo can silently
 * widen a credential. Reject every unrecognised flag before applying defaults or inheritance.
 */
function assertKnownKeyMutationFlags(
  flags: Record<string, string | boolean>,
  subcommand: "mint" | "rotate" | "stage"
): void {
  for (const name of Object.keys(flags)) {
    const allowed = KEY_MUTATION_FLAGS.has(name) || (subcommand === "stage" && name === "overlap");
    if (!allowed) throw new Error(`keys ${subcommand}: unknown flag --${name}`);
  }
}

async function cmdModels(): Promise<void> {
  const models = await listModels();
  console.log(`${"KEY".padEnd(40)} ${"TYPE".padEnd(6)} ${"QUANT".padEnd(8)} ${"CTX".padEnd(8)} LOADED`);
  for (const m of models) {
    const loaded = m.loaded ? `yes @${m.loadedContext}` : "";
    console.log(
      `${m.key.slice(0, 39).padEnd(40)} ${(m.type ?? "").padEnd(6)} ${(m.quantization ?? "").padEnd(8)} ${String(
        m.maxContextLength ?? ""
      ).padEnd(8)} ${loaded}`
    );
  }
}

async function cmdLoad(args: ParsedArgs): Promise<void> {
  const key = args.positional[0];
  if (!key) throw new Error("usage: load <model-key> [--ctx N] [--parallel N] [--gpu max]");
  const r = await loadModel(key, {
    contextLength: numFlag(args.flags, "ctx"),
    parallel: numFlag(args.flags, "parallel"),
    gpu: typeof args.flags["gpu"] === "string" ? (args.flags["gpu"] as string) : undefined,
    ttlSeconds: numFlag(args.flags, "ttl"),
  });
  console.log(`${r.ok ? "✓" : "✗"} ${r.message} (ctx=${r.contextLength}, ${r.durationMs}ms)`);
}

async function cmdUnload(args: ParsedArgs): Promise<void> {
  const key = args.flags["all"] ? undefined : args.positional[0];
  const r = await unloadModel(key);
  console.log(`${r.ok ? "✓" : "✗"} ${r.message}`);
}

async function cmdEnsureCtx(args: ParsedArgs): Promise<void> {
  const cfg = loadConfig();
  const minCtx = numFlag(args.flags, "ctx") ?? cfg.minContextLength;
  const key = args.positional[0] ?? (await getLoaded())[0]?.key;
  if (!key) throw new Error("no model loaded and no <key> given");
  const r = await ensureLoaded(key, minCtx);
  console.log(`${r.ok ? "✓" : "✗"} ${key}: ${r.message}`);
}

async function cmdDownload(args: ParsedArgs): Promise<void> {
  const key = args.positional[0];
  if (!key) throw new Error("usage: download <model-key> [--wait]");
  const r = await downloadModel(key, { wait: args.flags["wait"] === true });
  console.log(`${r.ok ? "✓" : "✗"} ${r.message}`);
}

async function cmdProbe(args: ParsedArgs): Promise<void> {
  let probes = PROBES;
  if (typeof args.flags["id"] === "string") {
    const p = getProbe(args.flags["id"]);
    if (!p) throw new Error(`unknown probe: ${args.flags["id"]}`);
    probes = [p];
  } else if (typeof args.flags["type"] === "string") {
    probes = PROBES.filter((p) => p.taskType === args.flags["type"]);
  } else if (!args.flags["all"]) {
    console.log("Refusing to run all probes without --all (the full battery is slow). Use --all, --type T, or --id X.");
    return;
  }

  const source = typeof args.flags["source"] === "string" ? (args.flags["source"] as string) : "probe";
  console.log(`Running ${probes.length} probe(s) through the orchestrator...\n`);
  const tally: Record<string, number> = {};
  for (const p of probes) {
    const t0 = Date.now();
    const r = await delegate({
      prompt: p.prompt,
      taskType: p.taskType,
      systemPrompt: p.systemPrompt,
      maxTokens: p.maxTokens,
      temperature: p.temperature,
      verifier: p.verifier,
      verifierName: p.verifierName,
      source,
      // Local CLI activity is owner-controlled exposure even though it has no HTTP principal.
      keyAlias: "local:cli-probe",
    });
    tally[r.outcome ?? (r.delegated ? "unverified" : "escalated")] =
      (tally[r.outcome ?? (r.delegated ? "unverified" : "escalated")] ?? 0) + 1;
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    const mark =
      r.outcome === "pass" ? "✓" : r.outcome === "partial" ? "~" : !r.delegated ? "⤴" : "✗";
    const tps = r.metrics ? `${r.metrics.tokPerSec}tps` : "";
    console.log(
      `${mark} ${p.id.padEnd(20)} [${p.taskType.padEnd(14)}] ${(r.outcome ?? (r.delegated ? "unverified" : "escalated")).padEnd(10)} ${secs}s ${tps}` +
        (r.verifierNotes ? `  — ${r.verifierNotes.slice(0, 80)}` : "") +
        (!r.delegated ? `  — ${r.decisionReason}` : "")
    );
  }
  console.log(`\nSummary: ${Object.entries(tally).map(([k, v]) => `${v} ${k}`).join(", ")}`);
}

async function cmdDelegate(args: ParsedArgs): Promise<void> {
  const prompt = typeof args.flags["prompt"] === "string" ? (args.flags["prompt"] as string) : args.positional.join(" ");
  if (!prompt) {
    throw new Error(
      'usage: delegate --prompt "..." [--type T] [--model <local-id>] [--frontier <model-id>] [--delegator <model-id>]'
    );
  }
  const frontierModelId = typeof args.flags["frontier"] === "string" ? (args.flags["frontier"] as string) : undefined;
  const modelId = typeof args.flags["model"] === "string" ? (args.flags["model"] as string) : undefined;
  const delegatorModelId = typeof args.flags["delegator"] === "string" ? (args.flags["delegator"] as string) : undefined;
  const premiumBaselineModelId =
    typeof args.flags["premium-baseline"] === "string" ? (args.flags["premium-baseline"] as string) : undefined;
  const r = await delegate({
    prompt,
    taskType: typeof args.flags["type"] === "string" ? (args.flags["type"] as string) : undefined,
    maxTokens: numFlag(args.flags, "max-tokens"),
    modelId,
    frontierModelId,
    delegatorModelId,
    premiumBaselineModelId,
    source: "cli",
    // Local CLI activity is owner-controlled exposure even though it has no HTTP principal.
    keyAlias: "local:cli-delegate",
  });
  const display: Record<string, unknown> = { ...r, output: r.output?.slice(0, 2000) };
  if (r.frontierOutput !== undefined) display["frontierOutput"] = r.frontierOutput.slice(0, 2000);
  console.log(JSON.stringify(display, null, 2));
  if (r.escalate && r.frontierOutput) {
    console.log(`\n— frontier (${r.frontierModelId}) —\n${r.frontierOutput}`);
  } else if (r.escalate && r.frontierError) {
    console.error(`\n— frontier error: ${r.frontierError}`);
  }
}

export function formatUnpricedDelegatorWarnings(rows: readonly UnpricedDelegatorModel[]): string[] {
  if (rows.length === 0) return [];
  return [
    "PRICING WARNINGS — savings remain $0 until first-party pricing is refreshed:",
    ...rows.map((row) => `  ${row.modelId}: ${row.reason} (${row.rows} ledger row${row.rows === 1 ? "" : "s"}; last ${row.lastSeenAt})`),
  ];
}

export interface ResidencyOutputRow {
  model: string;
  state: string;
  ttl: number | null;
  classification: ModelResidencyDiagnostic["classification"];
  /** `active`, `idle`, or `unknown:<reason>` (INFER-376). Separate from STATE: ready ≠ busy. */
  activity: string;
  /** The traffic the activity verdict covers, and when it was observed (ISO); null when unknown. */
  activityCoverage: ModelResidencyDiagnostic["activity"]["coverage"];
  activityObservedAt: string | null;
  lastUse: Pick<LatestSuccessfulModelUse, "ts" | "route" | "outcome"> | null;
}

/** Extract the CLI's deliberately narrow, content-blind output contract. */
export function extractResidencyOutput(
  diagnostics: readonly ModelResidencyDiagnostic[],
  lastUseByModel: Readonly<Record<string, LatestSuccessfulModelUse | null>>
): ResidencyOutputRow[] {
  return diagnostics.map((diagnostic) => {
    const use = lastUseByModel[diagnostic.model];
    return {
      model: diagnostic.model,
      state: diagnostic.state,
      ttl: diagnostic.ttlSeconds,
      classification: diagnostic.classification,
      activity: diagnostic.activity === undefined
        ? "unknown:not_probed"
        : diagnostic.activity.state === "unknown"
          ? `unknown:${diagnostic.activity.reason ?? "invalid"}`
          : diagnostic.activity.state,
      activityCoverage: diagnostic.activity?.coverage ?? null,
      activityObservedAt: diagnostic.activity?.observedAtMs == null
        ? null
        : new Date(diagnostic.activity.observedAtMs).toISOString(),
      lastUse:
        use === undefined || use === null
          ? null
          : { ts: use.ts, route: use.route, outcome: use.outcome },
    };
  });
}

/** Format residency rows without exposing diagnostic facts outside the CLI contract. */
export function formatResidencyOutput(rows: readonly ResidencyOutputRow[], json = false): string {
  if (json) return JSON.stringify(rows, null, 2);
  if (rows.length === 0) return "No running models.";

  const header = "MODEL\tSTATE\tTTL\tCLASSIFICATION\tACTIVITY\tLAST_USE_TS\tLAST_USE_ROUTE\tLAST_USE_OUTCOME\tACTIVITY_COVERAGE\tACTIVITY_OBSERVED_AT";
  const lines = rows.map((row) => {
    const lastUse = row.lastUse;
    return [
      row.model,
      row.state,
      row.ttl === null ? "null" : String(row.ttl),
      row.classification,
      row.activity,
      lastUse === null ? "null" : String(lastUse.ts),
      lastUse === null ? "null" : lastUse.route,
      lastUse === null ? "null" : lastUse.outcome,
      row.activityCoverage ?? "null",
      row.activityObservedAt ?? "null",
    ].join("\t");
  });
  const note = "Note: STATE ready means loaded, not generating. ACTIVITY is observed separately; unknown never means free, and no value means safe to start an experiment.";
  return [header, ...lines, "", note].join("\n");
}

export async function cmdResidency(args: ParsedArgs): Promise<void> {
  const snapshot = await modelAdmin.getRunningSnapshotWithActivity();
  const running = snapshot.running;
  const models = [...new Set(running.map((entry) => entry.model))];
  const uses = await Promise.all(
    models.map(async (model) => [model, getLatestSuccessfulModelUse("m5", model)] as const)
  );
  const lastUseByModel = Object.fromEntries(uses) as Record<string, LatestSuccessfulModelUse | null>;
  const facts: ModelResidencyFacts = {
    lastUseAtMsByModel: Object.fromEntries(
      uses.flatMap(([model, use]) => (use === null ? [] : [[model, use.ts]]))
    ),
    lifecycleStartAtMsByModel: getCurrentModelLifecycleStartAtMsByModel(models),
    // No request-log row can establish current activity: only the backend's own slots can.
    activeCountByModel: {},
    activitySamplesByModel: snapshot.activitySamplesByModel,
  };
  const diagnostics = diagnoseModelResidency({ running, facts, nowMs: Date.now() });
  console.log(formatResidencyOutput(extractResidencyOutput(diagnostics, lastUseByModel), args.flags["json"] === true));
}

export function cmdLedger(): void {
  const cfg = loadConfig();
  const rows = ledgerReport(cfg.policy);
  const pricingWarnings = formatUnpricedDelegatorWarnings(findUnpricedDelegatorModels());
  if (rows.length === 0) {
    console.log("Ledger is empty — run `probe --all` first.");
    if (pricingWarnings.length > 0) console.log(`\n${pricingWarnings.join("\n")}`);
    return;
  }
  console.log("CAPABILITY LEDGER — verdicts per task type × model\n");
  console.log(
    `${"TASK TYPE".padEnd(16)} ${"MODEL".padEnd(22)} ${"VERDICT".padEnd(11)} ${"P/Pa/F/E".padEnd(10)} ${"RATE".padEnd(6)} ${"REC".padEnd(18)} ${"LAT".padEnd(8)} TPS`
  );
  for (const r of rows) {
    const counts = `${r.passes}/${r.partials}/${r.fails}/${r.errors}`;
    const frozen = r.frozen ? "*" : " ";
    console.log(
      `${r.taskType.padEnd(16)} ${r.modelId.slice(0, 21).padEnd(22)} ${(r.verdict + frozen).padEnd(11)} ${counts.padEnd(10)} ${String(r.successRate).padEnd(6)} ${r.recommendation.padEnd(18)} ${String(r.avgLatencyMs ?? "").padEnd(8)} ${r.avgTokPerSec ?? ""}`
    );
  }
  console.log("\n(* = verdict frozen; P/Pa/F/E = pass/partial/fail/error; LAT = avg ms)");

  const recent = recentDelegations(8);
  console.log("\nMost recent delegations:");
  for (const d of recent) {
    console.log(`  ${d.ts.slice(11, 19)} ${d.taskType.padEnd(14)} ${d.outcome.padEnd(10)} ${d.verifier ?? ""}`);
  }
  if (pricingWarnings.length > 0) console.log(`\n${pricingWarnings.join("\n")}`);
}

function printStaticInventory(report: {
  counts: StaticKeyCounts;
  killSwitch: StaticKeyKillSwitch;
  suggestedAction: string;
}): void {
  const { counts, killSwitch } = report;
  console.log(
    `legacy static credentials (counts only, from this process's environment and .env, not necessarily the running gateway's): admin=${counts.admin} user=${counts.user} ` +
    `monitor=${counts.monitor} total=${counts.total}`
  );
  const disabled = disabledStaticLists(killSwitch);
  console.log(
    `${STATIC_KEY_SWITCH_ENV}: ${disabled.length === 0 ? "off" : disabled.join(",")}; ` +
    `suggested action: ${report.suggestedAction}`
  );
}

/** `--challenge` and `--approval` travel together; one without the other is a mistake. */
function approvalFlags(flags: Record<string, string | boolean>): AdminKeyApproval | undefined {
  const { challenge, approval } = flags;
  if (challenge === undefined && approval === undefined) return undefined;
  if (typeof challenge !== "string" || typeof approval !== "string") {
    throw new Error("keys: --challenge and --approval must be given together, each with a value");
  }
  return { challengeId: challenge, signature: approval };
}

function printChallenge(challenge: AdminKeyChallenge): void {
  console.log(`challenge: ${challenge.challengeId}`);
  console.log(`expires: ${challenge.expiresAt}`);
  console.log(`message: ${Buffer.from(challenge.message).toString("base64url")}`);
}

/** Touch approval of admin key changes (INFER-341): `authorize`, `touch-status`, `touch-test`. */
function cmdKeysTouch(sub: "authorize" | "touch-status" | "touch-test", args: ParsedArgs): void {
  if (sub === "authorize") {
    const action = args.positional[1];
    if ((action !== "mint" && action !== "rotate" && action !== "stage") || args.positional.length !== 2) {
      throw new Error("usage: keys authorize mint|rotate|stage --alias A [the same flags as the command itself]");
    }
    if (approvalFlags(args.flags) !== undefined) throw new Error("keys authorize takes no --challenge or --approval");
    const challenge = authorizeAdminKeyOperation((authorization) =>
      cmdKeys({ positional: [action], flags: args.flags }, authorization));
    if (challenge === null) throw new Error("keys authorize: this operation creates no admin key, so it needs no approval");
    printChallenge(challenge);
    return;
  }
  loadConfig(); // reads .env, like every other keys command
  if (sub === "touch-status") {
    for (const name of Object.keys(args.flags)) throw new Error(`keys touch-status: unknown flag --${name}`);
    const state = touchState();
    if (state === "missing") {
      throw new Error("the touch has been required here, but its setting is not loaded in this environment, so admin key changes are refused; load gateway.env");
    }
    console.log(`touch for admin keys: ${state}`);
    if (state === "off" && !process.env[SIGNERS_FILE_ENV]?.trim()) return;
    for (const signer of loadSigners()) console.log(`  ${signer.name}  ${signer.type}  ${signer.fingerprint}`);
    return;
  }
  for (const name of Object.keys(args.flags)) {
    if (name !== "challenge" && name !== "approval") throw new Error(`keys touch-test: unknown flag --${name}`);
  }
  const approval = approvalFlags(args.flags);
  if (approval === undefined) {
    printChallenge(createTouchTest());
    return;
  }
  const { signer, fingerprint } = verifyTouchTest(approval);
  console.log(`✓ touch verified for '${signer}' (${fingerprint}); nothing was changed`);
}

export function cmdKeys(args: ParsedArgs, describe?: AdminKeyAuthorization): void {
  const sub = args.positional[0];

  // Inventory is deliberately separate from every mutating command: it must remain usable when
  // the production database is mounted read-only. Static fallback credentials are only COUNTED
  // (never returned), using the same environment/.env path the gateway uses to read the lists.
  if (sub === "authorize" || sub === "touch-status" || sub === "touch-test") {
    cmdKeysTouch(sub, args);
    return;
  }

  if (sub === "inventory") {
    const allowed = new Set(["all", "stale-days", "json", "static", "plan", "scope"]);
    for (const name of Object.keys(args.flags)) {
      if (!allowed.has(name)) throw new Error(`keys inventory: unknown flag --${name}`);
    }
    // Counts of configured static bearer values per list. Presence/count only: the values are
    // never printed, hashed or fingerprinted. Read from this process's environment and .env.
    loadEnv();
    const staticCounts = countStaticCredentials();
    const killSwitch = parseStaticKeyKillSwitch(process.env[STATIC_KEY_SWITCH_ENV]);
    const staticReport = {
      source: "this_process_environment_including_dotenv_in_cwd",
      note: "counts reflect THIS process's environment (and .env in the working directory), not necessarily the running gateway's",
      counts: staticCounts,
      killSwitch: { ...killSwitch, env: STATIC_KEY_SWITCH_ENV },
      suggestedAction: staticCounts.total > 0 ? "migrate to minted keys" : "none",
    };
    const json = args.flags["json"] === true;
    if (args.flags["static"] === true) {
      if (args.flags["plan"] === true) throw new Error("keys inventory: --static and --plan are mutually exclusive");
      if ("scope" in args.flags) throw new Error("keys inventory: --scope filters minted keys and cannot be combined with --static");
      if (json) {
        console.log(JSON.stringify({ legacyStaticCredentialCounts: staticReport }, null, 2));
        return;
      }
      printStaticInventory(staticReport);
      return;
    }
    const report = credentialInventoryReadOnly({
      includeRevoked: args.flags["all"] === true,
      staleAfterDays: strictNumFlag(args.flags, "stale-days"),
      scope: strictScopeFlag(args.flags),
    });
    if (args.flags["plan"] === true) {
      const plan = buildCredentialPlan(report);
      if (json) {
        console.log(JSON.stringify({
          generatedAt: report.generatedAt,
          staleAfterDays: report.staleAfterDays,
          plan,
          legacyStaticCredentialCounts: staticReport,
        }, null, 2));
        return;
      }
      console.log(
        `${"ALIAS".padEnd(20)} ${"TIER".padEnd(6)} ${"SCOPE".padEnd(10)} ${"EXPIRES".padEnd(24)} ` +
        `${"LAST USED".padEnd(24)} ${"ACTION".padEnd(12)} REASON`
      );
      for (const entry of plan) {
        console.log(
          `${entry.alias.slice(0, 19).padEnd(20)} ${entry.tier.padEnd(6)} ${entry.scope.padEnd(10)} ` +
          `${(entry.expiresAt ?? "never").padEnd(24)} ${(entry.lastUsedAt ?? "never").padEnd(24)} ` +
          `${entry.suggestedAction.padEnd(12)} ${entry.reason}`
        );
      }
      printStaticInventory(staticReport);
      return;
    }
    if (json) {
      console.log(JSON.stringify({ ...report, legacyStaticCredentialCounts: staticReport }, null, 2));
      return;
    }
    console.log(
      `${"ALIAS".padEnd(20)} ${"TIER".padEnd(6)} ${"SCOPE".padEnd(10)} ` +
      `${"STATUS".padEnd(9)} ${"LAST USED".padEnd(24)} FINDINGS`
    );
    for (const key of report.keys) {
      console.log(
        `${key.alias.slice(0, 19).padEnd(20)} ${key.tier.padEnd(6)} ${key.scope.padEnd(10)} ` +
        `${key.status.padEnd(9)} ${(key.lastUsedAt ?? "never").padEnd(24)} ${key.findings.join(",") || "none"}`
      );
    }
    console.log(`summary: ${JSON.stringify(report.summary)}`);
    printStaticInventory(staticReport);
    return;
  }

  if (sub === "files") {
    // INFER-524: grant/clear the blind-context roots ONE owner key may read via MCP ask `files`.
    const allowed = new Set(["alias", "roots", "clear"]);
    for (const name of Object.keys(args.flags)) {
      if (!allowed.has(name)) throw new Error(`keys files: unknown flag --${name}`);
    }
    const alias = typeof args.flags["alias"] === "string" ? args.flags["alias"] : undefined;
    const rootsFlag = args.flags["roots"];
    const clear = args.flags["clear"] === true;
    const usage =
      "usage: keys files --alias A [--roots /abs/a:/abs/b | --clear]\n" +
      "  Grants an owner key read access to files under these roots for MCP ask `files`. Roots only\n" +
      "  narrow HOMESERVER_BLIND_CONTEXT_ROOTS; rotation drops the grant. No --roots/--clear shows it.";
    if (!alias || (clear && rootsFlag !== undefined) || (rootsFlag !== undefined && typeof rootsFlag !== "string")) {
      throw new Error(usage);
    }
    const oauthClients = countActiveGrantsForKey(alias);
    const sharedNote = oauthClients > 0
      ? `\n  note: ${oauthClients} active OAuth grant(s) are backed by '${alias}' and share this file grant.`
      : "";
    if (!clear && rootsFlag === undefined) {
      const roots = getKeyFileRootsByAlias(alias).map((root) => root.path);
      console.log((roots.length === 0 ? `'${alias}' has no file-root grant` : `'${alias}' file roots:\n  ${roots.join("\n  ")}`) + sharedNote);
      return;
    }
    const roots = clear ? [] : (rootsFlag as string).split(":").filter((root) => root.length > 0);
    if (!clear && roots.length === 0) throw new Error(usage);
    // Load (and validate) configuration BEFORE writing, so a config error can never leave a stored,
    // already-effective grant behind a failed command.
    const blindContextRoots = clear ? [] : loadConfig().blindContextRoots;
    const granted = setKeyFileRoots(alias, roots);
    const applied = granted.map((root) => root.path);
    if (applied.length === 0) {
      console.log(`✓ cleared the file-root grant for '${alias}'` + sharedNote);
      return;
    }
    // Report what the gateway will actually enforce: roots outside HOMESERVER_BLIND_CONTEXT_ROOTS,
    // inside a denylisted subtree, or in a tree other accounts can write to are ignored.
    const effective = describeKeyScopedBlindContextAvailability(blindContextRoots, granted);
    console.log(`✓ stored the file-root grant for '${alias}':\n  ${applied.join("\n  ")}` + sharedNote);
    console.log(effective.enabled
      ? `  effective now for this CLI's account: ${effective.resolvedRootCount} of ${applied.length} root(s) ` +
        "(run it as the gateway account, as for every keys command, for the service's view)"
      : `  ⚠ not effective now (${effective.reason}): every granted root must be inside HOMESERVER_BLIND_CONTEXT_ROOTS, ` +
        "outside denylisted directories, and in a tree owned by root or the gateway account and not group/world-writable.");
    return;
  }

  if (sub === "limits") {
    loadEnv();
    const allowed = new Set(["alias", "rpm", "tpm", "daily", "parallel"]);
    for (const name of Object.keys(args.flags)) {
      if (!allowed.has(name)) throw new Error(`keys limits: unknown flag --${name}`);
    }
    const alias = typeof args.flags["alias"] === "string" ? args.flags["alias"] : undefined;
    const rpm = strictNumFlag(args.flags, "rpm");
    const tpm = strictNumFlag(args.flags, "tpm");
    const dailyTokenBudget = strictNumFlag(args.flags, "daily");
    const maxParallel = strictNumFlag(args.flags, "parallel");
    if (!alias || (rpm === undefined && tpm === undefined && dailyTokenBudget === undefined && maxParallel === undefined)) {
      throw new Error(
        "usage: keys limits --alias A [--rpm N] [--tpm N] [--daily N] [--parallel N]\n" +
        "  Updates rate/concurrency limits on an active key in place without rotating it."
      );
    }
    const updated = updateKeyLimits(alias, {
      ...(rpm !== undefined ? { rpm } : {}),
      ...(tpm !== undefined ? { tpm } : {}),
      ...(dailyTokenBudget !== undefined ? { dailyTokenBudget } : {}),
      ...(maxParallel !== undefined ? { maxParallel } : {}),
    });
    if (!updated) throw new Error("keys limits: no such active key");
    console.log(
      `✓ updated limits for '${updated.alias}': ` +
      `parallel=${updated.maxParallel} rpm=${updated.rpm} tpm=${updated.tpm} daily=${updated.dailyTokenBudget}`
    );
    return;
  }

  if (sub === "restrict") {
    const allowed = new Set(["alias", "scope", "expires-in", "dry-run"]);
    for (const name of Object.keys(args.flags)) {
      if (!allowed.has(name)) throw new Error(`keys restrict: unknown flag --${name}`);
    }
    const alias = typeof args.flags["alias"] === "string" ? args.flags["alias"] : undefined;
    const scope = strictScopeFlag(args.flags);
    const expiresIn = strictNumFlag(args.flags, "expires-in");
    if (!alias || (scope === undefined && expiresIn === undefined)) {
      throw new Error(
        "usage: keys restrict --alias A [--scope X] [--expires-in S] [--dry-run]\n" +
        "  Narrows an existing key in place (scope may only go down, expiry may only be set or shortened)."
      );
    }
    const result = restrictKey(alias, {
      ...(scope !== undefined ? { scope } : {}),
      ...(expiresIn !== undefined ? { expiresInSeconds: expiresIn } : {}),
      dryRun: args.flags["dry-run"] === true,
    });
    console.log(
      `${result.dryRun ? "(dry-run) would restrict" : "✓ restricted"} '${alias}': ` +
      `scope ${result.before.scope} → ${result.after.scope}; ` +
      `expires ${result.before.expiresAt ?? "never"} → ${result.after.expiresAt ?? "never"}`
    );
    return;
  }

  const cfg = loadConfig();
  const approval = sub === "mint" || sub === "rotate" || sub === "stage" ? approvalFlags(args.flags) : undefined;
  const authorization = describe ?? (approval ? { approval } : undefined);

  if (sub === "mint") {
    assertKnownKeyMutationFlags(args.flags, "mint");
    const alias = typeof args.flags["alias"] === "string" ? (args.flags["alias"] as string) : undefined;
    const tier = typeof args.flags["tier"] === "string" ? (args.flags["tier"] as string) : undefined;
    const scope = strictScopeFlag(args.flags);
    if (!alias || (tier !== "owner" && tier !== "guest")) {
      throw new Error("usage: keys mint --alias A --tier owner|guest [--scope admin|agent|ask|inference|monitor|render|tts|maintenance] [--models a,b] [--rpm N] [--tpm N] [--daily N] [--parallel N] [--credits N] [--ttl S]");
    }
    const models =
      typeof args.flags["models"] === "string"
        ? (args.flags["models"] as string).split(",").map((s) => s.trim()).filter(Boolean)
        : undefined;
    let minted;
    try {
      minted = mintKey(
        {
          alias,
          tier: tier as Tier,
          ...(scope ? { scope: scope as KeyScope } : {}),
          modelAllowList: models,
          rpm: strictNumFlag(args.flags, "rpm"),
          tpm: strictNumFlag(args.flags, "tpm"),
          dailyTokenBudget: strictNumFlag(args.flags, "daily"),
          maxParallel: strictNumFlag(args.flags, "parallel"),
          creditLimit: strictNumFlag(args.flags, "credits"),
          ttlSeconds: strictNumFlag(args.flags, "ttl"),
        },
        cfg.keyDefaults,
        authorization
      );
    } catch (err) {
      // #99: the alias is the PRIMARY KEY, so a revoked row still owns the name and re-minting
      // it fails. Point the operator at `keys rotate` instead of leaving them to hand-roll a
      // fresh-alias pipeline (which silently clobbered the Keychain when the mint errored).
      if (err instanceof KeyAliasExistsError) {
        throw new Error(
          `${err.message}. To rotate it, use:  keys rotate --alias ${alias}  (revokes the old key + mints a fresh one).`
        );
      }
      throw err;
    }
    console.log(`✓ minted ${minted.record.tier} key '${minted.record.alias}'`);
    console.log(`\n  ${minted.plaintextKey}\n`);
    console.warn("⚠  This is the ONLY time the key is shown — store it now. Only its sha256 hash is persisted.");
    return;
  }

  if (sub === "rotate") {
    assertKnownKeyMutationFlags(args.flags, "rotate");
    const alias = typeof args.flags["alias"] === "string" ? (args.flags["alias"] as string) : args.positional[1];
    const tierRaw = typeof args.flags["tier"] === "string" ? (args.flags["tier"] as string) : undefined;
    const scopeRaw = strictScopeFlag(args.flags);
    if (!alias) {
      throw new Error(
        "usage: keys rotate --alias A [--tier owner|guest] [--scope admin|agent|ask|inference|monitor|render|tts|maintenance] [--models a,b] [--rpm N] [--tpm N] [--daily N] [--parallel N] [--credits N] [--ttl S]\n" +
          "  Revokes the active key(s) for A and mints a fresh one, inheriting tier+scope+limits from\n" +
          "  the current key (override with flags). --tier is required only for a brand-new name."
      );
    }
    if (tierRaw !== undefined && tierRaw !== "owner" && tierRaw !== "guest") {
      throw new Error("keys rotate: --tier must be owner|guest");
    }
    const models =
      typeof args.flags["models"] === "string"
        ? (args.flags["models"] as string).split(",").map((s) => s.trim()).filter(Boolean)
        : undefined;
    const { plaintextKey, newAlias, revokedAliases } = rotateKey(
      alias,
      {
        ...(tierRaw ? { tier: tierRaw as Tier } : {}),
        ...(scopeRaw ? { scope: scopeRaw as KeyScope } : {}),
        ...(models ? { modelAllowList: models } : {}),
        rpm: strictNumFlag(args.flags, "rpm"),
        tpm: strictNumFlag(args.flags, "tpm"),
        dailyTokenBudget: strictNumFlag(args.flags, "daily"),
        maxParallel: strictNumFlag(args.flags, "parallel"),
        creditLimit: strictNumFlag(args.flags, "credits"),
        ttlSeconds: strictNumFlag(args.flags, "ttl"),
      },
      cfg.keyDefaults,
      authorization
    );
    console.log(`✓ rotated '${alias}' → new active key '${newAlias}'`);
    console.log(
      revokedAliases.length
        ? `  revoked prior: ${revokedAliases.join(", ")}`
        : `  (no prior active key for '${alias}' — minted fresh)`
    );
    console.log(`\n  ${plaintextKey}\n`);
    console.warn("⚠  This is the ONLY time the key is shown — store it now. Only its sha256 hash is persisted.");
    return;
  }

  if (sub === "stage") {
    assertKnownKeyMutationFlags(args.flags, "stage");
    const alias = typeof args.flags["alias"] === "string" ? args.flags["alias"] : args.positional[1];
    const tierRaw = typeof args.flags["tier"] === "string" ? args.flags["tier"] : undefined;
    const scope = strictScopeFlag(args.flags);
    if (!alias) {
      throw new Error(
        "usage: keys stage --alias A [--scope admin|agent|ask|inference|monitor|render|tts|maintenance] [--overlap S] " +
        "[--ttl S] [limit overrides]\n" +
        "  Mints a replacement while the current credential remains active for a bounded overlap."
      );
    }
    if (tierRaw !== undefined && tierRaw !== "owner" && tierRaw !== "guest") {
      throw new Error("keys stage: --tier must be owner|guest");
    }
    const models = typeof args.flags["models"] === "string"
      ? args.flags["models"].split(",").map((value) => value.trim()).filter(Boolean)
      : undefined;
    const staged = stageKeyRotation(
      alias,
      {
        ...(tierRaw ? { tier: tierRaw as Tier } : {}),
        ...(scope ? { scope } : {}),
        ...(models ? { modelAllowList: models } : {}),
        rpm: strictNumFlag(args.flags, "rpm"),
        tpm: strictNumFlag(args.flags, "tpm"),
        dailyTokenBudget: strictNumFlag(args.flags, "daily"),
        maxParallel: strictNumFlag(args.flags, "parallel"),
        creditLimit: strictNumFlag(args.flags, "credits"),
        ttlSeconds: strictNumFlag(args.flags, "ttl"),
      },
      cfg.keyDefaults,
      { overlapSeconds: strictNumFlag(args.flags, "overlap"), ...(authorization ? { authorization } : {}) }
    );
    console.log(`✓ staged '${alias}' → replacement '${staged.newAlias}'`);
    console.log(`  plan: ${staged.plan.planId}`);
    console.log(`  overlap expires: ${staged.plan.overlapExpiresAt}`);
    console.log(`\n  ${staged.plaintextKey}\n`);
    console.warn(
      "⚠  Store this replacement now. Run an allowed gateway probe, then preflight before commit; it is never persisted."
    );
    return;
  }

  if (sub === "preflight") {
    const allowed = new Set(["plan"]);
    for (const name of Object.keys(args.flags)) {
      if (!allowed.has(name)) throw new Error(`keys preflight: unknown flag --${name}`);
    }
    const planId = typeof args.flags["plan"] === "string" ? args.flags["plan"] : args.positional[1];
    if (!planId) throw new Error("usage: keys preflight --plan PLAN");
    const plan = preflightKeyRotation(planId);
    console.log(`✓ replacement preflight passed for plan '${plan.planId}' at ${plan.preflightAt}`);
    return;
  }

  if (sub === "commit") {
    for (const name of Object.keys(args.flags)) {
      if (name !== "plan") throw new Error(`keys commit: unknown flag --${name}`);
    }
    const planId = typeof args.flags["plan"] === "string" ? args.flags["plan"] : args.positional[1];
    if (!planId) throw new Error("usage: keys commit --plan PLAN");
    const result = commitKeyRotation(planId);
    console.log(`✓ committed plan '${planId}'; active replacement '${result.activeAlias}'`);
    console.log(`  retired: ${result.revokedAliases.join(", ")}`);
    return;
  }

  if (sub === "abort") {
    for (const name of Object.keys(args.flags)) {
      if (name !== "plan") throw new Error(`keys abort: unknown flag --${name}`);
    }
    const planId = typeof args.flags["plan"] === "string" ? args.flags["plan"] : args.positional[1];
    if (!planId) throw new Error("usage: keys abort --plan PLAN");
    const plan = abortKeyRotation(planId);
    console.log(`✓ aborted plan '${plan.planId}'; prior credential set remains active`);
    return;
  }

  if (sub === "rotations") {
    const plans = listKeyRotations();
    if (plans.length === 0) {
      console.log("No credential rotation plans.");
      return;
    }
    console.log(
      `${"PLAN".padEnd(21)} ${"LOGICAL".padEnd(18)} ${"REPLACEMENT".padEnd(20)} ` +
      `${"STATUS".padEnd(10)} PREFLIGHT`
    );
    for (const plan of plans) {
      console.log(
        `${plan.planId.slice(0, 20).padEnd(21)} ${plan.logicalAlias.slice(0, 17).padEnd(18)} ` +
        `${plan.replacementAlias.slice(0, 19).padEnd(20)} ${plan.status.padEnd(10)} ` +
        `${plan.preflightAt ?? "pending"}`
      );
    }
    return;
  }

  if (sub === "list") {
    const keys = listKeys({ includeRevoked: args.flags["all"] === true });
    if (keys.length === 0) {
      console.log("No keys minted. Use `keys mint --alias A --tier guest`.");
      return;
    }
    console.log(
      `${"ALIAS".padEnd(20)} ${"LOGICAL".padEnd(16)} ${"TIER".padEnd(6)} ${"SCOPE".padEnd(10)} ${"RPM".padEnd(7)} ${"TPM".padEnd(9)} ${"DAILY".padEnd(9)} ${"PAR".padEnd(4)} ${"EXPIRES".padEnd(22)} REVOKED`
    );
    for (const k of keys) {
      // LOGICAL is the rotation family a key belongs to (#99) — what you pass to `keys rotate`.
      const logical = k.logicalAlias ?? "";
      console.log(
        `${k.alias.slice(0, 19).padEnd(20)} ${logical.slice(0, 15).padEnd(16)} ${k.tier.padEnd(6)} ${k.scope.padEnd(10)} ${String(k.rpm).padEnd(7)} ${String(k.tpm).padEnd(9)} ${String(k.dailyTokenBudget).padEnd(9)} ${String(k.maxParallel).padEnd(4)} ${(k.expiresAt ?? "never").padEnd(22)} ${k.revokedAt ?? ""}`
      );
    }
    return;
  }

  if (sub === "revoke") {
    if ("scope" in args.flags) {
      // Bulk revoke by scope (INFER-450 rollback guard). Dry-run unless --confirm is exactly set.
      for (const name of Object.keys(args.flags)) {
        if (!["scope", "confirm", "dry-run"].includes(name)) throw new Error(`keys revoke --scope: unknown flag --${name}`);
      }
      if (args.positional.length > 1) throw new Error("keys revoke --scope takes no alias");
      const scope = strictScopeFlag(args.flags)!;
      // Bulk revoke exists only as the rollback guard for scopes an older gateway would read as
      // `inference` (INFER-450 ask, INFER-562 render, INFER-341 maintenance); everything else is by alias.
      if (scope !== "ask" && scope !== "render" && scope !== "tts" && scope !== "maintenance") {
        throw new Error("keys revoke --scope only supports 'ask', 'render', 'tts' and 'maintenance'; revoke other keys by alias");
      }
      const confirm = args.flags["confirm"] === true;
      if (confirm && "dry-run" in args.flags) throw new Error("keys revoke --scope: --confirm and --dry-run are mutually exclusive");
      const result = revokeKeysByScope(scope, { dryRun: !confirm });
      console.log(
        `${confirm ? "revoked" : "dry-run: would revoke"} ${result.aliases.length} active '${scope}' key(s)` +
        (result.aliases.length > 0 ? `: ${result.aliases.join(", ")}` : "")
      );
      if (!confirm) console.log("re-run with --confirm to apply; verify with `keys inventory --scope " + scope + "`");
      return;
    }
    const alias = typeof args.flags["alias"] === "string" ? (args.flags["alias"] as string) : args.positional[1];
    if (!alias) throw new Error("usage: keys revoke --alias A | keys revoke --scope S [--confirm]");
    const ok = revokeKey(alias);
    console.log(ok ? `✓ revoked '${alias}'` : `✗ no such active key '${alias}'`);
    return;
  }

  if (sub === "invites") {
    const invites = listInvites();
    console.log(formatInvitesTable(invites));
    return;
  }

  if (sub === "invite") {
    const credits = numFlag(args.flags, "credits");
    if (credits === undefined || credits < 0) {
      throw new Error(
        "usage: keys invite --credits N [--tier guest|owner] [--model M] [--alias-prefix P]\n" +
          "  --credits N is required (the lifetime token budget; 0 = unlimited)"
      );
    }
    const tier = typeof args.flags["tier"] === "string" ? (args.flags["tier"] as string) : "guest";
    if (tier !== "owner" && tier !== "guest") throw new Error("--tier must be owner|guest");
    const model = typeof args.flags["model"] === "string" ? (args.flags["model"] as string) : undefined;
    const aliasPrefix =
      typeof args.flags["alias-prefix"] === "string" ? (args.flags["alias-prefix"] as string) : undefined;
    // The invite row needs a unique operator-facing label; derive a stable, readable one.
    const label =
      (typeof args.flags["label"] === "string" ? (args.flags["label"] as string) : undefined) ??
      `invite-${new Date().toISOString().replace(/[:.]/g, "-")}`;

    const { code } = createInvite({
      label,
      tier: tier as Tier,
      creditLimit: credits,
      modelAllowList: model ? [model] : undefined,
      aliasPrefix,
    });
    const baseUrl = (process.env["HOMESERVER_PUBLIC_URL"] ?? "https://inference.example.com").replace(/\/$/, "");
    const friendName = aliasPrefix ?? label;
    console.log(`✓ created ${tier} invite '${label}' (credits=${credits === 0 ? "unlimited" : credits})`);
    console.log(`\n  ${code}\n`);
    console.warn("⚠  This is the ONLY time the invite code is shown — share it now. Only its sha256 hash is persisted.");
    console.log(`\n${shareBlock(friendName, code, credits, baseUrl)}`);
    return;
  }

  console.log("usage: keys <mint|rotate|list|revoke|invite|invites|restrict|limits|files> ...");
}

function strFlag(flags: Record<string, string | boolean>, name: string): string | undefined {
  const v = flags[name];
  return typeof v === "string" ? v : undefined;
}

async function cmdDeepResearch(args: ParsedArgs): Promise<void> {
  const query = strFlag(args.flags, "query") ?? args.positional.join(" ");
  if (!query) throw new Error('deep-research: --query "..." (or positional text) is required');
  const depthRaw = strFlag(args.flags, "depth");
  const brainRaw = strFlag(args.flags, "brain");
  const res = await runDeepResearch({
    query,
    nowIso: new Date().toISOString(),
    ...(depthRaw === "quick" || depthRaw === "thorough" ? { depth: depthRaw } : {}),
    ...(brainRaw === "local" || brainRaw === "hybrid" ? { brain: brainRaw } : {}),
    ...(args.flags["sensitive"] ? { sensitive: true } : {}),
    ...(strFlag(args.flags, "out") ? { outputDir: strFlag(args.flags, "out")! } : {}),
    ...(args.flags["no-ledger"] ? { noLedger: true } : {}),
  });
  console.log(JSON.stringify({ slug: res.slug, reportPath: res.reportPath, popularPath: res.popularPath, stats: res.stats }, null, 2));
}

/**
 * Parse a human duration ("30s", "10m", "2h", or a bare number = seconds) to milliseconds.
 * Pure — returns null for anything unparseable. Exported for unit testing.
 */
export function parseDurationMs(raw: string | undefined): number | null {
  if (!raw) return null;
  const m = /^(\d+(?:\.\d+)?)\s*(s|m|h)?$/i.exec(raw.trim());
  if (!m) return null;
  const n = parseFloat(m[1]!);
  const unit = (m[2] ?? "s").toLowerCase();
  const mult = unit === "h" ? 3_600_000 : unit === "m" ? 60_000 : 1_000;
  return Math.round(n * mult);
}

/**
 * Render the GPU-lease queue and the separately observed mkdir mutex for `gpu status`. Pure (takes
 * snapshots + a clock) so it is unit-testable. `now` lets remaining-ETA be computed deterministically.
 */
export function formatGpuStatus(sel: HolderSelection, now: number, mutex: GpuMutexObservation): string {
  const mutexLine = (() => {
    if (mutex.state === "occupied") {
      if (mutex.owner) {
        return `GPU mutex: occupied (recorded owner id=${mutex.owner.id} pid=${mutex.owner.pid} state=${mutex.ownerState})`;
      }
      return `GPU mutex: occupied (recorded owner unavailable state=${mutex.ownerState})`;
    }
    if (mutex.state === "absent") return "GPU mutex: absent (no mutex observed)";
    return `GPU mutex: UNKNOWN (${mutex.reason})`;
  })();
  const note = "Note: ticket and mutex are separately sampled; owner* means the recorded owner ID matches a queued ticket, not a liveness claim.";
  if (sel.live.length === 0) return [mutexLine, "GPU queue: empty.", note].join("\n");
  const fmtAgo = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60_000)}m`);
  const lines = sel.live.map((t, i) => {
    const role = mutex.state === "occupied" && mutex.owner?.id === t.id ? "owner*" : `queued#${i + 1}`;
    const held = fmtAgo(now - t.enqueuedAt);
    const eta =
      t.etaMs != null ? ` eta~${fmtAgo(Math.max(0, t.etaMs - (now - t.enqueuedAt)))}` : "";
    const purpose = t.purpose ? ` "${t.purpose}"` : "";
    return `  ${role.padEnd(9)} ${t.model.padEnd(22)} ${held.padStart(4)}${eta} [${t.host}/${t.pid}]${purpose}`;
  });
  return [mutexLine, `GPU leases (${sel.live.length} live${sel.stale.length ? `, ${sel.stale.length} stale` : ""}):`, ...lines, note].join("\n");
}

/**
 * `gpu` — coordinate heavy batch jobs against the serial GPU (issue #88).
 *   gpu status                                              show who holds the GPU + the queue
 *   gpu run --model X [--eta 10m] [--purpose "…"] -- <cmd>  acquire (FIFO), run <cmd>, release
 */
async function cmdGpu(argv: string[]): Promise<void> {
  const sub = argv[0];
  const cfg = loadConfig();
  const dir = cfg.gpuLeaseDir;
  const staleMs = cfg.gpuLeaseStaleMs;

  if (sub === "status") {
    const now = Date.now();
    const [mutex, queue] = await Promise.all([
      observeGpuLeaseMutex(dir, { staleMs }),
      gpuLeaseStatus(dir, { staleMs }),
    ]);
    console.log(formatGpuStatus(queue, now, mutex));
    return;
  }

  if (sub === "run") {
    const sepIdx = argv.indexOf("--");
    if (sepIdx < 0 || sepIdx === argv.length - 1) {
      throw new Error('gpu run: usage `gpu run --model <id> [--eta 10m] [--purpose "…"] -- <command…>`');
    }
    const flags = parseArgs(argv.slice(1, sepIdx)).flags;
    const command = argv.slice(sepIdx + 1);
    const model = strFlag(flags, "model") ?? "(unspecified)";
    const purpose = strFlag(flags, "purpose") ?? command.join(" ").slice(0, 80);
    const etaMs = parseDurationMs(strFlag(flags, "eta"));

    // While WAITING, Ctrl-C aborts the queue wait (releases our ticket and exits).
    const ac = new AbortController();
    const abortWait = () => ac.abort();
    process.once("SIGINT", abortWait);
    process.once("SIGTERM", abortWait);

    let lease;
    let lastMsg = "";
    // Holds the running child so a stolen-lease event can terminate it. Set once we spawn.
    const childRef: { proc?: ReturnType<typeof spawn> } = {};
    let leaseLost = false;
    try {
      lease = await acquireGpuLease({
        model,
        purpose,
        etaMs,
        dir,
        staleMs,
        signal: ac.signal,
        onLeaseLost: () => {
          // The GPU was reclaimed out from under us (a stale-reclaim during an event-loop stall).
          // Stop our job NOW so we don't run concurrently with the new holder.
          leaseLost = true;
          console.error("[gpu] WARNING: lease lost (reclaimed by another job) — terminating.");
          childRef.proc?.kill("SIGTERM");
        },
        onWait: (pos, holder) => {
          const msg = holder
            ? `waiting for GPU — position ${pos} behind ${holder.model} [${holder.host}/${holder.pid}]${holder.purpose ? ` "${holder.purpose}"` : ""}`
            : `waiting for GPU — position ${pos}`;
          if (msg !== lastMsg) {
            console.error(`[gpu] ${msg}`);
            lastMsg = msg;
          }
        },
      });
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        console.error("[gpu] cancelled while waiting — released our place in line.");
        process.exit(130);
      }
      throw err;
    }
    process.removeListener("SIGINT", abortWait);
    process.removeListener("SIGTERM", abortWait);
    console.error(`[gpu] acquired — running: ${command.join(" ")}`);

    // While HOLDING, forward signals to the child and release once it exits.
    const code = await new Promise<number>((resolve) => {
      const child = spawn(command[0]!, command.slice(1), { stdio: "inherit" });
      childRef.proc = child;
      const forward = (sig: NodeJS.Signals) => {
        if (!child.killed) child.kill(sig);
      };
      process.on("SIGINT", forward);
      process.on("SIGTERM", forward);
      child.on("error", (err) => {
        console.error(`[gpu] failed to spawn command: ${err.message}`);
        resolve(127);
      });
      child.on("exit", (c, signal) => {
        process.removeListener("SIGINT", forward);
        process.removeListener("SIGTERM", forward);
        resolve(c ?? (signal ? 1 : 0));
      });
    });
    await lease.release();
    // A lost lease is a failure even if the (killed) child happened to exit 0.
    const exitCode = leaseLost ? 75 : code; // 75 = EX_TEMPFAIL (retryable)
    console.error(`[gpu] released (exit ${exitCode}${leaseLost ? ", lease lost" : ""}).`);
    process.exit(exitCode);
  }

  console.log(
    "gpu: coordinate heavy batch jobs on the serial GPU (issue #88)\n" +
      "  gpu status\n" +
      '  gpu run --model <id> [--eta 10m] [--purpose "…"] -- <command…>'
  );
}

/**
 * code-loop admin (#116). Phase 1 exposes the CAGE SELF-TEST — the ship gate: it runs the
 * confinement probe inside the exact cage argv (systemd-run resource caps + pasta egress block +
 * bwrap filesystem view) with the gateway relay up, and asserts secrets are unreadable, writes to
 * the read-only toolchain fail, external egress is blocked, and the gateway is reachable (200).
 *
 *   tsx src/homeserver/cli.ts code-loop cage-test
 *   # On the box the gateway binds the tailnet IP, so target it explicitly:
 *   HOMESERVER_HOST=192.0.2.10 tsx src/homeserver/cli.ts code-loop cage-test
 *   tsx src/homeserver/cli.ts code-loop cage-test --gateway-url http://192.0.2.10:8080
 */
async function cmdCodeLoop(rawArgs: string[]): Promise<void> {
  const sub = rawArgs[0];
  if (sub !== "cage-test") {
    console.log("Usage: code-loop cage-test [--gateway-url http://host:port]");
    process.exitCode = 2;
    return;
  }
  const cfg = loadConfig();
  const home = homedir();
  const nm = resolveNodeModulesDir(cfg.codeLoopNodeModulesDir);

  // Resolve the gateway target: --gateway-url overrides HOMESERVER_HOST/PORT (the worktree has no
  // .env, so the config defaults to loopback; on the box the gateway binds the tailnet IP).
  let gwHost = cfg.gatewayHost;
  let gwPort = cfg.gatewayPort;
  const gi = rawArgs.indexOf("--gateway-url");
  if (gi !== -1 && rawArgs[gi + 1]) {
    try {
      const u = new URL(rawArgs[gi + 1]!);
      gwHost = u.hostname;
      gwPort = u.port ? Number(u.port) : 8080;
    } catch {
      console.error(`invalid --gateway-url: ${rawArgs[gi + 1]}`);
      process.exitCode = 2;
      return;
    }
  }

  // Mirror the runtime's wiring: punch the pi-visibility ro holes through the home tmpfs and
  // (when provisioned) assert job RUNNABILITY — pi + its models.json visible in-cage — not just
  // confinement (the arm the 2026-07-02 live smoke was missing).
  const extraRoBinds = piVisibilityBinds(cfg.codeLoopPiBin, cfg.codeLoopPiAgentDir);
  const runnability = {
    piBin: cfg.codeLoopPiBin !== "" ? cfg.codeLoopPiBin : null,
    piAgentDir: cfg.codeLoopPiAgentDir !== "" ? cfg.codeLoopPiAgentDir : null,
  };
  const cageBuildArgv = (sandboxDir: string, unitName: string): string[] =>
    buildCageArgv({
      sandboxDir,
      homeDir: home,
      forwardPort: cfg.codeLoopForwardPort,
      nodeModulesDir: nm,
      unitName,
      piAgentDir: cfg.codeLoopPiAgentDir,
      innerPath: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
      runtimeMaxSec: Math.max(150, cfg.codeLoopCaps.wallSMax + 30),
      extraRoBinds,
    });

  const r = await runCageSelfTestWithRelay(
    cageBuildArgv,
    codeLoopSecretPath(process.cwd()),
    cfg.codeLoopForwardPort,
    gwHost,
    gwPort,
    cfg.codeLoopApiKey,
    "required",
    resolve(cfg.codeLoopWorkroot),
    runnability
  );
  if (r.ok) {
    const runnable = [
      ...(runnability.piBin !== null ? [`pi visible at ${runnability.piBin}`] : []),
      ...(runnability.piAgentDir !== null ? [`models.json visible at ${runnability.piAgentDir}/models.json`] : []),
    ];
    console.log(
      `cage self-test: PASS (secrets unreadable, ro-mount write denied, egress blocked, gateway ${gwHost}:${gwPort} reachable` +
        (runnable.length > 0 ? `, ${runnable.join(", ")}` : "") +
        ")"
    );
  } else {
    console.error("cage self-test: FAIL");
    for (const f of r.failures) console.error(`  - ${f}`);
    process.exitCode = 1;
  }
}

/**
 * INFER-518 operator surface for the OAuth layer on POST /mcp. Never prints token material other
 * than the one-time consent code it mints.
 */
export function cmdOAuth(args: ParsedArgs): void {
  const sub = args.positional[0];
  try {
    if (sub === "consent-code") {
      const key = strFlag(args.flags, "key");
      if (!key) throw new Error("usage: oauth consent-code --key <alias> [--ttl-minutes N] [--label L]");
      const minutes = numFlag(args.flags, "ttl-minutes");
      const result = createConsentCode({
        keyAlias: key,
        ttlSeconds: minutes === undefined ? undefined : Math.round(minutes * 60),
        label: strFlag(args.flags, "label"),
      });
      console.log(`✓ consent code '${result.label}' for key '${result.keyAlias}' (expires ${result.expiresAt}, single use)`);
      console.log(`\n  ${result.code}\n`);
      console.warn("⚠  Shown once; only its hash is stored. Paste it into the M5 consent page when connecting the client.");
      return;
    }
    if (sub === "list") {
      const includeRevoked = args.flags["all"] === true;
      const grants = listGrants({ includeRevoked });
      if (args.flags["json"] === true) {
        const clients = listClients().filter((c) => includeRevoked || c.revokedAt === null);
        console.log(JSON.stringify({ grants, clients }, null, 2));
        return;
      }
      console.log(`${"GRANT".padEnd(42)} ${"KEY".padEnd(20)} ${"CLIENT".padEnd(24)} ${"CREATED".padEnd(24)} ${"LAST USED".padEnd(24)} REVOKED`);
      for (const g of grants) {
        console.log(
          `${g.grantId.padEnd(42)} ${g.keyAlias.slice(0, 19).padEnd(20)} ${(g.clientName ?? g.clientId).slice(0, 23).padEnd(24)} ` +
          `${g.createdAt.padEnd(24)} ${(g.lastUsedAt ?? "never").padEnd(24)} ${g.revokedAt ? `${g.revokedAt} (${g.revokedReason})` : "-"}`
        );
      }
      return;
    }
    if (sub === "revoke") {
      const grant = strFlag(args.flags, "grant");
      const client = strFlag(args.flags, "client");
      const key = strFlag(args.flags, "key");
      if ([grant, client, key].filter((v) => v !== undefined).length !== 1) {
        throw new Error("usage: oauth revoke --grant <id> | --client <id> | --key <alias>");
      }
      if (grant) {
        console.log(revokeGrant(grant) ? `✓ revoked grant '${grant}'` : `✗ no such active grant '${grant}'`);
      } else if (client) {
        const r = revokeClient(client);
        console.log(r.client ? `✓ revoked client '${client}' and ${r.grants} grant(s)` : `✗ no such active client '${client}'`);
      } else if (key) {
        console.log(`✓ revoked ${revokeGrantsForKey(key)} grant(s) bound to key '${key}' (the key itself is unchanged)`);
      }
      return;
    }
  } catch (err) {
    if (err instanceof OAuthError) throw new Error(`oauth ${sub}: ${err.message}`);
    throw err;
  }
  console.log("usage: oauth <consent-code|list|revoke> ...");
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const args = parseArgs(argv.slice(1));

  switch (cmd) {
    case "serve": {
      const handle = await startGateway();
      let stopping = false;
      const onSignal = (signal: NodeJS.Signals): void => {
        if (stopping) return;
        stopping = true;
        void handle.stop().then(
          () => { process.exit(signal === "SIGINT" ? 130 : 0); },
          (err) => {
            console.error("[gateway] shutdown failed:", err);
            process.exit(1);
          },
        );
      };
      process.once("SIGTERM", () => onSignal("SIGTERM"));
      process.once("SIGINT", () => onSignal("SIGINT"));
      break;
    }
    case "models":
      await cmdModels();
      break;
    case "load":
      await cmdLoad(args);
      break;
    case "unload":
      await cmdUnload(args);
      break;
    case "ensure-ctx":
      await cmdEnsureCtx(args);
      break;
    case "download":
      await cmdDownload(args);
      break;
    case "probe":
      await cmdProbe(args);
      break;
    case "delegate":
      await cmdDelegate(args);
      break;
    case "ledger":
      cmdLedger();
      break;
    case "residency":
      await cmdResidency(args);
      break;
    case "keys":
      cmdKeys(args);
      break;
    case "oauth":
      cmdOAuth(args);
      break;
    case "deep-research":
      await cmdDeepResearch(args);
      break;
    case "gpu":
      // gpu needs the RAW argv (the `--` command separator is meaningful), not parsed flags.
      await cmdGpu(argv.slice(1));
      break;
    case "code-loop":
      await cmdCodeLoop(argv.slice(1));
      break;
    default:
      console.log(
        "Commands: serve | models | load | unload | ensure-ctx | download | probe | delegate | ledger | residency | keys | oauth | deep-research | gpu | code-loop\n" +
          "Examples:\n" +
          "  tsx src/homeserver/cli.ts ensure-ctx --ctx 32768\n" +
          "  tsx src/homeserver/cli.ts probe --all\n" +
          '  tsx src/homeserver/cli.ts delegate --prompt "Return OK" --model mellum --delegator openai/gpt-5.5   # local model + cloud brain\n' +
          "  tsx src/homeserver/cli.ts ledger\n" +
          "  tsx src/homeserver/cli.ts residency [--json]\n" +
          "  tsx src/homeserver/cli.ts keys mint --alias laptop --tier owner   # defaults to agent + 90d\n" +
          "  tsx src/homeserver/cli.ts keys mint --alias claude --tier owner --scope agent\n" +
          "  tsx src/homeserver/cli.ts keys mint --alias box-agent --tier owner --scope ask --models mellum --credits 200000   # MCP ask only (INFER-450)\n" +
          "  tsx src/homeserver/cli.ts keys rotate --alias harness   # revoke old + mint fresh (#99)\n" +
          "  tsx src/homeserver/cli.ts keys files --alias claude-connector --roots /home/magnus/blind-context/gille-inference   # ask files grant (INFER-524)\n" +
          "  tsx src/homeserver/cli.ts keys inventory --stale-days 30 [--scope ask | --plan | --static] [--json]   # --static is counts only and takes no --scope\n" +
          "  tsx src/homeserver/cli.ts keys restrict --alias harness --scope agent --expires-in 2592000 [--dry-run]\n" +
          "  tsx src/homeserver/cli.ts keys revoke --scope ask [--confirm]   # ask, render, tts or maintenance ONLY; dry-run unless --confirm; REQUIRED before rolling the gateway back below the version that added the scope\n" +
          "  tsx src/homeserver/cli.ts keys stage --alias harness --scope agent --overlap 3600\n" +
          "  tsx src/homeserver/cli.ts keys authorize stage --alias gateway-owner --scope admin   # challenge for a security-key touch (INFER-341)\n" +
          "  tsx src/homeserver/cli.ts keys touch-status | keys touch-test   # is the touch gate on; prove an enrolled key\n" +
          "  tsx src/homeserver/cli.ts keys preflight --plan rot_...\n" +
          "  tsx src/homeserver/cli.ts keys commit --plan rot_...\n" +
          "  tsx src/homeserver/cli.ts keys invite --credits 500000 --tier guest --model qwen3\n" +
          "  tsx src/homeserver/cli.ts keys list\n" +
          "  tsx src/homeserver/cli.ts oauth consent-code --key cloud-claude [--ttl-minutes 15]   # one-time code for the MCP OAuth consent page (INFER-518)\n" +
          "  tsx src/homeserver/cli.ts oauth list [--all] [--json]\n" +
          "  tsx src/homeserver/cli.ts oauth revoke --grant hsg_... | --client hsc_... | --key cloud-claude\n" +
          '  tsx src/homeserver/cli.ts deep-research --query "impact of GLP-1 drugs on cardiovascular outcomes" --depth thorough\n' +
          "  tsx src/homeserver/cli.ts gpu status\n" +
          '  tsx src/homeserver/cli.ts gpu run --model qwen3-coder-next-80b --eta 20m --purpose cascade -- tsx scripts/cascade-gate-experiment.ts\n' +
          "  tsx src/homeserver/cli.ts serve"
      );
  }
}

// Run main() only when invoked as the entrypoint — NOT when imported (e.g. a test importing the
// pure helpers shouldn't execute the CLI and print help as a side-effect).
const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
