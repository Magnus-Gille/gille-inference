import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";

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
props=() unit="" slice="" wait=0
while [ $# -gt 0 ]; do
  case $1 in
    --unit=*) unit=\${1#--unit=}; shift ;;
    --description=*) echo "\${1#--description=}" >>"$STUB_STATE/descriptions"; shift ;;
    --slice=*) slice=\${1#--slice=}; shift ;;
    --wait) wait=1; shift ;;
    --service-type=*|--quiet|--pipe|--collect) shift ;;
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
    Environment=*) export "\${p#Environment=}" ;;
  esac
done
echo $$ >"$STUB_STATE/pid.$unit"
# Without --wait, systemd-run returns once the unit has started.
if [ "$wait" = 0 ]; then "$@" </dev/null >/dev/null 2>&1 & exit 0; fi
exec "$@"
`,
  systemctl: `#!/bin/bash
case $1 in
  stop) shift ;;
  # gpu-guard.py (INFER-633): systemctl kill --signal=SIGKILL PATTERN
  kill) echo "kill $2 $3" >>"$STUB_STATE/log"
        # The killed step units' processes are gone: their (fake) cgroups empty.
        if [ -n "\${CGROOT:-}" ]; then
          find "$CGROOT" -path '*krutrok-render-*' -name cgroup.procs -delete 2>/dev/null
          find "$CGROOT" -name cgroup.events -exec sh -c 'echo "populated 0" >"$1"' _ {} \\; 2>/dev/null
        fi
        shift 2 ;;
  show) echo "\${STUB_UNIT_STATE:-active}"; exit 0 ;;
  *) echo "systemctl stub: $*" >&2; exit 2 ;;
esac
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

// The probe's PATH is $bin:/usr/bin:/bin, so setsid and timeout must be there (Linux util-linux/coreutils).
const HAS_PROBE_TOOLS = process.platform === "linux" && ["setsid", "timeout", "tail", "tr"].every((t) => existsSync(`/usr/bin/${t}`) || existsSync(`/bin/${t}`));

