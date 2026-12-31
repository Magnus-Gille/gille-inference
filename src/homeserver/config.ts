import { parseSpeechSocket } from "./speech.js";
import { loadEnergyConfig, type EnergyConfig } from "./energy.js";
import { loadRenderJobsConfig, type RenderJobsConfig } from "./render-jobs.js";
import { parseGpuModelGttMinBytes, parseGpuUnattributedBaselineBytes } from "./gpu-attribution.js";
import { loadEnv } from "../env.js";
import { loadOAuthConfig, type OAuthConfig } from "./oauth-config.js";
import { parseStaticKeyKillSwitch, type StaticKeyKillSwitch } from "./static-keys.js";
import { isEmbeddingModel } from "./embedding-request.js";
import { MAX_BLIND_CONTEXT_ROOTS } from "./blind-context.js";
import type { ShadowLaneConfig } from "./shadow-lane.js";
import {
  DEFAULT_REVIEW_CASCADE_SHADOW,
  type ReviewCascadeShadowConfig,
} from "./review-cascade-shadow.js";
import { sanitizeTraceIdentity } from "./tracing.js";
import { parseEvalCpuModels, parsePositiveInt, type EvalCpuModel } from "./eval-cpu-lane.js";
import { parseResidentLaneModel, parseResidentSets } from "./resident-lane.js";
import { KNOWN_DECISION_MODEL_IDS } from "./systemone-request.js";
import {
  parseServedModelAliases,
  parseServedModelIdentityMode,
  SERVED_MODEL_ALIASES_ENV,
  SERVED_MODEL_IDENTITY_MODE_ENV,
  type ServedModelAliasMap,
  type ServedModelIdentityMode,
} from "./served-model-identity.js";
import {
  PCI_ADDRESS,
  parseBackendStartTimeoutSeconds,
  parseHostMemoryBudgets,
  parseHostMemoryMode,
  type HostMemoryAdmissionConfig,
} from "./host-memory-admission.js";

export type { ShadowLaneConfig };
export type { ReviewCascadeShadowConfig };

/**
 * Home-server scaffold configuration.
 *
 * This is the first-version config for the BosGame box (Strix Halo 128GB). On the
 * dev laptop it talks to LM Studio on localhost; on the box it is meant to bind the
 * gateway to the LAN so the router can reach an authenticated inference endpoint.
 *
 * Everything is env-driven (read once via loadConfig()) so the same code runs on the
 * laptop today and the box later with only environment changes.
 */

// ─── Learning / routing policy ──────────────────────────────────────────────────

export interface PolicyConfig {
  /** Minimum attempts before a (task_type, model) verdict is anything but "unknown". */
  minSamples: number;
  /** Hard cap on attempts — verdict freezes here even if still "marginal". */
  maxSamples: number;
  /**
   * If a (task_type, model) accrues this many capability failures with ZERO passes,
   * it is declared not_viable and frozen — we stop wasting local calls on it. This is
   * the "don't re-delegate a failing task type more than needed to learn" rule.
   */
  maxFails: number;
  /** successRate >= this → viable. */
  viableThreshold: number;
  /** successRate in [marginalThreshold, viableThreshold) → marginal (keep sampling). */
  marginalThreshold: number;
  /**
   * Probability of re-probing a frozen not_viable type anyway, to detect that a model
   * upgrade (new quant / new model) has made it viable. Verdicts are per-model, so a
   * genuinely new model resets to unknown automatically; this covers same-id changes.
   */
  explorationRate: number;
  /**
   * JUDGMENT-QUALITY task types (issue #156): task types whose quality a STRUCTURAL verifier
   * (nonEmpty/jsonValid/maxLength — see verifier-classification.ts) cannot measure. This list
   * SELECTS which task types are graded under the trusted-verifier WHITELIST below
   * (#168 `trustedVerifiersForJudgment`): for a type in this list, a ledger row is admissible
   * evidence only if its verifier is trusted, so an opaque/structural pass can never manufacture
   * a false viable / delegate-local (the code-review inflation: mellum passRate 1.0 on `nonEmpty`
   * yet 5.9% ground-truth recall). A type left with no admissible evidence resolves to `unknown`
   * (→ frontier), not a fabricated viable. Kept a small EXPLICIT list, never applied globally.
   * Default `["code-review"]`; set the env var to `""` to disable the whitelist gating entirely
   * (those types then use ordinary verdict math again).
   */
  judgmentQualityTaskTypes: string[];
  /**
   * Verifiers TRUSTED to grade JUDGMENT-QUALITY output (issue #168 — the whitelist that supersedes
   * #156's structural blacklist). For a judgment-quality task type, a ledger row is admissible as
   * verdict evidence IFF its (base-named) verifier is in this set. A whitelist is strictly stronger
   * than #156's blacklist and subsumes it: #156 could exclude KNOWN-structural verifiers, but it
   * still admitted opaque/non-adversarial checks (the historical evaluation `predicate` code-review
   * probe, `matches`) that pass while finding ~6% of real seeded bugs (2026-07-05 ground-truth
   * sweep). Only positively-trusted evidence should be able to move a judgment verdict.
   *
   * DEFAULT EMPTY — intentionally. No local verifier yet grades review quality against ground
   * truth, so with an empty whitelist `code-review` has 0 admissible rows → `unknown` → escalate-
   * frontier (the honest state), never a fabricated `viable`/`not_viable`. #158's ground-truth
   * code-review probe is what will populate this set (add its verifier name → code-review earns a
   * real local verdict). Env `HOMESERVER_TRUSTED_JUDGMENT_VERIFIERS` (comma-separated); unset OR
   * empty → empty set (empty IS the intended default, so no "unset vs empty" distinction is needed).
   */
  trustedVerifiersForJudgment: string[];
  /**
   * Discount format-only evidence for JUDGMENT-FLAVORED task types (issue #233): a pass/partial
   * graded by a `mechanical-format` verifier (see verifier-classification.ts's classifyVerifierKind
   * — deterministic shape/pattern/fixed-value checks: `jsonValid`, `containsAll`, `answerIs`, …) is
   * real but WEAKER evidence than a `truth-oriented` one (execution-based ground truth, or a model
   * judge) — it can be gamed by output that merely LOOKS right. Default OFF (behaviour-preserving):
   * a format-only pass counts as full evidence exactly as before, until this is validated against
   * real routing decisions. Env `HOMESERVER_DISCOUNT_FORMAT_ONLY_EVIDENCE=on` to enable.
   */
  discountFormatOnlyEvidence: boolean;
  /**
   * Task types the discount (above) applies to when enabled — types where an expected-value/pattern
   * match is not a strong proxy for a genuinely correct answer. Default: classify, qa-factual,
   * triage, claim-verify (issue #233's own examples: `qa-factual` 3/3 ledger-pass with one row
   * confirmed factually wrong; `classify` 6/7 pass with one confirmed wrong). Env
   * `HOMESERVER_FORMAT_DISCOUNT_TASK_TYPES` (CSV); unset → this default, set to `""` → disable for
   * every type (equivalent to leaving discountFormatOnlyEvidence off).
   */
  formatOnlyDiscountTaskTypes: string[];
  /**
   * Weight (0..1) applied to a format-only-verified pass/partial's contribution to successRate when
   * the discount is active. A format-only pass is not thrown away (0 would be the #168 whitelist's
   * job, a different, harder gate) — it is still real, just weaker, evidence. Default 0.5 (half
   * credit). Env `HOMESERVER_FORMAT_DISCOUNT_WEIGHT`.
   */
  formatOnlyDiscountWeight: number;
}

/**
 * Task types whose verdict must be backed by QUALITY-BEARING evidence (issue #156). Kept minimal
 * and explicit — code-review is the proven case (structural `nonEmpty` passes fabricated a viable
 * verdict at 0% ground-truth recall). Grow this list only with a demonstrated inflation, never as
 * a blanket policy.
 */
export const DEFAULT_JUDGMENT_QUALITY_TASK_TYPES: readonly string[] = ["code-review"];

/**
 * Judgment-flavored task types the #233 format-only discount applies to by default — see
 * `PolicyConfig.formatOnlyDiscountTaskTypes`. Deliberately a DIFFERENT list from
 * DEFAULT_JUDGMENT_QUALITY_TASK_TYPES above: that one hard-excludes untrusted-verifier evidence
 * entirely (#168's whitelist gate); this one soft-weights format-only evidence lower, for task
 * types where SOME format-verifier signal is still informative, just not full-strength.
 */
export const DEFAULT_FORMAT_ONLY_DISCOUNT_TASK_TYPES: readonly string[] = [
  "classify",
  "qa-factual",
  "triage",
  "claim-verify",
];

/**
 * Task types the HARVEST worker must NOT write real verdicts for in mode=on. `other` is the
 * taxonomy's broad catch-all fallback — a bucket of wholly unrelated prompts, so its pass/fail
 * mix measures the bucket's noise, not any model's capability (2026-07-09 nightly: 16 `other`
 * rows, 12 fails, spanning unrelated work). Shadow-mode rows are unaffected (they are
 * outcome='unverified' — zero routing impact — and keep judge-evaluation stats flowing).
 * Env HOMESERVER_HARVEST_EXCLUDED_TASK_TYPES: unset → this default; set to "" → disable.
 */
export const DEFAULT_HARVEST_EXCLUDED_TASK_TYPES: readonly string[] = ["other"];

/**
 * Per-model completion ceilings above the conservative fleet-wide default. VibeThinker is a
 * long-horizon reasoning model and our own `reason-hard` probes request 16,384 tokens, so its
 * explicit-request ceiling is 32K. Omitted max_tokens still uses the global default; this only
 * permits an informed caller to ask for more headroom without widening every model/key request.
 */
export const DEFAULT_MODEL_MAX_TOKENS: Readonly<Record<string, number>> = {
  "vibethinker-3b": 32_768,
};

