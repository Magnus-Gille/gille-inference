import type { IncomingMessage, ServerResponse } from "node:http";
import type { LogCtx, PrincipalContext } from "./gateway.js";
import { makeError, sendError } from "./errors.js";
import { executionFeedbackOwner, recordExecutionFeedback } from "./execution-feedback.js";
import { parseExecutionFeedback } from "./execution-feedback-contract.js";
import { getDelegationById, recordReviewerUsefulness, type ReviewerUsefulnessRecordSummary } from "./ledger.js";
import {
  REVIEWER_USEFULNESS_ROUTE_SUFFIX,
  parseReviewerUsefulnessWriteBody,
  reviewerUsefulnessRecordingCapabilityForPrincipal,
  type ReviewLaneReviewerUsefulness,
  type ReviewerUsefulnessPrincipal,
} from "./review-bounded.js";

export interface LedgerFeedbackRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  method: string;
  principal: PrincipalContext;
  lctx: LogCtx;
  sendJson: (res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>) => void;
  readBody: (req: IncomingMessage, maxBytes?: number, idleMs?: number) => Promise<string>;
  isBodyTooLargeError: (err: unknown) => boolean;
  hasJsonContentType: (req: IncomingMessage) => boolean;
  decodePathSegmentOrSend: (raw: string, res: ServerResponse, lctx: LogCtx) => string | null;
  projectLedgerRowForRead: (principal: PrincipalContext, row: NonNullable<ReturnType<typeof getDelegationById>>) => unknown;
  reviewerUsefulnessPrincipal: (principal: PrincipalContext | null) => ReviewerUsefulnessPrincipal | null;
  reviewerUsefulnessRouteDeniedMessage: (principal: PrincipalContext | null) => string;
  reviewerUsefulnessWriteResponse: (args: {
    ledgerId: string;
    taskType: string;
    usefulness: ReviewLaneReviewerUsefulness;
    reviewerIdentity: string;
    reviewerUsefulnessTs: string;
    notes: string | null;
    writeState: "recorded" | "unchanged";
  }) => unknown;
  reviewerUsefulnessConflictMessage: (args: {
    existing: ReviewerUsefulnessRecordSummary;
    attempted: ReviewerUsefulnessRecordSummary;
  }) => string;
  reviewerUsefulnessConflictResponse: (message: string, conflict: unknown) => unknown;
  reviewerUsefulnessConflictApiShape: (
    conflict: Extract<ReturnType<typeof recordReviewerUsefulness>, { kind: "conflict" }>["conflict"],
  ) => unknown;
}

/**
 * Handles `GET /ledger/:id`, `PUT /execution-feedback/:handle`, and
 * `PUT /ledger/:id/reviewer-usefulness`. Returns `true` if matched and handled.
 */
