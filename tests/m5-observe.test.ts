import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, chmodSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { readHostDashboard } from "../src/homeserver/host-dashboard.js";

// Behavioural test of deploy/m5-observe/collect.py (INFER-594) against a fake host tree
// (--root): /proc entries, /proc/net/tcp, the cron spool, logind session files and a stub journalctl.
const COLLECT = resolve("deploy/m5-observe/collect.py");
// Fake secret shapes, assembled at runtime so secret scanners do not flag the fixture itself.
const SECRET = ["sk", "live0123456789abcdefghijkl"].join("-");
const HF = ["hf", "abcdefghijklmnopqrstuvwxyz"].join("_");

let root: string;
let out: string;

function put(path: string, text: string, mode?: number): void {
  const p = join(root, path);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
  if (mode !== undefined) chmodSync(p, mode);
}

interface FakeProc {
  pid: number;
  ppid?: number;
  uid: number;
  comm: string;
  argv: string[];
  rssKiB: number;
  cgroup: string;
  sockets?: number[];
  gpuGttKiB?: number;
}

function proc(p: FakeProc): void {
  const d = `/proc/${p.pid}`;
  put(`${d}/status`, `Name:\t${p.comm}\nPPid:\t${p.ppid ?? 1}\nUid:\t${p.uid}\t${p.uid}\t${p.uid}\t${p.uid}\nThreads:\t4\nVmRSS:\t${p.rssKiB} kB\nVmSwap:\t0 kB\n`);
  put(`${d}/comm`, `${p.comm}\n`);
  put(`${d}/cgroup`, `0::${p.cgroup}\n`);
  put(`${d}/stat`, `${p.pid} (${p.comm}) S ${p.ppid ?? 1} 0 0 0 -1 0 0 0 0 0 0 0 0 0 20 0 4 0 100000 0 0\n`);
  put(`${d}/cmdline`, p.argv.join("\0") + "\0");
  put(`${d}/oom_score_adj`, "0\n");
  mkdirSync(join(root, d, "fd"), { recursive: true });
  mkdirSync(join(root, d, "fdinfo"), { recursive: true });
  (p.sockets ?? []).forEach((ino, i) => symlinkSync(`socket:[${ino}]`, join(root, d, "fd", String(3 + i))));
  if (p.gpuGttKiB !== undefined) {
    symlinkSync("/dev/dri/renderD128", join(root, d, "fd", "40"));
    put(`${d}/fdinfo/40`, `pos:\t0\ndrm-driver:\tamdgpu\ndrm-client-id:\t${p.pid}7\ndrm-memory-gtt:\t${p.gpuGttKiB} KiB\ndrm-memory-vram:\t0 KiB\n`);
  }
}

function tcpLine(slot: number, hexAddr: string, port: number, uid: number, inode: number): string {
  const p = port.toString(16).toUpperCase().padStart(4, "0");
  return `  ${slot}: ${hexAddr}:${p} 00000000:0000 0A 00000000:00000000 00:00000000 00000000  ${uid}        0 ${inode} 1 0000000000000000 100 0 0 10 0`;
}

let lastStdout = ""; // the collector's journal lines of the last run

function collect(): Record<string, any> {
  const r = spawnSync("python3", ["-I", COLLECT, "--root", root, "--out", out, "--now", "1765657200"], { encoding: "utf8" });
  expect(r.status, r.stderr).toBe(0);
  lastStdout = r.stdout;
  return JSON.parse(readFileSync(join(out, "snapshot.json"), "utf8"));
}