export const DEFAULT_POLICY: PolicyConfig = {
  minSamples: 3,
  maxSamples: 8,
  maxFails: 3,
  viableThreshold: 0.7,
  marginalThreshold: 0.4,
  explorationRate: 0.1,
  judgmentQualityTaskTypes: [...DEFAULT_JUDGMENT_QUALITY_TASK_TYPES],
  // #168: empty by default — no local verifier yet trusted to grade review quality (see interface).
  trustedVerifiersForJudgment: [],
  // #233: off by default — format-only passes count as full evidence exactly as before.
  discountFormatOnlyEvidence: false,
  formatOnlyDiscountTaskTypes: [...DEFAULT_FORMAT_ONLY_DISCOUNT_TASK_TYPES],
  formatOnlyDiscountWeight: 0.5,
};

export type DelegatePolicyMode = "off" | "shadow" | "enforce";

export interface DelegatePolicyConfig {
  /**
   * Production delegation gate:
   * - off: current learning-oriented behaviour.
   * - shadow: compute allow/shadow/deny but do not change routing.
   * - enforce: only allow certified lanes to call local inference.
   */
  mode: DelegatePolicyMode;
  /** Verified lane attempts required before automatic production delegation. */
  minSamples: number;
  /** Default required success rate for automatic production delegation. */
  minSuccessRate: number;
  /** Lower threshold for low-risk draft lanes where rough output is acceptable. */
  lowRiskSuccessRate: number;
  /** Maximum capability-error rate allowed for automatic production delegation. */
  maxErrorRate: number;
  /** Maximum p90 latency for automatic production delegation. */
  maxP90LatencyMs: number;
  /**
   * #74: task types normally treated as advisory-only (delegate-policy.ts's
   * ADVISORY_ONLY_TASK_TYPES, e.g. `review-bounded`) that an operator has explicitly promoted past
   * that guardrail after a measured pass rate. DEFAULT EMPTY — promotion is a deliberate operator
   * action, never an automatic consequence of accumulating passing ledger rows.
   */
  promotedAdvisoryTaskTypes: string[];
}

/**
 * Shadow lane (issue #234) — the escape hatch from the evidence ABSORBING STATE (#199).
 *
 * When the router escalates a leaf to frontier it makes NO local call, so no new evidence about the
 * local model is ever recorded, so the frontier-only verdict can never change (the 2026-07-12 harvest:
 * 8/8 code-review/code-edit leaves escalated with zero local attempt). With `mode: "on"` the
 * orchestrator ALSO runs the configured local candidate on such a leaf — in the background, after the
 * caller already has their frontier answer — and records the graded result as a ledger row flagged
 * `shadow`, which every default rollup excludes.
 *
 * DEFAULT OFF. The lane spends GPU on work nobody asked for, so it is opt-in per box.
 * The shape lives in shadow-lane.ts (its owner); this is only the env-driven default.
 */
export const DEFAULT_SHADOW_LANE: ShadowLaneConfig = {
  mode: "off",
  model: "",
  taskTypes: [],
  // 0 = "use the same token budget the caller's task would have had". A SMALLER shadow budget than
  // the real task is a trap: the candidate truncates, grades `fail`, and the ledger learns a lie
  // about the model rather than about the box's budget. Set a positive cap only deliberately.
  maxTokens: 0,
  timeoutMs: 120_000,
  agreementThreshold: 0.7,
};

export const DEFAULT_DELEGATE_POLICY: DelegatePolicyConfig = {
  mode: "off",
  minSamples: 10,
  minSuccessRate: 0.95,
  lowRiskSuccessRate: 0.9,
  maxErrorRate: 0.05,
  maxP90LatencyMs: 30_000,
  promotedAdvisoryTaskTypes: [],
};

// ─── Top-level config ────────────────────────────────────────────────────────────

