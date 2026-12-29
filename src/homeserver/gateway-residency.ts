import type { AdmissionState } from "./admission.js";
import { attributeGpuMemory, type GpuAttribution } from "./gpu-attribution.js";
import type { HostModel } from "./host-dashboard.js";
import type { HostMemoryAdmissionMode, HostMemoryReadResult } from "./host-memory-admission.js";
import {
  getRunningSnapshot,
  getRunningSnapshotWithActivity,
  type BackendActivityEvidence,
  RunningSnapshotUnavailableError,
} from "./model-admin.js";
import { getCurrentModelLifecycleStartAtMsByModel } from "./model-lifecycle.js";
import {
  activitySamplesFor,
  classifyModelActivity,
  diagnoseModelResidency,
  type ModelActivitySample,
  type ModelResidencyDiagnostic,
  type ModelResidencyFacts,
} from "./model-residency.js";
import { getLatestSuccessfulModelUse, type LatestSuccessfulModelUse } from "./request-log.js";

export interface ModelResidencyResponseRow {
  model: string;
  state: string;
  ttl: number | null;
  classification: ModelResidencyDiagnostic["classification"];
  /** Active / idle / unknown, separate from residency: `ready` never means generating. */
  activity: ModelResidencyDiagnostic["activity"];
  lastUse:
    | Pick<LatestSuccessfulModelUse, "ts" | "route" | "outcome"> & { alias?: string | null }
    | null;
}

export type ModelResidencyResponse =
  | { models: ModelResidencyResponseRow[]; hostMemory: HostMemoryResponse; gpuAttribution: GpuAttribution; resourceEvidence: ResourceEvidence; activityEvidence: ActivityEvidence; status?: never }
  | { status: "unavailable"; resourceEvidence: ResourceEvidence; models?: never };

/**
 * Activity provenance for /models/residency (INFER-376). Gateway admission counters cover only
 * gateway-admitted traffic; direct loopback `/slots` probes cover all backend traffic on ready
 * llama-server entries (never calling llama-swap `/upstream/<model>/...`).
 */
export interface ActivityEvidence {
  gateway: {
    coverage: "gateway_admitted_only";
    perModel: true;
    inflight: number;
    ownerQueued: number;
    maintenance: "off" | "guest" | "exclusive";
    observedAt: string;
  };
  backend: BackendActivityEvidence;
}

export interface ResourceEvidence {
  admissionMode: HostMemoryAdmissionMode;
  oom: {
    status: "available" | "unknown";
    oomKillCount: number | null;
    observedAt: string | null;
  };
}

export interface HostMemoryResponse {
  status: "available" | "unknown";
  memTotalBytes: number | null;
  memAvailableBytes: number | null;
  cmaFreeBytes: number | null;
  gttUsedBytes: number | null;
  gttTotalBytes: number | null;
  /** Device-wide counters cannot be attributed to external models from these observations. */
  gttAccounting: "unattributed" | "unknown";
}

function narrowHostMemory(result: HostMemoryReadResult): HostMemoryResponse {
  if (!result.ok) {
    return {
      status: "unknown",
      memTotalBytes: null,
      memAvailableBytes: null,
      cmaFreeBytes: null,
      gttUsedBytes: null,
      gttTotalBytes: null,
      gttAccounting: "unknown",
    };
  }
  const { memory } = result;
  const hasGttCounters = memory.gttUsedBytes !== null && memory.gttTotalBytes !== null;
  return {
    status: "available",
    memTotalBytes: memory.memTotalBytes,
    memAvailableBytes: memory.memAvailableBytes,
    cmaFreeBytes: memory.cmaFreeBytes,
    gttUsedBytes: memory.gttUsedBytes,
    gttTotalBytes: memory.gttTotalBytes,
    gttAccounting: hasGttCounters ? "unattributed" : "unknown",
  };
}

export async function readHostMemoryForResidency(reader: () => Promise<HostMemoryReadResult>): Promise<HostMemoryResponse> {
  try {
    return narrowHostMemory(await reader());
  } catch (err) {
    // Diagnostics must remain content-blind and available even if the best-effort reader throws.
    const name = err instanceof Error ? err.name : typeof err;
    console.warn("[model-residency] host memory reader failed", /^[A-Za-z]{1,40}$/.test(name) ? name : "unknown");
    return narrowHostMemory({ ok: false, error: "host memory reader failed" });
  }
}

export async function readResourceEvidence(
  admissionMode: HostMemoryAdmissionMode,
  reader: () => Promise<number | null>,
): Promise<ResourceEvidence> {
  try {
    const oomKillCount = await reader();
    if (oomKillCount !== null && Number.isSafeInteger(oomKillCount) && oomKillCount >= 0) {
      return {
        admissionMode,
        oom: { status: "available", oomKillCount, observedAt: new Date().toISOString() },
      };
    }
  } catch {
    // OOM evidence is best effort and must not expose reader failures through HTTP or logs.
  }
  return { admissionMode, oom: { status: "unknown", oomKillCount: null, observedAt: null } };
}

