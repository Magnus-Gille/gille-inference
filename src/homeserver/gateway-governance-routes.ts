import type { IncomingMessage, ServerResponse } from "node:http";
import type { HomeserverConfig } from "./config.js";
import type { BoundedJsonBodyResult, LogCtx, PrincipalContext } from "./gateway.js";
import { makeError, sendError } from "./errors.js";
import {
  parseHuginExperimentOutcomeBundle,
  importHuginExperimentOutcome,
} from "./experiment-import.js";
import { ingestExposureReceipt } from "./exposure-receipt-intake.js";
import { exposureReceiptSurfaceSchema } from "./exposure-receipt-schema.js";
import {
  LEARNING_TASK_PREFLIGHT_ENDPOINT,
  LEARNING_TASK_PREFLIGHT_TTL_MS,
  type LearningTaskCapabilityEpoch,
} from "./learning-task-contract.js";
import {
  REVIEW_BOUNDED_CONTRACT_VERSION,
  REVIEW_LANE_CAPABILITY_ENDPOINT,
  REVIEW_LANE_KNOWN_TASK_TYPES,
  reviewLaneCapability,
  reviewerUsefulnessRecordingCapabilityForPrincipal,
  type ReviewerUsefulnessPrincipal,
} from "./review-bounded.js";
import {
  ROSTER_PROPOSAL_PRINCIPAL,
  RosterProposalContractError,
  admitRosterProposal,
  getRosterProposalForPrincipal,
  type RosterAdmissionDependencies,
} from "./roster-proposal.js";
import { loadRoutingTable, resetRoutingTable } from "./routing-table.js";
import {
  lookupTaskExposures,
  parseTaskExposureLookupRequest,
  recordExternalProducerHeartbeat,
} from "./task-exposure.js";
import { ingressTaskType } from "./task-type-identity.js";

export interface GovernanceRouteDeps {
  req: IncomingMessage;
  res: ServerResponse;
  cfg: HomeserverConfig;
  path: string;
  method: string;
  parsedUrl: URL;
  principal: PrincipalContext;
  lctx: LogCtx;
  learningTaskCapabilityEpoch: LearningTaskCapabilityEpoch;
  rosterAdmissionDependencies?: RosterAdmissionDependencies;
  readBody: (req: IncomingMessage) => Promise<string>;
  readBoundedJsonBody: (req: IncomingMessage, maxBytes: number) => Promise<BoundedJsonBodyResult>;
  sendBoundedJsonBodyError: (
    result: Exclude<BoundedJsonBodyResult, { ok: true }>,
    res: ServerResponse,
    lctx: LogCtx,
  ) => void;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  decodePathSegmentOrSend: (raw: string, res: ServerResponse, lctx: LogCtx) => string | null;
  reviewerUsefulnessPrincipal: (principal: PrincipalContext | null) => ReviewerUsefulnessPrincipal | null;
  requireAdmin: () => boolean;
}

/**
 * Handles authenticated governance, capability-preflight, exposure, experiment-import,
 * and routing-table reload routes extracted from `src/homeserver/gateway.ts` (INFER-712 stage 3):
 *   - POST /v1/roster-proposals
 *   - GET  /v1/roster-proposals/:proposalId
 *   - GET  /v1/capabilities/learning-task
 *   - GET  /v1/capabilities/review-lane
 *   - POST /admin/task-exposures/lookup
 *   - POST /admin/exposure-receipts
 *   - POST /admin/exposure-receipts/heartbeat
 *   - POST /admin/experiments/import
 *   - POST /admin/routing-table/reload
 *
 * Returns `true` if a route matched and was handled; `false` otherwise.
 */
