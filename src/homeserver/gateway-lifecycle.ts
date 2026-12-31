import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { createAccessLogger, setDefaultLogger } from "./access-log.js";
import { startGatewayActivityPublisher } from "./activity-file.js";
import { AdmissionController } from "./admission.js";
import { warmCatalogue } from "./catalogue.js";
import { stopTransientCodeLoopUnit } from "./code-loop-cage.js";
import { sweepCodeLoopSandboxes } from "./code-loop.js";
import { loadConfig, type HomeserverConfig } from "./config.js";
import { getDb } from "../db.js";
import { DEFAULT_DELEGATE_JOB_LIMITS, DelegateJobQueue } from "./delegate-jobs.js";
import { startEnergyMeter } from "./energy.js";
import { makeError, sendError } from "./errors.js";
import { acquireGpuLease } from "./gpu-lease.js";
import { abandonedStartLeaseMs, StartLeaseRegistry, type HostMemoryAdmissionDeps } from "./host-memory-admission.js";
import { listActiveImageJobs, startImageWorker } from "./image-jobs.js";
import { SocketJobWindowHold } from "./job-window-hold.js";
import { listKeys } from "./keystore.js";
import { createLearningTaskCapabilityEpoch, type LearningTaskCapabilityEpoch } from "./learning-task-contract.js";
import { ExclusiveMaintenanceWindow, type MaintenanceWindowDependencies } from "./maintenance-window.js";
import { openAskJobs, type AskJobStoreHandle } from "./mcp.js";
import { currentM5InflightRequests, isCodeLoopActive, lastM5InferenceAt } from "./metrics.js";
import { getRunningSnapshot } from "./model-admin.js";
import { startModelLifecycleObserver } from "./model-lifecycle-observer.js";
import { ensureRequestLogSchema } from "./request-log.js";
import { readUpstreamGenerations } from "./residency-generation.js";
import { ensureRosterProposalSchema, expireRosterProposals, type RosterAdmissionDependencies } from "./roster-proposal.js";
import { unknownAliasRosterIds } from "./served-model-identity.js";
import { sseKeepaliveFor } from "./sse-keepalive.js";
import { StartLeaseFile } from "./start-lease-file.js";
import { countOverlappingStaticValues, effectiveStaticCounts, staticKeyStartupLine } from "./static-keys.js";
import { configureTaskExposureFingerprintKey, initializeTaskExposureRegistry, runTaskExposureBackfillChunked } from "./task-exposure.js";

// ─── Server ──────────────────────────────────────────────────────────────────────────

export interface GatewayHandle {
  /** The bound port (useful when HOMESERVER_PORT=0 picks an ephemeral port). */
  port: number;
  /** Stop the server (resolves when fully closed). */
  stop: () => Promise<void>;
}

export interface GatewayComposition {
  /** Test seam for the whole-host memory admission readers/log sink (#350). Production uses real host files. */
  hostMemoryAdmissionDependencies?: Partial<HostMemoryAdmissionDeps>;
  /**
   * Protected local provider for server-owned roster observations and registries.
   * The default is deliberately empty/fail-closed; deployment wrappers may inject
   * a private adapter without putting locators or registry material in source.
   */
  rosterAdmissionDependencies?: RosterAdmissionDependencies;
  /** Injectable only for deterministic maintenance-window tests. Production uses the canonical lease. */
  maintenanceWindowDependencies?: MaintenanceWindowDependencies;
  /** Test seam for the bounded, content-free dedicated user-bus transport probe. */
  codeLoopTransportProbe?: () => Promise<boolean>;
  /** Test seam for the activity file (INFER-681). Production uses the RuntimeDirectory, every 15 s. */
  activityFile?: { path: string; intervalMs: number };
}

export interface GatewayRegistryInitializers {
  initializeTaskExposureRegistry: typeof initializeTaskExposureRegistry;
  ensureRosterProposalSchema: typeof ensureRosterProposalSchema;
  expireRosterProposals: typeof expireRosterProposals;
}