/** Bound on the serving-GPU GTT read for attribution (INFER-355); a sysfs read is normally µs. */
const SERVING_GTT_READ_TIMEOUT_MS = 250;
/** The one outstanding serving-GPU GTT read, if any (it may outlive the request that started it). */
let servingGttReadInFlight: Promise<number | null> | null = null;

/** Bound on the second residency snapshot around the GTT read (INFER-355), body parsing included. */
const RESIDENCY_REOBSERVATION_TIMEOUT_MS = 2_000;

/** Read and narrow the content-blind model-residency diagnostic for the HTTP surface. */
/**
 * The optional attribution probe must not push a successful residency read past a caller's
 * deadline (the readiness journey allows 5 s for the whole request). It runs only while the
 * handler is inside this budget, and never longer than RESIDENCY_REOBSERVATION_TIMEOUT_MS.
 */
const RESIDENCY_ATTRIBUTION_BUDGET_MS = 2_500;

export async function readModelResidency(
  includeAlias: boolean,
  readMemory: () => Promise<HostMemoryReadResult>,
  admissionMode: HostMemoryAdmissionMode,
  readOom: () => Promise<number | null>,
  readAdmission: () => AdmissionState,
  attribution: {
    peakBytesByModel: ReadonlyMap<string, number>;
    gttMinBytesByModel: ReadonlyMap<string, number>;
    baselineBytes?: number;
    servingPciAddress?: string;
    readServingGttUsed: (pciAddress: string) => Promise<number | null>;
  },
  readModelInFlight?: (model: string) => number,
): Promise<ModelResidencyResponse> {
  const handlerStartedAtMs = performance.now(); // monotonic: a clock rewind must not extend the budget
  const resourceEvidence = await readResourceEvidence(admissionMode, readOom);
  let snapshot: Awaited<ReturnType<typeof getRunningSnapshotWithActivity>>;
  try {
    snapshot = await getRunningSnapshotWithActivity();
  } catch (error) {
    if (error instanceof RunningSnapshotUnavailableError) {
      // An unavailable observation is not an idle backend. Keep the response safe and
      // explicit so consumers do not infer that no models are resident.
      return { status: "unavailable", resourceEvidence };
    }
    throw error;
  }
  const running = snapshot.running;
  const nowMs = Date.now();
  const models = [...new Set(running.map((entry) => entry.model))];
  const lastUseByModel = Object.fromEntries(
    models.map((model) => [model, getLatestSuccessfulModelUse("m5", model)] as const)
  ) as Record<string, LatestSuccessfulModelUse | null>;
  const lifecycleStartAtMsByModel = getCurrentModelLifecycleStartAtMsByModel(models);
  const activitySamplesByModel: Record<string, ModelActivitySample[]> = Object.create(null);
  const activeCountByModel: Record<string, number> = Object.create(null);
  for (const model of models) {
    const backendSamples = Object.hasOwn(snapshot.activitySamplesByModel, model)
      ? snapshot.activitySamplesByModel[model]!
      : [];
    const gwActive = readModelInFlight === undefined ? null : Math.max(0, Math.floor(readModelInFlight(model)));
    const samples = activitySamplesFor(snapshot, model, gwActive, nowMs);
    if (samples.length > 0) activitySamplesByModel[model] = samples;
    const backendSample = backendSamples[0];
    if (backendSample !== undefined) activeCountByModel[model] = backendSample.activeCount;
    else if (gwActive !== null && gwActive > 0) activeCountByModel[model] = gwActive;
  }
  const facts: ModelResidencyFacts = {
    lastUseAtMsByModel: Object.fromEntries(
      models.flatMap((model) => {
        const use = lastUseByModel[model];
        return use === null ? [] : [[model, use.ts]];
      })
    ),
    lifecycleStartAtMsByModel,
    activeCountByModel,
    activitySamplesByModel,
  };
  const modelsOutput = diagnoseModelResidency({ running, facts, nowMs }).map((diagnostic) => {
    const use = lastUseByModel[diagnostic.model];
    return {
      model: diagnostic.model,
      state: diagnostic.state,
      ttl: diagnostic.ttlSeconds,
      classification: diagnostic.classification,
      activity: diagnostic.activity,
      lastUse:
        use === undefined || use === null
          ? null
          : includeAlias
            ? { ts: use.ts, alias: use.alias, route: use.route, outcome: use.outcome }
            : { ts: use.ts, route: use.route, outcome: use.outcome },
    };
  });
  const hostMemory = await readHostMemoryForResidency(readMemory);
  // GPU attribution reads only the configured serving GPU: the host-memory pair is the first
  // readable card, which on a multi-GPU host need not be the one serving the models. The read is
  // capped by what is left of the attribution budget, and at most one is outstanding: a stalled
  // sysfs read keeps its filesystem worker until it settles, so overlapping callers get unknown
  // instead of starting another blocked read.
  let servingGttUsed: number | null = null;
  const gttBudgetMs = Math.min(
    SERVING_GTT_READ_TIMEOUT_MS,
    RESIDENCY_ATTRIBUTION_BUDGET_MS - (performance.now() - handlerStartedAtMs),
  );
  if (attribution.servingPciAddress !== undefined && gttBudgetMs > 0 && servingGttReadInFlight === null) {
    const read = Promise.resolve()
      .then(() => attribution.readServingGttUsed(attribution.servingPciAddress!))
      .catch(() => null);
    servingGttReadInFlight = read;
    void read.finally(() => {
      if (servingGttReadInFlight === read) servingGttReadInFlight = null;
    });
    let gttTimer: NodeJS.Timeout | undefined;
    try {
      servingGttUsed = await Promise.race([
        read,
        new Promise<null>((resolve) => {
          gttTimer = setTimeout(() => resolve(null), gttBudgetMs);
          gttTimer.unref?.();
        }),
      ]);
    } finally {
      if (gttTimer !== undefined) clearTimeout(gttTimer);
    }
  }
  // Re-observe residency after the counter read so a swap during the read is not attributed.
  let runningAfter: Awaited<ReturnType<typeof getRunningSnapshot>> | null = null;
  const probeBudgetMs = Math.min(
    RESIDENCY_REOBSERVATION_TIMEOUT_MS,
    RESIDENCY_ATTRIBUTION_BUDGET_MS - (performance.now() - handlerStartedAtMs),
  );
  if (servingGttUsed !== null && probeBudgetMs > 0) {
    // The deadline covers the whole call including body parsing: fetchWithTimeout stops timing
    // once headers arrive, and a stalled body must not withhold the diagnostic already gathered.
    const probe = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      runningAfter = await Promise.race([
        getRunningSnapshot(probe.signal),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            probe.abort();
            reject(new Error("residency re-observation timed out"));
          }, probeBudgetMs);
          timer.unref?.();
        }),
      ]);
    } catch {
      runningAfter = null;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      // A non-2xx answer returns before its body is read; abort so no connection is left open.
      probe.abort();
    }
  }
  const gpuAttribution = attributeGpuMemory({
    servingDeviceBound: attribution.servingPciAddress !== undefined,
    gttUsedBytes: servingGttUsed,
    residentBefore: running,
    residentAfter: runningAfter,
    peakBytesByModel: attribution.peakBytesByModel,
    gttMinBytesByModel: attribution.gttMinBytesByModel,
    ...(attribution.baselineBytes === undefined ? {} : { baselineBytes: attribution.baselineBytes }),
  });
  const admission = readAdmission();
  const activityEvidence: ActivityEvidence = {
    gateway: {
      coverage: "gateway_admitted_only",
      perModel: true,
      inflight: admission.inflight,
      ownerQueued: admission.ownerQueued,
      maintenance: admission.maintenanceMode === true ? (admission.maintenanceScope ?? "guest") : "off",
      observedAt: new Date(nowMs).toISOString(),
    },
    backend: snapshot.backendActivity,
  };
  return { models: modelsOutput, hostMemory, gpuAttribution, resourceEvidence, activityEvidence };
}

/** Bound on the live model observation behind GET /ops/host; past it the models are unknown. */
const HOST_MODELS_TIMEOUT_MS = 2_500;

/** Loaded models and whether each is working, for GET /ops/host (INFER-376); null when unknown. */
export async function readHostModels(readModelInFlight: (model: string) => number): Promise<HostModel[] | null> {
  try {
    const snapshot = await getRunningSnapshotWithActivity(AbortSignal.timeout(HOST_MODELS_TIMEOUT_MS));
    const nowMs = Date.now();
    return [...new Map(snapshot.running.map((entry) => [entry.model, entry])).values()].map(({ model, state }) => {
      const activity = classifyModelActivity(activitySamplesFor(snapshot, model, readModelInFlight(model), nowMs), nowMs);
      return { model, state, activity: activity.state, active_count: activity.activeCount };
    });
  } catch (error) {
    // The page shows "unknown"; the log keeps only the error class, never a backend message.
    console.warn("[ops-host] model observation failed", error instanceof Error ? error.name : "unknown");
    return null;
  }
}
