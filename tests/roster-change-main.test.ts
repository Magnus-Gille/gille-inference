import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GATEWAY_ORIGIN, RUNNER_COMMIT, fakeGateway, host, sha256, type FakeGateway } from "./helpers/fake-m5-host.js";

// `fs` above is the mocked module too: a box path written here lands in the temporary directory.
vi.mock("node:fs", async (original) => (await import("./helpers/fake-m5-host.js")).fakeFs(await original()));
vi.mock("node:fs/promises", async (original) => (await import("./helpers/fake-m5-host.js")).fakeFsPromises(await original()));
vi.mock("node:child_process", async () => (await import("./helpers/fake-m5-host.js")).fakeChildProcess());

const { main } = await import("../scripts/roster-change.js");

// INFER-710: the roster runner's own entry point, from its arguments to its receipt. The window and
// the promotion inside it are covered in roster-change.test.ts and manual-promotion.test.ts.

const COMMIT = "74e7f44650e264c311e777cd894e24f9847dc050";
const GGUF = "/home/magnus/models/lfm3-1.7b/LFM3-1.7B-Q8_0.gguf";
const RUNTIME = `/home/magnus/llama.cpp/releases/${COMMIT}/bin/llama-server`;
const LIVE_CONFIG = "/etc/gille-inference/llama-swap/config.yaml";
const LIVE_TEXT = 'models:\n  "other":\n    cmd: /bin/other\n    ttl: 60\n';
const BACKUP_ID = "manual-promotion-backup-20261201T000000Z-0123abcd";
const KEY = "k".repeat(32); // any well-formed key
const RUNS = "/var/lib/m5-roster/runs";

const baseConfig = {
  ticket: "INFER-710", action: "add", spec: "deploy/specs/lfm3-1.7b.yaml",
  resolve: { "/operator-resolve/models/": "/home/magnus/models/", "/operator-resolve/llama-runtime/": "/home/magnus/llama.cpp/" },
  ggufSha256: sha256("weights"), runtimeCommit: COMMIT, windowSeconds: 1800, maxServed: 5, grantOnly: false,
};

let gateway: FakeGateway;
let printed: string[];

function put(path: string, text: string, mode = 0o644): void {
  fs.mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
  fs.writeFileSync(path, text);
  fs.chmodSync(path, mode);
}
function putConfig(patch: Record<string, unknown> = {}): void {
  put(join(host.root, "roster.json"), JSON.stringify({ ...baseConfig, ...patch }));
}
async function runMain(...args: string[]): Promise<void> {
  process.argv = ["node", "roster-change.ts", "--config", join(host.root, "roster.json"), ...args];
  await main();
}
async function dryRun(...args: string[]): Promise<Record<string, unknown> & { ready: boolean; problems: string[] }> {
  await runMain("--dry-run", ...args);
  return JSON.parse(printed.at(-1)!) as never;
}
const utc = (ms: number): string => new Date(ms).toISOString();
function receipts(): Array<Record<string, unknown>> {
  if (!fs.existsSync(RUNS)) return [];
  return (fs.readdirSync(RUNS, { recursive: true }) as string[])
    .filter((p) => p.endsWith("receipt.json"))
    .map((p) => JSON.parse(fs.readFileSync(join(RUNS, p), "utf8")) as Record<string, unknown>);
}

