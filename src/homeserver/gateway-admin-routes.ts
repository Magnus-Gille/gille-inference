import type { IncomingMessage, ServerResponse } from "node:http";
import type { AdmissionController, ModelHoldFor } from "./admission.js";
import type { HomeserverConfig } from "./config.js";
import type { HostMemoryAdmissionDeps, ModelStartAdmission } from "./host-memory-admission.js";
import type { ExclusiveMaintenanceWindow } from "./maintenance-window.js";
import type { AskJobStoreHandle } from "./mcp.js";
import type { DelegateJobQueue } from "./delegate-jobs.js";
import type { LogCtx, PrincipalContext } from "./gateway.js";
import { MODEL_HOLD_MAX_MS, ModelHoldConflictError } from "./admission.js";
import { makeError, sendError } from "./errors.js";
import {
  CreditTopUpError,
  InvalidParamError,
  listKeys,
  lookupActiveKeyByAlias,
  revokeKey,
  topUpCredits,
  updateKeyLimits,
} from "./keystore.js";
import {
  MaintenanceWindowBusyError,
  MaintenanceWindowDrainError,
  MaintenanceWindowTokenError,
} from "./maintenance-window.js";
import { listModels } from "./model-admin.js";
import { TOOL_CHOICE_NONE_CONTRACT } from "./tool-choice-none.js";

/** A maintenance window refused because of a model hold, so the answer can name that reason (INFER-700). */
class ModelHoldBusyError extends MaintenanceWindowBusyError {}

export interface AdminRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  method: string;
  cfg: HomeserverConfig;
  principal: PrincipalContext;
  lctx: LogCtx;
  controller: AdmissionController;
  hostMemoryDeps: HostMemoryAdmissionDeps;
  askJobStore: AskJobStoreHandle | undefined;
  delegateJobs: DelegateJobQueue | undefined;
  maintenanceWindow: ExclusiveMaintenanceWindow | undefined;
  requireAdmin: () => boolean;
  requireMaintenance: () => boolean;
  sendJson: (res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>) => void;
  readBody: (req: IncomingMessage, maxBytes?: number, idleMs?: number) => Promise<string>;
  decodePathSegmentOrSend: (raw: string, res: ServerResponse, lctx: LogCtx) => string | null;
  gatewayModelStartAdmission: (cfg: HomeserverConfig, deps: HostMemoryAdmissionDeps) => ModelStartAdmission;
  adminTrustedModel: (cfg: HomeserverConfig) => (model: string) => boolean;
  adminAsyncJobs: (
    cfg: HomeserverConfig,
    askJobStore: AskJobStoreHandle | undefined,
    delegateJobs: DelegateJobQueue | undefined,
  ) => unknown;
  handleAdminLoad: (
    req: IncomingMessage,
    res: ServerResponse,
    controller: AdmissionController,
    principal: PrincipalContext,
    lctx: LogCtx,
    modelStartAdmission: ModelStartAdmission,
  ) => Promise<void>;
  handleAdminUnload: (
    req: IncomingMessage,
    res: ServerResponse,
    controller: AdmissionController,
    lctx: LogCtx,
  ) => Promise<void>;
  handleAdminDownload: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  handleKeysMint: (req: IncomingMessage, res: ServerResponse, cfg: HomeserverConfig) => Promise<void>;
  handleSystemOneKeyGrant: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  handleEmbeddingKeyGrant: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  handleExistingChatKeyGrant: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
}

/**
 * Handles the `/admin/models/*`, `/admin/keys/*`, `/admin/admission`, and
 * `/admin/maintenance*` routes. Returns `true` if a route matched and was handled.
 */
export async function tryHandleAdminRoute(ctx: AdminRouteContext): Promise<boolean> {
  if (await tryHandleAdminModelRoute(ctx)) return true;
  if (await tryHandleAdminKeyRoute(ctx)) return true;
  if (await tryHandleAdminMaintenanceRoute(ctx)) return true;
  return false;
}

