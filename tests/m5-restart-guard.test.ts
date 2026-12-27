import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

// deploy/restart-guard/m5-restart-guard.py (INFER-681) against a fake host tree, systemctl and needrestart.
const GUARD = resolve("deploy/restart-guard/m5-restart-guard.py");
const NOW = 1_800_000_000;
const DAY = 86_400;
let root: string;

function put(path: string, text: string, mode = 0o644): void {
  const p = join(root, path);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
  chmodSync(p, mode);
}
const get = (path: string): string => readFileSync(join(root, path), "utf8");
const activity = (over: Record<string, unknown> = {}, now = NOW): void => put("run/home-gateway/activity.json", JSON.stringify({
  schema: "home-gateway-activity/v1", written_at_ms: now * 1000, started_at_ms: (now - DAY) * 1000, last_inference_at_ms: (now - 3600) * 1000,
  inflight: 0, queued: 0, async_jobs: 0, model_hold: false, maintenance: "off", ...over,
}));
const stale = (...units: string[]): void => put("nr", ["NEEDRESTART-VER: 3.11", ...units.map((u) => `NEEDRESTART-SVC: ${u}`), ""].join("\n"));
const running = (...lines: string[]): void => put("units", lines.map((l) => `${l}\n`).join(""));

function guard(command: string, now = NOW) {
  const r = spawnSync("python3", ["-I", GUARD, command, "--root", root, "--bin", `${join(root, "bin")}:/usr/bin:/bin`, "--now", String(now)], { encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
function update(now = NOW, err = ""): any {
  const r = guard("update", now);
  expect(r.err).toBe(err);
  expect(r.code).toBe(0);
  return JSON.parse(get("run/m5-restart-guard/state.json"));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "restart-guard-"));
  for (const d of ["run/m5-restart-guard", "var/lib/m5-restart-guard"]) mkdirSync(join(root, d), { recursive: true });
  put("proc/sys/kernel/random/boot_id", "boot-1\n");
  put("gateway-state", "active\n");
  put("deps", "Requires=llama-swap.service system.slice\nRequisite=\nBindsTo=user@991.service\nPartOf=\n");
  put("bin/systemctl", `#!/bin/sh
case "$*" in
  *ActiveState*) cat "${root}/gateway-state" ;;
  list-units*) [ ! -e "${root}/units-fail" ] || exit 1; cat "${root}/units" ;;
  *Requires*) cat "${root}/deps" ;;
  *) exit 9 ;;
esac
`, 0o755);
  put("bin/needrestart", `#!/bin/sh
echo run >>"${root}/nr-runs"
[ "$*" = "-b -l -r l" ] || exit 9
cat "${root}/nr"
`, 0o755);
  activity();
  stale();
  running();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("m5-restart-guard: busy or idle", () => {
  it("is idle after a quiet spell, and lets Brokkr's job decide", () => {
    expect(update().busy).toEqual([]);
    expect(get("run/m5-restart-guard/brokkr.env")).not.toContain("MODE=");
    expect(guard("allow").code).toBe(0);
  });

  it.each([
    [{ inflight: 1 }, "requests"],
    [{ queued: 2 }, "requests"],
    [{ async_jobs: 1 }, "async-jobs"],
    [{ async_jobs: null }, "async-jobs"],
    [{ last_inference_at_ms: (NOW - 14 * 60) * 1000 }, "recent-inference"],
    [{ last_inference_at_ms: null, started_at_ms: (NOW - 60) * 1000 }, "recent-inference"],
    [{ model_hold: true }, "model-hold"],
    [{ maintenance: "guest" }, "maintenance-guest"],
    [{ maintenance: "exclusive" }, "maintenance-exclusive"],
    [{ written_at_ms: (NOW - 91) * 1000 }, "gateway-unknown"],
    [{ written_at_ms: (NOW + 60) * 1000 }, "gateway-unknown"],
    [{ schema: "other" }, "gateway-unknown"],
    [{ inflight: "0" }, "gateway-unknown"],
    [{ model_hold: undefined }, "gateway-unknown"],
  ])("holds the reboot back for %j", (over, why) => {
    activity(over);
    expect(update().busy).toEqual([why]);
    expect(get("run/m5-restart-guard/brokkr.env")).toBe("BROKKR_GUARDED_REBOOT_MODE=report\n");
    expect(guard("allow").code).toBe(0); // Brokkr still runs, in report mode
  });

  it("treats a missing or linked activity file as busy, unless the gateway is stopped", () => {
    rmSync(join(root, "run/home-gateway/activity.json"));
    expect(update().busy).toEqual(["gateway-unknown"]);
    symlinkSync("/dev/null", join(root, "run/home-gateway/activity.json"));
    expect(update().busy).toEqual(["gateway-unknown"]);
    put("gateway-state", "activating\n");
    expect(update().busy).toEqual(["gateway-unknown"]);
    put("gateway-state", "failed\n");
    expect(update().busy).toEqual([]);
  });

  it("counts running evaluations, windows and jobs, but not finished ones", () => {
    running(
      "gille-evals@run.service loaded activating start Eval replays",
      "canary-20261220t213000z.service loaded active running canary",
      "gate-b-old.service loaded failed failed gate b",
      "m5job-x-1.service loaded inactive dead job",
    );
    expect(update().busy).toEqual(["unit:canary-20261220t213000z.service", "unit:gille-evals@run.service"]);
    put("units-fail", "");
    expect(update().busy).toEqual(["units-unknown"]);
  });

  it("skips Brokkr's job when the state is missing or old", () => {
    expect(guard("allow").code).toBe(1);
    update();
    expect(guard("allow", NOW + 180).code).toBe(0);
    expect(guard("allow", NOW + 181).code).toBe(1);
  });
});

describe("m5-restart-guard: services on old libraries", () => {
  const at = (t: number, err = "") => { activity({}, t); return update(t, err); };

  it("remembers since when, scans once an hour, and lists only the excluded services", () => {
    stale("home-gateway.service", "claude-rc-dronelab.service", "docker.service", "ssh.service");
    expect(at(NOW).deferred).toEqual([
      { unit: "claude-rc-dronelab.service", since: NOW, requests_restart: false },
      { unit: "home-gateway.service", since: NOW, requests_restart: true },
    ]);
    at(NOW + 60);
    expect(get("nr-runs").trim().split("\n")).toHaveLength(1);
    stale("home-gateway.service");
    expect(at(NOW + 3600)).toMatchObject({ scan_at: NOW + 3600, deferred: [{ unit: "home-gateway.service", since: NOW }] });
    stale();
    expect(at(NOW + 7200).deferred).toEqual([]);
  });

  it("asks for the planned restart after three days, once, and keeps what apt wrote", () => {
    stale("llama-swap.service");
    at(NOW);
    expect(at(NOW + 3 * DAY - 1)).toMatchObject({ restart_due: false, reboot_required_since: null });
    expect(existsSync(join(root, "run/reboot-required"))).toBe(false);
    put("run/reboot-required.pkgs", "libc6");
    for (const t of [NOW + 3 * DAY, NOW + 3 * DAY + 60]) {
      expect(at(t)).toMatchObject({ restart_due: true, reboot_required_since: NOW + 3 * DAY });
    }
    expect(get("run/reboot-required.pkgs")).toBe("libc6\nm5-restart-guard\n");
    expect(existsSync(join(root, "run/reboot-required"))).toBe(true);
  });

  it("takes its own request back when nothing waits any more, and leaves the packages' requests", () => {
    stale("home-gateway.service");
    at(NOW);
    expect(at(NOW + 3 * DAY).restart_due).toBe(true);
    stale();
    expect(at(NOW + 3 * DAY + 3600)).toMatchObject({ restart_due: false, reboot_required_since: null });
    expect([existsSync(join(root, "run/reboot-required")), existsSync(join(root, "run/reboot-required.pkgs"))]).toEqual([false, false]);

    put("run/reboot-required", "x");
    stale("home-gateway.service");
    at(NOW + 4 * DAY);
    at(NOW + 7 * DAY);
    stale();
    at(NOW + 7 * DAY + 3600);
    expect(existsSync(join(root, "run/reboot-required"))).toBe(true);

    put("run/reboot-required.pkgs", "libc6\nm5-restart-guard\n");
    at(NOW + 7 * DAY + 3660);
    expect(get("run/reboot-required.pkgs")).toBe("libc6\n");
    expect(existsSync(join(root, "run/reboot-required"))).toBe(true);
  });

  it("tries again after ten minutes when a scan failed", () => {
    put("nr", "");
    at(NOW, "needrestart did not list services (exit 0)\n");
    stale();
    expect(at(NOW + 599).scan_at).toBeNull();
    expect(at(NOW + 600)).toMatchObject({ started_at: NOW, scan_at: NOW + 600 });
  });

  it("dates the state after a slow scan, not before it", () => {
    put("bin/needrestart", "#!/bin/sh\nsleep 2\necho NEEDRESTART-VER: 3.11\n", 0o755);
    const t = Date.now();
    put("run/home-gateway/activity.json", "{}");
    const r = spawnSync("python3", ["-I", GUARD, "update", "--root", root, "--bin", `${join(root, "bin")}:/usr/bin:/bin`], { encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(JSON.parse(get("run/m5-restart-guard/state.json")).generated_at * 1000).toBeGreaterThanOrEqual(t + 1000);
  });

  it("never asks for a restart because of an agent session", () => {
    stale("agy-rc-mariefred.service");
    at(NOW);
    expect(at(NOW + 30 * DAY)).toMatchObject({ restart_due: false, deferred: [{ since: NOW }] });
    expect(existsSync(join(root, "run/reboot-required"))).toBe(false);
  });

  it("keeps the ages when needrestart fails, and starts over after a reboot", () => {
    stale("home-gateway.service");
    put("run/reboot-required", "x");
    at(NOW);
    put("nr", "");
    expect(at(NOW + 3600, "needrestart did not list services (exit 0)\n")).toMatchObject({ scan_at: NOW, deferred: [{ since: NOW }], reboot_required_since: NOW });
    put("proc/sys/kernel/random/boot_id", "boot-2\n");
    rmSync(join(root, "run/reboot-required"));
    stale();
    expect(at(NOW + 3700)).toMatchObject({ started_at: NOW + 3700, scan_at: NOW + 3700, deferred: [], reboot_required_since: null });
  });
});

describe("m5-restart-guard: status", () => {
  it("fails until a library scan has worked, so that the installer notices", () => {
    put("nr", "");
    update(NOW, "needrestart did not list services (exit 0)\n");
    expect(guard("status")).toMatchObject({ code: 1, out: expect.stringContaining("last library scan: never") });
    stale();
    update(NOW + 3600);
    expect(guard("status", NOW + 3600).code).toBe(0);
  });
});

describe("m5-restart-guard: what restarts together", () => {
  it("accepts protected units and the gateway's user manager, and names any other service", () => {
    expect(guard("deps").code).toBe(0);
    put("deps", "Requires=foo.service llama-swap.service\nBindsTo=\n");
    const r = guard("deps");
    expect(r.code).toBe(1);
    expect(r.out).toContain("home-gateway.service restarts together with foo.service");
  });
});
