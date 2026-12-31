import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import type { AdmissionController, Lane } from "./admission.js";
import type { HomeserverConfig } from "./config.js";
import type { DelegateJobQueue } from "./delegate-jobs.js";
import type { LogCtx, PrincipalContext } from "./gateway.js";
import type { ModelStartAdmission } from "./host-memory-admission.js";
import type { ExclusiveMaintenanceWindow } from "./maintenance-window.js";
import type { AskJobStoreHandle } from "./mcp.js";
import type { GatewayQueueState } from "./queue-overview.js";
import { AdmissionRejected } from "./admission.js";
import { peekTrustedCatalogue } from "./catalogue.js";
import { isEmbeddingModel } from "./embedding-request.js";
import { makeError, sendError, toBusyReason } from "./errors.js";
import { transcriptionModelsFor } from "./gateway-audio-routes.js";
import { HostMemoryAdmissionError } from "./host-memory-admission.js";
import { listActiveImageJobs } from "./image-jobs.js";
import { IMAGE_MODEL_IDS } from "./image-request.js";
import {
  grantEmbeddingModelToCustomerKeys,
  grantExistingChatModelToCustomerKeys,
  grantSystemOneModelToKeys,
  InvalidEmbeddingGrantError,
  InvalidExistingChatModelGrantError,
  InvalidParamError,
  InvalidScopeError,
  InvalidSystemOneGrantError,
  KeyAliasExistsError,
  KeyLifetimePolicyError,
  lookupActiveKeyByAlias,
  mintKey,
  type KeyScope,
  type Tier,
} from "./keystore.js";
import { currentM5InflightRequests, isCodeLoopActive } from "./metrics.js";
import { downloadModel, loadModel, unloadModel } from "./model-admin.js";
import { configuredDelegateModelIds } from "./nodes.js";

export interface AdminHandlerDeps {
  readBody: (req: IncomingMessage, maxBytes?: number, idleMs?: number) => Promise<string>;
  isBodyTooLargeError: (err: unknown) => boolean;
  sendJson: (res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>) => void;
  sendModelStartRefusal: (res: ServerResponse, lctx: LogCtx, err: HostMemoryAdmissionError, allowRetry?: boolean) => void;
  extractOwnerClientLabel: (headers: IncomingHttpHeaders, tier: string) => string | null;
  getKeyInflight: (alias: string) => number;
  incInflight: (alias: string) => void;
  decInflight: (alias: string) => void;
}

export async function handleAdminLoad(
  req: IncomingMessage,
  res: ServerResponse,
  controller: AdmissionController,
  principal: PrincipalContext,
  lctx: LogCtx,
  beforeModelStart: ModelStartAdmission,
  deps: AdminHandlerDeps,
): Promise<void> {
  const body = JSON.parse(await deps.readBody(req)) as {
    modelKey?: string;
    contextLength?: number;
    parallel?: number;
    gpu?: string;
    ttlSeconds?: number;
  };
  if (!body.modelKey) {
    sendError(res, makeError("invalid_request_error", { param: "modelKey", message: "Missing required field 'modelKey'." }));
    return;
  }
  let release: (() => void) | undefined;
  try {
    // Model loading is unmetered admin work, but it shares inference slots and maintenance
    // exclusion. Check memory only after the slot is held, immediately before backend start.
    release = await controller.acquire({ lane: principal.tier as Lane,
      requestedModel: body.modelKey, keyId: principal.alias, route: "admin_load",
      client: deps.extractOwnerClientLabel(req.headers, principal.tier),
      keyMaxParallel: principal.maxParallel, keyInflight: deps.getKeyInflight(principal.alias),
      ...(principal.keyHash !== null
        ? { isolatedKey: principal.keyHash, resolveKeyMaxParallel: () => lookupActiveKeyByAlias(principal.alias)?.maxParallel }
        : {}) });
    lctx.admission = "admitted";
    deps.incInflight(principal.alias);
    const r = await loadModel(body.modelKey, {
      contextLength: body.contextLength,
      parallel: body.parallel,
      gpu: body.gpu,
      ttlSeconds: body.ttlSeconds,
      beforeModelStart,
    });
    deps.sendJson(res, r.ok ? 200 : 500, r);
  } catch (err) {
    if (err instanceof HostMemoryAdmissionError) {
      deps.sendModelStartRefusal(res, lctx, err);
    } else if (err instanceof AdmissionRejected) {
      lctx.status = 503; lctx.outcome = "busy"; lctx.errorClass = "server_busy";
      lctx.admission = "busy"; lctx.retryAfterS = err.retryAfterSeconds;
      sendError(res, makeError("server_busy", { message: err.clientMessage, retryAfterSeconds: err.retryAfterSeconds, busyReason: toBusyReason(err.reason) }));
    } else throw err;
  } finally {
    if (release !== undefined) {
      deps.decInflight(principal.alias);
      release();
    }
  }
}

