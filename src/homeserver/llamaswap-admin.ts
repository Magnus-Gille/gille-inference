/**
 * llama-swap backend adapter.
 *
 * llama-swap API (v227):
 *   GET  <origin>/v1/models        → {data:[{id,object,created,owned_by}]}
 *   GET  <origin>/running          → {running:[{model,state,cmd,proxy,ttl,...}]}
 *   POST <origin>/api/models/unload         → unload all (200 "OK")
 *   POST <origin>/api/models/unload/:id     → unload one
 *
 * There is no native load endpoint — a first POST /v1/chat/completions
 * auto-spawns the model. There is no download endpoint.
 *
 * Context-length is parsed from the running entry's `cmd` field:
 *   -c <N>  or  --ctx-size <N>
 */

import { backendInit } from "./backend-fetch.js";
import { loadConfig } from "./config.js";
import { isLoopbackOrigin, portFromRunningRow } from "./residency-generation.js";
import { dispatchHoldingLease } from "./host-memory-admission.js";
import { oneShotBody } from "./one-shot-body.js";
import {
  assertModelKey,
  assertGpu,
  type BackendActivityEvidence,
  type ModelInfo,
  type LoadOptions,
  type LoadResult,
  type RunningSnapshotEntry,
  type RunningSnapshotWithActivity,
  RunningSnapshotUnavailableError,
} from "./model-admin-contract.js";
import {
  currentTraceHeaders,
  recordReadinessObservation,
  traceModelArtifactIdentityFromServedModelCmd,
  updateCurrentTraceSpan,
  withTraceSpan,
  type TraceSpanFinish,
} from "./tracing.js";

export type { BackendActivityEvidence, ModelInfo, LoadOptions, LoadResult, RunningSnapshotEntry, RunningSnapshotWithActivity };
// Keep the adapter's public validation helpers available.
export { assertModelKey, assertGpu };

/** Derive the llama-swap origin from config. Strips trailing /v1 from lmStudioBaseUrl,
 *  or uses LLAMASWAP_BASE_URL if set. */
function getOrigin(): string {
  const override = process.env["LLAMASWAP_BASE_URL"];
  if (override) return override.replace(/\/$/, "");
  const base = loadConfig().lmStudioBaseUrl;
  return base.replace(/\/v1$/, "");
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 5000,
  // Optional caller cancellation. Unlike the header timer below it stays active through body
  // consumption, so a caller deadline also ends a response whose body stalls.
  signal?: AbortSignal,
): Promise<Response> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const headers = { ...(init.headers ?? {}), ...currentTraceHeaders() };
    return await fetch(url, {
      ...init,
      headers,
      signal: signal === undefined ? ctrl.signal : AbortSignal.any([ctrl.signal, signal]),
    });
  } finally {
    clearTimeout(t);
  }
}

/** Parse context length from a llama-server command string.
 *  Matches `-c <N>` or `--ctx-size <N>`. Returns null if not found. */
function parseCtxFromCmd(cmd: string | undefined | null): number | null {
  if (!cmd) return null;
  // Try -c <N> (short form used by llama-server)
  const shortM = /(?:^|\s)-c\s+(\d+)/.exec(cmd);
  if (shortM) return parseInt(shortM[1]!, 10);
  // Try --ctx-size <N>
  const longM = /(?:^|\s)--ctx-size\s+(\d+)/.exec(cmd);
  if (longM) return parseInt(longM[1]!, 10);
  return null;
}

interface LlamaSwapRunningEntry {
  model: string;
  state: string;
  cmd?: string;
  proxy?: string;
  ttl?: number;
  [key: string]: unknown;
}

type RunningProbeResult =
  | { ok: true; entries: LlamaSwapRunningEntry[]; finalUrl: string }
  | { ok: false; status: number };

function isRunningEntry(value: unknown): value is LlamaSwapRunningEntry {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.model === "string" &&
    entry.model.trim().length > 0 &&
    typeof entry.state === "string" &&
    entry.state.trim().length > 0 &&
    (entry.ttl === undefined || typeof entry.ttl === "number")
  );
}

/** Fetch /running, distinguishing an HTTP failure from a valid empty running list. */
async function fetchRunningProbe(origin: string, signal?: AbortSignal): Promise<RunningProbeResult> {
  const res = await fetchWithTimeout(`${origin}/running`, {}, 5000, signal);
  if (!res.ok) return { ok: false, status: res.status };
  const data = (await res.json()) as unknown;
  const running =
    typeof data === "object" && data !== null
      ? (data as { running?: unknown }).running
      : undefined;
  if (!Array.isArray(running) || !running.every(isRunningEntry)) {
    throw new RunningSnapshotUnavailableError(
      "llama-swap GET /running returned a malformed snapshot",
    );
  }
  // The URL that actually answered, after any redirect (INFER-557 binds rows to local processes).
  return { ok: true, entries: running, finalUrl: res.url };
}

