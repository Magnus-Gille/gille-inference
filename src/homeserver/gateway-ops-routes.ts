import type { ServerResponse } from "node:http";
import type { AdmissionController } from "./admission.js";
import type { HomeserverConfig } from "./config.js";
import type { LogCtx, PrincipalContext } from "./gateway.js";
import { getDb } from "../db.js";
import { getTrustedCatalogue } from "./catalogue.js";
import { makeError, sendError } from "./errors.js";
import { adminTrustedModel } from "./gateway-admin-handlers.js";
import { readHostDashboard, type HostModel } from "./host-dashboard.js";
import { acquireHostSnapshotSlot, isHostSnapshotReader, releaseSlotWhenSent } from "./host-snapshot.js";
import { IncidentWindowOptionsError, queryIncidentWindow } from "./incident-window.js";
import { currentM5InflightRequests } from "./metrics.js";
import { readQueueOverview, type GatewayQueueState } from "./queue-overview.js";
import { queryM5UsageSummary } from "./usage-summary.js";

export interface OpsRouteContext {
  path: string;
  method: string;
  parsedUrl: URL;
  res: ServerResponse;
  cfg: HomeserverConfig;
  principal: PrincipalContext;
  lctx: LogCtx;
  controller: AdmissionController;
  sendJson: (res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>) => void;
  readHostModels: (readModelInFlight: (model: string) => number) => Promise<HostModel[] | null>;
  gatewayQueueState: () => GatewayQueueState;
}

/**
 * Handles the `/ops/*` read-only operator routes (`/ops/incidents`, `/ops/host`,
 * `/ops/summary`, `/ops/queue`). Returns `true` if a route matched and was handled.
 */
export async function tryHandleOpsRoute(ctx: OpsRouteContext): Promise<boolean> {
  const { path, method } = ctx;
  if (method !== "GET") return false;

  if (path === "/ops/incidents") {
    handleOpsIncidents(ctx);
    return true;
  }
  if (path === "/ops/host") {
    await handleOpsHost(ctx);
    return true;
  }
  if (path === "/ops/summary") {
    handleOpsSummary(ctx);
    return true;
  }
  if (path === "/ops/queue") {
    await handleOpsQueue(ctx);
    return true;
  }
  return false;
}

function handleOpsIncidents(ctx: OpsRouteContext): void {
  const { parsedUrl, res, cfg, principal, lctx, sendJson } = ctx;
  // Same privacy floor as the task-exposure operator oracle: a real owner-admin only.
  if (!principal.isAdmin || principal.tier !== "owner" || principal.keyHash === null) {
    lctx.status = 403;
    lctx.outcome = "forbidden";
    lctx.errorClass = "route_not_allowed";
    lctx.admission = "n/a";
    sendError(res, makeError("route_not_allowed", { message: "Incident windows require a minted owner-admin key." }));
    return;
  }
  const query = parsedUrl.searchParams;
  const allowed = new Set(["from", "to", "limit"]);
  const unique = [...query.keys()];
  const valid = unique.every((name) => allowed.has(name)) && new Set(unique).size === unique.length;
  const from = query.get("from");
  const to = query.get("to");
  const limit = query.get("limit") ?? "100";
  if (!valid || from === null || to === null || ![from, to, limit].every((v) => /^\d{1,16}$/.test(v))) {
    lctx.status = 400;
    lctx.outcome = "bad_request";
    lctx.errorClass = "invalid_request_error";
    sendError(res, makeError("invalid_request_error", { message: "Invalid incident window." }));
    return;
  }
  let report;
  try {
    report = queryIncidentWindow(getDb(), {
      fromMs: Number(from),
      toMs: Number(to),
      limit: Number(limit),
      requestLogEnabled: cfg.requestLog === "on",
      knownModelIds: getTrustedCatalogue(),
    });
  } catch (error) {
    if (!(error instanceof IncidentWindowOptionsError)) throw error;
    lctx.status = 400;
    lctx.outcome = "bad_request";
    lctx.errorClass = "invalid_request_error";
    sendError(res, makeError("invalid_request_error", { message: "Invalid incident window." }));
    return;
  }
  res.setHeader("cache-control", "private, no-store");
  sendJson(res, 200, report);
  lctx.status = 200;
  lctx.outcome = "ok";
  lctx.admission = "n/a";
}

