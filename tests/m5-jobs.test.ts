import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";

// Behavioural tests of the M5 heavy-job queue (INFER-604): deploy/m5-jobs/m5-jobd.py with a fake
// host tree (--root), stub systemd tools and the real client deploy/m5-jobs/m5-job.
const JOBD = resolve("deploy/m5-jobs/m5-jobd.py");
const CLIENT = resolve("deploy/m5-jobs/m5-job");
const EXEC = resolve("deploy/m5-jobs/m5job-exec.py");
const GIB = 1024 ** 3;
const ME = process.getuid!();
const OTHER_UID = 4242;

let dir: string;
let root: string; // fake host
let daemon: ChildProcess | null = null;
let daemonOut = "";

function put(path: string, text: string, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  if (mode !== undefined) chmodSync(path, mode);
}

function hostMem(availGiB: number, anonGiB = 0, sliceMaxGiB = 40): void {
  put(join(root, "proc/meminfo"), `MemTotal: ${124 * 1024 * 1024} kB\nMemAvailable: ${availGiB * 1024 * 1024} kB\nCmaFree: 0 kB\n`);
  put(join(root, "sys/fs/cgroup/m5jobs.slice/memory.max"), `${sliceMaxGiB * GIB}\n`);
  put(join(root, "sys/fs/cgroup/m5jobs.slice/memory.stat"), `anon ${anonGiB * GIB}\nfile 0\nshmem 0\n`);
  put(join(root, "sys/fs/cgroup/m5jobs.slice/cgroup.events"), `populated ${anonGiB > 0 ? 1 : 0}\nfrozen 0\n`);
}

function stubs(): void {
  const units = join(dir, "units");
  mkdirSync(units, { recursive: true });
  const cg = join(root, "sys/fs/cgroup");
  put(join(dir, "bin/systemd-run"), `#!/bin/bash
unit=""; slice=""
for a in "$@"; do case $a in --unit=*) unit=\${a#--unit=};; --slice=*) slice=\${a#--slice=};; esac; done
[ -f '${dir}/fail-run' ] && exit 1
cp '${dir}/state/state.json' '${dir}/state-at-run.json'; cp '${dir}/run/public/ledger.json' '${dir}/ledger-at-run.json'
inv=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \\n')
printf 'LoadState=loaded\\nActiveState=active\\nSubState=running\\nResult=success\\nInvocationID=%s\\nExecMainStatus=0\\n' "$inv" > '${units}'/"$unit"
mkdir -p '${cg}/m5jobs.slice'/"$slice"/"$unit"
echo 'populated 1' > '${cg}/m5jobs.slice'/"$slice"/"$unit"/cgroup.events
# Log last, so a test that sees the start also sees the unit and its cgroup.
{ for a in "$@"; do printf '%s\\n' "$a"; done; echo '--END--'; } >> '${dir}/systemd-run.log'
`, 0o755);
  put(join(dir, "bin/systemctl"), `#!/bin/bash
unit="\${@: -1}"
case $1 in
  --version) if [ -f '${dir}/systemd-version' ]; then cat '${dir}/systemd-version'; else echo "systemd 259 (259.1)"; fi; exit 0 ;;
  show) if [ -f '${units}'/"$unit" ]; then cat '${units}'/"$unit"; else printf 'LoadState=not-found\\nActiveState=inactive\\nResult=success\\nInvocationID=\\n'; fi ;;
  # Like PID 1: a stopped transient unit that did not fail is unloaded at once (CollectMode=inactive).
  stop) [ -f '${units}'/"$unit" ] && ! grep -q '^ActiveState=failed' '${units}'/"$unit" && rm -f '${units}'/"$unit"
        for d in $(find '${cg}' -type d -name "$unit"); do rm -rf "$d"; done ;;  # PID 1 removes the empty cgroup
  reset-failed) cp '${dir}/state/state.json' '${dir}/state-at-reset.json'; rm -f '${units}'/"$unit" ;;
esac
echo "$*" >> '${dir}/systemctl.log'
`, 0o755);
  put(join(dir, "bin/setfacl"), `#!/bin/bash\necho "$*" >> '${dir}/setfacl.log'\n`, 0o755);
  put(join(dir, "bin/journalctl"), `#!/bin/bash\necho "$*" >> '${dir}/journalctl.log'\nif [ -f '${dir}/big-log' ]; then head -c 50000000 /dev/zero | tr '\\0' '\\377'; exit 0; fi\nif [ -f '${dir}/esc-log' ]; then for i in $(seq 1 1200); do printf '\\033[32m\\303\\245\\303\\244\\303\\266 "rad" %s\\033[0m\\n' "$i"; done; exit 0; fi\nprintf 'hello from the job\\nsecond line\\n'\n`, 0o755);
}

function unitState(unit: string, active: string, result = "success"): void {
  const f = join(dir, "units", unit);
  const text = readFileSync(f, "utf8").replace(/^ActiveState=.*$/m, `ActiveState=${active}`).replace(/^Result=.*$/m, `Result=${result}`);
  writeFileSync(f, text);
}

/** The main process exited cleanly; with RemainAfterExit=yes the unit stays active/exited. */
function unitExited(unit: string): void {
  const f = join(dir, "units", unit);
  writeFileSync(f, readFileSync(f, "utf8").replace(/^SubState=.*$/m, "SubState=exited"));
}

function cgEvents(rel: string, populated: 0 | 1): void {
  put(join(root, "sys/fs/cgroup", rel, "cgroup.events"), `populated ${populated}\nfrozen 0\n`);
}

function trustedTree(): void {
  // Every directory 0755 and owned by the test user (the trusted uid in these tests).
  for (const d of ["var", "var/lib", "var/lib/m5-jobs", "var/lib/m5-jobs/work", "usr", "usr/local", "usr/local/lib",
    "usr/local/lib/m5-jobs", "usr/local/lib/m5-jobs/bin"]) {
    mkdirSync(join(root, d), { recursive: true });
    chmodSync(join(root, d), 0o755);
  }
  mkdirSync(join(root, "var/lib/m5-jobs/work/t"));
  chmodSync(join(root, "var/lib/m5-jobs/work/t"), 0o750);
  put(join(root, "usr/local/lib/m5-jobs/bin/run"), "#!/bin/sh\necho run\n", 0o755);
  put(join(root, "usr/local/lib/m5-jobs/bin/rogue"), "#!/bin/sh\n", 0o777);
  chmodSync(join(root, "usr/local/lib/m5-jobs/bin/rogue"), 0o777);
}

function policy(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: "m5-jobs-policy/v1",
    jobs_max_gib: 40,
    floor_gib: 20,
    global_slots: 1,
    max_queued_per_project: 3,
    readers: [],
    window_clients: [],
    projects: {
      t: { account: "tester", max_mem_gib: 32, max_runtime_hours: 2,
        commands: { run: { exe: "/usr/local/lib/m5-jobs/bin/run" }, rogue: { exe: "/usr/local/lib/m5-jobs/bin/rogue" } } },
    },
    leases: { krrender: { unit: "krutrok-render-dispatch.service", max_mem_gib: 16, max_runtime_hours: 1 } },
    ...extra,
  };
}

async function startDaemon(pol: Record<string, unknown>, opts: { privileged?: number; testerUid?: number; bootId?: string; map?: string[] } = {}): Promise<void> {
  put(join(dir, "policy.json"), JSON.stringify(pol));
  put(join(root, "proc/sys/kernel/random/boot_id"), `${opts.bootId ?? "boot-1"}\n`);
  daemonOut = "";
  // Under the unit's UMask=0077, like production.
  daemon = spawn("/bin/sh", ["-c", 'umask 077; exec "$@"', "sh", "python3", "-I", JOBD, "--policy", join(dir, "policy.json"), "--state-dir", join(dir, "state"),
    "--run-dir", join(dir, "run"), "--gateway-leases", join(dir, "gw-leases.json"), "--tick", "0.1",
    "--root", root, "--systemd-run", join(dir, "bin/systemd-run"), "--systemctl", join(dir, "bin/systemctl"),
    "--setfacl", join(dir, "bin/setfacl"), "--journalctl", join(dir, "bin/journalctl"),
    "--privileged-uid", String(opts.privileged ?? OTHER_UID), "--trusted-uid", String(ME),
    "--account-map", `tester=${opts.testerUid ?? ME}`, ...(opts.map ?? []).flatMap((m) => ["--account-map", m])], { stdio: ["ignore", "pipe", "pipe"] });
  daemon.stdout!.on("data", (d) => { daemonOut += d.toString(); });
  daemon.stderr!.on("data", (d) => { daemonOut += d.toString(); });
  // The ledger is written after the socket listens.
  const ready = () => daemonOut.includes("m5-jobd: ready");
  for (let i = 0; i < 100 && !ready(); i++) await sleep(50);
  if (!ready()) throw new Error("daemon did not start: " + daemonOut);
}

