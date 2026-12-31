/**
 * Window-safe roster change on the M5 (INFER-607; first uses INFER-574 agent-swarm and INFER-583
 * LFM3-1.7B). Pure logic for scripts/roster-change.ts.
 *
 * A roster change (add one llama.cpp, Gufo or Loom entry, or replace one) restarts llama-swap, which drops every
 * resident model. Under INFER-563 that is only allowed inside a verified exclusive maintenance
 * window held through restoration. The runner therefore: opens the window, applies the reviewed
 * spec with the existing transaction (scripts/promote-manual.ts: backup → apply → read back →
 * restart → listed → warm-up → rollback on failure), unloads the new model again, reloads the single
 * model that was resident before the window, proves residency equals that model, and only then
 * releases the window. A change that cannot prove restoration keeps the window until its TTL.
 *
 * The reviewed config is deploy/roster/current.json. The spec keeps its /operator-resolve/
 * placeholders; the config maps each placeholder prefix to a real directory on the box.
 *
 * Removing an entry (INFER-750) goes through the same window with its own config, deploy/roster/remove.json,
 * and so does changing which models stay loaded together (INFER-746), with deploy/roster/residents.json.
 */
import { GateBAbort } from "./gate-b-calibration.js";
import type { GufoServingSpec, LlamaServingSpec, LoomDecisionSpec, LoomServingSpec, ManualServingSpec, NativeServingSpec } from "./manual-promotion.js";
import { ggufShards, parseManualSpec } from "./manual-promotion.js";
import { mayStayLoaded, parseResidentSets } from "./resident-lane.js";
import { gateBWarmupRequest } from "./strix-residency.js";
import { gatewayRevisionProblem, pinnedInputsProblems, residentDriftProblem } from "./release-canary.js";

/**
 * What a Gufo entry serves besides its GGUF (INFER-545). The launcher has no `--version`, so the
 * runtime is pinned by content: the installed launcher, and the env file that names the exact
 * /nix/store paths of the closure `stage-gufo-runtime.sh install` verified against its manifest.
 */
export interface GufoPins {
  /** Digest (64 hex) of the image the closure was exported from; its first 12 name the release directory. */
  imageSha256: string;
  launcherSha256: string;
  envSha256: string;
  /** Required exactly when the spec has a draft model or a projector. */
  draftSha256?: string;
  mmprojSha256?: string;
  /** Shards 2..n of a split GGUF, in order (INFER-730); `ggufSha256` pins the first. */
  shardSha256s?: string[];
}

/**
 * A Loom release (INFER-537) is pinned by its package manifest, which names every file below
 * <release>/tree with its sha256, and by the launcher beside it.
 */
export interface LoomPins {
  /** Its first 12 characters end the release directory's name. */
  manifestSha256: string;
  launcherSha256: string;
}

/**
 * The PyTorch Nimble release (INFER-731), kept as the way back from Loom. Its directory is
 * root-owned and named by the commit it was installed from. `ggufSha256` pins its adapter weights.
 */
export interface NativePins {
  release: string;
  serverScriptSha256: string;
}

export type RosterServingSpec = LlamaServingSpec | GufoServingSpec | LoomServingSpec | LoomDecisionSpec | NativeServingSpec;

export interface RosterConfig {
  ticket: string;
  action: "add" | "replace";
  /** Repository-relative spec path under deploy/specs/. */
  spec: string;
  /** Placeholder prefix → real directory prefix, both ending in "/". */
  resolve: Record<string, string>;
  ggufSha256: string;
  /** Pins the projector GGUF when a llama.cpp spec sets `mmproj` (INFER-744). */
  mmprojSha256?: string;
  /** Pins the draft model GGUF when a llama.cpp spec sets `draft_model` (INFER-744). */
  draftSha256?: string;
  /** Full llama.cpp commit the runtime binary must report (short form in `--version`); llama.cpp specs only. */
  runtimeCommit?: string;
  /** Pins of a Gufo spec (INFER-545); exactly one of `runtimeCommit`, `gufo`, `loom` and `native` is set. */
  gufo?: GufoPins;
  /** Pins of a Loom spec (INFER-537). */
  loom?: LoomPins;
  /** Pins of the PyTorch Nimble spec (INFER-731). */
  native?: NativePins;
  windowSeconds: number;
  /**
   * Served-entry ceiling for an add (promote-manual's guard against an unbounded roster). Reviewed
   * per change: the live roster may already be above promote-manual's default of 12.
   */
  maxServed: number;
  /**
   * The entry must be grant-only (INFER-574): the runner refuses unless the gateway's
   * HOMESERVER_GRANT_ONLY_MODELS already lists the key, so it is never offered to every key.
   */
  grantOnly: boolean;
  /**
   * The entry's tool-call qualification requires the gateway's INFER-608 tool_choice="none"
   * stripping mode (`strip-tools-v1`); refuse promotion if the running gateway does not advertise it.
   */
  requireToolChoiceNoneStrip?: boolean;
}

/** Remove served entries (INFER-750). Names only the models: their files stay on disk. */
export interface RosterRemoveConfig {
  ticket: string;
  action: "remove";
  /** Taken out together, in one window with one restart (INFER-773). */
  models: string[];
  windowSeconds: number;
}

/** Change which models stay loaded together (INFER-746). The first set is the heaviest: the run proves it. */
export interface RosterResidentsConfig {
  ticket: string;
  action: "residents";
  /** Empty removes the resident sets again. */
  sets: string[][];
  /** Entry idle timeouts to set, in seconds; 0 never unloads by itself. */
  ttl: Record<string, number>;
  /** Usable host memory that must be left with the first set loaded. */
  minFreeGib: number;
  windowSeconds: number;
}

/**
 * Root-owned evidence (INFER-607 review): the root runner never writes through a path the operator
 * account controls. Directories 0755 and files 0644, so `op` reads them without sudo.
 */