/** Fetch /running; failures are unavailable, never an idle empty snapshot. */
async function fetchRunning(origin: string, signal?: AbortSignal): Promise<LlamaSwapRunningEntry[]> {
  return (await fetchRunningWithUrl(origin, signal)).entries;
}

async function fetchRunningWithUrl(origin: string, signal?: AbortSignal): Promise<{ entries: LlamaSwapRunningEntry[]; finalUrl: string }> {
  try {
    const probe = await fetchRunningProbe(origin, signal);
    if (!probe.ok) {
      throw new RunningSnapshotUnavailableError(
        `llama-swap GET /running returned ${probe.status}`,
        probe.status,
      );
    }
    return { entries: probe.entries, finalUrl: probe.finalUrl };
  } catch (error) {
    if (error instanceof RunningSnapshotUnavailableError) throw error;
    throw new RunningSnapshotUnavailableError("llama-swap running-model observation unavailable");
  }
}

function classifyLoadTrace(result: LoadResult): TraceSpanFinish | undefined {
  return result.ok ? undefined : { outcome: "error" };
}

/** List all configured models, merged with running state. */
export async function listModels(): Promise<ModelInfo[]> {
  const origin = getOrigin();
  const [modelsRes, running] = await Promise.all([
    fetchWithTimeout(`${origin}/v1/models`, {}, 5000),
    fetchRunning(origin),
  ]);
  if (!modelsRes.ok) throw new Error(`llama-swap GET /v1/models returned ${modelsRes.status}`);
  const data = (await modelsRes.json()) as { data?: Array<{ id: string; object?: string; created?: number; owned_by?: string }> };
  const runningMap = new Map(running.filter(r => r.state === "ready").map(r => [r.model, r]));

  return (data.data ?? []).map((m) => {
    const runEntry = runningMap.get(m.id);
    const loaded = runEntry !== undefined;
    const loadedContext = loaded ? (parseCtxFromCmd(runEntry!.cmd) ?? null) : null;
    return {
      key: m.id,
      type: "llm" as const,
      displayName: m.id,
      loaded,
      loadedContext,
      // quant / sizeBytes / paramsString / vision / toolUse / maxContextLength / bitsPerWeight
      // are not available from llama-swap — sparse-but-valid ModelInfo.
    };
  });
}

/** Return currently loaded models (state:"ready") with their parsed context lengths. */
export async function getLoaded(): Promise<Array<{ key: string; contextLength: number | null }>> {
  const origin = getOrigin();
  const running = await fetchRunning(origin);
  return running
    .filter((r) => r.state === "ready")
    .map((r) => ({ key: r.model, contextLength: parseCtxFromCmd(r.cmd) }));
}

/**
 * Return the exact `cmd` string llama-swap reports for the model currently serving `modelId`
 * (state:"ready"), or null when that model is not running. This is genuinely observed local
 * server state — the source evidence-identity.ts's `evidenceIdentityFromServedModelCmd` (#5)
 * hashes into the model-artifact/config-epoch identity fields. Never fabricated: a fetch failure
 * or an absent entry both surface as null, not a guessed value.
 */
export async function getRunningCmd(modelId: string): Promise<string | null> {
  const origin = getOrigin();
  const running = await fetchRunning(origin);
  const entry = running.find((r) => r.model === modelId && r.state === "ready");
  return entry?.cmd ?? null;
}

/** Return a sanitized read-only observation of all entries reported by /running. */
export async function getRunningSnapshot(
  signal?: AbortSignal,
  options: { withPorts?: boolean } = {},
): Promise<RunningSnapshotEntry[]> {
  const origin = getOrigin();
  const { entries: running, finalUrl } = await fetchRunningWithUrl(origin, signal);
  // Both the configured origin and the URL that answered must be local: a redirect could hand back
  // another host's snapshot (Codex round 3 on #564). An empty `url` (mocked fetch) is not local.
  const withPorts = options.withPorts === true && isLoopbackOrigin(origin) && isLoopbackOrigin(finalUrl);
  return running.map(({ model, state, ttl, proxy, cmd }) => {
    // Host-memory admission alone asks for each row's upstream port, which binds the row to its
    // process identity (INFER-557). Diagnostics keep the narrower model/state/TTL shape.
    // Only a local llama-swap's rows name local processes: a remote /running's loopback proxy is
    // that host's loopback (Codex round 2 on #564).
    const port = withPorts ? portFromRunningRow({ proxy, cmd }) : null;
    return {
      model,
      state,
      ttlSeconds: typeof ttl === "number" ? ttl : null,
      ...(port !== null ? { port } : {}),
    };
  });
}

