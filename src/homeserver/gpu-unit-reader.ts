/** Local, read-only systemd and cgroup access for gpu-unit-guard.ts (INFER-599). */
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import type { UnitCommandResult, UnitReader } from "./gpu-unit-guard.js";

/** Exit code and stdout; rejects when the command cannot run, times out or is killed. */
export function captureCommand(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<UnitCommandResult> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { env: { ...env, LC_ALL: "C" }, timeout: 15_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      if (error === null) resolve({ code: 0, stdout });
      else if (typeof error.code === "number") resolve({ code: error.code, stdout });
      else reject(error);
    });
  });
}

export function localUnitReader(env: NodeJS.ProcessEnv): UnitReader {
  return {
    systemctl: (args) => captureCommand("/usr/bin/systemctl", args, env),
    readFile: async (path) => {
      try {
        return await readFile(path, "utf8");
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // ENODEV: the cgroup was removed between open and read.
        if (code === "ENOENT" || code === "ENODEV") return null;
        throw error;
      }
    },
  };
}