export interface HomeserverConfig {
  /** OpenAI-compatible base, e.g. http://127.0.0.1:1234/v1 */
  lmStudioBaseUrl: string;
  /** Model administration uses llama-swap. The LM Studio adapter has been removed. */
  backend: "llamaswap";
  /**
   * Explicit roster-ID -> served-identity declarations for the direct chat relay (INFER-343).
   * Env `HOMESERVER_SERVED_MODEL_ALIASES="roster-id=served-name,..."`. A backend response whose
   * `model` is neither the requested roster ID nor a declared alias of it is a mismatch (handled per
   * `servedModelIdentity`). Empty by
   * default: every roster entry must then be served with `--alias <roster-id>`.
   */
  servedModelAliases: ServedModelAliasMap;
  /**
   * `HOMESERVER_SERVED_MODEL_IDENTITY`: off | shadow (default) | enforce. Shadow verifies and
   * rewrites declared aliases but passes a mismatch through unchanged (counted, billed); enforce
   * fails it closed; off does no inspection. An invalid value aborts startup.
   */
  servedModelIdentity: ServedModelIdentityMode;
  /**
   * Explicitly enabled decision-model IDs served through POST /v1/systemone. Empty disables it.
   * Includes the CPU eval-lane ids (INFER-597), so every grant, discovery and auto-selection rule
   * treats them as decision models; `evalCpuModels` says which of them a CPU sidecar serves.
   */
  systemOneModels: string[];
  /**
   * `HOMESERVER_EVAL_CPU_MODELS` (INFER-597): comma-separated ids of decision models served by their
   * own CPU-only sidecar on `<HOMESERVER_EVAL_CPU_SOCKET_DIR>/<id>/llama.sock` (default dir
   * /run/gille-eval-cpu) instead of llama-swap. Explicit grant only; never take the GPU slot.
   */
  evalCpuModels: EvalCpuModel[];
  /**
   * `HOMESERVER_EVAL_CPU_KEY_DIR`: where install.sh puts each sidecar's bearer key `<id>.key`
   * (root:gateway group 0640). Default /etc/gille-inference/eval-cpu/keys.
   */
  evalCpuKeyDir: string;
  /**
   * `HOMESERVER_RESIDENT_SETS` (INFER-746): models llama-swap keeps loaded together, as `a+b,a+c`. Must
   * match the `matrix` in the live llama-swap config. Empty (default): one model at a time.
   */
  residentSets?: string[][];
  /**
   * `HOMESERVER_RESIDENT_LANE_MODEL` (INFER-746): the decision model that is always loaded and gets its own
   * slot instead of one of the shared ones. Null (default): it shares them.
   */
  residentLaneModel?: string | null;
  /** `HOMESERVER_RESIDENT_LANE_QUEUE_MS`: how long a guest may wait for that slot (default 10000). */
  residentLaneQueueMs?: number;
  /** `HOMESERVER_EVAL_CPU_MAX_INFLIGHT`: concurrent CPU eval-lane requests in total (default 4). */
  evalCpuMaxInflight: number;
  /** `HOMESERVER_EVAL_CPU_MIN_AVAILABLE_GIB` as bytes: free-memory floor for the lane (default 8 GiB). */
  evalCpuMinAvailableBytes: number;
  /**
   * `HOMESERVER_GRANT_ONLY_MODELS` (INFER-574): chat models reachable only by keys whose own model
   * allow-list names them. Hidden from discovery, auto-selection and delegation for everyone else.
   */
  grantOnlyModels: string[];
  /**
   * `HOMESERVER_MODEL_ATTESTATION_DIR` (INFER-574): root-owned attestations written by the roster
   * procedure, published in GET /v1/models. Default /etc/gille-inference/attestations; "" disables.
   */
  modelAttestationDir: string;
  /** Owner uid every attestation file and its directory must have: root. Not env-configurable; tests override it. */
  modelAttestationOwnerUid: number;
  /** Explicitly enabled embedding-model IDs served through POST /v1/embeddings. */
  embeddingModels: string[];
  /** Optional dedicated loopback embedding server's OpenAI-compatible /v1 base. */
  embeddingBaseUrl: string;
  /** Enable reviewed inline media inputs only after the projector is active and probed. */
  embeddingMediaEnabled: boolean;
  /** Explicit remote small-model backend. Empty URL keeps the gateway M5-only. */
  orin: {
    url: string;
    model: string;
    eligibleTaskTypes: string[];
    healthTimeoutMs: number;
  };
  /**
   * Use the evidence-based routing table (docs/m5-routing.json, via routing-table.ts) to pick the
   * local model per task type and force-escalate the characterized gap types (sql) to a frontier
   * model. Default "off" — behaviour-preserving: the orchestrator resolves the model the old way
   * (loaded model + ledger). When "on", an explicit task.modelId still wins over the routing table.
   */
  useRoutingTable: "on" | "off";
  /**
   * Cross-model DISAGREEMENT gate (docs/cascade-gate-experiment-design.md). On the UNVERIFIED
   * delegation path (no deterministic verifier verdict), run a SECOND cheap local model and
   * escalate to frontier when the two local answers disagree — the instance-level escalation
   * signal that beats self-confidence (AUROC 0.986 vs 0.807 on real owner sub-tasks). Modes:
   *   - "off"    (default): behaviour-preserving — never runs the second model.
   *   - "shadow": runs the second model + RECORDS the disagreement in the ledger, but does NOT
   *               change routing. The "validate in the live ledger before default" path.
   *   - "on":     runs the second model AND escalates on disagreement.
   */
  disagreementGate: "off" | "shadow" | "on";
  /** The SECOND local model the gate compares against the primary. Default "qwen3-coder-next-80b". */
  disagreementGateModel: string;
  /** disagreementScore ≥ this → escalate. Default 0.3 (reproduces the validated ~10.5% operating point). */
  disagreementGateThreshold: number;
  /**
   * Directory backing the FIFO GPU lease (issue #88) — one ticket file per heavy batch job that
   * `homeserver gpu run` serializes against the serial GPU. Gitignored under ./data. Default
   * "./data/gpu-leases".
   */
  gpuLeaseDir: string;
  /**
   * GPU-lease heartbeat-staleness window (ms): a ticket whose session stops heartbeating for
   * longer than this is reclaimed by the next waiter, so a dead job never holds the GPU forever.
   * Default 30_000 (must comfortably exceed the lease's 5s heartbeat). */
  gpuLeaseStaleMs: number;
  /** Host the gateway binds to. 127.0.0.1 (safe default) → 0.0.0.0 for LAN serving. */
  gatewayHost: string;
  gatewayPort: number;
  /** Bearer tokens accepted for normal (inference / delegate / ledger) endpoints. */
  apiKeys: string[];
  /** Bearer tokens additionally allowed to hit /admin/* (load/unload/download). */
  adminApiKeys: string[];
  /** Bearer tokens for a read-only MONITOR scope — may ONLY GET /healthz, /ledger, /metrics, /models. */
  monitorApiKeys: string[];
  /**
   * INFER-152 kill switch (`HOMESERVER_DISABLE_STATIC_KEYS`, default off). A `true` list's static
   * bearer tokens resolve to unauthenticated, exactly like an unknown key. Minted keys are
   * unaffected.
   */
  disableStaticKeys: StaticKeyKillSwitch;
  /** Minimum context length the orchestrator requires of a loaded model. */
  minContextLength: number;
  /** Default per-call token budget for local delegations (reasoning needs headroom). */
  defaultMaxTokens: number;
  /** Per-call wall-clock ceiling for a local delegation (ms). */
  callTimeoutMs: number;
  /**
   * When true (default), JSON-shaped task types (taxonomy `jsonOutput` — e.g. triage, source-distill)
   * that don't carry an explicit `responseFormat` are delegated with `{ type: "json_object" }`. That
   * engages llama.cpp grammar-constrained decoding and structurally prevents gpt-oss-120b's harmony/PEG
   * HTTP-500 on strict-JSON prompts (#166 — the robust fix behind the #164 retry). Set
   * HOMESERVER_AUTO_JSON_RESPONSE_FORMAT=off to disable (e.g. a backend that ignores response_format).
   */
  autoJsonResponseFormat: boolean;
  /** GPU slot budget — total concurrent in-flight inference requests across all keys. */
  maxInflight: number;
  /** Per-model concurrent in-flight request caps (clamped to maxInflight). CSV env `model=cap,...`. */
  modelMaxInflight?: Record<string, number>;
  /** Default per-model concurrent in-flight cap for unlisted/null models (clamped to maxInflight). */
  defaultModelMaxInflight?: number;
  /** How long an owner request may wait (queue) for a slot before a 503. */
  ownerQueueMaxMs: number;
  /** Silence before a streaming chat call that came through Cloudflare is answered 200 and kept alive (INFER-793). 0 or less = off. */
  sseKeepaliveAfterMs?: number;
  /** Silence between two keepalive comments after that. */
  sseKeepaliveIntervalMs?: number;
  /** Retry-After (seconds) returned on a guest 503 when the box is at capacity. */
  busyRetryAfterSeconds: number;
  /** Retry-After (seconds) returned on a guest 503 caused by bench/maintenance mode (#108). */
  maintenanceRetryAfterSeconds: number;
  /** Whether the gateway starts in bench/maintenance mode (guests refused). Default: off. */
  maintenanceModeAtStart: boolean;
  /** Absolute operator maintenance fence, retained across process restarts; at most 30 minutes ahead. */
  startupExclusiveUntilMs?: number;
  /** Hard cap applied (via min()) to every request's max_tokens. */
  perRequestMaxTokens: number;
  /** Exact model id → explicit-request max_tokens ceiling; CSV env `model=limit,...`. */
  modelMaxTokens: Record<string, number>;
  /**
   * Explicit-request max_tokens ceiling for owner-tier principals (env HOMESERVER_OWNER_MAX_TOKENS,
   * default 262144, the largest served context). The fleet cap protects guest credit budgets and
   * guest GPU fairness; the owner's long agentic and generation runs are bounded instead by the
   * model's context window, the owner key's own quota, and the degeneracy watchdog.
   */
  ownerMaxTokens: number;
  /** Defaults applied to newly-minted keys (and to legacy static keys). */
  keyDefaults: { rpm: number; tpm: number; dailyTokenBudget: number; maxParallel: number };
  /**
   * Task types EXCLUDED from verdict-WRITING harvest (HARVEST_MODE=on). Default ["other"] — the
   * broad catch-all bucket is too noisy to teach routing (see DEFAULT_HARVEST_EXCLUDED_TASK_TYPES).
   * Shadow-mode harvest ignores this list. Env HOMESERVER_HARVEST_EXCLUDED_TASK_TYPES (CSV);
   * unset → default, set to "" → disable the exclusion.
   */
  harvestExcludedTaskTypes: string[];
  policy: PolicyConfig;
  delegatePolicy: DelegatePolicyConfig;
  /**
   * #350: whole-host memory admission before a llama-swap model start. Default OFF; `shadow`
   * observes only. Budgets are operator-declared, not calibrated.
   */
  hostMemoryAdmission: HostMemoryAdmissionConfig;
  /** #234: background candidate-evidence lane on router-escalated leaves. Default OFF. */
  shadowLane: ShadowLaneConfig;
  /** #132: owner-only GPT-OSS → Qwen review measurement lane. Default OFF. */
  reviewCascadeShadow: ReviewCascadeShadowConfig;
  /** Manual content-blind tracing/export. Instrumentation and export are separately gated. */
  tracing: {
    instrumentation: "on" | "off";
    export: "on" | "off";
    samplingRatePerMille: number;
    exportUrl: string;
    exportTimeoutMs: number;
    release: string;
    instanceId: string;
  };
  /** Whether structured access logging is enabled ('on' | 'off'). Default: 'on'. */
  accessLog: "on" | "off";
  /**
   * Whether the OWNER-ONLY full request log is enabled ('on' | 'off'). Default: 'on'.
   * When 'on', requests from a real owner keystore key persist the full prompt + completion +
   * metrics for operator analysis. Guests are NEVER content-logged regardless of this toggle.
   */
  ownerRequestLog: "on" | "off";
  /**
   * Whether the durable CONTENT-BLIND request_log (SQLite) is written ('on' | 'off'). Default:
   * 'on'. This table is METADATA-ONLY for everyone (no prompt/response text, ever) — it powers
   * the owner's fleet queries (#distinct users, concurrency, TTFT, throughput). Distinct from
   * ownerRequestLog above, which captures CONTENT and is strictly owner-only.
   */
  requestLog: "on" | "off";
  /** INFER-747: energy per request from the SoC power sensor; see docs/energy-methodology.md. */
  energy: EnergyConfig;
  /**
   * INFER-573: asynchronous owner ask jobs (submit_batch / job_status / job_result / job_cancel /
   * list_jobs). Default "on"; "off" hides the tools and refuses them. Jobs live in memory only.
   */
  askJobs: "on" | "off";
  /**
   * INFER-63: durable `POST /delegate/jobs` receipts. Default "on"; "off" refuses new jobs with 404
   * and still serves reads of accepted ones.
   */
  delegateJobs: "on" | "off";
  /** How long an accepted delegate job may wait for a model slot before it fails (`queue_timeout`). */
  delegateJobQueueMaxMs: number;
  /**
   * Durable per-delegation savings accounting. Default "on": writes a content-blind row to
   * delegation_costs for each /delegate outcome, including zero verified savings for unverified
   * or failed local attempts.
   */
  delegationCostLog: "on" | "off";
  /**
   * Optional caller/default "smart model" baseline. When set, savings are estimated against the
   * actual delegator model as well as the fixed premium baseline. Callers may override per /delegate
   * request with `delegatorModelId`.
   */
  defaultDelegatorModelId: string;
  /** Fixed high-end baseline used for "premium baseline" savings. Default Claude Fable 5. */
  premiumBaselineModelId: string;
  /** Local electricity / marginal service cost in USD per 1M local tokens. Default 0. */
  m5MarginalUsdPerMTok: number;
  /** Hardware-amortization allocation in USD per 1M local tokens. Default 0 until calibrated. */
  m5AmortizedUsdPerMTok: number;
  /** Dashboard conversion rate for SEK panels. Default 10.5. */
  usdToSek: number;
  /** Whether /healthz hits are included in the access log ('on' | 'off'). Default: 'off'. */
  accessLogHealthz: "on" | "off";
  /**
   * Per-IP throttle on the UNauthenticated public surface (GET / , GET /portal,
   * POST /portal/redeem) — defence-in-depth behind any upstream WAF. Max attempts per
   * `publicWindowMs` per client IP; 0 disables the in-app throttle. Default 10 / 10 min.
   */
  redeemRpm: number;
  /** Window (ms) for the per-IP public-surface throttle. Default 600_000 (10 min). */
  publicWindowMs: number;
  /**
   * Per-IP throttle on POST /portal/feedback. Default 5 per publicWindowMs.
   * 0 disables the in-app throttle. A lower limit than redeemRpm is intentional —
   * feedback submissions are expected to be rare.
   */
  feedbackRpm: number;
  /** Reverse-proxy peers (IP / CIDR) trusted to set CF-Connecting-IP. Default: loopback only. */
  trustedProxies: string[];
  /** OAuth 2.1 layer for POST /mcp (INFER-518). Off unless HOMESERVER_OAUTH=on. */
  oauth: OAuthConfig;
  /** `HOMESERVER_TTS_SOCKET` (INFER-706): the speech sidecar's UNIX socket. Empty = POST /v1/audio/speech is off. */
  ttsSocket: string;
  /** krutrok render-job lane (INFER-562). Off unless HOMESERVER_RENDER_JOBS=on. */
  renderJobs: RenderJobsConfig;
  /**
   * Model ids whose recurrent (SSM-style) memory is corrupted by an ABRUPT mid-stream disconnect
   * (the Qwen3-Next "?????" degeneration). On such a disconnect the gateway fire-and-forget unloads
   * the model so the next request loads a clean one. ONLY ids in this list are ever unloaded —
   * full-attention models (mellum, …) truncate cleanly and are immune, so they are never listed.
   * Default: ["qwen3-coder-next-80b"]. Set HOMESERVER_RECURRENT_MODEL_IDS="" to disable the feature.
   * See docs/m5-qwen3next-recurrent-degeneration-2026-06-24.md.
   */
  recurrentModelIds: string[];
  /**
   * Per-model cooldown (ms) for the recurrent poison-clear: at most one unload per model per window.
   * The FIRST disconnect always clears immediately (recovery is never delayed); a disconnect INSIDE
   * the window schedules a single TRAILING unload at the window boundary (so a re-poison never sticks,
   * but unloads stay capped at one per window). Because that cap holds at ANY value, the cooldown can
   * no longer be thrashed into a DoS regardless of how fast a client disconnects — so this knob is now
   * a recovery-latency vs reload-frequency dial, not a security control. Default 60_000 (1 min):
   * above the observed ~22–38 s cold-load of qwen3-coder-next-80b, bounds the worst-case "dirty" window
   * to ≤1 min, and caps attacker-forced reloads to ≤1/min. Raise it to reduce reload churn; lower it
   * for faster recovery from a rare second genuine degeneration within the window.
   */
  poisonClearCooldownMs: number;
  /**
   * Degeneracy-watchdog threshold (Fix #2, the SILENT backstop): while relaying a recurrent model's
   * SSE stream, if the decoded output contains a run of this many consecutive identical NON-whitespace
   * characters (the "?????" single-token degeneration), the gateway aborts the stream, forces a
   * poison-clear unload, and tells the client to retry — catching the case where an EARLIER disconnect
   * dirtied the recurrent buffer but THIS request saw no disconnect to trigger the primary fix. Only
   * applies to recurrentModelIds. Default 400 (no legitimate text/code/table has 400 identical
   * non-whitespace chars in a row; the degeneration emits thousands). Set 0 to disable the watchdog.
   * See docs/m5-qwen3next-recurrent-degeneration-2026-06-24.md (ranked fix #2).
   */
  degeneracyRunThreshold: number;
  /**
   * Base URL of the box's whisper-server (speech-to-text). Its only endpoint is
   * POST /inference (multipart). Default http://127.0.0.1:8092.
   */
  whisperUrl: string;
  /**
   * Base URL of the optional Pianissimo Swedish speech-to-text sidecar (INFER-610), which speaks
   * the same POST /inference contract as whisper-server. Empty (the default) = the
   * `pianissimo-sv` transcription model is not offered.
   */
  pianissimoUrl: string;
  /**
   * Credits charged per second of transcribed audio. cost = ceil(duration_seconds) * this.
   * Default 50 (mirrors the per-token credit scale so a one-minute clip ≈ 3000 credits).
   */
  audioCreditsPerSecond: number;
  /**
   * Default `language` forwarded to whisper-server when the client omits it. "auto" lets the
   * backend detect the language. Default "auto".
   */
  audioDefaultLanguage: string;
  /**
   * Upper bound on metered/billable audio length (seconds). Drives the WORST-CASE credit
   * reservation taken BEFORE transcribing (ceil(audioMaxSeconds) * audioCreditsPerSecond), so a
   * key can never overdraft its lifetime cap, and clamps a bogus/over-long reported duration at
   * reconcile time. Default 1800 (30 min).
   */
  audioMaxSeconds: number;
  /**
   * Hard cap on the transcription upload body size (bytes). A declared Content-Length above this
   * is rejected with 413 BEFORE buffering; a streamed body that exceeds it is aborted with 413.
   * Default 33_554_432 (32 MiB).
   */
  audioMaxBytes: number;
  /**
   * Idle/socket timeout (ms) on the transcription upload read. If no body bytes arrive for this
   * long, the connection is dropped so a slow-loris client cannot hold it open indefinitely.
   * Default 30_000 (30 s).
   */
  audioReadIdleMs: number;