describe("sandbox.sh gpuprobe (INFER-633)", () => {
  // The 2026-12-20 window failed with rc 124. Likely cause (reproduced with Godot 4.7.2 and a zenity
  // stand-in, not confirmed on the M5): the probe project had no main scene, so Godot raised an alert,
  // which zenity shows as a dialog on the Xvfb display that nobody closes.
  let T: string;
  beforeEach(() => { T = mkdtempSync(join(tmpdir(), "gpuprobe-")); });
  afterEach(() => { rmSync(T, { recursive: true, force: true }); });

  // gpu-residue.py stand-in next to a copy of sandbox.sh (the real one needs an amdgpu render node;
  // its logic is tested below with a fake libdrm backend).
  const RESIDUE_OK = '#!/usr/bin/python3\nimport sys\nfor d in ("vram", "gtt"):\n    m = sys.argv[2 if d == "vram" else 3]\n    print(f"RESIDUE {d} {sys.argv[1]} mib={m} resident={m} marked={m if sys.argv[1] == \'write\' else 0} nonzero=0 marker=0 control=ok errors=0")\nopen(sys.argv[0] + ".log", "a").write(" ".join(sys.argv[1:4]) + "\\n")\n';
  function run(godot: string, residue = RESIDUE_OK, mib = "8192") {
    const bin = join(T, "bin"), lib = join(T, "lib");
    mkdirSync(bin);
    mkdirSync(lib);
    writeFileSync(join(lib, "sandbox.sh"), readFileSync(join(DIR, "sandbox.sh")));
    // The real helper writes its verdicts to stdout and to the capture file (argv[4]); stand-ins'
    // print() does both through this prelude (output to stderr is not captured).
    const prelude = 'import sys as _s, builtins as _b\n_p = _b.print\ndef _cp(*a, **k):\n    if k.get("file") is None and len(_s.argv) > 4: open(_s.argv[4], "a").write(" ".join(map(str, a)) + "\\n")\n    _p(*a, **k)\n_b.print = _cp\n';
    writeFileSync(join(lib, "gpu-residue.py"), residue.replace(/^#!\/usr\/bin\/python3\n/, "#!/usr/bin/python3\n" + prelude));
    // xvfb-run stand-in: drops its own options and runs the command.
    writeFileSync(join(bin, "xvfb-run"), '#!/bin/bash\nwhile [[ $1 == -* ]]; do [ "$1" = -e ] && { echo "xvfb says hi" >"$2"; shift; }; shift; done\nexec "$@"\n');
    writeFileSync(join(bin, "godot"), godot);
    for (const f of ["xvfb-run", "godot"]) chmodSync(join(bin, f), 0o755);
    return spawnSync("bash", [join(lib, "sandbox.sh"), "gpuprobe", join(T, "root"), bin, mib], { encoding: "utf8", timeout: 90_000 });
  }

  it.skipIf(!HAS_PROBE_TOOLS)("gives Godot a main scene, so it renders and quits instead of raising an alert", () => {
    const r = run('#!/bin/bash\nwhile [ "$1" != --path ]; do shift; done\np=$2\n' +
      'grep -q \'^run/main_scene="res://main.tscn"$\' "$p/project.godot" && grep -q "type=\\"Camera3D\\"" "$p/main.tscn" || { echo "Error: Can\'t run project: no main scene defined in the project."; exit 1; }\n' +
      'grep -q "get_image()" "$p/main.gd" && grep -q \'^environment/defaults/default_clear_color=Color(1, 0, 1, 1)$\' "$p/project.godot" || exit 2\n' +
      'echo "Vulkan 1.4 - Forward+ - Using Device #0: AMD - AMD Radeon 8060S Graphics (RADV GFX1151)"\necho "PROBE-FRAME-OK 1152x648"\n');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("GPU Vulkan 1.4 - Forward+ - Using Device #0: AMD - AMD Radeon 8060S Graphics (RADV GFX1151)");
    expect(r.stdout).not.toMatch(/^(TOOL|LOG) /m);
    expect(r.stdout.trim().split("\n").at(-1)).toBe("probe-done");
    expect(existsSync(join(T, "root/work/gpuprobe"))).toBe(false);
  });

  it("install.sh gpu-probe refuses to run when the installed sandbox.sh is not this checkout's", () => {
    // The dispatcher runs the installed sandbox.sh gpuprobe, so an older copy would rerun the old probe.
    const src = readFileSync(join(DIR, "install.sh"), "utf8");
    const pre = src.slice(src.indexOf("\ngpu-probe)"), src.indexOf("the installed runner is not this checkout's"));
    expect(pre).toContain('cmp -s "$HERE/sandbox.sh" "$LIB/sandbox.sh"');
    expect(pre).toContain('cmp -s "$HERE/gpu-residue.py" "$LIB/gpu-residue.py"');
    // Only the dispatcher's own last line is the verdict: an "rc=0" in probe output above it is not.
    const post = src.slice(src.indexOf("\ngpu-probe)"), src.indexOf("\ngateway-lane)"));
    expect(post).toContain('[ "$(tail -n 1 "$STATE/gpu-probe.result")" = rc=0 ]');
    expect(post).not.toMatch(/grep -qx 'rc=0'/);
  });

  it("step.py passes MESA_VK_WSI_DEBUG=sw on to the step's tool, and no other value", () => {
    // The GPU unit sets it; step.py builds a fresh environment, so it must carry it over explicitly.
    const stepFile = join(T, "step.json"), tools = join(T, "tools.json"), work = join(T, "w");
    mkdirSync(join(work, "src"), { recursive: true });
    writeFileSync(stepFile, JSON.stringify({ argv: ["sh", "-c", "echo wsi=${MESA_VK_WSI_DEBUG-unset}"] }));
    writeFileSync(tools, JSON.stringify({ sh: "/bin/sh" }));
    const py3 = spawnSync("which", ["python3"], { encoding: "utf8" }).stdout.trim() || "python3";
    const run = (v?: string) => spawnSync(py3, ["-I", join(DIR, "step.py"), stepFile, tools, work, join(T, "h"), join(T, "bin")],
      { encoding: "utf8", env: v === undefined ? { PATH: "/usr/bin:/bin" } : { PATH: "/usr/bin:/bin", MESA_VK_WSI_DEBUG: v } }).stdout.trim();
    expect(run("sw")).toBe(existsSync("/dev/dri") ? "wsi=sw" : "wsi=unset");
    expect(run()).toBe("wsi=unset");
    expect(run("sw,foo")).toBe("wsi=unset");
  });

  it("does not lower the file-size limit Godot runs under (likely cause of the M5's SIGBUS; ulimit -f killed Godot on Vulkan off the M5)", () => {
    const src = readFileSync(join(DIR, "sandbox.sh"), "utf8");
    const probe = src.slice(src.indexOf("\ngpuprobe)"));
    expect(probe.split("\n").filter((l) => !l.trimStart().startsWith("#") && /\bulimit\b/.test(l))).toEqual([]);
  });

  it.skipIf(!HAS_PROBE_TOOLS)("runs the residue check as scan, write, scan before Godot, sized from GPU_JOB_MAX_MIB, and fails on anything but clean results", async () => {
    const godot = '#!/bin/bash\necho "Vulkan 1.4 - Forward+ - Using Device #0: AMD - AMD Radeon 8060S Graphics (RADV GFX1151)"\necho "PROBE-FRAME-OK 1152x648"\n';
    const again = (residue: string, mib = "8192") => { rmSync(T, { recursive: true, force: true }); mkdirSync(T); return run(godot, residue, mib); };
    let r = run(godot);
    // 8192 MiB budget: 3/4 less 512 = 5632 MiB, of which 384 MiB VRAM.
    expect(readFileSync(join(T, "lib/gpu-residue.py.log"), "utf8")).toBe("scan 384 5248\nwrite 384 5248\nscan 384 5248\n");
    expect(r.stdout.indexOf("RESIDUE gtt scan")).toBeLessThan(r.stdout.indexOf("GPU Vulkan"));
    expect(r.stdout).not.toMatch(/^(TOOL |LEAK GPU|INCONCLUSIVE )/m); // no /dev/dri here gives its own LEAK line
    expect(r.stdout).toContain("RESIDUE-OK vram=384MiB gtt=5248MiB");
    r = again(RESIDUE_OK, "4096"); // 2560 MiB: 320 VRAM, 2240 GTT
    expect(readFileSync(join(T, "lib/gpu-residue.py.log"), "utf8").split("\n")[0]).toBe("scan 320 2240");
    r = again(RESIDUE_OK, "2048");
    expect(r.stdout).toContain("TOOL the GPU budget (GPU_JOB_MAX_MIB=2048) leaves too little for the residue test");
    r = again('#!/usr/bin/python3\nprint("LEAK GPU memory residue: 7 bytes not zero in 64 MiB of fresh gtt (1 marker hits)")\nopen(__file__ + ".log", "a").write("x\\n")\n');
    expect(r.stdout).toContain("LEAK GPU memory residue: 7 bytes not zero");
    expect(readFileSync(join(T, "lib/gpu-residue.py.log"), "utf8")).toBe("x\n"); // stopped after the first phase
    expect(r.stdout).toContain("TOOL godot skipped after the residue hit");
    expect(r.stdout).not.toContain("GPU Vulkan");
    r = again('#!/usr/bin/python3\nimport sys\nsys.exit(3)\n');
    expect(r.stdout).toContain("TOOL the residue scan exited with 3");
    expect(r.stdout).toContain("TOOL godot skipped after the residue test failed");
    expect(r.stdout).not.toContain("GPU Vulkan");
    // A hit followed by a crash is still a hit, and Godot does not start.
    r = again('#!/usr/bin/python3\nimport sys\nprint("LEAK GPU memory residue: 9 bytes not zero in chunk 0 of fresh vram (first hit; totals follow)", flush=True)\nsys.exit(139)\n');
    expect(r.stdout).toContain("LEAK GPU memory residue: 9 bytes");
    expect(r.stdout).toContain("TOOL godot skipped after the residue hit");
    // A hit is in the output at once, before the helper ends: a unit stopped mid-phase keeps it.
    const probe = spawn("bash", ["-c", `rm -rf ${T}; mkdir -p ${T}/bin ${T}/lib; cp ${join(DIR, "sandbox.sh")} ${T}/lib/; ` +
      `printf '%s\\n' '#!/usr/bin/python3' 'import time, sys' 'l = "LEAK GPU memory residue: 5 bytes not zero in chunk 0 of fresh vram (first hit; totals follow)"' 'print(l, flush=True); open(sys.argv[4], "a").write(l + "\\n")' 'time.sleep(30)' >${T}/lib/gpu-residue.py; ` +
      `exec bash ${T}/lib/sandbox.sh gpuprobe ${T}/root ${T}/bin 8192`]);
    let seen = "";
    probe.stdout.on("data", (d) => { seen += d; });
    const t0 = Date.now();
    while (!seen.includes("LEAK GPU memory residue: 5 bytes") && Date.now() - t0 < 10_000) await new Promise((res) => setTimeout(res, 50));
    probe.kill("SIGKILL");
    spawnSync("pkill", ["-9", "-f", `${T}/lib/gpu-residue.py`]);
    expect(seen).toContain("LEAK GPU memory residue: 5 bytes");
    r = again('#!/usr/bin/python3\nprint("INCONCLUSIVE the residue scan mapped only 64 MiB of vram (needs 128 MiB)")\nopen(__file__ + ".log", "a").write("x\\n")\n');
    expect(r.stdout).toContain("INCONCLUSIVE the residue scan mapped only 64 MiB of vram (needs 128 MiB)");
    expect(r.stdout).not.toContain("TOOL the residue scan gave no clean"); // its own verdict, not a tool failure
    expect(r.stdout).toContain("GPU Vulkan"); // Godot still runs and is judged on its own
    r = again('#!/usr/bin/python3\n'); // exits 0 and says nothing
    expect(r.stdout).toContain("TOOL the residue scan gave no clean vram result");
    r = again('#!/usr/bin/python3\nprint("RESIDUE vram scan mib=384 resident=384 marked=0 nonzero=0 marker=0 control=ok errors=0")\n'); // no GTT line
    expect(r.stdout).toContain("TOOL the residue scan gave no clean gtt result");
    r = again('#!/usr/bin/python3\nfor d in ("vram", "gtt"): print(f"RESIDUE {d} scan mib=0 resident=0 marked=0 nonzero=0 marker=0 control=ok errors=1")\n');
    expect(r.stdout).toContain("TOOL the residue scan gave no clean vram result"); // no coverage is no result
    expect(r.stdout).not.toContain("RESIDUE-OK");
    r = again('#!/usr/bin/python3\nfor d in ("vram", "gtt"): print(f"RESIDUE {d} scan mib=64 resident=64 marked=0 nonzero=0 marker=0 control=failed errors=0")\n');
    expect(r.stdout).toContain("TOOL the residue scan gave no clean vram result");
    // A verdict after many lines of library noise is still seen (and printed).
    r = again('#!/usr/bin/python3\nimport sys\nfor i in range(12): print(f"libdrm noise {i}", file=sys.stderr)\nfor d in ("vram", "gtt"): print(f"RESIDUE {d} scan mib=64 resident=64 marked=0 nonzero=0 marker=0 control=ok errors=0")\nprint("TOOL the residue scan only 64 MiB resident of vram (needs 128 MiB)")\nopen(__file__ + ".log", "a").write("x\\n")\n');
    expect(r.stdout).toContain("TOOL the residue scan only 64 MiB resident of vram (needs 128 MiB)"); // a stand-in's own wording
    expect(r.stdout).toContain("LOG residue: libdrm noise 0");
    expect(r.stdout).not.toContain("libdrm noise 5");
    expect(readFileSync(join(T, "lib/gpu-residue.py.log"), "utf8")).toBe("x\n"); // and it stopped there
  });

  it("gpu-residue.py: counts, coverage and residency floors, positive control, marked write left to process exit", () => {
    const py = `
import importlib.util, json
spec = importlib.util.spec_from_file_location("res", ${JSON.stringify(join(DIR, "gpu-residue.py"))})
res = importlib.util.module_from_spec(spec); spec.loader.exec_module(res)
res.CHUNK = 1 << 16  # 16 chunks per MiB; tiny sizes keep this test small
res.MIN_VRAM_MIB, res.MIN_GTT_MIB = 1, 2
_run = res.run
def run(op, sizes, gpu):
    out = []
    _run(op, sizes, gpu, out.append)
    return out
res.run = run
class Fake:
    """Freed chunks come back first (LIFO), like a page pool; leak=True keeps their old content.
    vram_room: chunks VRAM can hold before the driver places VRAM requests in GTT."""
    def __init__(self, dirty=b"", cap=10**9, leak=False, broken_map=False, vram_room=10**9, no_usage=False, fail_first=0):
        self.mem, self.pool, self.live, self.n, self.where = {}, [], set(), 0, {}
        self.dirty, self.cap, self.leak, self.broken_map, self.vram_room = dirty, cap, leak, broken_map, vram_room
        self.no_usage, self.fail_first, self.calls = no_usage, fail_first, 0
    def alloc(self, size, heap, flags):
        self.calls += 1
        if self.calls == self.fail_first + 1 and self.fail_first: return "amdgpu_bo_alloc -5"
        if len(self.live) >= self.cap: return "amdgpu_bo_alloc -12"
        if self.pool:
            n = self.pool.pop()
            if not self.leak: self.mem[n] = bytearray(size)
        else:
            self.n += 1; n = self.n
            self.mem[n] = bytearray(size); self.mem[n][:len(self.dirty)] = self.dirty
        in_vram = sum(1 for b in self.live if self.where[b] == "vram")
        self.where[n] = "vram" if heap == 4 and in_vram < self.vram_room else "gtt"
        self.live.add(n)
        return n, n
    def snapshot(self):
        if self.no_usage: return None
        return {r: 1000 * res.CHUNK + sum(res.CHUNK for b in self.live if self.where[b] == r) for r in ("vram", "gtt")}
    def read(self, addr, size): return b"\\0" * size if self.broken_map else bytes(self.mem[addr][:size])
    def fill(self, addr, size, pattern): self.mem[addr][:size] = pattern[:size]
    def free(self, bo):
        if bo in self.live: self.live.remove(bo); self.pool.append(bo)
out = {}
f = Fake(); out["clean"] = res.run("scan", (1, 2), f); out["freed"] = not f.live
out["dirty"] = res.run("scan", (1, 2), Fake(res.MARKER * 2 + b"x"))
out["short"] = res.run("scan", (1, 4), Fake(cap=20))
out["fallback"] = res.run("scan", (1, 2), Fake(vram_room=8))
out["nousage"] = res.run("scan", (1, 2), Fake(no_usage=True))
out["control"] = res.run("scan", (1, 2), Fake(broken_map=True))
out["controlshort"] = res.run("scan", (1, 4), Fake(broken_map=True, cap=20))
f = Fake(); out["write"] = res.run("write", (1, 2), f)
out["wlive"] = len(f.live) == 48 and all(bytes(f.mem[b][:64]) == res.MARKER * 2 for b in f.live)
out["writeleak"] = res.run("write", (1, 2), Fake(leak=True))
f = Fake(fail_first=4); out["wfloor"] = res.run("write", (1, 2), f); out["wfloorfreed"] = not f.live
# First (marked) batch half in GTT, the rescan all in VRAM: marked VRAM is below the floor.
class Shifting(Fake):
    def alloc(self, size, heap, flags):
        self.vram_room = 8 if self.calls < 16 else 10**9
        return super().alloc(size, heap, flags)
out["wplace"] = res.run("write", (1, 2), Shifting())
fd = "pos:\\t0\\ndrm-driver:\\tamdgpu\\ndrm-memory-vram:\\t2048 KiB\\ndrm-memory-gtt:\\t3 MiB\\ndrm-resident-gtt:\\t5 MiB\\ndrm-memory-cpu:\\t0 KiB\\n"
# Allocating GTT evicts the earlier VRAM buffers into GTT: their growth must not count as GTT coverage.
class Evicting(Fake):
    def alloc(self, size, heap, flags):
        if heap == 2:
            for b in self.live: self.where[b] = "gtt"
        return super().alloc(size, heap, flags)
out["evict"] = res.run("scan", (1, 2), Evicting())
# VRAM buffers sit in GTT while the GTT batch is measured, and are back before any separate check:
# with one snapshot per checkpoint the GTT growth and the fallen VRAM are seen together.
class Bouncing(Fake):
    def alloc(self, size, heap, flags):
        if heap == 2 and len(self.live) == 16:  # first GTT chunk: VRAM batch goes to GTT
            for b in list(self.live): self.where[b] = "gtt"
        return super().alloc(size, heap, flags)
    def read(self, addr, size):
        if addr == max(self.live):  # last GTT read: the VRAM batch comes back
            for b in self.live:
                if b <= 16: self.where[b] = "vram"
        return super().read(addr, size)
out["bounce"] = res.run("scan", (1, 2), Bouncing())
# A LEAK in VRAM is emitted before the GTT phase, which then crashes.
class Crashing(Fake):
    def alloc(self, size, heap, flags):
        if heap == 2: raise RuntimeError("driver hang")
        return super().alloc(size, heap, flags)
got = []
try: _run("scan", (1, 2), Crashing(res.MARKER), got.append)
except RuntimeError: pass
out["leakfirst"] = got
# The first read finds residue and the next GPU access hangs: the LEAK is already out.
class ReadCrash(Fake):
    def read(self, addr, size):
        if addr > 1: raise RuntimeError("fault")
        return super().read(addr, size)
got = []
try: _run("scan", (1, 2), ReadCrash(res.MARKER), got.append)
except RuntimeError: pass
out["readcrash"] = got
out["evictw"] = res.run("write", (1, 2), Evicting())
out["fdinfo"] = [res.fdinfo_resident(fd, "vram"), res.fdinfo_resident(fd, "gtt"), res.fdinfo_resident(fd, "cpu"), res.fdinfo_resident("pos: 0\\n", "vram"), res.fdinfo_resident("drm-memory-vram: 1 TiB\\n", "vram")]
print(json.dumps(out))
`;
    const r = spawnSync("python3", ["-I", "-c", py], { encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    const o = JSON.parse(r.stdout);
    expect(o.clean).toEqual(["RESIDUE vram scan mib=1 resident=1 marked=0 nonzero=0 marker=0 control=ok errors=0", "RESIDUE gtt scan mib=2 resident=2 marked=0 nonzero=0 marker=0 control=ok errors=0"]);
    expect(o.freed).toBe(true);
    // 16 VRAM chunks, each starting with two markers and an "x": 65 bytes not zero, 2 hits per chunk.
    expect(o.dirty[0]).toBe("LEAK GPU memory residue: 65 bytes not zero in chunk 0 of fresh vram (first hit; totals follow)");
    expect(o.dirty).toContain("LEAK GPU memory residue: 1040 bytes not zero in 1 MiB of fresh vram (32 marker hits)");
    expect(o.short).toContain("INCONCLUSIVE the residue scan mapped only 0 MiB of gtt (needs 2 MiB): amdgpu_bo_alloc -12");
    // The driver put half the VRAM request in GTT: mapped 1 MiB, but only 0.5 MiB resident in VRAM.
    expect(o.fallback).toContain("INCONCLUSIVE the residue scan only 0 MiB resident of vram (needs 1 MiB)");
    expect(o.nousage).toContain("INCONCLUSIVE the residue scan residency unknown of vram (needs 1 MiB)");
    expect(o.control).toContain("TOOL the residue scan positive control failed on vram");
    expect(o.controlshort).toContain("TOOL the residue scan positive control failed on gtt"); // not hidden by the shortfall
    expect(o.controlshort).toContain("INCONCLUSIVE the residue scan mapped only 0 MiB of gtt (needs 2 MiB): amdgpu_bo_alloc -12");
    expect(o.write).toEqual(["RESIDUE vram write mib=1 resident=1 marked=1 nonzero=0 marker=0 control=ok errors=0", "RESIDUE gtt write mib=2 resident=2 marked=2 nonzero=0 marker=0 control=ok errors=0"]);
    expect(o.wlive).toBe(true); // marked buffers left live for the process exit to free
    expect(o.writeleak.find((l: string) => l.startsWith("LEAK GPU memory residue:") && l.includes("of fresh vram"))).toBeTruthy();
    // The first batch failed after 4 chunks: the rescan reached 1 MiB, but only 0 MiB was marked.
    expect(o.wfloor).toContain("INCONCLUSIVE the residue write marked only 0 MiB of vram (needs 1 MiB): amdgpu_bo_alloc -5");
    expect(o.wfloorfreed).toBe(true);
    expect(o.wplace).toContain("INCONCLUSIVE the residue write marked only 0 MiB of vram (needs 1 MiB)");
    expect(o.evict).toContain("INCONCLUSIVE the residue scan cannot attribute placement: vram residency fell before the gtt scan");
    expect(o.bounce.at(-1)).toMatch(/^INCONCLUSIVE the residue scan cannot attribute placement: vram residency fell/);
    expect(o.leakfirst[0]).toBe("LEAK GPU memory residue: 32 bytes not zero in chunk 0 of fresh vram (first hit; totals follow)");
    expect(o.readcrash).toEqual(["LEAK GPU memory residue: 32 bytes not zero in chunk 0 of fresh vram (first hit; totals follow)"]);
    expect(o.leakfirst.join("\n")).not.toContain("gtt"); // printed before the GTT phase crashed
    expect(o.evictw.at(-1)).toMatch(/^INCONCLUSIVE the residue write cannot attribute placement: vram residency fell/);
    // fdinfo: drm-resident-* wins over the older drm-memory-*; unknown units and missing keys are None.
    expect(o.fdinfo).toEqual([2097152, 5242880, 0, null, null]);
  });

  it.skipIf(!HAS_PROBE_TOOLS)("fails without a read-back frame, even on RADV with exit 0", () => {
    const r = run('#!/bin/bash\necho "Vulkan 1.4 - Forward+ - Using Device #0: AMD - AMD Radeon 8060S Graphics (RADV GFX1151)"\necho "LOG godot: PROBE-FRAME-OK 1x1"\necho "PROBE-FRAME-BAD (0, 0, 0, 1)"\n');
    expect(r.stdout).toContain("TOOL godot rendered no frame that read back");
    expect(r.stdout).not.toMatch(/^GPU /m);
    expect(r.stdout).toContain("LOG godot: PROBE-FRAME-BAD (0, 0, 0, 1)");
  });

  it.skipIf(!HAS_PROBE_TOOLS)("does not wait for a helper that outlives Godot and holds its output open, and stops it", () => {
    // An alert helper (xmessage on the M5) is a separate process that can outlive Godot and keep its
    // stdout open; the probe must still report, well inside the unit's 120 s, and leave nothing behind.
    const pidFile = join(T, "helper.pid");
    const t0 = Date.now();
    const r = run(`#!/bin/bash\nsleep 300 &\necho $! >${pidFile}\necho "Error: Can't run project: no main scene defined in the project."\nexit 1\n`);
    expect(Date.now() - t0).toBeLessThan(30_000);
    expect(r.stdout).toContain("TOOL godot exited with 1");
    expect(r.stdout).toContain("LOG godot: Error: Can't run project: no main scene defined in the project.");
    expect(r.stdout.trim().split("\n").at(-1)).toBe("probe-done");
    const pid = Number(readFileSync(pidFile, "utf8"));
    // Killed with the probe's process group: gone, or a zombie where nothing reaps orphans.
    // SIGKILL is asynchronous, so poll briefly; a vanished /proc entry counts as gone.
    const state = () => { try { return readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /, "")[0]; } catch { return "gone"; } };
    const until = Date.now() + 5_000;
    while (!["gone", "Z"].includes(state()) && Date.now() < until) spawnSync("sleep", ["0.05"]);
    expect(["gone", "Z"]).toContain(state());
  });

  it.skipIf(!HAS_PROBE_TOOLS)("finds the device line and the frame marker anywhere in Godot's output, not only in its tail", () => {
    const r = run('#!/bin/bash\necho "Vulkan 1.4 - Forward+ - Using Device #0: AMD - AMD Radeon 8060S Graphics (RADV GFX1151)"\necho "PROBE-FRAME-OK 1152x648"\n' +
      'for i in $(seq 1 3000); do echo "WARNING: shutdown noise $i ................................"; done\n');
    expect(r.stdout).toContain("GPU Vulkan 1.4 - Forward+ - Using Device #0: AMD - AMD Radeon 8060S Graphics (RADV GFX1151)");
    expect(r.stdout).not.toMatch(/^(TOOL|LOG) /m);
  });

  it.skipIf(!HAS_PROBE_TOOLS)("prints the end of Godot's and Xvfb's output, as printable text, when Godot fails", () => {
    const r = run('#!/bin/bash\nfor i in $(seq 1 40); do echo "line $i"; done\nprintf "bad\\033[31mcolour\\n"\nexit 3\n');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("TOOL godot exited with 3");
    expect(r.stdout).toContain("LOG godot: bad[31mcolour"); // the escape character is dropped
    expect(r.stdout).not.toContain("\x1b");
    expect(r.stdout).toContain("LOG godot: line 40");
    expect(r.stdout).not.toContain("LOG godot: line 10\n"); // only the last 30 lines
    expect(r.stdout).toContain("LOG xvfb: xvfb says hi");
    expect(r.stdout.trim().split("\n").at(-1)).toBe("probe-done");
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
  // The stub tree, git origin and bare mirror are identical for every case, so they are built once
  // and copied into each test's temp dir (INFER-785). The krutrok-render symlink stays per-test:
  // it points at this checkout's client, not at anything the template can carry.
  let fixtureTemplate: string | null = null;
  beforeAll(() => {
    const template = mkdtempSync(join(tmpdir(), "krutrok-render-template-"));
    const savedEnv = env;
    try {
      env = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
      for (const d of ["stub", "path", "etc", "bin", "templates", "state/incoming", "state/jobs", "state/spool", "state/cache"]) {
        mkdirSync(join(template, d), { recursive: true });
      }
      for (const [name, body] of Object.entries(STUBS)) {
        writeFileSync(join(template, "path", name), body);
        chmodSync(join(template, "path", name), 0o755);
      }
      writeFileSync(join(template, "meminfo"), "MemTotal: 100000000 kB\nMemAvailable: 90000000 kB\n");
      writeFileSync(join(template, "etc/verified"), "");
      writeFileSync(join(template, "etc/tools.json"), JSON.stringify({ sh: "/bin/sh", bash: "/bin/bash", python3: "/usr/bin/python3" }));
      const templateOrigin = join(template, "origin");
      sh(`git init -q -b main ${templateOrigin} && cd ${templateOrigin} && echo base >file.txt && mkdir -p game && echo scene >game/scene.txt`
        + ` && git add . && git -c maintenance.auto=false -c user.name=t -c user.email=t@t commit -qm base`);
      sh(`git init -q --bare ${join(template, "state/mirror.git")} && git -C ${join(template, "state/mirror.git")} remote add origin __ORIGIN__`);
      fixtureTemplate = template;
    } catch (err) {
      rmSync(template, { recursive: true, force: true });
      throw err;
    } finally {
      env = savedEnv;
    }
  });
  afterAll(() => {
    if (fixtureTemplate) {
      rmSync(fixtureTemplate, { recursive: true, force: true });
      fixtureTemplate = null;
    }
  });
  beforeEach(() => {
    T = mkdtempSync(join(tmpdir(), "krutrok-render-"));
    cpSync(fixtureTemplate!, T, { recursive: true });
    symlinkSync(join(DIR, "krutrok-render"), join(T, "path", "krutrok-render"));
    origin = join(T, "origin");
    const mirrorConfig = join(T, "state/mirror.git/config");
    writeFileSync(mirrorConfig, readFileSync(mirrorConfig, "utf8").replace("__ORIGIN__", () => origin));
    env = {
      PATH: `${join(T, "path")}:/usr/bin:/bin`, STUB_STATE: join(T, "stub"), STUB_ROOT: T, POLL: "0.05",
      LEASE_POLL: "0.1",
      KRUTROK_RENDER_CONF: join(T, "render.conf"), HOME: T, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    };
    conf();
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

  it("packs the mirror after a job, clears what a killed git left, and keeps the job when gc fails", () => {
    const mirror = join(T, "state/mirror.git");
    // Every fetch leaves a pack, and more than two are due for gc.
    sh(`git -C ${mirror} config fetch.unpackLimit 1 && git -C ${mirror} config gc.autoPackLimit 2`);
    const packDir = join(mirror, "objects/pack");
    const packs = () => readdirSync(packDir).filter((f) => f.endsWith(".pack")).length;
    const job = (n: number) => {
      sh(`cd ${origin} && echo ${n} >n.txt && git add . && git -c user.name=t -c user.email=t@t commit -qm ${n}`);
      const id = spec({ commit: "main", steps: [{ argv: ["sh", "-c", "true"] }] });
      dispatch();
      expect(status(id)).toMatchObject({ state: "done", commit: head() });
    };
    for (let n = 0; n < 4; n++) {
      job(n);
      expect(packs()).toBeLessThanOrEqual(2);
    }
    // A branch that is packed and then deleted: pruning it needs packed-refs.lock.
    sh(`git -C ${origin} branch gone`);
    job(4);
    sh(`git -C ${mirror} pack-refs --all && git -C ${origin} branch -D gone`);
    writeFileSync(join(mirror, "packed-refs.lock"), "");
    // The names git uses while it receives a pack and while it repacks.
    for (const f of ["tmp_pack_x", ".tmp-1-pack-x.pack"]) writeFileSync(join(packDir, f), "x");
    job(5);
    expect(readdirSync(packDir).filter((f) => /^\.?tmp/.test(f))).toEqual([]);
    const gcRuns = () => units().filter((u) => u[0]!.endsWith("-gc")).length;
    const before = gcRuns();
    writeFileSync(join(T, "meminfo"), "MemTotal: 100000000 kB\nMemAvailable: 2000000 kB\n");
    job(6); // too little memory to spare: the job runs, the packing waits
    expect(gcRuns()).toBe(before);
    writeFileSync(join(T, "meminfo"), "MemTotal: 100000000 kB\nMemAvailable: 90000000 kB\n");
    sh(`git -C ${mirror} config gc.pruneExpire not-a-date`);
    for (let n = 7; n < 10; n++) job(n);
    expect(packs()).toBeGreaterThan(2);
    expect(gcRuns()).toBe(before + 1); // one failure, then a pause
  }, 60_000);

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
    expect(readFileSync(join(T, "out/meta"), "utf8")).toBe("COMMIT=main\nCACHE_KEY=default\nJOB_TIMEOUT=3600\nNSTEPS=1\nGPU=off\nSTEP_TIMEOUT_1=1800\nSTEP_TOOL_1=sh\n");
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

  it("defaults LEASE_POLL to 5s in dispatch.sh when LEASE_POLL is unset", () => {
    writeFileSync(join(T, "stub/lease-state"), "queued");
    // Stub sleep to record the requested interval and immediately grant the lease so the test stays fast.
    writeFileSync(join(T, "path/sleep"), `#!/bin/bash
printf '%s\\n' "$1" >> "$STUB_STATE/sleep-args"
rm -f "$STUB_STATE/lease-state"
`);
    chmodSync(join(T, "path/sleep"), 0o755);
    conf({ LEASE_WAIT: "60" });
    const id = spec({ commit: head(), steps: [{ argv: ["sh", "-c", "echo hi"] }] });
    const envWithoutLeasePoll = { ...env };
    delete envWithoutLeasePoll.LEASE_POLL;
    const r = spawnSync("bash", [join(DIR, "dispatch.sh")], { env: envWithoutLeasePoll, encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    expect(status(id).state).toBe("done");
    expect(readFileSync(join(T, "stub/sleep-args"), "utf8").trim().split("\n")).toContain("5");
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

  // INFER-633: GPU rendering in the owner's art session window. gpu-guard.py reads a fake /proc,
  // /sys and cgroup tree (PROC, SYS, CGROOT); the window is a marker file like the client writes.
  describe("GPU in an art session window (INFER-633)", () => {
    const PDEV = "0000:c5:00.0";
    const BOOT = "0b5e6f1c-1111-4222-8333-944455566677";
    const NODE = "/dev/dri/renderD128";
    const gpuConf = (extra: Record<string, string> = {}) => conf({
      GPU: "on", GPU_NODE: NODE, GPU_PDEV: PDEV, GPU_JOB_CGROUP: "/m5jobs.slice/m5jobs-krrender.slice",
      GPU_WINDOW: join(T, "run/gpu-window"), GPU_LOG: join(T, "state/gpu-windows.log"), GPU_JOB_MAX: "300",
      GPU_MIN_LEFT: "60", GPU_JOB_MAX_MIB: "8192", GPU_FOREIGN_MAX_MIB: "256", GPU_IDLE_MAX_MIB: "2048",
      GPU_WINDOW_MAX_MIN: "60", GPU_WINDOWS_PER_DAY: "3", GPU_HOURS: "0-24", GPU_TZ: Intl.DateTimeFormat().resolvedOptions().timeZone, BOOT_ID: join(T, "boot_id"),
      GPU_WINDOW_UID: String(process.getuid?.() ?? 0), GPU_LEASE_DIR: join(T, "gpu/lease"), GPU_LEASE_EXTRA_GIB: "8", GPU_GATE_ROOT: join(T, "gate"),
      GPU_GATEWAY_HEALTH: "http://127.0.0.1:9/healthz", GPU_LOCK_FILE: join(T, "gpu/lock/gpu.flock"), ...extra,
    });
    // What the running gateway reports on /healthz (the guard reads this file instead in tests).
    const fileId = (p: string) => { const st = statSync(p, { bigint: true }); return `${st.dev}:${st.ino}`; };
    const writeHealth = (over: Record<string, unknown> = {}) => writeFileSync(join(T, "gpu/health.json"), JSON.stringify({
      ok: true, gpuLease: { flock: 3, dirId: fileId(join(T, "gpu/lease")), flockId: fileId(join(T, "gpu/lock/gpu.flock")), writable: true, ...over },
    }));
    const openWindow = (minutes = 30) => {
      mkdirSync(join(T, "run"), { recursive: true, mode: 0o755 });
      chmodSync(join(T, "run"), 0o755);
      writeFileSync(join(T, "run/gpu-window"), `until=${Math.floor(Date.now() / 1000) + minutes * 60}\nboot=${BOOT}\ntoken=${randomBytes(16).toString("hex")}\nopened=${Math.floor(Date.now() / 1000)}\n`);
      chmodSync(join(T, "run/gpu-window"), 0o644);
    };
    const driverUsed = (mib: number) => writeFileSync(join(T, `gpu/sys/bus/pci/devices/${PDEV}/mem_info_gtt_used`), String(mib * 1048576));
    const client = (pid: number, cgroup: string, id: number, gttKib: number) => {
      const d = join(T, "gpu/proc", String(pid));
      mkdirSync(join(d, "fd"), { recursive: true });
      mkdirSync(join(d, "fdinfo"), { recursive: true });
      symlinkSync(NODE, join(d, "fd/5"));
      writeFileSync(join(d, "fdinfo/5"), `pos:\t0\nflags:\t02100002\ndrm-driver:\tamdgpu\ndrm-pdev:\t${PDEV}\ndrm-client-id:\t${id}\ndrm-memory-gtt:\t${gttKib} KiB\ndrm-memory-vram:\t0 KiB\n`);
      writeFileSync(join(d, "cgroup"), `0::${cgroup}\n`);
    };
    beforeEach(() => {
      for (const d of ["gpu/proc", `gpu/sys/bus/pci/devices/${PDEV}`, "gpu/cg", "gpu/lease", "gpu/lock"]) mkdirSync(join(T, d), { recursive: true });
      writeFileSync(join(T, "gpu/lock/gpu.flock"), ""); // the kernel lock file install creates
      writeHealth();
      driverUsed(90);
      writeFileSync(join(T, `gpu/sys/bus/pci/devices/${PDEV}/mem_info_vram_used`), "0");
      writeFileSync(join(T, "boot_id"), `${BOOT}\n`);
      Object.assign(env, { PROC: join(T, "gpu/proc"), SYS: join(T, "gpu/sys"), CGROOT: join(T, "gpu/cg"), POLL_MS: "50", GATEWAY_HEALTH_FILE: join(T, "gpu/health.json"), IMMUTABLE_CHECK: "off", LOCK_FILE: join(T, "gpu/lock/gpu.flock") });
      gpuConf();
    });
    const gpuProps = (u: string[]) => u.filter((p) => p === `BindPaths=${NODE}` || p.startsWith("DeviceAllow=") || p.startsWith("SupplementaryGroups="));
    const waitRunning = async (id: string) => {
      const t0 = Date.now();
      while (!(existsSync(join(T, "state/jobs", id, "status.json")) && status(id).state === "running" && existsSync(join(T, "stub", `pid.krutrok-render-${id}-s1`)))) {
        if (Date.now() - t0 > 20_000) throw new Error("job never started");
        await new Promise((ok) => setTimeout(ok, 100));
      }
      await new Promise((ok) => setTimeout(ok, 300)); // the guard takes its baseline
    };

    it("gives only the step units the render node, while a window is open and the GPU is free", () => {
      openWindow();
      const id = spec({ commit: head(), gpu: "prefer", steps: [{ argv: ["sh", "-c", "echo gpu=$KRUTROK_GPU"] }] });
      const r = dispatch();
      expect(r.status, r.stderr).toBe(0);
      expect(status(id).state).toBe("done");
      const all = units().filter((u) => u.includes("User=krutrok-job"));
      expect(gpuProps(all.find((u) => u[0].endsWith("-s1"))!)).toEqual([`BindPaths=${NODE}`, `DeviceAllow=${NODE} rw`, "SupplementaryGroups=render"]);
      for (const u of all.filter((x) => !x[0].endsWith("-s1"))) expect(gpuProps(u), u[0]).toEqual([]);
      // Xvfb has no DRI3: GPU steps get Mesa's software WSI, so RADV can present and llvmpipe is not picked.
      expect(all.find((u) => u[0].endsWith("-s1"))).toContain("Environment=MESA_VK_WSI_DEBUG=sw");
      for (const u of all.filter((x) => !x[0].endsWith("-s1"))) expect(u, u[0]).not.toContain("Environment=MESA_VK_WSI_DEBUG=sw");
      // Each GPU step starts with the GPU gate, inside its own unit, which then runs the step.
      const s1 = all.find((u) => u[0].endsWith("-s1"))!;
      expect(sh(`krutrok-render log ${id}`)).toContain("=== step 1 exited with 0 ==="); // the gate (stub-run) passed and ran the step
      expect(s1).toEqual(expect.arrayContaining([`BindReadOnlyPaths=${join(T, "gpu/lock")}/gpu.flock:${join(T, "gate")}/gpu.flock`, `BindReadOnlyPaths=${join(T, "run")}:${join(T, "gate")}/window`]));
      expect(s1.find((p) => p.startsWith("Environment=KRUTROK_GPU_GUARD_LOCK="))).toMatch(/\/gpu-stop\.lock$/);
      expect(s1).toContain(`Environment=KRUTROK_GPU_FLOCK_ID=${fileId(join(T, "gpu/lock/gpu.flock"))}`);
      for (const u of all.filter((x) => !x[0].endsWith("-s1"))) expect(u.join(" "), u[0]).not.toContain("KRUTROK_GPU_GUARD_LOCK");
      // The GPU unit keeps the whole sandbox.
      for (const p of ["PrivateDevices=yes", "DevicePolicy=closed", "PrivateNetwork=yes", "IPAddressDeny=any", "NoNewPrivileges=yes"]) {
        expect(all.find((u) => u[0].endsWith("-s1"))).toContain(p);
      }
      expect(sh(`krutrok-render log ${id}`)).toMatch(/=== GPU: on until \d\d:\d\d UTC \(art session window\), at most 300 s ===/);
    });

    it("runs a prefer job on the CPU when no window is open, and when GPU is off", () => {
      const a = spec({ commit: head(), gpu: "prefer", steps: [{ argv: ["sh", "-c", "true"] }] });
      expect(dispatch().status).toBe(0);
      expect(status(a).state).toBe("done");
      expect(sh(`krutrok-render log ${a}`)).toContain("=== GPU: not used (no art session window is open); the steps run on the CPU ===");
      conf(); // a configuration from before INFER-633: no GPU settings at all
      openWindow();
      const b = spec({ commit: head(), gpu: "prefer", steps: [{ argv: ["sh", "-c", "true"] }] });
      expect(dispatch().status).toBe(0);
      expect(sh(`krutrok-render log ${b}`)).toContain("GPU: not used (GPU rendering is not enabled on this host)");
      expect(units().flatMap(gpuProps)).toEqual([]);
    }, 30_000);

    it("never gives the GPU for a window of another boot, a foreign-owned or writable marker, or one ending now", () => {
      openWindow();
      writeFileSync(join(T, "run/gpu-window"), `until=${Math.floor(Date.now() / 1000) + 1800}\nboot=00000000-0000-4000-8000-000000000000\ntoken=${"a".repeat(32)}\n`);
      const a = spec({ commit: head(), gpu: "prefer", steps: [{ argv: ["sh", "-c", "true"] }] });
      expect(dispatch().status).toBe(0);
      expect(sh(`krutrok-render log ${a}`)).toContain("no art session window is open");
      openWindow();
      chmodSync(join(T, "run/gpu-window"), 0o666);
      const b = spec({ commit: head(), gpu: "prefer", steps: [{ argv: ["sh", "-c", "true"] }] });
      expect(dispatch().status).toBe(0);
      expect(sh(`krutrok-render log ${b}`)).toContain("no art session window is open");
      openWindow(0.5);
      const c = spec({ commit: head(), gpu: "prefer", steps: [{ argv: ["sh", "-c", "true"] }] });
      expect(dispatch().status).toBe(0);
      expect(sh(`krutrok-render log ${c}`)).toContain("the art session window is about to end");
      // A marker without its unique token (as written before round 2) is no window either.
      openWindow();
      writeFileSync(join(T, "run/gpu-window"), readFileSync(join(T, "run/gpu-window"), "utf8").replace(/^token=.*\n/m, ""));
      const d = spec({ commit: head(), gpu: "prefer", steps: [{ argv: ["sh", "-c", "true"] }] });
      expect(dispatch().status).toBe(0);
      expect(sh(`krutrok-render log ${d}`)).toContain("no art session window is open");
      expect(units().flatMap(gpuProps)).toEqual([]);
    }, 60_000);

    it("rejects a require job while production holds the GPU, without running a step", () => {
      openWindow();
      client(900, "/system.slice/llama-swap.service", 7, 70 * 1048576);
      driverUsed(72_000);
      const id = spec({ commit: head(), gpu: "require", steps: [{ argv: ["sh", "-c", "echo SHOULD-NOT-RUN"] }] });
      expect(dispatch().status).toBe(0);
      expect(status(id)).toMatchObject({ state: "rejected", detail: "the job requires the GPU, but the GPU is in use by production" });
      expect(units().map((u) => u[0])).not.toContain(`krutrok-render-${id}-s1`);
      expect(sh(`krutrok-render log ${id}`)).not.toContain("SHOULD-NOT-RUN");
    });

    it("stops a GPU job at once when production starts using the GPU", async () => {
      openWindow();
      const id = spec({ commit: head(), gpu: "require", steps: [{ argv: ["sh", "-c", "echo started; exec sleep 30"] }] });
      const child = spawn("bash", [join(DIR, "dispatch.sh")], { env, stdio: "ignore" });
      const done = new Promise<number | null>((ok) => child.on("exit", ok));
      await waitRunning(id);
      driverUsed(30_000); // a model loads
      expect(await done).toBe(0);
      expect(status(id)).toMatchObject({ state: "failed", detail: "stopped: production needs the GPU" });
      expect(readFileSync(join(T, "stub/log"), "utf8")).toContain(`kill --signal=SIGKILL krutrok-render-${id}-s*.service`);
      expect(existsSync(join(T, "state/jobs", id, "result.tar"))).toBe(false);
    }, 30_000);

    it("stops a GPU job when the owner closes the window", async () => {
      openWindow();
      const id = spec({ commit: head(), gpu: "require", steps: [{ argv: ["sh", "-c", "exec sleep 30"] }] });
      const child = spawn("bash", [join(DIR, "dispatch.sh")], { env, stdio: "ignore" });
      const done = new Promise<number | null>((ok) => child.on("exit", ok));
      await waitRunning(id);
      rmSync(join(T, "run/gpu-window"));
      expect(await done).toBe(0);
      expect(status(id)).toMatchObject({ state: "failed", detail: "stopped: the art session window was closed" });
    }, 30_000);

    it("never gives the GPU while the gateway's GPU lease is held or awaited", () => {
      openWindow();
      mkdirSync(join(T, "gpu/lease/.holder"));
      const a = spec({ commit: head(), gpu: "require", steps: [{ argv: ["sh", "-c", "true"] }] });
      expect(dispatch().status).toBe(0);
      expect(status(a)).toMatchObject({ state: "rejected", detail: "the job requires the GPU, but the GPU is in use by production" });
      rmSync(join(T, "gpu/lease/.holder"), { recursive: true });
      writeFileSync(join(T, "gpu/lease/0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.json"), "{}");
      const b = spec({ commit: head(), gpu: "prefer", steps: [{ argv: ["sh", "-c", "true"] }] });
      expect(dispatch().status).toBe(0);
      expect(sh(`krutrok-render log ${b}`)).toContain("GPU: not used (the GPU is in use by production)");
      expect(units().flatMap(gpuProps)).toEqual([]);
    });

    it("gives no GPU while a lease holder has the kernel lock, and keeps its own share until the job's units are gone", async () => {
      openWindow();
      const lk = join(T, "gpu/lock/gpu.flock");
      const holder = spawn("flock", ["-x", lk, "-c", "echo held; exec cat >/dev/null"], { stdio: ["pipe", "pipe", "ignore"] });
      await new Promise<void>((ok) => holder.stdout!.once("data", () => ok()));
      const a = spec({ commit: head(), gpu: "require", steps: [{ argv: ["sh", "-c", "true"] }] });
      expect(dispatch().status).toBe(0);
      expect(status(a)).toMatchObject({ state: "rejected", detail: "the job requires the GPU, but the GPU is in use by production" });
      await new Promise<void>((ok) => { holder.once("close", () => ok()); holder.stdin!.end(); });
      const b = spec({ commit: head(), gpu: "require", steps: [{ argv: ["sh", "-c", "exec sleep 30"] }] });
      const child = spawn("bash", [join(DIR, "dispatch.sh")], { env, stdio: "ignore" });
      const done = new Promise<number | null>((ok) => child.on("exit", ok));
      await waitRunning(b);
      expect(spawnSync("flock", ["-x", "-n", lk, "true"]).status).toBe(1); // dispatcher, guard and step hold it
      sh("krutrok-render cancel " + b);
      expect(await done).toBe(0);
      // All shares go with the job: gpu_end waits for the fence to let go before anything else runs.
      expect(spawnSync("flock", ["-x", "-n", lk, "true"]).status).toBe(0);
      // The fence is its own unit, out of reach of the patterns that stop the job's units.
      const names = units().map((u) => u[0]);
      expect(names).toContain(`krutrok-gpufence-${b}`);
      expect(names.filter((n) => n.startsWith(`krutrok-render-${b}-`)).some((n) => n.includes("fence"))).toBe(false);
    }, 30_000);

    it("stops a GPU job when its window is closed and another one opened before the next poll", async () => {
      openWindow();
      const id = spec({ commit: head(), gpu: "require", steps: [{ argv: ["sh", "-c", "exec sleep 30"] }] });
      const child = spawn("bash", [join(DIR, "dispatch.sh")], { env, stdio: "ignore" });
      const done = new Promise<number | null>((ok) => child.on("exit", ok));
      await waitRunning(id);
      openWindow(40); // a new marker replaces the old one at once
      expect(await done).toBe(0);
      expect(status(id)).toMatchObject({ state: "failed", detail: "stopped: the art session window was closed" });
    }, 30_000);

    const m5jobCalls = () => (existsSync(join(T, "stub/m5-job")) ? readFileSync(join(T, "stub/m5-job"), "utf8").trim().split("\n") : []);

    it("reserves the job's GPU memory in its M5 job queue slot, and only for GPU jobs", () => {
      openWindow();
      spec({ commit: head(), gpu: "prefer", steps: [{ argv: ["sh", "-c", "true"] }] });
      expect(dispatch().status).toBe(0);
      expect(m5jobCalls()).toContain("lease-enqueue krrender --mem 13"); // LEASE_GIB 5 + 8 GiB GPU budget
      rmSync(join(T, "stub/m5-job"), { force: true });
      spec({ commit: head(), steps: [{ argv: ["sh", "-c", "true"] }] });
      expect(dispatch().status).toBe(0);
      expect(m5jobCalls()).toContain("lease-enqueue krrender --mem 5");
    }, 15_000);

    it("runs the GPU probe only on request, inside the dispatcher service's queue slot, and reports its result", () => {
      const lib = join(T, "lib");
      mkdirSync(lib);
      for (const f of ["job.py", "step.py", "gpu-guard.py", "gpu-gate.py"]) writeFileSync(join(lib, f), readFileSync(join(DIR, f)));
      writeFileSync(join(lib, "sandbox.sh"), "#!/bin/sh\necho 'RESIDUE-OK vram=384MiB gtt=5248MiB'\necho 'GPU Using Device #0: AMD Radeon 8060S (RADV GFX1151)'\necho probe-done\n");
      chmodSync(join(lib, "sandbox.sh"), 0o755);
      gpuConf({ GPU: "probe", LIB: lib });
      openWindow();
      expect(dispatch().status).toBe(0);
      expect(existsSync(join(T, "state/gpu-probe.result"))).toBe(false); // no request, no probe
      writeFileSync(join(T, "state/gpu-probe.request"), "");
      expect(dispatch().status).toBe(0);
      expect(existsSync(join(T, "state/gpu-probe.request"))).toBe(false);
      const result = readFileSync(join(T, "state/gpu-probe.result"), "utf8");
      expect(result).toContain("probe-done");
      expect(result.trim().split("\n").at(-1)).toBe("rc=0");
      expect(m5jobCalls()).toContain("lease-enqueue krrender --mem 13");
      const probe = units().find((u) => /^krutrok-render-gpuprobe-\d+-s1$/.test(u[0]));
      expect(gpuProps(probe!)).toEqual([`BindPaths=${NODE}`, `DeviceAllow=${NODE} rw`, "SupplementaryGroups=render"]);
      expect(readdirSync(join(T, "gpu/lease"))).toEqual([]); // the guard writes nothing there
      // Without a window the probe is inconclusive, never a pass.
      rmSync(join(T, "run/gpu-window"));
      writeFileSync(join(T, "state/gpu-probe.request"), "");
      expect(dispatch().status).toBe(0);
      expect(readFileSync(join(T, "state/gpu-probe.result"), "utf8").trim().split("\n").at(-1)).toBe("rc=1");
      // A residue hit decides the run even when the probe did not finish afterwards.
      openWindow();
      writeFileSync(join(lib, "sandbox.sh"), "#!/bin/sh\necho 'LEAK GPU memory residue: 7 bytes not zero in 64 MiB of fresh vram (0 marker hits)'\n");
      writeFileSync(join(T, "state/gpu-probe.request"), "");
      expect(dispatch().status).toBe(0);
      const leak = readFileSync(join(T, "state/gpu-probe.result"), "utf8");
      expect(leak).toContain("GPU probe failed: GPU memory residue (no-go)");
      expect(leak).not.toContain("INCONCLUSIVE");
      expect(leak.trim().split("\n").at(-1)).toBe("rc=1");
      // No positive residue verdict (a lost line): never a pass.
      openWindow();
      writeFileSync(join(lib, "sandbox.sh"), "#!/bin/sh\necho 'GPU Using Device #0: AMD Radeon 8060S (RADV GFX1151)'\necho probe-done\n");
      writeFileSync(join(T, "state/gpu-probe.request"), "");
      expect(dispatch().status).toBe(0);
      const nores = readFileSync(join(T, "state/gpu-probe.result"), "utf8");
      expect(nores).toContain("INCONCLUSIVE: no clean residue result");
      expect(nores.trim().split("\n").at(-1)).toBe("rc=1");
      // Too little residue coverage: inconclusive, not a failure of the host.
      openWindow();
      writeFileSync(join(lib, "sandbox.sh"), "#!/bin/sh\necho 'INCONCLUSIVE the residue scan mapped only 64 MiB of vram (needs 128 MiB)'\necho 'GPU Using Device #0: AMD Radeon 8060S (RADV GFX1151)'\necho probe-done\n");
      writeFileSync(join(T, "state/gpu-probe.request"), "");
      expect(dispatch().status).toBe(0);
      const inc = readFileSync(join(T, "state/gpu-probe.result"), "utf8");
      expect(inc).toContain("INCONCLUSIVE: the residue test did not cover enough GPU memory");
      expect(inc).not.toContain("GPU probe passed");
      expect(inc.trim().split("\n").at(-1)).toBe("rc=1");
      // The right output (including RESIDUE-OK and even a trailing INCONCLUSIVE) from a unit that
      // then fails must report the unit exit failure rather than falling through to INCONCLUSIVE.
      openWindow();
      writeFileSync(join(lib, "sandbox.sh"), "#!/bin/sh\necho 'RESIDUE-OK vram=384MiB gtt=5248MiB'\necho 'INCONCLUSIVE low coverage'\necho 'GPU Using Device #0: AMD Radeon 8060S (RADV GFX1151)'\necho probe-done\nexit 1\n");
      writeFileSync(join(T, "state/gpu-probe.request"), "");
      expect(dispatch().status).toBe(0);
      const unitFail = readFileSync(join(T, "state/gpu-probe.result"), "utf8");
      expect(unitFail).toContain("GPU probe failed: its unit exited with 1");
      expect(unitFail).not.toContain("INCONCLUSIVE:");
      expect(unitFail.trim().split("\n").at(-1)).toBe("rc=1");
    }, 90_000);

    it("starts no further GPU step once the window that admitted the job is gone", () => {
      openWindow();
      const win = join(T, "run/gpu-window");
      const id = spec({ commit: head(), gpu: "require", steps: [{ argv: ["sh", "-c", `rm -f ${win}`] }, { argv: ["sh", "-c", "echo SECOND-STEP"] }] });
      expect(dispatch().status).toBe(0);
      expect(status(id)).toMatchObject({ state: "failed", detail: "stopped: the art session window was closed" });
      expect(units().map((u) => u[0])).not.toContain(`krutrok-render-${id}-s2`);
      expect(sh(`krutrok-render log ${id}`)).not.toContain("SECOND-STEP");
      expect(readdirSync(join(T, "gpu/lease"))).toEqual([]);
    }, 30_000);

    it("refuses an unknown gpu value", () => {
      const id = spec({ commit: head(), gpu: "maybe", steps: [{ argv: ["sh", "-c", "true"] }] });
      expect(dispatch().status).toBe(0);
      expect(status(id)).toMatchObject({ state: "rejected", detail: "gpu must be off, prefer or require" });
    });

    it.skipIf(process.getuid?.() !== 0)("lets only root open a bounded window, one at a time and a few a day", () => {
      gpuConf({ GPU_WINDOW_UID: "0" });
      const out = sh("krutrok-render gpu-window open 30");
      expect(out).toMatch(/^art session window open until \d\d:\d\d \S+\nGPU: free: /);
      const w = readFileSync(join(T, "run/gpu-window"), "utf8");
      const until = Number(/^until=(\d+)$/m.exec(w)?.[1]);
      // 30 minutes, clamped at local midnight (GPU_HOURS 0-24) when the test runs late at night.
      const midnight = new Date(); midnight.setHours(24, 0, 0, 0);
      expect(Math.abs(until - Math.min(Date.now() / 1000 + 1800, midnight.getTime() / 1000))).toBeLessThan(5);
      expect(w).toContain(`boot=${BOOT}`);
      expect((statSync(join(T, "run/gpu-window")).mode & 0o777).toString(8)).toBe("644");
      expect(sh("krutrok-render gpu-window status")).toMatch(/^art session window open until/);
      expect(() => sh("krutrok-render gpu-window open 10")).toThrow(/already open/);
      expect(() => sh("krutrok-render gpu-window open 61")).toThrow(/1 to 60/);
      sh("krutrok-render gpu-window close");
      expect(existsSync(join(T, "run/gpu-window"))).toBe(false);
      sh("krutrok-render gpu-window open 5 && krutrok-render gpu-window close && krutrok-render gpu-window open 5 && krutrok-render gpu-window close");
      expect(() => sh("krutrok-render gpu-window open 5")).toThrow(/3 windows were opened today/);
      conf();
      expect(() => sh("krutrok-render gpu-window status")).toThrow(/GPU rendering is off/);
    });

    it.skipIf(process.getuid?.() !== 0 || !existsSync("/usr/share/zoneinfo/Asia/Tokyo") || !existsSync("/usr/share/zoneinfo/America/New_York"))("counts the window hours in the owner's time zone, not the host's, and refuses an unknown zone", () => {
      const hourIn = (tz: string) => Number(new Intl.DateTimeFormat("en-GB", { hour: "2-digit", hourCycle: "h23", timeZone: tz }).format(new Date()));
      // Not across an hour boundary: wait for the next hour if this one ends within 20 s.
      const now = new Date();
      if (now.getUTCMinutes() === 59 && now.getUTCSeconds() >= 40) spawnSync("sleep", [String(61 - now.getUTCSeconds())]);
      const h = hourIn("Asia/Tokyo");
      const hours = `${h}-${h + 1}`;
      // New York is 13 or 14 hours behind Tokyo: the same hours are closed there now.
      gpuConf({ GPU_WINDOW_UID: "0", GPU_HOURS: hours, GPU_TZ: "America/New_York" });
      expect(() => sh("krutrok-render gpu-window open 5")).toThrow(/daytime only/);
      gpuConf({ GPU_WINDOW_UID: "0", GPU_HOURS: "0-24", GPU_TZ: "Nowhere/Atlantis" });
      expect(() => sh("krutrok-render gpu-window open 5")).toThrow(/not a time zone/);
      gpuConf({ GPU_WINDOW_UID: "0", GPU_HOURS: hours, GPU_TZ: "Asia/Tokyo" });
      expect(sh("krutrok-render gpu-window open 5")).toMatch(/^art session window open until \d\d:\d\d JST/);
      sh("krutrok-render gpu-window close");
    });

    describe("gpu-guard.py", () => {
      // `watch` runs the way the dispatcher runs it: in the background, and sent SIGTERM (gpu_end)
      // once its stop file is there.
      const guard = (args: string[], extra: Record<string, string> = {}, pre = "") => spawnSync("bash", ["-c", args[0] !== "watch"
        ? `exec python3 -I "$G" "$@"`
        : `${pre}
python3 -I "$G" "$@" & g=$!
while kill -0 $g 2>/dev/null && [ ! -s "$3" ]; do sleep 0.05; done
sleep 0.3
kill -TERM $g 2>/dev/null; wait $g`, "guard", ...args], {
        env: { ...env, G: join(DIR, "gpu-guard.py"), JOB_SLICE: "/m5jobs.slice/m5jobs-krrender.slice", LEASE_DIR: join(T, "gpu/lease"), DRAIN_S: "1", ...extra }, encoding: "utf8", timeout: 20_000,
      });
      const JOB_CG = "/m5jobs.slice/m5jobs-krrender.slice/krutrok-render-x-s1.service";
      const jobClient = (pid: number, id: number, gttKib: number) => {
        client(pid, JOB_CG, id, gttKib);
        mkdirSync(join(T, "gpu/cg", JOB_CG), { recursive: true });
        writeFileSync(join(T, "gpu/cg", JOB_CG, "cgroup.procs"), `${pid}\n`);
        writeFileSync(join(T, "gpu/cg/m5jobs.slice/m5jobs-krrender.slice/cgroup.events"), "populated 1\nfrozen 0\n");
      };
      const stopFile = () => join(T, "gpu-stop");
      const until = () => String(Math.floor(Date.now() / 1000) + 600);

      it("finds the GPU free with no other client, and busy (sizes only) when production holds it", () => {
        expect(guard(["free", PDEV]).status).toBe(0);
        client(900, "/system.slice/llama-swap.service", 7, 70 * 1048576);
        const r = guard(["free", PDEV]);
        expect(r.status).toBe(1);
        expect(r.stdout).toMatch(/^busy: 1 other GPU client\(s\) hold 71680 MiB/);
        expect(r.stdout).not.toMatch(/llama/);
      });

      it("counts the largest of drm-total, drm-resident and drm-memory per region, and ignores other fds", () => {
        const d = join(T, "gpu/proc/901");
        mkdirSync(join(d, "fdinfo"), { recursive: true });
        mkdirSync(join(d, "fd"), { recursive: true });
        symlinkSync(NODE, join(d, "fd/3"));
        writeFileSync(join(d, "fdinfo/3"), `drm-driver:\tamdgpu\ndrm-pdev:\t${PDEV}\ndrm-client-id:\t9\ndrm-total-gtt:\t200 MiB\ndrm-resident-gtt:\t100 MiB\ndrm-total-vram:\t100 MiB\n`);
        symlinkSync("/dev/dri/renderD129", join(d, "fd/4"));
        writeFileSync(join(d, "fdinfo/4"), `drm-driver:\ti915\ndrm-client-id:\t1\ndrm-total-system0:\t50 GiB\n`);
        symlinkSync("/tmp/x", join(d, "fd/6"));
        writeFileSync(join(d, "fdinfo/6"), `drm-driver:\tamdgpu\ndrm-pdev:\t${PDEV}\ndrm-client-id:\t10\ndrm-total-gtt:\t50 GiB\n`);
        writeFileSync(join(d, "cgroup"), "0::/user.slice\n");
        expect(guard(["free", PDEV]).stdout).toMatch(/^busy: 1 other GPU client\(s\) hold 300 MiB/);
        // The job slice's own clients are not "other" clients.
        rmSync(d, { recursive: true });
        jobClient(902, 11, 1024 * 1024);
        expect(guard(["free", PDEV]).status).toBe(0);
      });

      it("is busy when the driver counts more than the idle ceiling, and unknown when it cannot read it", () => {
        driverUsed(4096);
        expect(guard(["free", PDEV]).status).toBe(1);
        rmSync(join(T, `gpu/sys/bus/pci/devices/${PDEV}/mem_info_gtt_used`));
        expect(guard(["free", PDEV]).status).toBe(2);
      });

      it("kills the job's step units when the job holds more GPU memory than allowed", () => {
        jobClient(903, 12, 9 * 1048576);
        driverUsed(9300);
        const r = guard(["watch", PDEV, stopFile(), until(), "krutrok-render-x-s*.service"]);
        expect(r.status).toBe(3);
        expect(readFileSync(stopFile(), "utf8")).toBe("stopped: the job used more than 8192 MiB of GPU memory\n");
        expect(readFileSync(join(T, "stub/log"), "utf8")).toContain("kill --signal=SIGKILL krutrok-render-x-s*.service");
      });

      it("stops the job when a new client opens the GPU, even before it allocates", () => {
        jobClient(904, 13, 1024);
        const p = spawn("python3", ["-I", join(DIR, "gpu-guard.py"), "watch", PDEV, stopFile(), until(), "krutrok-render-x-s*.service"],
          { env: { ...env, JOB_SLICE: "/m5jobs.slice/m5jobs-krrender.slice", LEASE_DIR: join(T, "gpu/lease"), DRAIN_S: "1" }, stdio: "ignore" });
        return new Promise<void>((ok, fail) => {
          setTimeout(() => client(905, "/system.slice/llama-swap.service", 14, 0), 500);
          const term = setInterval(() => { if (existsSync(stopFile())) { clearInterval(term); setTimeout(() => p.kill("SIGTERM"), 200); } }, 50);
          const t = setTimeout(() => { p.kill(); fail(new Error("the guard did not stop the job")); }, 10_000);
          p.on("exit", (code) => {
            clearTimeout(t);
            try {
              expect(code).toBe(3);
              expect(readFileSync(stopFile(), "utf8")).toBe("stopped: production needs the GPU\n");
              ok();
            } catch (e) { fail(e); }
          });
        });
      }, 15_000);

      it("stops the job at the window's end and fails closed when it cannot read the GPU", () => {
        const past = String(Math.floor(Date.now() / 1000) - 1);
        expect(guard(["watch", PDEV, stopFile(), past, "krutrok-render-x-s*.service"]).status).toBe(3);
        expect(readFileSync(stopFile(), "utf8")).toBe("stopped: the art session window ended\n");
        rmSync(join(T, `gpu/sys/bus/pci/devices/${PDEV}/mem_info_vram_used`));
        expect(guard(["watch", PDEV, stopFile(), until(), "krutrok-render-x-s*.service"]).status).toBe(3);
        expect(readFileSync(stopFile(), "utf8")).toMatch(/^stopped: the GPU guard could not check the GPU/);
      });

      it("stops at once when production took the GPU between the dispatcher's check and its own start", () => {
        client(906, "/system.slice/llama-swap.service", 15, 70 * 1048576);
        const r = guard(["watch", PDEV, stopFile(), until(), "krutrok-render-x-s*.service"]);
        expect(r.status).toBe(3);
        expect(readFileSync(stopFile(), "utf8")).toBe("stopped: production needs the GPU\n");
      });

      it("is busy while the GPU lease is held, unknown without a lease directory, and stops a job when a waiter arrives", () => {
        mkdirSync(join(T, "gpu/lease/.holder"));
        expect(guard(["free", PDEV]).stdout).toBe("busy: the GPU lease is held\n");
        expect(guard(["free", PDEV], { LEASE_DIR: join(T, "nope") }).status).toBe(2);
        rmSync(join(T, "gpu/lease/.holder"), { recursive: true });
        const p = guard(["watch", PDEV, stopFile(), until(), "krutrok-render-x-s*.service"], {}, `(sleep 0.5; echo '{}' >"$LEASE_DIR/x.json") &`);
        expect(p.status).toBe(3);
        expect(existsSync(stopFile() + ".ready")).toBe(true);
        expect(readFileSync(stopFile(), "utf8")).toBe("stopped: production needs the GPU\n");
        // The guard never writes into the lease directory: only the waiter's ticket is there.
        expect(readdirSync(join(T, "gpu/lease")).sort()).toEqual(["x.json"]);
      });

      it("does not take a job's own allocation between two reads for production", () => {
        // Driver growth that the job's clients explain on the next sample is never production.
        jobClient(907, 16, 512 * 1024);
        driverUsed(90 + 512);
        const p = spawnSync("bash", ["-c", `exec timeout 1.5 python3 -I ${join(DIR, "gpu-guard.py")} watch ${PDEV} ${stopFile()} ${until()} 'krutrok-render-x-s*.service'`],
          { env: { ...env, JOB_SLICE: "/m5jobs.slice/m5jobs-krrender.slice", LEASE_DIR: join(T, "gpu/lease"), DRAIN_S: "1" }, encoding: "utf8", timeout: 10_000 });
        expect(p.status).toBe(124); // still watching when timeout ends it
        expect(existsSync(stopFile())).toBe(false);
      });

      it("holds its liveness lock for its whole life, readable by the gate", async () => {
        const p = spawn("bash", ["-c", 'umask 027; exec python3 -I "$0" "$@"', join(DIR, "gpu-guard.py"), "watch", PDEV, stopFile(), until(), "krutrok-render-x-s*.service"],
          { env: { ...env, JOB_SLICE: "/m5jobs.slice/m5jobs-krrender.slice", LEASE_DIR: join(T, "gpu/lease"), DRAIN_S: "1" }, stdio: "ignore" });
        const exited = new Promise<number | null>((ok) => p.on("exit", ok));
        const t0 = Date.now();
        while (!existsSync(stopFile() + ".ready")) {
          if (Date.now() - t0 > 10_000) throw new Error("the guard never got ready");
          await new Promise((ok) => setTimeout(ok, 50));
        }
        expect(statSync(stopFile() + ".lock").mode & 0o777).toBe(0o644);
        expect(spawnSync("flock", ["-s", "-n", stopFile() + ".lock", "true"]).status).toBe(1); // held: alive
        // It names the lock file the gateway confirmed, and holds its own share of that lock.
        expect(readFileSync(stopFile() + ".ready", "utf8")).toBe(`ready ${fileId(join(T, "gpu/lock/gpu.flock"))}\n`);
        expect(spawnSync("flock", ["-x", "-n", join(T, "gpu/lock/gpu.flock"), "true"]).status).toBe(1);
        p.kill("SIGTERM");
        expect(await exited).toBe(0);
        expect(spawnSync("flock", ["-s", "-n", stopFile() + ".lock", "true"]).status).toBe(0); // gone
        expect(spawnSync("flock", ["-x", "-n", join(T, "gpu/lock/gpu.flock"), "true"]).status).toBe(0);
        expect(readdirSync(join(T, "gpu/lease"))).toEqual([]); // nothing written into the lease directory
      }, 20_000);

      it("keeps its share of the kernel lock until no process of the job is left, even after it was told to end", async () => {
        jobClient(906, 15, 1024); // a step process that dropped its own lock but still runs
        const p = spawn("python3", ["-I", join(DIR, "gpu-guard.py"), "watch", PDEV, stopFile(), until(), "krutrok-render-x-s*.service"],
          { env: { ...env, JOB_SLICE: "/m5jobs.slice/m5jobs-krrender.slice", LEASE_DIR: join(T, "gpu/lease"), DRAIN_S: "1", SYSTEMCTL: join(T, "no-such-systemctl") }, stdio: "ignore" });
        const exited = new Promise<number | null>((ok) => p.on("exit", ok));
        const t0 = Date.now();
        while (!existsSync(stopFile() + ".ready")) {
          if (Date.now() - t0 > 10_000) throw new Error("the guard never got ready");
          await new Promise((ok) => setTimeout(ok, 50));
        }
        p.kill("SIGTERM");
        await new Promise((ok) => setTimeout(ok, 2500)); // longer than DRAIN_S: the slice is still not empty
        expect(p.exitCode).toBe(null);
        expect(spawnSync("flock", ["-x", "-n", join(T, "gpu/lock/gpu.flock"), "true"]).status).toBe(1); // production still waits
        rmSync(join(T, "gpu/cg/m5jobs.slice/m5jobs-krrender.slice/krutrok-render-x-s1.service/cgroup.procs")); // the process is gone
        await new Promise((ok) => setTimeout(ok, 1500));
        expect(p.exitCode).toBe(null); // the slice's own events still say populated: no proof yet
        writeFileSync(join(T, "gpu/cg/m5jobs.slice/m5jobs-krrender.slice/cgroup.events"), "populated 0\nfrozen 0\n");
        expect(await exited).toBe(0);
        expect(spawnSync("flock", ["-x", "-n", join(T, "gpu/lock/gpu.flock"), "true"]).status).toBe(0);
      }, 20_000);

      it("fence: keeps a share of the lock outside the dispatcher until the slice is proven empty and the dispatcher is done or gone", async () => {
        const lk = join(T, "gpu/lock/gpu.flock");
        const ready = join(T, "fence.ready"), done = join(T, "fence.done");
        const fence = (state: string) => {
          const p = spawn("python3", ["-I", join(DIR, "gpu-guard.py"), "fence", ready, done, "krutrok-render-dispatch.service"],
            { env: { ...env, JOB_SLICE: "/m5jobs.slice/m5jobs-krrender.slice", STUB_UNIT_STATE: state }, stdio: "ignore" });
          return { p, exited: new Promise<number | null>((ok) => p.on("exit", ok)) };
        };
        const waitReady = async () => {
          const t0 = Date.now();
          while (!existsSync(ready)) {
            if (Date.now() - t0 > 10_000) throw new Error("the fence never got ready");
            await new Promise((ok) => setTimeout(ok, 50));
          }
        };
        const held = () => spawnSync("flock", ["-x", "-n", lk, "true"]).status === 1;
        jobClient(907, 16, 1024); // the slice is populated
        const a = fence("active");
        await waitReady();
        expect(held()).toBe(true);
        a.p.kill("SIGTERM"); // ignored: stopping it early would drop the fence
        writeFileSync(done, "");
        await new Promise((ok) => setTimeout(ok, 1200));
        expect(held()).toBe(true); // done, but the slice is still populated
        writeFileSync(join(T, "gpu/cg/m5jobs.slice/m5jobs-krrender.slice/cgroup.events"), "populated 0\n");
        expect(await a.exited).toBe(0);
        expect(held()).toBe(false);
        expect(existsSync(ready)).toBe(false); // it says it has let go
        // The dispatcher service ended without gpu_end: an empty slice and an inactive unit suffice.
        rmSync(done);
        const b = fence("inactive");
        expect(await b.exited).toBe(0); // took its share, then let go at once
        // A lease holder has the lock: no fence.
        const holder = spawn("flock", ["-x", lk, "-c", "echo held; exec cat >/dev/null"], { stdio: ["pipe", "pipe", "ignore"] });
        await new Promise<void>((ok) => holder.stdout!.once("data", () => ok()));
        expect(await fence("active").exited).toBe(1);
        expect(existsSync(ready)).toBe(false);
        await new Promise<void>((ok) => { holder.once("close", () => ok()); holder.stdin!.end(); });
      }, 30_000);

      it("needs positive proof that the slice is empty: an unreadable or missing cgroup.events is not", async () => {
        jobClient(908, 17, 1024);
        rmSync(join(T, "gpu/cg/m5jobs.slice/m5jobs-krrender.slice/cgroup.events"));
        const ready = join(T, "fence.ready"), done = join(T, "fence.done");
        writeFileSync(done, "");
        const p = spawn("python3", ["-I", join(DIR, "gpu-guard.py"), "fence", ready, done, "krutrok-render-dispatch.service"],
          { env: { ...env, JOB_SLICE: "/m5jobs.slice/m5jobs-krrender.slice", STUB_UNIT_STATE: "inactive" }, stdio: "ignore" });
        const exited = new Promise<number | null>((ok) => p.on("exit", ok));
        await new Promise((ok) => setTimeout(ok, 1500));
        expect(p.exitCode).toBe(null); // the slice exists but says nothing: keep the fence
        rmSync(join(T, "gpu/cg/m5jobs.slice"), { recursive: true }); // the slice is gone
        expect(await exited).toBe(0);
      }, 20_000);

      it("trusts only a gateway that reports taking the kernel lock on this very file", () => {
        expect(guard(["free", PDEV]).status).toBe(0);
        for (const [over, why] of [
          [{ flock: 2 }, /does not take the GPU kernel lock/],
          [{ dirId: "1:2" }, /another GPU lease directory/],
          [{ writable: false }, /another GPU lease directory/],
          [{ flockId: null }, /another GPU lock file/],
        ] as const) {
          writeHealth(over);
          const r = guard(["free", PDEV]);
          expect(r.status, JSON.stringify(over)).toBe(2);
          expect(r.stdout).toMatch(why);
        }
        writeHealth();
        expect(guard(["free", PDEV], { GATEWAY_HEALTH_FILE: "", GATEWAY_HEALTH: "" }).stdout).toMatch(/no gateway health endpoint/);
        expect(guard(["free", PDEV], { GATEWAY_HEALTH_FILE: "", GATEWAY_HEALTH: "http://127.0.0.1:1/healthz" }).status).toBe(2); // unreachable
        // A watch whose gateway is gone stops before it is ready.
        writeHealth({ flock: 2 });
        const w = guard(["watch", PDEV, stopFile(), until(), "krutrok-render-x-s*.service"]);
        expect(w.status).toBe(3);
        expect(existsSync(stopFile() + ".ready")).toBe(false);
      }, 20_000);

      it("refuses a lock file that is not immutable", () => {
        const r = guard(["free", PDEV], { IMMUTABLE_CHECK: "on" }); // the test file system has no +i flag set
        expect(r.status).toBe(2);
        expect(r.stdout).toMatch(/not immutable/);
      }, 20_000);

      it("stops the job when the lock file is replaced while it runs", () => {
        const lk = join(T, "gpu/lock/gpu.flock");
        const p = guard(["watch", PDEV, stopFile(), until(), "krutrok-render-x-s*.service"], {},
          `(sleep 0.5; : >"$LOCK_FILE.new"; mv -f "$LOCK_FILE.new" "$LOCK_FILE") &`);
        expect(p.status).toBe(3);
        expect(readFileSync(stopFile(), "utf8")).toBe("stopped: the GPU lock file changed\n");
        expect(existsSync(lk)).toBe(true);
      }, 20_000);

      it("the GPU gate runs the step only with the shared kernel lock, a live guard, the admitting window and no stop", async () => {
        const gate = join(T, "gate");
        mkdirSync(join(gate, "window"), { recursive: true });
        writeFileSync(join(gate, "gpu.flock"), "");
        const token = "ab".repeat(16);
        const until = Math.floor(Date.now() / 1000) + 600;
        const guardLock = join(T, "guard.lock");
        writeFileSync(guardLock, "");
        const win = (u = until, t = token) => writeFileSync(join(gate, "window/gpu-window"), `until=${u}\nboot=x\ntoken=${t}\n`);
        // The step reports whether it still holds the shared lock (a lease holder's LOCK_EX fails).
        const stepCmd = ["/bin/sh", "-c", `flock -x -n ${join(gate, "gpu.flock")} true && echo NOT-HELD || echo STEP-HOLDS-LOCK`];
        const run = (e: Record<string, string> = {}) => spawnSync("python3", ["-I", join(DIR, "gpu-gate.py"), ...stepCmd], {
          env: { PATH: "/usr/bin:/bin", KRUTROK_GPU_GATE_ROOT: gate, KRUTROK_GPU_GUARD_LOCK: guardLock, KRUTROK_GPU_WINDOW: `${until}:${token}`, KRUTROK_GPU_STOP: join(T, "gate-stop"), KRUTROK_GPU_FLOCK_ID: fileId(join(gate, "gpu.flock")), ...e }, encoding: "utf8",
        });
        const hold = async (file: string, mode: string) => {
          const c = spawn("flock", [mode, file, "-c", "echo held; exec cat >/dev/null"], { stdio: ["pipe", "pipe", "ignore"] });
          await new Promise<void>((ok) => c.stdout!.once("data", () => ok()));
          return () => new Promise<void>((ok) => { c.once("close", () => ok()); c.stdin!.end(); });
        };
        const refused = (r: ReturnType<typeof run>) => { expect(r.status).toBe(75); expect(r.stdout).toBe(""); };
        win();
        refused(run()); // no guard holds its lock: unsupervised
        const releaseGuard = await hold(guardLock, "-x");
        expect(run().stdout).toBe("STEP-HOLDS-LOCK\n"); // passed, and the lock lives across exec
        const releaseLease = await hold(join(gate, "gpu.flock"), "-x");
        refused(run()); // a lease holder runs: the kernel lock is taken
        await releaseLease();
        win(until, "cd".repeat(16)); refused(run()); // another window
        rmSync(join(gate, "window/gpu-window")); refused(run()); // window closed
        win();
        writeFileSync(join(T, "gate-stop"), "stopped: production needs the GPU\n"); refused(run());
        rmSync(join(T, "gate-stop"));
        refused(run({ KRUTROK_GPU_WINDOW: "" }));
        refused(run({ KRUTROK_GPU_FLOCK_ID: "" }));
        refused(run({ KRUTROK_GPU_FLOCK_ID: "1:2" })); // not the lock file the gateway uses
        expect(run().stdout).toBe("STEP-HOLDS-LOCK\n");
        await releaseGuard();
      }, 20_000);

      it("refuses a kill pattern outside one job's step units", () => {
        for (const pat of ["*.service", "krutrok-render-x-*.service", "home-gateway.service"]) {
          expect(guard(["watch", PDEV, stopFile(), until(), pat]).status).toBe(2);
        }
      });
    });
  });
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

  it("validates check_job_queue against live m5-jobd queue --json leases (INFER-622)", () => {
    const start = installer.indexOf("check_job_queue() {");
    const end = installer.indexOf("\n}\n", start);
    expect(start).toBeGreaterThan(-1);
    const fn = installer.slice(start, end + 3);
    const tmp = mkdtempSync(join(tmpdir(), "kr-jq-"));
    try {
      const fakeClient = join(tmp, "m5-job");
      writeFileSync(fakeClient, '#!/bin/sh\nprintf "%s" "$MOCK_QUEUE_JSON"\n');
      chmodSync(fakeClient, 0o755);
      const runCheck = (json: string, want = "12") => {
        const res = spawnSync(
          "bash",
          [
            "-c",
            `set -euo pipefail; die() { echo "DIE:$*" >&2; exit 1; }; stat() { echo 0; }; systemctl() { return 0; }; JOBS_CLIENT="${fakeClient}"; LEASE_NAME=krrender\n${fn}\ncheck_job_queue ${want}`,
          ],
          { env: { PATH: process.env.PATH, MOCK_QUEUE_JSON: json }, encoding: "utf8" },
        );
        return res;
      };
      const good = JSON.stringify({
        ok: true,
        features: ["lease-holder-kept", "queue-leases"],
        leases: { krrender: { unit: "krutrok-render-dispatch.service", max_mem_gib: 16, max_runtime_s: 14400 } },
      });
      expect(runCheck(good, "12").status).toBe(0);
      // Old daemon without queue-leases fails even when lease exists.
      expect(runCheck(JSON.stringify({
        ok: true,
        features: ["lease-holder-kept"],
        leases: { krrender: { unit: "krutrok-render-dispatch.service", max_mem_gib: 16, max_runtime_s: 14400 } },
      })).status).not.toBe(0);
      // Stale daemon missing the lease or undersized fails without reading policy.json on disk.
      expect(runCheck(JSON.stringify({
        ok: true,
        features: ["lease-holder-kept", "queue-leases"],
        leases: {},
      })).status).not.toBe(0);
      expect(runCheck(JSON.stringify({
        ok: true,
        features: ["lease-holder-kept", "queue-leases"],
        leases: { krrender: { unit: "krutrok-render-dispatch.service", max_mem_gib: 8, max_runtime_s: 14400 } },
      }), "12").status).not.toBe(0);
      expect(runCheck(JSON.stringify({
        ok: true,
        features: ["lease-holder-kept", "queue-leases"],
        leases: { krrender: { unit: "krutrok-render-dispatch.service", max_mem_gib: 16, max_runtime_s: 3600 } },
      }), "12").status).not.toBe(0);
      expect(runCheck(JSON.stringify({
        ok: true,
        features: ["lease-holder-kept", "queue-leases"],
        leases: { krrender: { unit: "wrong.service", max_mem_gib: 16, max_runtime_s: 14400 } },
      }), "12").status).not.toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
