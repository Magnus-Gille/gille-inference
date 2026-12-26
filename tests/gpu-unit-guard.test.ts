import { describe, expect, it } from "vitest";
import { activeTransientGpuUnits, assertUnitName, createWindowUnitGuard, unitIsGone, waitForUnitsGone, type UnitReader } from "../src/homeserver/gpu-unit-guard.js";
import { parseMaintenanceWindowArgs, runGuardedMaintenanceCommand } from "../src/homeserver/maintenance-window-client.js";

interface FakeUnit { transient?: boolean; groups?: string; group?: string; state?: string; invocation?: string; user?: string; populated?: boolean; job?: string; triggeredBy?: string }

function host(units: Record<string, FakeUnit>) {
  const control = { units, broken: false };
  const reader: UnitReader = {
    async systemctl(args) {
      if (control.broken) throw new Error("bus down");
      const row = (id: string) => {
        const u = control.units[id];
        return [`Id=${id}`, `Transient=${u?.transient === false || u === undefined ? "no" : "yes"}`, `LoadState=${u === undefined ? "not-found" : "loaded"}`,
          `ActiveState=${u === undefined ? "inactive" : u.state ?? "active"}`, `Group=${u?.group ?? ""}`, `User=${u?.user ?? ""}`, `SupplementaryGroups=${u?.groups ?? ""}`,
          `InvocationID=${u?.invocation ?? "1"}`, `ControlGroup=${u === undefined ? "" : `/system.slice/${id}`}`,
          `TriggeredBy=${u?.triggeredBy ?? ""}`, ...(u?.job === undefined ? [] : [`Job=${u.job}`])].join("\n");
      };
      if (args[0] === "list-units") {
        return { code: 0, stdout: Object.entries(control.units).filter(([, u]) => args.includes("--all") || (u.state ?? "active") !== "failed").map(([id]) => `${id} loaded active running text`).join("\n") };
      }
      const ids = args.includes("--") ? args.slice(args.indexOf("--") + 1) : [args[1]!];
      return { code: 0, stdout: `${ids.map(row).join("\n\n")}\n` };
    },
    async readFile(path) {
      if (path === "/etc/group") return "root:x:0:\nvideo:x:44:\nrender:x:993:gpu-svc,other\n";
      const u = control.units[path.split("/").at(-2)!];
      return u === undefined ? null : `populated ${u.populated === false ? 0 : 1}\nfrozen 0\n`;
    },
  };
  return { control, reader };
}

const quick = () => { let now = 0; return { now: () => now, sleep: async (ms: number) => { now += ms; }, log: () => undefined }; };