  /**
   * Base URL of the box's image-generation sidecar (text→image). Its endpoint is
   * POST /v1/images/generations (OpenAI-shaped). DEFAULT "" → the whole image surface is INERT:
   * the routes return 404, /v1/models does NOT advertise image-* models, and the async worker is a
   * no-op. So merging the image code changes NOTHING on a box until its .env sets this to point at a
   * live sidecar (Phase 3). Loopback-only in production (http://127.0.0.1:8093).
   */
  imageUrl: string;
  /** Max images requestable per call (`n`). Clamped to this. Default 4. */
  imageMaxN: number;
  /** Hard cap on the prompt length (chars) accepted for image generation. Default 2000. */
  imagePromptMaxChars: number;
  /** Allowed `size` values (WxH). A request outside this list is rejected 400. */
  imageSizes: string[];
  /** Default `size` applied when the client omits it (must be a member of imageSizes). */
  imageDefaultSize: string;
  /**
   * Concurrent diffusion jobs the worker runs. Only 1 is supported today (the worker serializes
   * regardless) — the knob exists so a future multi-GPU box can raise it. Default 1.
   */
  imageGpuSlots: number;
  /** Per-job wall-clock ceiling for one diffusion dispatch (ms). Default 300_000 (5 min). */
  imageJobTimeoutMs: number;
  /** Directory holding async job result files (b64 JSON). Gitignored under ./data. */
  imageResultDir: string;
  /** TTL (ms) after which a finished job's result file is swept and the job marked expired. Default 3_600_000 (1 h). */
  imageResultTtlMs: number;
  /** Per-image credit price by tier. Reserved worst-case (n × price) at submit; reconciled to delivered. */
  imageCreditsPerImage: { fast: number; balanced: number; high: number };
  /** Backend (sidecar) model id forwarded for each tier. The advertised image-* alias maps to these. */
  imageBackendModels: { fast: string; balanced: string; high: string };

  /**
   * Blind-context delegation (issue #128): allowlist ROOT directories the MCP `ask` tool's
   * OWNER-ONLY `files` parameter may read from (colon-separated, absolute paths). DEFAULT EMPTY —
   * the feature is DISABLED by construction: any `files` request then errors with an actionable
   * message rather than silently doing nothing. Enforcement lives in blind-context.ts
   * (expandBlindContext); this config is threaded through unmodified. See src/homeserver/README.md
   * "MCP transport" for the security model.
   */
  blindContextRoots: string[];
  /** Per-file byte cap for a blind-context attachment (checked via stat, before the read). Default 262144 (256 KiB). */
  blindContextMaxFileBytes: number;
  /** Cumulative byte cap across every file attached in one `ask` call. Default 1048576 (1 MiB). */
  blindContextMaxTotalBytes: number;

  /**
   * code_loop (#116, docs/agentic-code-tool-design.md): owner-only sandboxed pi-driven agentic
   * coding tool. Default "off" — a deploy without box provisioning is inert (the MCP tools are
   * still visible to minted owner keys, but code_loop_start returns a structured `disabled`
   * refusal).
   */
  codeLoop: "on" | "off";
  /** Absolute path to the pinned pi binary (vendor install OUTSIDE the rsync root). "" = unprovisioned. */
  codeLoopPiBin: string;
  /** Optional read-only toolchain mirror for caged checks. Empty retains the deploy-root fallback. */
  codeLoopNodeModulesDir: string;
  /** The dedicated owner-tier, agent-scope service key pi calls the gateway back with (real
   *  keystore key — owner_request_log fires per turn without admin authority). Never logged. */
  codeLoopApiKey: string;
  /**
   * #487: gateway-held HMAC key for keyed task-exposure fingerprints of content-suppressed calls
   * (HOMESERVER_EXPOSURE_FINGERPRINT_KEY, ≥32 bytes). Private environment only; never logged or
   * persisted. Empty ⇒ the per-call content-capture opt-out is unavailable (refused, not advertised).
   */
  exposureFingerprintKey: string;
  /** Sandbox work root. Under ./data so rsync deploys never touch it and `npx --no-install`
   *  resolves node_modules by walk-up. */
  codeLoopWorkroot: string;
  /** The single loop model (allow-listed on the service key). */
  codeLoopModel: string;
  /** PI_CODING_AGENT_DIR passed to the pi subprocess. On the box it holds models.json (the
   *  provider config — no secret; apiKey is an env-var NAME reference) AND auth.json (pi's
   *  OAuth/API-key credential store, created by pi itself). The cage binds ONLY
   *  `<dir>/models.json` into the sandbox view — auth.json must stay hidden in-cage. */
  codeLoopPiAgentDir: string;
  /**
   * OS-cage posture. "required" (default): a failing cage self-test refuses every job with
   * `cage-unavailable`. "off" exists ONLY for offline unit tests — never set it on the box.
   */
  codeLoopConfinement: "required" | "off";
  /**
   * Loopback port the cage's pasta `-T` forwards to the host relay → gateway. The caged pi reaches
   * the gateway ONLY at http://127.0.0.1:<this>/v1; all other egress is blocked. Must match the
   * baseUrl in the provisioned pi models.json. Default 18080.
   */
  codeLoopForwardPort: number;
  /** Cap defaults + hard maxima (design §7). */
  codeLoopCaps: {
    wallSDefault: number;
    wallSMax: number;
    turnsDefault: number;
    turnsMax: number;
    tokensDefault: number;
    tokensMax: number;
  };
}

