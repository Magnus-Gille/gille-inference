import { describe, it, expect, afterEach, vi } from "vitest";
import type { ServerResponse } from "node:http";
import {
  SSE_KEEPALIVE_COMMENT,
  SseKeepalive,
  startSseKeepalive,
  sseKeepaliveFor,
} from "../src/homeserver/sse-keepalive.js";
import { makeError, sendError } from "../src/homeserver/errors.js";

interface FakeRes {
  headersSent: boolean;
  writableEnded: boolean;
  destroyed: boolean;
  writableNeedDrain: boolean;
  headCalls: Array<{ status: number; headers?: Record<string, string> }>;
  writes: string[];
  ended: boolean;
  endPayload?: string;
  writeHead(status: number, headers?: Record<string, string>): void;
  write(chunk: string): boolean;
  end(payload?: string): void;
}

function makeRes(): FakeRes {
  const res: FakeRes = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writableNeedDrain: false,
    headCalls: [],
    writes: [],
    ended: false,
    writeHead(status, headers) {
      this.headCalls.push({ status, headers });
      this.headersSent = true;
    },
    write(chunk) {
      this.writes.push(chunk);
      return true;
    },
    end(payload) {
      this.ended = true;
      this.writableEnded = true;
      if (payload !== undefined) this.endPayload = payload;
    },
  };
  return res;
}

function asRes(res: FakeRes): ServerResponse {
  return res as unknown as ServerResponse;
}

const HEADERS = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache",
  Connection: "keep-alive",
};

function start(res: FakeRes, afterMs = 1000, intervalMs = 5000): SseKeepalive {
  return startSseKeepalive(asRes(res), { afterMs, intervalMs, headers: HEADERS });
}

afterEach(() => {
  vi.useRealTimers();
});