export const ROSTER_RUNS_ROOT = "/var/lib/m5-roster/runs";
/** op run ids: lower-case, digits and dashes (e.g. roster-20261211t020000z). */
export const ROSTER_RUN_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** True when HOMESERVER_GRANT_ONLY_MODELS (comma list, as config.ts reads it) names the key. */
export function grantOnlyListed(envValue: string | undefined, key: string): boolean {
  return (envValue ?? "").split(",").map((s) => s.trim()).includes(key);
}

/** The value systemd's EnvironmentFile= ends up with: the last assignment wins. */
export function lastEnvValue(text: string, key: string): string | undefined {
  let value: string | undefined;
  for (const line of text.split("\n")) {
    const m = new RegExp(`^\\s*(?:export\\s+)?${key}=(.*)$`).exec(line);
    if (m !== null) value = m[1]!.trim().replace(/^(['"])(.*)\1$/, "$2");
  }
  return value;
}

/**
 * The live gateway, not a file, decides who sees a grant-only model: a key that does not name the
 * model (the runner's admin key names none) must get 403 model_not_allowed for it. A gateway
 * without grant-only support, or one not restarted with the env, answers anything else.
 */
/** True only for a well-formed GET /admin/models/grant-only body whose list names the key. */
export function grantOnlyPolicyLists(body: unknown, key: string): boolean {
  const list = (body as { grantOnlyModels?: unknown } | null)?.grantOnlyModels;
  return Array.isArray(list) && list.every((m) => typeof m === "string") && list.includes(key);
}

/** True only when the running gateway advertises INFER-608 tool_choice="none" stripping. */
export function gatewayToolChoiceNoneStripped(toolChoiceNone: unknown): boolean {
  return toolChoiceNone === "strip-tools-v1";
}

/** True only when a GET /admin/maintenance/window body still confirms the exact opened exclusive window. */
export function sameActiveExclusiveWindow(
  body: unknown,
  opened: { startedAt?: unknown; expiresAt?: unknown; holdModel?: unknown },
): boolean {
  if (typeof body !== "object" || body === null) return false;
  const r = body as { active?: unknown; evidence?: unknown };
  if (r.active !== true || typeof r.evidence !== "object" || r.evidence === null) return false;
  const ev = r.evidence as { mode?: unknown; startedAt?: unknown; expiresAt?: unknown; holdModel?: unknown };
  return ev.mode === "exclusive"
    && ev.holdModel === "single"
    && typeof opened.startedAt === "string" && ev.startedAt === opened.startedAt
    && typeof opened.expiresAt === "string" && ev.expiresAt === opened.expiresAt
    && ev.holdModel === opened.holdModel;
}

/**
 * Null when the window's evidence proves one confirmed job-queue hold through the window's end
 * (INFER-604 `holdModel: "single"`; a null hold means no queue is installed, so nothing can end the
 * fence early), otherwise the reason it does not.
 */
export function windowHoldCovers(evidence: { holdModel?: unknown; jobHoldExpiresAt?: unknown; expiresAt?: unknown }): string | null {
  if (evidence["holdModel"] !== "single") return "the gateway does not report holdModel \"single\" (older gateway)";
  const expiresAt = typeof evidence["expiresAt"] === "string" ? Date.parse(evidence["expiresAt"]) : NaN;
  if (!Number.isFinite(expiresAt)) return "the window has no readable expiresAt";
  const hold = evidence["jobHoldExpiresAt"];
  if (hold === null) return null;
  const holdAt = typeof hold === "string" ? Date.parse(hold) : NaN;
  if (!Number.isFinite(holdAt)) return "jobHoldExpiresAt is missing or unreadable";
  return holdAt >= expiresAt ? null : "the job-queue hold ends before the window";
}

/** Exclusive window duration for fenced recovery of an interrupted roster promotion (INFER-620). */
export const ROSTER_RECOVER_WINDOW_SECONDS = 1800;

export const ROSTER_LIMITS = {
  /** Same floor as gate B and the canary: at least 8 GiB usable host memory before and after. */
  minUsableBytes: 8 * 1024 ** 3,
  /** 30 min: the TTL floor plus the 180 s reserve plus time for the mandatory GGUF hash. */
  minWindowSeconds: 1800,
  maxWindowSeconds: 3600,
  /** Drain before the change, end margin, and time kept for rollback and restoration. */
  drainSeconds: 60,
  endMarginSeconds: 120,
  /**
   * Worst case of every bounded step after the change starts: install 90 s + restart 90 s + listed
   * 60 s + warm-up 180 s, a full rollback (install, restart, listed: 240 s), unload 75 s, roster read
   * 10 s, restore 300 s, residency and host checks (two rounds of up to 4 × 10 s) and poll overshoot
   * ≈ 1,170 s, rounded up to 1,250 s. The runner starts the change only
   * when at least this much of the child's deadline is left, so restoration finishes inside the TTL.
   */
  mutationBudgetSeconds: 1250,
  /** The child is told to stop this long before the server TTL (it never cuts a transaction). */
  abortBeforeExpirySeconds: 60,
  /** TTL floor: drain + mutation budget + abort margin. */
  minWorkSeconds: 1380,
  /** Hard upper bound for a config's maxServed. */
  maxServedCeiling: 30,
} as const;

const PLACEHOLDER = /^\/operator-resolve\/[a-z0-9-]{1,40}\/$/;
const REAL_PREFIX = /^\/home\/magnus\/[A-Za-z0-9._-]{1,64}\/$/;
const SPEC_PATH = /^deploy\/specs\/[a-z0-9][a-z0-9.-]{0,63}\.yaml$/;

function fail(message: string): never {
  throw new Error(`roster config: ${message}`);
}

function parseGufoPins(raw: unknown): GufoPins {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) fail("gufo must be an object");
  const pins = raw as Record<string, unknown>;
  const required = ["imageSha256", "launcherSha256", "envSha256"];
  const known = new Set([...required, "draftSha256", "mmprojSha256", "shardSha256s"]);
  for (const [name, value] of Object.entries(pins)) {
    if (!known.has(name)) fail(`unknown field gufo.${name}`);
    if (name === "shardSha256s") {
      if (!Array.isArray(value) || value.length < 1 || value.length > 19 || !value.every((v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v))) {
        fail("gufo.shardSha256s must be 1–19 sha256 values of 64 lowercase hex");
      }
      continue;
    }
    if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) fail(`gufo.${name} must be 64 lowercase hex`);
  }
  for (const name of required) if (pins[name] === undefined) fail(`gufo.${name} is required`);
  return pins as unknown as GufoPins;
}

function parseLoomPins(raw: unknown): LoomPins {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) fail("loom must be an object");
  const pins = raw as Record<string, unknown>;
  for (const name of Object.keys(pins)) if (name !== "manifestSha256" && name !== "launcherSha256") fail(`unknown field loom.${name}`);
  const { manifestSha256, launcherSha256 } = pins;
  if (typeof manifestSha256 !== "string" || !/^[0-9a-f]{64}$/.test(manifestSha256)) fail("loom.manifestSha256 must be 64 lowercase hex");
  if (typeof launcherSha256 !== "string" || !/^[0-9a-f]{64}$/.test(launcherSha256)) fail("loom.launcherSha256 must be 64 lowercase hex");
  return { manifestSha256, launcherSha256 };
}