function envList(name: string): string[] {
  const raw = process.env[name];
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function envNum(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

let hostMemoryBudgetsWarned = false;
let gpuGttMinWarned = false;
let gpuServingCardWarned = false;
let backendStartTimeoutWarned = false;

function loadHostMemoryAdmissionConfig(): HostMemoryAdmissionConfig {
  const { budgets, reclaim, invalid } = parseHostMemoryBudgets(process.env["HOMESERVER_HOST_MEMORY_MODEL_BUDGETS_GIB"]);
  if (invalid.length > 0 && !hostMemoryBudgetsWarned) {
    hostMemoryBudgetsWarned = true;
    console.warn(
      // Count only: a malformed entry may contain pasted secret text, which must not reach shared logs.
      `[host-memory-admission] ignoring ${invalid.length} invalid HOMESERVER_HOST_MEMORY_MODEL_BUDGETS_GIB entries`,
    );
  }
  const { gttMin, invalid: invalidGttMin } = parseGpuModelGttMinBytes(process.env["HOMESERVER_GPU_MODEL_GTT_MIN_GIB"]);
  if (invalidGttMin.length > 0 && !gpuGttMinWarned) {
    gpuGttMinWarned = true;
    console.warn(`[gpu-attribution] ignoring ${invalidGttMin.length} invalid HOMESERVER_GPU_MODEL_GTT_MIN_GIB entries`);
  }
  const servingPciRaw = process.env["HOMESERVER_GPU_SERVING_PCI_ADDRESS"]?.trim().toLowerCase();
  const servingPci = servingPciRaw !== undefined && PCI_ADDRESS.test(servingPciRaw) ? servingPciRaw : undefined;
  if (servingPciRaw !== undefined && servingPciRaw !== "" && servingPci === undefined && !gpuServingCardWarned) {
    gpuServingCardWarned = true;
    console.warn("[gpu-attribution] ignoring HOMESERVER_GPU_SERVING_PCI_ADDRESS: expected a PCI address like 0000:c1:00.0");
  }
  const startTimeoutRaw = process.env["HOMESERVER_BACKEND_START_TIMEOUT_S"];
  const backendStartTimeoutSeconds = parseBackendStartTimeoutSeconds(startTimeoutRaw);
  if ((startTimeoutRaw?.trim() ?? "") !== "" && backendStartTimeoutSeconds === undefined && !backendStartTimeoutWarned) {
    backendStartTimeoutWarned = true;
    console.warn("[host-memory-admission] ignoring HOMESERVER_BACKEND_START_TIMEOUT_S: expected whole seconds from 1 to 86400");
  }
  const reserveGib = envNum("HOMESERVER_HOST_MEMORY_RESERVE_GIB", 20);
  const retryAfter = envNum("HOMESERVER_HOST_MEMORY_RETRY_AFTER_SECONDS", 30);
  return {
    mode: parseHostMemoryMode(process.env["HOMESERVER_HOST_MEMORY_ADMISSION"]),
    modelBudgetBytes: budgets,
    modelReclaimBytes: reclaim,
    residentSets: parseResidentSets(process.env["HOMESERVER_RESIDENT_SETS"]),
    reserveBytes: Math.round(Math.max(0, reserveGib) * 1024 ** 3),
    retryAfterSeconds: Math.max(1, Math.round(retryAfter)),
    gpuUnattributedBaselineBytes: parseGpuUnattributedBaselineBytes(process.env["HOMESERVER_GPU_UNATTRIBUTED_BASELINE_GIB"]),
    gpuModelGttMinBytes: gttMin,
    ...(servingPci === undefined ? {} : { gpuServingPciAddress: servingPci }),
    residencyGeneration: parseResidencyGeneration(process.env["HOMESERVER_HOST_MEMORY_RESIDENCY_GENERATION"]),
    ...(backendStartTimeoutSeconds === undefined ? {} : { backendStartTimeoutSeconds }),
    ...loadJobEnforceConfig(),
  };
}

let jobEnforceWarned = false;
let startLeasesFileWarned = false;

/**
 * INFER-604: `HOMESERVER_HOST_MEMORY_JOB_ENFORCE=on|off` (default off) and the start-lease file.
 * With job enforce on, the start fence is always published at the one path m5-jobd reads; it
 * cannot be moved or switched off, because a fence m5-jobd does not read lets a job start on top
 * of a cold start.
 */
export function loadJobEnforceConfig(env: NodeJS.ProcessEnv = process.env): { jobEnforce: boolean; startLeasesFile?: string } {
  const raw = env["HOMESERVER_HOST_MEMORY_JOB_ENFORCE"]?.trim().toLowerCase() ?? "";
  if (raw !== "" && raw !== "on" && raw !== "off" && !jobEnforceWarned) {
    jobEnforceWarned = true;
    console.warn("[host-memory-admission] ignoring HOMESERVER_HOST_MEMORY_JOB_ENFORCE: expected on or off");
  }
  const jobEnforce = raw === "on";
  if ((env["HOMESERVER_START_LEASES_FILE"]?.trim() ?? "") !== "" && !startLeasesFileWarned) {
    startLeasesFileWarned = true;
    console.warn("[host-memory-admission] ignoring HOMESERVER_START_LEASES_FILE: the start fence is always /run/home-gateway/start-leases.json, the path m5-jobd reads");
  }
  return { jobEnforce, ...(jobEnforce ? { startLeasesFile: "/run/home-gateway/start-leases.json" } : {}) };
}

let residencyGenerationWarned = false;

/** `procfs` or `off`; anything else is ignored with one warning (and stays off). */
export function parseResidencyGeneration(raw: string | undefined): "off" | "procfs" {
  const value = raw?.trim().toLowerCase() ?? "";
  if (value === "procfs") return "procfs";
  if (value !== "" && value !== "off" && !residencyGenerationWarned) {
    residencyGenerationWarned = true;
    console.warn("[host-memory-admission] ignoring HOMESERVER_HOST_MEMORY_RESIDENCY_GENERATION: expected off or procfs");
  }
  return "off";
}

/** Upper bound for per-model concurrent in-flight caps (INFER-792). */
export const MAX_MODEL_MAX_INFLIGHT = 64;

const MODEL_MAX_INFLIGHT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MODEL_MAX_INFLIGHT_INT_RE = /^[1-9][0-9]*$/;
const RESERVED_MODEL_MAX_INFLIGHT_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
]);

/**
 * Strict fail-closed parser for `HOMESERVER_MODEL_MAX_INFLIGHT` (`model=cap,...`).
 * Throws on any invalid, empty, duplicate, reserved, or out-of-range entry without echoing raw text.
 */
export function parseModelMaxInflight(raw: string | undefined): Record<string, number> {
  if (raw === undefined || raw.trim() === "") return {};
  const out: Record<string, number> = {};
  const entries = raw.split(",");
  for (let index = 0; index < entries.length; index++) {
    const trimmed = entries[index]!.trim();
    if (trimmed === "") {
      throw new Error(`HOMESERVER_MODEL_MAX_INFLIGHT entry ${index + 1} is invalid: empty entry.`);
    }
    const eq = trimmed.indexOf("=");
    if (eq <= 0 || trimmed.indexOf("=", eq + 1) !== -1) {
      throw new Error(`HOMESERVER_MODEL_MAX_INFLIGHT entry ${index + 1} is invalid: expected model=cap.`);
    }
    const model = trimmed.slice(0, eq).trim();
    const rawValue = trimmed.slice(eq + 1).trim();
    if (!MODEL_MAX_INFLIGHT_ID_RE.test(model) || RESERVED_MODEL_MAX_INFLIGHT_KEYS.has(model)) {
      throw new Error(`HOMESERVER_MODEL_MAX_INFLIGHT entry ${index + 1} is invalid: invalid model identifier.`);
    }
    if (Object.hasOwn(out, model)) {
      throw new Error(`HOMESERVER_MODEL_MAX_INFLIGHT entry ${index + 1} is invalid: duplicate model identifier.`);
    }
    if (!MODEL_MAX_INFLIGHT_INT_RE.test(rawValue)) {
      throw new Error(
        `HOMESERVER_MODEL_MAX_INFLIGHT entry ${index + 1} is invalid: cap must be an integer from 1 to ${MAX_MODEL_MAX_INFLIGHT}.`,
      );
    }
    const value = Number(rawValue);
    if (!Number.isSafeInteger(value) || value < 1 || value > MAX_MODEL_MAX_INFLIGHT) {
      throw new Error(
        `HOMESERVER_MODEL_MAX_INFLIGHT entry ${index + 1} is invalid: cap must be an integer from 1 to ${MAX_MODEL_MAX_INFLIGHT}.`,
      );
    }
    out[model] = value;
  }
  return out;
}

/**
 * Strict fail-closed parser for `HOMESERVER_DEFAULT_MODEL_MAX_INFLIGHT`.
 * Throws on any invalid or out-of-range value without echoing raw text.
 */