async function stopDaemon(): Promise<void> {
  if (!daemon) return;
  const d = daemon;
  daemon = null;
  if (d.exitCode !== null || d.signalCode !== null) return;
  const done = new Promise((r) => d.once("exit", r));
  d.kill("SIGTERM");
  await done;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function cli(...args: string[]): { code: number; out: any; text: string } {
  const r = spawnSync("python3", ["-I", CLIENT, ...args], {
    env: { PATH: process.env.PATH, M5_JOBS_TEST: "1", M5_JOBS_SOCKET_TEST: join(dir, "run/sock/jobd.sock") },
    encoding: "utf8",
  });
  let out: any = null;
  try { out = JSON.parse(r.stdout); } catch { /* human output */ }
  return { code: r.status ?? -1, out, text: r.stdout + r.stderr };
}

function ledger(): any {
  return JSON.parse(readFileSync(join(dir, "run/public/ledger.json"), "utf8"));
}

async function until(pred: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 80; i++) {
    if (pred()) return;
    await sleep(50);
  }
  throw new Error("timed out waiting for " + what + "\n" + daemonOut);
}

function runLog(): string[][] {
  if (!existsSync(join(dir, "systemd-run.log"))) return [];
  return readFileSync(join(dir, "systemd-run.log"), "utf8").split("--END--\n").filter(Boolean).map((b) => b.trimEnd().split("\n"));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "m5-jobs-"));
  root = join(dir, "root");
  mkdirSync(root);
  stubs();
  trustedTree();
  hostMem(100);
});

afterEach(async () => {
  await stopDaemon();
  rmSync(dir, { recursive: true, force: true });
});