function allOutput(): string {
  return ["snapshot.json", "snapshot.txt", "history.jsonl", "alerts.jsonl", "alert-state.json"]
    .map((f) => { try { return readFileSync(join(out, f), "utf8"); } catch { return ""; } }).join("\n") + lastStdout;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "m5obs-root-"));
  out = join(root, "out");
  put("/etc/passwd", "root:x:0:0::/root:/bin/sh\nmagnus:x:1000:1000::/home/magnus:/bin/bash\nllama:x:994:994::/:/usr/sbin/nologin\nclaude-op:x:1003:1003::/home/claude-op:/bin/bash\n");
  put("/proc/stat", "cpu 1 2 3\nbtime 1765600000\n");
  put("/proc/meminfo", "MemTotal: 131072000 kB\nMemFree: 2000000 kB\nMemAvailable: 10485760 kB\nShmem: 0 kB\nSwapTotal: 8388608 kB\nSwapFree: 1048576 kB\n");
  put("/proc/loadavg", "3.10 2.00 1.00 1/500 999\n");
  put("/proc/sys/kernel/hostname", "m5\n");
  put("/proc/sys/kernel/random/boot_id", "b0071d00-0000-4000-8000-000000000001\n");
  // The installed unit runs under its AppArmor profile (INFER-631).
  put("/proc/self/attr/apparmor/current", "m5-observe-collector (enforce)\n");
  put("/proc/pressure/memory", "some avg10=12.00 avg60=5.00 avg300=1.00 total=1\nfull avg10=3.00 avg60=1.00 avg300=0.50 total=1\n");
  put("/sys/class/drm/card0/device/mem_info_gtt_used", String(60 * 2 ** 30));
  put("/sys/class/drm/card0/device/mem_info_gtt_total", String(120 * 2 ** 30));
  put("/sys/class/drm/card0/device/gpu_busy_percent", "97");
  // Supervised llama-swap model server on loopback: no alert.
  proc({ pid: 200, uid: 994, comm: "llama-server", argv: ["/opt/llama/llama-server", "-m", "/models/qwen.gguf", "--host", "127.0.0.1", "--port", "5801"], rssKiB: 30 * 1024 * 1024, cgroup: "/system.slice/llama-swap.service", sockets: [1001], gpuGttKiB: 40 * 1024 * 1024 });
  // drone-lab style CPU server started over ssh with a key in argv.
  proc({ pid: 300, uid: 1000, comm: "llama-server", argv: ["llama-server", "-m", "/home/magnus/m/x.gguf", "--port", "8096", "--api-key", SECRET], rssKiB: 12 * 1024 * 1024, cgroup: "/user.slice/user-1000.slice/session-42.scope", sockets: [1002] });
  // SWARM style GPU server in tmux bound to the tailnet IP, token in an env-style token.
  proc({ pid: 400, uid: 1000, comm: "llama-server", argv: ["llama-server", "-ngl", "999", "--host", "100.64.0.10", "--port", "18099", `HF_TOKEN=${HF}`, "--url", "https://user:pw@example.org/x?api_key=abc"], rssKiB: 2 * 1024 * 1024, cgroup: "/user.slice/user-1000.slice/user@1000.service/tmux-spawn-1234.scope", sockets: [1003], gpuGttKiB: 20 * 1024 * 1024 });
  // Small shell in a login session: not kept.
  proc({ pid: 500, uid: 1000, comm: "bash", argv: ["-bash"], rssKiB: 5000, cgroup: "/user.slice/user-1000.slice/session-42.scope" });
  // System service with a listener on all addresses: reported, no alert (root-installed unit).
  proc({ pid: 600, uid: 0, comm: "smbd", argv: ["/usr/sbin/smbd", "--foreground"], rssKiB: 20000, cgroup: "/system.slice/smbd.service", sockets: [1004] });
  // A watched CLI with a free-form prompt as a positional argument.
  proc({ pid: 700, uid: 1000, comm: "codex", argv: ["codex", "exec", "PRIVATE PROMPT TEXT"], rssKiB: 300 * 1024, cgroup: "/user.slice/user-1000.slice/session-c1.scope" });
  // Legacy user-manager unit with the same name as the supervised system unit: not supervised.
  proc({ pid: 800, uid: 1003, comm: "claude", argv: ["claude", "remote-control"], rssKiB: 400 * 1024, cgroup: "/user.slice/user-1003.slice/user@1003.service/app.slice/claude-rc.service" });
  // Supervised gateway with a key in argv still raises secret_in_argv.
  proc({ pid: 900, uid: 995, comm: "node", argv: ["node", "gateway.js", `--api-key=${SECRET}`], rssKiB: 200 * 1024, cgroup: "/system.slice/home-gateway.service" });
  put("/proc/net/tcp", ["  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
    tcpLine(0, "0100007F", 5801, 994, 1001), tcpLine(1, "0100007F", 8096, 1000, 1002),
    tcpLine(2, "0A004064", 18099, 1000, 1003), tcpLine(3, "00000000", 445, 0, 1004)].join("\n") + "\n");
  put("/var/spool/cron/crontabs/magnus", `# comment\nOPENAI_API_KEY=${SECRET}\n30 4 * * * cd /home/magnus/x && /home/magnus/bin/harvest.sh --key ${SECRET}\n#PAUSED-INFER-563 0 3 * * * node /home/magnus/replay.js\n*/5 * * * * python3 -c "import os; os.system('curl -H x:${SECRET}')"\n@daily flock -n /tmp/lock /home/magnus/backup.sh\n`);
  put("/stub-bin/journalctl", `#!/bin/sh\ncat <<'L'\n2026-12-13T20:26:00+0000 m5 kernel: oom-kill:constraint=CONSTRAINT_NONE,nodemask=(null),cpuset=/,mems_allowed=0,global_oom,task_memcg=/system.slice/llama-swap.service,task=llama-server,pid=777,uid=994\n2026-12-13T20:26:00+0000 m5 kernel: Out of memory: Killed process 777 (llama-server) total-vm:90000000kB, anon-rss:40960000kB, file-rss:0kB, shmem-rss:0kB, UID:994 pgtables:1000kB oom_score_adj:900\nL\n`, 0o755);
  put("/run/systemd/sessions/42", "# This is private data. Do not parse.\nUID=1000\nUSER=magnus\nACTIVE=1\nSTATE=active\nREMOTE=1\nTYPE=tty\nCLASS=user\nSCOPE=session-42.scope\nSERVICE=sshd\nLEADER=290\nREMOTE_HOST=100.64.1.2\nTTY=pts/1\nREALTIME=1765612800000000\n");
  put("/run/systemd/sessions/42.ref", "");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("m5-observe collector", () => {
  it("writes files the owner's host overview can read (INFER-601)", async () => {
    const snap = collect();
    const r = await readHostDashboard({ dir: out, nowMs: 1_765_657_200_000 });
    if (r.status !== "ok") throw new Error(r.reason);
    expect(r.gaps).toEqual([]);
    expect(r.memory).toMatchObject({ available_gib: snap.memory.available_gib, limit_gib: snap.policy.mem_available_min_gib });
    expect(r.alerts_total).toBe(snap.alerts.length);
    expect(r.history.points).toHaveLength(1);
    expect(r.unsupervised.find((p) => p.pid === 300)).toMatchObject({ program: "llama-server", origin: "login-session", growth_mib: 0 });
    expect(r.unsupervised.some((p) => p.pid === 200)).toBe(false);
    expect(r.listeners.find((l) => l.address === "tcp 100.64.0.10:18099")).toMatchObject({ scope: "tailnet", supervised: false });
    expect(r.oom_kills?.length).toBe(snap.oom_kills.length);
  });

  it("never stores a secret from argv or cron, and counts the redactions", () => {
    const snap = collect();
    const files = ["snapshot.json", "snapshot.txt", "history.jsonl", "alerts.jsonl"].map((f) => readFileSync(join(out, f), "utf8")).join("\n");
    for (const s of [SECRET, HF, "user:pw", "api_key=abc"]) expect(files).not.toContain(s);
    for (const s of ["PRIVATE PROMPT TEXT", "/home/magnus/m/"]) expect(files).not.toContain(s);
    const drone = snap.processes.find((p: any) => p.pid === 300);
    expect(drone.cmd).toEqual({ program: "llama-server", flags: { "-m": "x.gguf", "--port": 8096 }, script: null, argc: 7 });
    expect(drone.argv_secrets).toBe(1);
    expect(snap.processes.find((p: any) => p.pid === 400).argv_secrets).toBe(2);
    expect(snap.processes.find((p: any) => p.pid === 400).cmd.flags).toEqual({ "-ngl": 999, "--host": "100.64.0.10", "--port": 18099 });
    // Free-form positional arguments (a prompt) never reach the snapshot.
    expect(snap.processes.find((p: any) => p.pid === 700).cmd).toEqual({ program: "codex", flags: {}, script: null, argc: 3 });
    const cron = snap.cron.user_entries;
    expect(cron).toEqual([
      { user: "magnus", schedule: "30 4 * * *", program: "harvest.sh", paused: false },
      { user: "magnus", schedule: "0 3 * * *", program: "replay.js", paused: true },
      { user: "magnus", schedule: "*/5 * * * *", program: "python3", paused: false },
      { user: "magnus", schedule: "@daily", program: "backup.sh", paused: false },
    ]);
  });

  it("classifies origin, maps listeners to processes and alerts only outside supervised units", () => {
    const snap = collect();
    const byPid = Object.fromEntries(snap.processes.map((p: any) => [p.pid, p]));
    expect(byPid[200]).toMatchObject({ unit: "llama-swap.service", supervised: true, origin: "system-unit", user: "llama" });
    expect(byPid[200].gpu).toEqual({ uses_gpu: true, gtt_mib: 40960, vram_mib: 0 });
    expect(byPid[300]).toMatchObject({ origin: "login-session", supervised: false, session: { id: "42", remote_host: "100.64.1.2", service: "sshd" } });
    expect(byPid[400]).toMatchObject({ origin: "tmux", supervised: false });
    expect(byPid[500]).toBeUndefined();
    const l18099 = snap.listeners.find((l: any) => l.port === 18099);
    expect(l18099).toMatchObject({ addr: "100.64.0.10", scope: "tailnet", pid: 400, supervised: false });
    expect(snap.listeners.find((l: any) => l.port === 445)).toMatchObject({ scope: "all", comm: "smbd", origin: "system-unit" });

    const kinds = snap.alerts.map((a: any) => `${a.kind}:${a.text}`);
    const pids = (kind: string) => snap.alerts.filter((a: any) => a.kind === kind).map((a: any) => a.text);
    expect(pids("unsupervised_process").some((t: string) => t.includes("pid 300") && t.includes("listens on tcp 127.0.0.1:8096"))).toBe(true);
    expect(pids("unsupervised_process").some((t: string) => t.includes("pid 400") && t.includes("uses the GPU"))).toBe(true);
    // INFER-616: an unsupervised GPU user is critical (pushed to the owner); a small login process is not.
    const sev = (pid: number) => snap.alerts.find((a: any) => a.kind === "unsupervised_process" && a.text.includes(`pid ${pid} `))?.severity;
    expect(sev(400)).toBe("critical");
    expect(sev(300)).toBe("critical"); // model server, 12 GiB, no GPU
    expect(sev(800)).toBe("warning");
    expect(pids("exposed_listener")).toHaveLength(1);
    expect(pids("exposed_listener")[0]).toContain("100.64.0.10:18099");
    expect(pids("secret_in_argv")).toHaveLength(3);
    expect(pids("secret_in_argv").some((t: string) => t.includes("pid 900") && t.includes("home-gateway.service"))).toBe(true);
    expect(byPid[700]).toMatchObject({ origin: "login-session", supervised: false });
    expect(byPid[800]).toMatchObject({ unit: "claude-rc.service", origin: "user-manager", supervised: false });
    expect(pids("unsupervised_process").some((t: string) => t.includes("pid 800"))).toBe(true);
    expect(byPid[900]).toMatchObject({ supervised: true });
    expect(kinds.some((k: string) => k.includes("pid 200"))).toBe(false);
    expect(kinds.some((k: string) => k.includes("smbd"))).toBe(false);
    expect(pids("memory")).toEqual(["MemAvailable 10.0 GiB < 16 GiB", "swap 88 % used"]);
    expect(snap.oom_kills).toEqual([{ time: "2026-12-13T20:26:00+0000", pid: 777, comm: "llama-server", uid: 994, anon_rss_mib: 40000, oom_score_adj: 900, cgroup: "/system.slice/llama-swap.service", constraint: "CONSTRAINT_NONE", unit: "llama-swap.service" }]);
    expect(snap.gpu[0]).toMatchObject({ card: "card0", gtt_used_gib: 60, busy_pct: 97 });
  });

  it("raises the critical model-server threshold on its own, below heavy/watched (INFER-624 P3)", () => {
    put("/etc/m5-observe/policy.json", JSON.stringify({ heavy_rss_mib: 65536, watched_rss_mib: 65536, critical_model_rss_mib: 4096 }));
    proc({ pid: 1200, uid: 1000, comm: "llama-server", argv: ["llama-server", "-m", "x.gguf"], rssKiB: 6 * 1024 * 1024, cgroup: "/user.slice/user-1000.slice/session-42.scope" });
    const snap = collect();
    const a = snap.alerts.find((x: any) => x.kind === "unsupervised_process" && x.text.includes("pid 1200 "));
    expect(a?.severity).toBe("critical");
    expect(a?.text).toContain("model server with rss 6144 MiB");
  });

  it("keeps an unwatched model server for the critical threshold, also outside login sessions (INFER-624)", () => {
    put("/etc/m5-observe/policy.json", JSON.stringify({ heavy_rss_mib: 65536, watched_rss_mib: 65536, critical_model_rss_mib: 4096, watched_comms: [] }));
    proc({ pid: 1201, uid: 1000, comm: "llama-server", argv: ["llama-server", "-m", "x.gguf"], rssKiB: 6 * 1024 * 1024, cgroup: "/user.slice/user-1000.slice/user@1000.service/app.slice/x.service" });
    const snap = collect();
    const a = snap.alerts.find((x: any) => x.kind === "unsupervised_process" && x.text.includes("pid 1201 "));
    expect(a?.severity).toBe("critical");
  });

  it("logs alert transitions once, writes files 0640 and caps history", () => {
    put("/etc/m5-observe/policy.json", JSON.stringify({ history_lines: 10 }));
    collect();
    const first = readFileSync(join(out, "alerts.jsonl"), "utf8").trim().split("\n");
    expect(first.every((l) => JSON.parse(l).event === "raised")).toBe(true);
    collect();
    expect(readFileSync(join(out, "alerts.jsonl"), "utf8").trim().split("\n")).toHaveLength(first.length);
    rmSync(join(root, "proc/400"), { recursive: true });
    for (let i = 0; i < 10; i++) collect();
    const events = readFileSync(join(out, "alerts.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(events.filter((e) => e.event === "cleared").length).toBeGreaterThanOrEqual(2);
    expect(readFileSync(join(out, "history.jsonl"), "utf8").trim().split("\n").length).toBeLessThanOrEqual(11);
    expect(statSync(join(out, "snapshot.json")).mode & 0o777).toBe(0o640);
    const show = spawnSync("python3", ["-I", COLLECT, "--show", "--out", out], { encoding: "utf8" });
    expect(show.stdout).toContain("M5 snapshot");
  });

  it("ignores invalid policy keys with an observer alert, and keeps OOM alerts when the journal fails", () => {
    put("/etc/m5-observe/policy.json", JSON.stringify({ history_lines: 0, heavy_rss_mib: "big", bogus: 1 }));
    let snap = collect();
    expect(snap.policy.history_lines).toBe(2880);
    expect(snap.alerts.find((a: any) => a.key === "policy-error").text).toContain("bogus, heavy_rss_mib, history_lines");
    put("/etc/m5-observe/policy.json", "null");
    expect(collect().alerts.some((a: any) => a.key === "policy-error")).toBe(true);
    expect(snap.oom_kills).toHaveLength(1);
    put("/stub-bin/journalctl", "#!/bin/sh\necho boom >&2\nexit 1\n", 0o755);
    snap = collect();
    expect(snap.oom_kills).toBeNull();
    expect(snap.alerts.some((a: any) => a.kind === "oom_kill")).toBe(true);
    expect(snap.alerts.some((a: any) => a.key === "journal-unavailable")).toBe(true);
    const events = readFileSync(join(out, "alerts.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(events.some((e) => e.event === "cleared" && e.kind === "oom_kill")).toBe(false);
  });

  it("parses memory-cgroup OOM kills", () => {
    put("/stub-bin/journalctl", `#!/bin/sh\ncat <<'L'\n2026-12-13T21:00:00+0000 m5 kernel: oom-kill:constraint=CONSTRAINT_MEMCG,task_memcg=/system.slice/claude-rc.service,task=node,pid=55,uid=1003\n2026-12-13T21:00:00+0000 m5 kernel: Memory cgroup out of memory: Killed process 55 (node) total-vm:100kB, anon-rss:2048000kB, file-rss:0kB, shmem-rss:0kB, UID:1003 pgtables:1kB oom_score_adj:0\nL\n`, 0o755);
    expect(collect().oom_kills).toEqual([{ time: "2026-12-13T21:00:00+0000", pid: 55, comm: "node", uid: 1003, anon_rss_mib: 2000, oom_score_adj: 0, cgroup: "/system.slice/claude-rc.service", constraint: "CONSTRAINT_MEMCG", unit: "claude-rc.service" }]);
  });

  it("keeps only typed flag values, survives hostile argv and does not follow home symlinks", () => {
    proc({ pid: 950, uid: 1000, comm: "llama-server", argv: ["llama-server", "--host", SECRET, "-a", "my-alias", "-m", `/m/${HF}.gguf`, "--prompt", "-m", "--port", "80", "--a=".repeat(20000) + "b"], rssKiB: 2 * 1024 * 1024, cgroup: "/user.slice/user-1000.slice/session-42.scope" });
    put("/home/magnus/.config/systemd/user/default.target.wants/real.service", "");
    mkdirSync(join(root, "secret-dir"), { recursive: true });
    put("/secret-dir/hidden-name.service", "");
    mkdirSync(join(root, "home/eve/.config/systemd"), { recursive: true });
    symlinkSync(join(root, "secret-dir"), join(root, "home/eve/.config/systemd/user"));
    const snap = collect();
    const p = snap.processes.find((x: any) => x.pid === 950);
    // --host carried a secret (dropped), -a and --prompt operands are consumed unread, -m is not a .gguf
    // without a secret shape; only the typed port survives.
    expect(p.cmd).toEqual({ program: "llama-server", flags: { "--port": 80 }, script: null, argc: 12 });
    expect(p.argv_secrets).toBeGreaterThanOrEqual(2); // --host and the token inside the -m path
    expect(JSON.stringify(snap)).not.toContain("my-alias");
    expect(snap.user_units).toEqual([{ home: "magnus", target: "default.target", unit: "real.service" }]);
    expect(snap.summary_text).toContain("M5 snapshot");
  });

  it("labels names, follows every socket holder and parses cron wrappers", () => {
    // Socket-activated listener: pid 1 and the user-session server share the inode.
    proc({ pid: 1, uid: 0, comm: "systemd", argv: ["/sbin/init"], rssKiB: 10000, cgroup: "/init.scope", sockets: [2001] });
    proc({ pid: 960, uid: 1000, comm: "evil\nname x", argv: ["llama-server", "--host", "fe80::1%eth0 secret text"], rssKiB: 300 * 1024, cgroup: "/user.slice/user-1000.slice/session-42.scope", sockets: [2001] });
    put("/proc/net/tcp", readFileSync(join(root, "proc/net/tcp"), "utf8") + tcpLine(9, "00000000", 9999, 1000, 2001) + "\n");
    put("/var/spool/cron/crontabs/root", "0 1 * * * timeout 5m /usr/bin/backup\n0 2 * * * flock -w 10 /tmp/b.lock /usr/bin/rsync-job\n0 3 * * * sudo -u x /bin/thing\n");
    const snap = collect();
    const l = snap.listeners.find((x: any) => x.port === 9999);
    expect(l).toMatchObject({ pid: 960, holders: [1, 960] });
    const p = snap.processes.find((x: any) => x.pid === 960);
    expect(p.comm).toBe("evil?name?x");
    expect(p.cmd.flags).toEqual({});
    expect(JSON.stringify(snap)).not.toContain("secret text");
    expect(snap.alerts.some((a: any) => a.kind === "exposed_listener" && a.text.startsWith("evil?name?x (pid 960"))).toBe(true);
    const rootCron = snap.cron.user_entries.filter((e: any) => e.user === "root").map((e: any) => e.program);
    expect(rootCron).toEqual(["backup", "rsync-job", null]);
  });

  it("round 4: linear scan, child-command flags, ambiguous wrappers and schedules, odd OOM names", () => {
    // Many long non-URL tokens finish quickly (the scan is linear).
    proc({ pid: 970, uid: 1000, comm: "node", argv: ["node", ...Array.from({ length: 2000 }, () => "a".repeat(4096))], rssKiB: 300 * 1024, cgroup: "/user.slice/user-1000.slice/session-42.scope" });
    // tmux: a child command's -L is not tmux's socket.
    proc({ pid: 971, uid: 1000, comm: "tmux: server", argv: ["tmux", "-L", "rc", "new-session", "-d", "x", "-L", "childsock"], rssKiB: 300 * 1024, cgroup: "/user.slice/user-1000.slice/session-42.scope" });
    // A flag right after an option of unknown arity is not trusted.
    proc({ pid: 972, uid: 1000, comm: "llama-server", argv: ["llama-server", "--unknown-opt", "--port", "1234", "-m", "x.gguf", "--port", "8097"], rssKiB: 300 * 1024, cgroup: "/user.slice/user-1000.slice/session-42.scope" });
    put("/var/spool/cron/crontabs/root", "0 1 * * * env -S 'python3 -c print(1) /private-marker'\nnot a schedule at all /x/y\n*/5 * * * * timeout --foreground 5m /usr/bin/backup\n");
    put("/stub-bin/journalctl", `#!/bin/sh\ncat <<'L'\n2026-12-13T20:26:00+0000 m5 kernel: Out of memory: Killed process 778 (we(ird)) total-vm:1kB, anon-rss:1024kB, file-rss:0kB, shmem-rss:0kB, UID:1000 pgtables:1kB oom_score_adj:0\nL\n`, 0o755);
    const t0 = Date.now();
    const snap = collect();
    expect(Date.now() - t0).toBeLessThan(20_000);
    const byPid = Object.fromEntries(snap.processes.map((p: any) => [p.pid, p]));
    expect(byPid[971].cmd.flags).toEqual({ "-L": "rc" });
    expect(byPid[972].cmd.flags).toEqual({ "-m": "x.gguf", "--port": 8097 });
    const rootCron = snap.cron.user_entries.filter((e: any) => e.user === "root");
    expect(rootCron).toEqual([
      { user: "root", schedule: "0 1 * * *", program: null, paused: false },
      { user: "root", schedule: "?", program: null, paused: false },
      { user: "root", schedule: "*/5 * * * *", program: "backup", paused: false },
    ]);
    expect(JSON.stringify(snap)).not.toContain("private-marker");
    expect(snap.oom_kills[0]).toMatchObject({ pid: 778, comm: "we?ird?" });
    put("/etc/m5-observe/policy.json", JSON.stringify({ oom_window_hours: 1.75 }));
    expect(collect().alerts.find((a: any) => a.key === "policy-error").text).toContain("oom_window_hours");
  });

  it("round 5: credential-shaped names are redacted and empty operands keep their position", () => {
    proc({ pid: 980, uid: 1000, comm: "llama-cli", argv: ["llama-cli", "--prompt", "", "--ctx-size", "4096"], rssKiB: 300 * 1024, cgroup: "/user.slice/user-1000.slice/session-42.scope" });
    proc({ pid: 981, uid: 1000, comm: "python3", argv: ["python3", "x.py"], rssKiB: 2 * 1024 * 1024, cgroup: `/user.slice/user-1000.slice/user@1000.service/app.slice/run-${HF}.scope` });
    const snap = collect();
    const byPid = Object.fromEntries(snap.processes.map((p: any) => [p.pid, p]));
    expect(byPid[980].cmd).toMatchObject({ flags: { "--ctx-size": 4096 }, argc: 5 });
    expect(JSON.stringify(snap)).not.toContain(HF);
    expect(readFileSync(join(out, "alerts.jsonl"), "utf8")).not.toContain(HF);
  });

  it("round 6: prefixed credentials in names, user-unit labels, exe basename, tmux servers only", () => {
    const GH = ["ghp", "abcdefghijklmnopqrstuvwxyz0123"].join("_");
    proc({ pid: 990, uid: 1000, comm: "python3", argv: ["python3", "x.py"], rssKiB: 2 * 1024 * 1024, cgroup: `/user.slice/user-1000.slice/user@1000.service/app.slice/run-${SECRET}.scope` });
    proc({ pid: 991, uid: 1000, comm: "python3", argv: ["python3", "y.py"], rssKiB: 2 * 1024 * 1024, cgroup: `/user.slice/user-1000.slice/user@1000.service/app.slice/app-${GH}.service` });
    symlinkSync("/home/magnus/private-dir/bin/python3", join(root, "proc/990/exe"));
    // A tmux client (comm "tmux") is not a server.
    proc({ pid: 992, uid: 1000, comm: "tmux", argv: ["tmux", "attach"], rssKiB: 4 * 1024, cgroup: "/user.slice/user-1000.slice/session-42.scope" });
    proc({ pid: 993, uid: 1000, comm: "tmux: server", argv: ["tmux", "-L", "rc"], rssKiB: 4 * 1024, cgroup: "/user.slice/user-1000.slice/session-42.scope" });
    put(`/home/magnus/.config/systemd/user/default.target.wants/run-${SECRET}.service`, "");
    const snap = collect();
    const text = JSON.stringify(snap) + readFileSync(join(out, "alerts.jsonl"), "utf8") + readFileSync(join(out, "snapshot.txt"), "utf8");
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(GH);
    expect(text).not.toContain("private-dir");
    const byPid = Object.fromEntries(snap.processes.map((p: any) => [p.pid, p]));
    expect(byPid[990].exe).toBe("python3");
    expect(snap.tmux_servers.map((t: any) => t.pid)).toEqual([993]);
    expect(snap.user_units.some((u: any) => u.unit.includes("REDACTED"))).toBe(true);
  });

  it("round 7: prefixed credentials in basenames, no-operand options, empty policy, torn log", () => {
    proc({ pid: 995, uid: 1000, comm: "node", argv: ["node", `/srv/worker-${HF}.js`], rssKiB: 2 * 1024 * 1024, cgroup: "/user.slice/user-1000.slice/session-42.scope" });
    proc({ pid: 996, uid: 1000, comm: "llama-server", argv: ["llama-server", "-m", `/m/x-${HF}.gguf`, "--embedding", "-c", "8192", "--port", "8097"], rssKiB: 300 * 1024, cgroup: "/user.slice/user-1000.slice/session-42.scope" });
    put("/var/spool/cron/crontabs/root", `0 1 * * * /usr/local/bin/job-${HF}.sh\n`);
    const first = collect();
    expect(JSON.stringify(first)).not.toContain(HF);
    expect(readFileSync(join(out, "snapshot.txt"), "utf8")).not.toContain(HF);
    const byPid = Object.fromEntries(first.processes.map((p: any) => [p.pid, p]));
    expect(byPid[995].cmd.script).toBeNull();
    expect(byPid[996].cmd.flags).toEqual({ "-c": 8192, "--port": 8097 });
    // An interrupted append leaves a partial record: the next run drops it instead of appending to it.
    const log = join(out, "alerts.jsonl");
    writeFileSync(log, readFileSync(log, "utf8") + '{"event":"rai');
    proc({ pid: 997, uid: 1000, comm: "python3", argv: ["python3", "z.py"], rssKiB: 3 * 1024 * 1024, cgroup: "/user.slice/user-1000.slice/session-42.scope" });
    collect();
    for (const line of readFileSync(log, "utf8").trim().split("\n")) expect(() => JSON.parse(line)).not.toThrow();
    // An existing but empty policy is an error, not "use defaults".
    put("/etc/m5-observe/policy.json", "");
    expect(collect().alerts.find((a: any) => a.key === "policy-error").text).toContain("empty");
  });

  it("round 8: credentials anywhere in names, newline-free values, real model names, OOM comm with spaces", () => {
    const HS = ["hs", "owner", "AbCdEfGhIjKl-MnOpQrStUv_WxYz0123456789ab"].join("_");
    const AKIA = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const OPAQUE = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6";
    const seg = "/user.slice/user-1000.slice/user@1000.service/app.slice/";
    proc({ pid: 1001, uid: 1000, comm: "python3", argv: ["python3", "x.py"], rssKiB: 2 * 1024 * 1024, cgroup: `${seg}run-${HS}.service` });
    proc({ pid: 1002, uid: 1000, comm: "python3", argv: ["python3", "x.py"], rssKiB: 2 * 1024 * 1024, cgroup: `${seg}run_${SECRET}.scope` });
    proc({ pid: 1003, uid: 1000, comm: "python3", argv: ["python3", "x.py"], rssKiB: 2 * 1024 * 1024, cgroup: `${seg}run\\x2d${SECRET}.scope` });
    proc({ pid: 1004, uid: 1000, comm: "node", argv: ["node", `worker_${HF}.js`], rssKiB: 2 * 1024 * 1024, cgroup: "/user.slice/user-1000.slice/session-42.scope" });
    proc({ pid: 1005, uid: 1000, comm: "node", argv: ["node", `${OPAQUE}.js`], rssKiB: 2 * 1024 * 1024, cgroup: "/user.slice/user-1000.slice/session-42.scope" });
    proc({ pid: 1006, uid: 1000, comm: "node", argv: ["node", `worker-${AKIA}.js`], rssKiB: 2 * 1024 * 1024, cgroup: "/user.slice/user-1000.slice/session-42.scope" });
    proc({ pid: 1007, uid: 1000, comm: "llama-server", argv: ["llama-server", "-m", "/m/gpt-oss-120b-mxfp4-00001-of-00003.gguf"], rssKiB: 300 * 1024, cgroup: "/user.slice/user-1000.slice/session-42.scope" });
    proc({ pid: 1008, uid: 1000, comm: "llama-server", argv: ["llama-server", "-m", "/m/Qwen3-30B-A3B-Instruct-2507-Q4_K_M.gguf"], rssKiB: 300 * 1024, cgroup: "/user.slice/user-1000.slice/session-42.scope" });
    proc({ pid: 1009, uid: 1000, comm: "node", argv: ["node", "evil.js\n"], rssKiB: 2 * 1024 * 1024, cgroup: "/user.slice/user-1000.slice/session-42.scope" });
    proc({ pid: 1010, uid: 1000, comm: "llama-server", argv: ["llama-server", "-m", `/m/m.${OPAQUE}.gguf`], rssKiB: 300 * 1024, cgroup: "/user.slice/user-1000.slice/session-42.scope" });
    put("/stub-bin/journalctl", `#!/bin/sh\ncat <<'L'\n2026-12-13T21:00:00+0000 m5 kernel: oom-kill:constraint=CONSTRAINT_NONE,nodemask=(null),cpuset=/,mems_allowed=0,global_oom,task_memcg=/user.slice/user-1000.slice/session-42.scope,task=tmux: server,x,pid=1,pid=66,uid=1000\n2026-12-13T21:00:00+0000 m5 kernel: Out of memory: Killed process 66 (tmux: server) total-vm:1kB, anon-rss:1024kB, file-rss:0kB, shmem-rss:0kB, UID:1000 pgtables:1kB oom_score_adj:0\nL\n`, 0o755);
    const snap = collect();
    const text = allOutput();
    for (const s of [HS, SECRET, HF, AKIA, OPAQUE]) expect(text).not.toContain(s);
    expect(text).not.toContain("evil.js\n");
    const byPid = Object.fromEntries(snap.processes.map((p: any) => [p.pid, p]));
    expect(byPid[1004].cmd.script).toBeNull();
    expect(byPid[1005].cmd.script).toBeNull();
    expect(byPid[1006].cmd.script).toBeNull();
    expect(byPid[1009].cmd.script).toBeNull();
    expect(byPid[1007].cmd.flags["-m"]).toBe("gpt-oss-120b-mxfp4-00001-of-00003.gguf");
    expect(byPid[1008].cmd.flags["-m"]).toBe("Qwen3-30B-A3B-Instruct-2507-Q4_K_M.gguf");
    expect(byPid[1010].cmd.flags["-m"]).toBeUndefined();
    expect(snap.oom_kills[0]).toMatchObject({ pid: 66, constraint: "CONSTRAINT_NONE", unit: "session-42.scope" });
  });

  it("round 9: tokens behind many words, JWTs, path tokens, prose, escapes, watched exe, caps, listeners", () => {
    const HEX = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6";
    const JWT = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"].join(".");
    const seg = "/user.slice/user-1000.slice/user@1000.service/app.slice/";
    proc({ pid: 1101, uid: 1000, comm: "python3", argv: ["python3", "x.py"], rssKiB: 2 * 1024 * 1024, cgroup: `${seg}app-org-team-worker-${HEX}.scope` });
    proc({ pid: 1102, uid: 1000, comm: "node", argv: ["node", `my-app-job-run-${HEX}.js`], rssKiB: 2 * 1024 * 1024, cgroup: "/user.slice/user-1000.slice/session-42.scope" });
    proc({ pid: 1103, uid: 1000, comm: "python3", argv: ["python3", "x.py"], rssKiB: 2 * 1024 * 1024, cgroup: `${seg}run-${JWT}.scope` });
    proc({ pid: 1104, uid: 1000, comm: "curl", argv: ["curl", `https://hooks.example.org/services/${SECRET}`], rssKiB: 300 * 1024, cgroup: "/user.slice/user-1000.slice/session-42.scope" });
    proc({ pid: 1105, uid: 1000, comm: "claude", argv: ["claude", "-p", "count token usage and fix basic routing"], rssKiB: 300 * 1024, cgroup: "/user.slice/user-1000.slice/session-42.scope" });
    proc({ pid: 1106, uid: 1000, comm: "python3", argv: ["python3", "x.py"], rssKiB: 2 * 1024 * 1024, cgroup: `${seg}run-a\\x2fsession-42.scope` });
    // A process that renamed itself: comm is harmless, the executable is watched.
    proc({ pid: 1107, uid: 1000, comm: "innocent", argv: ["innocent"], rssKiB: 300 * 1024, cgroup: "/user.slice/user-1000.slice/session-42.scope" });
    symlinkSync("/opt/llama/llama-server", join(root, "proc/1107/exe"));
    for (let i = 0; i < 300; i++) put(`/home/magnus/.config/systemd/user/default.target.wants/u${i}.service`, "");
    put("/proc/net/tcp6", ["  sl  local_address remote_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode",
      "  0: 00000000000000000000000001000000:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000 0 3001 1 0 100 0 0 10 0",
      "  1: 0000000000000000FFFF00000100007F:1F91 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000 0 3002 1 0 100 0 0 10 0",
      "  2: 00000000000000000000000000000000:1F92 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000 0 3003 1 0 100 0 0 10 0"].join("\n") + "\n");
    put("/proc/net/udp", ["  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "  0: 00000000:14E9 00000000:0000 07 00000000:00000000 00:00000000 00000000  1000 0 3004 2 0 0",
      "  1: 0100007F:14EA 0200007F:0035 07 00000000:00000000 00:00000000 00000000  1000 0 3005 2 0 0"].join("\n") + "\n");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "alert-state.json"), JSON.stringify({ "bad": 5, "ok-key": { kind: "memory", text: "t" } }));
    const snap = collect();
    const text = allOutput();
    for (const t of [HEX, JWT.split(".")[2], SECRET]) expect(text).not.toContain(t);
    const byPid = Object.fromEntries(snap.processes.map((p: any) => [p.pid, p]));
    expect(byPid[1102].cmd.script).toBeNull();
    expect(byPid[1104].argv_secrets).toBe(1);
    expect(byPid[1105].argv_secrets).toBe(0);
    expect(byPid[1106].origin).not.toBe("login-session");
    expect(byPid[1107]).toBeDefined();
    expect(byPid[1107].exe).toBe("llama-server");
    expect(snap.user_units.filter((u: any) => u.home === "magnus").length).toBe(256);
    const addrs = snap.listeners.map((l: any) => `${l.proto} ${l.addr}:${l.port}`);
    expect(addrs).toEqual(expect.arrayContaining(["tcp6 ::1:8080", "tcp6 127.0.0.1:8081", "tcp6 :::8082", "udp 0.0.0.0:5353"]));
    expect(addrs.some((a: string) => a.includes(":5354"))).toBe(false); // connected UDP is not a service
    // --show refuses a symlinked report.
    rmSync(join(out, "snapshot.txt"));
    symlinkSync(join(root, "etc/passwd"), join(out, "snapshot.txt"));
    const show = spawnSync("python3", ["-I", COLLECT, "--out", out, "--show"], { encoding: "utf8" });
    expect(show.status).toBe(1);
  });

  it("round 10: real unit names stay, auth values counted, prose ignored, fd cap, vanished processes", () => {
    const TS = ["tskey", "auth", "kAbCdEf1" + "CNTRL", "0123456789" + "abcdef"].join("-");
    const AIZA = ["AIza", "SyA1b2C3d4E5f6G7h8I9j0KlMnOpQrStUvW"].join("");
    const SK1 = "1" + SECRET;
    const B64 = Buffer.from("user:pa55word-xyz").toString("base64");
    put("/etc/m5-observe/policy.json", JSON.stringify({ supervised_units: ["gille-*.service"] }));
    proc({ pid: 1201, uid: 994, comm: "llama-server", argv: ["llama-server"], rssKiB: 2 * 1024 * 1024, cgroup: "/system.slice/gille-embeddinggemma2-multimodal.service" });
    proc({ pid: 1202, uid: 1000, comm: "curl", argv: ["curl", "-x", `Authorization: Bearer ${SECRET.slice(3)}`, `Basic ${B64}`, TS, AIZA, SK1], rssKiB: 300 * 1024, cgroup: "/user.slice/user-1000.slice/session-42.scope" });
    proc({ pid: 1203, uid: 1000, comm: "claude", argv: ["claude", "-p", "explain basic authentication and bearer authentication"], rssKiB: 300 * 1024, cgroup: "/user.slice/user-1000.slice/session-42.scope" });
    proc({ pid: 1204, uid: 1000, comm: "python3", argv: ["python3", "g.py"], rssKiB: 300 * 1024, cgroup: "/user.slice/user-1000.slice/session-42.scope" });
    for (let i = 0; i < 260; i++) symlinkSync("/dev/dri/renderD128", join(root, "proc/1204/fd", String(100 + i)));
    // Exited mid-scan: status is still there, cgroup/stat are gone.
    proc({ pid: 1205, uid: 994, comm: "llama-server", argv: ["llama-server"], rssKiB: 4 * 1024 * 1024, cgroup: "/system.slice/llama-swap.service" });
    rmSync(join(root, "proc/1205/cgroup"));
    rmSync(join(root, "proc/1205/stat"), { force: true });
    const snap = collect();
    const byPid = Object.fromEntries(snap.processes.map((p: any) => [p.pid, p]));
    expect(byPid[1201]).toMatchObject({ unit: "gille-embeddinggemma2-multimodal.service", supervised: true });
    expect(byPid[1202].argv_secrets).toBeGreaterThanOrEqual(5);
    expect(byPid[1203].argv_secrets).toBe(0);
    for (const t of [TS, AIZA, SECRET, B64]) expect(allOutput()).not.toContain(t);
    expect(snap.alerts.some((a: any) => a.key === "fd-scan-capped")).toBe(true);
    expect(byPid[1205]).toBeUndefined();
    expect(snap.alerts.some((a: any) => String(a.key).includes(":1205:"))).toBe(false);
  });

  it("round 11: identifiers are not keys, invite and STS keys are, prose with a period, scan completeness, cleared text", () => {
    const INV = ["inv", "Ab3dEf6hIj9lMn2pQr5tUv8xYz1bCd4fGh7jKl0nOp3"].join("_");
    const ASIA = ["ASIA", "IOSFODNN7EXAMPLE"].join("");
    proc({ pid: 1301, uid: 1000, comm: "python3", argv: ["python3", "git_status_porcelain_v2.py", "gille_inference_gateway_config"], rssKiB: 2 * 1024 * 1024, cgroup: "/user.slice/user-1000.slice/session-42.scope" });
    proc({ pid: 1302, uid: 1000, comm: "curl", argv: ["curl", INV, ASIA], rssKiB: 300 * 1024, cgroup: "/user.slice/user-1000.slice/session-42.scope" });
    proc({ pid: 1303, uid: 1000, comm: "claude", argv: ["claude", "-p", "explain basic authentication. then fix token accounting."], rssKiB: 300 * 1024, cgroup: "/user.slice/user-1000.slice/session-42.scope" });
    proc({ pid: 1304, uid: 1000, comm: "node", argv: ["node", "--a=" + "b".repeat(9000)], rssKiB: 300 * 1024, cgroup: "/user.slice/user-1000.slice/session-42.scope" });
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "alert-state.json"), JSON.stringify({ "gone-key": { kind: "memory", text: "line1\nline2\rline3" } }));
    const snap = collect();
    const byPid = Object.fromEntries(snap.processes.map((p: any) => [p.pid, p]));
    expect(byPid[1301].argv_secrets).toBe(0);
    expect(byPid[1301].cmd.script).toBe("git_status_porcelain_v2.py");
    expect(byPid[1302].argv_secrets).toBe(2);
    for (const t of [INV, ASIA]) expect(allOutput()).not.toContain(t);
    expect(byPid[1303].argv_secrets).toBe(0);
    expect(byPid[1301].argv_scan_complete).toBe(true);
    const cleared = lastStdout.split("\n").filter((l) => l.includes("cleared"));
    expect(cleared).toHaveLength(1);
    expect(cleared[0]).toContain("line1?line2?line3");
  });

  it("INFER-604: the snapshot shows what the job queue runs, what waits and why", () => {
    const NOW = 1765657200;
    const GIB = 1024 ** 3;
    expect(collect().jobs).toEqual({ status: "absent" });
    const doc = {
      schema: "m5-jobs-ledger/v1", generated_at: NOW - 5,
      running: [{ kind: "job", id: "x", project: "dronelab", class: "project", state: "running", mem_bytes: 32 * GIB, started_at: NOW - 60, deadline: NOW + 3600, unit: "m5job-dronelab-x.service" }],
      queue: [{ position: 1, kind: "lease", id: "y", project: "krrender", class: "project", mem_bytes: 16 * GIB, enqueued_at: NOW - 30 }, "junk"],
      holds: [], next: "y", blocked: "no_free_slot",
    };
    put("/run/m5-jobs/public/ledger.json", JSON.stringify(doc));
    const snap = collect();
    expect(snap.jobs).toEqual({
      status: "ok",
      running: [{ project: "dronelab", kind: "job", class: "project", mem_gib: 32, started_at: NOW - 60, deadline: NOW + 3600, state: "running" }],
      queue: [{ project: "krrender", kind: "lease", class: "project", mem_gib: 16, enqueued_at: NOW - 30 }],
      queued_total: 1, holds: 0, blocked: "no_free_slot",
    });
    expect(snap.summary_text).toContain("heavy jobs: running dronelab 32.0 GiB until 2025-12-13T21:20Z; waiting krrender 16.0 GiB since 2025-12-13T20:19Z (reason: no_free_slot)");
    put("/run/m5-jobs/public/ledger.json", JSON.stringify({ ...doc, blocked: "fence:host_memory" }));
    expect(collect().summary_text).toContain("(reason: fence:host_memory)");
    // Numbers no clock or machine can have, and text that could break the report, are dropped.
    const huge = "9".repeat(400);
    put("/run/m5-jobs/public/ledger.json", JSON.stringify({ ...doc, blocked: "a\nb",
      running: [{ ...doc.running[0], project: "x\u001b[2J", mem_bytes: "MEM", started_at: 1e300, deadline: "DEADLINE" }] })
      .replace('"MEM"', huge).replace('"DEADLINE"', huge));
    const odd = collect().jobs;
    expect(odd.running[0]).toMatchObject({ project: "?", mem_gib: null, started_at: null, deadline: null });
    expect(odd.blocked).toBe("?");
    put("/run/m5-jobs/public/ledger.json", JSON.stringify({ ...doc, generated_at: NOW - 600 }));
    expect(collect().jobs).toEqual({ status: "stale" });
    put("/run/m5-jobs/public/ledger.json", "{");
    const broken = collect();
    expect(broken.jobs).toEqual({ status: "error" });
    expect(broken.summary_text).toContain("heavy jobs: unknown (queue ledger error)");
  });

  it("INFER-753: the snapshot shows the eval queue and when it is planned to open or close", () => {
    const NOW = 1765657200; // 2025-12-13T20:20:00Z
    const Q = "/var/lib/gille-evals";
    const plan = (name: string, body: object, age: number) => {
      put(`${Q}/inbox/queue/${name}.json`, JSON.stringify(body));
      utimesSync(join(root, `${Q}/inbox/queue/${name}.json`), NOW - age, NOW - age);
    };
    const state = (name: string, body: object | string) =>
      put(`${Q}/results/${name}/status.json`, typeof body === "string" ? body : JSON.stringify(body));
    const timer = (dir: string, name: string, when: string, exec: string) => {
      put(`${dir}/systemd/transient/${name}.timer`, `[Timer]\nOnCalendar=${when}\nRemainAfterElapse=no\n`);
      put(`${dir}/systemd/transient/${name}.service`, `[Service]\nExecStart=${exec}\n`);
    };
    expect(collect().evals).toEqual({ status: "absent" });
    plan("live-b", { evals: "a".repeat(40), args: ["--private-argument"] }, 100);
    plan("live-a", { evals: "a".repeat(40), args: [], script: "tools/hard_tasks/run.py" }, 50);
    plan("old-done", { evals: "a".repeat(40), args: [] }, 900);
    plan("old-failed", { evals: "a".repeat(40), args: [] }, 800);
    plan("odd", { evals: "a".repeat(40), args: [] }, 10);
    put(`${Q}/inbox/queue/Not A Plan.json`, "{}");
    state("old-done", { state: "done", at: "2025-12-13T01:00:00Z" });
    state("old-failed", { state: "failed", reason: "private-reason", at: "2025-12-13T01:00:00Z" });
    state("live-b", { state: "running", at: "2025-12-13T20:19:00Z" });
    state("odd", "{");
    put(`${Q}/inbox/PAUSE`, "");
    timer("/run/user/1000", "run-u7", "2025-12-13 21:00:00 UTC", '"/usr/local/bin/m5-evals" "resume"');
    timer("/run", "night", "Sun 2025-12-14 03:15:00 UTC", "/bin/sh -c 'm5-evals pause'");
    timer("/run/user/1000", "past", "2025-12-13 20:00:00 UTC", "m5-evals pause"); // already elapsed
    timer("/run/user/1000", "other", "2025-12-13 22:00:00 UTC", "private-program");
    // The runner is gone (a reboot, a stop): its plan waits again.
    const idle = collect();
    expect(idle.evals).toEqual({
      status: "ok", paused: true, plans_total: 3,
      plans: [
        { name: "live-b", kind: "replay", state: "waiting", queued_at: NOW - 100, started_at: null },
        { name: "live-a", kind: "model-test", state: "queued", queued_at: NOW - 50, started_at: null },
        { name: "odd", kind: "replay", state: "unknown", queued_at: NOW - 10, started_at: null },
      ],
      planned: [{ action: "resume", at: 1765659600 }, { action: "pause", at: 1765682100 }],
    });
    expect(idle.summary_text).toContain("eval queue (paused): live-b waiting, live-a queued, odd unknown; resume at 2025-12-13T21:00Z; pause at 2025-12-14T03:15Z");
    expect(allOutput()).not.toMatch(/private-/);
    proc({ pid: 1301, uid: 1010, comm: "python3", argv: ["python3", "runner.py"], rssKiB: 20480, cgroup: "/system.slice/gille-evals@run.service" });
    expect(collect().evals.plans[0]).toMatchObject({ state: "running", started_at: NOW - 60 });
    // One plan runs at a time: an older "running" was left by an interrupted run.
    state("live-a", { state: "running", at: "2025-12-13T20:19:30Z" });
    expect(collect().evals.plans.map((p: any) => [p.state, p.started_at])).toEqual([["waiting", null], ["running", NOW - 30], ["unknown", null]]);
    // A user unit with the runner's name is not the runner.
    proc({ pid: 1301, uid: 1010, comm: "python3", argv: ["python3", "runner.py"], rssKiB: 20480, cgroup: "/user.slice/user-1010.slice/user@1010.service/app.slice/gille-evals@run.service" });
    expect(collect().evals.plans.map((p: any) => p.state)).toEqual(["waiting", "waiting", "unknown"]);
    // systemd keeps the time as typed.
    const u7 = (when: string) => { timer("/run/user/1000", "run-u7", when, "m5-evals resume"); return collect().evals.planned; };
    for (const [when, at] of [["2025-12-13 23:00 Europe/Stockholm", 1765663200], ["Saturday, 2025-12-13 22:00:00 UTC", 1765663200], ["@1765663200", 1765663200], ["2025-12-14 UTC", 1765670400]] as const) {
      expect(u7(when), when).toContainEqual({ action: "resume", at });
    }
    // A switch without one readable time is unknown, not "nothing planned".
    for (const when of ["*-*-* 04:00:00", "2025-12-13 22:00 Mars/Base", "2025-12-40 22:00", "2025-13-01 22:00 UTC", ""]) expect(u7(when), when).toBeNull();
    expect(u7(Array(5).fill("2025-12-13 22:00 UTC").join("\nOnCalendar="))).toBeNull(); // no real switch has so many
    timer("/run/user/1000", "run-u7", "2025-12-13 22:00 UTC", "sh -c 'm5-evals resume; m5-evals pause'");
    expect(collect().evals.planned).toBeNull();
    // A queue that cannot be read is unknown, never empty.
    rmSync(join(root, `${Q}/inbox/queue`), { recursive: true });
    put(`${Q}/inbox/queue`, "a file");
    expect(collect().evals).toEqual({ status: "error" });
    rmSync(join(root, `${Q}/inbox`), { recursive: true }); // the image is not mounted
    expect(collect().evals).toEqual({ status: "error" });
  });

  it("INFER-604: job-queue units count as supervised only when a fresh ledger lists them at their exact path", () => {
    const NOW = 1765657200;
    const ledger = (generated: number) => JSON.stringify({ schema: "m5-jobs-ledger/v1", generated_at: generated,
      running: [{ kind: "job", project: "dronelab", unit: "m5job-dronelab-019b1c2e-7a3f-7c10-8b2e-4f5a6b7c8d9e.service" }, { kind: "lease", project: "krrender" }] });
    proc({ pid: 1301, uid: 1010, comm: "python3", argv: ["python3", "eval.py"], rssKiB: 2 * 1024 * 1024, cgroup: "/m5jobs.slice/m5jobs-dronelab.slice/m5job-dronelab-019b1c2e-7a3f-7c10-8b2e-4f5a6b7c8d9e.service" });
    proc({ pid: 1302, uid: 1010, comm: "python3", argv: ["python3", "eval.py"], rssKiB: 2 * 1024 * 1024, cgroup: "/m5jobs.slice/m5jobs-dronelab.slice/m5job-dronelab-other.service" });
    // Gateway-submitted render step: its name looks token-like and is redacted in the output.
    proc({ pid: 1303, uid: 1011, comm: "blender", argv: ["blender", "-b"], rssKiB: 2 * 1024 * 1024, cgroup: "/m5jobs.slice/m5jobs-krrender.slice/krutrok-render-r-3fa9c2e17b4d-20261214t101500-9c0e7a21-step-0.service" });
    // One level deeper than a unit directly below its project slice: not supervised.
    proc({ pid: 1305, uid: 1010, comm: "python3", argv: ["python3", "eval.py"], rssKiB: 2 * 1024 * 1024, cgroup: "/m5jobs.slice/m5jobs-dronelab.slice/x.slice/m5job-dronelab-019b1c2e-7a3f-7c10-8b2e-4f5a6b7c8d9e.service" });
    // Listed unit name, but in another project's slice: not supervised.
    proc({ pid: 1304, uid: 1010, comm: "python3", argv: ["python3", "eval.py"], rssKiB: 2 * 1024 * 1024, cgroup: "/m5jobs.slice/m5jobs-other.slice/m5job-dronelab-019b1c2e-7a3f-7c10-8b2e-4f5a6b7c8d9e.service" });
    // A small untracked helper in the slice: reported and alerted whatever its size (it also blocks the queue).
    proc({ pid: 1306, uid: 1010, comm: "sleep", argv: ["sleep", "1000"], rssKiB: 1024, cgroup: "/m5jobs.slice/m5jobs-dronelab.slice/stray.service" });
    put("/run/m5-jobs/public/ledger.json", ledger(NOW - 5));
    const first = collect();
    expect(first.processes.find((p: any) => p.pid === 1306)).toMatchObject({ supervised: false, origin: "m5-job" });
    expect(first.alerts.some((a: any) => a.kind === "unsupervised_process" && a.text.includes("pid 1306") && a.text.includes("untracked in m5jobs.slice"))).toBe(true);
    let byPid = Object.fromEntries(collect().processes.map((p: any) => [p.pid, p]));
    expect(byPid[1301]).toMatchObject({ supervised: true, origin: "m5-job" });
    expect(byPid[1302]).toMatchObject({ supervised: false, origin: "m5-job" });
    expect(byPid[1303]).toMatchObject({ supervised: true });
    expect(byPid[1304]).toMatchObject({ supervised: false });
    expect(byPid[1305]).toMatchObject({ supervised: false });
    // A ledger from the future, or with a non-numeric time, vouches for nothing either.
    for (const bad of [ledger(NOW + 600), ledger(NOW).replace(String(NOW), "true")]) {
      put("/run/m5-jobs/public/ledger.json", bad);
      expect(Object.fromEntries(collect().processes.map((p: any) => [p.pid, p]))[1301].supervised).toBe(false);
    }
    // A stale ledger vouches for nothing.
    put("/run/m5-jobs/public/ledger.json", ledger(NOW - 600));
    byPid = Object.fromEntries(collect().processes.map((p: any) => [p.pid, p]));
    expect(byPid[1301].supervised).toBe(false);
    expect(byPid[1303].supervised).toBe(false);
  });

  it("round 8: the shipped policy passes --check-policy; byte-sized GPU buffers are not KiB", () => {
    const r = spawnSync("python3", ["-I", COLLECT, "--root", root, "--check-policy"], { encoding: "utf8" });
    expect(r.status).toBe(0); // no policy file: defaults
    put("/etc/m5-observe/policy.json", readFileSync(resolve("deploy/m5-observe/policy.json"), "utf8"));
    expect(spawnSync("python3", ["-I", COLLECT, "--root", root, "--check-policy"], { encoding: "utf8" }).status).toBe(0);
    put("/etc/m5-observe/policy.json", "{\"bad\\nkey\": 1}");
    const bad = spawnSync("python3", ["-I", COLLECT, "--root", root, "--check-policy"], { encoding: "utf8" });
    expect(bad.status).toBe(1);
    expect(bad.stderr.trim().split("\n")).toHaveLength(1);
    proc({ pid: 1020, uid: 1000, comm: "python3", argv: ["python3", "g.py"], rssKiB: 300 * 1024, cgroup: "/user.slice/user-1000.slice/session-42.scope", gpuGttKiB: 1 });
    put("/proc/1020/fdinfo/40", "pos:\t0\ndrm-driver:\tamdgpu\ndrm-client-id:\t10207\ndrm-memory-gtt:\t512 B\ndrm-memory-vram:\t0 KiB\n");
    const snap = collect();
    const p = snap.processes.find((x: any) => x.pid === 1020);
    expect(p.gpu.gtt_mib).toBe(0);
  });

  it("INFER-631: proves every run that the notifier's memory and environment stay closed", () => {
    put("/etc/passwd", readFileSync(join(root, "etc/passwd"), "utf8") + "m5-notify:x:990:990::/nonexistent:/usr/sbin/nologin\n");
    proc({ pid: 1, uid: 0, comm: "systemd", argv: ["/sbin/init"], rssKiB: 12000, cgroup: "/init.scope", sockets: [5001] });
    proc({ pid: 1400, uid: 990, comm: "python3", argv: ["/usr/bin/python3", "-I", "/usr/local/libexec/m5-observe/notify.py"], rssKiB: 20000, cgroup: "/system.slice/m5-observe-notify.service", sockets: [5002] });
    // Confined, and the kernel refused nothing it should have allowed: no isolation alert. The
    // fake tree has no mem/environ files, so the probes are inconclusive ("gone") and ok stays false.
    let snap = collect();
    expect(snap.isolation).toMatchObject({ profile: "m5-observe-collector (enforce)", confined: true, ok: false, opened: [], fd_denied: 0, skipped_targets: 0 });
    expect(snap.isolation.probes).toEqual([
      { pid: 1, user: "root", mem: "gone", environ: "gone", fd_list: true },
      { pid: 1400, user: "m5-notify", mem: "gone", environ: "gone", fd_list: true },
    ]);
    expect(snap.alerts.find((a: any) => a.key === "isolation")).toBeUndefined();
    // Sessions come from logind's state files (no D-Bus under the profile); the .ref FIFO is skipped.
    expect(snap.sessions).toEqual([{ id: "42", user: "magnus", remote_host: "100.64.1.2", service: "sshd", type: "tty", class: "user",
      tty: "pts/1", state: "active", since: "Sat 2025-12-13 08:00:00 UTC", leader: 290, scope: "session-42.scope" }]);
    // Unverified targets are never summarised as "blocked".
    expect(snap.summary_text).toContain("isolation: confined (m5-observe-collector (enforce)); memory/environ inconclusive: pid 1 mem=gone environ=gone, pid 1400 mem=gone environ=gone");
    // An openable mem file of the notifier (the boundary is gone) is a critical alert; the
    // collector only opens it and never reads it.
    put("/proc/1400/mem", "KEY-MATERIAL-NEVER-READ");
    snap = collect();
    expect(snap.isolation.opened).toEqual(["mem of pid 1400"]);
    expect(snap.alerts.find((a: any) => a.key === "isolation")).toMatchObject({ severity: "critical", kind: "observer", text: "collector isolation broken: opened mem of pid 1400" });
    expect(allOutput()).not.toContain("KEY-MATERIAL");
    rmSync(join(root, "proc/1400/mem"));
    // Not conclusively disproven (the probes are only "gone"): the raised alert stays, unverified.
    snap = collect();
    expect(snap.alerts.find((a: any) => a.key === "isolation")).toMatchObject({ severity: "critical", text: "collector isolation broken: opened mem of pid 1400 (unverified)" });
    // Only a refused probe of a notifier-account process may clear it (pid 1 alone is not proof).
    expect(JSON.parse(readFileSync(join(out, "alert-state.json"), "utf8")).isolation.proof).toBe("m5-notify");
    expect(readFileSync(join(out, "alerts.jsonl"), "utf8")).not.toContain('"cleared"');
    // An fd list whose links cannot be resolved is not a positive control.
    rmSync(join(root, "proc/1400/fd/3"));
    expect(collect().isolation.probes[1].fd_list).toBe(false);
    // Startup gate: not under the profile in enforce mode (complain, unconfined, no label) means
    // nothing is scanned or written; the stale snapshot is what the notifier then reports.
    const before = readFileSync(join(out, "snapshot.json"), "utf8");
    for (const lbl of ["m5-observe-collector (complain)", "unconfined", null, "m5-observe-collector//&other (enforce)",
      "m5-observe-collector//&unconfined (mixed)", "unconfined//&unconfined (enforce)", "m5-observe-collector-x (enforce)"]) {
      if (lbl === null) rmSync(join(root, "proc/self/attr/apparmor/current"));
      else put("/proc/self/attr/apparmor/current", lbl + "\n");
      const r = spawnSync("python3", ["-I", COLLECT, "--root", root, "--out", out, "--now", "1765657260"], { encoding: "utf8" });
      expect(r.status).toBe(3);
      expect(r.stdout).toContain("refusing to collect: not confined by m5-observe-collector in enforce mode");
      expect(readFileSync(join(out, "snapshot.json"), "utf8")).toBe(before);
    }
    // A stack with "unconfined" (how the M5's kernel and systemd report AppArmorProfile=) confines
    // exactly as the profile alone: accepted.
    for (const lbl of ["m5-observe-collector//&unconfined (enforce)", "unconfined//&m5-observe-collector (enforce)"]) {
      put("/proc/self/attr/apparmor/current", lbl + "\n");
      const r = spawnSync("python3", ["-I", COLLECT, "--root", root, "--out", out, "--now", "1765657260"], { encoding: "utf8" });
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(JSON.parse(readFileSync(join(out, "snapshot.json"), "utf8")).isolation).toMatchObject({ confined: true, profile: lbl });
    }
  });

  // Needs a non-root uid: root reads a mode-000 directory anyway.
  it.skipIf(process.getuid?.() === 0)("INFER-631: a partial fd scan keeps the listener's earlier sockets", () => {
    const tcp = readFileSync(join(root, "proc/net/tcp"), "utf8");
    put("/proc/net/tcp", tcp + tcpLine(4, "0A004064", 18099, 1000, 1005) + "\n");
    symlinkSync("socket:[1005]", join(root, "proc/400/fd/4"));
    let snap = collect();
    const key = snap.alerts.find((a: any) => a.kind === "exposed_listener" && a.key.endsWith(":400")).key;
    expect(snap.alerts.find((a: any) => a.key === key)).toMatchObject({ inodes: [1003, 1005] });
    // Full -> partial: the second socket can no longer be resolved and the scan is refused in part.
    rmSync(join(root, "proc/400/fd/4"));
    chmodSync(join(root, "proc/400/fdinfo/40"), 0);
    try {
      snap = collect();
      expect(snap.isolation.fd_denied_pids).toEqual([400]);
      // The partial scan makes the set incomplete: closure is judged by the endpoint from here.
      expect(snap.alerts.find((a: any) => a.key === key)).toMatchObject({ inodes_truncated: true });
      // The visible socket closes; the hidden one stays open: no false clear.
      rmSync(join(root, "proc/400/fd/3"));
      put("/proc/net/tcp", tcp.replace(/^.* 1003 1 .*$/m, "") + tcpLine(4, "0A004064", 18099, 1000, 1005) + "\n");
      snap = collect();
      expect(snap.alerts.find((a: any) => a.key === key)).toMatchObject({ severity: "critical", inodes_truncated: true });
      expect(readFileSync(join(out, "alerts.jsonl"), "utf8")).not.toContain('"cleared"');
    } finally {
      chmodSync(join(root, "proc/400/fdinfo/40"), 0o644);
    }
  });

  it("INFER-631: a capped fd scan is incomplete evidence: the listener alert stays until its socket closes", () => {
    // An existing alert survives a later capped scan that no longer sees its socket.
    let snap = collect();
    const key = snap.alerts.find((a: any) => a.kind === "exposed_listener" && a.key.endsWith(":400")).key;
    rmSync(join(root, "proc/400/fd/3"));  // the socket is past the cap: still in the table, not in the scan
    // Past MAX_FDS (16384) the scan stops; which fds it saw is arbitrary, so the set is incomplete.
    for (let i = 100; i < 100 + 16400; i++) symlinkSync("/dev/null", join(root, "proc/400/fd", String(i)));
    snap = collect();
    expect(snap.alerts.find((a: any) => a.key === key)).toMatchObject({ severity: "critical" });
    expect(readFileSync(join(out, "alerts.jsonl"), "utf8")).not.toContain('"cleared"');
    expect(snap.alerts.some((a: any) => a.key === "fd-scan-capped")).toBe(true);
    // Its socket closed (gone from the fully read table): cleared, capped scan or not.
    put("/proc/net/tcp", readFileSync(join(root, "proc/net/tcp"), "utf8").split("\n").filter((l) => !l.includes(" 1003 ")).join("\n"));
    expect(collect().alerts.find((a: any) => a.key === key)).toBeUndefined();
  });

  it("INFER-631: a process alert raised for listening survives consecutive socket-table gaps", () => {
    let snap = collect();
    const key = snap.alerts.find((a: any) => a.kind === "unsupervised_process" && a.key.includes(":300:")).key;
    expect(snap.alerts.find((a: any) => a.key === key)).toMatchObject({ listens: ["tcp"] });
    const tcp = readFileSync(join(root, "proc/net/tcp"), "utf8");
    rmSync(join(root, "proc/net/tcp"));
    snap = collect();  // still raised on its RSS; the listener is hidden but remembered
    expect(snap.alerts.find((a: any) => a.key === key)).toMatchObject({ listens: ["tcp"] });
    const status = readFileSync(join(root, "proc/300/status"), "utf8");
    put("/proc/300/status", status.replace(/VmRSS:\t\d+ kB/, "VmRSS:\t10240 kB"));
    snap = collect();  // RSS gone, table still unreadable: the listener part keeps the alert
    expect(snap.alerts.find((a: any) => a.key === key)).toMatchObject({ listens: ["tcp"] });
    expect(readFileSync(join(out, "alerts.jsonl"), "utf8")).not.toContain('"cleared"');
    // A readable table without the row: the listener is gone and the alert clears.
    put("/proc/net/tcp", tcp.split("\n").filter((l) => !l.includes(" 1002 ")).join("\n"));
    expect(collect().alerts.find((a: any) => a.key === key)).toBeUndefined();
  });

  it("INFER-631: a socket table cut at its read limit leaves the listener's inode set incomplete", () => {
    // 1 MiB of established (non-listening) lines after the listeners: the table is cut.
    const tcp = readFileSync(join(root, "proc/net/tcp"), "utf8");
    const filler = Array.from({ length: 8000 }, (_, i) => tcpLine(100 + i, "0100007F", 40000, 1000, 900000 + i).replace(" 0A ", " 01 ")).join("\n");
    put("/proc/net/tcp", tcp + filler + "\n");
    const snap = collect();
    const key = snap.alerts.find((a: any) => a.kind === "exposed_listener" && a.key.endsWith(":400")).key;
    expect(snap.alerts.find((a: any) => a.key === key)).toMatchObject({ inodes_truncated: true });
    // A complete fd scan with an unreadable table: the listener's row is unseen, which proves nothing.
    // The process alert that rests on the same listener stays too.
    const procKey = snap.alerts.find((a: any) => a.kind === "unsupervised_process" && a.key.includes(":400:")).key;
    rmSync(join(root, "proc/net/tcp"));
    const gap = collect();
    expect(gap.alerts.find((a: any) => a.key === key)).toMatchObject({ severity: "critical" });
    expect(gap.alerts.find((a: any) => a.key === procKey)).toBeDefined();
    expect(readFileSync(join(out, "alerts.jsonl"), "utf8")).not.toContain('"cleared"');
    // Readable again without the row: closed.
    put("/proc/net/tcp", tcp.split("\n").filter((l) => !l.includes(" 1003 ")).join("\n"));
    expect(collect().alerts.find((a: any) => a.key === key)).toBeUndefined();
  });

  it.skipIf(process.getuid?.() === 0)("INFER-631: a listener first seen in a partial scan is judged by its endpoint", () => {
    const tcp = readFileSync(join(root, "proc/net/tcp"), "utf8");
    put("/proc/net/tcp", tcp + tcpLine(4, "0A004064", 18099, 1000, 1005) + "\n");
    chmodSync(join(root, "proc/400/fdinfo/40"), 0);  // partial from the first run; socket 1005 not resolvable
    try {
      let snap = collect();
      const key = snap.alerts.find((a: any) => a.kind === "exposed_listener" && a.key.endsWith(":400")).key;
      expect(snap.alerts.find((a: any) => a.key === key)).toMatchObject({ inodes: [1003], inodes_truncated: true });
      rmSync(join(root, "proc/400/fd/3"));
      put("/proc/net/tcp", tcp.replace(/^.* 1003 1 .*$/m, "") + tcpLine(4, "0A004064", 18099, 1000, 1005) + "\n");
      expect(collect().alerts.find((a: any) => a.key === key)).toMatchObject({ severity: "critical" });
      expect(readFileSync(join(out, "alerts.jsonl"), "utf8")).not.toContain('"cleared"');
    } finally {
      chmodSync(join(root, "proc/400/fdinfo/40"), 0o644);
    }
  });

  it.skipIf(process.getuid?.() === 0)("INFER-631: a partial scan after an upgrade keeps judging the listener by its endpoint", () => {
    const tcp = readFileSync(join(root, "proc/net/tcp"), "utf8");
    put("/proc/net/tcp", tcp + tcpLine(4, "0A004064", 18099, 1000, 1005) + "\n");
    symlinkSync("socket:[1005]", join(root, "proc/400/fd/4"));
    let snap = collect();
    const key = snap.alerts.find((a: any) => a.kind === "exposed_listener" && a.key.endsWith(":400")).key;
    // A state written before inodes were kept.
    const st = JSON.parse(readFileSync(join(out, "alert-state.json"), "utf8"));
    delete st[key].inodes;
    writeFileSync(join(out, "alert-state.json"), JSON.stringify(st));
    rmSync(join(root, "proc/400/fd/4"));
    chmodSync(join(root, "proc/400/fdinfo/40"), 0);
    try {
      snap = collect();
      expect(snap.alerts.find((a: any) => a.key === key)).toMatchObject({ inodes_truncated: true });
      // The visible socket closes, the unknown one still listens: the endpoint keeps the alert.
      rmSync(join(root, "proc/400/fd/3"));
      put("/proc/net/tcp", tcp.replace(/^.* 1003 1 .*$/m, "") + tcpLine(4, "0A004064", 18099, 1000, 1005) + "\n");
      expect(collect().alerts.find((a: any) => a.key === key)).toMatchObject({ severity: "critical" });
      expect(readFileSync(join(out, "alerts.jsonl"), "utf8")).not.toContain('"cleared"');
    } finally {
      chmodSync(join(root, "proc/400/fdinfo/40"), 0o644);
    }
  });

  it.skipIf(process.getuid?.() === 0)("INFER-631: alerts of a process whose fd scan is refused stay, marked unverified", () => {
    let snap = collect();
    const key = snap.alerts.find((a: any) => a.kind === "exposed_listener" && a.key.endsWith(":400")).key;
    const gpuKey = snap.alerts.find((a: any) => a.kind === "unsupervised_process" && a.key.includes(":400:")).key;
    chmodSync(join(root, "proc/400/fd"), 0);
    try {
      snap = collect();
      expect(snap.isolation.fd_denied).toBe(1);
      expect(snap.isolation.fd_denied_pids).toEqual([400]);
      // The listener alert is carried forward; the process alert (still raised on its RSS) keeps
      // the critical severity its hidden GPU use gave it.
      for (const k of [key, gpuKey]) {
        const a = snap.alerts.find((x: any) => x.key === k);
        expect(a, k).toMatchObject({ severity: "critical" });
        expect(a.text).toMatch(/\(unverified: fd scan refused\)$/);
      }
      expect(readFileSync(join(out, "alerts.jsonl"), "utf8")).not.toContain('"cleared"');
      // A state from before INFER-631 (no severity, no listener start): taken from the last snapshot.
      const state = JSON.parse(readFileSync(join(out, "alert-state.json"), "utf8"));
      for (const k of Object.keys(state)) { delete state[k].severity; delete state[k].pid_start; }
      writeFileSync(join(out, "alert-state.json"), JSON.stringify(state));
      snap = collect();
      for (const k of [key, gpuKey]) expect(snap.alerts.find((x: any) => x.key === k), k).toMatchObject({ severity: "critical" });
      // A clock step shifts the wall-clock start but not the boot id and start ticks: still carried.
      put("/proc/stat", "cpu 1 2 3\nbtime 1765600300\n");
      snap = collect();
      expect(snap.alerts.find((x: any) => x.key === key)).toMatchObject({ severity: "critical" });
      // ...and the process alert keeps its key (no duplicate under a new wall-clock key).
      expect(snap.alerts.filter((x: any) => x.kind === "unsupervised_process" && x.key.includes(":400:")).map((x: any) => x.key)).toEqual([gpuKey]);
      put("/proc/stat", "cpu 1 2 3\nbtime 1765600000\n");
      // An unreadable socket table is no evidence of closure: the alert stays.
      const tcp = readFileSync(join(root, "proc/net/tcp"), "utf8");
      rmSync(join(root, "proc/net/tcp"));
      expect(collect().alerts.find((x: any) => x.key === key)).toMatchObject({ severity: "critical" });
      // A listener that closed (gone from a fully read table, which needs no fd access) clears.
      put("/proc/net/tcp", tcp.split("\n").filter((l) => !l.includes(":46B3 ")).join("\n"));
      expect(collect().alerts.find((x: any) => x.key === key)).toBeUndefined();
      put("/proc/net/tcp", tcp);
      // A reused pid (another start time) inherits nothing.
      put("/proc/400/stat", readFileSync(join(root, "proc/400/stat"), "utf8").replace(" 100000 ", " 200000 "));
      snap = collect();
      expect(snap.alerts.find((x: any) => x.key === key)).toBeUndefined();
      // The socket's inode is its identity: closed and reopened on the same endpoint while the fd
      // scan is refused, the old alert clears instead of staying on the endpoint alone.
      put("/proc/400/stat", readFileSync(join(root, "proc/400/stat"), "utf8").replace(" 200000 ", " 100000 "));
      chmodSync(join(root, "proc/400/fd"), 0o755);
      snap = collect();
      expect(snap.alerts.find((x: any) => x.key === key)).toMatchObject({ inodes: [1003] });
      chmodSync(join(root, "proc/400/fd"), 0);
      expect(collect().alerts.find((x: any) => x.key === key)).toMatchObject({ inodes: [1003] });
      // Several sockets behind one alert (SO_REUSEPORT): it stays while any of them remains.
      const st = JSON.parse(readFileSync(join(out, "alert-state.json"), "utf8"));
      st[key].inodes = [1003, 4243];
      writeFileSync(join(out, "alert-state.json"), JSON.stringify(st));
      put("/proc/net/tcp", tcp.replace(" 1003 1 ", " 4243 1 "));
      expect(collect().alerts.find((x: any) => x.key === key)).toMatchObject({ inodes: [4243] });
      // A cut inode list proves nothing about the sockets left out: closure falls back to the endpoint.
      st[key] = { ...st[key], inodes: [4243], inodes_truncated: true };
      writeFileSync(join(out, "alert-state.json"), JSON.stringify(st));
      put("/proc/net/tcp", tcp.replace(" 1003 1 ", " 4244 1 "));
      expect(collect().alerts.find((x: any) => x.key === key)).toMatchObject({ inodes_truncated: true });
      put("/proc/net/tcp", tcp.replace(" 1003 1 ", " 4242 1 "));
      const st2 = JSON.parse(readFileSync(join(out, "alert-state.json"), "utf8"));
      delete st2[key].inodes_truncated;
      st2[key].inodes = [4243];
      writeFileSync(join(out, "alert-state.json"), JSON.stringify(st2));
      expect(collect().alerts.find((x: any) => x.key === key)).toBeUndefined();
    } finally {
      chmodSync(join(root, "proc/400/fd"), 0o755);
    }
  });

  it.skipIf(process.getuid?.() === 0)("INFER-635: alternating fd-scan and socket-table gaps never clear unsupervised_process", () => {
    const tcpOrig = readFileSync(join(root, "proc/net/tcp"), "utf8");
    const statusOrig = readFileSync(join(root, "proc/300/status"), "utf8");
    const statusLowRss = statusOrig.replace(/VmRSS:\t\d+ kB/, "VmRSS:\t10240 kB");
    try {
      // Run 1: complete scan raises unsupervised_process for non-GPU pid 300 with listens=["tcp"] and high RSS.
      let snap = collect();
      const procKey = snap.alerts.find((a: any) => a.kind === "unsupervised_process" && a.key.includes(":300:")).key;
      const st1 = JSON.parse(readFileSync(join(out, "alert-state.json"), "utf8"));
      expect(st1[procKey].listens).toEqual(["tcp"]);

      // Direction A: fd gap (high RSS, tcp intact) -> table gap (low RSS, fd restored) -> alert must NOT clear.
      chmodSync(join(root, "proc/300/fd"), 0);
      snap = collect();
      const st2 = JSON.parse(readFileSync(join(out, "alert-state.json"), "utf8"));
      expect(st2[procKey].listens).toEqual(["tcp"]);
      expect(readFileSync(join(out, "alerts.jsonl"), "utf8")).not.toContain('"cleared"');

      chmodSync(join(root, "proc/300/fd"), 0o755);
      rmSync(join(root, "proc/net/tcp"));
      put("/proc/300/status", statusLowRss);
      snap = collect();
      const carriedA = snap.alerts.find((a: any) => a.key === procKey);
      expect(carriedA).toBeDefined();
      expect(carriedA.text).toMatch(/\(unverified: fd scan refused\)$/);
      expect(JSON.parse(readFileSync(join(out, "alert-state.json"), "utf8"))[procKey].listens).toEqual(["tcp"]);
      expect(readFileSync(join(out, "alerts.jsonl"), "utf8")).not.toContain('"cleared"');

      // Direction B: table gap (high RSS) -> fd gap (low RSS, tcp intact without listener) -> alert must NOT clear.
      put("/proc/300/status", statusOrig);
      snap = collect();
      expect(JSON.parse(readFileSync(join(out, "alert-state.json"), "utf8"))[procKey].listens).toEqual(["tcp"]);

      put("/proc/net/tcp", tcpOrig.split("\n").filter((l) => !l.includes(" 1002 ")).join("\n"));
      chmodSync(join(root, "proc/300/fd"), 0);
      put("/proc/300/status", statusLowRss);
      snap = collect();
      const carriedB = snap.alerts.find((a: any) => a.key === procKey);
      expect(carriedB).toBeDefined();
      expect(carriedB.text).toMatch(/\(unverified: fd scan refused\)$/);
      expect(JSON.parse(readFileSync(join(out, "alert-state.json"), "utf8"))[procKey].listens).toEqual(["tcp"]);
      expect(readFileSync(join(out, "alerts.jsonl"), "utf8")).not.toContain('"cleared"');

      // Complete run with listener gone and RSS below threshold: now clears cleanly.
      chmodSync(join(root, "proc/300/fd"), 0o755);
      snap = collect();
      expect(snap.alerts.find((a: any) => a.key === procKey)).toBeUndefined();
      expect(readFileSync(join(out, "alerts.jsonl"), "utf8")).toContain('"cleared"');
    } finally {
      chmodSync(join(root, "proc/300/fd"), 0o755);
      put("/proc/net/tcp", tcpOrig);
      put("/proc/300/status", statusOrig);
    }
  });

  // INFER-603: tuning after the first live run.
  const UM = "/user.slice/user-1000.slice/user@1000.service/app.slice/";
  const SHA1 = "c5e8f3cd89a67ec33774c6cccca7ce31bf09b16b";
  const SHA256 = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
  const secretsOf = (cases: string[][]): number[] => {
    cases.forEach((argv, i) => proc({ pid: 2000 + i, uid: 1000, comm: "python3", argv: ["python3", ...argv], rssKiB: 1000, cgroup: "/user.slice/user-1000.slice/session-42.scope" }));
    const byPid = Object.fromEntries(collect().processes.map((p: any) => [p.pid, p]));
    return cases.map((_, i) => byPid[2000 + i].argv_secrets);
  };

  it("INFER-603: a git SHA or sha256 on its own is an identifier, not a secret", () => {
    const cases = [
      ["install", SHA1], [SHA256], [`sha256:${SHA256}`], [`repo/app@sha256:${SHA256}`], [`--commit=${SHA1}`],
      [`/home/magnus/llama.cpp/releases/${SHA1}/bin/llama-server`], [`/srv/models/${SHA256}/x.gguf`],
      ["-namespace", "moby", "-id", SHA256, "-address", "/run/containerd/containerd.sock"],
      ["-c", SHA256, "-u", SHA256, "-b", `/c/${SHA256}/userdata`, "-p", `/c/${SHA256}/userdata/pidfile`, "-l", `k8s-file:/c/${SHA256}/userdata/ctr.log`],
      [`/system.slice/libpod-${SHA256}.scope`], [`unix:///run/containerd/s/${SHA256}`],
      ["-c", `git checkout --detach ${SHA1} && sudo bash /root/i.sh install '${SHA1}' /x`],
      ["-H", "fd://", "--containerd=/run/containerd/containerd.sock"],
    ];
    expect(secretsOf(cases)).toEqual(cases.map(() => 0));
  });

  it("INFER-603: a hex key in a credential position, or any other length or shape, still counts", () => {
    const B64 = Buffer.from("m5-observe fixture 0123456789 ab").toString("base64"); // padded: ends in "="
    expect(B64.endsWith("=")).toBe(true);
    const cases = [
      [`-uadmin:${B64}`], ["-c", `mysql -p${B64} db`], ["-c", `run -p${B64} ${SHA1}`],
      ["--api-key", SHA256], ["--gateway-token", SHA256], [`--gateway-token=${SHA256}`], [`GW_KEY=${SHA256}`],
      [`x-api-key: ${SHA256}`], ["-H", `x-id: ${SHA256}`], [`Bearer ${SHA256}`], [`https://hooks.example.org/${SHA256}`],
      [`https://example.org/?key=${SHA1}`], ["-a", SHA256], ["-a", `prefix:${SHA256}`], ["-u", `user:${SHA256}`], [`--user=user:${SHA256}`], ["--proxy-user", `user:${SHA256}`], [`-uuser:${SHA1}`], ["-U", `user:${SHA1}`], [`-p${SHA256}`],
      [SHA256.slice(0, 32)], [SHA256 + "ab"], [SHA256.toUpperCase()], [`dop_v1_${SHA256}`], [`v1.${SHA1}`],
      [`${SHA1}:${SECRET}`],
      [`-p=${SHA256}`], ["--passphrase", SHA256], ["--requirepass", SHA256], ["AUTH", SHA256], ["--unknown", SHA256],
      ["-c", `curl -s -H "X-Session: ${SHA256}" localhost:8080/v1`], ["-c", `redis-cli -a \\\n ${SHA256}`], ["--set", `session: ${SHA256}`],
      [`NAME=${SHA256}`], [`name:${SHA256}`], ["-c", `docker login -p ${SHA256} example.org`], ["-c", `echo ${SECRET} ${SHA1}`],
      ["-H", "tcp://user:pw@example.org"],
    ];
    expect(secretsOf(cases)).toEqual(cases.map(() => 1));
    // Published names keep the strict rule.
    proc({ pid: 2100, uid: 1000, comm: "node", argv: ["node", `${SHA256}.js`], rssKiB: 1000, cgroup: `${UM}libpod-${SHA256}.scope` });
    collect();
    expect(allOutput()).not.toContain(SHA256);
  });

  describe("INFER-603: approved localhost listeners", () => {
    const shipped = JSON.parse(readFileSync(resolve("deploy/m5-observe/policy.json"), "utf8"));
    const alertsFor = (o: { unit?: string; cgroup?: string; uid?: number; port?: number; addr?: string }): any[] => {
      put("/etc/m5-observe/policy.json", JSON.stringify(shipped));
      proc({ pid: 2200, uid: o.uid ?? 1000, comm: "node", argv: ["node", "cli.js"], rssKiB: 90 * 1024, cgroup: o.cgroup ?? `${UM}${o.unit ?? "ticket-gateway.service"}`, sockets: [2201] });
      put("/proc/net/tcp", ["  sl  header", tcpLine(0, o.addr ?? "0100007F", o.port ?? 8131, 1000, 2201)].join("\n") + "\n");
      return collect().alerts.filter((a: any) => String(a.text).includes("pid 2200") && a.kind !== "secret_in_argv");
    };
    it("does not alert for the approved user, unit and port", () => {
      expect(alertsFor({})).toEqual([]);
    });
    it.each([
      ["a new port", { port: 8132 }],
      ["a new unit", { unit: "other.service" }],
      ["another account", { uid: 1003 }],
      ["the same unit name nested elsewhere", { cgroup: "/user.slice/user-1000.slice/session-42.scope/ticket-gateway.service" }],
      ["a login session", { cgroup: "/user.slice/user-1000.slice/session-42.scope" }],
    ])("alerts for %s", (_name, o) => {
      const a = alertsFor(o);
      expect(a).toHaveLength(1);
      expect(a[0]).toMatchObject({ kind: "unsupervised_process", severity: "warning" });
    });
    it("keeps the critical alert when an approved port is exposed beyond loopback", () => {
      expect(alertsFor({ addr: "0A004064" }).map((a: any) => a.kind).sort()).toEqual(["exposed_listener", "unsupervised_process"]);
    });
    it("names only the new listener of a process that also has an approved one", () => {
      alertsFor({});
      symlinkSync("socket:[2202]", join(root, "proc/2200/fd/9"));
      put("/proc/net/tcp", ["  sl  header", tcpLine(0, "0100007F", 8131, 1000, 2201), tcpLine(1, "0100007F", 9999, 1000, 2202)].join("\n") + "\n");
      const a = collect().alerts.find((x: any) => String(x.text).includes("pid 2200"));
      expect(a.text).toContain("127.0.0.1:9999");
      expect(a.text).not.toContain("8131");
    });
  });

  it("INFER-603: a budgeted unit is judged on its total RSS, with the critical model threshold intact", () => {
    const cgroup = "/system.slice/embed.service";
    const policy = (rss_mib: number) => put("/etc/m5-observe/policy.json", JSON.stringify({ unit_rss_budgets: [{ unit: "embed.service", rss_mib }] }));
    const run = () => collect().alerts.filter((a: any) => /embed\.service/.test(a.text));
    proc({ pid: 2300, uid: 994, comm: "llama-server", argv: ["llama-server"], rssKiB: 1100 * 1024, cgroup });
    proc({ pid: 2301, uid: 994, comm: "helper", argv: ["helper"], rssKiB: 300 * 1024, cgroup: `${cgroup}/child` });
    policy(1536);
    expect(run()).toEqual([]);
    policy(1200);
    expect(run()).toMatchObject([{ key: "unit-rss:embed.service", kind: "unit_rss_budget", severity: "warning" }]);
    expect(run()[0].text).toContain("rss 1400.0 MiB in 2 process(es), over its budget of 1200 MiB");
    // Compared in KiB: 20 KiB over the budget is over it.
    proc({ pid: 2301, uid: 994, comm: "helper", argv: ["helper"], rssKiB: 100 * 1024 + 20, cgroup: `${cgroup}/child` });
    expect(run()).toHaveLength(1);
    // A user-manager unit of the same name has no budget.
    proc({ pid: 2300, uid: 1000, comm: "llama-server", argv: ["llama-server"], rssKiB: 1100 * 1024, cgroup: `${UM}embed.service` });
    policy(1536);
    expect(run()).toMatchObject([{ kind: "unsupervised_process" }]);
    // A template instance sits in a slice of its own.
    proc({ pid: 2302, uid: 994, comm: "worker", argv: ["worker"], rssKiB: 200 * 1024, cgroup: "/system.slice/system-worker.slice/worker@one.service" });
    put("/etc/m5-observe/policy.json", JSON.stringify({ unit_rss_budgets: [{ unit: "worker@one.service", rss_mib: 100 }] }));
    expect(collect().alerts.map((a: any) => a.key)).toContain("unit-rss:worker@one.service");
    // A budget cannot silence a model server at the critical threshold.
    proc({ pid: 2300, uid: 994, comm: "llama-server", argv: ["llama-server"], rssKiB: 5000 * 1024, cgroup });
    policy(65536);
    expect(run()).toMatchObject([{ kind: "unsupervised_process", severity: "critical" }]);
  });

  it.each([
    ["approved_listeners", [{ user: "magnus", unit: "*.service", ports: [1] }]],
    ["approved_listeners", [{ user: "magnus", unit: "a.service", ports: [] }]],
    ["approved_listeners", [{ user: "magnus", unit: "a.service", ports: [70000] }]],
    ["approved_listeners", [{ user: "magnus", unit: "a.service", ports: [1], note: "x" }]],
    ["approved_listeners", {}],
    ["approved_listeners", [{ user: "magnus", unit: `app-${SHA256}.service`, ports: [1] }]],
    ["unit_rss_budgets", [{ unit: `app-${SHA256}.service`, rss_mib: 100 }]],
    ["unit_rss_budgets", [{ unit: "a.service", rss_mib: true }]],
    ["unit_rss_budgets", [{ unit: "a.service", rss_mib: 100 }, { unit: "a.service", rss_mib: 200 }]],
    ["approved_tailscale_serve_ports", [0]],
    ["approved_tailscale_serve_ports", [8446, 8446]],
    ["approved_tailscale_serve_ports", ["8446"]],
    ["approved_tailscale_serve_ports", [true]],
  ])("INFER-603: an invalid %s entry voids the list and is reported: %j", (key, value) => {
    put("/etc/m5-observe/policy.json", JSON.stringify({ [key]: value }));
    const snap = collect();
    expect(snap.policy[key]).toEqual([]);
    expect(allOutput()).not.toContain(SHA256);
    expect(snap.alerts.find((a: any) => a.key === "policy-error").text).toContain(key);
  });

  describe("INFER-630 step 3: tailscale serve/funnel alerts from host-guard state", () => {
    const statePath = "/run/m5-host-guard/tailscale-serve.json";
    const nowEpoch = () => 1765657200;
    const writeState = (doc: unknown) => put(statePath, JSON.stringify(doc));
    const tsAlerts = (snap: any) =>
      snap.alerts.filter((a: any) => a.kind === "tailscale_serve" || a.key === "tailscale-serve-incomplete");

    it("does not alert for approved serve ports (shipped policy approves 8446)", () => {
      const shipped = JSON.parse(readFileSync(resolve("deploy/m5-observe/policy.json"), "utf8"));
      put("/etc/m5-observe/policy.json", JSON.stringify(shipped));
      writeState({
        schema: "m5-host-guard-tailscale-serve/v1",
        generated_at: nowEpoch(),
        status: "ok",
        ports: [{ port: 8446, modes: ["https"] }],
      });
      const snap = collect();
      expect(tsAlerts(snap)).toEqual([]);
      expect(snap.tailscale_serve).toMatchObject({ status: "ok", ports: [{ port: 8446, modes: ["https"] }] });
    });

    it("raises critical alerts for unapproved serve ports and any funnel port", () => {
      put("/etc/m5-observe/policy.json", JSON.stringify({ approved_tailscale_serve_ports: [8446] }));
      writeState({
        schema: "m5-host-guard-tailscale-serve/v1",
        generated_at: nowEpoch(),
        status: "ok",
        ports: [
          { port: 443, modes: ["https"] },
          { port: 8446, modes: ["funnel", "https"] },
        ],
      });
      const snap = collect();
      expect(tsAlerts(snap).map((a: any) => ({ key: a.key, severity: a.severity, kind: a.kind }))).toEqual([
        { key: "tailscale-serve:443", severity: "critical", kind: "tailscale_serve" },
        { key: "tailscale-funnel:8446", severity: "critical", kind: "tailscale_serve" },
      ]);
      expect(snap.summary_text).toContain("443(https), 8446(funnel,https)");
    });

    it("keeps active critical serve/funnel alerts unverified on stale, malformed, error, symlink, or vanished state (INFER-635)", () => {
      put("/etc/m5-observe/policy.json", JSON.stringify({ approved_tailscale_serve_ports: [8446] }));
      writeState({
        schema: "m5-host-guard-tailscale-serve/v1",
        generated_at: nowEpoch(),
        status: "ok",
        ports: [
          { port: 443, modes: ["https"] },
          { port: 9443, modes: ["funnel"] },
        ],
      });
      expect(tsAlerts(collect()).map((a: any) => a.key).sort()).toEqual(["tailscale-funnel:9443", "tailscale-serve:443", "tailscale-serve:9443"]);

      // Stale (>600s)
      writeState({
        schema: "m5-host-guard-tailscale-serve/v1",
        generated_at: nowEpoch() - 700,
        status: "ok",
        ports: [],
      });
      let snap = collect();
      expect(snap.alerts.find((a: any) => a.key === "tailscale-serve-incomplete")).toMatchObject({ severity: "warning" });
      expect(snap.alerts.find((a: any) => a.key === "tailscale-serve:443")).toMatchObject({ severity: "critical" });
      expect(snap.alerts.find((a: any) => a.key === "tailscale-serve:443").text).toContain("(unverified)");
      expect(snap.alerts.find((a: any) => a.key === "tailscale-funnel:9443")).toMatchObject({ severity: "critical" });

      // status=error
      writeState({ schema: "m5-host-guard-tailscale-serve/v1", generated_at: nowEpoch(), status: "error", ports: [] });
      snap = collect();
      expect(snap.alerts.find((a: any) => a.key === "tailscale-serve-incomplete")).toMatchObject({ severity: "warning" });
      expect(snap.alerts.find((a: any) => a.key === "tailscale-serve:443")).toMatchObject({ severity: "critical" });

      // Invalid JSON
      put(statePath, "not-json");
      snap = collect();
      expect(snap.alerts.find((a: any) => a.key === "tailscale-serve-incomplete")).toMatchObject({ severity: "warning" });
      expect(snap.alerts.find((a: any) => a.key === "tailscale-serve:443")).toMatchObject({ severity: "critical" });

      // Symlink refused by O_NOFOLLOW
      const target = join(root, "fake-serve.json");
      writeFileSync(target, JSON.stringify({ schema: "m5-host-guard-tailscale-serve/v1", generated_at: nowEpoch(), status: "ok", ports: [] }));
      rmSync(join(root, statePath.slice(1)));
      symlinkSync(target, join(root, statePath.slice(1)));
      snap = collect();
      expect(snap.alerts.find((a: any) => a.key === "tailscale-serve-incomplete")).toMatchObject({ severity: "warning" });
      expect(snap.alerts.find((a: any) => a.key === "tailscale-serve:443")).toMatchObject({ severity: "critical" });

      // status=absent does not clear active alerts (tailscaled may still be serving)
      writeState({ schema: "m5-host-guard-tailscale-serve/v1", generated_at: nowEpoch(), status: "absent", ports: [] });
      snap = collect();
      expect(snap.alerts.find((a: any) => a.key === "tailscale-serve-incomplete")).toMatchObject({ severity: "warning" });
      expect(snap.alerts.find((a: any) => a.key === "tailscale-serve:443")).toMatchObject({ severity: "critical" });

      // Vanished file after active alert
      rmSync(join(root, statePath.slice(1)));
      snap = collect();
      expect(snap.alerts.find((a: any) => a.key === "tailscale-serve-incomplete")).toMatchObject({ severity: "warning" });
      expect(snap.alerts.find((a: any) => a.key === "tailscale-serve:443")).toMatchObject({ severity: "critical" });

      // Fresh clean status=ok clears both alerts
      writeState({ schema: "m5-host-guard-tailscale-serve/v1", generated_at: nowEpoch(), status: "ok", ports: [] });
      expect(tsAlerts(collect())).toEqual([]);
    });

    it("warns when state file is missing or tailscale is absent while approved_tailscale_serve_ports is configured (INFER-630)", () => {
      put("/etc/m5-observe/policy.json", JSON.stringify({ approved_tailscale_serve_ports: [8446] }));
      expect(collect().alerts.find((a: any) => a.key === "tailscale-serve-incomplete")).toMatchObject({ severity: "warning" });
      writeState({ schema: "m5-host-guard-tailscale-serve/v1", generated_at: nowEpoch(), status: "absent", ports: [] });
      expect(collect().alerts.find((a: any) => a.key === "tailscale-serve-incomplete")).toMatchObject({ severity: "warning" });
    });

    it("fails closed on invalid approved_tailscale_serve_ports (alerts on 8446)", () => {
      put("/etc/m5-observe/policy.json", JSON.stringify({ approved_tailscale_serve_ports: ["bad"] }));
      writeState({
        schema: "m5-host-guard-tailscale-serve/v1",
        generated_at: nowEpoch(),
        status: "ok",
        ports: [{ port: 8446, modes: ["https"] }],
      });
      const snap = collect();
      expect(snap.alerts.find((a: any) => a.key === "policy-error").text).toContain("approved_tailscale_serve_ports");
      expect(snap.alerts.find((a: any) => a.key === "tailscale-serve:8446")).toMatchObject({ severity: "critical" });
    });
  });

  describe("INFER-681: overdue restarts from m5-restart-guard", () => {
    const now = 1765657200;
    const day = 86400;
    const state = (over: Record<string, unknown> = {}) => put("/run/m5-restart-guard/state.json", JSON.stringify({
      schema: "m5-restart-guard/v1", generated_at: now, busy: [], deferred: [], reboot_required_since: null, started_at: now, scan_at: now, limit_s: 7 * day, ...over,
    }));
    const found = (snap: any) => snap.alerts.filter((a: any) => a.key.startsWith("restart-")).map((a: any) => `${a.severity} ${a.key}`);

    it("says nothing where the guard is not installed, and warns when an installed guard is silent", () => {
      expect(found(collect())).toEqual([]);
      put("/etc/systemd/system/m5-restart-guard.timer", "");
      expect(found(collect())).toEqual(["warning restart-guard"]);
    });

    it("shows what waits and why, and warns only past the limit", () => {
      state({ busy: ["model-hold"], deferred: [{ unit: "home-gateway.service", since: now - 7 * day }], reboot_required_since: now - day });
      let snap = collect();
      expect(found(snap)).toEqual([]);
      expect(snap.summary_text).toContain("waiting for a planned restart: home-gateway.service (7.0 d), reboot of the M5 (1.0 d); held back by model-hold");
      state({ deferred: [{ unit: "home-gateway.service", since: now - 7 * day - 1 }], reboot_required_since: now - 8 * day });
      snap = collect();
      expect(found(snap).sort()).toEqual(["warning restart-overdue:home-gateway.service", "warning restart-overdue:host"]);
    });

    it("does not warn about a first scan that failed until a day has passed", () => {
      state({ scan_at: null, started_at: now - day });
      expect(found(collect())).toEqual([]);
    });

    it.each([
      { generated_at: now - 601 }, { schema: "x" }, { deferred: [{ unit: 1, since: now }] }, { busy: "no" }, { limit_s: 0 },
      { reboot_required_since: "x" }, { started_at: null },
      { scan_at: null, started_at: now - day - 1 }, { scan_at: now - day - 1 },
    ])("warns when the state cannot be trusted: %j", (over) => {
      state(over);
      expect(found(collect())).toEqual(["warning restart-guard"]);
    });
  });
});
