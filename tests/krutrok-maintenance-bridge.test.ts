import { spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { runKrutrokMaintenanceBridge } from "../src/homeserver/krutrok-maintenance-bridge.js";

const plan = { baseUrl: "http://127.0.0.1:8080", ttlSeconds: 30, drainTimeoutSeconds: 1 };
const opened = { mode: "exclusive", startedAt: "1970-01-01T00:00:02.000Z",
  expiresAt: "1970-01-01T00:00:32.000Z", runningModels: [] };
const approvedExpiresAt = "1970-01-01T00:01:00.000Z";
const probeHealth = { residentModels: [], oomKills: 0, imageModels: null };
const leaseDigest = "a".repeat(64);
const peerSource = String.raw`
import os, sys, time
from scripts.lib.krutrok_probe_supervisor import ProbeRefused
from scripts.lib.krutrok_probe_window import GatewayBoundProbeHost, WindowControl

class Host:
    def require_work_authorized(self): pass
    def verify_host_preflight(self): pass
    def claim_approved_run(self): pass
    def verify_restoration(self): pass

assert 'M5_MAINTENANCE_KEY' not in os.environ
# Use distinct, deterministic nonces so each response must echo the exact
# request frame. WindowControl rejects stale or cross-operation acknowledgements.
nonces = iter((b'nonce001', b'nonce002', b'nonce003'))
def fixture_urandom(length):
    assert length == 8
    return next(nonces)
os.urandom = fixture_urandom
control = WindowControl(3, 4, time.monotonic_ns() + 10_000_000_000, clock=time.monotonic_ns)
assert not os.get_inheritable(3) and not os.get_inheritable(4)
if sys.argv[1] == 'early':
    control.exchange(b'retire')
    raise SystemExit('retirement must not be acknowledged out of order')
host = GatewayBoundProbeHost(control, Host())
host.verify_window_and_host()
assert host.verified_lease_digest() == 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
try:
    host.verify_owned_window()
    status = 0
except ProbeRefused:
    status = 2
host.verify_restoration()
host.release_window_and_verify()
raise SystemExit(status)
`;

function startPeer(mode: string) {
  return () => {
    const child = spawn("python3", ["-B", "-c", peerSource, mode], {
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", LC_ALL: "C" },
      stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
    });
    const completion = new Promise<number>((resolve, reject) => {
      let diagnostics = "";
      child.stderr?.on("data", (value: Buffer) => { diagnostics = (diagnostics + value).slice(-2000); });
      child.once("error", reject);
      child.once("close", (code) => {
        if (code === 0 || code === 2) resolve(code);
        else reject(new Error(`probe peer exited (${code}): ${diagnostics}`));
      });
    });
    return { requests: child.stdio[4] as Readable, replies: child.stdio[3] as Writable, completion };
  };
}

function gateway({ refuseRelease = false, rejectRetirement = false, retirementState = probeHealth,
                   closedState = probeHealth, missingLeaseDigest = false, changedLeaseDigest = false } = {}) {
  const actions: string[] = [];
  let proofs = 0;
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "GET") {
      actions.push("status");
      return Response.json({ active: false });
    }
    const body = JSON.parse(String(init?.body)) as { action: string; token?: string; probeHealth?: boolean };
    actions.push(body.action);
    expect(init?.redirect).toBe("error");
    if (body.action === "open") return Response.json({ token: "opaque-private-token", evidence: opened }, { status: 201 });
    expect(body.token).toBe("opaque-private-token");
    if (body.action === "verify") {
      expect(body.probeHealth).toBe(true);
      if (++proofs === 2 && refuseRelease) return Response.json({}, { status: 503 });
      const proof = { verified: true, evidence: opened, probeHealth: proofs === 3 ? retirementState : probeHealth } as Record<string, unknown>;
      if (!missingLeaseDigest) proof.leaseDigest = changedLeaseDigest && proofs >= 3 ? "b".repeat(64) : leaseDigest;
      return Response.json(proof);
    }
    return Response.json({ restored: !rejectRetirement,
      ...(body.probeHealth ? { active: false, probeHealth: closedState } : {}) });
  });
  return { fetch, actions };
}

const dependencyDefaults = { apiKey: "fixture-admin-key", now: () => 2_000, approvedExpiresAt,
  approvedInventory: { residentModels: [], imageModels: null } };