async function tryHandleAdminModelRoute(ctx: AdminRouteContext): Promise<boolean> {
  const { req, res, path, method, cfg, principal, lctx, controller, hostMemoryDeps } = ctx;

  if (path === "/admin/models/load" && method === "POST") {
    if (!ctx.requireAdmin()) return true;
    await ctx.handleAdminLoad(
      req,
      res,
      controller,
      principal,
      lctx,
      ctx.gatewayModelStartAdmission(cfg, hostMemoryDeps),
    );
    if (lctx.outcome !== "memory_refused" && lctx.outcome !== "busy") {
      lctx.status = res.statusCode;
      lctx.outcome = res.statusCode < 300 ? "ok" : "error";
    }
    return true;
  }
  if (path === "/admin/models/unload" && method === "POST") {
    if (!ctx.requireAdmin()) return true;
    await ctx.handleAdminUnload(req, res, controller, lctx);
    if (lctx.outcome !== "busy") {
      lctx.status = res.statusCode;
      lctx.outcome = res.statusCode < 300 ? "ok" : "error";
    }
    lctx.admission = "n/a";
    return true;
  }
  if (path === "/admin/models/download" && method === "POST") {
    if (!ctx.requireAdmin()) return true;
    await ctx.handleAdminDownload(req, res);
    lctx.status = res.statusCode;
    lctx.outcome = res.statusCode < 300 ? "ok" : "error";
    lctx.admission = "n/a";
    return true;
  }
  // INFER-607: the running grant-only policy, for the roster runner's preflight. Admin or maintenance scope only, reads
  // the loaded config and nothing else (no backend request, no catalogue read).
  if (path === "/admin/models/grant-only" && method === "GET") {
    if (!ctx.requireMaintenance()) return true;
    ctx.sendJson(res, 200, { grantOnlyModels: [...(cfg.grantOnlyModels ?? [])] });
    lctx.status = 200;
    lctx.outcome = "ok";
    lctx.admission = "n/a";
    return true;
  }
  return false;
}

