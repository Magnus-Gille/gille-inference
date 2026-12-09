/** Operator-side transport. The privileged supervisor receives only pipe acknowledgements. */
import type { Readable, Writable } from "node:stream";
import { parseGatewayBaseUrl } from "./halogen-gateway-url.js";
import { approvedInventory, readyModelIds, sameIds, type KrutrokProbeHealth, type KrutrokProtectedInventory } from "./krutrok-protected-state.js";
import {
  runMaintenanceWindowCommand,
  type MaintenanceWindowClientPlan,
  type MaintenanceWindowOpeningEvidence,
} from "./maintenance-window-client.js";

interface ProbeSupervisorProcess {
  requests: Readable;
  replies: Writable;
  completion: Promise<number>;
}

export interface KrutrokMaintenanceBridgeDependencies {
  apiKey: string;
  fetch: typeof fetch;
  approvedExpiresAt: string;
  approvedInventory: KrutrokProtectedInventory;
  now?: () => number;
  signal?: AbortSignal;
  /** Trusted owner-controlled launcher. No credential, token or callable HTTP API is passed. */
  startSupervisor(
    opened: MaintenanceWindowOpeningEvidence,
    signal: AbortSignal,
    deadlineAt: number,
  ): ProbeSupervisorProcess;
}

const MAX_FRAME = 32;
const MAX_ABORT_MS = 86_400_000;
const PROBE_WORK_AND_STOP_MS = 11_000;
type Request = "verify-prepare" | "verify-release" | "retire";

function reply(port: Writable, line: string): Promise<void> {
  return new Promise((resolve, reject) => {
    port.write(line, (error) => { if (error) reject(error); else resolve(); });
  });
}

/** Acknowledgements bind to the operation, so a delayed proof cannot acknowledge retirement. */
async function serveControl(
  process: ProbeSupervisorProcess,
  verify: () => Promise<string>,
  retire: () => Promise<void>,
): Promise<void> {
  let phase: Request = "verify-prepare";
  let partial = Buffer.alloc(0);
  for await (const chunk of process.requests) {
    if (!Buffer.isBuffer(chunk) || partial.length + chunk.length > MAX_FRAME) {
      throw new Error("probe control request exceeded its frame bound");
    }
    partial = Buffer.concat([partial, chunk]);
    const newline = partial.indexOf(10);
    if (newline < 0) continue;
    if (newline !== partial.length - 1) throw new Error("probe control requests must wait for acknowledgements");
    const frame = partial.subarray(0, newline).toString("latin1");
    partial = Buffer.alloc(0);
    const parsed = /^(verify-prepare|verify-release|retire) [0-9a-f]{16}$/.exec(frame);
    if (!parsed || parsed[0] !== frame) throw new Error("malformed probe control request");
    const request = parsed[1];
    if (request === "retire" && phase !== "verify-prepare") {
      await retire();
      await reply(process.replies, `${frame} ok\n`);
      return;
    }
    if (request !== phase || phase === "retire") throw new Error("probe control request was out of order");
    let digest: string;
    try {
      digest = await verify();
    } catch {
      // A refused release still permits the supervisor to stop, prove restoration and ask to retire.
      phase = "retire";
      await reply(process.replies, `${frame} refused\n`);
      continue;
    }
    phase = phase === "verify-prepare" ? "verify-release" : "retire";
    await reply(process.replies, request === "verify-prepare" ? `${frame} ok ${digest}\n` : `${frame} ok\n`);
  }
  throw new Error("probe supervisor disconnected before verified retirement");
}