describe("private Krutrök maintenance bridge", () => {
  it("completes ownership proof and retirement across a real inherited Python pipe pair", async () => {
    const { fetch, actions } = gateway();
    const result = await runKrutrokMaintenanceBridge(plan, {
      ...dependencyDefaults, fetch, startSupervisor: startPeer("normal"),
    });
    expect(actions).toEqual(["open", "verify", "verify", "verify", "close"]);
    expect(result).toMatchObject({ restored: true, childExitCode: 0 });
    expect(JSON.stringify(result)).not.toContain("opaque-private-token");
  });

  it("keeps an out-of-order peer from retiring", async () => {
    const { fetch, actions } = gateway();
    await expect(runKrutrokMaintenanceBridge(plan, {
      ...dependencyDefaults, fetch, startSupervisor: startPeer("early"),
    })).rejects.toThrow("runtime cleanup is unverified");
    expect(actions).toEqual(["open"]);
  });

  it("allows retirement after a refused launch proof and verified host cleanup", async () => {
    const { fetch, actions } = gateway({ refuseRelease: true });
    await expect(runKrutrokMaintenanceBridge(plan, {
      ...dependencyDefaults, fetch, startSupervisor: startPeer("normal"),
    })).resolves.toMatchObject({ childExitCode: 2, restored: true });
    expect(actions).toEqual(["open", "verify", "verify", "verify", "close"]);
  });

  it("never repeats a close that did not confirm retirement", async () => {
    const { fetch, actions } = gateway({ rejectRetirement: true });
    await expect(runKrutrokMaintenanceBridge(plan, {
      ...dependencyDefaults, fetch, startSupervisor: startPeer("normal"),
    })).rejects.toThrow("did not confirm retirement");
    expect(actions).toEqual(["open", "verify", "verify", "verify", "close"]);
  });

  it("does not start a supervisor after the owner aborts opening", async () => {
    const ctl = new AbortController();
    const fixture = gateway();
    const startSupervisor = vi.fn(startPeer("normal"));
    const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const response = await fixture.fetch(url, init);
      if (JSON.parse(String(init?.body ?? "{}"))?.action === "open") ctl.abort(new Error("owner stopped"));
      return response;
    });
    await expect(runKrutrokMaintenanceBridge(plan, {
      ...dependencyDefaults, fetch, signal: ctl.signal, startSupervisor,
    })).rejects.toThrow("owner stopped");
    expect(startSupervisor).not.toHaveBeenCalled();
    expect(fixture.actions).toEqual(["open", "close", "status"]);
  });

  it("refuses a release verification overtaken by owner abort and still permits retirement", async () => {
    const ctl = new AbortController();
    const fixture = gateway();
    let proofCount = 0;
    let launcherSawAbort = false;
    const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const response = await fixture.fetch(url, init);
      if (JSON.parse(String(init?.body ?? "{}"))?.action === "verify" && ++proofCount === 2) ctl.abort();
      return response;
    });
    await expect(runKrutrokMaintenanceBridge(plan, {
      ...dependencyDefaults, fetch, signal: ctl.signal,
      startSupervisor: (_opened, signal) => {
        signal.addEventListener("abort", () => { launcherSawAbort = true; }, { once: true });
        return startPeer("normal")();
      },
    })).resolves.toMatchObject({ childExitCode: 2, restored: true });
    expect(launcherSawAbort).toBe(true);
    expect(fixture.actions).toEqual(["open", "verify", "verify", "verify", "close"]);
  });

  it("holds the window when protected OOM state drifts before retirement", async () => {
    const { fetch, actions } = gateway({ retirementState: { ...probeHealth, oomKills: 1 } });
    await expect(runKrutrokMaintenanceBridge(plan, {
      ...dependencyDefaults, fetch, startSupervisor: startPeer("normal"),
    })).rejects.toThrow("runtime cleanup is unverified");
    expect(actions).toEqual(["open", "verify", "verify", "verify"]);
  });

  it("refuses a retirement acknowledgement when inventory drifts during owned close", async () => {
    const { fetch, actions } = gateway({ closedState: { ...probeHealth, residentModels: ["different"] } });
    await expect(runKrutrokMaintenanceBridge(plan, {
      ...dependencyDefaults, fetch, startSupervisor: startPeer("normal"),
    })).rejects.toThrow("inventory drift");
    expect(actions).toEqual(["open", "verify", "verify", "verify", "close"]);
  });

  it("refuses a probe when the gateway omits the lease recovery identity", async () => {
    const { fetch, actions } = gateway({ missingLeaseDigest: true });
    await expect(runKrutrokMaintenanceBridge(plan, {
      ...dependencyDefaults, fetch, startSupervisor: startPeer("normal"),
    })).rejects.toThrow("runtime cleanup is unverified");
    expect(actions).toEqual(["open", "verify"]);
  });

  it("retains the window when the gateway changes the lease recovery identity", async () => {
    const { fetch, actions } = gateway({ changedLeaseDigest: true });
    await expect(runKrutrokMaintenanceBridge(plan, {
      ...dependencyDefaults, fetch, startSupervisor: startPeer("normal"),
    })).rejects.toThrow("runtime cleanup is unverified");
    expect(actions).toEqual(["open", "verify", "verify", "verify"]);
  });

  it("never launches against a resident set outside the approved inventory", async () => {
    const { fetch, actions } = gateway();
    const startSupervisor = vi.fn(startPeer("normal"));
    await expect(runKrutrokMaintenanceBridge(plan, {
      ...dependencyDefaults, fetch, startSupervisor, approvedInventory: { residentModels: ["unexpected"], imageModels: null },
    })).rejects.toThrow("approved resident models");
    expect(startSupervisor).not.toHaveBeenCalled();
    expect(actions).toEqual(["open", "close", "status"]);
  });

  it("refuses an envelope too short for the requested lease without calling the gateway", async () => {
    const { fetch } = gateway();
    await expect(runKrutrokMaintenanceBridge(plan, {
      ...dependencyDefaults, fetch, approvedExpiresAt: "1970-01-01T00:00:29.000Z",
      startSupervisor: startPeer("normal"),
    })).rejects.toThrow("exceeds the approved bounds");
    expect(fetch).not.toHaveBeenCalled();
  });
});
