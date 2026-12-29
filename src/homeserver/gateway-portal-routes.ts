import type { IncomingMessage, ServerResponse } from "node:http";
import type { HomeserverConfig } from "./config.js";
import type { LogCtx, PrincipalContext } from "./gateway.js";
import { makeError, sendError } from "./errors.js";
import { recordFeedback } from "./feedback.js";
import { InviteInvalidError, redeemInvite } from "./keystore.js";
import { recordRateLimited } from "./metrics.js";
import { modelEvalsPayload } from "./model-evals-portal.js";
import { checkRateWindow } from "./quota.js";
import { cachedRequestLogTotals } from "./request-log.js";

export interface PublicPortalRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  method: string;
  cfg: HomeserverConfig;
  principal: PrincipalContext | null;
  lctx: LogCtx;
  throttlePublic: () => boolean;
  sendJson: (res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>) => void;
  sendHtml: (res: ServerResponse, status: number, html: string) => void;
  sendJs: (res: ServerResponse, status: number, js: string) => void;
  sendPinnedHtml: (res: ServerResponse, file: "voice.html" | "host.html") => void;
  portalHtml: (embeddingMediaEnabled?: boolean) => string;
  portalEmbeddingMediaReady: (cfg: HomeserverConfig) => Promise<boolean>;
  hsMjs: () => string;
  readBody: (req: IncomingMessage, maxBytes?: number, idleMs?: number) => Promise<string>;
  isBodyTooLargeError: (err: unknown) => boolean;
  clientIp: (req: IncomingMessage, trustedProxies: string[]) => string;
}

/**
 * Handles the public, unauthenticated portal, voice, host, feedback, and `hs` CLI routes.
 * Returns `true` if a route matched and was handled.
 */