function parseNativePins(raw: unknown): NativePins {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) fail("native must be an object");
  const pins = raw as Record<string, unknown>;
  for (const name of Object.keys(pins)) if (name !== "release" && name !== "serverScriptSha256") fail(`unknown field native.${name}`);
  const { release, serverScriptSha256 } = pins;
  if (typeof release !== "string" || !/^[0-9a-f]{40}$/.test(release)) fail("native.release must be a full 40-hex commit");
  if (typeof serverScriptSha256 !== "string" || !/^[0-9a-f]{64}$/.test(serverScriptSha256)) fail("native.serverScriptSha256 must be 64 lowercase hex");
  return { release, serverScriptSha256 };
}

/** What identifies the runtime in approvals and summaries: llama.cpp commit, Gufo image, Loom manifest or PyTorch release. */
export function runtimeIdentity(config: RosterConfig): string {
  return config.runtimeCommit ?? config.gufo?.imageSha256 ?? config.loom?.manifestSha256 ?? config.native?.release ?? "";
}

export function parseRosterConfig(text: string): RosterConfig {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text) as Record<string, unknown>;
  } catch {
    fail("not valid JSON");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) fail("must be an object");
  const known = new Set(["ticket", "action", "spec", "resolve", "ggufSha256", "mmprojSha256", "draftSha256", "runtimeCommit", "gufo", "loom", "native", "windowSeconds", "maxServed", "grantOnly", "requireToolChoiceNoneStrip"]);
  for (const key of Object.keys(raw)) if (!known.has(key)) fail(`unknown field ${key}`);
  const { ticket, action, spec, resolve, ggufSha256, mmprojSha256, draftSha256, runtimeCommit, gufo, loom, native, windowSeconds, maxServed, grantOnly, requireToolChoiceNoneStrip } = raw;
  if (typeof ticket !== "string" || !/^INFER-\d{1,5}$/.test(ticket)) fail("ticket must be INFER-<n>");
  if (action !== "add" && action !== "replace") fail("action must be add or replace");
  if (typeof spec !== "string" || !SPEC_PATH.test(spec)) fail("spec must be deploy/specs/<name>.yaml");
  if (typeof resolve !== "object" || resolve === null || Array.isArray(resolve)) fail("resolve must be an object");
  const map: Record<string, string> = {};
  for (const [from, to] of Object.entries(resolve as Record<string, unknown>)) {
    if (!PLACEHOLDER.test(from)) fail(`resolve key ${from} must be /operator-resolve/<name>/`);
    if (typeof to !== "string" || !REAL_PREFIX.test(to) || to.split("/").includes("..")) fail(`resolve value for ${from} must be /home/magnus/<dir>/`);
    map[from] = to;
  }
  // A Loom or PyTorch spec names only root-owned release directories, so it has nothing to resolve.
  if ((Object.keys(map).length === 0) !== (loom !== undefined || native !== undefined) || Object.keys(map).length > 4) {
    fail("resolve must map 1–4 prefixes (none with loom or native pins)");
  }
  if (typeof ggufSha256 !== "string" || !/^[0-9a-f]{64}$/.test(ggufSha256)) fail("ggufSha256 must be 64 lowercase hex");
  if (mmprojSha256 !== undefined && (typeof mmprojSha256 !== "string" || !/^[0-9a-f]{64}$/.test(mmprojSha256))) {
    fail("mmprojSha256 must be 64 lowercase hex");
  }
  if (draftSha256 !== undefined && (typeof draftSha256 !== "string" || !/^[0-9a-f]{64}$/.test(draftSha256))) {
    fail("draftSha256 must be 64 lowercase hex");
  }
  if ([runtimeCommit, gufo, loom, native].filter((x) => x !== undefined).length !== 1) fail("exactly one of runtimeCommit, gufo, loom and native is required");
  if (runtimeCommit !== undefined && (typeof runtimeCommit !== "string" || !/^[0-9a-f]{40}$/.test(runtimeCommit))) {
    fail("runtimeCommit must be a full 40-hex commit");
  }
  if (runtimeCommit === undefined && (mmprojSha256 !== undefined || draftSha256 !== undefined)) {
    fail("top-level mmprojSha256 and draftSha256 are only valid with runtimeCommit (llama.cpp specs)");
  }
  const pins = gufo === undefined ? undefined : parseGufoPins(gufo);
  const loomPins = loom === undefined ? undefined : parseLoomPins(loom);
  const nativePins = native === undefined ? undefined : parseNativePins(native);
  if (
    typeof windowSeconds !== "number" || !Number.isInteger(windowSeconds) ||
    windowSeconds < ROSTER_LIMITS.minWindowSeconds || windowSeconds > ROSTER_LIMITS.maxWindowSeconds
  ) {
    fail(`windowSeconds must be ${ROSTER_LIMITS.minWindowSeconds}–${ROSTER_LIMITS.maxWindowSeconds}`);
  }
  if (typeof maxServed !== "number" || !Number.isInteger(maxServed) || maxServed < 1 || maxServed > ROSTER_LIMITS.maxServedCeiling) {
    fail(`maxServed must be 1–${ROSTER_LIMITS.maxServedCeiling}`);
  }
  if (typeof grantOnly !== "boolean") fail("grantOnly must be true or false");
  if (requireToolChoiceNoneStrip !== undefined && typeof requireToolChoiceNoneStrip !== "boolean") {
    fail("requireToolChoiceNoneStrip must be true or false");
  }
  return {
    ticket,
    action,
    spec,
    resolve: map,
    ggufSha256,
    ...(mmprojSha256 === undefined ? {} : { mmprojSha256: mmprojSha256 as string }),
    ...(draftSha256 === undefined ? {} : { draftSha256: draftSha256 as string }),
    ...(runtimeCommit === undefined ? {} : { runtimeCommit: runtimeCommit as string }),
    ...(pins === undefined ? {} : { gufo: pins }),
    ...(loomPins === undefined ? {} : { loom: loomPins }),
    ...(nativePins === undefined ? {} : { native: nativePins }),
    windowSeconds,
    maxServed,
    grantOnly,
    ...(requireToolChoiceNoneStrip === undefined ? {} : { requireToolChoiceNoneStrip }),
  };
}

