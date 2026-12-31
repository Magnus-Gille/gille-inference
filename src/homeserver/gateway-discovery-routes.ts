import type { ServerResponse } from "node:http";
import type { AdmissionController } from "./admission.js";
import type { HomeserverConfig } from "./config.js";
import type { LogCtx, PrincipalContext } from "./gateway.js";
import type { HostMemoryAdmissionDeps, HostMemoryAdmissionMode, HostMemoryReadResult } from "./host-memory-admission.js";
import { getDb } from "../db.js";
import { describeCreditBalance } from "./account-balance.js";
import { describeCapturePolicy } from "./capture-policy.js";
import { CONTENT_CAPTURE_OPT_OUT_CONTRACT } from "./content-capture.js";
import { EMBEDDING_MODEL_ID, isEmbeddingModel } from "./embedding-request.js";
import { makeError, sendError } from "./errors.js";
import { evalCpuRunning } from "./eval-cpu-lane.js";
import { gatewayRelease } from "./gateway-release.js";
import { readAttestation, readRootOwnedFile } from "./grant-only-models.js";
import { readHostMemory, readOomKillCount, readPciDeviceGttUsed } from "./host-memory-admission.js";
import { IMAGE_MODEL_IDS } from "./image-request.js";
import { queryLatestSuccessfulM5InferenceAt } from "./inference-freshness.js";
import { ledgerReport, recentDelegations } from "./ledger.js";
import { isCodeLoopOwner } from "./mcp.js";
import { listModels } from "./model-admin.js";
import { snapshotQuota } from "./quota.js";
import { quotaScopeForPrincipal } from "./quota-error.js";
import { isSystemOneDecisionModel, systemOneModelContract } from "./systemone-request.js";
import { isKeyedExposureFingerprintAvailable } from "./task-exposure.js";

export interface DiscoveryRouteDeps {
  res: ServerResponse;
  cfg: HomeserverConfig;
  path: string;
  method: string;
  parsedUrl: URL;
  principal: PrincipalContext;
  lctx: LogCtx;
  controller: AdmissionController;
  hostMemoryDeps: HostMemoryAdmissionDeps;
  whisperModel: string;
  pianissimoModel: string;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  handleApiKeyUsage: (
    path: string,
    searchParams: URLSearchParams,
    res: ServerResponse,
    cfg: HomeserverConfig,
    principal: PrincipalContext,
    lctx: LogCtx,
  ) => void;
  systemOneGranted: (principal: PrincipalContext, model: string) => boolean;
  embeddingGranted: (principal: PrincipalContext, model: string) => boolean;
  embeddingSidecarReady: (cfg: HomeserverConfig) => Promise<boolean>;
  embeddingSidecarInputModalities: (cfg: HomeserverConfig) => Promise<string[] | null>;
  modelVisibleInDiscovery: (modelId: string, cfg: HomeserverConfig, principal: PrincipalContext) => boolean;
  readModelResidency: (
    includeAdminDetails: boolean,
    readMemory: () => Promise<HostMemoryReadResult>,
    admissionMode: HostMemoryAdmissionMode,
    readOom: () => Promise<number | null>,
    gpuSnapshot: () => ReturnType<AdmissionController["gpuSnapshot"]>,
    gpuAttributionConfig: {
      peakBytesByModel: ReadonlyMap<string, number>;
      gttMinBytesByModel: ReadonlyMap<string, number>;
      baselineBytes?: number;
      servingPciAddress?: string;
      readServingGttUsed: (pciAddress: string) => Promise<number | null>;
    },
    modelInFlight: (model: string) => number,
  ) => Promise<{ status?: string } & Record<string, unknown>>;
}

/**
 * Handles authenticated read-only discovery & introspection routes extracted from
 * `src/homeserver/gateway.ts` (INFER-712 stage 4):
 *   - GET /portal/me
 *   - GET /v1/api-keys/:id/usage
 *   - GET /portal/capture-policy
 *   - GET /models
 *   - GET /models/residency
 *   - GET /v1/models
 *   - GET /ledger
 *
 * Returns `true` if a route matched and was handled; `false` otherwise.
 */
