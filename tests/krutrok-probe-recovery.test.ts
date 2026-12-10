import { once } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { observeKrutrokRecovery } from "../src/homeserver/krutrok-probe-recovery.js";
import type { KrutrokProtectedInventory } from "../src/homeserver/krutrok-protected-state.js";

const API_KEY = "fixture-operator-key";
const NONCE = "0123456789abcdef";
const BOOT_ID = "12345678-1234-4234-8234-123456789abc";
const RUN_ID = "a".repeat(32);
const DEADLINE_NS = "1700000000000";
const LEASE_DIGEST = "b".repeat(64);
const FRAME = `observe-recovery ${NONCE} ${BOOT_ID} ${RUN_ID} ${DEADLINE_NS} ${LEASE_DIGEST}`;

const INVENTORY: KrutrokProtectedInventory = { residentModels: ["m1"], imageModels: null };
const HEALTH = { residentModels: ["m1"], imageModels: null, oomKills: 7 };

type Capture = Writable & { text: string };

function captureWritable(): Capture {
  const output = new Writable({
    write(chunk, _encoding, callback) {
      output.text += Buffer.from(chunk).toString("ascii");
      callback();
    },
  }) as Capture;
  output.text = "";
  return output;
}

function recoveryResponse(overrides: Record<string, unknown> = {}, status = 200): Response {
  return new Response(JSON.stringify({
    observed: true,
    bootId: BOOT_ID,
    runId: RUN_ID,
    deadlineNs: DEADLINE_NS,
    leaseDigest: LEASE_DIGEST,
    mutexState: "absent",
    probeHealth: HEALTH,
    ...overrides,
  }), { status, headers: { "content-type": "application/json" } });
}

function start(
  chunks: readonly string[],
  response: Response = recoveryResponse(),
  signal = new AbortController().signal,
  quarantine?: Parameters<typeof observeKrutrokRecovery>[2]["quarantine"],
) {
  const requests = new PassThrough();
  const replies = captureWritable();
  const finished = once(replies, "finish");
  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    void input;
    void init;
    return response;
  });
  const promise = observeKrutrokRecovery(requests, replies, {
    fetch: fetchMock,
    apiKey: API_KEY,
    inventory: INVENTORY,
    signal,
    ...(quarantine === undefined ? {} : { quarantine }),
  });
  for (const chunk of chunks) requests.write(Buffer.from(chunk, "ascii"));
  requests.end();
  return { promise, finished, replies, fetchMock };
}