/**
 * Initialize the independent startup registries before accepting traffic.
 * Keep their failure attribution separate: the recovery path for an incompatible
 * roster-proposal schema is different from the task-exposure registry path.
 */
export function initializeGatewayRegistries(
  initializers: GatewayRegistryInitializers = {
    initializeTaskExposureRegistry,
    ensureRosterProposalSchema,
    expireRosterProposals,
  },
  options?: { deferTaskExposureBackfill?: boolean; db?: ReturnType<typeof getDb> },
): void {
  try {
    if (options?.deferTaskExposureBackfill === true) {
      initializers.initializeTaskExposureRegistry(options.db, undefined, { deferBackfill: true });
    } else if (options?.db !== undefined) {
      initializers.initializeTaskExposureRegistry(options.db);
    } else {
      initializers.initializeTaskExposureRegistry();
    }
  } catch (err) {
    throw new Error(
      `Could not initialize task exposure registry: ${(err as Error).message}`,
      { cause: err },
    );
  }
  try {
    initializers.ensureRosterProposalSchema();
    initializers.expireRosterProposals();
  } catch (err) {
    throw new Error(
      `Could not initialize roster proposal registry: ${(err as Error).message}`,
      { cause: err },
    );
  }
}

export type GatewayRequestHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  cfg: HomeserverConfig,
  controller: AdmissionController,
  learningTaskCapabilityEpoch: LearningTaskCapabilityEpoch,
  rosterAdmissionDependencies?: RosterAdmissionDependencies,
  maintenanceWindow?: ExclusiveMaintenanceWindow,
  hostMemoryDeps?: HostMemoryAdmissionDeps,
  codeLoopTransportProbe?: () => Promise<boolean>,
  askJobStore?: AskJobStoreHandle,
  delegateJobs?: DelegateJobQueue,
) => Promise<void>;