export function parseRosterRemoveConfig(text: string): RosterRemoveConfig {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text) as Record<string, unknown>;
  } catch {
    fail("not valid JSON");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) fail("must be an object");
  for (const key of Object.keys(raw)) if (!["ticket", "action", "models", "windowSeconds"].includes(key)) fail(`unknown field ${key}`);
  const { ticket, action, models, windowSeconds } = raw;
  if (typeof ticket !== "string" || !/^INFER-\d{1,5}$/.test(ticket)) fail("ticket must be INFER-<n>");
  if (action !== "remove") fail("action must be remove");
  if (
    !Array.isArray(models) || models.length < 1 || models.length > 8 || new Set(models).size !== models.length ||
    !models.every((model) => typeof model === "string" && /^[a-z0-9][a-z0-9.-]{0,63}$/.test(model))
  ) {
    fail("models must be a list of 1–8 different served model ids");
  }
  // `op --expect model=<list>` takes at most 300 characters, so a longer list could never be approved.
  if (removedModelsText(models as string[]).length > 300) fail("models must be at most 300 characters together");
  if (
    typeof windowSeconds !== "number" || !Number.isInteger(windowSeconds) ||
    windowSeconds < ROSTER_LIMITS.minWindowSeconds || windowSeconds > ROSTER_LIMITS.maxWindowSeconds
  ) {
    fail(`windowSeconds must be ${ROSTER_LIMITS.minWindowSeconds}–${ROSTER_LIMITS.maxWindowSeconds}`);
  }
  return { ticket, action, models: models as string[], windowSeconds };
}

/** The removed models as one value, for the receipt and the approval fact `model`. */
export function removedModelsText(models: readonly string[]): string {
  return models.join(",");
}

export function parseRosterResidentsConfig(text: string): RosterResidentsConfig {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text) as Record<string, unknown>;
  } catch {
    fail("not valid JSON");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) fail("must be an object");
  for (const key of Object.keys(raw)) if (!["ticket", "action", "sets", "ttl", "minFreeGib", "windowSeconds"].includes(key)) fail(`unknown field ${key}`);
  const { ticket, action, sets, ttl, minFreeGib, windowSeconds } = raw;
  const isModel = (m: unknown): m is string => typeof m === "string" && /^[a-z0-9][a-z0-9.-]{0,63}$/.test(m);
  if (typeof ticket !== "string" || !/^INFER-\d{1,5}$/.test(ticket)) fail("ticket must be INFER-<n>");
  if (action !== "residents") fail("action must be residents");
  if (!Array.isArray(sets) || sets.length > 8 || !sets.every((set) => Array.isArray(set) && set.length >= 2 && set.length <= 3 && set.every(isModel) && new Set(set).size === set.length)) {
    fail("sets must be at most 8 lists of 2–3 different served model ids");
  }
  if (typeof ttl !== "object" || ttl === null || Array.isArray(ttl)) fail("ttl must be an object");
  for (const [model, seconds] of Object.entries(ttl as Record<string, unknown>)) {
    if (!isModel(model) || typeof seconds !== "number" || !Number.isInteger(seconds) || (seconds !== 0 && (seconds < 60 || seconds > 86400))) {
      fail("ttl must map served model ids to 0 or 60–86400 seconds");
    }
    if (seconds === 0 && !(sets as string[][]).some((set) => set.includes(model))) fail(`ttl 0 is only for a model in a set (${model})`);
  }
  if (typeof minFreeGib !== "number" || !Number.isInteger(minFreeGib) || minFreeGib < 8 || minFreeGib > 64) fail("minFreeGib must be 8–64");
  if (
    typeof windowSeconds !== "number" || !Number.isInteger(windowSeconds) ||
    windowSeconds < ROSTER_LIMITS.minWindowSeconds || windowSeconds > ROSTER_LIMITS.maxWindowSeconds
  ) {
    fail(`windowSeconds must be ${ROSTER_LIMITS.minWindowSeconds}–${ROSTER_LIMITS.maxWindowSeconds}`);
  }
  return { ticket, action, sets: sets as string[][], ttl: ttl as Record<string, number>, minFreeGib, windowSeconds };
}

/** The sets in the form of HOMESERVER_RESIDENT_SETS, which must say the same. */
export function residentSetsText(sets: ReadonlyArray<readonly string[]>): string {
  return sets.length === 0 ? "none" : sets.map((set) => set.join("+")).join(",");
}

/** The sets the gateway counts on (HOMESERVER_RESIDENT_SETS) that these sets would no longer keep loaded together. */
export function promisedSetsBroken(promised: string | undefined, sets: string[][]): string[][] {
  return parseResidentSets(promised).filter((set) => set.some((a) => set.some((b) => !mayStayLoaded(sets, a, b))));
}