describe("sse-keepalive", () => {
  it("writes nothing before afterMs, then a 200 head with one comment, then one comment per intervalMs", () => {
    vi.useFakeTimers();
    const res = makeRes();
    const keepalive = start(res);
    expect(sseKeepaliveFor(res)).toBe(keepalive);
    expect(keepalive.committed).toBe(false);

    vi.advanceTimersByTime(999);
    expect(res.writes).toHaveLength(0);
    expect(res.headersSent).toBe(false);

    vi.advanceTimersByTime(1);
    expect(res.headCalls).toEqual([{ status: 200, headers: HEADERS }]);
    expect(res.writes).toEqual([SSE_KEEPALIVE_COMMENT]);
    expect(keepalive.committed).toBe(true);

    vi.advanceTimersByTime(4999);
    expect(res.writes).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(res.writes).toHaveLength(2);
    vi.advanceTimersByTime(5000);
    expect(res.writes).toHaveLength(3);
  });

  it("sendError before afterMs keeps the real status, Retry-After header and JSON body, and no comment follows", () => {
    vi.useFakeTimers();
    const res = makeRes();
    start(res);
    const env = makeError("server_busy", { retryAfterSeconds: 7, busyReason: "owner_queue_timeout" });

    sendError(asRes(res), env);

    expect(res.headCalls).toEqual([{ status: 503, headers: env.headers }]);
    expect(env.headers["Retry-After"]).toBe("7");
    expect(res.ended).toBe(true);
    expect(JSON.parse(res.endPayload ?? "")).toMatchObject({
      error: { code: "server_busy", busy_reason: "owner_queue_timeout" },
    });

    vi.advanceTimersByTime(60_000);
    expect(res.writes).toHaveLength(0);
    expect(res.headCalls).toHaveLength(1);
  });

  it("sendError after commit delivers the error as the stream's last event", () => {
    vi.useFakeTimers();
    const res = makeRes();
    const keepalive = start(res);
    vi.advanceTimersByTime(1000);
    expect(keepalive.committed).toBe(true);

    const env = makeError("server_busy", { retryAfterSeconds: 7, busyReason: "owner_queue_timeout" });
    sendError(asRes(res), env);

    expect(keepalive.lateErrorStatus).toBe(503);
    expect(res.headCalls).toHaveLength(1); // no second writeHead
    const dataFrames = res.writes.filter((w) => w.startsWith("data:"));
    expect(dataFrames).toHaveLength(2);
    const frame = JSON.parse(dataFrames[0]!.replace(/^data: /, "").trim());
    expect(frame.error).toMatchObject({
      code: "server_busy",
      status: 503,
      retry_after_seconds: 7,
      busy_reason: "owner_queue_timeout",
    });
    expect(res.writes[res.writes.length - 1]).toBe("data: [DONE]\n\n");
    expect(res.ended).toBe(true);

    vi.advanceTimersByTime(60_000);
    expect(res.writes).toHaveLength(3); // comment + error frame + [DONE], nothing more
  });

  it("an error without Retry-After has no retry_after_seconds key", () => {
    vi.useFakeTimers();
    const res = makeRes();
    const keepalive = start(res);
    vi.advanceTimersByTime(1000);

    sendError(asRes(res), makeError("internal_error"));

    const frame = JSON.parse(res.writes[1]!.replace(/^data: /, "").trim());
    expect("retry_after_seconds" in frame.error).toBe(false);
    expect(frame.error.code).toBe("internal_error");
    expect(keepalive.lateErrorStatus).toBe(500);
  });

  it("comments only at SSE event boundaries, including boundaries split across chunks and CRLF", () => {
    vi.useFakeTimers();
    const res = makeRes();
    const keepalive = start(res);
    vi.advanceTimersByTime(1000); // committed
    keepalive.observe('data: {"a"');

    // Mid-event: no comment however long it takes.
    vi.advanceTimersByTime(20_000);
    expect(res.writes).toHaveLength(1);

    // The event completes; a comment follows intervalMs later.
    keepalive.observe(':1}\n\n');
    vi.advanceTimersByTime(4999);
    expect(res.writes).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(res.writes).toHaveLength(2);

    // A boundary split over two chunks still counts.
    keepalive.observe('data: b\n');
    vi.advanceTimersByTime(10_000);
    expect(res.writes).toHaveLength(2);
    keepalive.observe('\n');
    vi.advanceTimersByTime(5000);
    expect(res.writes).toHaveLength(3);

    // CRLF terminators count as boundaries too.
    keepalive.observe('data: c\r\n\r\n');
    vi.advanceTimersByTime(5000);
    expect(res.writes).toHaveLength(4);
  });

  it("steady chunks more often than intervalMs produce no comments", () => {
    vi.useFakeTimers();
    const res = makeRes();
    const keepalive = start(res);
    vi.advanceTimersByTime(1000); // committed

    for (let i = 0; i < 30; i++) {
      vi.advanceTimersByTime(1000);
      keepalive.observe(`data: {"i":${i}}\n\n`);
    }
    expect(res.writes).toHaveLength(1); // only the initial comment
  });

  it("writes nothing after stop(), after destroyed, after writableEnded, and while writableNeedDrain", () => {
    vi.useFakeTimers();

    // stop()
    const stopped = makeRes();
    const ka = start(stopped);
    vi.advanceTimersByTime(1000);
    ka.stop();
    ka.stop(); // idempotent
    vi.advanceTimersByTime(60_000);
    expect(stopped.writes).toHaveLength(1);

    // destroyed
    const destroyed = makeRes();
    start(destroyed);
    vi.advanceTimersByTime(1000);
    destroyed.destroyed = true;
    vi.advanceTimersByTime(60_000);
    expect(destroyed.writes).toHaveLength(1);

    // writableEnded
    const ended = makeRes();
    start(ended);
    vi.advanceTimersByTime(1000);
    ended.writableEnded = true;
    vi.advanceTimersByTime(60_000);
    expect(ended.writes).toHaveLength(1);

    // writableNeedDrain blocks the comment until the socket drains
    const draining = makeRes();
    start(draining);
    vi.advanceTimersByTime(1000);
    draining.writableNeedDrain = true;
    vi.advanceTimersByTime(10_000);
    expect(draining.writes).toHaveLength(1);
    draining.writableNeedDrain = false;
    vi.advanceTimersByTime(5000);
    expect(draining.writes).toHaveLength(2);
  });

  it("failLate returns false when somebody else wrote the head", () => {
    vi.useFakeTimers();
    const res = makeRes();
    const keepalive = start(res);
    res.writeHead(500, { "Content-Type": "application/json" });

    expect(keepalive.committed).toBe(false);
    expect(keepalive.failLate(makeError("internal_error"))).toBe(false);
    expect(keepalive.lateErrorStatus).toBeNull();
    expect(res.writes).toHaveLength(0);
    expect(res.ended).toBe(false);
  });

  it("keeps the first deadline when the head was written but no byte followed", () => {
    vi.useFakeTimers();
    const res = makeRes();
    const keepalive = start(res);
    vi.advanceTimersByTime(900);
    // Node holds the head back until the first body write, so the client has still seen nothing.
    res.writeHead(200, HEADERS);
    vi.advanceTimersByTime(99);
    expect(res.writes).toHaveLength(0);
    // The deadline is 1000 ms after the start, although intervalMs is 5000.
    vi.advanceTimersByTime(1);
    expect(res.writes).toEqual([SSE_KEEPALIVE_COMMENT]);
    expect(keepalive.committed).toBe(false);
  });

  it("an interval of 0 falls back to 15 s", () => {
    vi.useFakeTimers();
    const res = makeRes();
    start(res, 1000, 0);
    vi.advanceTimersByTime(15_999);
    expect(res.writes).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(res.writes).toHaveLength(2);
  });

  it("an oversized interval does not turn into a busy loop", () => {
    vi.useFakeTimers();
    const res = makeRes();
    start(res, 1000, 2 ** 40);
    vi.advanceTimersByTime(60_000);
    expect(res.writes).toHaveLength(1);
  });
});