describe("observeKrutrokRecovery", () => {
  it.each([
    ["complete frame", [FRAME + "\n"]],
    ["split frame", [FRAME.slice(0, 31), FRAME.slice(31), "\n"]],
  ])("accepts a %s and emits one bound acknowledgement", async (_label, chunks) => {
    const run = start(chunks);
    await run.promise;
    await run.finished;
    expect(run.replies.text).toBe(`${FRAME} absent 7\n`);
    expect(run.replies.writableEnded).toBe(true);
    expect(run.fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = run.fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:1/admin/maintenance/window");
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("error");
    expect(init.cache).toBe("no-store");
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${API_KEY}`);
    expect(new Headers(init.headers).get("content-type")).toBe("application/json");
    expect(JSON.parse(String(init.body))).toEqual({
      action: "observe-recovery", bootId: BOOT_ID, runId: RUN_ID,
      deadlineNs: DEADLINE_NS, leaseDigest: LEASE_DIGEST,
    });
  });

  it("binds the quarantine observation to the approved queue digest", async () => {
    const leaseRootDigest = "c".repeat(64);
    const frame = FRAME.replace("observe-recovery", "observe-quarantine") + " " + leaseRootDigest;
    const quarantine = { bootId: BOOT_ID, runId: RUN_ID, leaseRootDigest };
    const accepted = start([frame + "\n"], recoveryResponse({ leaseRootDigest }), undefined, quarantine);
    await accepted.promise;
    expect(accepted.replies.text).toBe(frame + " absent 7\n");
    const malformed = start([frame + "\n"], recoveryResponse({ leaseRootDigest }), undefined,
      { ...quarantine, leaseRootDigest: "d".repeat(64) });
    await expect(malformed.promise).rejects.toThrow("unbound");
    expect(malformed.fetchMock).not.toHaveBeenCalled();
    const mismatchedReply = start([frame + "\n"], recoveryResponse({ leaseRootDigest: "e".repeat(64) }),
      undefined, quarantine);
    await expect(mismatchedReply.promise).rejects.toThrow("did not match");
    expect(mismatchedReply.replies.text).toBe("");
  });

  it("requires the same lease and an absent mutex for the post-retention observation", async () => {
    const leaseRootDigest = "c".repeat(64);
    const frame = FRAME.replace("observe-recovery", "observe-quarantine") + " " + leaseRootDigest;
    const quarantine = { bootId: BOOT_ID, runId: RUN_ID, leaseRootDigest,
      afterRetention: { leaseDigest: LEASE_DIGEST, deadlineNs: DEADLINE_NS } };
    const wrongLease = start([frame.replace(LEASE_DIGEST, "e".repeat(64)) + "\n"], undefined, undefined, quarantine);
    await expect(wrongLease.promise).rejects.toThrow("unbound");
    expect(wrongLease.fetchMock).not.toHaveBeenCalled();
    const occupied = start([frame + "\n"], recoveryResponse({ leaseRootDigest, mutexState: "matched" }),
      undefined, quarantine);
    await expect(occupied.promise).rejects.toThrow("did not match");
    expect(occupied.replies.text).toBe("");
  });

  it("requires an absent holder on the first observation when restoring readiness", async () => {
    const leaseRootDigest = "c".repeat(64);
    const frame = FRAME.replace("observe-recovery", "observe-quarantine") + " " + leaseRootDigest;
    const run = start([frame + "\n"], recoveryResponse({ leaseRootDigest, mutexState: "matched" }), undefined,
      { bootId: BOOT_ID, runId: RUN_ID, leaseRootDigest, requireAbsent: true });
    await expect(run.promise).rejects.toThrow("did not match");
    expect(run.replies.text).toBe("");
  });

  it("rejects a doubled request frame without a positive acknowledgement", async () => {
    const run = start([`${FRAME}\n${FRAME}\n`]);
    await expect(run.promise).rejects.toThrow();
    expect(run.replies.text).toBe("");
    expect(run.fetchMock).not.toHaveBeenCalled();
  });

  it("rejects malformed or oversized request frames before fetch", async () => {
    for (const request of [
      `${FRAME.replace(NONCE, "bad")}\n`,
      `${FRAME}${"x".repeat(512)}\n`,
    ]) {
      const run = start([request]);
      await expect(run.promise).rejects.toThrow();
      expect(run.replies.text).toBe("");
      expect(run.fetchMock).not.toHaveBeenCalled();
    }
  });

  it("rejects an already-cancelled request without fetch or acknowledgement", async () => {
    const controller = new AbortController();
    controller.abort();
    const run = start([`${FRAME}\n`], recoveryResponse(), controller.signal);
    await expect(run.promise).rejects.toThrow();
    expect(run.replies.text).toBe("");
    expect(run.fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["run", { runId: "c".repeat(32) }],
    ["lease", { leaseDigest: "c".repeat(64) }],
  ])("rejects a response bound to a different recovery %s", async (_label, binding) => {
    const run = start([`${FRAME}\n`], recoveryResponse(binding));
    await expect(run.promise).rejects.toThrow();
    expect(run.replies.text).toBe("");
  });

  it.each([
    ["HTTP failure", new Response("busy", { status: 503 })],
    ["invalid OOM count", recoveryResponse({ probeHealth: { ...HEALTH, oomKills: -1 } })],
    ["invalid mutex state", recoveryResponse({ mutexState: "occupied" })],
  ])("rejects a response with %s and emits no positive acknowledgement", async (_label, response) => {
    const run = start([`${FRAME}\n`], response);
    await expect(run.promise).rejects.toThrow();
    expect(run.replies.text).toBe("");
  });

  it.each([
    ["resident model drift", { ...HEALTH, residentModels: ["m2"] }],
    ["image model drift", { ...HEALTH, imageModels: ["vision-v2"] }],
  ])("rejects %s in the protected inventory", async (_label, probeHealth) => {
    const run = start([`${FRAME}\n`], recoveryResponse({ probeHealth }));
    await expect(run.promise).rejects.toThrow();
    expect(run.replies.text).toBe("");
  });
});