async function handleOpsHost(ctx: OpsRouteContext): Promise<void> {
  const { res, principal, lctx, controller, sendJson, readHostModels } = ctx;
  // INFER-601: the data behind GET /host. Same readers as a bare key on MCP host_snapshot: a
  // minted owner key with scope agent or admin (an OAuth token never gets past POST /mcp).
  lctx.admission = "n/a";
  const refuse = (): void => {
    lctx.status = 403;
    lctx.outcome = "forbidden";
    lctx.errorClass = "route_not_allowed";
    sendError(res, makeError("route_not_allowed", { param: null, message: "The host overview requires a minted owner key with scope agent or admin." }));
  };
  if (!isHostSnapshotReader(principal)) {
    refuse();
    return;
  }
  res.setHeader("cache-control", "private, no-store");
  const release = acquireHostSnapshotSlot();
  if (release === null) {
    lctx.status = 503;
    lctx.outcome = "busy";
    lctx.errorClass = "host_snapshot_busy";
    res.setHeader("retry-after", "5");
    sendJson(res, 503, { status: "busy" });
    return;
  }
  // Held until the read has settled, whatever the client does, and then until the response is
  // sent or its deadline passes, like host_snapshot.
  let report: Awaited<ReturnType<typeof readHostDashboard>>;
  let models: HostModel[] | null;
  try {
    [report, models] = await Promise.all([readHostDashboard(), readHostModels((model) => controller.modelInFlight(model))]);
  } catch (error) {
    release();
    throw error;
  }
  releaseSlotWhenSent(res, release);
  if (res.destroyed) {
    lctx.status = 499;
    lctx.outcome = "client_closed";
    lctx.errorClass = "client_closed";
    return;
  }
  // Revoked or narrowed while the files were read: the data is withheld.
  const still = principal.revalidate?.() ?? null;
  if (still === null || still.keyHash !== principal.keyHash || still.scope !== principal.scope) {
    refuse();
    return;
  }
  const ok = report.status === "ok";
  sendJson(res, ok ? 200 : 503, ok ? { ...report, models } : report);
  lctx.status = ok ? 200 : 503;
  lctx.outcome = ok ? "ok" : "error";
  if (!ok) lctx.errorClass = "host_observer_unavailable";
}

function handleOpsSummary(ctx: OpsRouteContext): void {
  const { res, cfg, principal, lctx, controller, sendJson } = ctx;
  if (!principal.isAdmin && !principal.isMonitor) {
    lctx.status = 403;
    lctx.outcome = "forbidden";
    lctx.errorClass = "route_not_allowed";
    lctx.admission = "n/a";
    sendError(
      res,
      makeError("route_not_allowed", {
        param: null,
        message: "The operations summary requires an owner/admin or monitor key.",
      }),
    );
    return;
  }
  const summary = queryM5UsageSummary(getDb(), {
    activeRequests: currentM5InflightRequests(),
    liveActivity: controller.liveActivity(adminTrustedModel(cfg)),
  });
  res.setHeader("cache-control", "private, no-store");
  sendJson(res, 200, summary);
  lctx.status = 200;
  lctx.outcome = "ok";
  lctx.admission = "n/a";
}

async function handleOpsQueue(ctx: OpsRouteContext): Promise<void> {
  const { res, principal, lctx, sendJson, gatewayQueueState } = ctx;
  // INFER-753: running and waiting work for Heimdall's M5 page, for the readers of /ops/summary.
  lctx.admission = "n/a";
  if (!principal.isAdmin && !principal.isMonitor) {
    lctx.status = 403;
    lctx.outcome = "forbidden";
    lctx.errorClass = "route_not_allowed";
    sendError(res, makeError("route_not_allowed", { param: null, message: "The queue overview requires an owner/admin or monitor key." }));
    return;
  }
  res.setHeader("cache-control", "private, no-store");
  // The snapshot is read under the same bound as host_snapshot; the small answer does not hold it.
  const release = acquireHostSnapshotSlot();
  if (release === null) {
    lctx.status = 503;
    lctx.outcome = "busy";
    lctx.errorClass = "host_snapshot_busy";
    res.setHeader("retry-after", "5");
    sendJson(res, 503, { status: "busy" });
    return;
  }
  let overview: Awaited<ReturnType<typeof readQueueOverview>>;
  try {
    overview = await readQueueOverview(gatewayQueueState);
  } finally {
    release();
  }
  sendJson(res, 200, overview);
  lctx.status = 200;
  lctx.outcome = "ok";
}