async function tryHandleAdminKeyRoute(ctx: AdminRouteContext): Promise<boolean> {
  const { req, res, path, method, cfg, principal, lctx, controller } = ctx;

  if (path === "/admin/keys" && method === "POST") {
    if (!ctx.requireAdmin()) return true;
    await ctx.handleKeysMint(req, res, cfg);
    lctx.status = res.statusCode;
    lctx.outcome = res.statusCode < 300 ? "ok" : "error";
    lctx.admission = "n/a";
    return true;
  }
  if (path === "/admin/keys/credits/topup" && method === "POST") {
    if (!ctx.requireAdmin()) return true;
    res.setHeader("Cache-Control", "no-store");
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(await ctx.readBody(req, 4096)) as Record<string, unknown>;
      if (
        !body || Array.isArray(body) || typeof body !== "object"
        || Object.keys(body).some((key) => !["alias", "amount", "requestId"].includes(key))
        || typeof body["alias"] !== "string" || typeof body["amount"] !== "number" || typeof body["requestId"] !== "string"
      ) {
        throw new CreditTopUpError();
      }
      ctx.sendJson(res, 200, topUpCredits(body["alias"], body["amount"], body["requestId"], principal.alias));
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof CreditTopUpError) {
        sendError(
          res,
          makeError(
            error instanceof CreditTopUpError && error.conflict ? "credit_topup_conflict" : "invalid_request_error",
            { message: error instanceof CreditTopUpError ? error.message : "Body must be valid JSON." },
          ),
        );
      } else {
        throw error;
      }
    }
    lctx.status = res.statusCode;
    lctx.outcome = res.statusCode < 300 ? "ok" : "error";
    lctx.admission = "n/a";
    return true;
  }
  if (path === "/admin/keys/limits" && method === "POST") {
    if (!ctx.requireAdmin()) return true;
    res.setHeader("Cache-Control", "no-store");
    try {
      const body = JSON.parse(await ctx.readBody(req)) as Record<string, unknown>;
      const allowed = new Set(["alias", "rpm", "tpm", "dailyTokenBudget", "maxParallel"]);
      if (
        !body || Array.isArray(body) || typeof body !== "object"
        || Object.keys(body).some((key) => !allowed.has(key))
        || typeof body["alias"] !== "string" || body["alias"].length === 0
      ) {
        sendError(res, makeError("invalid_request_error", {
          message: "Require 'alias' and at least one of rpm, tpm, dailyTokenBudget, maxParallel.",
        }));
      } else {
        const updated = updateKeyLimits(body["alias"], {
          rpm: body["rpm"] as number | undefined,
          tpm: body["tpm"] as number | undefined,
          dailyTokenBudget: body["dailyTokenBudget"] as number | undefined,
          maxParallel: body["maxParallel"] as number | undefined,
        });
        if (!updated) {
          sendError(res, makeError("not_found", { message: "No such active key." }));
          res.statusCode = 404;
        } else {
          controller.kickQueue();
          ctx.sendJson(res, 200, { key: updated });
        }
      }
    } catch (error) {
      if (error instanceof SyntaxError) {
        sendError(res, makeError("invalid_request_error", { message: "Body must be valid JSON." }));
      } else if (error instanceof InvalidParamError) {
        sendError(res, makeError("invalid_request_error", { param: error.param, message: error.message }));
      } else {
        throw error;
      }
    }
    lctx.status = res.statusCode;
    lctx.outcome = res.statusCode < 300 ? "ok" : res.statusCode === 404 ? "not_found" : "error";
    lctx.admission = "n/a";
    return true;
  }
  if (path === "/admin/keys/systemone-grants" && method === "POST") {
    if (!ctx.requireAdmin()) return true;
    await ctx.handleSystemOneKeyGrant(req, res);
    lctx.status = res.statusCode;
    lctx.outcome = res.statusCode < 300 ? "ok" : "error";
    lctx.admission = "n/a";
    return true;
  }
  if (path === "/admin/keys/embedding-grants" && method === "POST") {
    if (!ctx.requireAdmin()) return true;
    await ctx.handleEmbeddingKeyGrant(req, res);
    lctx.status = res.statusCode;
    lctx.outcome = res.statusCode < 300 ? "ok" : "error";
    lctx.admission = "n/a";
    return true;
  }
  if (path === "/admin/keys/chat-grants" && method === "POST") {
    if (!ctx.requireAdmin()) return true;
    await ctx.handleExistingChatKeyGrant(req, res);
    lctx.status = res.statusCode;
    lctx.outcome = res.statusCode < 300 ? "ok" : "error";
    lctx.admission = "n/a";
    return true;
  }
  if (path === "/admin/keys" && method === "GET") {
    if (!ctx.requireAdmin()) return true;
    ctx.sendJson(res, 200, { keys: listKeys() });
    lctx.status = 200;
    lctx.outcome = "ok";
    lctx.admission = "n/a";
    return true;
  }
  if (path.startsWith("/admin/keys/") && method === "DELETE") {
    lctx.route = "/admin/keys/:alias";
    if (!ctx.requireMaintenance()) return true;
    const alias = ctx.decodePathSegmentOrSend(path.slice("/admin/keys/".length), res, lctx);
    if (alias === null) return true;
    const ok = revokeKey(alias);
    if (ok) {
      ctx.sendJson(res, 200, { revoked: true });
      lctx.status = 200;
    } else {
      sendError(res, makeError("not_found", { message: `No such active key '${alias}'.` }));
      lctx.status = 404;
    }
    lctx.outcome = ok ? "ok" : "not_found";
    lctx.admission = "n/a";
    return true;
  }
  return false;
}