export async function runKrutrokMaintenanceBridge(
  plan: Omit<MaintenanceWindowClientPlan, "command">,
  deps: KrutrokMaintenanceBridgeDependencies,
) {
  deps.signal?.throwIfAborted();
  const now = deps.now ?? Date.now;
  const approvedExpiry = Date.parse(deps.approvedExpiresAt);
  const baseUrl = parseGatewayBaseUrl(plan.baseUrl);
  const inventory = approvedInventory(deps.approvedInventory);
  const maximumWindowMs = (plan.ttlSeconds + plan.drainTimeoutSeconds + 10) * 1_000;
  if (!Number.isFinite(approvedExpiry) || !Number.isFinite(maximumWindowMs)
    || plan.ttlSeconds <= 0 || plan.ttlSeconds > 86_400 || plan.drainTimeoutSeconds <= 0
    || plan.drainTimeoutSeconds > 600 || now() + maximumWindowMs > approvedExpiry) {
    throw new Error("requested probe window exceeds the approved bounds");
  }
  let launchAttempted = false;
  let cleanupProved = false;
  return runMaintenanceWindowCommand({ ...plan, baseUrl, command: ["krutrok-gpu-accounting"] }, {
    apiKey: deps.apiKey,
    fetch: deps.fetch,
    now,
    signal: deps.signal,
    canReleaseWindow: () => !launchAttempted || cleanupProved,
    runChild: async (_command, opened, signal, deadlineAt, _verifyWindow, retireWindow, verifyProbe) => {
      const serverExpiry = Date.parse(opened.expiresAt);
      const timeout = Math.floor(serverExpiry - now());
      if (serverExpiry > approvedExpiry || timeout < 1 || timeout > MAX_ABORT_MS) {
        throw new Error("gateway returned a window outside the approved bounds");
      }
      if (!sameIds(readyModelIds(opened.runningModels), inventory.residentModels)) {
        throw new Error("exclusive window did not preserve the approved resident models");
      }
      const workSignal = deps.signal ? AbortSignal.any([signal, deps.signal]) : signal;
      workSignal.throwIfAborted();
      launchAttempted = true;
      const process = deps.startSupervisor(opened, workSignal, deadlineAt);
      const transportExpired = AbortSignal.timeout(timeout);
      let onExpiry: (() => void) | undefined;
      const expired = new Promise<never>((_, reject) => {
        onExpiry = () => reject(new Error("probe control window expired"));
        transportExpired.addEventListener("abort", onExpiry, { once: true });
      });
      const requireWorkReserve = (): void => {
        workSignal.throwIfAborted();
        if (deadlineAt - now() < PROBE_WORK_AND_STOP_MS) throw new Error("insufficient probe stop reserve");
      };
      let baselineOom: number | undefined;
      let baselineLeaseDigest: string | undefined;
      const verifyProtectedState = (observed: KrutrokProbeHealth, captureBaseline: boolean): void => {
        const imagesMatch = observed.imageModels === null || inventory.imageModels === null
          ? observed.imageModels === inventory.imageModels
          : sameIds(observed.imageModels, inventory.imageModels);
        if (!sameIds(observed.residentModels, inventory.residentModels) || !imagesMatch) {
          throw new Error("Krutrök probe observed protected model or image inventory drift");
        }
        if (baselineOom === undefined && captureBaseline) baselineOom = observed.oomKills;
        if (observed.oomKills !== baselineOom) {
          throw new Error("Krutrök probe could not verify unchanged protected OOM state");
        }
      };
      const verifyOwnedProbe = async (captureBaseline: boolean): Promise<string> => {
        const { health, leaseDigest } = await verifyProbe();
        verifyProtectedState(health, captureBaseline);
        if (baselineLeaseDigest === undefined && captureBaseline) baselineLeaseDigest = leaseDigest;
        if (leaseDigest !== baselineLeaseDigest) throw new Error("Krutrök probe lease recovery identity changed");
        return leaseDigest;
      };
      const verifyWithReserve = async (): Promise<string> => {
        requireWorkReserve();
        const digest = await verifyOwnedProbe(true);
        requireWorkReserve();
        return digest;
      };
      const control = serveControl(process, verifyWithReserve, async () => {
        // The trusted host peer proves local cleanup. The operator verifies protected gateway state.
        await verifyOwnedProbe(false);
        cleanupProved = true;
        await retireWindow((health) => verifyProtectedState(health, false));
      });
      try {
        const [, exitCode] = await Promise.race([Promise.all([control, process.completion]), expired]);
        return exitCode;
      } finally {
        if (onExpiry) transportExpired.removeEventListener("abort", onExpiry);
        process.requests.destroy();
        process.replies.destroy();
      }
    },
  });
}