export async function handleAdminUnload(
  req: IncomingMessage,
  res: ServerResponse,
  controller: AdmissionController,
  lctx: LogCtx,
  deps: AdminHandlerDeps,
): Promise<void> {
  const body = JSON.parse(await deps.readBody(req)) as { modelKey?: string };
  // INFER-700: registered after the body is read and before anything is sent, so an unload and a
  // model hold always see each other.
  const done = controller.beginUnload();
  if (done === null) {
    const retryAfterSeconds = controller.modelHoldRefusal()?.retryAfterSeconds ?? 1;
    lctx.retryAfterS = retryAfterSeconds;
    lctx.status = 503; lctx.outcome = "busy"; lctx.errorClass = "server_busy";
    sendError(res, makeError("server_busy", {
      message: "A model hold is active, so no model is unloaded. Lift it first with POST /admin/maintenance/model-hold.",
      retryAfterSeconds,
      busyReason: "model_hold",
    }));
    return;
  }
  try {
    const r = await unloadModel(body.modelKey);
    deps.sendJson(res, r.ok ? 200 : 500, r);
  } finally {
    done();
  }
}

export async function handleAdminDownload(
  req: IncomingMessage,
  res: ServerResponse,
  deps: AdminHandlerDeps,
): Promise<void> {
  const body = JSON.parse(await deps.readBody(req)) as { modelKey?: string; wait?: boolean };
  if (!body.modelKey) {
    sendError(res, makeError("invalid_request_error", { param: "modelKey", message: "Missing required field 'modelKey'." }));
    return;
  }
  const r = await downloadModel(body.modelKey, { wait: body.wait });
  deps.sendJson(res, r.ok ? 200 : 500, r);
}

export async function handleKeysMint(
  req: IncomingMessage,
  res: ServerResponse,
  cfg: HomeserverConfig,
  deps: AdminHandlerDeps,
): Promise<void> {
  const body = JSON.parse(await deps.readBody(req)) as {
    alias?: string;
    tier?: Tier;
    scope?: KeyScope;
    modelAllowList?: string[];
    rpm?: number;
    tpm?: number;
    dailyTokenBudget?: number;
    maxParallel?: number;
    creditLimit?: number;
    ttlSeconds?: number;
  };
  if (
    !body.alias
    || (body.tier !== "owner" && body.tier !== "guest")
    || (body.scope !== undefined
      && body.scope !== "admin"
      && body.scope !== "agent"
      && body.scope !== "ask"
      && body.scope !== "inference"
      && body.scope !== "monitor"
      && body.scope !== "render"
      && body.scope !== "tts"
      && body.scope !== "maintenance")
  ) {
    sendError(res, makeError("invalid_request_error", {
      message: "Require 'alias' and 'tier' (owner|guest); optional 'scope' is agent|ask|inference|monitor|render|tts|maintenance.",
    }));
    return;
  }
  // INFER-341: a stolen admin key must not be able to create further admin keys. They come only
  // from the operator CLI on the host, where the touch gate applies.
  if (body.scope === "admin") {
    sendError(res, makeError("invalid_request_error", {
      param: "scope",
      message: "Admin keys cannot be created over HTTP; use the keys CLI on the gateway host.",
    }));
    return;
  }
  let result;
  try {
    result = mintKey(
      {
        alias: body.alias,
        tier: body.tier,
        scope: body.scope,
        modelAllowList: body.modelAllowList,
        rpm: body.rpm,
        tpm: body.tpm,
        dailyTokenBudget: body.dailyTokenBudget,
        maxParallel: body.maxParallel,
        creditLimit: body.creditLimit,
        ttlSeconds: body.ttlSeconds,
      },
      cfg.keyDefaults
    );
  } catch (err) {
    // A bad numeric limit (negative / fractional creditLimit, rpm, …) is a clean client error
    // (Fix #5): return the enveloped invalid_request_error naming the offending param rather
    // than letting a "-1 ⇒ unlimited" value through or surfacing a 500.
    if (err instanceof InvalidParamError) {
      sendError(
        res,
        makeError("invalid_request_error", { param: err.param, message: err.message })
      );
      return;
    }
    if (err instanceof InvalidScopeError) {
      sendError(
        res,
        makeError("invalid_request_error", { param: "scope", message: err.message })
      );
      return;
    }
    if (err instanceof KeyLifetimePolicyError) {
      sendError(
        res,
        makeError("invalid_request_error", { param: "ttlSeconds", message: err.message })
      );
      return;
    }
    // A duplicate alias is a clean client error, not a server fault — return 409 without
    // ever surfacing the raw SQLite constraint string. Any other error propagates to the
    // top-level handler (which returns a generic 500).
    if (err instanceof KeyAliasExistsError) {
      sendError(res, makeError("alias_exists", { message: `A key with alias '${err.alias}' already exists.` }));
      return;
    }
    throw err;
  }
  // The only HTTP response carrying a newly minted bearer must never be cached.
  res.setHeader("cache-control", "no-store");
  deps.sendJson(res, 201, result);
}