describe("m5-jobd policy", () => {
  function check(pol: unknown): { code: number; text: string } {
    put(join(dir, "p.json"), JSON.stringify(pol));
    const r = spawnSync("python3", ["-I", JOBD, "--policy", join(dir, "p.json"), "--check-policy"], { encoding: "utf8" });
    return { code: r.status ?? -1, text: r.stdout + r.stderr };
  }

  it("accepts the shipped policy", () => {
    const policyPath = resolve("deploy/m5-jobs/policy.json");
    const r = spawnSync("python3", ["-I", JOBD, "--policy", policyPath, "--check-policy"], { encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("jobs_max 40 GiB, 1 slot(s)");
    const shipped = JSON.parse(readFileSync(policyPath, "utf8"));
    expect(shipped.projects.mariefred).toEqual({
      account: "claude-mariefred",
      class: "project",
      max_mem_gib: 24,
      max_runtime_hours: 12,
      shm_mib: 2048,
      workdir: "/var/lib/m5-jobs/work/mariefred",
      commands: {
        pilot: { exe: "/usr/local/lib/m5-jobs/bin/mariefred-pilot" },
      },
    });
  });

  it.each([
    ["unknown key", { ...policy(), surprise: 1 }],
    ["root account", policy({ projects: { t: { account: "root", max_mem_gib: 8, max_runtime_hours: 1, commands: { run: { exe: "/x" } } } } })],
    ["workdir outside the root-owned tree", policy({ projects: { t: { account: "a", max_mem_gib: 8, max_runtime_hours: 1, workdir: "/home/a/w", commands: { run: { exe: "/x" } } } } })],
    ["project limit above the ceiling", policy({ projects: { t: { account: "a", max_mem_gib: 64, max_runtime_hours: 1, commands: { run: { exe: "/x" } } } } })],
    ["two projects on one account", policy({ projects: {
      a: { account: "a", max_mem_gib: 8, max_runtime_hours: 1, commands: { run: { exe: "/x" } } },
      b: { account: "a", max_mem_gib: 8, max_runtime_hours: 1, commands: { run: { exe: "/x" } } } } })],
    ["relative executable", policy({ projects: { t: { account: "a", max_mem_gib: 8, max_runtime_hours: 1, commands: { run: { exe: "bin/x" } } } } })],
  ])("rejects %s", (_name, pol) => {
    expect(check(pol).code).toBe(2);
  });
});

describe("m5-jobd ordering and fit (pure decision)", () => {
  const now = 1_000_000;
  const job = (id: string, project: string, seq: number, enq: number, cls = "project", mem = 8) =>
    ({ id, project, class: cls, seq, enqueued_at: enq, mem_bytes: mem * GIB, state: "queued" });
  const fits = { available: 100 * GIB, cma_free: 0, slice_max: 40 * GIB, slice_anon_shmem: 0, slice_populated: false, gateway_lease_bytes: 0, gateway_unknown: false, host_guard_lift: false };
  const pol = policy({
    owner_aging_hours: 6,
    projects: {
      a: { account: "a", max_mem_gib: 32, max_runtime_hours: 2, commands: { run: { exe: "/x" } } },
      b: { account: "b", max_mem_gib: 32, max_runtime_hours: 2, commands: { run: { exe: "/x" } } },
      o: { account: "o", class: "owner", max_mem_gib: 40, max_runtime_hours: 2, commands: { run: { exe: "/x" } } },
    },
  });

  function decide(state: Record<string, unknown>, memory = fits): { candidate: string | null; blocked: string | null } {
    put(join(dir, "d.json"), JSON.stringify({ policy: pol, state, memory, now }));
    const r = spawnSync("python3", ["-I", JOBD, "--decide", join(dir, "d.json")], { encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    return JSON.parse(r.stdout);
  }

  it("no job starts while m5-host-guard has the login caps lifted, or when that is unclear (INFER-604)", () => {
    const st = { jobs: [job("p1", "a", 1, now - 30)] };
    expect(decide(st, { ...fits, host_guard_lift: true } as typeof fits).blocked).toBe("host_guard_lift");
    expect(decide(st, { ...fits, host_guard_lift: null } as unknown as typeof fits).blocked).toBe("host_guard_lift");
    expect(decide(st).blocked).toBeNull();
  });

  it("owner goes ahead of a project job that has waited less than 6 h", () => {
    expect(decide({ jobs: [job("p1", "a", 1, now - 3600), job("o1", "o", 2, now, "owner")] }).candidate).toBe("o1");
  });

  it("a project job that waited more than 6 h goes ahead of a newer owner job", () => {
    expect(decide({ jobs: [job("p1", "a", 1, now - 7 * 3600), job("o1", "o", 2, now, "owner")] }).candidate).toBe("p1");
  });

  it("round-robins between projects instead of draining one project's queue", () => {
    const st = { jobs: [job("a1", "a", 1, now - 30), job("a2", "a", 2, now - 20), job("b1", "b", 3, now - 10)], last_start_seq: { a: 9 } };
    expect(decide(st).candidate).toBe("b1");
  });

  it("a project at its running cap does not block other projects", () => {
    const running = { ...job("a0", "a", 1, now - 99), state: "running" };
    const st = { jobs: [running, job("a1", "a", 2, now - 50), job("b1", "b", 3, now - 10)] };
    // a has max_running 1 and a0 runs: b1 is the head (it then waits only for the slot).
    expect(decide(st)).toEqual({ candidate: "b1", blocked: "no_free_slot" });
  });

  it("keeps the strict head when it does not fit, instead of starting a smaller job", () => {
    const st = { jobs: [job("big", "a", 1, now - 50, "project", 32), job("small", "b", 2, now - 10, "project", 4)] };
    expect(decide(st, { ...fits, available: 40 * GIB })).toEqual({ candidate: "big", blocked: "host_memory" });
  });

  it.each([
    ["the slice ceiling differs from the policy", { ...fits, slice_max: 64 * GIB }, "slice_memory_max_mismatch"],
    ["a gateway cold start of unknown size is in progress", { ...fits, gateway_unknown: true }, "gateway_start_unknown"],
    ["a gateway cold start takes the room", { ...fits, available: 60 * GIB, gateway_lease_bytes: 40 * GIB }, "host_memory"],
    ["memory is unreadable", { ...fits, available: null as unknown as number }, "memory_unreadable"],
  ])("blocks when %s", (_n, mem, why) => {
    expect(decide({ jobs: [job("j", "a", 1, now)] }, mem).blocked).toBe(why);
  });

  it("blocks while a window hold is active", () => {
    expect(decide({ jobs: [job("j", "a", 1, now)], holds: [{ id: "h", expires_at: now + 60, allow_running: false }] }).blocked)
      .toBe("window_hold");
  });

  it("counts the unused part of running reservations and keeps the floor", () => {
    // running 24 GiB job has touched 4 GiB: 20 GiB may still grow. 100 - 20 - 20 (floor) = 60 >= 8 fits;
    // with 48 GiB available: 48 - 20 - 20 = 8 >= 8 fits; with 47: blocked.
    const r = { ...job("r", "a", 1, now - 99, "project", 24), state: "running" };
    const st = (avail: number) => decide({ jobs: [r, job("q", "b", 2, now, "project", 8)] },
      { ...fits, available: avail * GIB, slice_anon_shmem: 4 * GIB });
    const pol2 = { ...pol, global_slots: 2 };
    put(join(dir, "d.json"), JSON.stringify({ policy: pol2, state: { jobs: [r, job("q", "b", 2, now, "project", 8)] },
      memory: { ...fits, available: 48 * GIB, slice_anon_shmem: 4 * GIB }, now }));
    let out = JSON.parse(spawnSync("python3", ["-I", JOBD, "--decide", join(dir, "d.json")], { encoding: "utf8" }).stdout);
    expect(out).toEqual({ candidate: "q", blocked: null });
    put(join(dir, "d.json"), JSON.stringify({ policy: pol2, state: { jobs: [r, job("q", "b", 2, now, "project", 8)] },
      memory: { ...fits, available: 47 * GIB, slice_anon_shmem: 4 * GIB }, now }));
    out = JSON.parse(spawnSync("python3", ["-I", JOBD, "--decide", join(dir, "d.json")], { encoding: "utf8" }).stdout);
    expect(out.blocked).toBe("host_memory");
    // and with one slot the second job never starts while the first runs
    expect(st(100).blocked).toBe("no_free_slot");
  });

  it("never lets declared job memory exceed the ceiling", () => {
    const r = { ...job("r", "a", 1, now - 99, "project", 32), state: "running" };
    put(join(dir, "d.json"), JSON.stringify({ policy: { ...pol, global_slots: 2 }, state: { jobs: [r, job("q", "b", 2, now, "project", 16)] },
      memory: fits, now }));
    const out = JSON.parse(spawnSync("python3", ["-I", JOBD, "--decide", join(dir, "d.json")], { encoding: "utf8" }).stdout);
    expect(out.blocked).toBe("jobs_max");
  });
});

// m5-jobd authenticates UNIX-socket callers with Linux SO_PEERCRED (INFER-669).
describe.skipIf(process.platform !== "linux")("m5-jobd daemon", () => {
  it("queues, starts one job at a time and starts the next when the first has ended", async () => {
    await startDaemon(policy());
    const a = cli("submit", "run", "--mem", "8", "--runtime", "10m", "--", "--secret-arg", "s3cr3t");
    expect(a.code, a.text).toBe(0);
    const b = cli("submit", "run", "--mem", "8", "--runtime", "10m");
    expect(b.code, b.text).toBe(0);
    await until(() => runLog().length === 1, "first start");
    // The daemon writes why the second job waits on its next pass, later than 400 ms on a slow runner.
    await until(() => ledger().blocked !== null, "the reason the second job waits");
    await sleep(400);
    expect(runLog()).toHaveLength(1); // one slot: the second waits
    let led = ledger();
    expect(led.running).toHaveLength(1);
    expect(led.running[0].id).toBe(a.out.id);
    expect(led.queue.map((q: any) => q.id)).toEqual([b.out.id]);
    expect(led.blocked).toBe("no_free_slot");

    // The first job's main process exits cleanly (active/exited): the daemon stops the unit, which
    // reaps leftovers and unloads it like PID 1 does; the job is done and the second starts.
    const unit = `m5job-t-${a.out.id}.service`;
    expect(cli("status", a.out.id).out.job.state).toBe("running");
    unitExited(unit);
    await until(() => runLog().length === 2, "second start");
    expect(readFileSync(join(dir, "systemctl.log"), "utf8")).toContain(`stop --no-block -- ${unit}`);
    expect(existsSync(join(dir, "units", unit))).toBe(false);
    led = ledger();
    expect(led.running.map((r: any) => r.id)).toEqual([b.out.id]);
    const st = cli("status", a.out.id);
    expect(st.out.job.state).toBe("done");
    expect(st.out.job.result).toBe("success");
  });

  it("waits while a host-guard lift drop-in is in place, even without the lift marker", async () => {
    put(join(root, "run/systemd/system/user-1000.slice.d/99-m5-host-guard-lift.conf"), "[Slice]\nMemoryMax=infinity\n");
    await startDaemon(policy());
    cli("submit", "run", "--mem", "12", "--runtime", "10m");
    await until(() => ledger().blocked === "host_guard_lift", "blocked by the lift");
    expect(runLog()).toHaveLength(0);
    rmSync(join(root, "run/systemd/system/user-1000.slice.d/99-m5-host-guard-lift.conf"));
    await until(() => runLog().length === 1, "start after restore");
  });

  it("does not start a job when systemd cannot give it its own PID namespace (same-account session)", async () => {
    put(join(dir, "systemd-version"), "systemd 255 (255.4-1ubuntu8)\n");
    await startDaemon(policy());
    const a = cli("submit", "run", "--mem", "12", "--runtime", "10m");
    await until(() => cli("status", a.out.id).out.job.state === "failed", "failed");
    expect(cli("status", a.out.id).out.job.result).toBe("pid_isolation_unavailable");
    expect(runLog()).toHaveLength(0);
  });

  it("starts the job as a hardened unit and keeps argv out of ExecStart, the journal line and the ledger", async () => {
    await startDaemon(policy());
    const a = cli("submit", "run", "--mem", "12", "--runtime", "10m", "--", "--token", "s3cr3t-value");
    await until(() => runLog().length === 1, "start");
    const args = runLog()[0];
    const joined = args.join("\n");
    expect(joined).not.toContain("s3cr3t-value");
    expect(joined).not.toContain("--token");
    expect(args).toContain(`--unit=m5job-t-${a.out.id}.service`);
    expect(args).toContain("--slice=m5jobs-t.slice");
    expect(args).toContain("--expand-environment=no");
    for (const p of ["User=tester", `MemoryMax=${12 * GIB}`, "MemorySwapMax=0", "PrivateNetwork=yes", "IPAddressDeny=any", "PrivatePIDs=yes",
      "PrivateDevices=yes", "NoNewPrivileges=yes", "ProtectSystem=strict", "ProtectHome=tmpfs", "OOMScoreAdjust=1000",
      "TemporaryFileSystem=/run:ro,nosuid,nodev,mode=0755", "RuntimeMaxSec=600", "KillMode=control-group",
      "WorkingDirectory=/var/lib/m5-jobs/work/t", "CapabilityBoundingSet=", "RemainAfterExit=yes", `Group=${ME}`,
      "TemporaryFileSystem=/var/tmp:ro,mode=0755", "TemporaryFileSystem=/var/lib/m5-jobs:ro,nosuid,nodev,mode=0755",
      "BindPaths=/var/lib/m5-jobs/work/t", `TemporaryFileSystem=/tmp:size=${512 * 1024 * 1024},mode=1777,nosuid,nodev`]) {
      expect(args).toContain(`--property=${p}`);
    }
    expect(args.some((x) => x.startsWith(`--property=BindReadOnlyPaths=${join(dir, "run/spool", a.out.id, "spec.json")}:/run/m5job-spec.json`))).toBe(true);
    expect(args).not.toContain("--collect");
    expect(args).not.toContain("--property=PrivateTmp=yes");
    // Under UMask=0077 the daemon still makes its public directories traversable.
    for (const d of ["state", "run", "run/sock", "run/public"]) expect(statSync(join(dir, d)).mode & 0o777).toBe(0o755);
    // Before systemd-run the job was already saved as `starting` with its unit, and published with it.
    const saved = JSON.parse(readFileSync(join(dir, "state-at-run.json"), "utf8")).jobs.find((j: any) => j.id === a.out.id);
    expect(saved).toMatchObject({ state: "starting", unit: `m5job-t-${a.out.id}.service` });
    expect(JSON.parse(readFileSync(join(dir, "ledger-at-run.json"), "utf8")).running[0]).toMatchObject({ state: "starting", unit: `m5job-t-${a.out.id}.service` });
    expect(args.slice(args.indexOf("--") + 1)).toEqual(["/usr/bin/python3", "-I", "/usr/local/libexec/m5-jobs/m5job-exec.py"]);
    // The spec holds the argv, readable only through its ACL.
    const spec = join(dir, "run/spool", a.out.id, "spec.json");
    expect(JSON.parse(readFileSync(spec, "utf8")).argv).toEqual(["--token", "s3cr3t-value"]);
    expect(statSync(spec).mode & 0o777).toBe(0o400);
    expect(statSync(join(dir, "run/spool")).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(dir, "setfacl.log"), "utf8")).toContain(`-m u:tester:r,m::r -- ${spec}`);
    for (const text of [readFileSync(join(dir, "run/public/ledger.json"), "utf8"), daemonOut,
      readFileSync(join(dir, "state/state.json"), "utf8").replace(/"argv": \[[^\]]*\]/, "")]) {
      expect(text).not.toContain("s3cr3t-value");
    }
  });

  it("keeps the failure result (no --collect) and resets the failed unit afterwards", async () => {
    await startDaemon(policy());
    const a = cli("submit", "run", "--mem", "8", "--runtime", "10m");
    await until(() => runLog().length === 1, "start");
    const unit = `m5job-t-${a.out.id}.service`;
    unitState(unit, "failed", "oom-kill");
    cgEvents(`m5jobs.slice/m5jobs-t.slice/${unit}`, 0);
    await until(() => cli("status", a.out.id).out?.job?.state === "failed", "failure");
    expect(cli("status", a.out.id).out.job.result).toBe("oom-kill");
    await until(() => readFileSync(join(dir, "systemctl.log"), "utf8").includes(`reset-failed -- ${unit}`), "reset-failed");
    // The outcome was on disk before PID 1's record of it was erased.
    const atReset = JSON.parse(readFileSync(join(dir, "state-at-reset.json"), "utf8")).jobs.find((j: any) => j.id === a.out.id);
    expect(atReset).toMatchObject({ state: "failed", result: "oom-kill" });
    expect(existsSync(join(dir, "run/spool", a.out.id))).toBe(false);
    // A finished job keeps no argv or command path.
    await until(() => !("argv" in JSON.parse(readFileSync(join(dir, "state/state.json"), "utf8")).jobs.find((j: any) => j.id === a.out.id)), "argv dropped");
    expect(JSON.parse(readFileSync(join(dir, "state/state.json"), "utf8")).jobs.find((j: any) => j.id === a.out.id).exe).toBeUndefined();
  });

  it("keeps the slot while the ended unit's cgroup still has processes", async () => {
    await startDaemon(policy());
    const a = cli("submit", "run", "--mem", "8", "--runtime", "10m");
    cli("submit", "run", "--mem", "8", "--runtime", "10m");
    await until(() => runLog().length === 1, "start");
    unitState(`m5job-t-${a.out.id}.service`, "inactive"); // cgroup still populated
    await sleep(500);
    expect(runLog()).toHaveLength(1);
    expect(cli("status", a.out.id).out.job.state).toBe("running");
  });

  it("waits while host memory is short and starts when it frees up", async () => {
    hostMem(30); // 30 - 20 floor < 16
    await startDaemon(policy());
    cli("submit", "run", "--mem", "16", "--runtime", "10m");
    await sleep(400);
    expect(runLog()).toHaveLength(0);
    expect(ledger().blocked).toBe("host_memory");
    hostMem(60);
    await until(() => runLog().length === 1, "start after memory freed");
  });

  it("refuses to start anything while the slice ceiling differs from the policy", async () => {
    hostMem(100, 0, 64);
    await startDaemon(policy());
    cli("submit", "run", "--mem", "8", "--runtime", "10m");
    await sleep(400);
    expect(runLog()).toHaveLength(0);
    expect(ledger().blocked).toBe("slice_memory_max_mismatch");
  });

  it("honours a gateway cold-start lease (start fence) and an unknown one", async () => {
    hostMem(60);
    put(join(dir, "gw-leases.json"), JSON.stringify({ schema: "home-gateway-start-leases/v1", leases: [{ model: "m", budget_bytes: 30 * GIB, expires_at_ms: Date.now() + 60_000 }] }));
    await startDaemon(policy());
    cli("submit", "run", "--mem", "16", "--runtime", "10m");
    await sleep(400);
    expect(ledger().blocked).toBe("host_memory"); // 60 - 30 - 20 < 16
    put(join(dir, "gw-leases.json"), JSON.stringify({ schema: "home-gateway-start-leases/v1", leases: [{ model: "m", budget_bytes: "unknown", expires_at_ms: Date.now() + 60_000 }] }));
    await until(() => ledger().blocked === "gateway_start_unknown", "unknown lease");
    put(join(dir, "gw-leases.json"), JSON.stringify({ schema: "home-gateway-start-leases/v1", leases: [{ model: "m", budget_bytes: 30 * GIB, expires_at_ms: Date.now() - 1 }] }));
    await until(() => runLog().length === 1, "start after the lease expired");
  });

  it("validates submissions", async () => {
    await startDaemon(policy());
    expect(cli("submit", "nope", "--mem", "8", "--runtime", "10m").out.error).toBe("unknown_command");
    expect(cli("submit", "run", "--mem", "33", "--runtime", "10m").out.error).toBe("mem_over_limit");
    expect(cli("submit", "run", "--mem", "8", "--runtime", "3h").out.error).toBe("bad_runtime");
    expect(cli("submit", "rogue", "--mem", "8", "--runtime", "10m").out.error).toBe("command_not_trusted");
    hostMem(10); // nothing starts: fill the queue
    for (let i = 0; i < 3; i++) expect(cli("submit", "run", "--mem", "8", "--runtime", "10m").code).toBe(0);
    expect(cli("submit", "run", "--mem", "8", "--runtime", "10m").out.error).toBe("queue_full");
  });

  it("refuses a work directory whose parent the project could write, or that it opened to others", async () => {
    chmodSync(join(root, "var/lib/m5-jobs/work"), 0o777);
    await startDaemon(policy());
    expect(cli("submit", "run", "--mem", "8", "--runtime", "10m").out.error).toBe("workdir_not_trusted");
    chmodSync(join(root, "var/lib/m5-jobs/work"), 0o755);
    chmodSync(join(root, "var/lib/m5-jobs/work/t"), 0o755);
    expect(cli("submit", "run", "--mem", "8", "--runtime", "10m").out.error).toBe("workdir_not_trusted");
  });

  it("--check-paths fails on a symlinked work directory or command", () => {
    const pol = policy();
    delete (pol.projects as any).t.commands.rogue;
    put(join(dir, "policy.json"), JSON.stringify(pol));
    const check = () => spawnSync("python3", ["-I", JOBD, "--policy", join(dir, "policy.json"), "--check-paths", "--root", root,
      "--trusted-uid", String(ME), "--account-map", `tester=${ME}`], { encoding: "utf8" });
    expect(check().status, check().stdout).toBe(0);
    rmSync(join(root, "var/lib/m5-jobs/work/t"), { recursive: true });
    symlinkSync("/tmp", join(root, "var/lib/m5-jobs/work/t"));
    expect(check().stdout).toContain("FAIL t workdir");
    rmSync(join(root, "var/lib/m5-jobs/work/t"));
    mkdirSync(join(root, "var/lib/m5-jobs/work/t"), { mode: 0o750 });
    rmSync(join(root, "usr/local/lib/m5-jobs/bin/run"));
    symlinkSync("/bin/sh", join(root, "usr/local/lib/m5-jobs/bin/run"));
    expect(check().stdout).toContain("FAIL t command run");
  });

  it("ignores identity fields in a request and caps slow and parallel connections", async () => {
    await startDaemon(policy());
    const r = spawnSync("python3", ["-I", "-c", `
import json, socket, sys, time
p = sys.argv[1]
def req(obj):
    s = socket.socket(socket.AF_UNIX); s.connect(p); s.sendall(json.dumps(obj).encode() + b"\\n")
    out = b""
    while not out.endswith(b"\\n"):
        c = s.recv(65536)
        if not c: break
        out += c
    s.close(); return json.loads(out)
forged = req({"op": "submit", "command": "run", "mem_gib": 8, "runtime_s": 600, "args": [], "uid": 0, "project": "other", "class": "owner"})
# Four idle connections are allowed per account; a fifth is closed at once.
idle = []
for i in range(4):
    s = socket.socket(socket.AF_UNIX); s.connect(p); idle.append(s)
time.sleep(0.2)
s5 = socket.socket(socket.AF_UNIX); s5.connect(p); s5.settimeout(2)
try:
    fifth = s5.recv(10)
except OSError as e:
    fifth = b"err"
# An idle (slowloris) connection is closed after the deadline.
idle[0].settimeout(5)
t = time.time()
gone = idle[0].recv(10)
print(json.dumps({"forged": forged, "fifth": fifth.decode(), "slow_closed": gone == b"", "slow_after": round(time.time() - t, 1)}))
`, join(dir, "run/sock/jobd.sock")], { encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.forged.ok).toBe(true);
    expect(out.fifth).toBe("");
    expect(out.slow_closed).toBe(true);
    expect(out.slow_after).toBeLessThan(4);
    const job = JSON.parse(readFileSync(join(dir, "state/state.json"), "utf8")).jobs.find((j: any) => j.id === out.forged.id);
    expect(job).toMatchObject({ project: "t", class: "project", uid: ME });
  });

  it("cancels queued and running jobs", async () => {
    await startDaemon(policy());
    const a = cli("submit", "run", "--mem", "8", "--runtime", "10m");
    const b = cli("submit", "run", "--mem", "8", "--runtime", "10m");
    await until(() => runLog().length === 1, "start");
    expect(cli("cancel", b.out.id).out.state).toBe("cancelled");
    expect(cli("cancel", a.out.id).out.state).toBe("cancelling");
    await until(() => cli("status", a.out.id).out.job.state === "cancelled", "cancelled");
    expect(cli("status", a.out.id).out.job.result).toBe("cancelled");
    expect(readFileSync(join(dir, "systemctl.log"), "utf8")).toContain(`stop --no-block -- m5job-t-${a.out.id}.service`);
  });

  it("returns only the job's own journal lines, filtered by invocation id and unit", async () => {
    await startDaemon(policy());
    const a = cli("submit", "run", "--mem", "8", "--runtime", "10m");
    await until(() => runLog().length === 1, "start");
    await until(() => /"invocation_id"/.test(readFileSync(join(dir, "state/state.json"), "utf8")), "invocation id");
    const r = spawnSync("python3", ["-I", CLIENT, "log", a.out.id, "--tail", "5"], {
      env: { PATH: process.env.PATH, M5_JOBS_TEST: "1", M5_JOBS_SOCKET_TEST: join(dir, "run/sock/jobd.sock") }, encoding: "utf8" });
    expect(r.stdout).toContain("hello from the job");
    const call = readFileSync(join(dir, "journalctl.log"), "utf8");
    expect(call).toMatch(/_SYSTEMD_INVOCATION_ID=[0-9a-f]{32} _SYSTEMD_UNIT=m5job-t-/);
  });

  it("stops and fails a job whose InvocationID changes instead of trusting the restart (INFER-682)", async () => {
    await startDaemon(policy());
    const a = cli("submit", "run", "--mem", "8", "--runtime", "10m");
    await until(() => runLog().length === 1, "start");
    await until(() => /"invocation_id"/.test(readFileSync(join(dir, "state/state.json"), "utf8")), "invocation id");
    const unit = `m5job-t-${a.out.id}.service`;
    const newInv = "c".repeat(32);
    const f = join(dir, "units", unit);
    writeFileSync(f, readFileSync(f, "utf8").replace(/^InvocationID=.*$/m, `InvocationID=${newInv}`));
    await until(() => cli("status", a.out.id).out.job.state === "failed", "failed after restart");
    expect(cli("status", a.out.id).out.job.result).toBe("restarted");
    expect(readFileSync(join(dir, "systemctl.log"), "utf8")).toContain(`stop --no-block -- ${unit}`);

    // Even if the restarted invocation already exited cleanly (active/exited, ExecMainStatus=0),
    // m5-jobd must still stop it and record failed/restarted — never done/success.
    const b = cli("submit", "run", "--mem", "8", "--runtime", "10m");
    await until(() => runLog().length === 2, "start b");
    await until(() => {
      const jobs = JSON.parse(readFileSync(join(dir, "state/state.json"), "utf8")).jobs;
      return jobs.some((j: any) => j.id === b.out.id && j.invocation_id);
    }, "invocation id b");
    const unitB = `m5job-t-${b.out.id}.service`;
    const fb = join(dir, "units", unitB);
    writeFileSync(
      fb,
      readFileSync(fb, "utf8")
        .replace(/^InvocationID=.*$/m, `InvocationID=${"d".repeat(32)}`)
        .replace(/^SubState=.*$/m, "SubState=exited"),
    );
    await until(() => cli("status", b.out.id).out.job.state === "failed", "failed b after restart");
    expect(cli("status", b.out.id).out.job.result).toBe("restarted");
    expect(readFileSync(join(dir, "systemctl.log"), "utf8")).toContain(`stop --no-block -- ${unitB}`);
  });

  it("tells clients it keeps a lease's holder on rollback (the render installer requires it)", async () => {
    await startDaemon(policy());
    const q = cli("queue", "--json");
    expect(q.out.features).toEqual(expect.arrayContaining([
      "lease-holder-kept", "client-hold-id", "can-submit", "queue-leases",
    ]));
    expect(q.out.leases).toBeUndefined();
    const cs = cli("can-submit", "run");
    expect(cs.code, cs.text).toBe(0);
    expect(cs.out).toMatchObject({ ok: true, project: "t", command: "run" });
    expect(ledger().queue).toEqual([]);
  });

  it("does not let the project use root-only operations", async () => {
    await startDaemon(policy());
    expect(cli("lease-enqueue", "krrender", "--mem", "8").out.error).toBe("forbidden");
    expect(cli("hold", "--ttl", "60").out.error).toBe("forbidden");
    expect(cli("status", "00000000-0000-7000-8000-000000000000").out.error).toBe("not_found");
  });

  it("refuses an oversized request frame", async () => {
    await startDaemon(policy());
    const r = spawnSync("python3", ["-I", "-c", `
import socket, sys
s = socket.socket(socket.AF_UNIX); s.connect(sys.argv[1]); s.sendall(b"x" * 40000)
print(s.recv(1000).decode())`, join(dir, "run/sock/jobd.sock")], { encoding: "utf8" });
    expect(r.stdout).toContain("frame_too_large");
  });

  it("after a host reboot marks running jobs failed and keeps queued ones; same boot keeps them running", async () => {
    await startDaemon(policy());
    const a = cli("submit", "run", "--mem", "8", "--runtime", "10m");
    const b = cli("submit", "run", "--mem", "8", "--runtime", "10m");
    await until(() => runLog().length === 1, "start");
    await stopDaemon();
    await startDaemon(policy()); // same boot: still running, no second start
    await sleep(400);
    expect(cli("status", a.out.id).out.job.state).toBe("running");
    expect(runLog()).toHaveLength(1);
    await stopDaemon();
    rmSync(join(dir, "units"), { recursive: true });
    mkdirSync(join(dir, "units"));
    rmSync(join(root, "sys/fs/cgroup/m5jobs.slice/m5jobs-t.slice"), { recursive: true });
    await startDaemon(policy(), { bootId: "boot-2" });
    expect(cli("status", a.out.id).out.job).toMatchObject({ state: "failed", result: "host_reboot" });
    await until(() => runLog().length === 2, "queued job starts after reboot");
    expect(cli("status", b.out.id).out.job.state).toBe("running");
  });

  it("rolls a start back when a gateway cold start appears between publish and re-check (start fence)", () => {
    put(join(dir, "policy.json"), JSON.stringify(policy()));
    const code = `
import importlib.util, json, os, sys
spec = importlib.util.spec_from_file_location("jobd", sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
D, me = sys.argv[2], sys.argv[3]
m.ACCOUNT_OVERRIDES["tester"] = int(me)
args = m.build_parser().parse_args(["--policy", D + "/policy.json", "--state-dir", D + "/state", "--run-dir", D + "/run",
    "--gateway-leases", D + "/gw.json", "--root", D + "/root", "--systemd-run", D + "/bin/systemd-run",
    "--systemctl", D + "/bin/systemctl", "--setfacl", D + "/bin/setfacl", "--journalctl", D + "/bin/journalctl",
    "--trusted-uid", me, "--privileged-uid", "4242"])
for x in ("state", "run/public", "run/spool", "run/sock"):
    os.makedirs(D + "/" + x, exist_ok=True)
d = m.Daemon(args, m.load_policy(args.policy))
d.state["jobs"].append({"id": m.uuid7(), "project": "t", "class": "project", "uid": int(me), "command": "run",
    "exe": "/usr/local/lib/m5-jobs/bin/run", "argv": [], "mem_bytes": 8 << 30, "runtime_s": 600, "state": "queued",
    "seq": d.next_seq(), "enqueued_at": 1000.0})
real, calls, seen = d.memory_view, [], []
def mv(now):
    v = real(now)
    calls.append(1)
    if len(calls) == 2:  # the gateway published a cold start after our first read
        seen.append(json.load(open(D + "/run/public/ledger.json"))["running"])
        v["gateway_lease_bytes"] = 90 << 30
    return v
d.memory_view = mv
d.schedule(1000.0)
j = d.state["jobs"][0]
print(json.dumps({"state": j["state"], "keys": sorted(j), "blocked": d.state["blocked"], "calls": len(calls),
    "published": seen[0], "after": json.load(open(D + "/run/public/ledger.json"))["running"]}))
`;
    const r = spawnSync("python3", ["-I", "-c", code, JOBD, dir, String(ME)], { encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.calls).toBe(2);
    expect(out.published[0]).toMatchObject({ state: "starting" }); // published before the second read
    expect(out.state).toBe("queued");
    expect(out.blocked).toBe("fence:host_memory");
    for (const k of ["started_at", "unit", "deadline"]) expect(out.keys).not.toContain(k);
    expect(out.after).toEqual([]);
    expect(runLog()).toHaveLength(0);
  });

  it("rolls a lease grant back at the start fence and keeps its holder, so the next tick still works (INFER-604 PR 3b)", () => {
    put(join(dir, "policy.json"), JSON.stringify(policy()));
    put(join(dir, "units", "krutrok-render-dispatch.service"),
      `LoadState=loaded\nActiveState=active\nResult=success\nInvocationID=${"a".repeat(32)}\n`);
    const code = `
import importlib.util, json, os, sys
spec = importlib.util.spec_from_file_location("jobd", sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
D, me = sys.argv[2], sys.argv[3]
m.ACCOUNT_OVERRIDES["tester"] = int(me)
args = m.build_parser().parse_args(["--policy", D + "/policy.json", "--state-dir", D + "/state", "--run-dir", D + "/run",
    "--gateway-leases", D + "/gw.json", "--root", D + "/root", "--systemd-run", D + "/bin/systemd-run",
    "--systemctl", D + "/bin/systemctl", "--setfacl", D + "/bin/setfacl", "--journalctl", D + "/bin/journalctl",
    "--trusted-uid", me, "--privileged-uid", "4242"])
for x in ("state", "run/public", "run/spool", "run/sock"):
    os.makedirs(D + "/" + x, exist_ok=True)
d = m.Daemon(args, m.load_policy(args.policy))
r = d.op_lease_enqueue(4242, {"name": "krrender", "mem_gib": 8}, 1000.0)
assert r["ok"], r
real, calls = d.memory_view, []
def mv(now):
    v = real(now)
    calls.append(1)
    if len(calls) == 2:  # the gateway published a cold start after our first read
        v["gateway_lease_bytes"] = 90 << 30
    return v
d.memory_view = mv
d.schedule(1000.0)
l = d.state["leases"][0]
after = {"state": l["state"], "keys": sorted(l), "blocked": d.state["blocked"]}
d.memory_view = real
d.reconcile(1001.0)  # used to raise KeyError: 'unit'
d.schedule(1001.0)
print(json.dumps({**after, "state2": d.state["leases"][0]["state"]}))
`;
    const r = spawnSync("python3", ["-I", "-c", code, JOBD, dir, String(ME)], { encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout.trim().split("\n").at(-1) ?? "");  // the daemon logs to stdout too
    expect(out.state).toBe("queued");
    expect(out.blocked).toBe("fence:host_memory");
    expect(out.keys).toContain("unit");
    for (const k of ["started_at", "deadline", "granted_at"]) expect(out.keys).not.toContain(k);
    expect(out.state2).toBe("granted");
  });

  it("recovers a job saved as starting: running if PID 1 has the unit, queued again if not", async () => {
    await startDaemon(policy());
    const a = cli("submit", "run", "--mem", "8", "--runtime", "10m");
    await until(() => runLog().length === 1, "start");
    await stopDaemon();
    const sp = join(dir, "state/state.json");
    const st = JSON.parse(readFileSync(sp, "utf8"));
    st.jobs[0].state = "starting";
    writeFileSync(sp, JSON.stringify(st));
    await startDaemon(policy());
    await until(() => cli("status", a.out.id).out.job.state === "running", "running again");
    await sleep(300);
    expect(runLog()).toHaveLength(1); // never a second unit for the same job
    await stopDaemon();
    st.jobs[0].state = "starting";
    writeFileSync(sp, JSON.stringify(st));
    rmSync(join(dir, "units", `m5job-t-${a.out.id}.service`));
    rmSync(join(root, "sys/fs/cgroup/m5jobs.slice/m5jobs-t.slice"), { recursive: true });
    await startDaemon(policy());
    await until(() => runLog().length === 2, "launched again after it never reached PID 1");
    expect(cli("status", a.out.id).out.job.state).toBe("running");
  });

  it("fails closed on a malformed gateway lease file", async () => {
    const future = Date.now() + 60_000;
    for (const bad of [
      { leases: [{ model: "m", budget_bytes: 1, expires_at_ms: future }] },                     // no schema
      { schema: "home-gateway-start-leases/v1", leases: [{ model: "m", budget_bytes: 1, expires_at: future }] }, // wrong field
      { schema: "home-gateway-start-leases/v1", leases: [{ model: "m", budget_bytes: 1, expires_at_ms: true }] },
      { schema: "home-gateway-start-leases/v1", leases: [{ model: "m", budget_bytes: -1, expires_at_ms: future }] },
    ]) {
      put(join(dir, "gw-leases.json"), JSON.stringify(bad));
      await startDaemon(policy());
      cli("submit", "run", "--mem", "8", "--runtime", "10m");
      await until(() => ledger().blocked === "gateway_start_unknown", JSON.stringify(bad));
      expect(runLog()).toHaveLength(0);
      await stopDaemon();
      rmSync(join(dir, "state"), { recursive: true });
    }
  });

  it("refuses to start while something untracked runs in the slice", async () => {
    hostMem(100, 2); // populated, 2 GiB used, but the queue tracks nothing
    await startDaemon(policy());
    cli("submit", "run", "--mem", "8", "--runtime", "10m");
    await until(() => ledger().blocked === "slice_unexpectedly_populated", "untracked");
    expect(runLog()).toHaveLength(0);
  });

  it("fails queued jobs the new policy no longer allows", async () => {
    hostMem(10);
    await startDaemon(policy());
    const a = cli("submit", "run", "--mem", "8", "--runtime", "10m");
    await stopDaemon();
    const pol = policy();
    delete (pol.projects as any).t.commands.run;
    await startDaemon(pol);
    await until(() => cli("status", a.out.id).out.job.state === "failed", "policy_changed");
    expect(cli("status", a.out.id).out.job.result).toBe("policy_changed");
  });

  it("rejects tiny or non-finite memory and bounds the log it returns", async () => {
    await startDaemon(policy());
    expect(cli("submit", "run", "--mem", "0.0001", "--runtime", "10m").out.error).toBe("bad_mem");
    const a = cli("submit", "run", "--mem", "8", "--runtime", "10m");
    await until(() => /"invocation_id"/.test(readFileSync(join(dir, "state/state.json"), "utf8")), "invocation id");
    put(join(dir, "big-log"), "");
    const r = cli("log", a.out.id, "--tail", "1000");
    expect(r.code, r.text.slice(0, 300)).toBe(0);
    expect(r.text.length).toBeLessThan(200 * 1024);
    rmSync(join(dir, "big-log"));
    // Colour codes and Swedish letters grow under JSON escaping: the newest lines that fit come back.
    put(join(dir, "esc-log"), "");
    const e = cli("log", a.out.id, "--tail", "1000");
    expect(e.code, e.text.slice(0, 300)).toBe(0);
    expect(e.text).toContain("åäö \"rad\" 1200");
    expect(daemon!.exitCode).toBeNull(); // still alive
    expect(cli("queue", "--json").out.ok).toBe(true);
  });

  it("gives readers only the queue and window clients only window holds", async () => {
    const pol = policy({ readers: ["rd"], window_clients: ["wc"] });
    await startDaemon(pol, { testerUid: OTHER_UID + 1, map: [`rd=${ME}`] });
    expect(cli("queue", "--json").out.ok).toBe(true);
    expect(cli("submit", "run", "--mem", "8", "--runtime", "10m").out.error).toBe("forbidden");
    expect(cli("hold", "--ttl", "60").out.error).toBe("forbidden");
    expect(cli("lease-enqueue", "krrender", "--mem", "8").out.error).toBe("forbidden");
    await stopDaemon();
    await startDaemon(pol, { testerUid: OTHER_UID + 1, map: [`wc=${ME}`] });
    const h = cli("hold", "--ttl", "60");
    expect(h.code, h.text).toBe(0);
    expect(cli("submit", "run", "--mem", "8", "--runtime", "10m").out.error).toBe("forbidden");
    expect(cli("lease-enqueue", "krrender", "--mem", "8").out.error).toBe("forbidden");
    expect(cli("release-hold", h.out.id).code).toBe(0);
    // Holds are capped (a window client cannot grow the ledger without bound).
    for (let i = 0; i < 16; i++) expect(cli("hold", "--ttl", "60", "--allow-running").code).toBe(0);
    expect(cli("hold", "--ttl", "60", "--allow-running").out.error).toBe("too_many_holds");
  });
});

// m5-jobd authenticates UNIX-socket callers with Linux SO_PEERCRED (INFER-669).
describe.skipIf(process.platform !== "linux")("m5-jobd leases and window holds (privileged caller)", () => {
  const units = () => join(dir, "units");
  function dispatcher(active = true, inv = "a".repeat(32)): void {
    put(join(units(), "krutrok-render-dispatch.service"),
      `LoadState=loaded\nActiveState=${active ? "active" : "inactive"}\nResult=success\nInvocationID=${inv}\n`);
  }

  it("grants one slot to a lease, keeps it between steps and drops it when the dispatcher is gone and the slice is empty", async () => {
    dispatcher();
    await startDaemon(policy(), { privileged: ME, testerUid: OTHER_UID });
    const l = cli("lease-enqueue", "krrender", "--mem", "12");
    expect(l.code, l.text).toBe(0);
    await until(() => cli("lease-status", l.out.id).out.state === "granted", "grant");
    expect(ledger().running[0]).toMatchObject({ kind: "lease", project: "krrender", mem_bytes: 12 * GIB });
    // A window that needs exclusivity is refused while the lease is active.
    expect(cli("hold", "--ttl", "60").out.error).toBe("jobs_active");
    // Between steps (slice empty, dispatcher alive) the lease stays.
    cgEvents("m5jobs.slice/m5jobs-krrender.slice", 0);
    await sleep(300);
    expect(cli("lease-status", l.out.id).out.state).toBe("granted");
    // Dispatcher crashed while a step still runs: kept until the slice is empty.
    dispatcher(false);
    cgEvents("m5jobs.slice/m5jobs-krrender.slice", 1);
    await sleep(300);
    expect(cli("lease-status", l.out.id).out.state).toBe("granted");
    cgEvents("m5jobs.slice/m5jobs-krrender.slice", 0);
    await until(() => cli("lease-status", l.out.id).out.error === "not_found", "lease dropped");
  });

  it("an exclusive window blocks new starts and allow_running holds let running jobs continue", async () => {
    dispatcher();
    await startDaemon(policy(), { privileged: ME, testerUid: OTHER_UID });
    const h = cli("hold", "--ttl", "60");
    expect(h.code, h.text).toBe(0);
    const l = cli("lease-enqueue", "krrender", "--mem", "8");
    await sleep(300);
    expect(cli("lease-status", l.out.id).out).toMatchObject({ state: "queued", blocked: "window_hold" });
    expect(cli("release-hold", h.out.id).code).toBe(0);
    await until(() => cli("lease-status", l.out.id).out.state === "granted", "grant after release");
    const lift = cli("hold", "--ttl", "60", "--allow-running");
    expect(lift.code, lift.text).toBe(0);
    expect(lift.out.active).toHaveLength(1);
    // Holds survive a daemon restart.
    await stopDaemon();
    await startDaemon(policy(), { privileged: ME, testerUid: OTHER_UID });
    expect(ledger().holds.map((x: any) => x.id)).toContain(lift.out.id);
  });

  it("drops a queued lease when the dispatcher run that asked is gone", async () => {
    dispatcher();
    hostMem(10); // nothing can be granted
    await startDaemon(policy(), { privileged: ME, testerUid: OTHER_UID });
    const l1 = cli("lease-enqueue", "krrender", "--mem", "8");
    expect(cli("lease-status", l1.out.id).out.state).toBe("queued");
    // The dispatcher restarts (new InvocationID) and asks again: the dead request goes.
    dispatcher(true, "b".repeat(32));
    const l2 = cli("lease-enqueue", "krrender", "--mem", "8");
    expect(l2.code, l2.text).toBe(0);
    expect(cli("lease-status", l1.out.id).out.error).toBe("not_found");
    dispatcher(false, "b".repeat(32));
    await until(() => cli("lease-status", l2.out.id).out.error === "not_found", "queued lease dropped");
  });

  it("refuses a second lease from the same dispatcher run while its slice works, replaces it when idle", async () => {
    dispatcher();
    await startDaemon(policy(), { privileged: ME, testerUid: OTHER_UID });
    const l1 = cli("lease-enqueue", "krrender", "--mem", "8");
    await until(() => cli("lease-status", l1.out.id).out.state === "granted", "grant");
    cgEvents("m5jobs.slice/m5jobs-krrender.slice", 1);
    expect(cli("lease-enqueue", "krrender", "--mem", "8").out.error).toBe("lease_busy");
    cgEvents("m5jobs.slice/m5jobs-krrender.slice", 0);
    const l2 = cli("lease-enqueue", "krrender", "--mem", "8");
    expect(l2.code).toBe(0);
    expect(cli("lease-status", l1.out.id).out.error).toBe("not_found");
  });
});

describe("m5job-exec", () => {
  function tree(): { base: string; exe: string } {
    const base = join(dir, "t");
    for (const d of ["", "/bin", "/work"]) { mkdirSync(base + d, { recursive: true }); chmodSync(base + d, 0o755); }
    const exe = join(base, "bin/prog");
    put(exe, "#!/bin/sh\necho \"cwd=$(pwd) args=$* home=$HOME extra=${EXTRA:-none}\"\n", 0o755);
    return { base, exe };
  }

  function run(spec: unknown, base: string): { code: number; text: string } {
    put(join(dir, "spec.json"), JSON.stringify(spec));
    const r = spawnSync("python3", ["-I", EXEC, "--spec", join(dir, "spec.json"), "--trusted-uid", String(ME), "--trust-root", base],
      { env: { EXTRA: "leak", PATH: process.env.PATH }, encoding: "utf8" });
    return { code: r.status ?? -1, text: r.stdout + r.stderr };
  }

  it("runs the trusted program with the spec's argv, cwd and only the scrubbed environment", () => {
    const { base, exe } = tree();
    const r = run({ exe, argv: ["a b", "--x"], cwd: join(base, "work"), uid: ME, env: { PATH: "/usr/bin:/bin", HOME: "/h" } }, base);
    expect(r.code, r.text).toBe(0);
    expect(r.text).toContain(`cwd=${realpathSync(join(base, "work"))} args=a b --x home=/h extra=none`);
  });

  it("refuses a writable program, a spec for another account and extra environment", () => {
    const { base, exe } = tree();
    chmodSync(exe, 0o777);
    expect(run({ exe, argv: [], cwd: base, uid: ME, env: {} }, base).text).toContain("not trusted");
    chmodSync(exe, 0o755);
    expect(run({ exe, argv: [], cwd: base, uid: ME + 1, env: {} }, base).text).toContain("another account");
    expect(run({ exe, argv: [], cwd: base, uid: ME, env: { LD_PRELOAD: "/x" } }, base).text).toContain("bad environment");
    chmodSync(join(base, "bin"), 0o777);
    expect(run({ exe, argv: [], cwd: base, uid: ME, env: {} }, base).text).toContain("not trusted");
  });
});

describe("m5-jobd fixed paths (INFER-604)", () => {
  it("refuses a non-canonical start-fence or lift-marker path outside a --root test run", () => {
    const r = spawnSync("python3", ["-I", JOBD, "--gateway-leases", "/tmp/elsewhere.json", "--check-policy"], { encoding: "utf8" });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("/run/home-gateway/start-leases.json");
    const r2 = spawnSync("python3", ["-I", JOBD, "--lift-marker", "/tmp/x", "--check-policy"], { encoding: "utf8" });
    expect(r2.status).toBe(2);
  });
});

// Direct-call Python unit tests run on both macOS and Linux (INFER-622).
describe("m5-jobd INFER-622 protocol ops (direct unit)", () => {
  it("handles client hold IDs, non-mutating can_submit, and privileged-only queue leases", () => {
    const pol = policy({ readers: ["rd"], window_clients: ["wc"] });
    const py = `
import argparse, copy, importlib.util, json, os, sys
spec = importlib.util.spec_from_file_location("m5_jobd", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
pol = mod.parse_policy(json.loads(sys.argv[2]))
tmp = sys.argv[3]
os.makedirs(tmp, exist_ok=True)
mod.ACCOUNT_OVERRIDES.update({"tester": 1001, "rd": 1002, "wc": 1003})
class FakeHost:
    def __init__(self):
        self.ver = 259
        self.bad = {}
        self.pop = False
    def systemd_version(self): return self.ver
    def secure_chain(self, path, leaf_uid=None, leaf_kind="dir"): return self.bad.get((path, leaf_kind))
    def slice_memory(self): return (40 * mod.GIB, 0, self.pop)
    def meminfo(self): return (100 * mod.GIB, 0)
    def gateway_leases(self): return (0, False)
    def lift_active(self): return False
    def boot_id(self): return "boot1"
args = argparse.Namespace(state_dir=tmp, run_dir=tmp, gateway_leases="/x", lift_marker="/y", privileged_uid=0, tick=1.0)
d = mod.Daemon.__new__(mod.Daemon)
d.args = args
d.pol = pol
d.host = FakeHost()
d.privileged_uid = 0
d.accounts = {1001: "t"}
d.readers = {1002}
d.window_uids = {0, 1003}
d.boot_id = "boot1"
d.state = {"schema": mod.SCHEMA_STATE, "boot_id": "boot1", "seq": 0, "jobs": [], "leases": [], "holds": [], "last_start_seq": {}, "blocked": None}
d.dirty = False

# 1. op_queue: features everywhere; leases privileged-only.
q_priv = d.handle(0, {"op": "queue"}, 1000)
q_proj = d.handle(1001, {"op": "queue"}, 1000)
q_rd = d.handle(1002, {"op": "queue"}, 1000)
assert q_priv["ok"] and "queue-leases" in q_priv["features"] and "client-hold-id" in q_priv["features"] and "can-submit" in q_priv["features"]
assert q_priv["leases"]["krrender"] == {"unit": "krutrok-render-dispatch.service", "max_mem_gib": 16, "max_runtime_s": 3600}
assert "leases" not in q_proj and "leases" not in q_rd

# 2. op_can_submit: non-mutating check matching submit/launch preconditions.
before = copy.deepcopy(d.state)
ok_cs = d.handle(1001, {"op": "can_submit", "command": "run"}, 1000)
assert ok_cs["ok"] and ok_cs["project"] == "t" and ok_cs["command"] == "run" and ok_cs["exe"].endswith("/bin/run"), ok_cs
assert d.state == before and d.dirty is False
assert d.handle(1002, {"op": "can_submit", "command": "run"}, 1000)["error"] == "forbidden"
assert d.handle(1001, {"op": "can_submit", "command": "nope"}, 1000)["error"] == "unknown_command"
d.host.ver = 256
assert d.handle(1001, {"op": "can_submit", "command": "run"}, 1000)["error"] == "pid_isolation_unavailable"
d.host.ver = 259
d.host.bad[(ok_cs["exe"], "file")] = "writable"
assert d.handle(1001, {"op": "can_submit", "command": "run"}, 1000)["error"] == "command_not_trusted"
d.host.bad.clear()
d.host.bad[(pol["projects"]["t"]["workdir"], "dir")] = "open"
assert d.handle(1001, {"op": "can_submit", "command": "run"}, 1000)["error"] == "workdir_not_trusted"
d.host.bad.clear()
assert d.state == before and d.dirty is False

# 3. op_window_hold: client UUID, validation, idempotent retry (even at HOLDS_MAX), conflict, release.
cid = "11111111-2222-4333-8444-555555555555"
assert d.handle(1003, {"op": "window_hold", "ttl_s": 60, "allow_running": False, "id": "not-a-uuid"}, 1000)["error"] == "bad_id"
h1 = d.handle(1003, {"op": "window_hold", "ttl_s": 60, "allow_running": False, "id": cid}, 1000)
assert h1["ok"] and h1["id"] == cid and len(d.state["holds"]) == 1
assert d.handle(1003, {"op": "window_hold", "ttl_s": 120, "allow_running": False, "id": cid}, 1010)["id"] == cid
assert len(d.state["holds"]) == 1 and d.state["holds"][0]["expires_at"] == 1130
# Shorter retry does not shrink expiry.
assert d.handle(1003, {"op": "window_hold", "ttl_s": 30, "allow_running": False, "id": cid}, 1010)["ok"] is True
assert d.state["holds"][0]["expires_at"] == 1130
# Different uid or allow_running -> id_conflict.
assert d.handle(0, {"op": "window_hold", "ttl_s": 60, "allow_running": False, "id": cid}, 1010)["error"] == "id_conflict"
assert d.handle(1003, {"op": "window_hold", "ttl_s": 60, "allow_running": True, "id": cid}, 1010)["error"] == "id_conflict"
# Idempotent retry with allow_running=False while slice populated fails jobs_active.
d.host.pop = True
assert d.handle(1003, {"op": "window_hold", "ttl_s": 60, "allow_running": False, "id": cid}, 1010)["error"] == "jobs_active"
d.host.pop = False
# Fill to HOLDS_MAX: idempotent retry on cid still succeeds, a new id hits too_many_holds.
for i in range(mod.HOLDS_MAX - 1):
    assert d.handle(1003, {"op": "window_hold", "ttl_s": 60, "allow_running": True}, 1010)["ok"] is True
assert d.handle(1003, {"op": "window_hold", "ttl_s": 60, "allow_running": False, "id": cid}, 1010)["ok"] is True
assert d.handle(1003, {"op": "window_hold", "ttl_s": 60, "allow_running": True}, 1010)["error"] == "too_many_holds"
# Without id, generates UUIDv7.
d.handle(1003, {"op": "window_release", "id": cid}, 1010)
auto = d.handle(1003, {"op": "window_hold", "ttl_s": 60, "allow_running": True}, 1010)
assert auto["ok"] and mod.JOB_ID_RE.match(auto["id"])
print("OK")
`;
    const r = spawnSync("python3", ["-I", "-c", py, JOBD, JSON.stringify(pol), join(dir, "unit-state")], { encoding: "utf8" });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain("OK");
  });
});