export async function tryHandleLedgerFeedbackRoute(ctx: LedgerFeedbackRouteContext): Promise<boolean> {
  const { req, res, path, method, principal, lctx } = ctx;

  if (path.startsWith("/ledger/") && method === "GET") {
    // #227: id-addressable read — the join target for a `ledgerId` returned by POST /delegate.
    lctx.route = "/ledger/:id";
    if (!principal.isAdmin && !principal.isMonitor) {
      lctx.status = 403;
      lctx.outcome = "forbidden";
      lctx.errorClass = "route_not_allowed";
      sendError(
        res,
        makeError("route_not_allowed", {
          param: null,
          message: "The ledger requires an owner/admin or monitor key.",
        }),
      );
      return true;
    }
    const id = ctx.decodePathSegmentOrSend(path.slice("/ledger/".length), res, lctx);
    if (id === null) return true;
    const row = getDelegationById(id);
    if (!row) {
      lctx.status = 404;
      lctx.outcome = "not_found";
      lctx.errorClass = "not_found";
      sendError(res, makeError("not_found"));
      return true;
    }
    ctx.sendJson(res, 200, ctx.projectLedgerRowForRead(principal, row));
    lctx.status = 200;
    lctx.outcome = "ok";
    lctx.admission = "n/a";
    return true;
  }

  if (method === "PUT" && path.startsWith("/execution-feedback/")) {
    lctx.route = "/execution-feedback/:handle";
    lctx.admission = "n/a";
    const owner = executionFeedbackOwner(principal);
    if (!owner) {
      lctx.status = 403;
      lctx.outcome = "forbidden";
      lctx.errorClass = "route_not_allowed";
      sendError(res, makeError("route_not_allowed", { message: "Execution feedback requires a minted owner agent or admin key." }));
      return true;
    }
    const handle = path.slice("/execution-feedback/".length);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(handle)) {
      lctx.status = 404;
      lctx.outcome = "not_found";
      sendError(res, makeError("not_found"));
      return true;
    }
    let body: unknown;
    try {
      if (!ctx.hasJsonContentType(req)) throw new Error("invalid content type");
      body = JSON.parse(await ctx.readBody(req, 1024));
    } catch (err) {
      const tooLarge = ctx.isBodyTooLargeError(err);
      lctx.status = tooLarge ? 413 : 400;
      lctx.outcome = "bad_request";
      lctx.errorClass = tooLarge ? "payload_too_large" : "invalid_request_error";
      sendError(res, makeError(tooLarge ? "payload_too_large" : "invalid_request_error", { message: "Invalid execution feedback request." }));
      return true;
    }
    const parsed = parseExecutionFeedback(body);
    if (!parsed.ok) {
      lctx.status = 400;
      lctx.outcome = "bad_request";
      lctx.errorClass = "invalid_request_error";
      sendError(res, makeError("invalid_request_error", { message: "Invalid execution feedback request." }));
      return true;
    }
    const result = recordExecutionFeedback({ handle, owner, usefulness: parsed.value });
    lctx.status = result.kind === "recorded" ? 201 : result.kind === "unchanged" ? 200
      : result.kind === "not_found" ? 404 : result.kind === "invalid" ? 400 : 409;
    lctx.outcome = result.kind;
    ctx.sendJson(res, lctx.status, result);
    return true;
  }

  if (method === "PUT" && path.startsWith("/ledger/") && path.endsWith(REVIEWER_USEFULNESS_ROUTE_SUFFIX)) {
    lctx.route = "/ledger/:id/reviewer-usefulness";
    lctx.admission = "n/a";
    const reviewerWriteCapability = reviewerUsefulnessRecordingCapabilityForPrincipal(
      ctx.reviewerUsefulnessPrincipal(principal),
    );
    if (!reviewerWriteCapability.available) {
      lctx.status = 403;
      lctx.outcome = "forbidden";
      lctx.errorClass = "route_not_allowed";
      sendError(
        res,
        makeError("route_not_allowed", {
          param: null,
          message: ctx.reviewerUsefulnessRouteDeniedMessage(principal),
        }),
      );
      return true;
    }
    const rawId = path.slice("/ledger/".length, -REVIEWER_USEFULNESS_ROUTE_SUFFIX.length);
    if (rawId.length === 0 || rawId.includes("/")) {
      lctx.status = 404;
      lctx.outcome = "not_found";
      lctx.errorClass = "not_found";
      sendError(res, makeError("not_found", { message: "Unknown route or resource." }));
      return true;
    }
    const ledgerId = ctx.decodePathSegmentOrSend(rawId, res, lctx);
    if (ledgerId === null) return true;
    if (!ctx.hasJsonContentType(req)) {
      lctx.status = 400;
      lctx.outcome = "bad_request";
      lctx.errorClass = "invalid_request_error";
      sendError(
        res,
        makeError("invalid_request_error", {
          param: "content-type",
          message: "Reviewer usefulness recording requires Content-Type: application/json.",
        }),
      );
      return true;
    }
    let rawBody: string;
    try {
      rawBody = await ctx.readBody(req, 4 * 1024);
    } catch (err) {
      const tooLarge = ctx.isBodyTooLargeError(err);
      lctx.status = tooLarge ? 413 : 400;
      lctx.outcome = "bad_request";
      lctx.errorClass = tooLarge ? "payload_too_large" : "invalid_request_error";
      sendError(res, makeError(tooLarge ? "payload_too_large" : "invalid_request_error"));
      return true;
    }
    const parsedBody = parseReviewerUsefulnessWriteBody(rawBody);
    if (!parsedBody.ok) {
      lctx.status = 400;
      lctx.outcome = "bad_request";
      lctx.errorClass = "invalid_request_error";
      sendError(res, makeError("invalid_request_error", { param: parsedBody.param, message: parsedBody.message }));
      return true;
    }
    const reviewerIdentity = principal.logicalAlias.trim();
    if (reviewerIdentity === "") {
      lctx.status = 403;
      lctx.outcome = "forbidden";
      lctx.errorClass = "route_not_allowed";
      sendError(
        res,
        makeError("route_not_allowed", {
          message: "Reviewer usefulness recording requires a non-empty authenticated logical alias.",
        }),
      );
      return true;
    }
    const { usefulness, notes } = parsedBody.value;
    const result = recordReviewerUsefulness({
      ledgerId,
      usefulness,
      notes,
      judgedBy: reviewerIdentity,
    });
    switch (result.kind) {
      case "not_found":
        lctx.status = 404;
        lctx.outcome = "not_found";
        lctx.errorClass = "not_found";
        sendError(res, makeError("not_found"));
        return true;
      case "recorded":
      case "unchanged":
        ctx.sendJson(res, result.kind === "recorded" ? 201 : 200, ctx.reviewerUsefulnessWriteResponse({
          ledgerId,
          taskType: result.taskType,
          usefulness,
          reviewerIdentity,
          reviewerUsefulnessTs: result.record.reviewerUsefulnessTs!,
          notes,
          writeState: result.kind,
        }));
        lctx.status = result.kind === "recorded" ? 201 : 200;
        lctx.outcome = "ok";
        return true;
      case "conflict":
        lctx.status = 409;
        lctx.outcome = "conflict";
        lctx.errorClass = "reviewer_usefulness_conflict";
        switch (result.conflict.kind) {
          case "wrong_task_type":
          case "shadow":
          case "superseded":
          case "missing_verifier":
            ctx.sendJson(res, 409, ctx.reviewerUsefulnessConflictResponse(
              "Reviewer usefulness recording is only available for genuinely graded, non-shadow, current review-bounded delegations.",
              ctx.reviewerUsefulnessConflictApiShape(result.conflict),
            ));
            return true;
          case "already_recorded":
            ctx.sendJson(res, 409, ctx.reviewerUsefulnessConflictResponse(
              ctx.reviewerUsefulnessConflictMessage({
                existing: result.conflict.existing,
                attempted: result.conflict.attempted,
              }),
              ctx.reviewerUsefulnessConflictApiShape(result.conflict),
            ));
            return true;
          default: {
            const _never: never = result.conflict;
            throw new Error(`Unhandled reviewer usefulness conflict: ${String(_never)}`);
          }
        }
    }
  }

  return false;
}