async function tryHandleAdminMaintenanceRoute(ctx: AdminRouteContext): Promise<boolean> {
  const { path, method } = ctx;

  // Exclusive maintenance window (#196). The gateway service owns the canonical filesystem
  // lease after service isolation, so an authenticated operator need not receive write access
  // to the lease directory. The opaque release token is returned only to this admin caller and
  // is never included in logs or the status response.
  if (path === "/admin/maintenance/window" && method === "GET") {
    handleMaintenanceWindowGet(ctx);
    return true;
  }
  if (path === "/admin/maintenance/window" && method === "POST") {
    await handleMaintenanceWindowPost(ctx);
    return true;
  }

  // Bench / maintenance mode (#108) — owner/admin toggle. When ON, guests are refused (503)
  // while owner traffic flows, so a heavy batch/benchmark job can reserve the box. Content-blind.
  if (path === "/admin/maintenance" && method === "GET") {
    handleMaintenanceGet(ctx);
    return true;
  }
  // INFER-638: who holds the GPU slots, who waits, recent server_busy reasons and active async
  // jobs. Read-only and content-blind: aliases, model ids, route labels, states and timings only.
  if (path === "/admin/admission" && method === "GET") {
    handleAdminAdmissionGet(ctx);
    return true;
  }
  if (path === "/admin/maintenance" && method === "POST") {
    await handleMaintenancePost(ctx);
    return true;
  }

  // INFER-700, INFER-751: reserve the GPU lane for one model or one key during a long owner run. See setModelHold().
  if (path === "/admin/maintenance/model-hold" && (method === "GET" || method === "POST")) {
    await handleModelHold(ctx);
    return true;
  }
  return false;
}

function handleMaintenanceWindowGet(ctx: AdminRouteContext): void {
  const { res, lctx, controller, maintenanceWindow, sendJson } = ctx;
  if (!ctx.requireMaintenance()) return;
  const evidence = maintenanceWindow?.status() ?? null;
  const held = controller.modelHoldStatus();
  // A maintenance key may read this, so a held key's alias stays with GET /admin/maintenance/model-hold.
  const modelHold = held === null ? null : { ...held, key: undefined };
  // toolChoiceNone: gateway-local capability read by the release canary (INFER-608).
  sendJson(res, 200, { active: maintenanceWindow?.isBusy() ?? false, evidence, modelHold, toolChoiceNone: TOOL_CHOICE_NONE_CONTRACT });
  lctx.status = 200;
  lctx.outcome = "ok";
  lctx.admission = "n/a";
}

async function handleMaintenanceWindowPost(ctx: AdminRouteContext): Promise<void> {
  const { req, res, lctx, controller, maintenanceWindow, sendJson, readBody } = ctx;
  if (!ctx.requireMaintenance()) return;
  if (maintenanceWindow === undefined) {
    sendError(res, makeError("internal_error"));
    lctx.status = 500;
    lctx.outcome = "error";
    lctx.errorClass = "internal_error";
    lctx.admission = "n/a";
    return;
  }
  const parsedBody = JSON.parse(await readBody(req, 16 * 1024)) as unknown;
  const body =
    typeof parsedBody === "object" && parsedBody !== null && !Array.isArray(parsedBody)
      ? parsedBody as Record<string, unknown>
      : null;
  const action = body?.["action"];
  if (action !== "open" && action !== "close") {
    sendError(res, makeError("invalid_request_error", {
      param: "action",
      message: "Field 'action' must be 'open' or 'close'.",
    }));
    lctx.status = 400;
    lctx.outcome = "bad_request";
    lctx.errorClass = "invalid_request_error";
    lctx.admission = "n/a";
    return;
  }
  try {
    if (action === "open") {
      const ttlSeconds = body?.["ttlSeconds"];
      const drainTimeoutSeconds = body?.["drainTimeoutSeconds"] ?? 60;
      if (
        typeof ttlSeconds !== "number" || !Number.isFinite(ttlSeconds) ||
        ttlSeconds <= 0 || ttlSeconds > 86_400
      ) {
        throw new RangeError("ttlSeconds must be finite, greater than zero, and at most 86400");
      }
      if (
        typeof drainTimeoutSeconds !== "number" || !Number.isFinite(drainTimeoutSeconds) ||
        drainTimeoutSeconds <= 0 || drainTimeoutSeconds > 600
      ) {
        throw new RangeError("drainTimeoutSeconds must be finite, greater than zero, and at most 600");
      }
      const disconnect = new AbortController();
      const abortOnDisconnect = (): void => {
        if (!res.writableEnded) disconnect.abort();
      };
      req.once("aborted", abortOnDisconnect);
      res.once("close", abortOnDisconnect);
      let opened;
      try {
        // INFER-700: open() claims the window synchronously, so this check cannot be overtaken.
        if (controller.modelHoldActive()) {
          throw new ModelHoldBusyError("a model hold is active; lift it with POST /admin/maintenance/model-hold first");
        }
        opened = await maintenanceWindow.open({
          ttlMs: ttlSeconds * 1_000,
          drainTimeoutMs: drainTimeoutSeconds * 1_000,
          model: "maintenance-window",
          purpose: "exclusive benchmark window",
          signal: disconnect.signal,
        });
      } finally {
        req.removeListener("aborted", abortOnDisconnect);
        res.removeListener("close", abortOnDisconnect);
      }
      sendJson(res, 201, opened);
      lctx.status = 201;
      lctx.outcome = "ok";
    } else {
      const token = body?.["token"];
      if (typeof token !== "string" || token.length < 1 || token.length > 256) {
        throw new MaintenanceWindowTokenError("maintenance window token is missing");
      }
      await maintenanceWindow.close(token);
      sendJson(res, 200, { restored: true });
      lctx.status = 200;
      lctx.outcome = "ok";
    }
  } catch (error) {
    if (error instanceof RangeError) {
      sendError(res, makeError("invalid_request_error", { message: error.message }));
      lctx.status = 400;
      lctx.outcome = "bad_request";
      lctx.errorClass = "invalid_request_error";
    } else if (error instanceof MaintenanceWindowTokenError) {
      sendError(res, makeError("route_not_allowed", { message: "The maintenance window token is invalid or expired." }));
      lctx.status = 403;
      lctx.outcome = "forbidden";
      lctx.errorClass = "route_not_allowed";
    } else if (error instanceof MaintenanceWindowBusyError || error instanceof MaintenanceWindowDrainError) {
      sendError(res, makeError("server_busy", { message: error.message, retryAfterSeconds: 5, busyReason: error instanceof ModelHoldBusyError ? "model_hold" : "maintenance" }));
      lctx.status = 503;
      lctx.outcome = "busy";
      lctx.errorClass = "server_busy";
    } else {
      console.error("[maintenance-window] could not establish or restore window:", error);
      sendError(res, makeError("server_busy", {
        message: "The exclusive maintenance window could not establish its required GPU lease and fence.",
        retryAfterSeconds: 5,
        busyReason: "maintenance",
      }));
      lctx.status = 503;
      lctx.outcome = "busy";
      lctx.errorClass = "server_busy";
    }
  }
  lctx.admission = "n/a";
}

