import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";

// Behavioural test of deploy/m5-observe/notify.py (INFER-616): which observer alerts reach the
// owner, at-least-once delivery, and that the credential never leaves the request header.
const NOTIFY = resolve("deploy/m5-observe/notify.py");
// Loading the credential needs prctl(PR_SET_DUMPABLE) (Linux only; the notifier refuses otherwise).
const itLinux = it.skipIf(process.platform !== "linux");
const KEY = ["rk", "test0123456789abcdef"].join("-");

let dir: string;
let obs: string;
let state: string;
let cred: string;

function snapshot(generated: string, alerts: object[]): void {
  writeFileSync(join(obs, "snapshot.json"), JSON.stringify({ schema: "m5-observe/v1", generated_at: generated, alerts }));
}
function setCred(url: string): void {
  writeFileSync(join(cred, "ratatoskr"), `RATATOSKR_SEND_API_KEY=${KEY}\nRATATOSKR_OWNER_CHAT_ID=42\nM5_OBSERVE_NOTIFY_URL=${url}\n`);
}
// The delivery tests below are about what is sent, not when: they run with no clear delay. The delay
// itself (INFER-601) is tested with the shipped defaults, which `run(["--clear-after", "600"])` restores.
const NO_DELAY = ["--clear-after", "0"];
function dry(now = "2026-12-14T23:00:00Z") {
  return spawnSync("python3", ["-I", NOTIFY, "--dry-run", "--observer", obs, "--state", state, "--now", String(Date.parse(now) / 1000), ...NO_DELAY], { encoding: "utf8" });
}
function run(args: string[] = [], now = "2026-12-14T23:00:00Z"): Promise<{ code: number; out: string }> {
  return new Promise((ok) => {
    const p = spawn("python3", ["-I", NOTIFY, "--observer", obs, "--state", state, "--now", String(Date.parse(now) / 1000), ...NO_DELAY, ...args], {
      env: { PATH: process.env.PATH ?? "", CREDENTIALS_DIRECTORY: cred },
    });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", (code) => ok({ code: code ?? -1, out }));
  });
}