/**
 * Replace each placeholder prefix in the spec text with its real directory. Every remaining
 * /operator-resolve/ reference is an error, so a spec can never promote with a placeholder path.
 */
export function resolveSpecText(text: string, resolve: Record<string, string>): string {
  const body = text.split("\n").filter((l) => !l.trimStart().startsWith("#")).join("\n");
  for (const from of Object.keys(resolve)) {
    if (!body.includes(from)) fail(`resolve prefix ${from} is not used by the spec`);
  }
  // Comments keep their placeholders: the resolved text is only parsed, never published.
  const out = text
    .split("\n")
    .map((line) => {
      if (line.trimStart().startsWith("#")) return line;
      let next = line;
      for (const [from, to] of Object.entries(resolve)) next = next.split(from).join(to);
      return next;
    })
    .join("\n");
  const left = out.split("\n").filter((l) => !l.trimStart().startsWith("#") && l.includes("/operator-resolve/"));
  if (left.length > 0) fail("the spec still has an unresolved /operator-resolve/ path");
  return out;
}

/** Root-owned Gufo release directory: /opt/gille-inference/gufo/<version>-<digest12>/bin. */
const GUFO_LAUNCHER = /^\/opt\/gille-inference\/gufo\/[0-9][0-9.]{0,15}-([0-9a-f]{12})\/bin\/gufo-server\.sh$/;

/** Root-owned Loom release: /opt/gille-inference/loom/<name>-<manifest12>/loom-server.py. */
const LOOM_LAUNCHER = /^(\/opt\/gille-inference\/loom\/[a-z0-9][a-z0-9.-]{0,63}-([0-9a-f]{12}))\/loom-server\.py$/;

/** The release directory of a Loom launcher path, or null when it is not one. */
export function loomRelease(runtimeBin: string): { dir: string; manifest12: string } | null {
  const m = LOOM_LAUNCHER.exec(runtimeBin);
  return m === null ? null : { dir: m[1]!, manifest12: m[2]! };
}

/** Root-owned System One release that holds the Python environment both Nimble engines use. */
const DECISION_RELEASE = /^(\/var\/lib\/gille-inference\/systemone\/releases\/([0-9a-f]{40}))\/bin\/launch-python$/;

/** The adapter script is installed apart from the release, so that a newer one needs no new environment. */
const DECISION_ADAPTER = /^\/opt\/gille-systemone-adapters\/sha256-[0-9a-f]{64}\/systemone-native-server\.py$/;

/** The resolved spec, with the checks the roster lane adds on top of parseManualSpec. */
export function resolvedRosterSpec(specText: string, config: RosterConfig): RosterServingSpec {
  const spec: ManualServingSpec = parseManualSpec(resolveSpecText(specText, config.resolve));
  if ("runtimeKind" in spec && spec.runtimeKind === "native") {
    const pins = config.native;
    if (pins === undefined) fail("a native spec needs native pins");
    if (config.grantOnly) fail("a native spec cannot be grant-only yet");
    if (spec.key !== "bespoke-nimble-9b" || spec.llama !== null) fail("only the PyTorch version of bespoke-nimble-9b can go through the roster lane");
    const release = DECISION_RELEASE.exec(spec.runtimeBin);
    if (release === null || release[2] !== pins.release) fail("runtime_bin is not the release directory of native.release");
    if (spec.checkpoint !== `${release[1]}/models/Bespoke-Nimble-9B`) fail("checkpoint must be the release's own");
    if (!DECISION_ADAPTER.test(spec.serverScript)) fail("server_script must be an installed System One adapter under /opt/gille-systemone-adapters");
    return spec;
  }
  // The gateway serves only reviewed decision models on /v1/systemone; a llama.cpp one has no path here yet.
  if (spec.api !== "chat" && !("runtimeKind" in spec)) fail("a llama.cpp decision model cannot go through the roster lane yet");
  let userPaths: string[];
  if ("runtimeKind" in spec && spec.runtimeKind === "loom") {
    const pins = config.loom;
    if (pins === undefined) fail("a Loom spec needs loom pins");
    // The gateway publishes a grant-only model's attestation only with a llama.cpp commit.
    if (config.grantOnly) fail("a Loom spec cannot be grant-only yet");
    const release = loomRelease(spec.runtimeBin);
    if (release === null || !pins.manifestSha256.startsWith(release.manifest12)) fail("runtime_bin is not the release directory of loom.manifestSha256");
    if (!spec.gguf.startsWith(`${release.dir}/tree/package/`)) fail("gguf must lie in the Loom release's own package");
    if (spec.api === "systemone" && !DECISION_RELEASE.test(spec.python)) fail("python must be bin/launch-python of a root-owned System One release");
    userPaths = [];
  } else if ("runtimeKind" in spec) {
    const pins = config.gufo;
    if (pins === undefined) fail("a Gufo spec needs gufo pins");
    // The gateway publishes a grant-only model's attestation only with a llama.cpp commit.
    if (config.grantOnly) fail("a Gufo spec cannot be grant-only yet");
    const digest12 = GUFO_LAUNCHER.exec(spec.runtimeBin)?.[1];
    if (digest12 === undefined || !pins.imageSha256.startsWith(digest12)) fail("runtime_bin is not the release directory of gufo.imageSha256");
    if ((spec.draftModel !== null) !== (pins.draftSha256 !== undefined)) fail("gufo.draftSha256 is required exactly when the spec has a draft model");
    if ((spec.mmproj !== null) !== (pins.mmprojSha256 !== undefined)) fail("gufo.mmprojSha256 is required exactly when the spec has an mmproj");
    // Gufo opens the other shards by itself, so an unpinned one would be served unverified.
    // It accepts split names of any width; ggufShards knows only the usual five digits, so the rest are refused.
    const split = /-\d+-of-\d+\.gguf$/;
    if (split.test(spec.gguf) && !/-00001-of-(?!00000)\d{5}\.gguf$/.test(spec.gguf)) fail("gguf must name the first shard of a split model, as -00001-of-000NN.gguf");
    if ([spec.draftModel, spec.mmproj].some((p) => p !== null && split.test(p))) fail("draft_model and mmproj must not be split files");
    if (ggufShards(spec.gguf).length - 1 !== (pins.shardSha256s?.length ?? 0)) fail("gufo.shardSha256s must pin every shard after the first, and nothing else");
    userPaths = artifactPaths(spec).filter((p) => p !== spec.runtimeBin);
  } else {
    if (spec.lora !== null) fail("a LoRA spec cannot go through the roster lane yet");
    if (config.runtimeCommit === undefined) fail("a llama.cpp spec needs runtimeCommit");
    if (!spec.runtimeBin.includes(`/${config.runtimeCommit}/`)) fail("runtime_bin is not the release directory of runtimeCommit");
    if (spec.draftModel !== null && config.draftSha256 === undefined) fail("draftSha256 is required when a llama.cpp spec has a draft model");
    if (spec.draftModel === null && config.draftSha256 !== undefined) fail("draftSha256 is only allowed when the spec has a draft model");
    if (spec.mmproj === null && config.mmprojSha256 !== undefined) fail("mmprojSha256 is only allowed when the spec has an mmproj");
    const split = /-\d+-of-\d+\.gguf$/;
    if (spec.draftModel !== null && split.test(spec.draftModel)) fail("draft_model must not be a split file");
    if (spec.mmproj !== null && split.test(spec.mmproj)) fail("mmproj must not be a split file");
    userPaths = artifactPaths(spec);
  }
  for (const p of userPaths) {
    // Rendered unquoted into llama-swap's cmd: no spaces or other bytes that could add a flag.
    if (!/^\/home\/magnus\/[A-Za-z0-9._/-]+$/.test(p) || p.split("/").includes("..")) {
      fail("every artifact must resolve to a plain path under /home/magnus");
    }
  }
  return spec;
}