export async function handleSystemOneKeyGrant(
  req: IncomingMessage,
  res: ServerResponse,
  deps: AdminHandlerDeps,
): Promise<void> {
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(await deps.readBody(req, 128 * 1024)) as Record<string, unknown>;
  } catch (err) {
    if (deps.isBodyTooLargeError(err)) {
      sendError(res, makeError("payload_too_large"));
      return;
    }
    if (!(err instanceof SyntaxError)) throw err;
    sendError(res, makeError("invalid_request_error", { message: "Require a JSON object." }));
    return;
  }
  if (body === null || typeof body !== "object" || Array.isArray(body) ||
      typeof body["model"] !== "string" || !Array.isArray(body["aliases"]) ||
      body["aliases"].length === 0 || body["aliases"].length > 128 ||
      body["aliases"].some((alias) => typeof alias !== "string" || alias.length === 0 || alias.length > 128)) {
    sendError(res, makeError("invalid_request_error", { message: "Require model and 1–128 key aliases." }));
    return;
  }
  try {
    const result = grantSystemOneModelToKeys(body["aliases"] as string[], body["model"]);
    deps.sendJson(res, 200, { model: body["model"], ...result });
  } catch (err) {
    if (!(err instanceof InvalidSystemOneGrantError)) throw err;
    sendError(res, makeError("invalid_request_error", { message: "Unknown model or inactive, duplicate, or missing key alias." }));
  }
}

export async function handleEmbeddingKeyGrant(
  req: IncomingMessage,
  res: ServerResponse,
  deps: AdminHandlerDeps,
): Promise<void> {
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(await deps.readBody(req, 128 * 1024)) as Record<string, unknown>;
  } catch (err) {
    if (deps.isBodyTooLargeError(err)) {
      sendError(res, makeError("payload_too_large"));
      return;
    }
    if (!(err instanceof SyntaxError)) throw err;
    sendError(res, makeError("invalid_request_error", { message: "Require a JSON object." }));
    return;
  }
  if (body === null || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).some((key) => key !== "model" && key !== "aliases") ||
      !isEmbeddingModel(body["model"] as string) || !Array.isArray(body["aliases"]) ||
      body["aliases"].length === 0 || body["aliases"].length > 128 ||
      body["aliases"].some((alias) => typeof alias !== "string" || alias.length === 0 || alias.length > 128)) {
    sendError(res, makeError("invalid_request_error", {
      message: "Require the reviewed embedding model and 1–128 customer key aliases.",
    }));
    return;
  }
  try {
    const result = grantEmbeddingModelToCustomerKeys(body["aliases"] as string[], body["model"] as string);
    deps.sendJson(res, 200, { model: body["model"], ...result });
  } catch (err) {
    if (!(err instanceof InvalidEmbeddingGrantError)) throw err;
    sendError(res, makeError("invalid_request_error", {
      message: "Unknown model or inactive, duplicate, non-customer, or missing key alias.",
    }));
  }
}

export async function handleExistingChatKeyGrant(
  req: IncomingMessage,
  res: ServerResponse,
  deps: AdminHandlerDeps,
): Promise<void> {
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(await deps.readBody(req, 128 * 1024)) as Record<string, unknown>;
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    sendError(res, makeError("invalid_request_error", { message: "Require a JSON object." }));
    return;
  }
  if (body === null || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).some((key) => key !== "model" && key !== "aliases") ||
      body["model"] !== "qwen3-30b-instruct" || !Array.isArray(body["aliases"]) ||
      body["aliases"].length === 0 || body["aliases"].length > 128 ||
      body["aliases"].some((alias) => typeof alias !== "string" || alias.length === 0 || alias.length > 128)) {
    sendError(res, makeError("invalid_request_error", { message: "Require the reviewed Qwen model and 1–128 customer key aliases." }));
    return;
  }
  try {
    const result = grantExistingChatModelToCustomerKeys(body["aliases"] as string[], body["model"]);
    deps.sendJson(res, 200, { model: body["model"], ...result });
  } catch (err) {
    if (!(err instanceof InvalidExistingChatModelGrantError)) throw err;
    sendError(res, makeError("invalid_request_error", { message: "Inactive, duplicate, non-customer, or missing key alias." }));
  }
}

/**
 * INFER-638: the admin admission view shows a model only when it is a server-owned id: the trusted
 * backend catalogue or a model this gateway is configured to serve. Anything else is "unknown".
 */