const argv = process.argv;
beforeEach(() => {
  host.root = fs.mkdtempSync(join(tmpdir(), "roster-main-"));
  host.commands = [];
  host.units = Object.fromEntries(["home-gateway.service", "cloudflared.service", "llama-swap.service", "claude-rc.service"].map((u) => [u, { load: "loaded", active: "active" }]));
  host.listeners = [
    'LISTEN 0 511 127.0.0.1:18080 0.0.0.0:* users:(("node",pid=101,fd=20))',
    'LISTEN 0 511 127.0.0.1:8091 0.0.0.0:* users:(("llama-swap",pid=102,fd=3))',
  ].join("\n");
  host.gitStatus = "";
  host.versionOutput = `version: 1 (build 1, commit ${COMMIT.slice(0, 8)})`;
  put("/proc/101/cgroup", "0::/system.slice/home-gateway.service\n");
  put("/proc/102/cgroup", "0::/system.slice/llama-swap.service\n");
  put("/proc/meminfo", "MemTotal: 131072000 kB\nMemAvailable: 62914560 kB\n");
  put("/proc/vmstat", "oom_kill 0\n");
  put("/etc/gille-inference/gateway/gateway.env", "HOMESERVER_HOST=127.0.0.1\nHOMESERVER_PORT=18080\n");
  put(LIVE_CONFIG, LIVE_TEXT);
  fs.mkdirSync("/var/lib", { recursive: true });
  fs.chmodSync("/var/lib", 0o755); // the runner refuses a group-writable one, whatever the umask here
  put(GGUF, "weights");
  put(RUNTIME, "binary", 0o755);
  putConfig();
  gateway = fakeGateway();
  printed = [];
  vi.stubGlobal("fetch", gateway.fetch);
  vi.stubEnv("M5_MAINTENANCE_KEY", KEY);
  vi.stubEnv("CREDENTIALS_DIRECTORY", "");
  vi.spyOn(process, "getuid").mockReturnValue(0);
  vi.spyOn(console, "log").mockImplementation((line: string) => { printed.push(line); });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  // Whatever a case did, no preflight may have changed the roster or run anything but a read.
  expect(fs.readFileSync(LIVE_CONFIG, "utf8")).toBe(LIVE_TEXT);
  expect(host.commands.filter((c) => c.includes("restart"))).toEqual([]);
  const { root } = host;
  host.root = "";
  fs.rmSync(root, { recursive: true, force: true });
  process.argv = argv;
  process.exitCode = undefined;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("roster-change --dry-run", () => {
  it("is ready on a healthy host and sends no request", async () => {
    expect(await dryRun()).toMatchObject({
      ready: true, problems: [], backendRequests: 0, gatewayRequests: 0, model: "lfm3-1.7b", ggufSha256Ok: true,
      runtimeCommitOk: true, rosterSize: 1, runnerRelease: RUNNER_COMMIT, worktreeClean: true, gatewayOrigin: GATEWAY_ORIGIN,
    });
    expect(process.exitCode).toBeUndefined();
    expect(gateway.requests).toEqual([]);
  });

  const cases: Array<[string, () => void, RegExp]> = [
    ["another account", () => { vi.mocked(process.getuid!).mockReturnValue(1000); }, /must run as root/],
    ["other weights", () => put(GGUF, "tampered"), /GGUF sha256 does not match/],
    ["weights others can write", () => fs.chmodSync(GGUF, 0o666), /GGUF is group- or world-writable/],
    ["missing weights", () => fs.rmSync(GGUF), /GGUF is missing/],
    ["another runtime commit", () => { host.versionOutput = "version: 1 (build 1, commit deadbeef)"; }, /does not report runtimeCommit/],
    ["no gateway listener", () => { host.listeners = host.listeners.split("\n")[1]!; }, /no listener on http:\/\/127\.0\.0\.1:18080/],
    ["a foreign process on the llama-swap port", () => put("/proc/102/cgroup", "0::/user.slice/session-1.scope\n"), /8091 does not belong to llama-swap\.service/],
    ["a full roster", () => putConfig({ maxServed: 1 }), /roster is full \(1\/1/],
    ["replacing a model that is not served", () => putConfig({ action: "replace" }), /is not in the roster \(use action add\)/],
    ["an interrupted promotion", () => put(`${LIVE_CONFIG}.promote.pending`, `${BACKUP_ID}\n`), /earlier promotion was interrupted/],
    ["a stopped tunnel", () => { host.units["cloudflared.service"]!.active = "failed"; }, /cloudflared\.service is failed/],
    ["too little memory", () => put("/proc/meminfo", "MemAvailable: 8388607 kB\n"), /usable memory below 8 GiB/],
    ["no OOM counter", () => fs.rmSync("/proc/vmstat"), /oom_kill unreadable/],
    ["a grant-only model the gateway does not know", () => putConfig({ grantOnly: true }), /not in the gateway's HOMESERVER_GRANT_ONLY_MODELS/],
  ];
  it.each(cases)("refuses %s, and names only that problem", async (_name, disturb, want) => {
    disturb();
    const out = await dryRun();
    expect(out.problems).toEqual([expect.stringMatching(want)]);
    expect(out.ready).toBe(false);
    expect(process.exitCode).toBe(1);
  });

  it("refuses to add a model that is already served", async () => {
    put(LIVE_CONFIG, LIVE_TEXT.replace("other", "lfm3-1.7b"));
    expect((await dryRun()).problems).toEqual([expect.stringMatching(/already in the roster/)]);
    put(LIVE_CONFIG, LIVE_TEXT);
  });

  it("never executes a runtime that others could have changed", async () => {
    fs.chmodSync(RUNTIME, 0o777);
    const out = await dryRun();
    expect(out.problems).toContainEqual(expect.stringMatching(/runtime binary is group- or world-writable/));
    expect(host.commands.filter((c) => c[0] === RUNTIME)).toEqual([]);
  });

  it("hashes and executes nothing below a directory others can write", async () => {
    fs.chmodSync(dirname(GGUF), 0o777);
    const out = await dryRun();
    expect(out).toMatchObject({ ready: false, ggufSha256Ok: false, runtimeCommitOk: false });
    expect(host.commands.filter((c) => c[0] === RUNTIME)).toEqual([]);
  });

  it("with --check-key asks the gateway once and reports an active window", async () => {
    expect(await dryRun("--check-key")).toMatchObject({ ready: true, gatewayRequests: 1 });
    expect(gateway.requests).toEqual(["GET /admin/maintenance/window"]);
    gateway.windowActive = true;
    expect((await dryRun("--check-key")).problems).toEqual(["a maintenance window is already active"]);
  });

  it("with --check-key proves that the running gateway restricts a grant-only model", async () => {
    putConfig({ grantOnly: true });
    put("/etc/gille-inference/gateway/gateway.env", "HOMESERVER_PORT=18080\nHOMESERVER_GRANT_ONLY_MODELS=lfm3-1.7b\n");
    expect((await dryRun("--check-key")).problems).toEqual([expect.stringMatching(/running gateway does not refuse lfm3-1\.7b/)]);
    gateway.grantOnlyModels = ["lfm3-1.7b"];
    expect(await dryRun("--check-key")).toMatchObject({ ready: true, grantOnlyLive: true, gatewayRequests: 2 });
  });
});

describe("roster-change --dry-run for the PyTorch Nimble release (INFER-731)", () => {
  it("compares the weights and the script with the pins, and executes nothing of the release", async () => {
    const release = "/var/lib/gille-inference/systemone/releases/05229559ae26db8ec1d5f5f60cc6d961106f1e59";
    const files = [`${release}/models/Bespoke-Nimble-9B/adapter_model.safetensors`, `${release}/bin/launch-python`, "/opt/gille-systemone-adapters/sha256-1d902afdc030428487aeb0b51cf4bb3ba67d5ea54c3226c0c4a435ff90242747/systemone-native-server.py"];
    for (const f of files) put(f, "nimble", 0o755);
    put(LIVE_CONFIG, LIVE_TEXT.replace("other", "bespoke-nimble-9b"));
    const native = (serverScriptSha256: string) => ({
      ...baseConfig, runtimeCommit: undefined, action: "replace", spec: "deploy/specs/bespoke-nimble-9b-pytorch.yaml", resolve: {},
      ggufSha256: sha256("nimble"), native: { release: "05229559ae26db8ec1d5f5f60cc6d961106f1e59", serverScriptSha256 },
    });
    putConfig(native(sha256("nimble")));
    const out = await dryRun();
    expect(out).toMatchObject({ model: "bespoke-nimble-9b", ggufSha256Ok: true });
    // The test's own files may not pass the ownership check, nor does the machine's real /opt where others
    // can write to it (GitHub's runners); nothing else may be wrong.
    if (out.problems.length > 0) expect(out.problems).toEqual([expect.stringMatching(/not root-owned|^\/opt is group- or world-writable$/)]);
    fs.rmSync(files[0]!);
    expect(await dryRun()).toMatchObject({ ready: false, ggufSha256Ok: false, runtimeCommitOk: false });
    expect(host.commands.filter((c) => c[0]?.includes("systemone"))).toEqual([]);
    put(LIVE_CONFIG, LIVE_TEXT);
  });
});

const DEPLOYED_ROUTES = "/home/magnus/home-server-eval/docs/m5-routing.json";
const putRoutes = (model: string | null): void => put(DEPLOYED_ROUTES, JSON.stringify({ routing: { sql: { model }, classify: { model: "other" } } }));

describe("roster-change --remove (INFER-750)", () => {
  beforeEach(() => putRoutes(null));
  const putRemoval = (...models: string[]): void =>
    put(join(host.root, "roster.json"), JSON.stringify({ ticket: "INFER-750", action: "remove", models, windowSeconds: 1800 }));
  const TWO = `${LIVE_TEXT}  "gone-1":\n    cmd: /bin/gone\n    ttl: 60\n`;
  afterEach(() => put(LIVE_CONFIG, LIVE_TEXT));

  it("is ready when the entry can be taken out, without weights, runtime or a request", async () => {
    putRemoval("gone-1");
    put(LIVE_CONFIG, TWO);
    fs.rmSync(GGUF);
    expect(await dryRun("--remove")).toMatchObject({ ready: true, problems: [], mode: "remove", model: "gone-1", removable: true, gatewayRequests: 0 });
    expect(await dryRun("--remove", "--check-key")).toMatchObject({ ready: true, gatewayRequests: 1 });
    expect(gateway.requests).toEqual(["GET /admin/maintenance/window"]);
  });

  it.each<[string, () => void, RegExp]>([
    ["a model that is not served", () => putRemoval("gone-1", "absent"), /exactly one entry|not in the roster/],
    ["the only entry", () => put(LIVE_CONFIG, LIVE_TEXT.replace("other", "gone-1")), /no other entry/],
    ["a model the config names elsewhere", () => put(LIVE_CONFIG, `hooks:\n  preload: [gone-1]\n${TWO}`), /still names/],
    ["an interrupted promotion", () => put(`${LIVE_CONFIG}.promote.pending`, `${BACKUP_ID}\n`), /earlier promotion was interrupted/],
    ["a stopped tunnel", () => { host.units["cloudflared.service"]!.active = "failed"; }, /cloudflared\.service is failed/],
    ["a model the gateway still routes to", () => putRoutes("gone-1"), /still sends sql to gone-1/],
    ["an unreadable routing table", () => fs.rmSync(DEPLOYED_ROUTES), /routing table cannot be read/],
  ])("refuses %s", async (_name, disturb, want) => {
    putRemoval("gone-1");
    put(LIVE_CONFIG, TWO);
    disturb();
    const out = await dryRun("--remove");
    expect(out.problems).toEqual([expect.stringMatching(want)]);
    expect(out.ready).toBe(false);
  });
});

describe("roster-change --remove real run, before the window (INFER-750)", () => {
  const TWO = `${LIVE_TEXT}  "gone-1":\n    cmd: /bin/gone\n    ttl: 60\n`;
  const start = (leftMs = 1800_000): Promise<void> => runMain("--remove", "--window-end", utc(Date.now() + leftMs), "--run-id", "r1");
  beforeEach(() => {
    putRoutes(null);
    put(join(host.root, "roster.json"), JSON.stringify({ ticket: "INFER-750", action: "remove", models: ["gone-1"], windowSeconds: 1800 }));
    put(LIVE_CONFIG, TWO);
  });
  afterEach(() => put(LIVE_CONFIG, LIVE_TEXT));

  it.each<[string, () => void, number, RegExp]>([
    ["another config than the approved one", () => {
      vi.stubEnv("ROSTER_APPROVED_RUNNER", RUNNER_COMMIT);
      vi.stubEnv("ROSTER_APPROVED_CONFIG_SHA12", "0".repeat(12));
    }, 1800_000, /config changed since/],
    ["too little time left", () => {}, 600_000, /less than 23 minutes/],
    ["an entry that is gone", () => put(LIVE_CONFIG, LIVE_TEXT), 1800_000, /exactly one entry 'gone-1', found 0/],
  ])("refuses %s with a NO-GO receipt and no window", async (_name, disturb, left, want) => {
    disturb();
    await expect(start(left)).rejects.toThrow(want);
    expect(receipts()).toEqual([expect.objectContaining({
      mode: "remove", verdict: "NO-GO", windowOpened: false, windowClosed: true, mutated: false, attestationRemoved: false,
      startError: expect.stringMatching(want) as string,
    })]);
    expect(gateway.requests).toEqual(["GET /admin/maintenance/window"]);
  });
});

describe("roster-change real run, before the window", () => {
  const end = (): string => utc(Date.now() + 1800_000);

  it.each([
    ["no end", [], /--window-end .* is required/],
    ["a local-time end", ["--window-end", "2026-12-01T10:00:00+01:00"], /--window-end .* is required/],
    ["no run id", ["--window-end", "2026-12-01T10:00:00Z"], /--run-id is required/],
    ["a run id with a path", ["--window-end", "2026-12-01T10:00:00Z", "--run-id", "../x"], /must be an op run id/],
  ])("refuses %s without touching the host", async (_name, args, want) => {
    await expect(runMain(...args)).rejects.toThrow(want);
    expect(host.commands).toEqual([]);
    expect(gateway.requests).toEqual([]);
    expect(fs.existsSync(RUNS)).toBe(false);
  });

  it("refuses a missing key before it leaves evidence", async () => {
    vi.stubEnv("M5_MAINTENANCE_KEY", "");
    await expect(runMain("--window-end", end(), "--run-id", "r1")).rejects.toThrow(/M5_MAINTENANCE_KEY/);
    expect(fs.existsSync(RUNS)).toBe(false);
  });

  it("writes a NO-GO receipt and opens no window when a check fails", async () => {
    put(GGUF, "tampered");
    await expect(runMain("--window-end", end(), "--run-id", "r1")).rejects.toThrow(/^preflight failed: the GGUF sha256 does not match the config$/);
    expect(receipts()).toEqual([expect.objectContaining({
      verdict: "NO-GO", windowOpened: false, windowClosed: true, promoted: false, recoveryNeeded: false,
      startError: expect.stringMatching(/GGUF sha256 does not match/) as string,
    })]);
    expect(gateway.requests).toEqual(["GET /admin/maintenance/window"]);
  });

  it("refuses when too little of the approved window is left", async () => {
    await expect(runMain("--window-end", utc(Date.now() + 600_000), "--run-id", "r1")).rejects.toThrow(/^preflight failed: less than 23 minutes of the approved roster window remain; not starting$/);
    expect(receipts()).toMatchObject([{ verdict: "NO-GO", windowOpened: false }]);
  });

  it("refuses a checkout, config or spec other than the approved ones", async () => {
    vi.stubEnv("ROSTER_APPROVED_RUNNER", "b".repeat(40));
    vi.stubEnv("ROSTER_APPROVED_CONFIG_SHA12", "0".repeat(12));
    vi.stubEnv("ROSTER_APPROVED_SPEC_SHA12", "0".repeat(12));
    host.gitStatus = " M scripts/roster-change.ts\n";
    await expect(runMain("--window-end", end(), "--run-id", "r1")).rejects.toThrow(/preflight failed/);
    const error = receipts()[0]!["startError"];
    for (const want of [/uncommitted changes/, /config changed since/, /runner checkout changed since/, /spec changed since/]) expect(error).toMatch(want);
    expect(gateway.requests).toEqual(["GET /admin/maintenance/window"]);
  });

  it("refuses when the running gateway does not restrict a grant-only model", async () => {
    putConfig({ grantOnly: true });
    put("/etc/gille-inference/gateway/gateway.env", "HOMESERVER_PORT=18080\nHOMESERVER_GRANT_ONLY_MODELS=lfm3-1.7b\n");
    await expect(runMain("--window-end", end(), "--run-id", "r1")).rejects.toThrow(/^preflight failed: the running gateway does not refuse lfm3-1\.7b to keys that do not name it$/);
    expect(receipts()).toMatchObject([{ verdict: "NO-GO", windowOpened: false }]);
  });
});

describe("roster-change --recover", () => {
  const pending = (): void => {
    put(`${LIVE_CONFIG}.promote.pending`, `${BACKUP_ID}\n`);
    put(join(dirname(LIVE_CONFIG), `${BACKUP_ID}.yaml`), "models:\n");
  };

  it("is ready only with a recorded promotion and its backup", async () => {
    expect((await dryRun("--recover")).problems).toEqual([expect.stringMatching(/no interrupted promotion recorded/)]);
    pending();
    expect(await dryRun("--recover")).toMatchObject({ ready: true, mode: "recover", backupId: BACKUP_ID, backupExists: true });
    fs.rmSync(join(dirname(LIVE_CONFIG), `${BACKUP_ID}.yaml`));
    expect((await dryRun("--recover")).problems).toEqual([`recovery backup ${BACKUP_ID} is missing`]);
  });

  it("refuses a recovery record that is not a backup id", async () => {
    put(`${LIVE_CONFIG}.promote.pending`, "../../etc/passwd\n");
    expect((await dryRun("--recover")).problems).toEqual([expect.stringMatching(/recovery record invalid/)]);
  });

  it("writes a NO-GO receipt that still asks for recovery when a check fails", async () => {
    pending();
    host.units["cloudflared.service"]!.active = "failed";
    await expect(runMain("--recover", "--window-end", utc(Date.now() + 3600_000), "--run-id", "r1")).rejects.toThrow(/^preflight failed: cloudflared\.service is failed$/);
    expect(receipts()).toMatchObject([{ mode: "recover", verdict: "NO-GO", windowOpened: false, recovered: false, recoveryNeeded: true, mutated: false }]);
    expect(gateway.requests).toEqual(["GET /admin/maintenance/window"]);
  });
});
