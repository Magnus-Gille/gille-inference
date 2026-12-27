import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GATEWAY_ORIGIN, RUNNER_COMMIT, fakeGateway, host, sha256, type FakeGateway } from "./helpers/fake-m5-host.js";

// `fs` above is the mocked module too: a box path written here lands in the temporary directory.
vi.mock("node:fs", async (original) => (await import("./helpers/fake-m5-host.js")).fakeFs(await original()));
vi.mock("node:fs/promises", async (original) => (await import("./helpers/fake-m5-host.js")).fakeFsPromises(await original()));
vi.mock("node:child_process", async () => (await import("./helpers/fake-m5-host.js")).fakeChildProcess());
vi.mock("node:net", async () => (await import("./helpers/fake-m5-host.js")).fakeNet());

const { main } = await import("../scripts/release-canary.js");

// INFER-710: the canary runner's own entry point, from its arguments to its receipt. The arms and
// the stop rules inside the window are covered in release-canary.test.ts.

const KEY = "k".repeat(32); // any well-formed key
const ALIAS = "op-canary-test-k1";
const config = {
  ...JSON.parse(fs.readFileSync(new URL("./fixtures/canary-lfm3.json", import.meta.url), "utf8")) as Record<string, unknown>,
  ggufSha256: sha256("weights"), port: 5929, windowSeconds: 5400,
} as { gguf: string; runtimeBin: string; port: number; windowSeconds: number };

let gateway: FakeGateway;
let printed: string[];

function put(path: string, text: string, mode = 0o644): void {
  fs.mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
  fs.writeFileSync(path, text);
  fs.chmodSync(path, mode);
}
const configPath = (): string => join(host.root, "canary.json");
const outRoot = (): string => join(host.root, "out");
async function runMain(...args: string[]): Promise<void> {
  process.argv = ["node", "release-canary.ts", "--config", configPath(), ...args];
  await main();
}
async function dryRun(...args: string[]): Promise<Record<string, unknown> & { ready: boolean; problems: string[] }> {
  await runMain("--dry-run", ...args);
  return JSON.parse(printed.at(-1)!) as never;
}
const start = (secondsLeft = config.windowSeconds): Promise<void> =>
  runMain("--window-end", new Date(Date.now() + secondsLeft * 1000).toISOString(), "--out-root", outRoot());
function receipt(): Record<string, unknown> {
  const [run] = fs.readdirSync(outRoot());
  return JSON.parse(fs.readFileSync(join(outRoot(), run!, "receipt.json"), "utf8")) as Record<string, unknown>;
}

