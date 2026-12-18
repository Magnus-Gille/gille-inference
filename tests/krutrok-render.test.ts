import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";

// Behavioural test of the krutrok render runner (INFER-562): deploy/krutrok-render/dispatch.sh,
// its helpers and the krutrok-render client. systemd-run is a stub that records every unit's
// properties and runs the command directly; BindPaths become symlinks under the test's mount
// root. The mirror is a real bare git repo whose origin is a local repo. The sandbox itself
// (namespaces, BPF, cgroups) is checked on the M5 by `install.sh install|verify` (self-test).
const DIR = resolve("deploy/krutrok-render");
const HAS_TOOLS = ["flock", "git", "numfmt", "python3"].every((c) => spawnSync("sh", ["-c", `command -v ${c}`]).status === 0)
  && process.platform === "linux";
const MIRROR_IPV4_DENY = "127.0.0.0/8 169.254.0.0/16 224.0.0.0/4 10.0.0.0/8 100.64.0.0/10 172.16.0.0/12 192.168.0.0/16";
const DHCP_HOST_ROUTE = "203.0.113.5 via 10.0.0.1 dev eth0 proto dhcp";

const STUBS: Record<string, string> = {
  "systemd-run": `#!/bin/bash
props=() unit="" slice=""
while [ $# -gt 0 ]; do
  case $1 in
    --unit=*) unit=\${1#--unit=}; shift ;;
    --description=*) echo "\${1#--description=}" >>"$STUB_STATE/descriptions"; shift ;;
    --slice=*) slice=\${1#--slice=}; shift ;;
    --service-type=*|--quiet|--wait|--pipe|--collect) shift ;;
    -p) props+=("$2"); shift 2 ;;
    --) shift; break ;;
    *) break ;;
  esac
done
# One write per record: concurrent mirror and job units append to the same file, and three
# separate printf calls could interleave (a unit name landing on another unit's line).
line=$unit; for p in "\${props[@]}"; do line+=$'\\t'"$p"; done
printf '%s\\n' "$line" >>"$STUB_STATE/units"
printf '%s %s\\n' "$unit" "$slice" >>"$STUB_STATE/slices"
for p in "\${props[@]}"; do
  case $p in
    BindPaths=*|BindReadOnlyPaths=*)
      # Simulated as a symlink, and only for mount points inside the test directory.
      v=\${p#*=}
      case $v in *:*) ;; *) continue ;; esac
      src=\${v%%:*}; dst=\${v#*:}
      case $dst in "$STUB_ROOT"/*) ;; *) echo "stub: bind outside the test: $dst" >&2; exit 99 ;; esac
      mkdir -p "$(dirname "$dst")"; rm -f "$dst"; ln -s "$src" "$dst" ;;
  esac
done
echo $$ >"$STUB_STATE/pid.$unit"
exec "$@"
`,
  systemctl: `#!/bin/bash
[ "$1" = stop ] || { echo "systemctl stub: $*" >&2; exit 2; }
shift
for u; do
  echo "stop $u" >>"$STUB_STATE/log"
  pat=\${u%.service}
  for f in "$STUB_STATE"/pid.$pat; do [ -f "$f" ] && kill -TERM "$(cat "$f")" 2>/dev/null; done
done
exit 0
`,
  ip: `#!/bin/bash
printf '%s\\n' "default via 10.0.0.1 dev eth0" "10.0.0.0/24 dev eth0 proto kernel scope link" "local 127.0.0.1 dev lo table local"
if [ -n "\${STUB_EXTRA_ROUTE:-}" ]; then printf '%s\\n' "$STUB_EXTRA_ROUTE"; fi
`,
  df: `#!/bin/bash
# The free-space figure can be forced by the test; otherwise the real df answers.
if [ -f "$STUB_STATE/df-free" ]; then printf 'Filesystem 1K-blocks Used Available Use%% Mounted\\nx 1 1 %s 1%% /\\n' "$(cat "$STUB_STATE/df-free")"; exit 0; fi
exec /bin/df "$@"
`,
  // The M5 job queue client (INFER-604): lease answers are scripted through files in STUB_STATE.
  "m5-job": `#!/bin/bash
echo "$*" >>"$STUB_STATE/m5-job"
# A queue that does not answer (daemon restarting): no output, exit 3 like the real client.
if [ -f "$STUB_STATE/lease-silent" ]; then exit 3; fi
case $1 in
  lease-enqueue)
    # A refusal can name another lease (lease_busy names the earlier job's): never this job's.
    if [ -f "$STUB_STATE/lease-refuse" ]; then printf '{"ok": false, "error": "%s", "id": "0190a1b2-c3d4-7e5f-8a9b-000000000000"}\\n' "$(cat "$STUB_STATE/lease-refuse")"; exit 1; fi
    echo '{"ok": true, "id": "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b"}' ;;
  lease-status)
    st=granted; [ ! -f "$STUB_STATE/lease-state" ] || st=$(cat "$STUB_STATE/lease-state")
    printf '{"ok": true, "state": "%s", "blocked": %s}\\n' "$st" "$([ "$st" = queued ] && echo '"no_free_slot"' || echo null)" ;;
  lease-release) echo '{"ok": true}' ;;
  *) echo '{"ok": false, "error": "stub"}'; exit 1 ;;
esac
`,
  install: `#!/bin/bash
args=()
while [ $# -gt 0 ]; do case $1 in -o|-g) shift 2 ;; *) args+=("$1"); shift ;; esac; done
exec /usr/bin/install "\${args[@]}"
`,
};

describe("krutrok render scripts and the uutils install on Ubuntu 26.04", () => {
  // uutils `install` fails with "No such file or directory" when its source is /dev/stdin backed by a
  // Bash here-document or here-string, or a device node (seen on the M5 during INFER-562). The scripts
  // write files through put_file (temporary plus rename) instead.
  it("sandbox.sh unpacks the source without GNU tar -x (openat2 answers ENOSYS under RestrictSUIDSGID)", () => {
    const src = readFileSync(join(DIR, "sandbox.sh"), "utf8");
    const offenders = src.split("\n").filter((l) => !l.trimStart().startsWith("#") && /\btar\b[^|;&]*\s(-[a-zA-Z]*x|x[a-zA-Z]*\b|--extract)/.test(l));
    expect(offenders).toEqual([]);
  });

  it.each(["install.sh", "dispatch.sh"])("%s never gives install a stdin or device source", (name) => {
    const src = readFileSync(join(DIR, name), "utf8");
    const offenders = src.split("\n").filter((l) => !l.trimStart().startsWith("#") && /\binstall\b[^|;&]*\/dev\/(stdin|null|zero)/.test(l));
    expect(offenders).toEqual([]);
  });
});