export function parseDefaultModelMaxInflight(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const trimmed = raw.trim();
  if (!MODEL_MAX_INFLIGHT_INT_RE.test(trimmed)) {
    throw new Error(`HOMESERVER_DEFAULT_MODEL_MAX_INFLIGHT must be an integer from 1 to ${MAX_MODEL_MAX_INFLIGHT}.`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_MODEL_MAX_INFLIGHT) {
    throw new Error(`HOMESERVER_DEFAULT_MODEL_MAX_INFLIGHT must be an integer from 1 to ${MAX_MODEL_MAX_INFLIGHT}.`);
  }
  return value;
}

/** Parse `model=positive_integer,...`; malformed entries are ignored rather than weakening caps. */
export function parseModelMaxTokens(raw: string | undefined): Record<string, number> {
  if (raw === undefined) return { ...DEFAULT_MODEL_MAX_TOKENS };
  if (raw.trim() === "") return {};
  const out: Record<string, number> = {};
  for (const entry of raw.split(",")) {
    const eq = entry.lastIndexOf("=");
    if (eq <= 0) continue;
    const model = entry.slice(0, eq).trim();
    const value = Number(entry.slice(eq + 1).trim());
    if (model !== "" && Number.isSafeInteger(value) && value > 0) out[model] = value;
  }
  return out;
}

/** Model-specific ceiling, falling back to the fleet-wide cap. */
export function maxTokensLimitForModel(cfg: HomeserverConfig, model: string | null | undefined): number {
  return (model && Object.hasOwn(cfg.modelMaxTokens, model) ? cfg.modelMaxTokens[model] : undefined)
    ?? cfg.perRequestMaxTokens;
}

/**
 * Omitted max_tokens retains the conservative global default for every caller. An explicit request
 * may use the selected model's larger ceiling, but never exceed it; an explicit owner-tier request
 * may go up to `ownerMaxTokens` (the model's context window still bounds the actual generation).
 */
export function clampMaxTokensForModel(
  cfg: HomeserverConfig,
  model: string | null | undefined,
  requested: number | null | undefined,
  tier?: "owner" | "guest"
): number {
  const wanted = requested ?? cfg.perRequestMaxTokens;
  const modelLimit = maxTokensLimitForModel(cfg, model);
  const limit = tier === "owner" && requested !== null && requested !== undefined
    ? Math.max(modelLimit, Number.isFinite(cfg.ownerMaxTokens) ? cfg.ownerMaxTokens : modelLimit)
    : modelLimit;
  return Math.min(Math.max(Math.floor(wanted), 1), limit);
}

/**
 * Completion tokens to reserve against credits and the TPM/daily quota before admission. Guests
 * reserve their whole effective max_tokens. An owner request above the ordinary ceiling reserves
 * only that ceiling up front (actual usage is reconciled afterwards), so a long owner run is not
 * refused by its own key's per-minute window merely for asking for headroom.
 */
export function reservationMaxTokens(
  cfg: HomeserverConfig,
  model: string | null | undefined,
  effectiveMax: number,
  tier?: "owner" | "guest"
): number {
  return tier === "owner" ? Math.min(effectiveMax, maxTokensLimitForModel(cfg, model)) : effectiveMax;
}

/**
 * The tier to pass to clampMaxTokensForModel/reservationMaxTokens for a caller. Only an owner key
 * with no finite lifetime credit cap and no daily token budget gets the owner max_tokens uplift:
 * a budgeted owner key (for example an agent key) keeps the ordinary ceiling, because its
 * reservation would otherwise understate what it can spend against those budgets.
 */
export function maxTokensTier(p: {
  tier: "owner" | "guest";
  creditLimit: number;
  limits: { dailyTokenBudget: number };
}): "owner" | "guest" {
  return p.tier === "owner" && !(p.creditLimit > 0) && !(p.limits.dailyTokenBudget > 0) ? "owner" : "guest";
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

/** Colon-separated list (POSIX PATH-style) — used for absolute directory allowlists. */
function envColonList(name: string): string[] {
  const raw = process.env[name];
  if (!raw) return [];
  return raw
    .split(":")
    .map((s) => s.trim())
    .filter(Boolean);
}

function startupExclusiveUntilMs(): number | undefined {
  const raw = process.env["HOMESERVER_STARTUP_EXCLUSIVE_UNTIL"];
  if (raw === undefined) return undefined;
  const until = Date.parse(raw);
  if (!Number.isSafeInteger(until) || new Date(until).toISOString() !== raw || until - Date.now() > 30 * 60_000) {
    throw new Error("HOMESERVER_STARTUP_EXCLUSIVE_UNTIL must be canonical UTC ISO time at most 30 minutes ahead");
  }
  return until;
}

let _config: HomeserverConfig | null = null;

export function loadConfig(): HomeserverConfig {
  if (_config) return _config;
  loadEnv();

  if (process.env["HOMESERVER_BACKEND"] === "lmstudio") {
    throw new Error("HOMESERVER_BACKEND=lmstudio support was removed; migrate model administration to llama-swap and unset HOMESERVER_BACKEND or set it to llamaswap. LMSTUDIO_BASE_URL remains the OpenAI-compatible upstream URL.");
  }

  // OpenAI-compatible upstream base; retain the legacy environment name.
  const lmBase = (process.env["LMSTUDIO_BASE_URL"] ?? "http://127.0.0.1:1234/v1").replace(/\/$/, "");
  const blindContextRoots = envColonList("HOMESERVER_BLIND_CONTEXT_ROOTS");
  const embeddingModels = envList("HOMESERVER_EMBEDDING_MODELS");
  if (embeddingModels.some((model) => !isEmbeddingModel(model)) ||
      new Set(embeddingModels).size !== embeddingModels.length) {
    throw new Error("HOMESERVER_EMBEDDING_MODELS may contain only the reviewed embeddinggemma-2 ID once.");
  }
  const embeddingBaseUrl = (process.env["HOMESERVER_EMBEDDING_BASE_URL"] ?? "").replace(/\/$/, "");
  const embeddingMediaSetting = process.env["HOMESERVER_EMBEDDING_MEDIA_ENABLED"] ?? "false";
  if (embeddingMediaSetting !== "true" && embeddingMediaSetting !== "false") {
    throw new Error("HOMESERVER_EMBEDDING_MEDIA_ENABLED must be true or false.");
  }
  const embeddingMediaEnabled = embeddingMediaSetting === "true";
  if (embeddingMediaEnabled && embeddingModels.length === 0) {
    throw new Error("HOMESERVER_EMBEDDING_MEDIA_ENABLED requires an enabled embedding model.");
  }
  if (embeddingModels.length > 0) {
    let parsed: URL;
    try {
      parsed = new URL(embeddingBaseUrl);
    } catch {
      throw new Error("HOMESERVER_EMBEDDING_BASE_URL must be an explicit loopback /v1 URL when embeddings are enabled.");
    }
    if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" ||
        !parsed.port || parsed.pathname !== "/v1" || parsed.username || parsed.password ||
        parsed.search || parsed.hash || embeddingBaseUrl !== `${parsed.origin}/v1`) {
      throw new Error("HOMESERVER_EMBEDDING_BASE_URL must be an explicit loopback /v1 URL when embeddings are enabled.");
    }
  }
  if (blindContextRoots.length > MAX_BLIND_CONTEXT_ROOTS) {
    throw new Error(
      `HOMESERVER_BLIND_CONTEXT_ROOTS may list at most ${MAX_BLIND_CONTEXT_ROOTS} entries.`
    );
  }
  // The shared lmstudio-client reads LMSTUDIO_BASE_URL directly; keep it aligned so the
  // orchestrator and the raw client never disagree on the upstream base URL.
  if (!process.env["LMSTUDIO_BASE_URL"]) process.env["LMSTUDIO_BASE_URL"] = lmBase;

  const gpuSystemOneModels = envList("HOMESERVER_SYSTEMONE_MODELS");
  const evalCpuModels = parseEvalCpuModels(process.env["HOMESERVER_EVAL_CPU_MODELS"],
    [...gpuSystemOneModels, ...KNOWN_DECISION_MODEL_IDS, ...embeddingModels, "embeddinggemma-2",
      ...envList("HOMESERVER_GRANT_ONLY_MODELS")],
    process.env["HOMESERVER_EVAL_CPU_SOCKET_DIR"] || undefined);
  const residentSets = parseResidentSets(process.env["HOMESERVER_RESIDENT_SETS"]);
  _config = {
    lmStudioBaseUrl: lmBase,
    backend: "llamaswap",
    servedModelAliases: parseServedModelAliases(envList(SERVED_MODEL_ALIASES_ENV)),
    servedModelIdentity: parseServedModelIdentityMode(process.env[SERVED_MODEL_IDENTITY_MODE_ENV]),
    systemOneModels: [...gpuSystemOneModels, ...evalCpuModels.map((m) => m.id)],
    evalCpuModels,
    residentSets,
    residentLaneModel: parseResidentLaneModel(process.env["HOMESERVER_RESIDENT_LANE_MODEL"], gpuSystemOneModels, residentSets),
    residentLaneQueueMs: parsePositiveInt("HOMESERVER_RESIDENT_LANE_QUEUE_MS", process.env["HOMESERVER_RESIDENT_LANE_QUEUE_MS"], 10_000, 60_000),
    evalCpuKeyDir: process.env["HOMESERVER_EVAL_CPU_KEY_DIR"] ?? "/etc/gille-inference/eval-cpu/keys",
    evalCpuMaxInflight: parsePositiveInt("HOMESERVER_EVAL_CPU_MAX_INFLIGHT", process.env["HOMESERVER_EVAL_CPU_MAX_INFLIGHT"], 4, 16),
    evalCpuMinAvailableBytes: parsePositiveInt("HOMESERVER_EVAL_CPU_MIN_AVAILABLE_GIB",
      process.env["HOMESERVER_EVAL_CPU_MIN_AVAILABLE_GIB"], 8, 512) * 1024 ** 3,
    grantOnlyModels: envList("HOMESERVER_GRANT_ONLY_MODELS"),
    modelAttestationDir: process.env["HOMESERVER_MODEL_ATTESTATION_DIR"] ?? "/etc/gille-inference/attestations",
    modelAttestationOwnerUid: 0,
    embeddingModels,
    embeddingBaseUrl,
    embeddingMediaEnabled,
    orin: {
      // Tailscale address belongs in deployment env, never source. Unset = disabled.
      url: (process.env["HOMESERVER_ORIN_URL"] ?? "").replace(/\/$/, ""),
      model: process.env["HOMESERVER_ORIN_MODEL"] ?? "qwen2.5-coder:3b",
      eligibleTaskTypes: envList("HOMESERVER_ORIN_ELIGIBLE_TASK_TYPES"),
      healthTimeoutMs: envNum("HOMESERVER_ORIN_HEALTH_TIMEOUT_MS", 2_000),
    },
    useRoutingTable: (process.env["HOMESERVER_USE_ROUTING_TABLE"] ?? "off") === "on" ? "on" : "off",
    disagreementGate: (() => {
      const v = process.env["HOMESERVER_DISAGREEMENT_GATE"];
      return v === "on" || v === "shadow" ? v : "off";
    })(),
    disagreementGateModel: process.env["HOMESERVER_DISAGREEMENT_GATE_MODEL"] ?? "qwen3-coder-next-80b",
    disagreementGateThreshold: envNum("HOMESERVER_DISAGREEMENT_GATE_THRESHOLD", 0.3),
    gpuLeaseDir: process.env["HOMESERVER_GPU_LEASE_DIR"] ?? "./data/gpu-leases",
    gpuLeaseStaleMs: envNum("HOMESERVER_GPU_LEASE_STALE_MS", 30_000),
    gatewayHost: process.env["HOMESERVER_HOST"] ?? "127.0.0.1",
    gatewayPort: envNum("HOMESERVER_PORT", 8080),
    apiKeys: envList("HOMESERVER_API_KEYS"),
    adminApiKeys: envList("HOMESERVER_ADMIN_API_KEYS"),
    monitorApiKeys: envList("HOMESERVER_MONITOR_API_KEYS"),
    // Throws InvalidStaticKeySwitchError (without echoing the value) so startup aborts.
    disableStaticKeys: parseStaticKeyKillSwitch(process.env["HOMESERVER_DISABLE_STATIC_KEYS"]),
    minContextLength: envNum("HOMESERVER_MIN_CONTEXT", 32768),
    defaultMaxTokens: envNum("HOMESERVER_MAX_TOKENS", 12288),
    callTimeoutMs: envNum("HOMESERVER_CALL_TIMEOUT_MS", 600_000),
    // Default ON: grammar-constrain JSON-shaped task types unless an operator explicitly opts out.
    autoJsonResponseFormat: process.env["HOMESERVER_AUTO_JSON_RESPONSE_FORMAT"] !== "off",
    maxInflight: envNum("HOMESERVER_MAX_INFLIGHT", 2),
    modelMaxInflight: parseModelMaxInflight(process.env["HOMESERVER_MODEL_MAX_INFLIGHT"]),
    ...(() => {
      const defaultModelMaxInflight = parseDefaultModelMaxInflight(
        process.env["HOMESERVER_DEFAULT_MODEL_MAX_INFLIGHT"],
      );
      return defaultModelMaxInflight === undefined ? {} : { defaultModelMaxInflight };
    })(),
    ownerQueueMaxMs: envNum("HOMESERVER_OWNER_QUEUE_MAX_MS", 5_000),
    sseKeepaliveAfterMs: envNum("HOMESERVER_SSE_KEEPALIVE_AFTER_MS", 80_000),
    sseKeepaliveIntervalMs: envNum("HOMESERVER_SSE_KEEPALIVE_INTERVAL_MS", 15_000),
    busyRetryAfterSeconds: envNum("HOMESERVER_BUSY_RETRY_AFTER_S", 2),
    maintenanceRetryAfterSeconds: envNum("HOMESERVER_MAINTENANCE_RETRY_AFTER_S", 30),
    maintenanceModeAtStart: (process.env["HOMESERVER_MAINTENANCE_MODE"] ?? "off") === "on",
    startupExclusiveUntilMs: startupExclusiveUntilMs(),
    perRequestMaxTokens: envNum("HOMESERVER_PER_REQUEST_MAX_TOKENS", envNum("HOMESERVER_MAX_TOKENS", 12288)),
    modelMaxTokens: parseModelMaxTokens(process.env["HOMESERVER_MODEL_MAX_TOKENS"]),
    ownerMaxTokens: Math.max(1, Math.floor(envNum("HOMESERVER_OWNER_MAX_TOKENS", 262_144))),
    keyDefaults: {
      rpm: envNum("HOMESERVER_KEY_DEFAULT_RPM", 60),
      tpm: envNum("HOMESERVER_KEY_DEFAULT_TPM", 60_000),
      dailyTokenBudget: envNum("HOMESERVER_KEY_DEFAULT_DAILY_TOKENS", 0),
      maxParallel: envNum("HOMESERVER_KEY_DEFAULT_MAX_PARALLEL", 1),
    },
    // Distinguish "unset → default ['other']" from "set to empty → disable the exclusion",
    // mirroring recurrentModelIds / judgmentQualityTaskTypes.
    harvestExcludedTaskTypes:
      process.env["HOMESERVER_HARVEST_EXCLUDED_TASK_TYPES"] !== undefined
        ? envList("HOMESERVER_HARVEST_EXCLUDED_TASK_TYPES")
        : [...DEFAULT_HARVEST_EXCLUDED_TASK_TYPES],
    policy: {
      minSamples: envNum("HOMESERVER_POLICY_MIN_SAMPLES", DEFAULT_POLICY.minSamples),
      maxSamples: envNum("HOMESERVER_POLICY_MAX_SAMPLES", DEFAULT_POLICY.maxSamples),
      maxFails: envNum("HOMESERVER_POLICY_MAX_FAILS", DEFAULT_POLICY.maxFails),
      viableThreshold: envNum("HOMESERVER_POLICY_VIABLE", DEFAULT_POLICY.viableThreshold),
      marginalThreshold: envNum("HOMESERVER_POLICY_MARGINAL", DEFAULT_POLICY.marginalThreshold),
      explorationRate: envNum("HOMESERVER_POLICY_EXPLORATION", DEFAULT_POLICY.explorationRate),
      // Distinguish "unset → default" from "set to empty → disable the exclusion": an empty env
      // value yields [] so the operator can turn #156 verdict-hygiene off, while an absent var
      // keeps code-review guarded.
      judgmentQualityTaskTypes:
        process.env["HOMESERVER_JUDGMENT_QUALITY_TASK_TYPES"] !== undefined
          ? envList("HOMESERVER_JUDGMENT_QUALITY_TASK_TYPES")
          : [...DEFAULT_JUDGMENT_QUALITY_TASK_TYPES],
      // #168: the trusted-verifier WHITELIST for judgment-quality types. Empty by default AND when
      // set empty — envList() yields [] for unset/empty alike, which is the intended honest default
      // (no verifier trusted yet → code-review escalates). #158 populates it with its ground-truth
      // probe's verifier name.
      trustedVerifiersForJudgment: envList("HOMESERVER_TRUSTED_JUDGMENT_VERIFIERS"),
      // #233: off by default — behaviour-preserving until validated against real routing decisions.
      discountFormatOnlyEvidence:
        (process.env["HOMESERVER_DISCOUNT_FORMAT_ONLY_EVIDENCE"] ?? "off") === "on",
      // Distinguish "unset → default" from "set to empty → disable for every type", mirroring
      // judgmentQualityTaskTypes above.
      formatOnlyDiscountTaskTypes:
        process.env["HOMESERVER_FORMAT_DISCOUNT_TASK_TYPES"] !== undefined
          ? envList("HOMESERVER_FORMAT_DISCOUNT_TASK_TYPES")
          : [...DEFAULT_FORMAT_ONLY_DISCOUNT_TASK_TYPES],
      // Clamped to [0,1] — a misconfigured value outside that range (e.g. HOMESERVER_FORMAT_DISCOUNT_WEIGHT=5
      // or a negative) must never push a weighted successRate outside [0,1] and corrupt verdict banding
      // (Codex review finding, PR #237).
      formatOnlyDiscountWeight: clamp(
        envNum("HOMESERVER_FORMAT_DISCOUNT_WEIGHT", DEFAULT_POLICY.formatOnlyDiscountWeight),
        0,
        1
      ),
    },
    hostMemoryAdmission: loadHostMemoryAdmissionConfig(),
    delegatePolicy: {
      mode: (() => {
        const v = process.env["HOMESERVER_DELEGATE_POLICY"];
        return v === "shadow" || v === "enforce" ? v : DEFAULT_DELEGATE_POLICY.mode;
      })(),
      minSamples: envNum("HOMESERVER_DELEGATE_POLICY_MIN_SAMPLES", DEFAULT_DELEGATE_POLICY.minSamples),
      minSuccessRate: envNum(
        "HOMESERVER_DELEGATE_POLICY_MIN_SUCCESS",
        DEFAULT_DELEGATE_POLICY.minSuccessRate
      ),
      lowRiskSuccessRate: envNum(
        "HOMESERVER_DELEGATE_POLICY_LOW_RISK_SUCCESS",
        DEFAULT_DELEGATE_POLICY.lowRiskSuccessRate
      ),
      maxErrorRate: envNum(
        "HOMESERVER_DELEGATE_POLICY_MAX_ERROR_RATE",
        DEFAULT_DELEGATE_POLICY.maxErrorRate
      ),
      maxP90LatencyMs: envNum(
        "HOMESERVER_DELEGATE_POLICY_MAX_P90_LATENCY_MS",
        DEFAULT_DELEGATE_POLICY.maxP90LatencyMs
      ),
      // #74: empty by default — see DelegatePolicyConfig.promotedAdvisoryTaskTypes. Promoting
      // review-bounded (or a future advisory-only type) past advisory-only is a deliberate,
      // per-box operator action driven by measured pass rate, never a merge-time default change.
      promotedAdvisoryTaskTypes: envList("HOMESERVER_DELEGATE_POLICY_PROMOTED_ADVISORY_TASK_TYPES"),
    },
    shadowLane: {
      // Default OFF: the lane spends GPU on work nobody asked for. Only "on" enables it.
      mode: (process.env["HOMESERVER_SHADOW_LANE"] ?? "off") === "on" ? "on" : "off",
      model: process.env["HOMESERVER_SHADOW_LANE_MODEL"] ?? DEFAULT_SHADOW_LANE.model,
      taskTypes: envList("HOMESERVER_SHADOW_LANE_TASK_TYPES"),
      maxTokens: Math.max(
        0,
        Math.floor(envNum("HOMESERVER_SHADOW_LANE_MAX_TOKENS", DEFAULT_SHADOW_LANE.maxTokens))
      ),
      timeoutMs: Math.max(
        1,
        Math.floor(envNum("HOMESERVER_SHADOW_LANE_TIMEOUT_MS", DEFAULT_SHADOW_LANE.timeoutMs))
      ),
      // Clamped to [0,1]: outside it, every shadow row would grade a trivial pass (<0) or fail (>1),
      // manufacturing exactly the fake evidence this lane is designed not to produce.
      agreementThreshold: clamp(
        envNum("HOMESERVER_SHADOW_LANE_AGREEMENT", DEFAULT_SHADOW_LANE.agreementThreshold),
        0,
        1
      ),
    },
    reviewCascadeShadow: {
      // Shadow is deliberately the only enabled value. There is no enforce mode in this config.
      mode: process.env["HOMESERVER_REVIEW_CASCADE"] === "shadow" ? "shadow" : "off",
      gptModel: process.env["HOMESERVER_REVIEW_CASCADE_GPT_MODEL"] ?? DEFAULT_REVIEW_CASCADE_SHADOW.gptModel,
      qwenModel: process.env["HOMESERVER_REVIEW_CASCADE_QWEN_MODEL"] ?? DEFAULT_REVIEW_CASCADE_SHADOW.qwenModel,
      taskTypes: process.env["HOMESERVER_REVIEW_CASCADE_TASK_TYPES"] !== undefined
        ? envList("HOMESERVER_REVIEW_CASCADE_TASK_TYPES")
        : [...DEFAULT_REVIEW_CASCADE_SHADOW.taskTypes],
      maxTokens: Math.max(1, Math.floor(envNum("HOMESERVER_REVIEW_CASCADE_MAX_TOKENS", DEFAULT_REVIEW_CASCADE_SHADOW.maxTokens))),
      timeoutMs: Math.max(1, Math.floor(envNum("HOMESERVER_REVIEW_CASCADE_TIMEOUT_MS", DEFAULT_REVIEW_CASCADE_SHADOW.timeoutMs))),
    },
    tracing: {
      instrumentation: (process.env["HOMESERVER_TRACE_INSTRUMENTATION"] ?? "off") === "on" ? "on" : "off",
      export: (process.env["HOMESERVER_TRACE_EXPORT"] ?? "off") === "on" ? "on" : "off",
      samplingRatePerMille: Math.max(
        0,
        Math.min(1000, Math.floor(envNum("HOMESERVER_TRACE_SAMPLING_PER_MILLE", 1000))),
      ),
      exportUrl: (process.env["HOMESERVER_TRACE_EXPORT_URL"] ?? "").trim(),
      exportTimeoutMs: Math.max(1, Math.floor(envNum("HOMESERVER_TRACE_EXPORT_TIMEOUT_MS", 2_000))),
      release: sanitizeTraceIdentity(process.env["HOMESERVER_TRACE_RELEASE"], "dev"),
      instanceId: sanitizeTraceIdentity(process.env["HOMESERVER_TRACE_INSTANCE_ID"], "unknown"),
    },
    accessLog: (process.env["HOMESERVER_ACCESS_LOG"] ?? "on") === "off" ? "off" : "on",
    ownerRequestLog:
      (process.env["HOMESERVER_OWNER_REQUEST_LOG"] ?? "on") === "off" ? "off" : "on",
    requestLog: (process.env["HOMESERVER_REQUEST_LOG"] ?? "on") === "off" ? "off" : "on",
    energy: loadEnergyConfig(),
    delegateJobs: (process.env["HOMESERVER_DELEGATE_JOBS"] ?? "on") === "off" ? "off" : "on",
    // The upper bound is the longest timer Node can set (about 24 days); a longer one would fire at once.
    delegateJobQueueMaxMs: Math.min(2 ** 31 - 1, Math.max(1_000, Math.floor(envNum("HOMESERVER_DELEGATE_JOB_QUEUE_MAX_MS", 15 * 60_000)))),
    askJobs: (process.env["HOMESERVER_ASK_JOBS"] ?? "on") === "off" ? "off" : "on",
    delegationCostLog:
      (process.env["HOMESERVER_DELEGATION_COST_LOG"] ?? "on") === "off" ? "off" : "on",
    defaultDelegatorModelId: process.env["HOMESERVER_DEFAULT_DELEGATOR_MODEL_ID"] ?? "",
    premiumBaselineModelId: process.env["HOMESERVER_PREMIUM_BASELINE_MODEL_ID"] ?? "claude-fable-5",
    m5MarginalUsdPerMTok: envNum("HOMESERVER_M5_MARGINAL_USD_PER_MTOK", 0),
    m5AmortizedUsdPerMTok: envNum("HOMESERVER_M5_AMORTIZED_USD_PER_MTOK", 0),
    usdToSek: envNum("HOMESERVER_USD_TO_SEK", 10.5),
    accessLogHealthz:
      (process.env["HOMESERVER_ACCESS_LOG_HEALTHZ"] ?? "off") === "on" ? "on" : "off",
    redeemRpm: envNum("HOMESERVER_REDEEM_RPM", 10),
    oauth: loadOAuthConfig(process.env),
    ttsSocket: parseSpeechSocket(process.env["HOMESERVER_TTS_SOCKET"]),
    renderJobs: loadRenderJobsConfig(process.env),
    publicWindowMs: envNum("HOMESERVER_PUBLIC_WINDOW_MS", 600_000),
    feedbackRpm: envNum("HOMESERVER_FEEDBACK_RPM", 5),
    trustedProxies:
      process.env["HOMESERVER_TRUSTED_PROXIES"] !== undefined
        ? envList("HOMESERVER_TRUSTED_PROXIES")
        : ["127.0.0.1", "::1"],
    // Distinguish "unset → default" from "set to empty → disable": an empty env value yields [] so
    // the operator can turn the feature off, while an absent var keeps the known recurrent model.
    recurrentModelIds:
      process.env["HOMESERVER_RECURRENT_MODEL_IDS"] !== undefined
        ? envList("HOMESERVER_RECURRENT_MODEL_IDS")
        : ["qwen3-coder-next-80b"],
    poisonClearCooldownMs: envNum("HOMESERVER_POISON_CLEAR_COOLDOWN_MS", 60_000),
    degeneracyRunThreshold: envNum("HOMESERVER_DEGENERACY_RUN_THRESHOLD", 400),
    whisperUrl: (process.env["HOMESERVER_WHISPER_URL"] ?? "http://127.0.0.1:8092").replace(/\/$/, ""),
    pianissimoUrl: (process.env["HOMESERVER_PIANISSIMO_URL"] ?? "").trim().replace(/\/$/, ""),
    audioCreditsPerSecond: envNum("HOMESERVER_AUDIO_CREDITS_PER_SECOND", 50),
    audioDefaultLanguage: process.env["HOMESERVER_AUDIO_DEFAULT_LANGUAGE"] ?? "auto",
    audioMaxSeconds: envNum("HOMESERVER_AUDIO_MAX_SECONDS", 1800),
    audioMaxBytes: envNum("HOMESERVER_AUDIO_MAX_BYTES", 32 * 1024 * 1024),
    audioReadIdleMs: envNum("HOMESERVER_AUDIO_READ_IDLE_MS", 30_000),
    // Image generation. imageUrl defaults to "" → the surface is INERT until a box sets it.
    imageUrl: (process.env["HOMESERVER_IMAGE_URL"] ?? "").replace(/\/$/, ""),
    imageMaxN: envNum("HOMESERVER_IMAGE_MAX_N", 4),
    imagePromptMaxChars: envNum("HOMESERVER_IMAGE_PROMPT_MAX_CHARS", 2000),
    imageSizes: (() => {
      const list = envList("HOMESERVER_IMAGE_SIZES");
      return list.length > 0 ? list : ["512x512", "768x768", "1024x1024"];
    })(),
    imageDefaultSize: process.env["HOMESERVER_IMAGE_DEFAULT_SIZE"] ?? "1024x1024",
    imageGpuSlots: envNum("HOMESERVER_IMAGE_GPU_SLOTS", 1),
    imageJobTimeoutMs: envNum("HOMESERVER_IMAGE_JOB_TIMEOUT_MS", 300_000),
    imageResultDir: process.env["HOMESERVER_IMAGE_RESULT_DIR"] ?? "./data/image-results",
    imageResultTtlMs: envNum("HOMESERVER_IMAGE_RESULT_TTL_MS", 3_600_000),
    imageCreditsPerImage: {
      fast: envNum("HOMESERVER_IMAGE_CREDITS_PER_IMAGE_FAST", 5_000),
      balanced: envNum("HOMESERVER_IMAGE_CREDITS_PER_IMAGE_BALANCED", 20_000),
      high: envNum("HOMESERVER_IMAGE_CREDITS_PER_IMAGE_HIGH", 60_000),
    },
    imageBackendModels: {
      fast: process.env["HOMESERVER_IMAGE_MODEL_FAST"] ?? "sdxl-turbo",
      balanced: process.env["HOMESERVER_IMAGE_MODEL_BALANCED"] ?? "sd3.5-large-turbo",
      high: process.env["HOMESERVER_IMAGE_MODEL_HIGH"] ?? "flux.1-schnell",
    },
    blindContextRoots,
    blindContextMaxFileBytes: envNum("HOMESERVER_BLIND_CONTEXT_MAX_FILE_BYTES", 262_144),
    blindContextMaxTotalBytes: envNum("HOMESERVER_BLIND_CONTEXT_MAX_TOTAL_BYTES", 1_048_576),
    // code_loop (#116). Default off → the surface is visible to owners but inert until provisioned.
    codeLoop: (process.env["HOMESERVER_CODE_LOOP"] ?? "off") === "on" ? "on" : "off",
    // Isolation-only names deliberately differ from the public settings. systemd reads
    // EnvironmentFile after Environment= and would otherwise let legacy owner-home paths in the
    // migrated secret file override the dedicated service-account runtime paths.
    codeLoopPiBin: process.env["HOMESERVER_CODE_LOOP_RUNTIME_PI_BIN"]
      ?? process.env["HOMESERVER_CODE_LOOP_PI_BIN"]
      ?? "",
    codeLoopNodeModulesDir: process.env["HOMESERVER_CODE_LOOP_RUNTIME_NODE_MODULES_DIR"] ?? "",
    codeLoopApiKey: process.env["HOMESERVER_CODE_LOOP_API_KEY"] ?? "",
    exposureFingerprintKey: process.env["HOMESERVER_EXPOSURE_FINGERPRINT_KEY"] ?? "",
    codeLoopWorkroot: process.env["HOMESERVER_CODE_LOOP_RUNTIME_WORKROOT"]
      ?? process.env["HOMESERVER_CODE_LOOP_WORKROOT"]
      ?? "./data/code-loop-work",
    codeLoopModel: process.env["HOMESERVER_CODE_LOOP_MODEL"] ?? "qwen3-coder-next-80b",
    codeLoopPiAgentDir: process.env["HOMESERVER_CODE_LOOP_RUNTIME_PI_AGENT_DIR"]
      ?? process.env["HOMESERVER_CODE_LOOP_PI_AGENT_DIR"]
      ?? "",
    // "off" only when explicitly set — anything else (incl. unset) is the safe "required".
    codeLoopConfinement: process.env["HOMESERVER_CODE_LOOP_CONFINEMENT"] === "off" ? "off" : "required",
    codeLoopForwardPort: envNum("HOMESERVER_CODE_LOOP_FORWARD_PORT", 18080),
    codeLoopCaps: {
      wallSDefault: envNum("HOMESERVER_CODE_LOOP_WALL_S", 480),
      wallSMax: envNum("HOMESERVER_CODE_LOOP_WALL_S_MAX", 900),
      turnsDefault: envNum("HOMESERVER_CODE_LOOP_TURNS", 24),
      turnsMax: envNum("HOMESERVER_CODE_LOOP_TURNS_MAX", 40),
      tokensDefault: envNum("HOMESERVER_CODE_LOOP_TOKENS", 60_000),
      tokensMax: envNum("HOMESERVER_CODE_LOOP_TOKENS_MAX", 120_000),
    },
  };
  return _config;
}

/** Test/CLI hook to override config (e.g. point at a throwaway DB or a different port). */
export function setConfig(partial: Partial<HomeserverConfig>): HomeserverConfig {
  _config = { ...loadConfig(), ...partial };
  return _config;
}

/** Test hook: clear the cached config so the next loadConfig() rebuilds from the environment. */
export function resetConfig(): void {
  _config = null;
}