const argv = process.argv;
beforeEach(() => {
  host.root = fs.mkdtempSync(join(tmpdir(), "canary-main-"));
  host.commands = [];
  host.units = Object.fromEntries(["home-gateway.service", "cloudflared.service", "llama-swap.service", "claude-rc.service"].map((u) => [u, { load: "loaded", active: "active" }]));
  host.gitStatus = "";
  host.diskFreeBytes = 100e9;
  host.openPorts = [];
  put("/proc/meminfo", "MemAvailable: 62914560 kB\n");
  put("/proc/vmstat", "oom_kill 0\n");
  put("/etc/gille-inference/gateway/gateway.env", "HOMESERVER_HOST=127.0.0.1\nHOMESERVER_PORT=18080\n");
  put(config.gguf, "weights");
  put(config.runtimeBin, "binary", 0o755);
  put(configPath(), JSON.stringify(config));
  gateway = fakeGateway();
  printed = [];
  vi.stubGlobal("fetch", gateway.fetch);
  vi.stubEnv("M5_MAINTENANCE_KEY", KEY);
  vi.stubEnv("CREDENTIALS_DIRECTORY", "");
  vi.stubEnv("CANARY_GATEWAY_ENV", undefined);
  vi.stubEnv("CANARY_APPROVED_RUNNER", RUNNER_COMMIT);
  vi.stubEnv("CANARY_APPROVED_CONFIG_SHA12", sha256(JSON.stringify(config)).slice(0, 12));
  vi.stubEnv("CANARY_TOOL_CHOICE_NONE", "gateway");
  vi.stubEnv("CANARY_KEY_ALIAS", ALIAS);
  vi.spyOn(console, "log").mockImplementation((line: string) => { printed.push(line); });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  const { root } = host;
  host.root = "";
  fs.rmSync(root, { recursive: true, force: true });
  process.argv = argv;
  process.exitCode = undefined;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("release-canary --dry-run", () => {
  it("is ready on a healthy host and sends no request", async () => {
    expect(await dryRun()).toMatchObject({
      ready: true, problems: [], backendRequests: 0, gatewayRequests: 0, model: "lfm3-1.7b", ggufSha256Ok: true,
      runnerRelease: RUNNER_COMMIT, gatewayOrigin: GATEWAY_ORIGIN, diskFreeGB: 100,
    });
    expect(process.exitCode).toBeUndefined();
    expect(gateway.requests).toEqual([]);
  });

  const cases: Array<[string, () => void, RegExp]> = [
    ["other weights", () => put(config.gguf, "tampered"), /GGUF sha256 does not match/],
    ["missing weights", () => fs.rmSync(config.gguf), /GGUF cannot be read/],
    ["a missing runtime", () => fs.rmSync(config.runtimeBin), /runtime binary is missing or not executable/],
    ["a stopped llama-swap", () => { host.units["llama-swap.service"]!.active = "failed"; }, /llama-swap\.service is failed/],
    ["no OOM counter", () => fs.rmSync("/proc/vmstat"), /oom_kill unreadable/],
    ["a port that is already in use", () => { host.openPorts = [config.port]; }, /port 5929 is already in use/],
    ["a full disk", () => { host.diskFreeBytes = 29e9; }, /less than 30 GB free disk/],
  ];
  it.each(cases)("refuses %s, and names only that problem", async (_name, disturb, want) => {
    disturb();
    const out = await dryRun();
    expect(out.problems).toEqual([expect.stringMatching(want)]);
    expect(out.ready).toBe(false);
    expect(process.exitCode).toBe(1);
  });

  it("refuses too little memory to start in", async () => {
    put("/proc/meminfo", "MemAvailable: 8388607 kB\n");
    expect((await dryRun()).problems).toEqual(["usable memory below 8 GiB", expect.stringMatching(/below the start floor/)]);
  });

  it("with --check-key asks the gateway once and reports an active window", async () => {
    expect(await dryRun("--check-key")).toMatchObject({ ready: true, gatewayRequests: 1 });
    expect(gateway.requests).toEqual(["GET /admin/maintenance/window"]);
    gateway.windowActive = true;
    expect((await dryRun("--check-key")).problems).toEqual(["a maintenance window is already active"]);
  });
});

describe("release-canary real run, before the window", () => {
  it.each([
    ["no end", [], /--window-end .* is required/],
    ["a local-time end", ["--window-end", "2026-12-01T10:00:00+01:00"], /--window-end .* is required/],
    ["no evidence directory", ["--window-end", "2026-12-01T10:00:00Z"], /--out-root is required/],
  ])("refuses %s without touching the host", async (_name, args, want) => {
    await expect(runMain(...args)).rejects.toThrow(want);
    expect(host.commands).toEqual([]);
    expect(gateway.requests).toEqual([]);
  });

  it("refuses a missing key before it leaves evidence", async () => {
    vi.stubEnv("M5_MAINTENANCE_KEY", "");
    await expect(start()).rejects.toThrow(/M5_MAINTENANCE_KEY/);
    expect(fs.existsSync(outRoot())).toBe(false);
  });

  it("writes a NO-GO receipt, opens no window and revokes its own key when a check fails", async () => {
    put(config.gguf, "tampered");
    await expect(start()).rejects.toThrow(/^preflight failed: the GGUF sha256 does not match the config$/);
    expect(receipt()).toMatchObject({ verdict: "NO-GO", windowOpened: false, windowClosed: true, serversStopped: true, keySelfRevoked: true, arms: [] });
    expect(gateway.requests).toEqual(["GET /admin/maintenance/window", "GET /admin/maintenance/window", `DELETE /admin/keys/${ALIAS}`]);
  });

  it("keeps its key while somebody else's window is active", async () => {
    gateway.windowActive = true;
    await expect(start()).rejects.toThrow(/^preflight failed: gateway status at start: a maintenance window is already active$/);
    expect(receipt()).toMatchObject({ verdict: "NO-GO", windowOpened: false, windowClosed: false, keySelfRevoked: false });
    expect(gateway.requests.filter((r) => r.startsWith("DELETE"))).toEqual([]);
  });

  it("says that too little of the approved window is left", async () => {
    await expect(start(600)).rejects.toThrow(/^preflight failed: less than 20 minutes of the approved canary window remain; not starting; the unit started/);
    expect(receipt()).toMatchObject({ verdict: "NO-GO", windowOpened: false });
  });

  it("refuses a checkout or config other than the approved one", async () => {
    vi.stubEnv("CANARY_APPROVED_RUNNER", "b".repeat(40));
    vi.stubEnv("CANARY_APPROVED_CONFIG_SHA12", "0".repeat(12));
    host.gitStatus = " M scripts/release-canary.ts\n";
    await expect(start()).rejects.toThrow(/preflight failed/);
    for (const want of [/uncommitted changes/, /config changed since/, /runner checkout changed since/]) expect(receipt()["startError"]).toMatch(want);
  });

  it("refuses when the gateway's tool_choice mode is not the confirmed one", async () => {
    gateway.toolChoiceNone = undefined;
    await expect(start()).rejects.toThrow(/^preflight failed: the gateway's tool_choice none mode changed since the dry run \(confirmed gateway, now raw\)$/);
    expect(receipt()).toMatchObject({ verdict: "NO-GO", windowOpened: false });
  });
});