const SLOTS_PROBE_TIMEOUT_MS = 1_000;
const SLOTS_PROBE_MAX_BYTES = 512 * 1024;

/** Read a response body up to `maxBytes`; aborts and returns null when exceeded. */
async function readBoundedText(res: Response, maxBytes: number): Promise<string | null> {
  if (res.body === null) return null;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(merged);
}

/**
 * Probe one local llama-server `GET http://127.0.0.1:<port>/slots` endpoint without following
 * redirects or triggering any model load. Fails closed (null) on HTTP error (incl. 501 --no-slots),
 * timeout, redirect, oversized body, empty array, or non-boolean `is_processing`.
 */
async function probeLocalSlotsActiveCount(port: number, signal?: AbortSignal): Promise<number | null> {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), SLOTS_PROBE_TIMEOUT_MS);
  timer.unref?.();
  const combined = signal === undefined ? ctrl.signal : AbortSignal.any([ctrl.signal, signal]);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/slots`, {
      method: "GET",
      redirect: "error",
      signal: combined,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return null;
    }
    const raw = await readBoundedText(res, SLOTS_PROBE_MAX_BYTES);
    if (raw === null) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    let active = 0;
    for (const slot of parsed) {
      if (typeof slot !== "object" || slot === null || Array.isArray(slot)) return null;
      const isProcessing = (slot as Record<string, unknown>)["is_processing"];
      if (typeof isProcessing !== "boolean") return null;
      if (isProcessing) active += 1;
    }
    return active;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Return a sanitized `/running` snapshot paired with direct loopback `/slots` activity probes for
 * ready entries (INFER-376). Never probes llama-swap `/upstream/<model>/...` (which could load a
 * cold model), never probes non-ready entries, and never leaks ports, URLs, commands, or params.
 * With `onlyModel`, only that model's entries are probed and `backendActivity` describes them alone.
 */
export async function getRunningSnapshotWithActivity(
  signal?: AbortSignal,
  options: { onlyModel?: string } = {},
): Promise<RunningSnapshotWithActivity> {
  const origin = getOrigin();
  const { entries: rawEntries, finalUrl } = await fetchRunningWithUrl(origin, signal);
  const running: RunningSnapshotEntry[] = rawEntries.map(({ model, state, ttl }) => ({
    model,
    state,
    ttlSeconds: typeof ttl === "number" ? ttl : null,
  }));
  const activitySamplesByModel: RunningSnapshotWithActivity["activitySamplesByModel"] = Object.create(null);
  const readyIndices = rawEntries
    .map((entry, idx) => (
      entry.state === "ready" && (options.onlyModel === undefined || entry.model === options.onlyModel) ? idx : -1))
    .filter((idx) => idx >= 0);

  if (readyIndices.length === 0) {
    return {
      running,
      activitySamplesByModel,
      backendActivity: { status: "not_probed", coverage: null, observedAt: null },
    };
  }
  if (!isLoopbackOrigin(origin) || !isLoopbackOrigin(finalUrl)) {
    return {
      running,
      activitySamplesByModel,
      backendActivity: { status: "unavailable", coverage: null, observedAt: null },
    };
  }

  // Only probe ports uniquely owned across all running entries (fail closed on ambiguity).
  const portByIndex = rawEntries.map(({ proxy, cmd }) => portFromRunningRow({ proxy, cmd }));
  const portCounts = new Map<number, number>();
  for (const port of portByIndex) {
    if (port !== null) portCounts.set(port, (portCounts.get(port) ?? 0) + 1);
  }
  // If the same model appears twice as ready, fail closed unless every row for it probes cleanly.
  const readyCountsByModel = new Map<string, number>();
  for (const idx of readyIndices) {
    const m = rawEntries[idx]!.model;
    readyCountsByModel.set(m, (readyCountsByModel.get(m) ?? 0) + 1);
  }

  const probeResults = await Promise.all(
    readyIndices.map(async (idx) => {
      const model = rawEntries[idx]!.model;
      const port = portByIndex[idx] ?? null;
      if (port === null || portCounts.get(port) !== 1) {
        return { model, activeCount: null as number | null, observedAtMs: null as number | null };
      }
      const activeCount = await probeLocalSlotsActiveCount(port, signal);
      return {
        model,
        activeCount,
        observedAtMs: activeCount === null ? null : Date.now(),
      };
    }),
  );

  let succeeded = 0;
  let maxObservedAtMs: number | null = null;
  const byModel = new Map<string, Array<{ activeCount: number; observedAtMs: number }>>();
  for (const res of probeResults) {
    if (res.activeCount === null || res.observedAtMs === null) continue;
    succeeded += 1;
    if (maxObservedAtMs === null || res.observedAtMs > maxObservedAtMs) {
      maxObservedAtMs = res.observedAtMs;
    }
    const list = byModel.get(res.model) ?? [];
    list.push({ activeCount: res.activeCount, observedAtMs: res.observedAtMs });
    byModel.set(res.model, list);
  }

  for (const [model, samples] of byModel) {
    const expected = readyCountsByModel.get(model) ?? 0;
    const anyActive = samples.some((s) => s.activeCount > 0);
    if (samples.length === expected) {
      const totalActive = samples.reduce((sum, s) => sum + s.activeCount, 0);
      const newestMs = Math.max(...samples.map((s) => s.observedAtMs));
      activitySamplesByModel[model] = [{
        coverage: "all_backend_traffic",
        activeCount: totalActive,
        observedAtMs: newestMs,
      }];
    } else if (anyActive) {
      // Positive evidence is still decisive even if a sibling row failed to probe.
      const totalActive = samples.reduce((sum, s) => sum + s.activeCount, 0);
      const newestMs = Math.max(...samples.map((s) => s.observedAtMs));
      activitySamplesByModel[model] = [{
        coverage: "all_backend_traffic",
        activeCount: totalActive,
        observedAtMs: newestMs,
      }];
    }
  }

  const status: BackendActivityEvidence["status"] =
    succeeded === readyIndices.length ? "probed" : succeeded > 0 ? "partial" : "unavailable";
  return {
    running,
    activitySamplesByModel,
    backendActivity: {
      status,
      coverage: succeeded > 0 ? "all_backend_traffic" : null,
      observedAt: maxObservedAtMs === null ? null : new Date(maxObservedAtMs).toISOString(),
    },
  };
}

/** Unload a model by key (POST /api/models/unload/:id), or unload all (POST /api/models/unload). */
export async function unloadModel(
  modelKey?: string
): Promise<{ ok: boolean; message: string }> {
  if (modelKey !== undefined) assertModelKey(modelKey);
  const origin = getOrigin();
  const url = modelKey
    ? `${origin}/api/models/unload/${encodeURIComponent(modelKey)}`
    : `${origin}/api/models/unload`;
  try {
    const res = await fetchWithTimeout(url, { method: "POST" }, 10_000);
    if (res.status >= 400) {
      const body = await res.text().catch(() => "");
      return { ok: false, message: body || `HTTP ${res.status}` };
    }
    return { ok: true, message: modelKey ? `unloaded ${modelKey}` : "unloaded all" };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Load a model by triggering a warm-up chat completion.
 *
 * llama-swap has no native load endpoint; a first POST /v1/chat/completions
 * auto-spawns the model. The ctx/parallel/gpu/ttl options in LoadOptions are
 * IGNORED here — those are controlled by llama-swap's config.yaml, not by the caller.
 *
 * If the model is already running (state:"ready") this returns immediately with ok:true.
 */
export async function loadModel(
  modelKey: string,
  opts: LoadOptions = {}
): Promise<LoadResult> {
  let runningProbeFailed = false;
  return withTraceSpan("model_load", {}, async () => {
    // llama-swap owns startup settings; only the internal admission callback uses opts.
    assertModelKey(modelKey);
    const origin = getOrigin();
    const start = Date.now();

    // Check if already loaded. The probe is part of the model-load operation: thrown probe
    // failures retain the existing thrown/API behaviour, while HTTP failures are recorded and
    // the established warm-up fallback may continue. Both paths get a fixed, content-free
    // failure class and readiness observation.
    try {
      const probe = await fetchRunningProbe(origin);
      if (!probe.ok) {
        runningProbeFailed = true;
        const errorClass = "upstream_unavailable";
        updateCurrentTraceSpan({ errorClass });
        recordReadinessObservation("model", "failed", { errorClass });
      }
      const runningEntry = probe.ok
        ? probe.entries.find((r) => r.model === modelKey && r.state === "ready")
        : undefined;
      if (runningEntry) {
        const modelArtifactIdentity = traceModelArtifactIdentityFromServedModelCmd(runningEntry.cmd);
        const traceAttrs = modelArtifactIdentity ? { modelArtifactIdentity } : {};
        updateCurrentTraceSpan(traceAttrs);
        recordReadinessObservation("model", "ok", traceAttrs);
        return {
          ok: true,
          modelKey,
          identifier: modelKey,
          durationMs: Date.now() - start,
          message: "already loaded",
        };
      }
    } catch (err) {
      const errorClass = "upstream_unavailable";
      updateCurrentTraceSpan({ errorClass });
      recordReadinessObservation("model", "failed", { errorClass });
      throw err;
    }

    // Warm-up: a minimal chat completion triggers llama-swap to spawn the model.
    const cfg = loadConfig();
    const timeoutMs = cfg.callTimeoutMs ?? 300_000;
    const lease = await opts.beforeModelStart?.(modelKey, { callTimeoutMs: timeoutMs });
    try {
      // Hold the start lease until llama-swap answers (INFER-556): an HTTP answer or a proven
      // pre-send failure releases it; a timeout or reset keeps it to its deadline.
      // One warm-up POST per lease: neither a redirect nor a 421 may replay it (Codex round 2 on
      // #562, round 1 on #568).
      const once = oneShotBody(JSON.stringify({
        model: modelKey,
        messages: [{ role: "user", content: "." }],
        max_tokens: 1,
      }));
      const res = await dispatchHoldingLease(lease ?? null, () => fetchWithTimeout(
        `${origin}/v1/chat/completions`,
        backendInit({
          method: "POST",
          redirect: "manual",
          headers: { "content-type": "application/json", "content-length": once.contentLength },
          body: once.body,
          duplex: "half",
        } as RequestInit, timeoutMs),
        timeoutMs
      ));
      const durationMs = Date.now() - start;
      if (!res.ok) {
        updateCurrentTraceSpan({ errorClass: "upstream_unavailable" });
        recordReadinessObservation("model", "failed", { errorClass: "upstream_unavailable" });
        const msg = await res.text().catch(() => "");
        return { ok: false, modelKey, identifier: modelKey, durationMs, message: msg || `HTTP ${res.status}` };
      }
      recordReadinessObservation("model", "ok");
      return { ok: true, modelKey, identifier: modelKey, durationMs, message: "loaded" };
    } catch (err) {
      const durationMs = Date.now() - start;
      updateCurrentTraceSpan({ errorClass: "upstream_unavailable" });
      recordReadinessObservation("model", "failed", { errorClass: "upstream_unavailable" });
      return {
        ok: false,
        modelKey,
        identifier: modelKey,
        durationMs,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }, {
    surface: "model",
    classifyResult: (result) =>
      runningProbeFailed
        ? { outcome: "error", errorClass: "upstream_unavailable" }
        : classifyLoadTrace(result),
  });
}

/**
 * Ensure a model is loaded. If already running with state:"ready", returns a no-op success.
 * Otherwise delegates to loadModel() for a warm-up. minContext and opts are noted for
 * context checking but ctx is owned by llama-swap config — no reload is forced.
 */
export async function ensureLoaded(
  modelKey: string,
  _minContext?: number,
  opts: LoadOptions = {}
): Promise<LoadResult> {
  assertModelKey(modelKey);
  const origin = getOrigin();
  const start = Date.now();
  const running = await fetchRunning(origin);
  const entry = running.find((r) => r.model === modelKey && r.state === "ready");
  if (entry) {
    return {
      ok: true,
      modelKey,
      identifier: modelKey,
      durationMs: Date.now() - start,
      message: `already loaded`,
    };
  }
  return loadModel(modelKey, opts);
}

/**
 * Download a model — NOT supported by llama-swap.
 *
 * Returns a soft-unsupported result (ok:true, started:false) so the gateway does
 * not log a 500 for an intentionally-unsupported operation. Models must be
 * pre-downloaded and listed in llama-swap's config.yaml; restart llama-swap to pick
 * up new models.
 */
export async function downloadModel(
  modelKey: string,
  _opts?: { wait?: boolean; timeoutMs?: number }
): Promise<{ ok: boolean; started: boolean; message: string }> {
  assertModelKey(modelKey);
  return {
    ok: true,
    started: false,
    message:
      `downloadModel is not supported by llama-swap. ` +
      `Add the model to config.yaml and restart llama-swap.`,
  };
}
