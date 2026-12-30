/**
 * Canonical content-blind predicate for one M5 compute request.
 *
 * The gateway writes a transport row for every HTTP/MCP request, but an MCP ask also writes one
 * `/mcp/ask` inference row.  Usage consumers must apply this predicate so the transport envelope
 * is not counted as a second model call.  Keep the route allow-list closed: a new route is not a
 * compute metric until it is deliberately added here.
 */

/**
 * Filter epoch for M5 compute utilization.
 *
 * Historical rows/panels produced before this epoch used inconsistent route-only filters and are
 * not directly comparable: they could include `/mcp` transport rows, non-M5 rows, or attempts
 * rejected before admission.  Consumers should show the epoch when comparing a time series.
 */
export const COMPUTE_REQUEST_FILTER_EPOCH = "m5-admitted-compute-v2" as const;

/** Actual inference rows, including MCP `ask` and async image-worker completion rows. */
export const M5_COMPUTE_ROUTES = [
  "/v1/chat/completions",
  "/v1/audio/transcriptions",
  "/v1/images/generations",
  "image",
  "/delegate",
  "/mcp/ask",
] as const;

// `code_loop` turns use the gateway's chat route through the caged relay; they do not create a
// second code-loop transport row that should be counted separately.

export type M5ComputeRoute = (typeof M5_COMPUTE_ROUTES)[number];

/** Minimal request-log shape needed by the predicate; no identity or content fields. */
export interface ComputeRequestFields {
  node: string | null | undefined;
  route: string | null | undefined;
  model: string | null | undefined;
  admission: string | null | undefined;
}

/**
 * True only for an admitted inference row executed on M5.
 *
 * `model = "none"` is the canonical non-inference/transport sentinel.  The route allow-list
 * independently excludes `/mcp` transport and discovery/monitoring routes.
 */
export function isAdmittedM5ComputeRequest(row: ComputeRequestFields): boolean {
  return row.node === "m5"
    && row.admission === "admitted"
    && typeof row.model === "string"
    && row.model !== "none"
    && typeof row.route === "string"
    && (M5_COMPUTE_ROUTES as readonly string[]).includes(row.route);
}

const ROUTES_SQL = M5_COMPUTE_ROUTES.map((route) => `'${route}'`).join(",");

/** SQL equivalent of {@link isAdmittedM5ComputeRequest}, for all usage rollups. */
export const COMPUTE_REQUEST_FILTER_SQL = [
  "node = 'm5'",
  "admission = 'admitted'",
  "model IS NOT NULL",
  "model <> 'none'",
  `route IN (${ROUTES_SQL})`,
].join("\n  AND ");

/** Closed workload-surface enum for content-blind M5 usage rollups (INFER-761). */
export const M5_WORKLOAD_SURFACES = [
  "direct_api",
  "mcp",
  "delegate",
  "harness",
] as const;

export type M5WorkloadSurface = (typeof M5_WORKLOAD_SURFACES)[number];

/** Closed allow-list of lower-case owner client-label prefixes that identify a coding harness. */
const HARNESS_CLIENT_PREFIXES = [
  "harness:",
  "code-loop",
  "code_loop",
  "opencode",
  "pi",
  "mistral-vibe",
  "vibe",
  "qwen-code",
  "aider",
  "codex",
  "claude-code",
] as const;

function matchesHarnessLabel(value: string | null | undefined): boolean {
  if (typeof value !== "string") return false;
  const firstToken = value.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  if (firstToken.length === 0) return false;
  return HARNESS_CLIENT_PREFIXES.some(
    (prefix) =>
      firstToken === prefix
      || firstToken.startsWith(`${prefix}/`)
      || firstToken.startsWith(`${prefix}-`)
      || firstToken.startsWith(`${prefix}:`)
      || (prefix.endsWith(":") && firstToken.startsWith(prefix)),
  );
}

/**
 * Classify one M5 compute request into a closed, content-blind workload surface (INFER-761).
 *
 * - `/mcp/ask` → `"mcp"` (direct MCP inference, including `m5 ask` CLI).
 * - `/delegate` → `"delegate"` (gateway-orchestrated delegation).
 * - `/v1/chat/completions` from an owner harness client label (`X-M5-Client` / `User-Agent`) or a
 *   gateway-owned harness service key (`gille-evals-*` excluding `gille-evals-models-*`, or
 *   `code-loop-*`) → `"harness"`.
 * - All other admitted compute routes → `"direct_api"`.
 */
export function classifyWorkloadSurface(input: {
  route: string;
  clientLabel?: string | null;
  userAgent?: string | null;
  principalAlias?: string | null;
  tier?: string | null;
}): M5WorkloadSurface {
  if (input.route === "/mcp/ask") return "mcp";
  if (input.route === "/delegate") return "delegate";
  if (input.route === "/v1/chat/completions") {
    if (
      input.tier === "owner"
      && (matchesHarnessLabel(input.clientLabel) || matchesHarnessLabel(input.userAgent))
    ) {
      return "harness";
    }
    if (typeof input.principalAlias === "string") {
      const lowerAlias = input.principalAlias.trim().toLowerCase();
      if (
        (lowerAlias.startsWith("gille-evals-") && !lowerAlias.startsWith("gille-evals-models-"))
        || lowerAlias.startsWith("code-loop-")
      ) {
        return "harness";
      }
    }
  }
  return "direct_api";
}
