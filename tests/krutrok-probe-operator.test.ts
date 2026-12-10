import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createHash } from "node:crypto";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

const stage = "/run/krutrok-gpu-supervisor";
const launcher = Buffer.from("approved launcher archive");
const approval = JSON.stringify({ notAfterEpochMs: Date.now() + 60_000 });
const launcherSha256 = createHash("sha256").update(launcher).digest("hex");
const approvalSha256 = createHash("sha256").update(approval).digest("hex");
const operator = JSON.stringify({
  version: 1,
  launcherSha256,
  approvalSha256,
  gatewayUid: 1234,
  ttlSeconds: 30,
  drainTimeoutSeconds: 1,
  abortBeforeExpirySeconds: 5,
  inventory: { residentModels: [], imageModels: null },
});
const operatorSha256 = createHash("sha256").update(operator).digest("hex");

const files = new Map<string, Buffer>([
  [`${stage}/operator.json`, Buffer.from(operator)],
  [`${stage}/approval.json`, Buffer.from(approval)],
  [`${stage}/krutrok-probe.pyz`, launcher],
]);

function stats(mode: number) {
  return {
    isFile: () => true,
    isDirectory: () => false,
    uid: 0n,
    nlink: 1n,
    mode: BigInt(mode),
    size: 1n,
    mtimeNs: 1n,
    ctimeNs: 1n,
  };
}

const fsMock = vi.hoisted(() => {
  const descriptors = new Map<number, { path: string; mode: number }>();
  let nextFd = 10;
  return {
    constants: { O_RDONLY: 0, O_NOFOLLOW: 0, O_NONBLOCK: 0 },
    closeSync: vi.fn(),
    fstatSync: vi.fn((fd: number) => {
      const descriptor = descriptors.get(fd);
      if (!descriptor) throw new Error(`unknown descriptor ${fd}`);
      return { ...stats(descriptor.mode), size: BigInt(files.get(descriptor.path)?.length ?? 0) };
    }),
    lstatSync: vi.fn((path: string) => {
      if (path === stage) return { ...stats(0o700), isFile: () => false, isDirectory: () => true };
      return { ...stats(0o755), isFile: () => false, isDirectory: () => true };
    }),
    openSync: vi.fn((path: string) => {
      if (!files.has(path)) throw new Error(`missing ${path}`);
      const fd = nextFd++;
      descriptors.set(fd, { path, mode: path.endsWith("operator.json") || path.endsWith("approval.json") ? 0o600 : 0o400 });
      return fd;
    }),
    readSync: vi.fn((fd: number, target: Buffer, offset: number, length: number, position: number) => {
      const descriptor = descriptors.get(fd);
      if (!descriptor) throw new Error(`unknown descriptor ${fd}`);
      const source = files.get(descriptor.path)!;
      const count = Math.min(length, source.length - position);
      source.copy(target, offset, position, position + count);
      return count;
    }),
  };
});

const bridge = vi.hoisted(() => ({ runKrutrokMaintenanceBridge: vi.fn() }));
const inventory = vi.hoisted(() => ({ approvedInventory: vi.fn((value: unknown) => value) }));
const operatorSocket = vi.hoisted(() => ({
  KRUTROK_OPERATOR_ORIGIN: "http://127.0.0.1:1",
  createKrutrokOperatorFetch: vi.fn(),
}));

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
vi.mock("node:fs", () => fsMock);
vi.mock("../src/homeserver/krutrok-maintenance-bridge.js", () => bridge);
vi.mock("../src/homeserver/krutrok-protected-state.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/homeserver/krutrok-protected-state.js")>(),
  ...inventory,
}));
vi.mock("../src/homeserver/krutrok-operator-socket.js", () => operatorSocket);