function handleMaintenanceGet(ctx: AdminRouteContext): void {
  const { res, lctx, controller, sendJson } = ctx;
  if (!ctx.requireAdmin()) return;
  const s = controller.gpuSnapshot();
  sendJson(res, 200, {
    maintenance: s.maintenanceMode === true,
    mode: s.maintenanceMode === true ? (s.maintenanceScope ?? "guest") : "off",
    inflight: s.inflight,
    ownerQueued: s.ownerQueued,
    maxInflight: s.maxInflight,
  });
  lctx.status = 200;
  lctx.outcome = "ok";
  lctx.admission = "n/a";
}

function handleAdminAdmissionGet(ctx: AdminRouteContext): void {
  const { res, cfg, lctx, controller, askJobStore, delegateJobs, sendJson, adminTrustedModel, adminAsyncJobs } = ctx;
  if (!ctx.requireAdmin()) return;
  sendJson(res, 200, {
    ...controller.occupancy(adminTrustedModel(cfg)),
    asyncJobs: adminAsyncJobs(cfg, askJobStore, delegateJobs),
  });
  lctx.status = 200;
  lctx.outcome = "ok";
  lctx.admission = "n/a";
}

async function handleMaintenancePost(ctx: AdminRouteContext): Promise<void> {
  const { req, res, lctx, controller, maintenanceWindow, sendJson, readBody } = ctx;
  if (!ctx.requireAdmin()) return;
  const refusedByWindow = (): boolean => {
    if (maintenanceWindow?.isBusy() !== true) return false;
    sendError(res, makeError("server_busy", {
      message: "The server-owned exclusive maintenance window controls admission until it is restored.",
      retryAfterSeconds: 5,
      busyReason: "maintenance",
    }));
    lctx.status = 503;
    lctx.outcome = "busy";
    lctx.errorClass = "server_busy";
    lctx.admission = "n/a";
    return true;
  };
  if (refusedByWindow()) return;
  // Parse to unknown and validate the container before reading `on`: a bare `null` (or a
  // JSON array/scalar) is valid JSON, so dereferencing it directly would throw a TypeError
  // and surface as a 500 instead of the documented 400.
  const parsedBody = JSON.parse(await readBody(req)) as unknown;
  // INFER-606: a window can open while the body is still arriving. Without this second check a
  // late {on:false} would lift that window's fence. Nothing below awaits.
  if (refusedByWindow()) return;
  const isPlainObject =
    typeof parsedBody === "object" && parsedBody !== null && !Array.isArray(parsedBody);
  const on = isPlainObject ? (parsedBody as { on?: unknown }).on : undefined;
  if (typeof on !== "boolean") {
    sendError(
      res,
      makeError("invalid_request_error", {
        param: "on",
        message: "Field 'on' (boolean) is required.",
      })
    );
    lctx.status = 400;
    lctx.outcome = "bad_request";
    lctx.errorClass = "invalid_request_error";
    lctx.admission = "n/a";
    return;
  }
  // #105: optional auto-expiry so an unattended batch job that dies mid-window (crash, OOM,
  // SIGKILL) before calling {on:false} can't leave guests locked out forever. Only validated
  // when on:true — setMaintenanceMode() provably discards ttlSeconds when on:false, so a
  // caller that mirrors the same body shape for both calls must not get spuriously 400'd.
  const ttlSecondsRaw =
    on && isPlainObject ? (parsedBody as { ttlSeconds?: unknown }).ttlSeconds : undefined;
  const modeRaw = on && isPlainObject ? (parsedBody as { mode?: unknown }).mode : undefined;
  const mode = modeRaw ?? "guest";
  if (mode !== "guest" && mode !== "exclusive") {
    sendError(
      res,
      makeError("invalid_request_error", {
        param: "mode",
        message: "Field 'mode', if present, must be 'guest' or 'exclusive'.",
      })
    );
    lctx.status = 400;
    lctx.outcome = "bad_request";
    lctx.errorClass = "invalid_request_error";
    lctx.admission = "n/a";
    return;
  }
  if (on && mode === "exclusive" && ttlSecondsRaw === undefined) {
    sendError(
      res,
      makeError("invalid_request_error", {
        param: "ttlSeconds",
        message: "Exclusive maintenance requires a bounded 'ttlSeconds' recovery backstop.",
      })
    );
    lctx.status = 400;
    lctx.outcome = "bad_request";
    lctx.errorClass = "invalid_request_error";
    lctx.admission = "n/a";
    return;
  }
  let ttlMs: number | undefined;
  if (ttlSecondsRaw !== undefined) {
    if (typeof ttlSecondsRaw !== "number" || !Number.isFinite(ttlSecondsRaw) || ttlSecondsRaw <= 0) {
      sendError(
        res,
        makeError("invalid_request_error", {
          param: "ttlSeconds",
          message: "Field 'ttlSeconds', if present, must be a finite number > 0.",
        })
      );
      lctx.status = 400;
      lctx.outcome = "bad_request";
      lctx.errorClass = "invalid_request_error";
      lctx.admission = "n/a";
      return;
    }
    ttlMs = ttlSecondsRaw * 1000;
  }
  // INFER-700: an exclusive fence would refuse the held run's own requests.
  if (on && mode === "exclusive" && controller.modelHoldActive()) {
    sendError(res, makeError("server_busy", {
      message: "A model hold is active; lift it with POST /admin/maintenance/model-hold first.",
      retryAfterSeconds: 5,
      busyReason: "model_hold",
    }));
    lctx.status = 503;
    lctx.outcome = "busy";
    lctx.errorClass = "server_busy";
    lctx.admission = "n/a";
    return;
  }
  const newState = controller.setMaintenanceMode(on, ttlMs, mode);
  const s = controller.gpuSnapshot();
  sendJson(res, 200, {
    maintenance: newState,
    mode: newState ? (s.maintenanceScope ?? "guest") : "off",
    inflight: s.inflight,
    ownerQueued: s.ownerQueued,
    maxInflight: s.maxInflight,
  });
  lctx.status = 200;
  lctx.outcome = "ok";
  lctx.admission = "n/a";
}

