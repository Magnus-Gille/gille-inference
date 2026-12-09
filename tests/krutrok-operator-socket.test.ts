import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({
  request: vi.fn(),
  createServer: vi.fn(),
  lstatSync: vi.fn(),
}));

vi.mock("node:fs", () => ({ lstatSync: calls.lstatSync, chmodSync: vi.fn() }));
vi.mock("node:http", () => ({
  request: calls.request,
  createServer: calls.createServer,
}));

const directory = "/run/krutrok-maintenance";
const socket = `${directory}/gateway.sock`;
const origin = "http://127.0.0.1:1";
const target = `${origin}/admin/maintenance/window`;

function directoryStat(uid = 1001, mode = 0o700) {
  return { uid, mode, isDirectory: () => true, isSocket: () => false };
}

function socketStat(uid = 1001, mode = 0o600) {
  return { uid, mode, isDirectory: () => false, isSocket: () => true };
}

function installSafeSocket(uid = 1001): void {
  calls.lstatSync.mockImplementation((path: string) => {
    if (path === "/" || path === "/run") return directoryStat(0, 0o755);
    if (path === directory) return directoryStat(uid);
    if (path === socket) return socketStat(uid);
    throw new Error(`unexpected path ${path}`);
  });
}

describe("Krutrök operator Unix transport", () => {
  it("refuses an unsafe or wrong-owner socket before opening a request", async () => {
    installSafeSocket(1001);
    const { createKrutrokOperatorFetch } = await import("../src/homeserver/krutrok-operator-socket.js");
    calls.lstatSync.mockImplementation((path: string) => {
      if (path === socket) return socketStat(1002);
      if (path === "/" || path === "/run") return directoryStat(0, 0o755);
      if (path === directory) return directoryStat(1001);
      throw new Error(`unexpected path ${path}`);
    });
    expect(() => createKrutrokOperatorFetch(1001)).toThrow("does not belong to the approved gateway");
    expect(calls.request).not.toHaveBeenCalled();
  });

  it("uses the approved maintenance POST through the socket, with no TCP fallback", async () => {
    installSafeSocket(1001);
    const incoming = Object.assign(Readable.from([Buffer.from('{"ok":true}')]), { statusCode: 200 });
    calls.request.mockImplementation((options: Record<string, unknown>, callback: (response: Readable) => void) => {
      const child = new EventEmitter() as EventEmitter & { end: (body: string) => void };
      child.end = vi.fn(() => callback(incoming));
      return child;
    });
    const { createKrutrokOperatorFetch } = await import("../src/homeserver/krutrok-operator-socket.js");
    const fetcher = createKrutrokOperatorFetch(1001);
    const response = await fetcher(target, {
      method: "POST",
      redirect: "error",
      headers: { authorization: "Bearer fixture", "content-type": "application/json" },
      body: "{}",
    });
    expect(response.status).toBe(200);
    expect(calls.request).toHaveBeenCalledTimes(1);
    const [options] = calls.request.mock.calls[0]!;
    expect(options).toMatchObject({ socketPath: socket, path: "/admin/maintenance/window", method: "POST", agent: false });
    expect(options).not.toHaveProperty("host");
    expect(options).not.toHaveProperty("port");
  });

  it("closes and reads back an opened window over the same socket when prelaunch proof fails", async () => {
    installSafeSocket();
    const now = Date.now();
    const steps: string[] = [];
    calls.request.mockImplementation((options, callback) => {
      const child = new EventEmitter() as EventEmitter & { end: (body: string) => void };
      child.end = (body) => {
        expect(options.socketPath).toBe(socket);
        expect(options.headers.authorization).toBe("Bearer fixture");
        const action = options.method === "GET" ? "status" : JSON.parse(body).action;
        steps.push(action);
        const value = action === "open" ? {
          token: "synthetic-token",
          evidence: { mode: "exclusive", startedAt: new Date(now).toISOString(),
            expiresAt: new Date(now + 60_000).toISOString(),
            runningModels: [{ model: "different-model", state: "ready", ttlSeconds: null }] },
        } : { active: false, restored: true };
        callback(Object.assign(Readable.from([Buffer.from(JSON.stringify(value))]), { statusCode: 200 }));
      };
      return child;
    });
    const { createKrutrokOperatorFetch } = await import("../src/homeserver/krutrok-operator-socket.js");
    const { runKrutrokMaintenanceBridge } = await import("../src/homeserver/krutrok-maintenance-bridge.js");
    const startSupervisor = vi.fn();
    await expect(runKrutrokMaintenanceBridge({
      baseUrl: origin, ttlSeconds: 60, drainTimeoutSeconds: 2,
    }, {
      apiKey: "fixture", fetch: createKrutrokOperatorFetch(1001), now: () => now,
      approvedExpiresAt: new Date(now + 120_000).toISOString(),
      approvedInventory: { residentModels: ["approved-model"], imageModels: null },
      startSupervisor,
    })).rejects.toThrow("did not preserve the approved resident models");
    expect(steps).toEqual(["open", "close", "status"]);
    expect(startSupervisor).not.toHaveBeenCalled();
  });

  it("returns 404 for every method or path outside the maintenance route", async () => {
    let listener: ((request: unknown, response: unknown) => void) | undefined;
    calls.createServer.mockImplementation((handler: typeof listener) => {
      listener = handler;
      return { on: vi.fn(), once: vi.fn(), listen: vi.fn(), close: vi.fn() };
    });
    const handler = vi.fn();
    const { createKrutrokOperatorServer } = await import("../src/homeserver/krutrok-operator-socket.js");
    createKrutrokOperatorServer(handler);
    const response = { setHeader: vi.fn(), writeHead: vi.fn(() => response), end: vi.fn() };
    listener?.({ method: "DELETE", url: "/admin/maintenance/window", headers: {} }, response);
    listener?.({ method: "GET", url: "/admin/maintenance/window", headers: { "content-length": "1" } }, response);
    listener?.({ method: "POST", url: "/admin/maintenance/window?x=1" }, response);
    expect(response.writeHead).toHaveBeenCalledTimes(3);
    expect(response.writeHead).toHaveBeenCalledWith(404);
    expect(handler).not.toHaveBeenCalled();
    const readback = { method: "GET", url: "/admin/maintenance/window", headers: {} };
    listener?.(readback, response);
    expect(handler).toHaveBeenCalledExactlyOnceWith(readback, response);
  });
});