describe("owner Krutrök probe operator", () => {
  let removedProxyEnvironment: Record<string, string | undefined> = {};
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    vi.spyOn(process, "getuid").mockReturnValue(0);
    vi.spyOn(process, "geteuid").mockReturnValue(0);
    vi.spyOn(process, "execArgv", "get").mockReturnValue([]);
    vi.mocked(fsMock.lstatSync).mockImplementation((path: string) => {
      if (path === stage) return { isFile: () => false, isDirectory: () => true, uid: 0, mode: 0o40700 } as never;
      return { isFile: () => false, isDirectory: () => true, uid: 0, mode: 0o40755 } as never;
    });
    removedProxyEnvironment = {};
    for (const key of Object.keys(process.env).filter((value) => /^(?:NODE_OPTIONS|NODE_USE_ENV_PROXY|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY)$/i.test(value))) {
      removedProxyEnvironment[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(removedProxyEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    vi.restoreAllMocks();
  });

  it("rejects an archive-plan digest mismatch before opening the gateway", async () => {
    const { runApprovedKrutrokProbe } = await import("../src/homeserver/krutrok-probe-operator.js");
    files.set(`${stage}/krutrok-probe.pyz`, Buffer.from("tampered archive"));
    await expect(runApprovedKrutrokProbe(operatorSha256, "fixture-key", new AbortController().signal))
      .rejects.toThrow("does not match its approved digest");
    files.set(`${stage}/krutrok-probe.pyz`, launcher);
    expect(bridge.runKrutrokMaintenanceBridge).not.toHaveBeenCalled();
  });

  it("rejects a writable supervisor stage before opening the gateway", async () => {
    const { lstatSync } = await import("node:fs");
    vi.mocked(lstatSync).mockImplementation((path: string) => {
      if (path === stage) return { isFile: () => false, isDirectory: () => true, uid: 0, mode: 0o40755 } as never;
      return { isFile: () => false, isDirectory: () => true, uid: 0, mode: 0o40755 } as never;
    });
    const { runApprovedKrutrokProbe } = await import("../src/homeserver/krutrok-probe-operator.js");
    await expect(runApprovedKrutrokProbe(operatorSha256, "fixture-key", new AbortController().signal))
      .rejects.toThrow("unsafe Krutrök supervisor staging directory");
    expect(bridge.runKrutrokMaintenanceBridge).not.toHaveBeenCalled();
  });

  it("runs the isolated read-only peer and verifies its single private observation", async () => {
    const { spawn } = await import("node:child_process");
    const { runApprovedKrutrokRecoveryObservation } = await import("../src/homeserver/krutrok-probe-operator.js");
    const bootId = "11111111-2222-4333-8444-555555555555";
    const runId = "a".repeat(32);
    const deadlineNs = "18000000001";
    const leaseDigest = "d".repeat(64);
    const frame = ["observe-recovery", "0123456789abcdef", bootId, runId, deadlineNs, leaseDigest].join(" ");
    const fetch = vi.fn(async () => Response.json({
      observed: true, bootId, runId, deadlineNs, leaseDigest, mutexState: "matched",
      probeHealth: { residentModels: [], imageModels: null, oomKills: 0 },
    }));
    operatorSocket.createKrutrokOperatorFetch.mockReturnValue(fetch);
    const requests = new PassThrough();
    const replies = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      stdio: [null, null, null, replies, requests, undefined],
      exitCode: null as number | null,
      signalCode: null,
      kill: vi.fn(),
    });
    let wire = "";
    replies.on("data", (chunk: Buffer) => { wire += chunk.toString("ascii"); });
    replies.once("finish", () => {
      child.exitCode = 0;
      child.emit("close", 0, null);
    });
    vi.mocked(spawn).mockImplementation(() => {
      queueMicrotask(() => requests.end(Buffer.from(frame + "\n")));
      return child as never;
    });
    await runApprovedKrutrokRecoveryObservation(operatorSha256, "fixture-owner-key", new AbortController().signal);
    expect(wire).toBe(frame + " matched 0\n");
    expect(fetch).toHaveBeenCalledOnce();
    expect(bridge.runKrutrokMaintenanceBridge).not.toHaveBeenCalled();
    const [command, args, options] = vi.mocked(spawn).mock.calls[0]!;
    expect(command).toBe("/usr/bin/python3");
    expect(args).toEqual(["-I", "-S", "-B", "/proc/self/fd/5", "--observe-recovery", approvalSha256]);
    expect(options?.env).toEqual({ PATH: "/usr/bin:/bin", LC_ALL: "C", HOME: "/nonexistent" });
    expect(child.kill).not.toHaveBeenCalled();
  });

  it.each([false, true])("uses a separate approval and two independent channels (restore = %s)", async (restore) => {
    const { spawn } = await import("node:child_process");
    const { runApprovedKrutrokOrphanRetention, runApprovedKrutrokOrphanRestoration } =
      await import("../src/homeserver/krutrok-probe-operator.js");
    const commandName = restore ? "--restore-quarantined" : "--quarantine-orphan";
    const runOperator = restore ? runApprovedKrutrokOrphanRestoration : runApprovedKrutrokOrphanRetention;
    const bootId = "11111111-2222-4333-8444-555555555555";
    const runId = "a".repeat(32);
    const deadlineNs = "18000000001";
    const leaseDigest = "d".repeat(64);
    const leaseRoot = [21, 43];
    const leaseRootDigest = createHash("sha256").update(JSON.stringify(["gpu-lease-root-v1", ...leaseRoot])).digest("hex");
    const packetPath = stage + (restore ? "/readiness-approval.json" : "/quarantine-approval.json");
    const packet = Buffer.from(JSON.stringify({
      version: 1, operation: restore ? "restore-quarantined" : "retain-orphan", bootId, runId,
      operatorSha256, launchSha256: approvalSha256, gatewayUid: 1234, notAfterEpochMs: Date.now() + 60_000,
      leaseRoot, resumeIntentSha256: restore ? "e".repeat(64) : null,
    }));
    const recoverySha256 = createHash("sha256").update(packet).digest("hex");
    files.set(packetPath, packet);
    const frame = (nonce: string) => ["observe-quarantine", nonce, bootId, runId, deadlineNs, leaseDigest,
      leaseRootDigest].join(" ");
    const initialState = restore ? "absent" : "matched";
    const states = [initialState, "absent"];
    const fetch = vi.fn(async () => Response.json({
      observed: true, bootId, runId, deadlineNs, leaseDigest, leaseRootDigest, mutexState: states.shift(),
      probeHealth: { residentModels: [], imageModels: null, oomKills: 0 },
    }));
    operatorSocket.createKrutrokOperatorFetch.mockReturnValue(fetch);
    const beforeRequest = new PassThrough();
    const beforeReply = new PassThrough();
    const afterRequest = new PassThrough();
    const afterReply = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      stdio: [null, null, null, beforeReply, beforeRequest, undefined, afterReply, afterRequest],
      exitCode: null as number | null,
      signalCode: null,
    });
    let pre = "", post = "";
    beforeReply.on("data", (chunk: Buffer) => { pre += chunk.toString("ascii"); });
    afterReply.on("data", (chunk: Buffer) => { post += chunk.toString("ascii"); });
    beforeReply.once("finish", () => afterRequest.end(Buffer.from(frame("1234567890abcdef") + "\n")));
    afterReply.once("finish", () => {
      child.exitCode = 0;
      child.emit("close", 0, null);
    });
    vi.mocked(spawn).mockImplementation(() => {
      queueMicrotask(() => beforeRequest.end(Buffer.from(frame("0123456789abcdef") + "\n")));
      return child as never;
    });
    try {
      await runOperator(operatorSha256, recoverySha256, "fixture-owner-key", new AbortController().signal);
    } finally { files.delete(packetPath); }
    expect(pre).toBe(frame("0123456789abcdef") + " " + initialState + " 0\n");
    expect(post).toBe(frame("1234567890abcdef") + " absent 0\n");
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(operatorSocket.createKrutrokOperatorFetch).toHaveBeenCalledWith(1234);
    expect(bridge.runKrutrokMaintenanceBridge).not.toHaveBeenCalled();
    const [command, args, options] = vi.mocked(spawn).mock.calls[0]!;
    expect(command).toBe("/usr/bin/python3");
    expect(args).toEqual(["-I", "-S", "-B", "/proc/self/fd/5", commandName,
      operatorSha256, approvalSha256, recoverySha256]);
    expect(options?.stdio).toEqual(["ignore", "inherit", "inherit", "pipe", "pipe", expect.any(Number), "pipe", "pipe"]);
    expect(options?.env).toEqual({ PATH: "/usr/bin:/bin", LC_ALL: "C", HOME: "/nonexistent" });
  });

  it("refuses to open readiness using a retention approval or an unbound archive", async () => {
    const { spawn } = await import("node:child_process");
    const { runApprovedKrutrokOrphanRestoration } = await import("../src/homeserver/krutrok-probe-operator.js");
    const packetPath = stage + "/readiness-approval.json";
    try {
      for (const operation of ["retain-orphan", "restore-quarantined"]) {
        const packet = Buffer.from(JSON.stringify({
          version: 1, operation, bootId: "11111111-2222-4333-8444-555555555555", runId: "a".repeat(32),
          operatorSha256, launchSha256: approvalSha256, gatewayUid: 1234, notAfterEpochMs: Date.now() + 60_000,
          leaseRoot: [21, 43], resumeIntentSha256: null,
        }));
        files.set(packetPath, packet);
        await expect(runApprovedKrutrokOrphanRestoration(operatorSha256,
          createHash("sha256").update(packet).digest("hex"), "fixture-owner-key", new AbortController().signal))
          .rejects.toThrow("operator approval");
      }
    } finally { files.delete(packetPath); }
    expect(spawn).not.toHaveBeenCalled();
    expect(operatorSocket.createKrutrokOperatorFetch).not.toHaveBeenCalled();
  });

  it("rejects a recovery approval for another operator before spawning or authenticating", async () => {
    const { spawn } = await import("node:child_process");
    const { runApprovedKrutrokOrphanRetention } = await import("../src/homeserver/krutrok-probe-operator.js");
    const packetPath = stage + "/quarantine-approval.json";
    const packet = Buffer.from(JSON.stringify({
      version: 1, operation: "retain-orphan", bootId: "11111111-2222-4333-8444-555555555555", runId: "a".repeat(32),
      operatorSha256: "f".repeat(64), launchSha256: approvalSha256, gatewayUid: 1234,
      notAfterEpochMs: Date.now() + 60_000, leaseRoot: [21, 43],
    }));
    files.set(packetPath, packet);
    try {
      await expect(runApprovedKrutrokOrphanRetention(operatorSha256, createHash("sha256").update(packet).digest("hex"),
        "fixture-owner-key", new AbortController().signal)).rejects.toThrow("operator approval");
    } finally { files.delete(packetPath); }
    expect(spawn).not.toHaveBeenCalled();
    expect(operatorSocket.createKrutrokOperatorFetch).not.toHaveBeenCalled();
  });

  it("stops the detached diagnostic process group once on cancellation", async () => {
    const { spawn } = await import("node:child_process");
    const { runApprovedKrutrokRecoveryObservation } = await import("../src/homeserver/krutrok-probe-operator.js");
    const controller = new AbortController();
    const fetch = vi.fn();
    operatorSocket.createKrutrokOperatorFetch.mockReturnValue(fetch);
    const child = Object.assign(new EventEmitter(), {
      pid: 87_654,
      stdio: [null, null, null, new PassThrough(), new PassThrough(), undefined],
      exitCode: null,
      signalCode: null as string | null,
    });
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      child.signalCode = "SIGKILL";
      child.emit("close", null, child.signalCode);
      return true;
    });
    vi.mocked(spawn).mockImplementation(() => {
      queueMicrotask(() => controller.abort());
      return child as never;
    });
    await expect(runApprovedKrutrokRecoveryObservation(operatorSha256, "fixture-owner-key", controller.signal))
      .rejects.toThrow();
    expect(kill).toHaveBeenCalledExactlyOnceWith(-child.pid, "SIGKILL");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("uses fixed Python, sanitized environment, and inherited FDs 3, 4 and 5", async () => {
    const childProcess = await import("node:child_process");
    const privateFetch = vi.fn();
    operatorSocket.createKrutrokOperatorFetch.mockReturnValue(privateFetch);
    const child = Object.assign(new EventEmitter(), {
      stdio: [null, null, null, new PassThrough(), new PassThrough(), undefined],
      kill: vi.fn(),
    });
    vi.mocked(childProcess.spawn).mockReturnValue(child as never);
    let capturedPlan: Record<string, unknown> | undefined;
    let capturedFetch: unknown;
    bridge.runKrutrokMaintenanceBridge.mockImplementation(async (plan, deps) => {
      capturedPlan = plan;
      capturedFetch = deps.fetch;
      const controller = new AbortController();
      const peer = deps.startSupervisor({ expiresAt: new Date(Date.now() + 30_000).toISOString() }, controller.signal, Date.now() + 10_000);
      controller.abort();
      expect(child.kill).not.toHaveBeenCalled();
      (peer.requests as PassThrough).push(Buffer.from("ready"));
      await new Promise((resolve) => setImmediate(resolve));
      expect(child.kill).toHaveBeenCalledWith("SIGUSR1");
      child.emit("exit", 0, null);
      await peer.completion;
      return { childExitCode: 0 };
    });
    const { runApprovedKrutrokProbe } = await import("../src/homeserver/krutrok-probe-operator.js");
    await expect(runApprovedKrutrokProbe(operatorSha256, "fixture-key", new AbortController().signal))
      .resolves.toMatchObject({ childExitCode: 0 });
    const [command, args, options] = vi.mocked(childProcess.spawn).mock.calls[0]!;
    expect(command).toBe("/usr/bin/python3");
    expect(args?.slice(0, 3)).toEqual(["-I", "-S", "-B"]);
    expect(options?.detached).toBe(true);
    expect(options?.cwd).toBe("/");
    expect(options?.env).toEqual({ PATH: "/usr/bin:/bin", LC_ALL: "C", HOME: "/nonexistent" });
    expect(options?.stdio?.slice(0, 5)).toEqual(["ignore", "inherit", "inherit", "pipe", "pipe"]);
    expect(typeof options?.stdio?.[5]).toBe("number");
    expect(operatorSocket.createKrutrokOperatorFetch).toHaveBeenCalledWith(1234);
    expect(capturedFetch).toBe(privateFetch);
    expect(capturedPlan).toMatchObject({ baseUrl: "http://127.0.0.1:1" });
  });
});