/** The weights that `ggufSha256` pins: the first GGUF, or the adapter weights of the PyTorch release. */
export function servedWeights(spec: RosterServingSpec): string {
  return "runtimeKind" in spec && spec.runtimeKind === "native" ? `${spec.checkpoint}/adapter_model.safetensors` : spec.gguf;
}

/** Files the change serves: model, runtime and (optional) projector and draft model. */
export function artifactPaths(spec: RosterServingSpec): string[] {
  if ("runtimeKind" in spec && spec.runtimeKind === "native") return [servedWeights(spec), spec.runtimeBin, spec.serverScript];
  if ("runtimeKind" in spec && spec.runtimeKind === "loom") return [spec.gguf, spec.runtimeBin, ...(spec.api === "systemone" ? [spec.python] : [])];
  return [
    spec.gguf,
    spec.runtimeBin,
    ...(spec.mmproj === null ? [] : [spec.mmproj]),
    ...("draftModel" in spec && spec.draftModel !== null ? [spec.draftModel] : []),
    ...("runtimeKind" in spec ? ggufShards(spec.gguf).slice(1) : []),
  ];
}

export { gufoEnvStorePaths } from "./gufo-canary.js";

/** True when `llama-server --version` output names the expected commit (short or full). */
export function versionMatchesCommit(versionText: string, commit: string): boolean {
  const m = /\bcommit ([0-9a-f]{7,40})\b/.exec(versionText);
  return m !== null && commit.startsWith(m[1]!);
}

/** The window TTL: until the approved end, never more than the config's window, minus drain and margin. */
export function rosterWindowTtlSeconds(nowMs: number, windowEndMs: number, windowSeconds: number): number {
  const reserve = ROSTER_LIMITS.drainSeconds + ROSTER_LIMITS.endMarginSeconds;
  const ttl = Math.min(Math.floor((windowEndMs - nowMs) / 1000) - reserve, windowSeconds - reserve);
  if (!Number.isFinite(ttl) || ttl < ROSTER_LIMITS.minWorkSeconds) {
    throw new GateBAbort("less than 23 minutes of the approved roster window remain; not starting");
  }
  return ttl;
}

/** The models that were ready when the window opened. */
export function readyModels(running: Array<{ model: string; state: string }>): string[] {
  return running.filter((r) => r.state === "ready").map((r) => r.model);
}

/**
 * The models to reload after the change: those that were ready when the window opened. Several can be
 * restored only when the resident sets (INFER-746) keep them loaded together; otherwise it does not start.
 */
export function restoreTargets(running: Array<{ model: string; state: string }>, sets: ReadonlyArray<readonly string[]> = []): string[] {
  const ready = readyModels(running);
  if (!fitTogether(ready, sets)) throw new Error(`cannot restore ambiguous residency (${ready.length} ready models); not changing the roster`);
  return ready;
}

function fitTogether(models: readonly string[], sets: ReadonlyArray<readonly string[]>): boolean {
  return models.length < 2 || sets.some((set) => models.every((m) => set.includes(m)));
}

/**
 * What can be loaded again under the sets that hold after the change: all of it, or, when the sets that
 * kept it together are gone, the chat model alone.
 */
export function restorableUnder(models: readonly string[], sets: ReadonlyArray<readonly string[]>): string[] {
  if (fitTogether(models, sets)) return [...models];
  return [models.find((m) => gateBWarmupRequest(m).path === "/v1/chat/completions") ?? models[0]!];
}

/** Residency after restoration must be exactly the restore targets (or nothing), and ready. */
export function residencyMatches(after: Array<{ model: string; state: string }>, targets: readonly string[]): string[] {
  const problems: string[] = [];
  for (const row of after) {
    if (!targets.includes(row.model)) problems.push(`${row.model} is resident (${row.state})`);
    else if (row.state !== "ready") problems.push(`${row.model} is ${row.state}, not ready`);
  }
  for (const target of targets) if (!after.some((r) => r.model === target && r.state === "ready")) problems.push(`${target} was not restored`);
  return problems;
}