export function adminTrustedModel(cfg: HomeserverConfig): (model: string) => boolean {
  const configured = new Set<string>([
    ...configuredDelegateModelIds(cfg),
    cfg.codeLoopModel,
    ...cfg.systemOneModels,
    ...cfg.embeddingModels,
    ...(cfg.evalCpuModels ?? []).map((m) => m.id),
    ...IMAGE_MODEL_IDS,
    ...transcriptionModelsFor(cfg),
  ]);
  // peek, not get: reading the view must never start a catalogue refresh (a backend call).
  const catalogue = peekTrustedCatalogue();
  return (model) => catalogue.has(model) || configured.has(model);
}

/**
 * INFER-638: content-blind view of queued/running async jobs for `GET /admin/admission`. A store
 * that is switched off reports so; stores that cannot be listed cheaply are named under
 * `notCovered`. Their GPU work still shows in the admission slots while it runs.
 */
export function adminAsyncJobs(
  cfg: HomeserverConfig,
  askJobStore: AskJobStoreHandle | undefined,
  delegateJobs: DelegateJobQueue | undefined,
): {
  ask: { enabled: boolean; jobs: Array<{ id: string; state: string; tasks: number; done: number; failed: number; queuePosition: number | null; createdAt: string; startedAt: string | null; client: string | null }> };
  image: { enabled: boolean; total: number; jobs: ReturnType<typeof listActiveImageJobs>["jobs"] };
  delegate: { enabled: boolean; jobs: ReturnType<DelegateJobQueue["activeJobs"]> };
  notCovered: Array<{ store: string; reason: string }>;
} {
  const askEnabled = cfg.askJobs === "on" && askJobStore !== undefined;
  const imageEnabled = cfg.imageUrl !== "";
  return {
    ask: {
      enabled: askEnabled,
      jobs: askEnabled
        ? askJobStore.activeAcrossOwners().map((job) => ({
            id: job.job_id,
            state: job.state,
            tasks: job.task_count,
            done: job.done,
            failed: job.failed,
            queuePosition: job.queue_position,
            createdAt: job.created_at,
            startedAt: job.started_at,
            client: job.client,
          }))
        : [],
    },
    image: imageEnabled ? imageJobsView(listActiveImageJobs(), adminTrustedModel(cfg)) : { enabled: false, total: 0, jobs: [] },
    // Listed also when submission is switched off: accepted jobs still run.
    delegate: { enabled: cfg.delegateJobs === "on" && delegateJobs !== undefined, jobs: delegateJobs?.activeJobs() ?? [] },
    notCovered: [
      { store: "code_loop", reason: "durable per-run files on disk; each turn appears in slots as route chat" },
      { store: "render", reason: "owned by the separate krutrok render runner; not a gateway GPU slot" },
    ],
  };
}

/** INFER-753: the gateway's own part of `GET /ops/queue`; names no key, and no caller but an owner's project label. */
export function gatewayQueueState(
  cfg: HomeserverConfig,
  controller: AdmissionController,
  askJobStore: AskJobStoreHandle | undefined,
  delegateJobs: DelegateJobQueue | undefined,
  window: ExclusiveMaintenanceWindow | undefined,
): GatewayQueueState {
  const jobs = adminAsyncJobs(cfg, askJobStore, delegateJobs);
  const occupancy = controller.occupancy(adminTrustedModel(cfg));
  const evidence = window?.status() ?? null;
  return {
    ask: jobs.ask.jobs,
    delegate: jobs.delegate.jobs,
    image: jobs.image,
    codeLoopActive: isCodeLoopActive(),
    modelCalls: {
      running: currentM5InflightRequests(),
      waiting: occupancy.queuedTotal + occupancy.lanes.reduce((sum, lane) => sum + lane.queuedTotal, 0),
    },
    modelHold: occupancy.modelHold,
    maintenance: { scope: occupancy.maintenance, startedAt: evidence?.startedAt ?? null, expiresAt: evidence?.expiresAt ?? null },
  };
}

export function imageJobsView(
  list: ReturnType<typeof listActiveImageJobs>,
  trusted: (model: string) => boolean,
): { enabled: true; total: number; jobs: ReturnType<typeof listActiveImageJobs>["jobs"] } {
  // Persisted labels are re-checked on read, like the slots: only server-owned ids are shown.
  return { enabled: true, total: list.total, jobs: list.jobs.map((j) => ({ ...j, model: trusted(j.model) ? j.model : "unknown" })) };
}

/** INFER-341: the closed route list of a `maintenance` key. The alias must match byte for byte. */
export function maintenanceRouteAllowed(method: string, path: string, ownAlias: string): boolean {
  if (path === "/healthz" || path === "/admin/models/grant-only") return method === "GET";
  if (path === "/admin/maintenance/window") return method === "GET" || method === "POST";
  return method === "DELETE" && path === `/admin/keys/${encodeURIComponent(ownAlias)}`;
}