export async function tryHandleGovernanceRoute(deps: GovernanceRouteDeps): Promise<boolean> {
  const {
    req,
    res,
    cfg,
    path,
    method,
    parsedUrl,
    principal,
    lctx,
    learningTaskCapabilityEpoch,
    rosterAdmissionDependencies,
    readBody,
    readBoundedJsonBody,
    sendBoundedJsonBodyError,
    sendJson,
    decodePathSegmentOrSend,
    reviewerUsefulnessPrincipal,
    requireAdmin,
  } = deps;

  // W5: authenticated Hugin proposal admission only. This surface persists a
  // zero-mutation armed-canary record; it cannot apply, re-arm, widen, list,
  // route, load, unload, download, restart, or alter configuration.
  if (path === "/v1/roster-proposals" && method === "POST") {
    if (
      principal.logicalAlias !== ROSTER_PROPOSAL_PRINCIPAL
      || principal.tier !== "owner"
      || principal.keyHash === null
    ) {
      lctx.status = 403;
      lctx.outcome = "forbidden";
      lctx.errorClass = "route_not_allowed";
      sendError(
        res,
        makeError("route_not_allowed", {
          param: null,
          message: "Roster proposal admission requires the authenticated Hugin service principal.",
        }),
      );
      return true;
    }
    let body: unknown;
    try {
      body = JSON.parse(await readBody(req)) as unknown;
    } catch {
      lctx.status = 400;
      lctx.outcome = "bad_request";
      lctx.errorClass = "invalid_request_error";
      sendError(
        res,
        makeError("invalid_request_error", {
          param: null,
          message: "Roster proposal body must be valid JSON.",
        }),
      );
      return true;
    }
    try {
      const result = await admitRosterProposal(body, principal.logicalAlias, {
        credentialBindingDigest: `sha256:${principal.keyHash}`,
        dependencies: rosterAdmissionDependencies,
      });
      if (result.kind === "conflict") {
        lctx.status = 409;
        lctx.outcome = "conflict";
        lctx.errorClass = "idempotency_conflict";
        sendError(
          res,
          makeError("invalid_request_error", {
            param: "idempotency_key",
            message: "Roster proposal identity is already bound to different content.",
          }),
        );
        return true;
      }
      const status = result.kind === "armed"
        ? 201
        : result.kind === "rejected"
          ? 422
          : 200;
      sendJson(res, status, result.record);
      lctx.status = status;
      lctx.outcome = result.record.state;
      lctx.admission = result.record.state;
      return true;
    } catch (err) {
      if (err instanceof RosterProposalContractError) {
        lctx.status = 400;
        lctx.outcome = "bad_request";
        lctx.errorClass = "invalid_request_error";
        sendError(
          res,
          makeError("invalid_request_error", {
            param: null,
            message: err.message,
          }),
        );
        return true;
      }
      throw err;
    }
  }
  if (path.startsWith("/v1/roster-proposals/") && method === "GET") {
    lctx.route = "/v1/roster-proposals/:proposalId";
    const proposalId = decodePathSegmentOrSend(
      path.slice("/v1/roster-proposals/".length),
      res,
      lctx,
    );
    if (proposalId === null) return true;
    const record = getRosterProposalForPrincipal(
      principal.logicalAlias,
      proposalId,
    );
    if (!record) {
      lctx.status = 404;
      lctx.outcome = "not_found";
      lctx.errorClass = "not_found";
      sendError(
        res,
        makeError("not_found", {
          message: "No roster proposal exists for this authenticated principal.",
        }),
      );
      return true;
    }
    sendJson(res, 200, record);
    lctx.status = 200;
    lctx.outcome = "ok";
    lctx.admission = "n/a";
    return true;
  }

  // Authenticated, content-blind LearningTaskContract negotiation.
  if (path === LEARNING_TASK_PREFLIGHT_ENDPOINT && method === "GET") {
    res.setHeader("cache-control", `private, max-age=${LEARNING_TASK_PREFLIGHT_TTL_MS / 1_000}`);
    sendJson(res, 200, learningTaskCapabilityEpoch.advertise());
    lctx.status = 200;
    lctx.outcome = "ok";
    lctx.admission = "n/a";
    return true;
  }

  // #74: content-blind, no-I/O preflight for review lanes.
  if (path === REVIEW_LANE_CAPABILITY_ENDPOINT && method === "GET") {
    const requestedTaskType = ingressTaskType(parsedUrl.searchParams.get("taskType") ?? "");
    const lanes: Record<string, ReturnType<typeof reviewLaneCapability>> = {};
    for (const t of REVIEW_LANE_KNOWN_TASK_TYPES) lanes[t] = reviewLaneCapability(t, cfg.delegatePolicy.promotedAdvisoryTaskTypes);
    if (requestedTaskType && !(requestedTaskType in lanes)) {
      lanes[requestedTaskType] = reviewLaneCapability(requestedTaskType, cfg.delegatePolicy.promotedAdvisoryTaskTypes);
    }
    res.setHeader("cache-control", "private, max-age=60");
    sendJson(res, 200, {
      endpoint: REVIEW_LANE_CAPABILITY_ENDPOINT,
      contract_version: REVIEW_BOUNDED_CONTRACT_VERSION,
      generated_at: new Date().toISOString(),
      reviewerUsefulnessRecording: reviewerUsefulnessRecordingCapabilityForPrincipal(
        reviewerUsefulnessPrincipal(principal)
      ),
      lanes,
    });
    lctx.status = 200;
    lctx.outcome = "ok";
    lctx.admission = "n/a";
    return true;
  }

  // ─── Owner-only, content-blind task exposure lookup (#257) ───
  if (path === "/admin/task-exposures/lookup" && method === "POST") {
    lctx.admission = "n/a";
    if (!principal.isAdmin || principal.tier !== "owner" || principal.keyHash === null) {
      lctx.status = 403;
      lctx.outcome = "forbidden";
      lctx.errorClass = "route_not_allowed";
      sendError(
        res,
        makeError("route_not_allowed", {
          message: "This endpoint requires a minted owner-admin key.",
        })
      );
      return true;
    }
    const body = await readBoundedJsonBody(req, 32 * 1024);
    if (!body.ok) {
      sendBoundedJsonBodyError(body, res, lctx);
      return true;
    }
    const parsed = parseTaskExposureLookupRequest(body.value);
    if (!parsed.ok) {
      lctx.status = 400;
      lctx.outcome = "bad_request";
      lctx.errorClass = "invalid_request_error";
      sendError(
        res,
        makeError("invalid_request_error", { param: parsed.param, message: parsed.message })
      );
      return true;
    }
    res.setHeader("cache-control", "no-store");
    sendJson(res, 200, lookupTaskExposures(parsed.value));
    lctx.status = 200;
    lctx.outcome = "ok";
    return true;
  }

  // ─── External-surface exposure-receipt intake (#10) ───
  if (path === "/admin/exposure-receipts" && method === "POST") {
    lctx.admission = "n/a";
    if (!principal.isAdmin || principal.tier !== "owner" || principal.keyHash === null) {
      lctx.status = 403;
      lctx.outcome = "forbidden";
      lctx.errorClass = "route_not_allowed";
      sendError(res, makeError("route_not_allowed", { message: "This endpoint requires a minted owner-admin key." }));
      return true;
    }
    const body = await readBoundedJsonBody(req, 16 * 1024);
    if (!body.ok) {
      sendBoundedJsonBodyError(body, res, lctx);
      return true;
    }
    const result = ingestExposureReceipt(body.value, principal.alias);
    res.setHeader("cache-control", "no-store");
    if (result.status === "rejected") {
      sendJson(res, 400, result);
      lctx.status = 400;
      lctx.outcome = "bad_request";
      lctx.errorClass = `exposure_receipt_${result.reason}`;
      return true;
    }
    sendJson(res, 200, result);
    lctx.status = 200;
    lctx.outcome = "ok";
    return true;
  }

  // ─── External-surface producer heartbeat (#10) ───
  if (path === "/admin/exposure-receipts/heartbeat" && method === "POST") {
    lctx.admission = "n/a";
    if (!principal.isAdmin || principal.tier !== "owner" || principal.keyHash === null) {
      lctx.status = 403;
      lctx.outcome = "forbidden";
      lctx.errorClass = "route_not_allowed";
      sendError(res, makeError("route_not_allowed", { message: "This endpoint requires a minted owner-admin key." }));
      return true;
    }
    const body = await readBoundedJsonBody(req, 4 * 1024);
    if (!body.ok) {
      sendBoundedJsonBodyError(body, res, lctx);
      return true;
    }
    const surfaceParsed = exposureReceiptSurfaceSchema.safeParse(
      body.value !== null && typeof body.value === "object"
        ? (body.value as Record<string, unknown>)["surface"]
        : undefined
    );
    if (!surfaceParsed.success) {
      lctx.status = 400;
      lctx.outcome = "bad_request";
      lctx.errorClass = "invalid_request_error";
      sendError(
        res,
        makeError("invalid_request_error", {
          param: "surface",
          message: "surface must be one of codex_app, codex_cli, pi.",
        })
      );
      return true;
    }
    recordExternalProducerHeartbeat({ surface: surfaceParsed.data, principalAlias: principal.alias });
    res.setHeader("cache-control", "no-store");
    sendJson(res, 200, { status: "ok", surface: surfaceParsed.data, subscriptionAlias: principal.alias });
    lctx.status = 200;
    lctx.outcome = "ok";
    return true;
  }

  // ─── Hugin experiment-outcome import (#8) ───
  if (path === "/admin/experiments/import" && method === "POST") {
    lctx.admission = "n/a";
    if (!requireAdmin()) return true;
    const body = await readBoundedJsonBody(req, 1 * 1024 * 1024);
    if (!body.ok) {
      sendBoundedJsonBodyError(body, res, lctx);
      return true;
    }
    const parsed = parseHuginExperimentOutcomeBundle(body.value);
    if (!parsed.ok) {
      lctx.status = 400;
      lctx.outcome = "bad_request";
      lctx.errorClass = "invalid_request_error";
      sendError(
        res,
        makeError("invalid_request_error", { param: parsed.param, message: parsed.message })
      );
      return true;
    }
    const result = importHuginExperimentOutcome(parsed.value);
    res.setHeader("cache-control", "no-store");
    sendJson(res, 200, result);
    lctx.status = 200;
    lctx.outcome = "ok";
    return true;
  }

  // ─── Reviewed routing-table reload (#7) ───
  if (path === "/admin/routing-table/reload" && method === "POST") {
    lctx.admission = "n/a";
    if (!requireAdmin()) return true;
    resetRoutingTable();
    try {
      const reloaded = loadRoutingTable();
      sendJson(res, 200, {
        reloaded: true,
        routableTaskTypes: Object.keys(reloaded.routing).length,
        escalateToFrontier: reloaded.escalateToFrontier.length,
      });
      lctx.status = 200;
      lctx.outcome = "ok";
    } catch (err) {
      sendError(
        res,
        makeError("internal_error", {
          message: `routing-table reload failed: ${err instanceof Error ? err.message : String(err)}`,
        })
      );
      lctx.status = 500;
      lctx.outcome = "error";
      lctx.errorClass = "internal_error";
    }
    return true;
  }

  return false;
}