export async function tryHandlePublicPortalRoute(ctx: PublicPortalRouteContext): Promise<boolean> {
  const { req, res, path, method, cfg, principal, lctx } = ctx;

  if ((path === "/portal" || path === "/") && method === "GET") {
    lctx.route = "/portal";
    if (!ctx.throttlePublic()) return true;
    ctx.sendHtml(res, 200, ctx.portalHtml(await ctx.portalEmbeddingMediaReady(cfg)));
    lctx.status = 200;
    lctx.outcome = "ok";
    lctx.admission = "n/a";
    return true;
  }
  if (path === "/portal/model-evals.json" && method === "GET") {
    // Public, content-blind feed for the portal's "New model evaluations" section.
    lctx.route = "/portal/model-evals.json";
    lctx.admission = "n/a";
    if (!ctx.throttlePublic()) return true;
    let payload: ReturnType<typeof modelEvalsPayload>;
    try {
      payload = modelEvalsPayload();
    } catch {
      payload = { generatedAt: new Date().toISOString(), count: 0, models: [] };
    }
    res.setHeader("cache-control", "public, max-age=300");
    ctx.sendJson(res, 200, payload);
    lctx.status = 200;
    lctx.outcome = "ok";
    return true;
  }
  if (path === "/portal/redeem" && method === "POST") {
    lctx.route = "/portal/redeem";
    lctx.admission = "n/a";
    if (!ctx.throttlePublic()) return true;
    const raw = await ctx.readBody(req);
    let code: string | null = null;
    try {
      const b = JSON.parse(raw) as { code?: unknown };
      if (typeof b.code === "string" && b.code.trim() !== "") code = b.code.trim();
    } catch {
      // fall through to the bad-request envelope below
    }
    if (code === null) {
      lctx.status = 400;
      lctx.outcome = "bad_request";
      lctx.errorClass = "invalid_request_error";
      sendError(
        res,
        makeError("invalid_request_error", { param: "code", message: "A non-empty invite 'code' is required." }),
      );
      return true;
    }
    try {
      const minted = redeemInvite(code, cfg.keyDefaults);
      // no-store: the response body carries the plaintext key ONCE — keep it out of caches.
      res.setHeader("cache-control", "no-store");
      ctx.sendJson(res, 200, {
        key: minted.plaintextKey,
        alias: minted.record.alias,
        model: minted.record.modelAllowList.length > 0 ? minted.record.modelAllowList[0] : null,
        models: minted.record.modelAllowList,
        creditLimit: minted.record.creditLimit,
      });
      lctx.status = 200;
      lctx.outcome = "ok";
      lctx.principal = minted.record.alias;
    } catch (err) {
      // Uniform 409 for both unknown and already-used codes — never an enumeration oracle.
      if (err instanceof InviteInvalidError) {
        lctx.status = 409;
        lctx.outcome = "invite_invalid";
        lctx.errorClass = "invite_invalid";
        res.setHeader("cache-control", "no-store");
        sendError(res, makeError("invite_invalid", { param: "code" }));
        return true;
      }
      throw err;
    }
    return true;
  }

  // GET /portal/stats — PUBLIC, UNAUTHENTICATED, content-blind grand aggregate.
  if (path === "/portal/stats" && method === "GET") {
    lctx.route = "/portal/stats";
    lctx.admission = "n/a";
    if (!ctx.throttlePublic()) return true;
    let totals: { totalTokens: number; totalRequests: number; since: number | null };
    try {
      totals = cachedRequestLogTotals();
    } catch (err) {
      console.error("[gateway] /portal/stats db error:", err);
      res.setHeader("cache-control", "no-store");
      ctx.sendJson(res, 503, { error: { code: "stats_unavailable", message: "Stats temporarily unavailable." } });
      lctx.status = 503;
      lctx.outcome = "error";
      return true;
    }
    res.setHeader("cache-control", "public, max-age=30");
    ctx.sendJson(res, 200, {
      total_tokens: totals.totalTokens,
      total_requests: totals.totalRequests,
      since: totals.since,
    });
    lctx.status = 200;
    lctx.outcome = "ok";
    return true;
  }

  // POST /portal/feedback — unauthenticated, accepts optional bearer key for alias capture.
  if (path === "/portal/feedback" && method === "POST") {
    lctx.route = "/portal/feedback";
    lctx.admission = "n/a";

    const feedbackRl = checkRateWindow(
      `fb:${ctx.clientIp(req, cfg.trustedProxies)}`,
      cfg.feedbackRpm,
      cfg.publicWindowMs,
    );
    if (!feedbackRl.ok) {
      lctx.status = 429;
      lctx.outcome = "rate_limited";
      lctx.errorClass = "rate_limit_exceeded";
      lctx.retryAfterS = feedbackRl.retryAfterSeconds;
      recordRateLimited("feedback");
      sendError(
        res,
        makeError("rate_limit_exceeded", {
          retryAfterSeconds: feedbackRl.retryAfterSeconds,
          message: `Too many feedback submissions from your IP. Retry after ${feedbackRl.retryAfterSeconds}s.`,
        }),
      );
      return true;
    }

    const senderAlias = principal?.alias ?? null;

    let raw: string;
    try {
      raw = await ctx.readBody(req, 16 * 1024);
    } catch (err) {
      const tooLarge = ctx.isBodyTooLargeError(err);
      lctx.status = tooLarge ? 413 : 400;
      lctx.outcome = "bad_request";
      lctx.errorClass = tooLarge ? "payload_too_large" : "invalid_request_error";
      sendError(res, makeError(tooLarge ? "payload_too_large" : "invalid_request_error"));
      return true;
    }

    let feedbackText: string | null = null;
    let feedbackPage: string | null = null;
    try {
      const b = JSON.parse(raw) as { text?: unknown; page?: unknown };
      if (typeof b.text === "string") feedbackText = b.text;
      if (typeof b.page === "string") feedbackPage = b.page;
    } catch {
      // Malformed JSON — fall through to the validation error below.
    }

    const feedbackTextTrimmed = feedbackText === null ? "" : feedbackText.trim();
    if (feedbackTextTrimmed === "") {
      lctx.status = 400;
      lctx.outcome = "bad_request";
      lctx.errorClass = "invalid_request_error";
      sendError(
        res,
        makeError("invalid_request_error", {
          param: "text",
          message: "A non-empty 'text' string is required.",
        }),
      );
      return true;
    }
    if (feedbackTextTrimmed.length > 4000) {
      lctx.status = 400;
      lctx.outcome = "bad_request";
      lctx.errorClass = "invalid_request_error";
      sendError(
        res,
        makeError("invalid_request_error", {
          param: "text",
          message: "Feedback text must be 4000 characters or fewer.",
        }),
      );
      return true;
    }
    feedbackText = feedbackTextTrimmed;

    const ua = req.headers["user-agent"];
    const userAgent = Array.isArray(ua) ? (ua[0] ?? null) : (ua ?? null);

    recordFeedback({
      text: feedbackText,
      alias: senderAlias,
      userAgent,
      page: feedbackPage,
    });

    ctx.sendJson(res, 200, { ok: true });
    lctx.status = 200;
    lctx.outcome = "ok";
    return true;
  }

  // Voice client (INFER-610) and host overview (INFER-601) pages.
  if ((path === "/voice" || path === "/host") && method === "GET") {
    lctx.route = path;
    if (!ctx.throttlePublic()) return true;
    ctx.sendPinnedHtml(res, path === "/voice" ? "voice.html" : "host.html");
    lctx.status = 200;
    lctx.outcome = "ok";
    lctx.admission = "n/a";
    return true;
  }

  // hs CLI download (unauthenticated).
  if ((path === "/hs" || path === "/client/hs.mjs") && method === "GET") {
    lctx.route = "/hs";
    if (!ctx.throttlePublic()) return true;
    ctx.sendJs(res, 200, ctx.hsMjs());
    lctx.status = 200;
    lctx.outcome = "ok";
    lctx.admission = "n/a";
    return true;
  }

  return false;
}