export interface Attestation {
  schema: 1;
  model: string;
  ggufFile: string;
  ggufSha256: string;
  draftFile?: string;
  draftSha256?: string;
  mmprojFile?: string;
  mmprojSha256?: string;
  runtimeCommit?: string;
  /** Gufo entries: the pinned image digest instead of a llama.cpp commit. */
  runtimeImageSha256?: string;
  /** PyTorch Nimble: the commit its release was installed from. */
  runtimeRelease?: string;
  /** Loom entries: the package manifest, which pins the engine, the model programs and all weights. */
  runtimeManifestSha256?: string;
  specSha256: string;
  ticket: string;
  attestedAt: string;
}

/** The record the gateway may publish next to a model id: file name and hashes, never a path. */
export function attestationFor(input: {
  spec: RosterServingSpec;
  config: RosterConfig;
  specSha256: string;
  at: Date;
}): Attestation {
  const weights = servedWeights(input.spec);
  const file = weights.slice(weights.lastIndexOf("/") + 1);
  const draftModel = "draftModel" in input.spec ? input.spec.draftModel : null;
  const draftSha256 = input.config.gufo?.draftSha256 ?? input.config.draftSha256;
  const mmproj = "mmproj" in input.spec ? input.spec.mmproj : null;
  const mmprojSha256 = input.config.gufo?.mmprojSha256 ?? input.config.mmprojSha256;
  return {
    schema: 1,
    model: input.spec.key,
    ggufFile: file,
    ggufSha256: input.config.ggufSha256,
    ...(draftModel !== null && draftSha256 !== undefined
      ? { draftFile: draftModel.slice(draftModel.lastIndexOf("/") + 1), draftSha256 }
      : {}),
    ...(mmproj !== null && mmprojSha256 !== undefined
      ? { mmprojFile: mmproj.slice(mmproj.lastIndexOf("/") + 1), mmprojSha256 }
      : {}),
    ...(input.config.runtimeCommit === undefined ? {} : { runtimeCommit: input.config.runtimeCommit }),
    ...(input.config.gufo === undefined ? {} : { runtimeImageSha256: input.config.gufo.imageSha256 }),
    ...(input.config.loom === undefined ? {} : { runtimeManifestSha256: input.config.loom.manifestSha256 }),
    ...(input.config.native === undefined ? {} : { runtimeRelease: input.config.native.release }),
    specSha256: input.specSha256,
    ticket: input.config.ticket,
    attestedAt: input.at.toISOString(),
  };
}

export interface RosterReceipt {
  mode?: "change" | "recover" | "remove" | "residents";
  verdict?: unknown;
  startError?: unknown;
  closeError?: unknown;
  windowOpened?: unknown;
  windowClosed?: unknown;
  promoted?: unknown;
  promoteOk?: unknown;
  rolledBack?: unknown;
  recovered?: unknown;
  recoveredBackupId?: unknown;
  recoveryNeeded?: unknown;
  restoreTarget?: unknown;
  residency?: unknown;
  residencyRead?: unknown;
  anomaly?: unknown;
  attestationWritten?: unknown;
  /** A removal deletes the attestations of all its models instead of writing one. */
  attestationRemoved?: unknown;
  /** A change of resident sets proves the first set loaded together (true also when there are no sets to prove). */
  residentsProven?: unknown;
  keySelfRevoked?: unknown;
  childError?: unknown;
  /** False when the window opened but nothing on the backend was changed. */
  mutated?: unknown;
}

/** Finish checks, each failing closed on a missing or malformed field. */
export function rosterFinishChecks(r: RosterReceipt): Array<[boolean, string]> {
  const opened = r.windowOpened !== false;
  const residency = Array.isArray(r.residency) ? r.residency : null;
  const common: Array<[boolean, string]> = [
    [r.recoveryNeeded === false, "ingen avbruten ändring (ingen promote.pending kvar)"],
    [
      r.windowClosed === true && (!opened || r.closeError === null),
      opened ? "fönstret släppt och verifierat stängt av gatewayen" : "inget fönster öppnades, och gatewayen bekräftar att inget är aktivt",
    ],
    [
      !opened || (r.mutated === false && residency !== null && residency.length === 0) ||
        (r.residencyRead === true && residency !== null && residency.length === 0),
      r.mutated === false && residency !== null && residency.length === 0
        ? "llama-swap rördes inte (inget ändrades i fönstret)"
        : r.mode === "residents" || r.mode === "recover" ? "llama-swap har laddat det som var laddat före fönstret, så långt uppsättningarna tillåter" : "llama-swap har samma laddade modell som före fönstret",
    ],
    [r.anomaly === null, "ingen OOM-kill och inga ändrade skyddade tjänster"],
  ];
  if (r.mode === "recover") {
    return [
      ...common,
      [r.recovered === true, "avbruten ändring återställd från säkerhetskopia"],
    ];
  }
  if (r.mode === "remove") {
    return [
      ...common,
      [r.promoteOk === false || r.attestationRemoved === true, "de borttagna modellernas attesteringar är också borta"],
    ];
  }
  if (r.mode === "residents") return [...common, [r.promoteOk !== true || r.residentsProven === true, r.promoteOk === true ? "den första uppsättningen låg laddad med tillräckligt minne kvar, eller så finns ingen uppsättning" : "ändringen eller provet misslyckades: fanns uppsättningen redan i configen är den kvar där"]];
  return [
    ...common,
    [r.promoted !== true || r.attestationWritten === true, "attesteringen är skriven för den ändrade modellen"],
    [r.promoteOk !== true || r.attestationWritten === true, "attesteringen finns även när rostern redan stämde"],
  ];
}