describe("krutrok mirror route preflight", () => {
  function checkRoute(route: string) {
    const root = mkdtempSync(join(tmpdir(), "krutrok-mirror-route-"));
    try {
      writeFileSync(join(root, "ip"), STUBS.ip, { mode: 0o755 });
      return spawnSync("python3", ["-I", join(DIR, "job.py"), "routes", MIRROR_IPV4_DENY], {
        env: { PATH: `${root}:${process.env.PATH ?? "/usr/bin:/bin"}`, STUB_EXTRA_ROUTE: route },
        encoding: "utf8",
        timeout: 5000,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("generates the mirror address filter with explicit IPv4 and IPv6 prefixes", () => {
    const installer = readFileSync(join(DIR, "install.sh"), "utf8");
    expect(installer).toContain(`\nBLOCKED_V4='${MIRROR_IPV4_DENY}'\n`);
    expect(installer).toContain("\nMIRROR_DENY='$BLOCKED_V4 ::/0'\n");
  });

  it("accepts a plain DHCP host route via a matching main default gateway", () => {
    const result = checkRoute(DHCP_HOST_ROUTE);
    expect(result.status, result.stderr).toBe(0);
  });

  it.each([
    "203.0.113.5 via 10.0.0.9 dev eth0 proto dhcp",
    "203.0.113.5 via 10.0.0.1 dev wg0 proto dhcp",
    "203.0.113.5 dev eth0 scope link proto dhcp",
    "203.0.113.0/24 via 10.0.0.1 dev eth0 proto dhcp",
    `${DHCP_HOST_ROUTE} table 52`,
    `${DHCP_HOST_ROUTE} nhid 8`,
    `${DHCP_HOST_ROUTE} nexthop via 10.0.0.2 dev eth0 weight 1`,
    `local ${DHCP_HOST_ROUTE}`,
    "default via 10.0.0.9 dev wg0 table 52\n203.0.113.5 via 10.0.0.9 dev wg0 proto dhcp",
    "default via inet6 2001:db8::1 dev wg0\n203.0.113.5 via inet6 2001:db8::2 dev wg0 proto dhcp",
    "default tos 0x10 via 10.0.0.9 dev wg0\n203.0.113.5 via 10.0.0.9 dev wg0 proto dhcp",
  ])("rejects a route outside the mirror's filter: %s", (route) => {
    const result = checkRoute(route);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("route not covered by the mirror filter");
  });
});

let T: string;
let env: NodeJS.ProcessEnv;
let origin: string;

function sh(cmd: string, cwd?: string): string {
  const r = spawnSync("bash", ["-c", cmd], { cwd, env, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${cmd}: ${r.stderr}`);
  return r.stdout;
}

function conf(extra: Record<string, string> = {}): void {
  const s = join(T, "state");
  const values: Record<string, string> = {
    STATE: s, INCOMING: `${s}/incoming`, JOBS: `${s}/jobs`, SPOOL: `${s}/spool`, CACHES: `${s}/cache`,
    MIRROR: `${s}/mirror.git`, MIRROR_MNT: join(T, "mnt/krutrok-mirror"), LIB: DIR, ETC: join(T, "etc"), BIN: join(T, "bin"),
    TEMPLATES: join(T, "templates"), TEMPLATES_NAME: "4.7.2.stable", JOB_USER: "krutrok-job",
    MIRROR_USER: "krutrok-mirror", GROUP: "krutrok-render", SLICE: "m5jobs-krrender.slice",
    JOBS_CLIENT: join(T, "path/m5-job"), LEASE_NAME: "krrender", LEASE_GIB: "5", LEASE_WAIT: "10",
    SELFTEST_SLICE: "krselftest.slice",
    MNT: join(T, "mnt/krutrok"), SPEC_MNT: join(T, "mnt/krutrok-spec"), MEMINFO: join(T, "meminfo"),
    MEMORY_MAX: "1G", MEMORY_RESERVE_KB: "1024", DISK_RESERVE_KB: "1", TASKS_MAX: "64", FILE_MAX: "1G",
    LOG_MAX: "100000", RESULT_MAX: "10000000", MAX_ENTRIES: "100", SRC_MAX: "10000000",
    PATCH_MAX: "100000", SPEC_MAX: "100000", MAX_CACHES: "8", KEEP_HOURS: "48", MAX_QUEUE: "20",
    BLOCKED_V4: `'${MIRROR_IPV4_DENY}'`, ADMISSION_WAIT: "10", INODE_RESERVE: "1", TMP_MAX: "64M", CACHE_MAX_KB: "100000", HIDE: "'-/mnt -/srv'", MIRROR_DENY: `'${MIRROR_IPV4_DENY} ::/0'`, MIRROR_RESOLV: join(T, "mnt/resolv.conf"),
    PROBE_ADDRS: "'127.0.0.1:1'", ...extra,
  };
  writeFileSync(join(T, "render.conf"), Object.entries(values).map(([k, v]) => `${k}=${v}\n`).join(""));
}

function spec(s: unknown, patch?: string): string {
  writeFileSync(join(T, "job.json"), JSON.stringify(s));
  if (patch !== undefined) writeFileSync(join(T, "job.patch"), patch);
  return sh(`krutrok-render submit ${join(T, "job.json")}${patch !== undefined ? " " + join(T, "job.patch") : ""}`).trim();
}

function dispatch(): { status: number | null; stderr: string } {
  const r = spawnSync("bash", [join(DIR, "dispatch.sh")], { env, encoding: "utf8", timeout: 60_000 });
  return { status: r.status, stderr: r.stderr };
}

function status(id: string): { state: string; detail: string; commit: string; steps: { tool: string; exit: number }[]; result_bytes: number | null } {
  return JSON.parse(readFileSync(join(T, "state/jobs", id, "status.json"), "utf8"));
}

function units(): string[][] {
  const f = join(T, "stub/units");
  return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").map((l) => l.split("\t")) : [];
}

describe.skipIf(!HAS_TOOLS)("krutrok render runner (INFER-562)", () => {
  beforeEach(() => {
    T = mkdtempSync(join(tmpdir(), "krutrok-render-"));
    for (const d of ["stub", "path", "etc", "bin", "templates", "state/incoming", "state/jobs", "state/spool", "state/cache"]) {
      mkdirSync(join(T, d), { recursive: true });
    }
    for (const [name, body] of Object.entries(STUBS)) {
      writeFileSync(join(T, "path", name), body);
      chmodSync(join(T, "path", name), 0o755);
    }
    symlinkSync(join(DIR, "krutrok-render"), join(T, "path", "krutrok-render"));
    writeFileSync(join(T, "meminfo"), "MemTotal: 100000000 kB\nMemAvailable: 90000000 kB\n");
    writeFileSync(join(T, "etc/verified"), "");
    writeFileSync(join(T, "etc/tools.json"), JSON.stringify({ sh: "/bin/sh", bash: "/bin/bash", python3: "/usr/bin/python3" }));
    env = {
      PATH: `${join(T, "path")}:/usr/bin:/bin`, STUB_STATE: join(T, "stub"), STUB_ROOT: T, POLL: "0.05",
      KRUTROK_RENDER_CONF: join(T, "render.conf"), HOME: T, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    };
    conf();
    origin = join(T, "origin");
    sh(`git init -q -b main ${origin} && cd ${origin} && echo base >file.txt && mkdir -p game && echo scene >game/scene.txt`
      + ` && git add . && git -c user.name=t -c user.email=t@t commit -qm base`);
    sh(`git init -q --bare ${join(T, "state/mirror.git")} && git -C ${join(T, "state/mirror.git")} remote add origin ${origin}`);
  });
  afterEach(() => rmSync(T, { recursive: true, force: true }));

  const head = () => sh(`git -C ${origin} rev-parse HEAD`).trim();

  it("runs a multi-step job from a branch in one work tree and returns out/ as a tar", () => {
    const id = spec({
      commit: "main",
      steps: [
        { argv: ["sh", "-c", "cat file.txt; mkdir -p \"$KRUTROK_OUT\"/frames; echo built >build.txt"] },
        { argv: ["python3", "-c", "import os; print(open('build.txt').read().strip(), os.getcwd().endswith('/work/src'))"] },
        { argv: ["bash", "-c", "cp build.txt \"$KRUTROK_OUT\"/frames/f1.png; ls -l \"$HOME\"/.local/share/godot/export_templates"] },
      ],
    });
    expect(id).toMatch(/^[0-9]{8}-[0-9]{6}-[0-9a-f]{8}$/);
    expect(JSON.parse(sh(`krutrok-render status ${id}`)).state).toBe("queued");
    const r = dispatch();
    expect(r.status, r.stderr).toBe(0);
    const s = status(id);
    expect(s.state).toBe("done");
    expect(s.commit).toBe(head());
    expect(s.steps.map((x) => [x.tool, x.exit])).toEqual([["sh", 0], ["python3", 0], ["bash", 0]]);
    const log = sh(`krutrok-render log ${id}`);
    expect(log).toContain("base");
    expect(log).toContain("built True");
    expect(log).toContain("4.7.2.stable ->");
    // The sandbox reads the step files as another user through a read-only bind.
    expect(units().find((u) => u[0].endsWith("-s1"))).toContain(`BindReadOnlyPaths=${join(T, "state/spool", id)}:${join(T, "mnt/krutrok-spec")}`);
    // Unit descriptions (journal Started/Finished lines) carry only the unit name, never the ref.
    const descriptions = readFileSync(join(T, "stub", "descriptions"), "utf8").trim().split("\n");
    expect(descriptions.length).toBeGreaterThan(0);
    for (const d of descriptions) expect(d).toMatch(/^krutrok-render krutrok-render-[a-z0-9-]+$/);
    const tar = sh(`krutrok-render result ${id}`).trim();
    expect(sh(`tar -tf ${tar} | sort`)).toContain("./frames/f1.png");
    // The work tree is gone; the queue is empty; the spool is clean.
    expect(existsSync(join(T, "state/cache/default/work"))).toBe(false);
    expect(sh(`ls -A ${join(T, "state/incoming")} ${join(T, "state/spool")}`).trim()).toBe(`${join(T, "state/incoming")}:\n\n${join(T, "state/spool")}:`);
  });

  it("starts every job unit in the sandbox and every mirror unit with the address filter", () => {
    env.STUB_EXTRA_ROUTE = DHCP_HOST_ROUTE;
    const id = spec({ commit: head(), steps: [{ argv: ["sh", "-c", "true"] }] });
    expect(dispatch().status).toBe(0);
    expect(status(id).state).toBe("done");
    const all = units();
    const job = all.filter((u) => u.includes("User=krutrok-job"));
    const mirror = all.filter((u) => u.includes("User=krutrok-mirror"));
    expect(job.map((u) => u[0])).toEqual([`krutrok-render-${id}-prep`, `krutrok-render-${id}-restore`, `krutrok-render-${id}-s1`, `krutrok-render-${id}-pkg`, `krutrok-render-${id}-clean`]);
    expect(mirror.length).toBeGreaterThan(0);
    expect(job.length + mirror.length).toBe(all.length);
    for (const u of job) {
      for (const p of ["PrivateNetwork=yes", "IPAddressDeny=any", "RestrictAddressFamilies=AF_UNIX", "PrivateDevices=yes",
        "DevicePolicy=closed", "ProtectSystem=strict", "ProtectHome=yes", "TemporaryFileSystem=/run", "NoNewPrivileges=yes",
        "CapabilityBoundingSet=", "MemorySwapMax=0", "OOMScoreAdjust=1000", "IOSchedulingClass=idle"]) {
        expect(u, `${u[0]} ${p}`).toContain(p);
      }
      expect(u.filter((p) => p.startsWith("ReadWritePaths"))).toEqual([]);
    }
    for (const u of mirror) {
      for (const p of ["RestrictAddressFamilies=AF_INET", `IPAddressDeny=${MIRROR_IPV4_DENY} ::/0`, `BindReadOnlyPaths=${join(T, "etc/mirror/resolv.conf")}:${join(T, "mnt/resolv.conf")}`, "ProtectHome=yes", "PrivateDevices=yes", "TemporaryFileSystem=/run"]) {
        expect(u, `${u[0]} ${p}`).toContain(p);
      }
      // No loopback exception: the resolver stub would also reach services listening on 0.0.0.0.
      expect(u.filter((p) => p.startsWith("IPAddressAllow"))).toEqual([]);
    }
  });

  it("applies an unpushed patch inside the sandbox", () => {
    const patch = "diff --git a/file.txt b/file.txt\n--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-base\n+patched\n";
    const id = spec({ commit: head(), steps: [{ argv: ["sh", "-c", "cat file.txt"] }] }, patch);
    expect(dispatch().status).toBe(0);
    expect(status(id).state).toBe("done");
    expect(sh(`krutrok-render log ${id}`)).toContain("patched");
    expect(units().map((u) => u[0])).toContain(`krutrok-render-${id}-patch`);
  });

  it("fails a job whose patch does not apply, without running any step", () => {
    const id = spec({ commit: head(), steps: [{ argv: ["sh", "-c", "echo SHOULD-NOT-RUN"] }] }, "not a patch\n");
    expect(dispatch().status).toBe(0);
    expect(status(id).state).toBe("failed");
    expect(status(id).detail).toContain("patch does not apply");
    expect(sh(`krutrok-render log ${id}`)).not.toContain("SHOULD-NOT-RUN");
  });

  it("stops at the first failing step, reports its exit code and still returns partial output", () => {
    const id = spec({ commit: head(), steps: [
      { argv: ["sh", "-c", "mkdir -p \"$KRUTROK_OUT\" && echo partial >\"$KRUTROK_OUT\"/p.txt"] },
      { argv: ["sh", "-c", "exit 3"] },
      { argv: ["sh", "-c", "echo SHOULD-NOT-RUN"] },
    ] });
    expect(dispatch().status).toBe(0);
    const s = status(id);
    expect(s.state).toBe("failed");
    expect(s.detail).toBe("step 2 (sh) exited with 3");
    expect(s.steps.map((x) => x.exit)).toEqual([0, 3]);
    expect(sh(`krutrok-render log ${id}`)).not.toContain("SHOULD-NOT-RUN");
    expect(sh(`tar -tf ${join(T, "state/jobs", id, "result.tar")}`)).toContain("./p.txt");
  });

  it("cancels a running job", async () => {
    const id = spec({ commit: head(), steps: [{ argv: ["sh", "-c", "echo started; exec sleep 30"] }, { argv: ["sh", "-c", "echo SHOULD-NOT-RUN"] }] });
    const child = spawn("bash", [join(DIR, "dispatch.sh")], { env, stdio: "ignore" });
    const done = new Promise<number | null>((ok) => child.on("exit", ok));
    const t0 = Date.now();
    while (!(existsSync(join(T, "state/jobs", id, "status.json")) && status(id).state === "running")) {
      if (Date.now() - t0 > 20_000) throw new Error("job never started");
      await new Promise((ok) => setTimeout(ok, 100));
    }
    sh(`krutrok-render cancel ${id}`);
    expect(await done).toBe(0);
    expect(Date.now() - t0).toBeLessThan(20_000);
    const s = status(id);
    expect(s.state).toBe("cancelled");
    expect(s.steps).toHaveLength(1);
    expect(readFileSync(join(T, "stub/log"), "utf8")).toContain(`stop krutrok-render-${id}-*.service`);
    expect(existsSync(join(T, "state/jobs", id, "result.tar"))).toBe(false);
    expect(existsSync(join(T, "state/incoming", `${id}.cancel`))).toBe(false);
  }, 30_000);

  it("stops a job when free memory falls below the reserve (production first)", async () => {
    const id = spec({ commit: head(), steps: [{ argv: ["sh", "-c", "exec sleep 30"] }] });
    const child = spawn("bash", [join(DIR, "dispatch.sh")], { env, stdio: "ignore" });
    const done = new Promise<number | null>((ok) => child.on("exit", ok));
    const t0 = Date.now();
    while (!(existsSync(join(T, "state/jobs", id, "status.json")) && status(id).state === "running")) {
      if (Date.now() - t0 > 20_000) throw new Error("job never started");
      await new Promise((ok) => setTimeout(ok, 100));
    }
    writeFileSync(join(T, "meminfo"), "MemAvailable: 10 kB\n");
    expect(await done).toBe(0);
    expect(status(id)).toMatchObject({ state: "failed", detail: "stopped: production needs the memory" });
  }, 30_000);

  it("keeps persisted paths between jobs with the same cache key, and not across keys", () => {
    const write = { argv: ["sh", "-c", "mkdir -p .godot && echo warm >.godot/imported"] };
    const read = { argv: ["sh", "-c", "cat .godot/imported 2>/dev/null || echo cold"] };
    spec({ commit: head(), cache: "art", persist: [".godot"], steps: [write] });
    expect(dispatch().status).toBe(0);
    const same = spec({ commit: head(), cache: "art", persist: [".godot"], steps: [read] });
    const other = spec({ commit: head(), cache: "other", persist: [".godot"], steps: [read] });
    expect(dispatch().status).toBe(0);
    expect(sh(`krutrok-render log ${same}`)).toContain("warm");
    expect(sh(`krutrok-render log ${other}`)).toContain("cold");
  }, 30_000);

  it.each([
    [{ commit: "main", steps: [{ argv: ["rm", "-rf", "/"] }] }, "tool must be one of"],
    [{ commit: "main", steps: [] }, "steps must be a list"],
    [{ commit: "-x", steps: [{ argv: ["sh"] }] }, "commit must be"],
    [{ commit: "a..b", steps: [{ argv: ["sh"] }] }, "commit must be"],
    [{ commit: "main", persist: ["../x"], steps: [{ argv: ["sh"] }] }, "persist must be"],
    [{ commit: "main", persist: ["a/./b"], steps: [{ argv: ["sh"] }] }, "persist must be"],
    [{ commit: "main", cache: "../x", steps: [{ argv: ["sh"] }] }, "cache must match"],
    [{ commit: "main", timeout_s: 99999, steps: [{ argv: ["sh"] }] }, "timeout_s"],
    [{ commit: "main", steps: [{ argv: ["sh"], timeout_s: true }] }, "timeout_s"],
    [{ commit: "main", steps: [{ argv: ["sh", 1] }] }, "every argument must be a string"],
    [{ commit: "main", steps: [{ argv: ["sh"] }], secret_key_name: 1 }, "1 unknown key(s)"],
    [{ commit: "main\n", steps: [{ argv: ["sh"] }] }, "commit must be"],
    [{ commit: "main", cache: "art\n", steps: [{ argv: ["sh"] }] }, "cache must match"],
    [{ commit: "main", persist: [".godot\n"], steps: [{ argv: ["sh"] }] }, "persist must be"],
    [[1, 2], "must be an object"],
  ])("rejects an invalid spec %#", (s, why) => {
    const id = spec(s);
    expect(dispatch().status).toBe(0);
    expect(status(id).state).toBe("rejected");
    expect(status(id).detail).toContain(why);
    expect(units()).toEqual([]);
  });

  it("writes the step files that the sandbox user reads as world-readable, and nothing else", () => {
    writeFileSync(join(T, "job.json"), JSON.stringify({ commit: "main", steps: [{ argv: ["sh", "-c", "x"] }] }));
    mkdirSync(join(T, "out"));
    sh(`umask 077; python3 -I ${join(DIR, "job.py")} validate ${join(T, "job.json")} ${join(T, "out")} ${join(T, "etc/tools.json")}`);
    const mode = (f: string) => (statSync(join(T, "out", f)).mode & 0o777).toString(8);
    expect(mode("step-1.json")).toBe("644");
    expect(mode("persist.txt")).toBe("644");
    expect(readFileSync(join(T, "out/meta"), "utf8")).toBe("COMMIT=main\nCACHE_KEY=default\nJOB_TIMEOUT=3600\nNSTEPS=1\nSTEP_TIMEOUT_1=1800\nSTEP_TOOL_1=sh\n");
  });

  it("refuses a patch that is a link instead of a plain file", () => {
    const id = spec({ commit: head(), steps: [{ argv: ["sh", "-c", "true"] }] });
    symlinkSync("/etc/hostname", join(T, "state/incoming", `${id}.patch`));
    expect(dispatch().status).toBe(0);
    expect(status(id)).toMatchObject({ state: "rejected" });
    expect(status(id).detail).toContain("cannot open");
    expect(units()).toEqual([]);
  });

  it("fails a job whose commit is not in the repo", () => {
    const id = spec({ commit: "0".repeat(40), steps: [{ argv: ["sh", "-c", "true"] }] });
    expect(dispatch().status).toBe(0);
    expect(status(id)).toMatchObject({ state: "failed", detail: `commit ${"0".repeat(40)} is not in the repo` });
  });

  it("caps the log and the result", () => {
    conf({ LOG_MAX: "2000", RESULT_MAX: "5000" });
    const id = spec({ commit: head(), steps: [{ argv: ["sh", "-c", "head -c 100000 /dev/zero | tr '\\\\0' x; mkdir -p \"$KRUTROK_OUT\"; head -c 20000 /dev/urandom >\"$KRUTROK_OUT\"/big"] }] });
    expect(dispatch().status).toBe(0);
    const s = status(id);
    expect(s.state).toBe("failed");
    expect(s.detail).toContain("log truncated at 2000 bytes");
    expect(s.detail).toContain("no result");
    expect(readFileSync(join(T, "state/jobs", id, "log")).length).toBeLessThanOrEqual(2000);
    expect(existsSync(join(T, "state/jobs", id, "result.tar"))).toBe(false);
  });

  it("discards interrupted output and marks the old job failed", () => {
    const old = join(T, "state/jobs/old-job");
    mkdirSync(old);
    writeFileSync(join(old, "result.tar"), "uncommitted");
    writeFileSync(join(old, "result.tar.partial"), "uncommitted");
    writeFileSync(join(old, "status.json"), JSON.stringify({ id: "old-job", state: "packaging", commit: "abc", steps: [{ tool: "sh", exit: 0, seconds: 1 }] }));
    expect(dispatch().status).toBe(0);
    expect(status("old-job")).toMatchObject({ state: "failed", commit: "abc" });
    expect(status("old-job").detail).toContain("interrupted");
    expect(existsSync(join(old, "result.tar"))).toBe(false);
    expect(existsSync(join(old, "result.tar.partial"))).toBe(false);
    expect(readFileSync(join(T, "stub/log"), "utf8")).toContain("stop m5jobs-krrender.slice");
  });

  it("removes queue entries it will not run, so the path unit does not keep restarting it", () => {
    const q = join(T, "state/incoming");
    writeFileSync(join(q, "Bad_Name.json"), "{}");
    writeFileSync(join(q, ".hidden.json"), "{}");
    mkdirSync(join(q, "dir-job.json"));
    symlinkSync("/etc/hostname", join(q, "link-job.json"));
    writeFileSync(join(q, ".abcd1234.tmp"), "a client still writing");
    expect(dispatch().status).toBe(0);
    expect(units()).toEqual([]);
    expect(sh(`ls -A ${q}`).trim()).toBe(".abcd1234.tmp");
    expect(sh(`ls ${join(T, "state/jobs")}`).trim()).toBe("");
  });

  it("finishes a job even when its queue entries were replaced by directories", () => {
    const id = spec({ commit: head(), steps: [{ argv: ["sh", "-c", "true"] }] });
    mkdirSync(join(T, "state/incoming", `${id}.cancel`));
    expect(dispatch().status).toBe(0);
    expect(status(id).state).toBe("cancelled");
    expect(existsSync(join(T, "state/incoming", `${id}.cancel`))).toBe(false);
  });

  it("creates the cancel marker without following an existing link", () => {
    const id = spec({ commit: head(), steps: [{ argv: ["sh", "-c", "true"] }] });
    writeFileSync(join(T, "victim"), "keep me");
    symlinkSync(join(T, "victim"), join(T, "state/incoming", `${id}.cancel`));
    sh(`krutrok-render cancel ${id}`);
    expect(readFileSync(join(T, "victim"), "utf8")).toBe("keep me");
  });

  it("refuses an output root that is a link (the entry cap would not hold)", () => {
    const id = spec({ commit: head(), steps: [{ argv: ["sh", "-c", "rm -rf \"$KRUTROK_OUT\" && mkdir -p ../many && ln -s ../many \"$KRUTROK_OUT\""] }] });
    expect(dispatch().status).toBe(0);
    expect(status(id).state).toBe("failed");
    expect(status(id).detail).toContain("no result");
  });

  it("does not package after a stop, and drops caches over the byte limit", () => {
    conf({ CACHE_MAX_KB: "50" });
    const id = spec({ commit: head(), cache: "big", steps: [{ argv: ["sh", "-c", "head -c 200000 /dev/zero >\"$HOME\"/blob"] }] });
    expect(dispatch().status).toBe(0);
    expect(status(id).state).toBe("done");
    expect(existsSync(join(T, "state/cache/big"))).toBe(false);
  });

  it("self-test is inconclusive when no protected address is live from the host", () => {
    conf({ PROBE_ADDRS: "'127.0.0.1:1'" });
    const r = spawnSync("bash", [join(DIR, "dispatch.sh"), "--self-test"], { env, encoding: "utf8", timeout: 60_000 });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("INCONCLUSIVE");
  });

  it("self-test fails when the probe runs outside a sandbox (negative control)", async () => {
    // The stub does not create mount namespaces. Keep the recursive socket scan inside its
    // fixture, while leaving direct socket and tool probes running the same code.
    const sandboxFind = join(T, "bin/find");
    writeFileSync(sandboxFind, `#!/bin/bash
if [ "$1" = / ]; then
  shift
  exec /usr/bin/find "$STUB_ROOT" "$@"
fi
exec /usr/bin/find "$@"
`);
    chmodSync(sandboxFind, 0o755);
    const server = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const port = (server.address() as AddressInfo).port;
    conf({ PROBE_ADDRS: `'127.0.0.1:1 127.0.0.1:${port}'` });
    let r: { status: number | null; stdout: string; stderr: string };
    try {
      r = await new Promise<typeof r>((resolve, reject) => {
        const c = spawn("bash", [join(DIR, "dispatch.sh"), "--self-test"], { env, timeout: 60_000 });
        let stdout = "", stderr = "";
        c.stdout.on("data", (d) => (stdout += d));
        c.stderr.on("data", (d) => (stderr += d));
        c.on("error", reject);
        c.on("close", (status) => resolve({ status, stdout, stderr }));
      });
    } finally {
      server.close();
    }
    expect(r.stdout).toContain(`LEAK 127.0.0.1:${port} accepts connections`);
    expect(r.stdout).not.toContain("127.0.0.1:1 ");
    expect(r.status).not.toBe(0);
    expect(r.stdout).toMatch(/^LEAK socket family AF_INET$/m);
    expect(r.stdout).toMatch(/^TOOL godot does not start$/m);
    expect(r.stdout.match(/^probe-done$/gm)).toHaveLength(2);
    expect(r.stderr).toContain("self-test failed");
    expect(existsSync(join(T, "state/cache/_selftest"))).toBe(false);
  }, 120_000);

  it("fails a job before the mirror runs when a host route leaves the mirror's denied ranges", () => {
    conf({ BLOCKED_V4: "'192.168.0.0/16'" });
    const id = spec({ commit: head(), steps: [{ argv: ["sh", "-c", "true"] }] });
    expect(dispatch().status).toBe(0);
    expect(status(id)).toMatchObject({ state: "failed", detail: "a host route lies outside the mirror's filter" });
    expect(units()).toEqual([expect.arrayContaining([`krutrok-render-${id}-clean`])]);
  });

  it("runs nothing while admission is closed (no verification marker)", () => {
    rmSync(join(T, "etc/verified"));
    const id = spec({ commit: head(), steps: [{ argv: ["sh", "-c", "true"] }] });
    expect(dispatch().status).toBe(0);
    expect(units()).toEqual([]);
    expect(existsSync(join(T, "state/incoming", `${id}.json`))).toBe(true);
  });

  it("keeps a queued job's patch and cancel past the orphan expiry", () => {
    const id = spec({ commit: head(), steps: [{ argv: ["sh", "-c", "cat file.txt"] }] },
      "diff --git a/file.txt b/file.txt\n--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-base\n+patched\n");
    writeFileSync(join(T, "state/incoming", "orphan.patch"), "x");
    sh(`touch -d '2 days ago' ${join(T, "state/incoming", `${id}.patch`)} ${join(T, "state/incoming", "orphan.patch")}`);
    expect(dispatch().status).toBe(0);
    expect(sh(`krutrok-render log ${id}`)).toContain("patched");
    expect(existsSync(join(T, "state/incoming", "orphan.patch"))).toBe(false);
  });

  it("drops the cache of a job stopped for disk space", async () => {
    const id = spec({ commit: head(), cache: "hog", steps: [{ argv: ["sh", "-c", "echo x >\"$HOME\"/blob; exec sleep 30"] }] });
    const child = spawn("bash", [join(DIR, "dispatch.sh")], { env, stdio: "ignore" });
    const done = new Promise<number | null>((ok) => child.on("exit", ok));
    const t0 = Date.now();
    while (!(existsSync(join(T, "state/jobs", id, "status.json")) && status(id).state === "running")) {
      if (Date.now() - t0 > 20_000) throw new Error("job never started");
      await new Promise((ok) => setTimeout(ok, 100));
    }
    writeFileSync(join(T, "stub/df-free"), "0");
    expect(await done).toBe(0);
    expect(status(id)).toMatchObject({ state: "failed", detail: "stopped: free disk fell below the reserve" });
    expect(existsSync(join(T, "state/cache/hog"))).toBe(false);
  }, 30_000);

  it("refuses a full queue and unknown ids in the client", () => {
    conf({ MAX_QUEUE: "1" });
    spec({ commit: "main", steps: [{ argv: ["sh"] }] });
    expect(() => spec({ commit: "main", steps: [{ argv: ["sh"] }] })).toThrow(/queue is full/);
    expect(() => sh("krutrok-render status ../etc")).toThrow(/usage/);
    expect(() => sh("krutrok-render cancel nosuchjob")).toThrow(/unknown job/);
  });

  // INFER-604 PR 3b: a job runs only under a slot of the M5 job queue (lease `krrender`).
  const queueCalls = () => (existsSync(join(T, "stub/m5-job")) ? readFileSync(join(T, "stub/m5-job"), "utf8").trim().split("\n") : []);
  const LEASE = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";

  it("takes a job-queue lease before the first unit, runs every unit in the lease's slice and gives the lease back", () => {
    const id = spec({ commit: head(), steps: [{ argv: ["sh", "-c", "echo hi"] }] });
    const r = dispatch();
    expect(r.status, r.stderr).toBe(0);
    expect(status(id).state).toBe("done");
    const calls = queueCalls();
    expect(calls[0]).toBe("lease-enqueue krrender --mem 5");
    expect(calls).toContain(`lease-status ${LEASE}`);
    expect(calls.at(-1)).toBe(`lease-release ${LEASE}`);
    const slices = readFileSync(join(T, "stub/slices"), "utf8").trim().split("\n");
    expect(slices.length).toBeGreaterThan(0);
    for (const l of slices) expect(l).toMatch(/ m5jobs-krrender\.slice$/);
  });

  it("refuses a job the queue will not take, without starting any unit", () => {
    writeFileSync(join(T, "stub/lease-refuse"), "holder_not_running");
    const id = spec({ commit: head(), steps: [{ argv: ["sh", "-c", "echo hi"] }] });
    expect(dispatch().status).toBe(0);
    expect(status(id)).toMatchObject({ state: "rejected", detail: expect.stringContaining("M5 job queue did not take the job (holder_not_running)") });
    expect(units()).toEqual([]);
  });

  it("waits in the queue with the queue's reason, and gives the slot back when cancelled", async () => {
    writeFileSync(join(T, "stub/lease-state"), "queued");
    conf({ LEASE_WAIT: "60" });
    const id = spec({ commit: head(), steps: [{ argv: ["sh", "-c", "echo hi"] }] });
    const child = spawn("bash", [join(DIR, "dispatch.sh")], { env, stdio: "ignore" });
    const done = new Promise<number | null>((ok) => child.on("exit", ok));
    const t0 = Date.now();
    while (!(existsSync(join(T, "state/jobs", id, "status.json")) && status(id).state === "waiting"
        && status(id).detail.includes("M5 job queue"))) {
      if (Date.now() - t0 > 20_000) throw new Error("job never waited in the queue");
      await new Promise((ok) => setTimeout(ok, 100));
    }
    expect(status(id).detail).toBe("in the M5 job queue (no_free_slot)");
    sh(`krutrok-render cancel ${id}`);
    expect(await done).toBe(0);
    expect(status(id).state).toBe("cancelled");
    expect(units()).toEqual([]);
    expect(queueCalls().at(-1)).toBe(`lease-release ${LEASE}`);
  }, 30_000);

  it("never takes the earlier job's lease from a lease_busy refusal", () => {
    writeFileSync(join(T, "stub/lease-refuse"), "lease_busy");
    const id = spec({ commit: head(), steps: [{ argv: ["sh", "-c", "echo hi"] }] });
    expect(dispatch().status).toBe(0);
    expect(status(id)).toMatchObject({ state: "rejected", detail: expect.stringContaining("(lease_busy)") });
    expect(units()).toEqual([]);
    expect(queueCalls().filter((c) => c.startsWith("lease-status"))).toEqual([]);
    expect(readFileSync(join(T, "stub/log"), "utf8")).toContain("stop m5jobs-krrender.slice");
  });

  it("runs a submission that an interrupted earlier run had put back in the queue", () => {
    const id = spec({ commit: head(), steps: [{ argv: ["sh", "-c", "echo hi"] }] });
    mkdirSync(join(T, "state/jobs", id));
    writeFileSync(join(T, "state/jobs", id, "status.json"), JSON.stringify({ id, state: "waiting", detail: "x" }));
    writeFileSync(join(T, "state/jobs", id, ".requeued"), "");
    expect(dispatch().status).toBe(0);
    expect(status(id).state).toBe("done");
  });

  it("finishes a requeue that was interrupted before the spec was back, and then runs the job", () => {
    const id = "20261218-010203-abcdef01";
    const job = JSON.stringify({ commit: head(), steps: [{ argv: ["sh", "-c", "echo hi"] }] });
    mkdirSync(join(T, "state/jobs", id));
    writeFileSync(join(T, "state/jobs", id, "status.json"), JSON.stringify({ id, state: "waiting", detail: "x" }));
    writeFileSync(join(T, "state/jobs", id, ".requeued"), "1797000000\n");
    mkdirSync(join(T, "state/spool", id));
    writeFileSync(join(T, "state/spool", id, "job.json"), job);
    expect(dispatch().status).toBe(0);
    expect(status(id).state).toBe("done");
  });

  it("stops before recovery when an interrupted requeue cannot be finished, keeping the spool", () => {
    const id = "20261218-010203-abcdef02";
    mkdirSync(join(T, "state/jobs", id));
    writeFileSync(join(T, "state/jobs", id, "status.json"), JSON.stringify({ id, state: "waiting", detail: "x" }));
    writeFileSync(join(T, "state/jobs", id, ".requeued"), "1797000000\n");
    mkdirSync(join(T, "state/spool", id));
    writeFileSync(join(T, "state/spool", id, "job.json"), "{}");
    writeFileSync(join(T, "path/install"), "#!/bin/bash\nexit 1\n");  // staging fails (e.g. disk full)
    expect(dispatch().status).toBe(1);
    expect(readFileSync(join(T, "state/spool", id, "job.json"), "utf8")).toBe("{}");
    expect(status(id).state).toBe("waiting");
  });

  it("rejects a job that found no slot within LEASE_WAIT and gives its place back", () => {
    writeFileSync(join(T, "stub/lease-state"), "queued");
    conf({ LEASE_WAIT: "0" });
    const id = spec({ commit: head(), steps: [{ argv: ["sh", "-c", "echo hi"] }] });
    expect(dispatch().status).toBe(0);
    expect(status(id)).toMatchObject({ state: "rejected", detail: expect.stringContaining("no room for the job for 0 s") });
    expect(units()).toEqual([]);
    expect(queueCalls().at(-1)).toBe(`lease-release ${LEASE}`);
  });

  async function waitFor(id: string, pred: (s: ReturnType<typeof status>) => boolean, what: string): Promise<void> {
    const t0 = Date.now();
    while (!(existsSync(join(T, "state/jobs", id, "status.json")) && pred(status(id)))) {
      if (Date.now() - t0 > 20_000) throw new Error(`timed out: ${what}`);
      await new Promise((ok) => setTimeout(ok, 100));
    }
  }

  it("waits for a queue that does not answer instead of rejecting the job, then runs it", async () => {
    writeFileSync(join(T, "stub/lease-silent"), "");
    conf({ LEASE_WAIT: "60" });
    const id = spec({ commit: head(), steps: [{ argv: ["sh", "-c", "echo hi"] }] });
    const child = spawn("bash", [join(DIR, "dispatch.sh")], { env, stdio: "ignore" });
    const done = new Promise<number | null>((ok) => child.on("exit", ok));
    await waitFor(id, (s) => s.state === "waiting" && s.detail === "the M5 job queue does not answer", "waiting on a silent queue");
    rmSync(join(T, "stub/lease-silent"));
    expect(await done).toBe(0);
    expect(status(id).state).toBe("done");
    expect(queueCalls().at(-1)).toBe(`lease-release ${LEASE}`);
  }, 30_000);

  it("puts a waiting job back in the queue, unchanged, when admission closes", async () => {
    writeFileSync(join(T, "stub/lease-state"), "queued");
    conf({ LEASE_WAIT: "60" });
    const id = spec({ commit: head(), steps: [{ argv: ["sh", "-c", "echo hi"] }] }, "not a real patch\n");
    const submitted = readFileSync(join(T, "state/incoming", `${id}.json`), "utf8");
    const child = spawn("bash", [join(DIR, "dispatch.sh")], { env, stdio: "ignore" });
    const done = new Promise<number | null>((ok) => child.on("exit", ok));
    await waitFor(id, (s) => s.state === "waiting" && s.detail.includes("M5 job queue"), "waiting in the queue");
    // A submitter plants a link where the spec goes back: it is replaced, never written through.
    writeFileSync(join(T, "outside.txt"), "untouched\n");
    symlinkSync(join(T, "outside.txt"), join(T, "state/incoming", `${id}.json`));
    rmSync(join(T, "etc/verified"));
    expect(await done).toBe(0);
    expect(readFileSync(join(T, "outside.txt"), "utf8")).toBe("untouched\n");
    expect(statSync(join(T, "state/incoming", `${id}.json`)).mode & 0o777).toBe(0o640);
    expect(readFileSync(join(T, "state/incoming", `${id}.json`), "utf8")).toBe(submitted);
    expect(readFileSync(join(T, "state/incoming", `${id}.patch`), "utf8")).toBe("not a real patch\n");
    expect(existsSync(join(T, "state/jobs", id))).toBe(false);
    expect(JSON.parse(sh(`krutrok-render status ${id}`)).state).toBe("queued");
    expect(units()).toEqual([]);
    expect(queueCalls().at(-1)).toBe(`lease-release ${LEASE}`);
  }, 30_000);

  it("rejects a job whose disk room is gone when its slot arrives, and gives the slot back", () => {
    // Enough disk while it waits, too little once granted: the stub answers the first df call only.
    writeFileSync(join(T, "path/m5-job.real"), readFileSync(join(T, "path/m5-job")));
    chmodSync(join(T, "path/m5-job.real"), 0o755);
    writeFileSync(join(T, "path/m5-job"), `#!/bin/bash
[ "$1" != lease-status ] || echo 1 >"$STUB_STATE/df-free"
exec "$(dirname "$0")/m5-job.real" "$@"
`);
    const id = spec({ commit: head(), steps: [{ argv: ["sh", "-c", "echo hi"] }] });
    expect(dispatch().status).toBe(0);
    expect(status(id)).toMatchObject({ state: "rejected", detail: expect.stringContaining("too little free disk when the job's turn came") });
    expect(units()).toEqual([]);
    expect(queueCalls().at(-1)).toBe(`lease-release ${LEASE}`);
  });

  it("runs the self-test's units in their own slice, outside the job queue", async () => {
    // Only the slices matter here: the probes are stubbed (the real ones scan the host).
    const lib = join(T, "lib");
    mkdirSync(lib);
    for (const f of ["job.py", "step.py"]) writeFileSync(join(lib, f), readFileSync(join(DIR, f)));
    for (const f of ["sandbox.sh", "mirror.sh"]) {
      writeFileSync(join(lib, f), "#!/bin/sh\necho probe-done\n");
      chmodSync(join(lib, f), 0o755);
    }
    const server = createServer((socket) => socket.destroy());
    await new Promise<void>((ok, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", ok); });
    conf({ LIB: lib, PROBE_ADDRS: `'127.0.0.1:${(server.address() as AddressInfo).port}'` });
    try {
      await new Promise<void>((ok) => {
        const c = spawn("bash", [join(DIR, "dispatch.sh"), "--self-test"], { env, stdio: "ignore", timeout: 60_000 });
        c.on("close", () => ok());
      });
    } finally {
      server.close();
    }
    const slices = readFileSync(join(T, "stub/slices"), "utf8").trim().split("\n");
    expect(slices.map((l) => l.split(" ")[0])).toEqual(expect.arrayContaining([expect.stringMatching(/-probe$/), expect.stringMatching(/-mprobe$/)]));
    for (const l of slices) expect(l).toMatch(/ krselftest\.slice$/);
    expect(queueCalls()).toEqual([]);
  }, 120_000);
});

describe("krutrok render runner inside the M5 job queue (INFER-604 PR 3b)", () => {
  const installer = readFileSync(join(DIR, "install.sh"), "utf8");
  const policy = JSON.parse(readFileSync(resolve("deploy/m5-jobs/policy.json"), "utf8"));

  it("runs jobs below m5jobs.slice under the policy's krrender lease", () => {
    expect(installer).toMatch(/^SLICE=m5jobs-krrender\.slice$/m);
    expect(installer).toMatch(/^LEASE_NAME=krrender$/m);
    expect(policy.leases.krrender.unit).toBe("krutrok-render-dispatch.service");
  });

  it("the default and the M5's job size fit the policy's lease ceiling (MEMORY_MAX + 4 GiB)", () => {
    const def = Number(/^MEMORY_MAX=\$\{MEMORY_MAX:-(\d+)G\}/m.exec(installer)?.[1]);
    expect(def + 4).toBeLessThanOrEqual(policy.leases.krrender.max_mem_gib);
    expect(4 + 4).toBeLessThanOrEqual(policy.leases.krrender.max_mem_gib);
    // A whole job (up to 7200 s plus its fetch, unpack, patch, restore, package and clean phases)
    // stays inside one lease.
    expect(policy.leases.krrender.max_runtime_hours * 3600).toBeGreaterThanOrEqual(3 * 3600);
  });
});
