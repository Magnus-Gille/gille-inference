import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import type { HomeserverConfig } from "./config.js";
import { lookupKey, type KeyScope, type Tier } from "./keystore.js";
import { isOAuthAccessToken, resolveAccessToken } from "./oauth.js";
import type { QuotaLimits } from "./quota.js";

// ─── Principal resolution ──────────────────────────────────────────────────────────

export interface PrincipalContext {
  /** Concrete credential alias; rotates with the key. */
  alias: string;
  /** Stable owner identity shared by a key-rotation family. */
  logicalAlias: string;
  tier: Tier;
  scope: KeyScope;
  isAdmin: boolean;
  /** Read-only monitoring principal — limited to GET /healthz, /ledger, /metrics, /models*. */
  isMonitor?: boolean;
  modelAllowList: string[];
  systemOneModelAllowList: string[];
  embeddingModelAllowList: string[];
  limits: QuotaLimits;
  maxParallel: number;
  /**
   * sha256(token) for a minted store key — the handle credit accounting keys on. null for
   * legacy static keys (which have no per-key credit row).
   */
  keyHash: string | null;
  /** Lifetime credit cap snapshot (0 = unlimited). null when there is no credit row. */
  creditLimit: number;
  creditsUsed: number;
  /**
   * INFER-518: set when the credential is an OAuth access token. The principal then mirrors the
   * grant's backing key, and the gateway accepts it on POST /mcp only.
   */
  oauthGrantId?: string;
  /** INFER-525: re-resolve the exact presented credential (see McpPrincipal.revalidate). */
  revalidate?: () => { scope: KeyScope; keyHash: string | null } | null;
}

function keyMatches(provided: string, keys: string[]): boolean {
  if (keys.length === 0) return false;
  const ph = createHash("sha256").update(provided).digest();
  return keys.some((k) => timingSafeEqual(ph, createHash("sha256").update(k).digest()));
}

export function bearerToken(req: IncomingMessage): string | null {
  const header = req.headers["authorization"] ?? "";
  const m = /^Bearer\s+(.+)$/i.exec(Array.isArray(header) ? header[0] ?? "" : header);
  return m ? m[1]!.trim() : null;
}

/**
 * Resolve a request to a principal. The keystore is the primary path; the legacy static
 * keys are a fallback so existing deployments keep working. Returns null on no/invalid key.
 */