export function renderRosterRecoverSummary(input: {
  verdict: string;
  recovered: boolean;
  backupId: string | null;
  restore: string | null;
  residency: string[];
  windowClosed: boolean;
  closeError: string | null;
  anomaly: string | null;
  startError: string | null;
}): string {
  const out = [
    "# Roster recovery (INFER-620)",
    "",
    `- Result: **${input.verdict}**`,
    `- Recovered: ${input.recovered ? "yes" : "no"}${input.backupId === null ? "" : ` (${input.backupId})`}`,
    `- Restored resident: ${input.restore ?? "none was loaded"}`,
    `- Window released: ${input.windowClosed ? "yes" : "NO"}${input.closeError === null ? "" : ` (${input.closeError})`}`,
  ];
  if (input.startError !== null) out.push(`- Error: ${input.startError}`);
  if (input.anomaly !== null) out.push(`- Host anomaly: ${input.anomaly}`);
  if (input.residency.length > 0) out.push(`- Residency problems: ${input.residency.join("; ")}`);
  out.push("");
  return out.join("\n");
}

export function renderRosterSummary(input: {
  config: RosterConfig | RosterRemoveConfig | RosterResidentsConfig;
  model: string;
  verdict: string;
  promoted: boolean;
  rolledBack: boolean;
  restore: string | null;
  residency: string[];
  windowClosed: boolean;
  closeError: string | null;
  anomaly: string | null;
  startError: string | null;
  backupId?: string | null;
  proof?: { usableGib: number; seconds: number } | null;
}): string {
  const out = [
    `# Roster change ${input.model} (${input.config.ticket})`,
    "",
    `- Result: **${input.verdict}**`,
    input.config.action === "remove"
      ? "- Action: remove (weights and runtime stay on disk)"
      : input.config.action === "residents"
      ? `- Action: residents, sets ${residentSetsText(input.config.sets)}`
      : `- Action: ${input.config.action}, spec ${input.config.spec}, runtime ${runtimeIdentity(input.config).slice(0, 12)}`,
    `- ${input.config.action === "remove" ? "Removed" : "Promoted"}: ${input.promoted ? "yes" : "no"}${input.rolledBack ? " (rolled back to the previous config)" : ""}`,
    `- Restored resident: ${input.restore ?? "none was loaded"}`,
    `- Window released: ${input.windowClosed ? "yes" : "NO"}${input.closeError === null ? "" : ` (${input.closeError})`}`,
  ];
  if (input.proof) out.push(`- Loaded together: ${input.proof.usableGib} GiB usable left, ${input.proof.seconds} s`);
  if (input.backupId) out.push(`- Config before the change: ${input.backupId}.yaml`);
  if (input.startError !== null) out.push(`- Did not start: ${input.startError}`);
  if (input.anomaly !== null) out.push(`- Host anomaly: ${input.anomaly}`);
  if (input.residency.length > 0) out.push(`- Residency problems: ${input.residency.join("; ")}`);
  out.push("");
  return out.join("\n");
}

/**
 * INFER-671 (INFER-655 pattern): the unit of a real run gets the runner commit, config digest and
 * spec digest the dry run saw, and on an agent start also the resident set and live gateway commit
 * the owner approved in chat. Checked in the unit before the window opens. No ROSTER_APPROVED_*
 * variable at all (an older op) returns no problems; op always sets the first three. A removal or
 * a change of resident sets has no spec (`specSha256: null`), so only the runner and config digests are required for it.
 */
export function rosterApprovalPinProblems(
  env: NodeJS.ProcessEnv,
  inputs: { configSha256: string; specSha256: string | null },
  runnerRelease: string | null,
  worktreeClean: boolean,
): string[] {
  const problems: string[] = [];
  const pinned = env["ROSTER_APPROVED_RUNNER"] !== undefined || env["ROSTER_APPROVED_CONFIG_SHA12"] !== undefined || env["ROSTER_APPROVED_SPEC_SHA12"] !== undefined;
  const agent = env["ROSTER_APPROVED_RESIDENTS"] !== undefined || env["ROSTER_APPROVED_GATEWAY"] !== undefined;
  if (pinned || agent) {
    problems.push(...pinnedInputsProblems(env["ROSTER_APPROVED_CONFIG_SHA12"], env["ROSTER_APPROVED_RUNNER"], inputs.configSha256, runnerRelease, worktreeClean)
      .map((p) => p.replaceAll("CANARY_", "ROSTER_")));
    const spec12 = env["ROSTER_APPROVED_SPEC_SHA12"];
    if (inputs.specSha256 === null) {
      if (spec12 !== undefined) problems.push("a spec digest was approved, but this change has no spec");
    } else if (spec12 === undefined || !/^[0-9a-f]{12}$/.test(spec12)) problems.push("the approved spec digest (ROSTER_APPROVED_SPEC_SHA12) is missing or invalid");
    else if (!inputs.specSha256.startsWith(spec12)) problems.push("the spec changed since the dry run");
  }
  if (agent) {
    // An agent start always fixes both.
    const residents = env["ROSTER_APPROVED_RESIDENTS"];
    const format = residents === undefined ? "the approved resident set (ROSTER_APPROVED_RESIDENTS) is missing" : residentDriftProblem(residents, []);
    if (format !== null) problems.push(format.replaceAll("CANARY_", "ROSTER_"));
    const gateway = env["ROSTER_APPROVED_GATEWAY"];
    if (gateway === undefined || !/^[0-9a-f]{40}$/.test(gateway)) problems.push("the approved gateway commit (ROSTER_APPROVED_GATEWAY) is missing or invalid");
  }
  return problems;
}

/**
 * INFER-671: right after the window opens and before anything changes, the resident set and the
 * live gateway commit must still be what the owner approved. Null = fine (or a typed start).
 */
export function rosterOpeningApprovalDrift(
  env: NodeJS.ProcessEnv,
  openingModels: ReadonlyArray<{ model: string }>,
  deployedText: string | null,
): string | null {
  const drift = residentDriftProblem(env["ROSTER_APPROVED_RESIDENTS"], openingModels);
  if (drift !== null) return drift.replaceAll("CANARY_", "ROSTER_");
  const gw = gatewayRevisionProblem(env["ROSTER_APPROVED_GATEWAY"], deployedText);
  return gw === null ? null : gw.replaceAll("CANARY_", "ROSTER_");
}