async function handleModelHold(ctx: AdminRouteContext): Promise<void> {
  const { req, res, method, lctx, controller, maintenanceWindow, sendJson, readBody } = ctx;
  if (!ctx.requireAdmin()) return;
  lctx.admission = "n/a";
  const refuse = (code: "invalid_request_error" | "server_busy", message: string, param?: string): void => {
    const busy = code === "server_busy";
    sendError(res, makeError(code, {
      message,
      ...(param === undefined ? {} : { param }),
      ...(busy ? { retryAfterSeconds: 5, busyReason: "maintenance" as const } : {}),
    }));
    lctx.status = busy ? 503 : 400;
    lctx.outcome = busy ? "busy" : "bad_request";
    lctx.errorClass = code;
  };
  if (method === "POST") {
    const parsed = JSON.parse(await readBody(req, 16 * 1024)) as unknown;
    const body = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    const { on, model, key, ttlSeconds } = body;
    if (typeof on !== "boolean") return refuse("invalid_request_error", "Field 'on' (boolean) is required.", "on");
    if (!on) {
      controller.clearModelHold();
    } else {
      if (typeof ttlSeconds !== "number" || !Number.isFinite(ttlSeconds) || ttlSeconds <= 0 || ttlSeconds * 1000 > MODEL_HOLD_MAX_MS) {
        return refuse("invalid_request_error", `Field 'ttlSeconds' is required and must be > 0 and at most ${MODEL_HOLD_MAX_MS / 1000}.`, "ttlSeconds");
      }
      let serves: ModelHoldFor;
      if (key !== undefined) {
        // A key that cannot be served would refuse the run it should protect. A static key has no unique alias.
        const record = model === undefined && typeof key === "string" ? lookupActiveKeyByAlias(key) : null;
        if (
          typeof key !== "string" || record === null || record.tier !== "owner" || record.maxParallel <= 0
          || !["admin", "agent", "ask", "inference"].includes(record.scope)
        ) {
          return refuse("invalid_request_error", "Field 'key' must be the exact alias of an active minted owner key that may call models, without 'model'.", "key");
        }
        if (record.expiresAt !== null && Date.parse(record.expiresAt) < Date.now() + ttlSeconds * 1000) {
          return refuse("invalid_request_error", "The key expires before the hold would end.", "ttlSeconds");
        }
        serves = { key };
      } else {
        if (typeof model !== "string" || model === "") {
          return refuse("invalid_request_error", "Field 'model' or 'key' (string) is required.", "model");
        }
        // Admission compares exact ids, so a misspelt one would refuse the run it should protect.
        // Read it now: a cached catalogue could still list a model that has been removed.
        const served = await listModels().catch(() => null);
        if (served === null) {
          lctx.status = 502;
          lctx.outcome = "upstream_unavailable";
          lctx.errorClass = "upstream_unavailable";
          sendError(res, makeError("upstream_unavailable", { message: "The model catalogue could not be read, so no hold was changed. Try again." }));
          return;
        }
        if (!served.some((entry) => entry.key === model)) {
          return refuse("invalid_request_error", "Field 'model' must be the exact id of a model in the current catalogue (GET /v1/models).", "model");
        }
        serves = { model };
      }
      // Nothing below awaits: a window that opens later sees the hold, and one already opening is seen here.
      if (maintenanceWindow?.isBusy() === true || controller.maintenanceScopeNow() === "exclusive") {
        return refuse("server_busy", "An exclusive maintenance fence is active; set the model hold when it has ended.");
      }
      try {
        controller.setModelHold(serves, ttlSeconds * 1000);
      } catch (error) {
        if (!(error instanceof ModelHoldConflictError)) throw error;
        return refuse("invalid_request_error", "A hold for another model or key is active. Lift it first with {\"on\":false}.", "key" in serves ? "key" : "model");
      }
    }
  }
  const hold = controller.modelHoldStatus();
  sendJson(res, 200, { active: hold !== null, hold });
  lctx.status = 200;
  lctx.outcome = "ok";
}
