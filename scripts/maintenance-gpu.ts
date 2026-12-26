#!/usr/bin/env tsx
/**
 * Run one owner-approved GPU job as a transient system unit inside its own exclusive maintenance
 * window (INFER-599). See docs/gpu-window-launcher.md. The admin key comes only from
 * M5_MAINTENANCE_KEY and reaches neither sudo nor the job.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { parseHostSample } from "../src/homeserver/gate-b-calibration.js";
import {
  gpuUnitLaunch,
  GpuLaunchError,
  parseGpuLaunchArgs,
  runGpuUnitInWindow,
  unitRuntimeSeconds,
  abortBeforeExpirySeconds,
  type GpuLaunchOutcome,
  type GpuUnitIdentity,
} from "../src/homeserver/gpu-window-launcher.js";
import { unitIsGone } from "../src/homeserver/gpu-unit-guard.js";
import { captureCommand, localUnitReader } from "../src/homeserver/gpu-unit-reader.js";
import { parseGatewayBaseUrl } from "../src/homeserver/halogen-gateway-url.js";
import { childEnvironmentWithoutMaintenanceKey } from "../src/homeserver/maintenance-window-client.js";
import { runningSnapshot, unloadAll } from "../src/homeserver/strix-residency.js";

const LLAMA_SWAP = "http://127.0.0.1:8091";
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function identity(): Promise<GpuUnitIdentity> {
  const me = userInfo();
  const group = (await readFile("/etc/group", "utf8")).split("\n").map((l) => l.split(":")).find((f) => f[2] === String(me.gid))?.[0];
  if (group === undefined) throw new Error("the caller's primary group has no name");
  return { user: me.username, uid: me.uid, group, path: `${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin` };
}

/** One tiny request per model; llama-swap loads it. Then all of them must be ready together. */
async function restoreResidents(models: string[], signal: AbortSignal): Promise<void> {
  for (const model of models) {
    const response = await fetch(`${LLAMA_SWAP}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "user", content: "Reply with exactly OK." }], max_tokens: 2, temperature: 0 }),
      signal,
    });
    await response.arrayBuffer();
    if (!response.ok) throw new Error(`loading ${model} returned HTTP ${response.status}`);
  }
  const ready = new Set((await runningSnapshot(LLAMA_SWAP)).filter((e) => e.state === "ready").map((e) => e.model));
  const missing = models.filter((m) => !ready.has(m));
  if (missing.length > 0) throw new Error(`not resident after restoration: ${missing.join(", ")}`);
}

async function main(): Promise<void> {
  const plan = parseGpuLaunchArgs(process.argv.slice(2), process.cwd());
  // The unit runs on this machine, so only this machine's gateway can fence it.
  parseGatewayBaseUrl(plan.baseUrl);
  const who = await identity();
  const runId = randomBytes(4).toString("hex");
  if (plan.dryRun) {
    const now = Date.now();
    const runtimeSeconds = unitRuntimeSeconds(now + (plan.ttlSeconds - abortBeforeExpirySeconds(plan)) * 1_000, now);
    const launch = gpuUnitLaunch({ plan, identity: who, runId, commandFile: "<private command file>", runtimeSeconds, now });
    console.log(JSON.stringify({ dryRun: true, baseUrl: plan.baseUrl, ttlSeconds: plan.ttlSeconds, unloadResidents: plan.unloadResidents, longestRuntimeSeconds: runtimeSeconds, unit: launch.unit, start: ["sudo", ...launch.argv], command: plan.command }, null, 2));
    return;
  }
  if (process.platform !== "linux") throw new Error("the GPU launcher runs only on the M5 itself");
  const apiKey = process.env["M5_MAINTENANCE_KEY"] ?? "";
  if (apiKey === "") throw new Error("M5_MAINTENANCE_KEY is required");
  const env = childEnvironmentWithoutMaintenanceKey(process.env);
  if ((await captureCommand("/usr/bin/sudo", ["-k", "-n", "/usr/bin/true"], env)).code !== 0) {
    // -k ignores a cached password: it is tied to the terminal, and the unit is started without one.
    throw new Error("this account needs passwordless sudo (no window was opened)");
  }

  const termination = new AbortController();
  // Stays installed until exit: a second signal must not cut the stop and its proof short.
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(s, () => termination.abort(new Error(`interrupted by ${s}`)));
  }
  // A closed terminal or a dead `tee` must not end this process before the unit is proven gone.
  for (const stream of [process.stdout, process.stderr]) stream.on("error", () => undefined);
  const reader = localUnitReader(env);
  const log = (line: string): void => console.error(`[maintenance:gpu] ${line}`);
  log(`launcher pid ${process.pid}; stop the job with Ctrl-C or: kill ${process.pid}`);
  let failure: GpuLaunchError | null = null;
  const outcome: GpuLaunchOutcome = await runGpuUnitInWindow(plan, {
    apiKey,
    fetch,
    identity: who,
    runId,
    termination: termination.signal,
    log,
    now: Date.now,
    sleep,
    startClient: (argv) => new Promise((resolve, reject) => {
      // Own session: Ctrl-C reaches only this launcher, which then stops the unit in order.
      const child = spawn("/usr/bin/sudo", argv, { stdio: ["ignore", "inherit", "inherit"], env, detached: true });
      child.once("error", reject);
      child.once("exit", (code, signal) => (code === null ? reject(new Error(`the start client was killed by ${signal}`)) : resolve(code)));
    }),
    requestStop: async (unit) => {
      const { code } = await captureCommand("/usr/bin/sudo", ["-n", "/usr/bin/systemctl", "stop", "--no-block", unit], env);
      if (code !== 0) throw new Error(`systemctl stop ${unit} exited ${code}`);
    },
    unitIsGone: (unit) => unitIsGone(unit, reader),
    writeCommandFile: async (command) => {
      const path = join(await mkdtemp(join(tmpdir(), "gille-gpu-")), "command");
      await writeFile(path, command.map((a) => `${a}\0`).join(""), { mode: 0o600, flag: "wx" });
      return path;
    },
    removeCommandFile: (path) => rm(dirname(path), { recursive: true, force: true }),
    readHost: async () => {
      const [meminfo, vmstat] = await Promise.all([readFile("/proc/meminfo", "utf8"), readFile("/proc/vmstat", "utf8")]);
      const sample = parseHostSample(Date.now(), meminfo, null, vmstat, null);
      return { usableBytes: sample.usableBytes, oomKill: sample.oomKill };
    },
    unloadResidents: async (signal) => {
      signal.throwIfAborted();
      await unloadAll(LLAMA_SWAP);
      signal.throwIfAborted();
    },
    restoreResidents,
  }).catch((error: unknown) => {
    if (!(error instanceof GpuLaunchError)) throw error;
    failure = error;
    return error.outcome;
  });
  if (plan.evidencePath !== null) {
    await mkdir(dirname(plan.evidencePath), { recursive: true });
    const temporary = `${plan.evidencePath}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(outcome, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, plan.evidencePath);
  }
  console.error(JSON.stringify(outcome));
  if (failure !== null) throw failure as GpuLaunchError;
  process.exitCode = outcome.exitCode;
}

main().catch((error: unknown) => {
  console.error(`[maintenance:gpu] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