describe("GPU unit guard", () => {
  it("finds transient GPU units by group name or number, not permanent or ordinary ones", async () => {
    const { reader } = host({
      "gille-gpu-a.service": { groups: "render video" },
      "numeric.service": { groups: "993" },
      "primary.service": { group: "video" },
      "llama-swap.service": { transient: false, groups: "render" },
      "session-3.scope": {},
      "member.service": { user: "gpu-svc" },
      "nonmember.service": { user: "owner" },
    });
    expect((await activeTransientGpuUnits(reader)).map((u) => u.unit)).toEqual(["gille-gpu-a.service", "numeric.service", "primary.service", "member.service"]);
  });

  it("calls a unit gone only when systemd and its cgroup agree", async () => {
    const { reader, control } = host({ "a.service": { state: "failed", populated: true }, "b.service": { state: "failed", populated: false }, "c.service": { state: "deactivating" } });
    expect(await unitIsGone("a.service", reader)).toBe(false);
    expect(await unitIsGone("b.service", reader)).toBe(true);
    expect(await unitIsGone("c.service", reader)).toBe(false);
    expect(await unitIsGone("never.service", reader)).toBe(true);
    control.broken = true;
    await expect(unitIsGone("b.service", reader)).rejects.toThrow("bus down");
  });

  it("counts a queued or triggered start and a process left behind, not a unit that is really over", async () => {
    const over = { groups: "render", state: "failed", populated: false };
    const { reader } = host({
      "leftover.service": { ...over, populated: true },
      "queued.service": { ...over, state: "inactive", job: "812" },
      "timed.service": { ...over, state: "inactive", triggeredBy: "timed.timer" },
      "over.service": over,
      "over-no-job.service": { ...over, job: "0" },
    });
    expect((await activeTransientGpuUnits(reader)).map((u) => u.unit)).toEqual(["leftover.service", "queued.service", "timed.service"]);
    expect(await unitIsGone("queued.service", reader)).toBe(false);
    expect(await unitIsGone("over.service", reader)).toBe(true);
  });

  it("holds the window while a unit left by a crashed child still runs", async () => {
    const { reader, control } = host({ "old.service": { groups: "render" } });
    const guard = await createWindowUnitGuard(reader, []);
    expect(await waitForUnitsGone(guard, 60_000, quick())).toBe(true);

    control.units = { ...control.units, "left.service": { groups: "render video" } };
    expect(await guard.blocking()).toEqual(["left.service"]);
    expect(await waitForUnitsGone(guard, 60_000, quick())).toBe(false);

    const clock = quick();
    const sleep = clock.sleep;
    clock.sleep = async (ms) => { await sleep(ms); if (clock.now() === 5_000) delete control.units["left.service"]; };
    expect(await waitForUnitsGone(guard, 60_000, clock)).toBe(true);
    expect(clock.now()).toBeGreaterThan(5_000);

    // The same name started again inside the window is a new unit.
    control.units["old.service"] = { groups: "render", invocation: "2" };
    expect(await guard.blocking()).toEqual(["old.service"]);
  });

  it("holds the window when the unit state cannot be read", async () => {
    const { reader, control } = host({});
    const guard = await createWindowUnitGuard(reader, []);
    control.broken = true;
    expect(await waitForUnitsGone(guard, 10_000, quick())).toBe(false);
    await expect(createWindowUnitGuard(reader, [])).rejects.toThrow("bus down");
  });

  it("guards named units that do not carry the GPU groups", async () => {
    const { reader, control } = host({});
    const guard = await createWindowUnitGuard(reader, ["mine.service"]);
    control.units["mine.service"] = {};
    expect(await guard.blocking()).toEqual(["mine.service"]);
    await expect(createWindowUnitGuard(reader, ["mine.service"])).rejects.toThrow(/already running/);
    expect(() => assertUnitName("--user")).toThrow();
    expect(() => assertUnitName("gille-*.service")).toThrow();
    expect(parseMaintenanceWindowArgs(["--base-url", "http://127.0.0.1:8080", "--guard-unit", "a.service", "--guard-unit", "b.service", "--", "true"]).guardUnits).toEqual(["a.service", "b.service"]);
    expect(() => parseMaintenanceWindowArgs(["--base-url", "http://127.0.0.1:8080", "--guard-unit", "a", "--", "true"])).toThrow(/unit name/);
  });

  it("does not close the window when only the child dies and its unit lives on", async () => {
    for (const crash of ["throws", "exits"] as const) {
      const { reader, control } = host({});
      const guard = await createWindowUnitGuard(reader, []);
      const actions: string[] = [];
      const clock = quick();
      const run = (unitEndsAt: number) => {
        const sleep = async (ms: number) => { await clock.sleep(ms); if (clock.now() >= unitEndsAt) delete control.units["gpu.service"]; };
        return runGuardedMaintenanceCommand(
          { baseUrl: "http://m5", ttlSeconds: 60, drainTimeoutSeconds: 5, command: ["driver"] },
          {
            apiKey: "key", now: clock.now,
            runChild: async () => {
              control.units["gpu.service"] = { groups: "render video" };
              if (crash === "throws") throw new Error("driver crashed");
              return 137;
            },
            fetch: (async (_url: unknown, init?: RequestInit) => {
              if (init?.method === "GET") return Response.json({ active: false });
              const { action } = JSON.parse(String(init?.body)) as { action: string };
              actions.push(`${action}@${control.units["gpu.service"] === undefined ? "idle" : "busy"}`);
              return Response.json(action === "close" ? { restored: true } : {
                token: "t", evidence: { mode: "exclusive", startedAt: "x", expiresAt: new Date(clock.now() + 60_000).toISOString(), runningModels: [] },
              });
            }) as typeof fetch,
          },
          guard, { ...clock, sleep },
        );
      };
      await expect(run(Number.POSITIVE_INFINITY)).rejects.toThrow(/retained until server expiry/);
      expect(actions).toEqual(["open@idle"]);

      delete control.units["gpu.service"];
      actions.length = 0;
      const second = run(clock.now() + 10_000);
      if (crash === "throws") await expect(second).rejects.toThrow("driver crashed");
      else expect((await second).childExitCode).toBe(137);
      expect(actions).toEqual(["open@idle", "close@idle"]);
    }
  });
});
