#!/usr/bin/env tsx
import { spawn } from "node:child_process";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { createWindowUnitGuard, type WindowUnitGuard } from "../src/homeserver/gpu-unit-guard.js";
import { localUnitReader } from "../src/homeserver/gpu-unit-reader.js";
import {
  childEnvironmentWithoutMaintenanceKey,
  parseMaintenanceWindowArgs,
  runGuardedMaintenanceCommand,
} from "../src/homeserver/maintenance-window-client.js";

async function atomicWriteJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

async function runChild(command: string[], _opened: unknown, signal: AbortSignal, childDeadlineAt: number): Promise<number> {
  return new Promise((resolve, reject) => {
    let abortKillTimer: NodeJS.Timeout | undefined;
    const child = spawn(command[0]!, command.slice(1), {
      stdio: "inherit",
      env: {
        ...childEnvironmentWithoutMaintenanceKey(process.env),
        M5_MAINTENANCE_CHILD_DEADLINE_AT: String(childDeadlineAt),
      },
    });
    // Not `child.killed`: that is already true after one signal the child ignored.
    const alive = (): boolean => child.exitCode === null && child.signalCode === null;
    const forward = (signal: NodeJS.Signals): void => {
      if (alive()) child.kill(signal);
    };
    const abortForExpiry = (): void => {
      if (alive()) {
        child.kill("SIGTERM");
        abortKillTimer = setTimeout(() => child.kill("SIGKILL"), 3_000);
        abortKillTimer.unref();
      }
    };
    signal.addEventListener("abort", abortForExpiry, { once: true });
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, forward);
    const cleanup = (): void => {
      for (const forwarded of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
        process.removeListener(forwarded, forward);
      }
      signal.removeEventListener("abort", abortForExpiry);
      if (abortKillTimer) clearTimeout(abortKillTimer);
    };
    child.once("error", (error) => {
      cleanup();
      reject(error);
    });
    child.once("exit", (code, signal) => {
      cleanup();
      resolve(code ?? (signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 1));
    });
  });
}

async function main(): Promise<void> {
  const plan = parseMaintenanceWindowArgs(process.argv.slice(2));
  const apiKey = process.env["M5_MAINTENANCE_KEY"] ?? "";
  if (apiKey === "") throw new Error("M5_MAINTENANCE_KEY is required");
  // INFER-599: a child that crashes can leave a system unit on the GPU. Read what runs before the
  // window opens; afterwards the window stays closed to traffic until every new GPU unit is gone.
  let guard: WindowUnitGuard | null = null;
  if (process.platform === "linux") {
    guard = await createWindowUnitGuard(localUnitReader(childEnvironmentWithoutMaintenanceKey(process.env)), plan.guardUnits);
  } else if (plan.guardUnits.length > 0) {
    throw new Error("--guard-unit works only on the Linux host that runs the unit");
  }
  // A closed terminal must not end this process while it still guards the window.
  for (const stream of [process.stdout, process.stderr]) stream.on("error", () => undefined);
  // Kept until exit: once the child is gone, a second Ctrl-C must not end this process while it
  // waits for a unit, since that would leave the fence up until its expiry. While the child runs
  // its own handler forwards the signal; before that, the signal cancels the opening.
  const opening = new AbortController();
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(s, () => opening.abort(new Error(`interrupted by ${s}`)));
  }
  const evidence = await runGuardedMaintenanceCommand(plan, {
    fetch,
    apiKey,
    signal: opening.signal,
    runChild: async (command, opened, signal, childDeadlineAt) => {
      opening.signal.throwIfAborted();
      return runChild(command, opened, signal, childDeadlineAt);
    },
  }, guard, {
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log: (line) => console.error(`[maintenance:run] ${line}`),
  });
  if (plan.evidencePath !== undefined) await atomicWriteJson(plan.evidencePath, evidence);
  console.log(JSON.stringify(evidence));
  process.exitCode = evidence.childExitCode;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