export function startGatewayServer(requestHandler: GatewayRequestHandler, composition: GatewayComposition = {}): Promise<GatewayHandle> {
  const cfg = loadConfig();
  // #487: install the keyed exposure fingerprint key before traffic. Without a valid key the
  // per-call content-capture opt-out is neither advertised nor accepted (fail closed). Only the
  // status is logged, never the value.
  const exposureKeyStatus = configureTaskExposureFingerprintKey(cfg.exposureFingerprintKey);
  if (exposureKeyStatus !== "configured") {
    console.warn(
      `[content-capture] HOMESERVER_EXPOSURE_FINGERPRINT_KEY ${exposureKeyStatus === "invalid" ? "is shorter than 32 bytes" : "is not set"}; ` +
      "the per-call content-capture opt-out is unavailable.",
    );
  }
  let taskExposureDb: ReturnType<typeof getDb>;
  try {
    // Install independent task-exposure and roster-proposal registries before
    // the port accepts traffic; each preserves its own diagnostic cause.
    // Defer historical backfill until after server.listen() opens the port (INFER-649).
    taskExposureDb = getDb();
    initializeGatewayRegistries(undefined, { deferTaskExposureBackfill: true, db: taskExposureDb });
  } catch (err) {
    const wrapped = err instanceof Error && err.message.startsWith("Could not initialize ")
      ? err
      : new Error(`Could not initialize task exposure registry: ${(err as Error).message}`, { cause: err });
    return Promise.reject(wrapped);
  }
  if (cfg.requestLog === "on") {
    try {
      // Initialize the enabled collector once before the first history read. Keep the
      // read-only metadata route free of schema/index work on every doctor request.
      ensureRequestLogSchema();
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      const reason = ["SQLITE_ERROR", "SQLITE_READONLY", "SQLITE_BUSY", "SQLITE_LOCKED", "SQLITE_CANTOPEN", "SQLITE_IOERR", "SQLITE_CORRUPT"]
        .includes(String(code)) ? String(code) : "unknown";
      console.warn("Request-log initialization unavailable; inference history remains unavailable", { reason });
    }
  }
  const loopback =
    cfg.gatewayHost === "127.0.0.1" || cfg.gatewayHost === "localhost" || cfg.gatewayHost === "::1";
  // "No keys" now means no legacy keys AND no store keys.
  const noStoreKeys = listKeys().length === 0;
  // Static lists disabled by HOMESERVER_DISABLE_STATIC_KEYS cannot authenticate, so they do not
  // count as configured keys for the LAN-bind safety check. One content-free line (counts only).
  const staticCounts = {
    admin: cfg.adminApiKeys.length,
    user: cfg.apiKeys.length,
    monitor: cfg.monitorApiKeys.length,
    total: cfg.adminApiKeys.length + cfg.apiKeys.length + cfg.monitorApiKeys.length,
  };
  console.log(staticKeyStartupLine(staticCounts, cfg.disableStaticKeys));
  const sharedStatic = countOverlappingStaticValues([cfg.adminApiKeys, cfg.apiKeys, cfg.monitorApiKeys]);
  if (sharedStatic > 0) {
    console.warn(
      `[auth] ${sharedStatic} static credential value(s) are configured in more than one list; ` +
      "with HOMESERVER_DISABLE_STATIC_KEYS such a value is refused if ANY list containing it is disabled."
    );
  }
  const noKeys = effectiveStaticCounts(staticCounts, cfg.disableStaticKeys).total === 0 && noStoreKeys;

  if (noKeys && !loopback) {
    return Promise.reject(
      new Error(
        `Refusing to bind ${cfg.gatewayHost} with no API keys — set HOMESERVER_API_KEYS (and HOMESERVER_ADMIN_API_KEYS) or mint a key before exposing to the LAN.`
      )
    );
  }

  // Install a no-op access logger when logging is disabled (HOMESERVER_ACCESS_LOG=off).
  if (cfg.accessLog === "off") {
    setDefaultLogger(createAccessLogger(() => { /* no-op */ }));
  }

  const startLeaseRegistry = new StartLeaseRegistry(undefined, abandonedStartLeaseMs(cfg.hostMemoryAdmission.backendStartTimeoutSeconds));
  const startLeaseFile = cfg.hostMemoryAdmission.startLeasesFile === undefined ? undefined
    : new StartLeaseFile(cfg.hostMemoryAdmission.startLeasesFile, cfg.hostMemoryAdmission.modelBudgetBytes);
  if (startLeaseFile !== undefined) {
    // A released or new start is republished at once; expired ones are dropped by m5-jobd itself.
    startLeaseRegistry.onChange(() => { startLeaseFile.write(startLeaseRegistry.startLeases()); });
    startLeaseFile.write([]);
  }
  const hostMemoryDeps: HostMemoryAdmissionDeps = {
    // Ports are parsed only when the residency generation uses them (INFER-557).
    getRunning: (signal) => getRunningSnapshot(signal, { withPorts: cfg.hostMemoryAdmission.residencyGeneration === "procfs" }),
    // INFER-352: one start-lease registry for every admission path of this gateway. A lease the
    // holder never releases ends with its call: the upstream call timeout plus a margin, or
    // the abandoned-start bound after a call that ended without an answer (INFER-691).
    leases: startLeaseRegistry,
    // INFER-604: publish cold starts for the job queue's start fence when configured.
    ...(startLeaseFile === undefined ? {} : { startLeaseFile }),
    leaseTtlMs: cfg.callTimeoutMs + 30_000,
    // INFER-557: bind eviction credit to the upstream process identity when the operator opts in.
    ...(cfg.hostMemoryAdmission.residencyGeneration === "procfs"
      ? { readGenerations: (signal: AbortSignal) => readUpstreamGenerations({ signal }) }
      : {}),
    ...composition.hostMemoryAdmissionDependencies,
  };
  if (cfg.hostMemoryAdmission.mode === "enforce" && cfg.hostMemoryAdmission.residencyGeneration !== "procfs") {
    console.warn("[host-memory-admission] enforce without a residency generation keeps the same-id reload gap (ADR-008, INFER-557)");
  }
  const controller = new AdmissionController({
    maxInflight: cfg.maxInflight,
    ...(cfg.modelMaxInflight === undefined ? {} : { modelMaxInflight: cfg.modelMaxInflight }),
    ...(cfg.defaultModelMaxInflight === undefined ? {} : { defaultModelMaxInflight: cfg.defaultModelMaxInflight }),
    ownerQueueMaxMs: cfg.ownerQueueMaxMs,
    retryAfterAtCapSeconds: cfg.busyRetryAfterSeconds,
    maintenanceRetryAfterSeconds: cfg.maintenanceRetryAfterSeconds,
    maintenanceMode: cfg.maintenanceModeAtStart,
    startupExclusiveUntilMs: cfg.startupExclusiveUntilMs,
  });
  const maintenanceWindow = new ExclusiveMaintenanceWindow(
    controller,
    composition.maintenanceWindowDependencies ?? {
      acquireLease: (options) =>
        acquireGpuLease({
          ...options,
          dir: cfg.gpuLeaseDir,
          staleMs: cfg.gpuLeaseStaleMs,
          signal: options.signal,
          onLeaseLost: options.onLeaseLost,
        }),
      observeRunning: getRunningSnapshot,
      jobHold: new SocketJobWindowHold({ jobEnforce: cfg.hostMemoryAdmission.jobEnforce === true }),
    },
  );
  if (cfg.startupExclusiveUntilMs !== undefined && Date.now() < cfg.startupExclusiveUntilMs) {
    console.warn("Startup exclusive maintenance fence engaged; all inference admission refused until operator deadline.");
  } else if (cfg.maintenanceModeAtStart) {
    console.warn("⚠  bench/maintenance mode ENGAGED at startup — guest admission is refused (#108).");
  }

  // Start the single-slot diffusion worker only when an image sidecar is configured. When unset the
  // whole image surface is inert, so there is nothing to schedule. Runs restart-recovery on start.
  const imageWorker = cfg.imageUrl !== "" ? startImageWorker(cfg, controller) : null;

  // Process/configuration epoch for LearningTaskContract advertisements. Its secret rotates on
  // every gateway start, so cached preflight evidence from an earlier deployment fails closed.
  const learningTaskCapabilityEpoch = createLearningTaskCapabilityEpoch();

  // Warm the trusted-catalogue cache in the background so empty-allow-list (owner/admin) requests
  // get a per-model label from the first request onward. Fire-and-forget — never blocks startup,
  // and a failure just leaves the cache empty (→ "unknown" labels) until the next refresh.
  void warmCatalogue().then((roster) => {
    // INFER-343: alias keys must be roster IDs. A cold (empty) catalogue proves nothing, so stay
    // quiet then. Only keys matching a strict roster-ID pattern (no "/") are named, so a swapped
    // pair can never log a private path; anything else is reported as a count only. Served values
    // are never logged.
    if (roster.size === 0) return;
    const safe = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
    let unnamed = 0;
    for (const id of unknownAliasRosterIds(cfg.servedModelAliases, roster)) {
      if (safe.test(id)) {
        console.warn("[served-model-identity] HOMESERVER_SERVED_MODEL_ALIASES names a roster ID that is not in the roster:", id);
      } else {
        unnamed++;
      }
    }
    if (unnamed > 0) {
      console.warn(`[served-model-identity] HOMESERVER_SERVED_MODEL_ALIASES has ${unnamed} key(s) that are not roster IDs (not shown)`);
    }
    // INFER-604 / INFER-582: in enforce, jobEnforce, or shadow mode, warn at startup when served
    // models lack a declared budget (roster IDs only, never raw env values).
    if (
      cfg.hostMemoryAdmission.jobEnforce === true
      || cfg.hostMemoryAdmission.mode === "enforce"
      || cfg.hostMemoryAdmission.mode === "shadow"
    ) {
      const uncovered = [...roster].filter((id) => !cfg.hostMemoryAdmission.modelBudgetBytes.has(id));
      const named = uncovered.filter((id) => safe.test(id));
      if (uncovered.length > 0) {
        const enforcing = cfg.hostMemoryAdmission.jobEnforce === true || cfg.hostMemoryAdmission.mode === "enforce";
        const verb = enforcing ? "new starts will be refused while memory admission enforces" : "new starts will be refused if memory admission enforces";
        console.warn(`[host-memory-admission] ${uncovered.length} served model(s) have no HOMESERVER_HOST_MEMORY_MODEL_BUDGETS_GIB entry and ${verb}: ${named.join(", ")}${named.length < uncovered.length ? ` (+${uncovered.length - named.length} not shown)` : ""}`);
      }
    }
  }).catch(() => {
    // Advisory only; never affects startup.
  });

  // code_loop (#116): sweep at startup AND periodically. Source-bearing durable results must
  // expire without requiring a gateway restart; no-overlap keeps maintenance work bounded.
  let codeLoopSweepTimer: NodeJS.Timeout | null = null;
  if (cfg.codeLoop === "on") {
    const sweepCfg = { workroot: resolve(cfg.codeLoopWorkroot), retentionTtlMs: 24 * 60 * 60 * 1000 };
    const sweepDeps = {
      now: Date.now,
      // The helper derives the native user-manager transport and propagates real stop failures;
      // a sweep must never mark a still-running detached cage orphaned.
      stopUnit: (unit: string) => stopTransientCodeLoopUnit(unit),
    };
    let sweepInFlight = false;
    const sweepOnce = (): void => {
      if (sweepInFlight) return;
      sweepInFlight = true;
      void sweepCodeLoopSandboxes(sweepCfg, sweepDeps)
        .catch((err) => console.error("[code-loop] periodic sweep failed (ignored):", err))
        .finally(() => { sweepInFlight = false; });
    };
    sweepOnce();
    codeLoopSweepTimer = setInterval(sweepOnce, 60_000);
    codeLoopSweepTimer.unref();
  }
  // W5 proposals expire and disarm durably without requiring a caller, request,
  // or external observer. This timer is state-only and owns no model/routing
  // actuator. The startup sweep above covers restarts and downtime.
  const rosterProposalExpiryTimer = setInterval(() => {
    try {
      expireRosterProposals();
    } catch (err) {
      console.error("[roster-proposal] expiry sweep failed closed:", err);
    }
  }, 1_000);
  rosterProposalExpiryTimer.unref();
  const modelLifecycleObserver = startModelLifecycleObserver();
  // INFER-573: async ask jobs belong to this gateway instance (memory only, swept on a timer).
  const askJobs = openAskJobs();
  // INFER-63: durable `/delegate/jobs` receipts; the queue itself belongs to this instance.
  const delegateJobs = new DelegateJobQueue({ ...DEFAULT_DELEGATE_JOB_LIMITS, queueMaxMs: cfg.delegateJobQueueMaxMs });
  // INFER-681: tells m5-restart-guard whether a planned restart would interrupt work.
  const energy = startEnergyMeter(cfg.energy);
  const activityPublisher = startGatewayActivityPublisher(() => {
    const occupancy = controller.occupancy();
    const lanes = occupancy.lanes.reduce((sum, lane) => ({ inflight: sum.inflight + lane.inflight, queued: sum.queued + lane.queuedTotal }), { inflight: 0, queued: 0 });
    let asyncJobs: number | null = null;
    try {
      asyncJobs = (askJobs.store?.activeAcrossOwners().length ?? 0) + (cfg.imageUrl !== "" ? listActiveImageJobs(0).total : 0)
        + delegateJobs.activeCount()
        // A code_loop run can work for a long time without a request to a model.
        + (isCodeLoopActive() ? 1 : 0);
    } catch { /* unknown: the reader treats null as busy */ }
    return {
      lastInferenceAtMs: lastM5InferenceAt(),
      // Slots and the in-flight gauge cover different stages of a request, so take the larger.
      inflight: Math.max(occupancy.inflight + lanes.inflight, currentM5InflightRequests()),
      queued: occupancy.queuedTotal + lanes.queued,
      asyncJobs,
      modelHold: occupancy.modelHold !== null,
      maintenance: occupancy.maintenance,
    };
  }, composition.activityFile ?? {});
  if (activityPublisher === null) {
    console.log("[activity-file] no runtime directory; gateway activity is not published (INFER-681)");
  }

  const server: Server = createServer((req, res) => {
    void requestHandler(
      req,
      res,
      cfg,
      controller,
      learningTaskCapabilityEpoch,
      composition.rosterAdmissionDependencies,
      maintenanceWindow,
      hostMemoryDeps,
      composition.codeLoopTransportProbe,
      askJobs.store,
      delegateJobs,
    ).catch((err) => {
      // Never leak raw error detail (SQLite internals, stack traces, etc.) to the client.
      // Log the detail server-side; return a generic uniform envelope.
      console.error("[gateway] unhandled request error:", err);
      if (!res.headersSent || sseKeepaliveFor(res)?.committed) sendError(res, makeError("internal_error"));
      else res.end();
    });
  });

  return new Promise((resolve) => {
    server.listen(cfg.gatewayPort, cfg.gatewayHost, () => {
      // Only now is it certain that no other gateway serves this port and its jobs.
      try {
        const ended = delegateJobs.recover();
        if (ended > 0) console.warn(`[delegate-jobs] ended ${ended} job(s) interrupted by the last stop`);
      } catch (error) {
        console.error("[delegate-jobs] recovery failed:", error instanceof Error ? error.name : "unknown");
      }
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : cfg.gatewayPort;
      console.log(`home-server gateway on http://${cfg.gatewayHost}:${port}`);
      if (noKeys)
        console.warn(
          "⚠  No API keys configured (loopback only). Protected routes still require a bearer; mint the first key with the local CLI."
        );
      console.log(`   proxying inference upstream at ${cfg.lmStudioBaseUrl}`);
      // INFER-582: emit only after bind succeeds so a failed launch never overwrites the latest
      // serving gateway's startup config summary in shadow reports.
      console.log(JSON.stringify({
        event: "host_memory_admission_config",
        ts: new Date().toISOString(),
        mode: cfg.hostMemoryAdmission.mode,
        budgetCount: cfg.hostMemoryAdmission.modelBudgetBytes.size,
        reclaimCount: cfg.hostMemoryAdmission.modelReclaimBytes.size,
        reserveGiB: Math.round((cfg.hostMemoryAdmission.reserveBytes / 1024 ** 3) * 100) / 100,
        jobEnforce: cfg.hostMemoryAdmission.jobEnforce === true,
      }));
      const backfillAbort = new AbortController();
      const backfillTask = runTaskExposureBackfillChunked(taskExposureDb, undefined, {
        signal: backfillAbort.signal,
      }).catch((err) => {
        console.error("[task-exposure] deferred historical backfill failed:", err);
      });
      resolve({
        port,
        stop: async () => {
            backfillAbort.abort();
            if (imageWorker) imageWorker.stop();
            if (codeLoopSweepTimer !== null) clearInterval(codeLoopSweepTimer);
            clearInterval(rosterProposalExpiryTimer);
            activityPublisher?.stop();
            modelLifecycleObserver.stop();
            // Stop accepting new HTTP connections BEFORE draining async ask jobs (INFER-575),
            // and bound lingering keep-alive/streaming sockets so systemd shutdown never hangs.
            const stopped = new Promise<void>((r) => server.close(() => r()));
            const closeTimer = setTimeout(() => {
              try { server.closeAllConnections?.(); } catch { /* ignore */ }
            }, 15_000);
            closeTimer.unref?.();
            try {
              await Promise.all([askJobs.close(), delegateJobs.close()]);
              await backfillTask;
              await maintenanceWindow.shutdown();
              await stopped;
            } finally {
              clearTimeout(closeTimer);
              energy.stop();
            }
          },
      });
    });
  });
}