export async function tryHandleDiscoveryRoute(deps: DiscoveryRouteDeps): Promise<boolean> {
  const {
    res,
    cfg,
    path,
    method,
    parsedUrl,
    principal,
    lctx,
    controller,
    hostMemoryDeps,
    whisperModel,
    pianissimoModel,
    sendJson,
    handleApiKeyUsage,
    systemOneGranted,
    embeddingGranted,
    embeddingSidecarReady,
    embeddingSidecarInputModalities,
    modelVisibleInDiscovery,
    readModelResidency,
  } = deps;

  if (path === "/portal/me" && method === "GET") {
    res.setHeader("cache-control", "no-store");
    const ownerAgent = isCodeLoopOwner(principal);
    let inferenceObservation: {
      source: "request_log";
      scope: "m5_global";
      status: "observed" | "none" | "disabled" | "unavailable";
      lastSuccessfulAt: string | null;
    } | undefined;
    if (ownerAgent) {
      const base = { source: "request_log" as const, scope: "m5_global" as const };
      if (cfg.requestLog === "off") {
        inferenceObservation = { ...base, status: "disabled", lastSuccessfulAt: null };
      } else {
        try {
          const lastSuccessfulAt = queryLatestSuccessfulM5InferenceAt(getDb());
          inferenceObservation = {
            ...base,
            status: lastSuccessfulAt === null ? "none" : "observed",
            lastSuccessfulAt,
          };
        } catch (error) {
          console.warn("[portal/me] inference observation unavailable:", error instanceof Error ? error.name : "unknown");
          inferenceObservation = { ...base, status: "unavailable", lastSuccessfulAt: null };
        }
      }
    }
    const explicitEmbeddingGrant = principal.embeddingModelAllowList.includes(EMBEDDING_MODEL_ID) ||
      principal.modelAllowList.includes(EMBEDDING_MODEL_ID);
    sendJson(res, 200, {
      ...(ownerAgent || explicitEmbeddingGrant ? { gateway: gatewayRelease } : {}),
      ...(ownerAgent ? { inferenceObservation } : {}),
      ...(isKeyedExposureFingerprintAvailable() ? { contentCaptureOptOut: CONTENT_CAPTURE_OPT_OUT_CONTRACT } : {}),
      alias: principal.alias,
      tier: principal.tier,
      scope: principal.scope,
      models: principal.modelAllowList,
      creditLimit: principal.creditLimit,
      creditsUsed: principal.creditsUsed,
      credits: describeCreditBalance(principal),
      quota: quotaScopeForPrincipal(principal) === "key" ? {
        scope: "key", snapshot: snapshotQuota(principal.alias, principal.limits),
        dailyResetsAt: new Date(new Date().setUTCHours(24, 0, 0, 0)).toISOString(),
        advisory: true, includesReservations: true,
      } : { scope: "shared_static_tier", snapshot: null, advisory: true, includesReservations: true },
      systemOne: { models: cfg.systemOneModels.filter(model => systemOneGranted(principal, model)).map(systemOneModelContract),
        reservation: "full_context_per_prompt_unless_enforced_input_token_limit",
        renewal: "manual_operator_topup", automaticReset: false },
      rpm: principal.limits.rpm,
      tpm: principal.limits.tpm,
    });
    lctx.status = 200;
    lctx.outcome = "ok";
    lctx.admission = "n/a";
    return true;
  }

  if (/^\/v1\/api-keys\/[^/]+\/usage$/.test(path) && method === "GET") {
    handleApiKeyUsage(path, parsedUrl.searchParams, res, cfg, principal, lctx);
    return true;
  }

  if (path === "/portal/capture-policy" && method === "GET") {
    res.setHeader("cache-control", "no-store");
    sendJson(res, 200, describeCapturePolicy({
      ownerRequestLog: cfg.ownerRequestLog,
      requestLog: cfg.requestLog,
      accessLog: cfg.accessLog,
      principal,
      optOutAvailable: isKeyedExposureFingerprintAvailable(),
      embeddingGranted: embeddingGranted(principal, EMBEDDING_MODEL_ID),
      now: new Date(),
    }));
    lctx.status = 200;
    lctx.outcome = "ok";
    lctx.admission = "n/a";
    return true;
  }

  if (path === "/models" && method === "GET") {
    res.setHeader("Cache-Control", "private, no-store");
    const models = (await listModels()).filter((model) =>
      !isEmbeddingModel(model.key) && modelVisibleInDiscovery(model.key, cfg, principal));
    if (embeddingGranted(principal, EMBEDDING_MODEL_ID) && await embeddingSidecarReady(cfg)) {
      models.push({ key: EMBEDDING_MODEL_ID, type: "embedding", displayName: "EmbeddingGemma 2",
        loaded: true, loadedContext: 8192 });
    }
    sendJson(res, 200, { models });
    lctx.status = 200;
    lctx.outcome = "ok";
    lctx.admission = "n/a";
    return true;
  }

  if (path === "/models/residency" && method === "GET") {
    if (!principal.isAdmin && !principal.isMonitor) {
      lctx.status = 403;
      lctx.outcome = "forbidden";
      lctx.errorClass = "route_not_allowed";
      sendError(
        res,
        makeError("route_not_allowed", {
          param: null,
          message: "Model residency requires an owner/admin or monitor key.",
        })
      );
      return true;
    }
    const residency = await readModelResidency(
      principal.isAdmin,
      hostMemoryDeps.readMemory ?? readHostMemory,
      cfg.hostMemoryAdmission.mode,
      hostMemoryDeps.readOomKillCount ?? readOomKillCount,
      () => controller.gpuSnapshot(),
      {
        peakBytesByModel: cfg.hostMemoryAdmission.modelBudgetBytes,
        gttMinBytesByModel: cfg.hostMemoryAdmission.gpuModelGttMinBytes ?? new Map(),
        baselineBytes: cfg.hostMemoryAdmission.gpuUnattributedBaselineBytes,
        ...(cfg.hostMemoryAdmission.gpuServingPciAddress === undefined
          ? {}
          : { servingPciAddress: cfg.hostMemoryAdmission.gpuServingPciAddress }),
        readServingGttUsed: hostMemoryDeps.readServingGttUsed ?? ((address) => readPciDeviceGttUsed(address)),
      },
      (model) => controller.modelInFlight(model),
    );
    const status = residency.status === "unavailable" ? 503 : 200;
    sendJson(res, status, residency);
    lctx.status = status;
    lctx.outcome = residency.status === "unavailable" ? "unavailable" : "ok";
    lctx.admission = "n/a";
    return true;
  }

  if (path === "/v1/models" && method === "GET") {
    res.setHeader("Cache-Control", "private, no-store");
    const all = (await listModels()).filter((model) => !isEmbeddingModel(model.key));
    const allow = principal.modelAllowList;
    const visible = all.filter((m) => {
      if (!isSystemOneDecisionModel(m.key, cfg.systemOneModels) && !isEmbeddingModel(m.key) &&
          allow.length > 0 && !allow.includes(m.key)) return false;
      return modelVisibleInDiscovery(m.key, cfg, principal);
    });
    const data: Array<Record<string, unknown>> = visible.map((m) => {
      const attestation = (cfg.grantOnlyModels ?? []).includes(m.key)
        ? readAttestation(cfg.modelAttestationDir ?? "", m.key, Date.now,
          (dir, file) => readRootOwnedFile(dir, file, cfg.modelAttestationOwnerUid ?? 0)) : null;
      return {
        id: m.key, object: "model", created: 0,
        owned_by: cfg.systemOneModels.includes(m.key) ? "home-gateway-systemone" :
          isEmbeddingModel(m.key) ? "home-gateway-embedding" : "home-gateway",
        ...(attestation === null ? {} : { attestation }),
      };
    });
    for (const evalModel of cfg.evalCpuModels ?? []) {
      const existing = data.findIndex((entry) => entry["id"] === evalModel.id);
      if (existing >= 0) data.splice(existing, 1);
      if (!modelVisibleInDiscovery(evalModel.id, cfg, principal)) continue;
      const attestation = readAttestation(cfg.modelAttestationDir ?? "", evalModel.id, Date.now,
        (dir, file) => readRootOwnedFile(dir, file, cfg.modelAttestationOwnerUid ?? 0));
      data.push({ id: evalModel.id, object: "model", created: 0, owned_by: "home-gateway-systemone",
        lane: "eval-cpu", available: evalCpuRunning(evalModel.socketPath), ...(attestation === null ? {} : { attestation }) });
    }
    const embeddingModalities = embeddingGranted(principal, EMBEDDING_MODEL_ID)
      ? await embeddingSidecarInputModalities(cfg) : null;
    if (embeddingModalities !== null) {
      const activeModalities = cfg.embeddingMediaEnabled &&
        ["image", "audio", "video"].every((item) => embeddingModalities.includes(item))
        ? ["text", "image", "audio", "video"] : ["text"];
      const embeddingEntry = { id: EMBEDDING_MODEL_ID, object: "model", created: 0,
        owned_by: "home-gateway-embedding",
        architecture: { input_modalities: activeModalities, output_modalities: ["embedding"] } };
      data.push(embeddingEntry);
    }
    if (allow.length === 0 || allow.includes(whisperModel)) {
      data.push({ id: whisperModel, object: "model", created: 0, owned_by: "home-gateway" });
    }
    if (cfg.pianissimoUrl !== "" && (allow.length === 0 || allow.includes(pianissimoModel))) {
      data.push({ id: pianissimoModel, object: "model", created: 0, owned_by: "home-gateway" });
    }
    if (cfg.imageUrl !== "") {
      for (const id of IMAGE_MODEL_IDS) {
        if (allow.length === 0 || allow.includes(id)) {
          data.push({ id, object: "model", created: 0, owned_by: "home-gateway" });
        }
      }
    }
    sendJson(res, 200, { object: "list", data });
    lctx.status = 200;
    lctx.outcome = "ok";
    lctx.admission = "n/a";
    return true;
  }

  if (path === "/ledger" && method === "GET") {
    if (!principal.isAdmin && !principal.isMonitor) {
      lctx.status = 403;
      lctx.outcome = "forbidden";
      lctx.errorClass = "route_not_allowed";
      sendError(
        res,
        makeError("route_not_allowed", {
          param: null,
          message: "The ledger requires an owner/admin or monitor key.",
        })
      );
      return true;
    }
    const includeShadow = ["1", "true"].includes(
      (parsedUrl.searchParams.get("includeShadow") ?? "").toLowerCase()
    );
    sendJson(res, 200, {
      report: ledgerReport(cfg.policy, { includeShadow }),
      recent: recentDelegations(20),
      includeShadow,
    });
    lctx.status = 200;
    lctx.outcome = "ok";
    lctx.admission = "n/a";
    return true;
  }

  return false;
}