let server: Server;
let received: { auth: string; body: any }[];
let status: number;
let url: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "m5-notify-"));
  obs = join(dir, "obs");
  state = join(dir, "state");
  cred = join(dir, "cred");
  for (const d of [obs, state, cred]) mkdirSync(d);
  received = [];
  status = 200;
  server = createServer((req, res) => {
    let b = "";
    req.on("data", (d) => (b += d));
    req.on("end", () => {
      received.push({ auth: String(req.headers.authorization), body: JSON.parse(b) });
      res.statusCode = status;
      res.end("{}");
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", () => ok()));
  const addr = server.address();
  url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/api/send`;
  setCred(url);
});

afterEach(async () => {
  await new Promise<void>((ok) => server.close(() => ok()));
  rmSync(dir, { recursive: true, force: true });
});

const LISTENER = { key: "listener:tcp:100.64.0.10:18099:1013228", kind: "exposed_listener", severity: "critical", text: "llama-server (pid 1013228, user magnus, tmux) listens on tcp 100.64.0.10:18099 outside supervised units" };
const SWAP = { key: "swap-high", kind: "memory", severity: "warning", text: "swap 59 % used" };

describe("m5-observe notifier", () => {
  itLinux("INFER-631: the notifier is non-dumpable before it reads the credential", () => {
    setCred("http://127.0.0.1:9/x");
    const py = [
      "import ctypes, importlib.util, sys",
      "spec = importlib.util.spec_from_file_location('notify', sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
      "libc = ctypes.CDLL(None)",
      "before = libc.prctl(3, 0, 0, 0, 0)",
      "cred, why = m.load_credential(sys.argv[2])",
      "print(before, libc.prctl(3, 0, 0, 0, 0), cred is not None)",
    ].join("\n");
    const r = spawnSync("python3", ["-I", "-c", py, NOTIFY, cred], { encoding: "utf8" });
    expect(r.stdout.trim()).toBe("1 0 True");
  });

  itLinux("first run always sends (proving the route), then only new criticals, escalations and clears", async () => {
    snapshot("2026-12-14T22:59:00Z", [SWAP, LISTENER]);
    expect(dry().stdout).toContain("notifier started; 1 critical alert(s) now\nCRITICAL: llama-server (pid 1013228");
    expect(dry().stdout).not.toContain("swap");

    let r = await run();
    expect(r.code).toBe(0);
    expect(received).toHaveLength(1);
    expect(received[0].auth).toBe(`Bearer ${KEY}`);
    expect(received[0].body.chat_id).toBe(42);
    expect(received[0].body.text).toMatch(/^M5\[observe\] .+:\nnotifier started/);
    expect(JSON.stringify(received[0].body)).not.toContain(KEY);

    // Nothing new: nothing sent.
    await run();
    expect(received).toHaveLength(1);

    // A warning that later becomes critical under the same key is pushed then; the sent one clears.
    const GPU = { key: "unsupervised:llama-server:5:99", kind: "unsupervised_process", severity: "warning", text: "llama-server pid 5 rss 300 MiB" };
    snapshot("2026-12-14T22:59:30Z", [SWAP, GPU]);
    r = await run();
    expect(received).toHaveLength(2);
    expect(received[1].body.text).toContain(`cleared: ${LISTENER.key}`);
    expect(received[1].body.text).not.toContain("pid 5");
    snapshot("2026-12-14T23:00:00Z", [SWAP, { ...GPU, severity: "critical", text: "llama-server pid 5 rss 9000 MiB; uses the GPU" }]);
    r = await run();
    expect(r.code).toBe(0);
    expect(received).toHaveLength(3);
    expect(received[2].body.text).toContain("CRITICAL: llama-server pid 5 rss 9000 MiB; uses the GPU");
    const st = JSON.parse(readFileSync(join(state, "state.json"), "utf8"));
    expect(Object.keys(st.sent)).toEqual([GPU.key]);
    expect(readFileSync(join(state, "state.json"), "utf8")).not.toContain(KEY);
  });

  itLinux("keeps the state when the send fails, and retries next run", async () => {
    snapshot("2026-12-14T22:59:00Z", [LISTENER]);
    status = 500;
    let r = await run();
    expect(r.code).toBe(1);
    expect(r.out).toContain("will retry");
    expect(r.out).not.toContain(KEY);
    expect(existsSync(join(state, "state.json"))).toBe(false);
    status = 200;
    r = await run();
    expect(r.code).toBe(0);
    expect(received).toHaveLength(2);
    expect(existsSync(join(state, "state.json"))).toBe(true);
  });

  itLinux("does not follow a redirect with the key", async () => {
    snapshot("2026-12-14T22:59:00Z", [LISTENER]);
    status = 302;
    const r = await run();
    expect(r.code).toBe(1);
    expect(received).toHaveLength(1); // only the original request
  });

  itLinux("caps lines and ignores a stale snapshot", async () => {
    const many = Array.from({ length: 14 }, (_, i) => ({ key: `k${i}`, kind: "exposed_listener", severity: "critical", text: `listener ${i}` }));
    snapshot("2026-12-14T22:59:00Z", many);
    const out = dry().stdout;
    expect(out).toContain("…and 5 more"); // the first-run line takes one of the 10 lines
    expect(out.split("\n").filter((l) => l.startsWith("CRITICAL:"))).toHaveLength(9);
    snapshot("2026-12-14T21:00:00Z", many);
    const r = await run();
    expect(r.code).toBe(0);
    expect(r.out).toContain("nothing sent");
    expect(received).toHaveLength(0);
  });

  itLinux("marks only delivered alerts as sent: the rest of a burst goes out on the next run (INFER-624)", async () => {
    const many = Array.from({ length: 14 }, (_, i) => ({ key: `k${i}`, kind: "exposed_listener", severity: "critical", text: `listener ${i}` }));
    snapshot("2026-12-14T22:59:00Z", many);
    await run();
    expect(received).toHaveLength(1);
    expect(received[0].body.text).toContain("…and 5 more, sent next run");
    let st = JSON.parse(readFileSync(join(state, "state.json"), "utf8"));
    expect(Object.keys(st.sent)).toHaveLength(9);
    await run();
    expect(received).toHaveLength(2);
    const second = received[1].body.text as string;
    expect(second).not.toContain("notifier started");
    expect(second.split("\n").filter((l) => l.startsWith("CRITICAL:"))).toHaveLength(5);
    st = JSON.parse(readFileSync(join(state, "state.json"), "utf8"));
    expect(Object.keys(st.sent).sort()).toEqual(many.map((a) => a.key).sort());
    await run();
    expect(received).toHaveLength(2); // all delivered: nothing more
  });

  itLinux("keeps whole lines within the byte cap and defers the rest", async () => {
    const long = Array.from({ length: 12 }, (_, i) => ({ key: `L${i}`, kind: "exposed_listener", severity: "critical", text: `${i} `.padEnd(400, "x") }));
    snapshot("2026-12-14T22:59:00Z", long);
    const sentKeys = new Set<string>();
    for (let i = 0; i < 6 && sentKeys.size < 12; i++) {
      await run();
      const text = received[received.length - 1].body.text as string;
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(3000);
      for (const l of text.split("\n").filter((x) => x.startsWith("CRITICAL:"))) {
        expect(l).toMatch(/x…$/); // clean() caps a line at 300 chars; never cut mid-message
        sentKeys.add(l.split(" ")[1]);
      }
    }
    expect(sentKeys.size).toBe(12);
  });

  it("sends a repeated key once and counts it once (INFER-624)", async () => {
    snapshot("2026-12-14T22:59:00Z", [LISTENER, LISTENER]);
    const out = dry().stdout;
    expect(out).toContain("notifier started; 1 critical alert(s) now");
    expect(out.split("\n").filter((l) => l.startsWith("CRITICAL:"))).toHaveLength(1);
    expect(out).not.toContain("more, sent next run");
  });

  itLinux("keeps the footer whole with multi-byte text and over a thousand pending alerts", async () => {
    const many = Array.from({ length: 1500 }, (_, i) => ({ key: `m${i}`, kind: "exposed_listener", severity: "critical", text: `${i} `.padEnd(280, "ö") }));
    snapshot("2026-12-14T22:59:00Z", many);
    await run();
    const text = received[0].body.text as string;
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(3000);
    expect(text).toMatch(/…and \d+ more, sent next run \(host_snapshot view=alerts\)(\n…\d+ critical alert report\(s\) over the queue limit were not kept \(host_snapshot view=alerts\))?$/);
  });

  itLinux("at the state cap, raises go first and no pending clear is lost", async () => {
    const old = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`old${String(i).padStart(4, "0")}`, "2026-12-14T20:00:00Z"]));
    writeFileSync(join(state, "state.json"), JSON.stringify({ sent: old }));
    const fresh = Array.from({ length: 30 }, (_, i) => ({ key: `new${i}`, kind: "exposed_listener", severity: "critical", text: `new ${i}` }));
    snapshot("2026-12-14T22:59:00Z", fresh);
    const cleared = new Set<string>();
    const raised = new Set<string>();
    for (let i = 0; i < 300 && (cleared.size < 2000 || raised.size < 30); i++) {
      await run();
      for (const l of (received[received.length - 1]?.body.text ?? "").split("\n")) {
        if (l.startsWith("cleared: ")) cleared.add(l.slice(9));
        if (l.startsWith("CRITICAL: ")) raised.add(l.slice(10));
      }
    }
    expect(received[0].body.text).toContain("CRITICAL: new 0"); // a new critical is not queued behind clears
    expect(cleared.size).toBe(2000);
    expect(raised.size).toBe(30);
  }, 120_000);

  itLinux("a reinstall marker forces one proving message and keeps pending clears (Claude review r2)", async () => {
    snapshot("2026-12-14T22:59:00Z", [LISTENER]);
    await run();
    expect(received).toHaveLength(1);
    // Reinstall while the listener went away: the clear is still owed.
    writeFileSync(join(state, "reinstalled"), "");
    snapshot("2026-12-14T22:59:30Z", [SWAP]);
    status = 500;
    let r = await run();
    expect(r.code).toBe(1);
    expect(existsSync(join(state, "reinstalled"))).toBe(true); // not delivered: still owed
    status = 200;
    r = await run();
    expect(r.code).toBe(0);
    const text = received[received.length - 1].body.text as string;
    expect(text).toContain("notifier reinstalled; 0 critical alert(s) open");
    expect(text).toContain(`cleared: ${LISTENER.key}`);
    expect(existsSync(join(state, "reinstalled"))).toBe(false);
    const n = received.length;
    await run();
    expect(received).toHaveLength(n); // nothing more
  });

  itLinux("delivers deferred criticals even if they cleared before the next run (Codex range review)", async () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ key: `c${String(i).padStart(2, "0")}`, kind: "exposed_listener", severity: "critical", text: `crit ${i}` }));
    snapshot("2026-12-14T22:59:00Z", many);
    await run();
    expect(received[0].body.text).toContain("…and 3 more, sent next run");
    snapshot("2026-12-14T22:59:30Z", many.slice(0, 9)); // the deferred three cleared meanwhile
    await run();
    const text = received[1].body.text as string;
    for (const i of [9, 10, 11]) expect(text).toContain(`CRITICAL: crit ${i} (cleared since)`);
    expect(text).not.toContain("cleared: c1"); // never recorded as sent, so no separate clear
    const st = JSON.parse(readFileSync(join(state, "state.json"), "utf8"));
    expect(st.pending).toEqual({});
    await run();
    expect(received).toHaveLength(2);
  });

  itLinux("a truncated snapshot never marks a deferred critical as cleared (Codex #641)", async () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ key: `c${String(i).padStart(2, "0")}`, kind: "exposed_listener", severity: "critical", text: `crit ${i}` }));
    snapshot("2026-12-14T22:59:00Z", many);
    await run();
    snapshot("2026-12-14T22:59:30Z", [{ key: "alerts-truncated", kind: "observer", severity: "warning", text: "x" }]);
    await run();
    const text = received[1].body.text as string;
    expect(text).toContain("CRITICAL: crit 11");
    expect(text).not.toContain("cleared since");
    const st = JSON.parse(readFileSync(join(state, "state.json"), "utf8"));
    expect(Object.keys(st.sent)).toContain("c11"); // remembered, so a later complete snapshot clears it once
  });

  itLinux("keeps older deferred alerts ahead of new ones at the queue bound and says what was dropped (Codex #641)", async () => {
    const burst = (p: string) => Array.from({ length: 1200 }, (_, i) => ({ key: `${p}${String(i).padStart(4, "0")}`, kind: "exposed_listener", severity: "critical", text: `${p} ${i}` }));
    snapshot("2026-12-14T22:59:00Z", burst("a"));
    await run();
    snapshot("2026-12-14T22:59:30Z", burst("b"));
    await run();
    const st = JSON.parse(readFileSync(join(state, "state.json"), "utf8"));
    const keys = Object.keys(st.pending);
    expect(keys.length).toBe(2000);
    expect(keys.filter((k) => k.startsWith("a")).length).toBe(1200 - 9 - 10); // the backlog drains first; every older one still queued is kept
    const text = received[1].body.text as string;
    expect(text).toMatch(/…\d+ critical alert report\(s\) over the queue limit were not kept/);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(3000);
  });

  itLinux("drains the backlog before new bursts (Codex r2 on #641)", async () => {
    const burst = (p: string, n: number) => Array.from({ length: n }, (_, i) => ({ key: `${p}${String(i).padStart(3, "0")}`, kind: "exposed_listener", severity: "critical", text: `${p} ${i}` }));
    snapshot("2026-12-14T22:59:00Z", burst("a", 12)); // 9 sent, a009..a011 queued
    await run();
    snapshot("2026-12-14T22:59:30Z", burst("b", 20)); // the a's cleared; a new, bigger burst
    await run();
    const text = received[1].body.text as string;
    const crit = text.split("\n").filter((l) => l.startsWith("CRITICAL:"));
    expect(crit.slice(0, 3)).toEqual(["CRITICAL: a 9 (cleared since)", "CRITICAL: a 10 (cleared since)", "CRITICAL: a 11 (cleared since)"]);
  });

  itLinux("queues what it saw even when the send fails, without marking it sent (Codex r2 on #641)", async () => {
    snapshot("2026-12-14T22:59:00Z", [SWAP]);
    await run(); // first delivery
    const many = Array.from({ length: 12 }, (_, i) => ({ key: `f${String(i).padStart(2, "0")}`, kind: "exposed_listener", severity: "critical", text: `f ${i}` }));
    snapshot("2026-12-14T22:59:30Z", many);
    status = 500;
    expect((await run()).code).toBe(1);
    let st = JSON.parse(readFileSync(join(state, "state.json"), "utf8"));
    expect(Object.keys(st.pending)).toHaveLength(12);
    expect(Object.keys(st.sent)).toHaveLength(0);
    status = 200;
    snapshot("2026-12-14T23:00:00Z", [SWAP]); // all twelve cleared before the retry
    await run();
    await run();
    const all = received.slice(1).map((r) => r.body.text as string).join("\n");
    for (let i = 0; i < 12; i++) expect(all).toContain(`CRITICAL: f ${i} (cleared since)`);
    st = JSON.parse(readFileSync(join(state, "state.json"), "utf8"));
    expect(st.pending).toEqual({});
  });

  itLinux("keeps the saved state under the read limit with long non-ASCII alerts (Codex r2 on #641)", async () => {
    const wide = Array.from({ length: 2000 }, (_, i) => ({ key: `w${String(i).padStart(4, "0")}`, kind: "exposed_listener", severity: "critical", text: `${i} `.padEnd(300, "\u2603") }));
    snapshot("2026-12-14T22:59:00Z", wide);
    await run();
    const raw = readFileSync(join(state, "state.json"));
    expect(raw.length).toBeLessThanOrEqual(1 << 20);
    expect(received[0].body.text).toMatch(/over the queue limit were not kept/);
    await run(); // the state is still readable: no second "notifier started"
    expect(received[1].body.text).not.toContain("notifier started");
  });

  itLinux("drains the queue after the observer stops, without claiming clears (Codex r3 on #641)", async () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ key: `s${String(i).padStart(2, "0")}`, kind: "exposed_listener", severity: "critical", text: `s ${i}` }));
    snapshot("2026-12-14T22:59:00Z", many);
    await run(); // 9 sent, 3 queued
    snapshot("2026-12-14T22:00:00Z", many); // the observer stopped an hour ago
    await run();
    const text = received[1].body.text as string;
    expect(text).toContain("CRITICAL: observer snapshot is");
    for (const i of [9, 10, 11]) expect(text).toContain(`CRITICAL: s ${i}`);
    expect(text).not.toContain("cleared");
    await run();
    expect(received).toHaveLength(2); // the observer-down notice is not repeated
  });

  itLinux("reports criticals lost by a failed send on the next delivery (Codex r3 on #641)", async () => {
    snapshot("2026-12-14T22:59:00Z", [SWAP]);
    await run();
    const full = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`q${String(i).padStart(4, "0")}`, `q ${i}`]));
    const st0 = JSON.parse(readFileSync(join(state, "state.json"), "utf8"));
    writeFileSync(join(state, "state.json"), JSON.stringify({ ...st0, pending: full }));
    snapshot("2026-12-14T22:59:30Z", [LISTENER]);
    status = 500;
    await run();
    let st = JSON.parse(readFileSync(join(state, "state.json"), "utf8"));
    expect(st.dropped).toBe(1); // the new critical did not fit the full queue
    status = 200;
    await run();
    expect(received[received.length - 1].body.text).toMatch(/…1 critical alert report\(s\) over the queue limit were not kept/);
    st = JSON.parse(readFileSync(join(state, "state.json"), "utf8"));
    expect(st.dropped).toBe(0);
  });

  itLinux("keeps sent history while draining the queue with the observer down (Codex r4 on #641)", async () => {
    snapshot("2026-12-14T22:59:00Z", [SWAP]);
    await run();
    const st0 = JSON.parse(readFileSync(join(state, "state.json"), "utf8"));
    const sent = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`h${String(i).padStart(4, "0")}`, "2026-12-14T22:00:00Z"]));
    writeFileSync(join(state, "state.json"), JSON.stringify({ ...st0, sent, pending: { p1: "p 1", p2: "p 2", p3: "p 3" } }));
    snapshot("2026-12-14T22:00:00Z", [SWAP]); // the observer stopped an hour ago
    await run();
    const text = received[1].body.text as string;
    for (const i of [1, 2, 3]) expect(text).toContain(`CRITICAL: p ${i}`);
    const st = JSON.parse(readFileSync(join(state, "state.json"), "utf8"));
    for (const k of Object.keys(sent)) expect(st.sent).toHaveProperty(k); // nothing evicted
    expect(st.pending).toEqual({});
  });

  itLinux("leaves room for a carried-over drop notice when the last alert fills the message (Codex r4 on #641)", async () => {
    snapshot("2026-12-14T22:59:00Z", [SWAP]);
    await run();
    const st0 = JSON.parse(readFileSync(join(state, "state.json"), "utf8"));
    const h = String(hostname()).replace(/[^\x20-\x7e]/g, "?").slice(0, 40).length;
    const wide = "".padEnd(300, "\u2603");
    const pending = { w1: wide, w2: wide, w3: wide, w4: "x".repeat(243 - 60 - h - 5) }; // each line also gets " (cleared since)"
    writeFileSync(join(state, "state.json"), JSON.stringify({ ...st0, pending, dropped: 5 }));
    await run();
    const text = received[1].body.text as string;
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(3000);
    expect(text).toMatch(/\n…5 critical alert report\(s\) over the queue limit were not kept \(host_snapshot view=alerts\)$/);
  });

  itLinux("marks a queued critical that is now only a warning (Codex r5 on #641)", async () => {
    snapshot("2026-12-14T22:59:00Z", [SWAP]);
    await run();
    const st0 = JSON.parse(readFileSync(join(state, "state.json"), "utf8"));
    writeFileSync(join(state, "state.json"), JSON.stringify({ ...st0, pending: { [LISTENER.key]: "llama-server uses the GPU" } }));
    snapshot("2026-12-14T22:59:30Z", [SWAP, { ...LISTENER, severity: "warning", text: "llama-server listens" }]);
    await run();
    expect(received[1].body.text).toContain("CRITICAL: llama-server uses the GPU (now below critical)");
  });

  itLinux("says so when a failed send cannot save its retry queue (Codex r5 on #641)", async () => {
    snapshot("2026-12-14T22:59:00Z", [SWAP]);
    await run();
    snapshot("2026-12-14T22:59:30Z", [LISTENER]);
    status = 500;
    // The notifier with every state write failing (as on a full disk).
    const code = [
      "import runpy, sys",
      "g = runpy.run_path(sys.argv[1])",
      "def fail(*a):\n    raise OSError(28, 'No space left on device')",
      "g['main'].__globals__['write_atomic'] = fail",
      "sys.argv = [sys.argv[1]] + sys.argv[2:]",
      "sys.exit(g['main']())",
    ].join("\n");
    const r = await new Promise<{ code: number; out: string }>((ok) => {
      const p = spawn("python3", ["-I", "-c", code, NOTIFY, "--observer", obs, "--state", state, "--now", String(Date.parse("2026-12-14T23:00:00Z") / 1000), ...NO_DELAY], {
        env: { PATH: process.env.PATH ?? "", CREDENTIALS_DIRECTORY: cred },
      });
      let out = "";
      p.stdout.on("data", (d) => (out += d));
      p.stderr.on("data", (d) => (out += d));
      p.on("close", (c) => ok({ code: c ?? -1, out }));
    });
    expect(r.code).toBe(1);
    expect(r.out).toContain("retry queue not saved (OSError)");
  });

  itLinux("keeps a delivered deferred alert at the truncation cap (Codex r6 on #641)", async () => {
    snapshot("2026-12-14T22:59:00Z", [SWAP]);
    await run();
    const st0 = JSON.parse(readFileSync(join(state, "state.json"), "utf8"));
    const keys = Array.from({ length: 2000 }, (_, i) => `t${String(i).padStart(4, "0")}`);
    const sent = Object.fromEntries(keys.map((k) => [k, "2026-12-14T22:00:00Z"]));
    writeFileSync(join(state, "state.json"), JSON.stringify({ ...st0, sent, pending: { late: "late one" } }));
    const crit = keys.map((k) => ({ key: k, kind: "exposed_listener", severity: "critical", text: k }));
    snapshot("2026-12-14T22:59:30Z", [...crit, { key: "alerts-truncated", kind: "observer", severity: "warning", text: "truncated" }]);
    await run();
    expect(received[1].body.text).toContain("CRITICAL: late one");
    const st = JSON.parse(readFileSync(join(state, "state.json"), "utf8"));
    expect(st.sent).toHaveProperty("late");
    // A second truncated run at the cap still keeps it (Claude r7 on #641) ...
    snapshot("2026-12-14T23:00:00Z", [...crit, { key: "alerts-truncated", kind: "observer", severity: "warning", text: "truncated" }]);
    await run([], "2026-12-14T23:00:30Z");
    expect(JSON.parse(readFileSync(join(state, "state.json"), "utf8")).sent).toHaveProperty("late");
    // ... so a complete snapshot without it reports the clear.
    snapshot("2026-12-14T23:01:00Z", crit);
    await run([], "2026-12-14T23:01:30Z");
    expect(received[received.length - 1].body.text).toContain("cleared: late");
    expect(JSON.parse(readFileSync(join(state, "state.json"), "utf8")).hold).toEqual([]);
  });

  itLinux("keeps holding keys whose clear did not fit the message (Claude r8 on #641)", async () => {
    snapshot("2026-12-14T22:59:00Z", [SWAP]);
    await run();
    const st0 = JSON.parse(readFileSync(join(state, "state.json"), "utf8"));
    const keys = Array.from({ length: 2000 }, (_, i) => `t${String(i).padStart(4, "0")}`);
    const held = Array.from({ length: 15 }, (_, i) => `h${String(i).padStart(2, "0")}`);
    const sent = Object.fromEntries([...keys, ...held].map((k) => [k, "2026-12-14T22:00:00Z"]));
    writeFileSync(join(state, "state.json"), JSON.stringify({ ...st0, sent, pending: {}, hold: held }));
    const crit = keys.map((k) => ({ key: k, kind: "exposed_listener", severity: "critical", text: k }));
    snapshot("2026-12-14T22:59:30Z", crit); // complete: the 15 held keys cleared, not all fit
    await run();
    let st = JSON.parse(readFileSync(join(state, "state.json"), "utf8"));
    const left = held.filter((k) => k in st.sent);
    expect(left.length).toBeGreaterThan(0);
    expect(st.hold).toEqual(left);
    snapshot("2026-12-14T23:00:00Z", [...crit, { key: "alerts-truncated", kind: "observer", severity: "warning", text: "truncated" }]);
    await run([], "2026-12-14T23:00:30Z");
    st = JSON.parse(readFileSync(join(state, "state.json"), "utf8"));
    for (const k of left) expect(st.sent).toHaveProperty(k); // not evicted at the cap
    // A complete snapshot that lists one held key again releases it from `hold` (Claude r9) ...
    const back = left[0];
    snapshot("2026-12-14T23:01:00Z", [...crit, { key: back, kind: "exposed_listener", severity: "critical", text: back }]);
    const before = received.length;
    for (let i = 0; i < 3; i++) await run([], "2026-12-14T23:01:30Z");
    st = JSON.parse(readFileSync(join(state, "state.json"), "utf8"));
    expect(st.hold).toEqual([]);
    expect(st.sent).toHaveProperty(back);
    // ... and every other held key's "cleared" goes out.
    const later = received.slice(before).map((r) => r.body.text as string).join("\n");
    for (const k of left.slice(1)) expect(later).toContain(`cleared: ${k}`);
    expect(later).not.toContain(`cleared: ${back}`);
  });

  itLinux("re-arms the observer-down alert once a fresh snapshot arrives (Codex r6 on #641)", async () => {
    snapshot("2026-12-14T22:59:00Z", [SWAP]);
    await run();
    snapshot("2026-12-14T22:00:00Z", [SWAP]); // first outage
    await run(undefined, "2026-12-14T23:00:00Z");
    expect(received[1].body.text).toContain("(the observer may be down)");
    // The observer is back, but a long backlog defers the outage's "cleared" line.
    const st1 = JSON.parse(readFileSync(join(state, "state.json"), "utf8"));
    const backlog = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`b${String(i).padStart(2, "0")}`, `b ${i}`]));
    writeFileSync(join(state, "state.json"), JSON.stringify({ ...st1, pending: backlog }));
    snapshot("2026-12-14T23:00:30Z", [SWAP]);
    await run([], "2026-12-14T23:01:00Z");
    expect(received[2].body.text).not.toContain("cleared: observer-stale");
    // Second outage, after the backlog has drained.
    const st2 = JSON.parse(readFileSync(join(state, "state.json"), "utf8"));
    writeFileSync(join(state, "state.json"), JSON.stringify({ ...st2, pending: {} }));
    await run([], "2026-12-14T23:30:00Z");
    expect(received[3].body.text).toContain("(the observer may be down)");
  });

  itLinux("refuses to run without a usable credential", async () => {
    snapshot("2026-12-14T22:59:00Z", [LISTENER]);
    writeFileSync(join(cred, "ratatoskr"), "RATATOSKR_SEND_API_KEY=\n");
    const r = await run();
    expect(r.code).toBe(2);
    expect(received).toHaveLength(0);
  });

  itLinux("pushes a stale observer once after state exists; a dip to warning is not re-pushed", async () => {
    snapshot("2026-12-14T22:59:00Z", [LISTENER]);
    await run();
    snapshot("2026-12-14T22:00:00Z", [LISTENER]); // the observer stopped an hour ago
    let r = await run();
    expect(r.code).toBe(0);
    expect(received[1].body.text).toContain("CRITICAL: observer snapshot is");
    await run();
    expect(received).toHaveLength(2); // once
    snapshot("2026-12-14T22:59:30Z", [{ ...LISTENER, severity: "warning" }]);
    r = await run();
    expect(received[2].body.text).toContain("cleared: observer-stale");
    expect(received[2].body.text).not.toContain("1013228");
    snapshot("2026-12-14T23:00:00Z", [LISTENER]);
    await run();
    expect(received).toHaveLength(3); // hovering at a threshold: no repeat
    snapshot("2026-12-14T23:00:30Z", [{ key: "alerts-truncated", kind: "observer", severity: "warning", text: "x" }]);
    await run();
    expect(received).toHaveLength(3); // a truncated list clears nothing
  });

  itLinux("does nothing before the observer has written a snapshot", async () => {
    const r = await run();
    expect(r.code).toBe(0);
    expect(received).toHaveLength(0);
    expect(existsSync(join(state, "state.json"))).toBe(false);
  });

  describe("flapping alerts and lasting warnings (INFER-601)", () => {
    const T0 = Date.parse("2026-12-14T12:00:00Z");
    const iso = (min: number) => new Date(T0 + min * 60_000).toISOString().replace(".000Z", "Z");
    /** One run `min` minutes in, on a snapshot of that minute, with the shipped delays. */
    async function at(min: number, alerts: object[]): Promise<string[]> {
      snapshot(iso(min), alerts);
      const before = received.length;
      const r = await run(["--clear-after", "600"], iso(min));
      expect(r.code).toBe(status === 200 ? 0 : 1);
      expect(received.length - before).toBeLessThanOrEqual(1);
      return received.slice(before).flatMap((m) => (m.body.text as string).split("\n").slice(1));
    }
    const saved = () => JSON.parse(readFileSync(join(state, "state.json"), "utf8"));

    itLinux("an alert that clears and comes back within the window is one notification", async () => {
      await at(0, []);
      expect(await at(1, [LISTENER])).toEqual([`CRITICAL: ${LISTENER.text}`]);
      for (const [min, alerts] of [[2, []], [9, []], [10, [LISTENER]], [11, []], [20, []]] as [number, object[]][]) {
        expect(await at(min, alerts)).toEqual([]);
      }
      // Gone for ten minutes since minute 11: now it is really cleared, and a new raise is news again.
      expect(await at(21, [])).toEqual([`cleared: ${LISTENER.key}`]);
      expect(saved().gone).toEqual({});
      expect(await at(22, [LISTENER])).toEqual([`CRITICAL: ${LISTENER.text}`]);
    });

    itLinux("keeps the clear timer through a failed send, a truncated list and an observer outage", async () => {
      await at(0, [LISTENER]);
      await at(1, []);
      status = 500;
      await at(2, [{ ...LISTENER, key: "other", text: "other" }]);
      status = 200;
      expect(saved().gone).toEqual({ [LISTENER.key]: (T0 + 60_000) / 1000 });
      expect(await at(3, [{ key: "alerts-truncated", severity: "warning", text: "x" }])).toEqual(["CRITICAL: other"]);
      await run(["--clear-after", "600"], iso(10)); // snapshot 7 minutes old
      expect(received.at(-1)!.body.text).toContain("the observer may be down");
      expect(await at(11, [{ ...LISTENER, key: "other", text: "other" }])).toEqual([`cleared: ${LISTENER.key}`, "cleared: observer-stale"]);
    });

    itLinux("a clock that steps back restarts the wait instead of blocking the clear", async () => {
      await at(0, [LISTENER]);
      await at(60, []);
      expect(await at(5, [])).toEqual([]);
      expect(await at(15, [])).toEqual([`cleared: ${LISTENER.key}`]);
    });

    itLinux("pushes a warning once when it has lasted 30 minutes, through short dips, and not its end", async () => {
      await at(0, [SWAP]);
      expect(await at(20, [])).toEqual([]); // a dip shorter than the window does not restart the wait
      expect(await at(29, [SWAP])).toEqual([]);
      expect(await at(30, [SWAP])).toEqual(["warning for over 30 min: swap 59 % used"]);
      expect(await at(31, [SWAP])).toEqual([]);
      expect(await at(32, [])).toEqual([]);
      expect(await at(35, [SWAP])).toEqual([]);
      expect(await at(100, [SWAP])).toEqual([]);
      expect(await at(101, [])).toEqual([]);
      expect(await at(111, [])).toEqual([]);
      expect(saved().warn).toEqual({});
    });

    itLinux("an alert back after the whole window is a new one, also when the runs in between are missing", async () => {
      await at(0, [SWAP, LISTENER]);
      expect(await at(30, [SWAP, LISTENER])).toEqual(["warning for over 30 min: swap 59 % used"]);
      await at(100, []);
      expect(await at(109, [])).toEqual([]);
      // The send of the new critical fails once: it is still news on the retry.
      status = 500;
      await at(111, [SWAP, LISTENER]);
      expect(Object.keys(saved().pending)).toEqual([LISTENER.key]);
      expect(saved().sent).toEqual({});
      status = 200;
      expect(await at(112, [SWAP, LISTENER])).toEqual([`CRITICAL: ${LISTENER.text}`]);
      expect(await at(140, [SWAP, LISTENER])).toEqual([]);
      expect(await at(141, [SWAP, LISTENER])).toEqual(["warning for over 30 min: swap 59 % used"]);
    });

    itLinux("times alerts by when the snapshot was taken, so an old one read again proves nothing new", async () => {
      await at(0, [SWAP, LISTENER]);
      await at(27, [SWAP]);
      await run(["--clear-after", "600"], iso(31)); // the snapshot of minute 27 again
      expect(received).toHaveLength(1);
      await at(33, [SWAP]);
      expect(received.at(-1)!.body.text).toContain("warning for over 30 min");
      await run(["--clear-after", "600"], iso(37.5)); // gone for 10 minutes on the clock, 6 in evidence
      expect(received).toHaveLength(2);
      expect(await at(38, [SWAP])).toEqual([`cleared: ${LISTENER.key}`]);
    });

    itLinux("never pushes a warning that was gone for the whole window before 30 minutes", async () => {
      await at(0, [SWAP]);
      await at(10, []);
      await at(20, []);
      await at(25, [SWAP]);
      expect(await at(40, [SWAP])).toEqual([]);
      expect(await at(55, [SWAP])).toEqual(["warning for over 30 min: swap 59 % used"]);
    });

    itLinux("retries a warning whose send failed, and sends at most one digest an hour", async () => {
      const late = { ...SWAP, key: "late", text: "late" };
      await at(0, [SWAP]);
      await at(10, [SWAP, late]);
      status = 500;
      await at(30, [SWAP, late]);
      status = 200;
      // The retry repeats the digest that failed, also when the warning has ended meanwhile.
      status = 500;
      await at(31, [late]);
      await at(42, [late]);
      expect(saved().warn).not.toHaveProperty(SWAP.key);
      status = 200;
      // `late` has lasted 30 minutes too by now and shares the digest.
      expect(await at(43, [late])).toEqual(["warning for over 30 min: swap 59 % used", "warning for over 30 min: late"]);
      expect(saved().digest).toEqual([]);
      // The hour counts from the delivery, not from the failed attempt.
      const later = { ...SWAP, key: "later", text: "later" };
      expect(await at(45, [later])).toEqual([]);
      expect(await at(102, [later])).toEqual([]);
      expect(await at(103, [later])).toEqual(["warning for over 30 min: later"]);
    });

    itLinux("reports a warning that lasted and ended while no digest was allowed", async () => {
      const late = { ...SWAP, key: "late", text: "late" };
      await at(0, [SWAP]);
      expect(await at(30, [SWAP])).toHaveLength(1);
      await at(35, [late]);
      expect(await at(65, [late])).toEqual([]);
      await at(76, []);
      await at(87, []);
      expect(saved().warn).toEqual({});
      expect(await at(90, [])).toEqual(["warning for over 30 min: late"]);
      expect(await at(151, [])).toEqual([]);
    });

    itLinux("still sends the count when only the count of an owed digest is left", async () => {
      await at(0, []);
      writeFileSync(join(state, "state.json"), JSON.stringify({ ...saved(), digest_more: 3 }));
      expect(await at(61, [])).toEqual(["…and 3 more lasting warning(s) (host_snapshot view=alerts)"]);
      expect(await at(62, [])).toEqual([]);
    });

    itLinux("never sends more than ten alert lines when an owed digest meets a new critical", async () => {
      const ten = Array.from({ length: 10 }, (_, i) => ({ ...SWAP, key: `w${i}`, text: `w ${i}` }));
      await at(0, ten);
      status = 500;
      await at(30, ten);
      status = 200;
      expect(await at(31, [...ten, LISTENER])).toEqual([`CRITICAL: ${LISTENER.text}`]);
      expect(await at(32, [...ten, LISTENER])).toHaveLength(10);
    });

    itLinux("stays readable when the timers would push the state over its limit", async () => {
      const long = (p: string, i: number) => `${p}${String(i).padStart(4, "0")}`.padEnd(67, "k");
      const keys = Array.from({ length: 4000 }, (_, i) => long("s", i));
      const pending = Object.fromEntries(Array.from({ length: 1700 }, (_, i) => [`p${i}`, "x".repeat(285)]));
      const base = { sent: Object.fromEntries(keys.map((k) => [k, iso(-9)])), pending, dropped: 0, down: false, hold: keys.slice(0, 1500) };
      writeFileSync(join(state, "state.json"), JSON.stringify(base));
      const warnings = Array.from({ length: 200 }, (_, i) => ({ key: long("w", i), severity: "warning", text: "w" }));
      for (const [min, code] of [[0, 500], [1, 200], [2, 200]] as const) {
        status = code;
        const lines = await at(min, warnings);
        expect(lines[0]).toContain("CRITICAL: x"); // never "notifier started": the state was read
        expect(readFileSync(join(state, "state.json")).length).toBeLessThanOrEqual(1 << 20);
        expect(Object.keys(saved().pending).length).toBeGreaterThan(1600);
      }
    });

    itLinux("an owed digest waits while criticals fill the message, and is not lost", async () => {
      await at(0, [SWAP]);
      status = 500;
      await at(30, [SWAP]);
      status = 200;
      const many = Array.from({ length: 12 }, (_, i) => ({ ...LISTENER, key: `c${i}`, text: `crit ${i}` }));
      expect((await at(31, many)).join()).not.toContain("warning for");
      expect(await at(32, many)).toEqual(["CRITICAL: crit 10", "CRITICAL: crit 11", "warning for over 30 min: swap 59 % used"]);
    });

    itLinux("keeps a digest within the message limits, counts the rest and follows a bounded number", async () => {
      const many = Array.from({ length: 300 }, (_, i) => ({ key: `w${i}`, kind: "secret_in_argv", severity: "warning", text: `${i} `.padEnd(290, "ö") }));
      await at(0, many);
      const lines = await at(30, many);
      expect(Buffer.byteLength(received.at(-1)!.body.text)).toBeLessThanOrEqual(3000);
      const shown = lines.filter((l) => l.startsWith("warning for over ")).length;
      expect(shown).toBeGreaterThan(0);
      expect(lines.at(-1)).toBe(`…and ${200 - shown} more lasting warning(s) (host_snapshot view=alerts)`);
      expect(Object.keys(saved().warn)).toHaveLength(200);
    });

    itLinux("a critical goes first, and one that dips to a warning is not repeated as a warning", async () => {
      await at(0, [SWAP, LISTENER]);
      expect(await at(30, [SWAP, { ...LISTENER, severity: "warning" }, { ...LISTENER, key: "new", text: "new" }]))
        .toEqual(["CRITICAL: new", "warning for over 30 min: swap 59 % used"]);
      expect(await at(95, [SWAP, { ...LISTENER, severity: "warning" }, { ...LISTENER, key: "new", text: "new" }])).toEqual([]);
    });

    itLinux("reads a state from before this change and ignores malformed timers", async () => {
      writeFileSync(join(state, "state.json"), JSON.stringify({ sent: { [LISTENER.key]: iso(-5) }, gone: { [LISTENER.key]: "x" }, warn: { a: [1], b: 3 }, warned_at: true }));
      expect(await at(0, [SWAP])).toEqual([]);
      expect(await at(10, [SWAP])).toEqual([`cleared: ${LISTENER.key}`]);
      expect(await at(30, [SWAP])).toEqual(["warning for over 30 min: swap 59 % used"]);
    });
  });
});