export function resolvePrincipal(
  req: IncomingMessage,
  cfg: HomeserverConfig
): PrincipalContext | null {
  const token = bearerToken(req);
  if (!token) return null;

  // (0) INFER-518 OAuth access token: resolves to its grant's backing key, never to a static key.
  if (isOAuthAccessToken(token)) {
    if (cfg.oauth.enabled !== "on") return null;
    const resolved = resolveAccessToken(token);
    if (!resolved) return null;
    const key = resolved.key;
    return {
      alias: key.alias,
      logicalAlias: key.logicalAlias ?? key.alias,
      tier: key.tier,
      scope: key.scope,
      isAdmin: false,
      isMonitor: false,
      modelAllowList: key.modelAllowList,
      systemOneModelAllowList: key.systemOneModelAllowList,
      embeddingModelAllowList: key.embeddingModelAllowList,
      limits: { rpm: key.rpm, tpm: key.tpm, dailyTokenBudget: key.dailyTokenBudget },
      maxParallel: key.maxParallel,
      keyHash: key.keyHash,
      creditLimit: key.creditLimit,
      creditsUsed: key.creditsUsed,
      oauthGrantId: resolved.grantId,
      revalidate: () => {
        const again = cfg.oauth.enabled === "on" ? resolveAccessToken(token, new Date(), { touch: false }) : null;
        return again === null || again.grantId !== resolved.grantId ? null : { scope: again.key.scope, keyHash: again.key.keyHash };
      },
    };
  }

  // (1) keystore
  const rec = lookupKey(token);
  if (rec) {
    return {
      alias: rec.alias,
      logicalAlias: rec.logicalAlias ?? rec.alias,
      tier: rec.tier,
      scope: rec.scope,
      isAdmin: rec.scope === "admin",
      isMonitor: rec.scope === "monitor",
      modelAllowList: rec.modelAllowList,
      systemOneModelAllowList: rec.systemOneModelAllowList,
      embeddingModelAllowList: rec.embeddingModelAllowList,
      limits: { rpm: rec.rpm, tpm: rec.tpm, dailyTokenBudget: rec.dailyTokenBudget },
      maxParallel: rec.maxParallel,
      keyHash: rec.keyHash,
      creditLimit: rec.creditLimit,
      creditsUsed: rec.creditsUsed,
      revalidate: () => {
        const again = lookupKey(token);
        return again === null ? null : { scope: again.scope, keyHash: again.keyHash };
      },
    };
  }

  // Static keys. Evaluate every list first, then refuse if the token matches ANY list that the
  // kill switch has disabled: a value configured in two lists must not fall through to the
  // still-enabled one (INFER-152). Each match is computed unconditionally so timing does not
  // depend on the switch.
  const matchAdmin = keyMatches(token, cfg.adminApiKeys);
  const matchUser = keyMatches(token, cfg.apiKeys);
  const matchMonitor = keyMatches(token, cfg.monitorApiKeys);
  const sw = cfg.disableStaticKeys;
  if ((matchAdmin && sw.admin) || (matchUser && sw.user) || (matchMonitor && sw.monitor)) {
    return null;
  }

  // (2) legacy admin static key
  if (matchAdmin) {
    return {
      alias: "static:admin",
      logicalAlias: "static:admin",
      tier: "owner",
      scope: "admin",
      isAdmin: true,
      modelAllowList: [],
      systemOneModelAllowList: [],
      embeddingModelAllowList: [],
      limits: keyLimits(cfg),
      maxParallel: cfg.keyDefaults.maxParallel,
      keyHash: null,
      creditLimit: 0,
      creditsUsed: 0,
    };
  }

  // (3) legacy user static key
  if (matchUser) {
    return {
      alias: "static:user",
      logicalAlias: "static:user",
      tier: "guest",
      scope: "inference",
      isAdmin: false,
      modelAllowList: [],
      systemOneModelAllowList: [],
      embeddingModelAllowList: [],
      limits: keyLimits(cfg),
      maxParallel: cfg.keyDefaults.maxParallel,
      keyHash: null,
      creditLimit: 0,
      creditsUsed: 0,
    };
  }

  // (4) legacy monitor static key — a read-only monitoring scope (e.g. Heimdall's dashboard).
  // isAdmin stays false (admin gating is unaffected); the request handler restricts this
  // principal to GET /healthz, /ledger, /metrics and 403s everything else.
  if (matchMonitor) {
    return {
      alias: "static:monitor",
      logicalAlias: "static:monitor",
      tier: "guest",
      scope: "inference",
      isAdmin: false,
      isMonitor: true,
      modelAllowList: [],
      systemOneModelAllowList: [],
      embeddingModelAllowList: [],
      limits: keyLimits(cfg),
      maxParallel: cfg.keyDefaults.maxParallel,
      keyHash: null,
      creditLimit: 0,
      creditsUsed: 0,
    };
  }

  return null;
}

export function keyLimits(cfg: HomeserverConfig): QuotaLimits {
  return {
    rpm: cfg.keyDefaults.rpm,
    tpm: cfg.keyDefaults.tpm,
    dailyTokenBudget: cfg.keyDefaults.dailyTokenBudget,
  };
}

/** A project slug: the `X-M5-Client` header and the MCP `project` argument (INFER-805). */
export const OWNER_CLIENT_HEADER_RE = /^[A-Za-z0-9._:@/-]{1,64}$/;
const OWNER_USER_AGENT_TOKEN_RE = /^[A-Za-z0-9._/-]{1,48}$/;

/**
 * INFER-663: bounded, owner-only client label for `GET /admin/admission` so tools/sessions sharing
 * an owner key (e.g. `gateway-owner-r6`) are distinguishable. Guest traffic always returns `null`.
 */
export function extractOwnerClientLabel(headers: IncomingHttpHeaders, tier: string): string | null {
  if (tier !== "owner") return null;
  const rawClient = headers["x-m5-client"];
  const clientVal = Array.isArray(rawClient) ? rawClient[0] : rawClient;
  if (typeof clientVal === "string") {
    const trimmed = clientVal.trim();
    if (OWNER_CLIENT_HEADER_RE.test(trimmed)) return trimmed;
  }
  const rawUa = headers["user-agent"];
  const uaVal = Array.isArray(rawUa) ? rawUa[0] : rawUa;
  if (typeof uaVal === "string") {
    const firstToken = uaVal.trim().split(/\s+/)[0] ?? "";
    if (OWNER_USER_AGENT_TOKEN_RE.test(firstToken)) return firstToken;
  }
  return null;
}
