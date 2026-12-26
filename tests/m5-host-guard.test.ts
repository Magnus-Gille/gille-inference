import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";

// Behavioural test of deploy/host-guard/install.sh (INFER-595). Root-only commands are stubs on
// PATH; installed paths, account databases and the cgroup tree are relocated under a temp dir.
const SCRIPT = resolve("deploy/host-guard/install.sh");

const STUBS: Record<string, string> = {
  systemctl: `#!/bin/bash
echo "systemctl $*" >>"$STUB_STATE/log"
case $1 in
  is-active) [ "$3" = m5-host-guard-net.service ] && { [ -f "$STUB_STATE/netactive" ]; exit; }
    [ "$3" = m5-host-guard-net-check.timer ] && { [ -f "$STUB_STATE/timer" ]; exit; }
    [ "$3" = m5-host-guard-restore.timer ] && { grep -q "systemd-run" "$STUB_STATE/log"; exit; }
    [ -d "$CG/user.slice/\${3%.slice}.slice" ] && [ "\${3}" != "" ] && exit 0; exit 3 ;;
  is-enabled) [ -f "$STUB_STATE/enabled" ] ;;
  enable) touch "$STUB_STATE/enabled" ;;
  disable) rm -f "$STUB_STATE/enabled" "$STUB_STATE/netactive" "$STUB_STATE/timer" ;;
  reload|restart) nft -f "$M5_HOST_GUARD_PREFIX/etc/m5-host-guard/tailnet.nft" ;;
  start) case $2 in *.timer) touch "$STUB_STATE/timer" ;; *) nft -f "$M5_HOST_GUARD_PREFIX/etc/m5-host-guard/tailnet.nft"; touch "$STUB_STATE/netactive" ;; esac ;;
  show)
    case "$*" in *SocketBindDeny*) [ -z "\${STUB_NOBIND:-}" ] && echo "tcp:8080 tcp:8091"; exit 0 ;; esac
    [ -n "\${STUB_LS:-}" ] || exit 0
    case "$*" in
      *"-p LoadState"*) echo loaded ;;
      *"-p Group"*) echo llama-swap ;;
      *"-p MainPID"*) echo 555 ;;
      *"-p User"*) echo llama-swap ;;
      *"-p SupplementaryGroups"*) echo "$STUB_LS" ;;
    esac ;;
  set-property)
    [ -n "\${STUB_SETPROP_NOOP:-}" ] && exit 0
    u=$3; shift 3
    for kv in "$@"; do
      k=\${kv%%=*}; v=\${kv#*=}
      case $v in infinity) v=max ;; *G) v=$(( \${v%G} * 1073741824 )) ;; esac
      case $k in MemoryMax) f=memory.max ;; MemoryHigh) f=memory.high ;; MemorySwapMax) f=memory.swap.max ;; esac
      echo "$v" >"$CG/user.slice/$u/$f"
      # Like systemd: the runtime override is (re)written, with the value in bytes.
      d="$M5_HOST_GUARD_PREFIX/run/systemd/system.control/$u.d"; mkdir -p "$d"
      printf '# This is a drop-in unit file extension, created via "systemctl set-property"\n[Slice]\n%s=%s\n' "$k" "\${v/max/infinity}" >"$d/50-$k.conf"
    done ;;
esac
exit 0
`,
  getfacl: '#!/bin/bash\n[ -n "${STUB_ACL:-}" ] && echo "$STUB_ACL"\necho "user::rw-"\necho "group::rw-"\n',
  // Device fixtures are plain files owned by whoever runs the suite; report them as root:render
  // (or STUB_DEV_OWNER) the way the real device nodes are, and pass everything else through.
  stat: `#!/bin/bash
fmt=$2; f=$3
if [ "$1" = -c ] && [[ $f == "$M5_HOST_GUARD_DEV"/* ]]; then
  fmt=\${fmt//%U/\${STUB_DEV_OWNER:-root}}; fmt=\${fmt//%G/render}
  exec /usr/bin/stat -c "$fmt" "$f"
fi
exec /usr/bin/stat "$@"
`,
  sshd: '#!/bin/bash\n[ "$1" = -T ] && { echo "port 22"; echo "\${STUB_LISTEN:-listenaddress 0.0.0.0:22}"; }\n',
  chgrp: '#!/bin/bash\necho "chgrp $*" >>"$STUB_STATE/log"\n',
  id: '#!/bin/bash\n[ "$1" = -nG ] && { echo llama-swap; exit 0; }\nexec /usr/bin/id "$@"\n',
  "systemd-run": '#!/bin/bash\n[ -n "${STUB_RUN_FAIL:-}" ] && exit 1\necho "systemd-run $*" >>"$STUB_STATE/log"\n',
  nft: `#!/bin/bash
echo "nft $*" >>"$STUB_STATE/log"
case "$*" in
  "-c -f "*)
    if grep -q 'table inet m5_host_guard' "$3"; then exit 0; fi
    if grep -q 'flush ruleset' "$3"; then
      while IFS= read -r inc; do
        [ -n "$inc" ] || continue
        [[ $inc == *krutrok-egress/egress.nft ]] && continue
        [ -e "$inc" ] || exit 1
      done < <(sed -nE 's/^[[:space:]]*include[[:space:]]+"([^"]+)".*$/\\1/p' "$3")
      exit 0
    fi
    exit 1 ;;
  "-f "*) cp "$2" "$STUB_STATE/loaded" ;;
  "list table inet m5_host_guard") [ -f "$STUB_STATE/loaded" ] && sed -e '/^#/d' -e '1,2d' -e 's/counter drop/counter packets 3 bytes 180 drop/' "$STUB_STATE/loaded" ;;
  "list chain inet m5_host_guard tailnet_in") [ -f "$STUB_STATE/loaded" ] && sed 's/counter drop/counter packets 0 bytes 0 drop/' "$STUB_STATE/loaded" ;;
  "delete table inet m5_host_guard") rm -f "$STUB_STATE/loaded" ;;
  *) exit 2 ;;
esac
`,
  gpasswd: `#!/bin/bash
echo "gpasswd $*" >>"$STUB_STATE/log"
python3 - "$M5_HOST_GUARD_GROUP" "$@" <<'PY'
import sys
path, op, user, group = sys.argv[1:5]
out = []
for line in open(path):
    f = line.rstrip("\\n").split(":")
    if f[0] == group:
        m = [x for x in f[3].split(",") if x and x != user]
        if op == "-a": m.append(user)
        f[3] = ",".join(m)
    out.append(":".join(f))
open(path, "w").write("\\n".join(out) + "\\n")
PY
`,
  ip: `#!/bin/bash
case "$*" in
  "-o addr show dev tailscale0") echo "5: tailscale0    inet 100.64.1.2/32 scope global tailscale0" ;;
  "link show tailscale0") exit 0 ;;
  *) exit 1 ;;
esac
`,
  ss: `#!/bin/bash
# Real ss prints no Netid column when only TCP is asked for.
if [ "$1" = -Hltnp ]; then "$0" | grep '^tcp' | cut -d' ' -f2-; exit 0; fi
cat <<'SS'
tcp LISTEN 0 4096 100.64.1.2:8080 0.0.0.0:* users:(("node",pid=10,fd=20))
tcp LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=1,fd=3))
tcp LISTEN 0 512 100.64.1.2:18099 0.0.0.0:* users:(("llama-server",pid=99,fd=3))
tcp LISTEN 0 512 127.0.0.1:8091 0.0.0.0:* users:(("llama-swap",pid=7,fd=3))
tcp LISTEN 0 50 [::]:445 [::]:* users:(("smbd",pid=8,fd=3))
SS
[ -n "\${STUB_SS_EXTRA:-}" ] && echo "$STUB_SS_EXTRA"
`,
};

let dir: string;
let env: Record<string, string>;

function run(...args: string[]) {
  return spawnSync("bash", [SCRIPT, ...args], { env, encoding: "utf8" });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "m5-host-guard-"));
  const bin = join(dir, "bin");
  const state = join(dir, "state");
  const cg = join(dir, "cg");
  mkdirSync(bin);
  mkdirSync(state);
  mkdirSync(join(dir, "run"), { recursive: true });
  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  }
  mkdirSync(join(cg, "user.slice", "user-1000.slice"), { recursive: true });
  writeFileSync(join(cg, "cgroup.controllers"), "memory\n");
  writeFileSync(join(cg, "user.slice", "user-1000.slice", "memory.stat"), "anon 1073741824\nfile 9\n");
  writeFileSync(join(cg, "user.slice", "user-1000.slice", "memory.max"), "max\n");
  writeFileSync(join(dir, "passwd"), [
    "root:x:0:0:root:/root:/bin/bash",
    "gille-gateway:x:994:994::/var/lib/gille-gateway:/usr/sbin/nologin",
    "magnus:x:1000:1000::/home/magnus:/bin/bash",
    "krutrok:x:1002:1002::/home/krutrok:/bin/bash",
    "svc:x:1003:1003::/nonexistent:/usr/sbin/nologin",
    "nobody:x:65534:65534::/nonexistent:/bin/sh",
    "dflt:x:1005:1005::/home/dflt:",
  ].join("\n") + "\n");
  writeFileSync(join(dir, "group"), "render:x:992:magnus\nvideo:x:44:magnus,gille-gateway\nusers:x:100:\n");
  writeFileSync(join(dir, "login.defs"), "UID_MIN 1000\n");
  env = {
    PATH: `${bin}:${process.env.PATH}`,
    STUB_STATE: state,
    CG: cg,
    M5_HOST_GUARD_PREFIX: dir,
    M5_HOST_GUARD_PASSWD: join(dir, "passwd"),
    M5_HOST_GUARD_GROUP: join(dir, "group"),
    M5_HOST_GUARD_LOGIN_DEFS: join(dir, "login.defs"),
    M5_HOST_GUARD_CGROUP: cg,
    M5_HOST_GUARD_DEV: join(dir, "dev"),
    M5_HOST_GUARD_TAILSCALE: join(dir, "no-such-tailscale"),
    M5_HOST_GUARD_PROC: join(dir, "proc"),
    M5_HOST_GUARD_BOOT_ID: join(dir, "boot_id"),
  };
  writeFileSync(join(dir, "boot_id"), "boot-1\n");
  mkdirSync(join(dir, "dev", "dri"), { recursive: true });
  writeFileSync(join(dir, "dev", "kfd"), "");
  chmodSync(join(dir, "dev", "kfd"), 0o660);
  writeFileSync(join(dir, "dev", "dri", "renderD128"), "");
  chmodSync(join(dir, "dev", "dri", "renderD128"), 0o660);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

// The installer targets the M5 (Linux, bash >= 5, GNU coreutils); stat -c and /proc layouts differ elsewhere.
describe.skipIf(process.platform !== "linux")("m5-host-guard (INFER-595)", () => {
  it("apply refuses to run piped into bash, before any change", () => {
    const r = spawnSync("bash", ["-s", "--", "apply"], { env, encoding: "utf8", input: readFileSync(SCRIPT), cwd: dir });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("not piped into bash");
    expect(existsSync(join(dir, "etc"))).toBe(false);
    expect(readFileSync(join(dir, "group"), "utf8")).toContain("render:x:992:magnus");
  });

  it("narrows a world-accessible kfd only when llama-swap has the render group", () => {
    chmodSync(join(dir, "dev", "kfd"), 0o666);
    let r = run("apply");
    expect(r.status, r.stderr + r.stdout).toBe(3);
    expect(r.stdout).toContain("GPU barrier INCOMPLETE");
    expect(r.stdout).toContain("world-accessible");
    expect(existsSync(join(dir, "etc/udev/rules.d/99-m5-host-guard-gpu.rules"))).toBe(false);
    expect(run("rollback").status).toBe(0);
    env.STUB_LS = "render video";
    // Configured with render but the running process predates it: nothing is narrowed.
    mkdirSync(join(dir, "proc/555"), { recursive: true });
    writeFileSync(join(dir, "proc/555/status"), "Uid:\t994\t994\t994\t994\nGid:\t994\t994\t994\t994\nGroups:\t994\n");
    r = run("apply");
    expect(r.status).toBe(3);
    expect(r.stdout).not.toContain("narrowed");
    expect(run("rollback").status).toBe(0);
    writeFileSync(join(dir, "proc/555/status"), "Uid:\t994\t994\t994\t994\nGid:\t994\t994\t994\t994\nGroups:\t992 994\n");
    // A world-accessible display node is reported, never regrouped to render.
    mkdirSync(join(dir, "dev", "dri"), { recursive: true });
    writeFileSync(join(dir, "dev", "dri", "card0"), "");
    chmodSync(join(dir, "dev", "dri", "card0"), 0o666);
    r = run("apply");
    expect(r.status, r.stderr + r.stdout).toBe(3);
    expect(r.stdout).toContain("display node");
    expect(readFileSync(join(dir, "state/log"), "utf8")).not.toMatch(/card0/);
    expect(readFileSync(join(dir, "etc/udev/rules.d/99-m5-host-guard-gpu.rules"), "utf8")).toContain('SUBSYSTEM=="kfd", KERNEL=="kfd"');
    expect(readFileSync(join(dir, "etc/udev/rules.d/99-m5-host-guard-gpu.rules"), "utf8")).not.toContain("card0");
    chmodSync(join(dir, "dev", "dri", "card0"), 0o660);
    expect(run("verify").status).toBe(0);
    expect(r.stdout).toContain("narrowed");
    expect((readFileSync(join(dir, "state/log"), "utf8"))).toMatch(/chgrp render .*\/dev\/kfd/);
    expect(readFileSync(join(dir, "etc/udev/rules.d/99-m5-host-guard-gpu.rules"), "utf8")).toContain('KERNEL=="kfd", GROUP:="render", MODE:="0660"');
    expect(readFileSync(join(dir, "etc/udev/rules.d/99-m5-host-guard-gpu.rules"), "utf8")).not.toContain("renderD");
    chmodSync(join(dir, "dev", "kfd"), 0o666);
    expect(run("verify").stdout).toContain("world-accessible again");
    expect(run("rollback").status).toBe(0);
    expect(existsSync(join(dir, "etc/udev/rules.d/99-m5-host-guard-gpu.rules"))).toBe(false);
  }, 30_000); // runs the installer repeatedly: 3-4 s on an idle machine

  it("plan is read-only and names what would be blocked", () => {
    const r = run("plan");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("magnus (1000)");
    expect(r.stdout).toContain("krutrok (1002)");
    expect(r.stdout).toContain("dflt (1005)");
    expect(r.stdout).not.toContain("gille-gateway (994)");
    expect(r.stdout).not.toContain("svc (1003)");
    expect(r.stdout).not.toContain("nobody");
    expect(r.stdout).toContain("remove magnus from render");
    expect(r.stdout).toMatch(/BLOCK +tcp 18099 100\.64\.1\.2 llama-server/);
    expect(r.stdout).toMatch(/BLOCK +tcp 445 :: smbd/);
    expect(r.stdout).toMatch(/keep +tcp 8080/);
    expect(r.stdout).not.toContain("8091");
    expect(existsSync(join(dir, "etc"))).toBe(false);
    const log = existsSync(join(dir, "state", "log")) ? readFileSync(join(dir, "state", "log"), "utf8") : "";
    expect(log).not.toMatch(/set-property|enable|restart|reload|start|gpasswd|nft -f|systemd-run|chgrp/);
  });

  it("apply caps human slices, drops GPU groups, loads the tailnet allow-list and verifies", () => {
    const r = run("apply");
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(r.stdout).toContain("verified");
    const dropin = readFileSync(join(dir, "etc/systemd/system/user-1000.slice.d/90-m5-host-guard.conf"), "utf8");
    expect(dropin).toContain("MemoryMax=16G");
    expect(dropin).toContain("MemoryHigh=12G");
    expect(dropin).toContain("MemorySwapMax=0");
    expect(dropin).toContain("SocketBindDeny=tcp:8080");
    expect(dropin).toContain("SocketBindDeny=tcp:8091");
    expect(existsSync(join(dir, "etc/systemd/system/user-1002.slice.d/90-m5-host-guard.conf"))).toBe(true);
    expect(existsSync(join(dir, "etc/systemd/system/user-994.slice.d"))).toBe(false);
    expect(readFileSync(join(env.CG, "user.slice/user-1000.slice/memory.max"), "utf8").trim()).toBe(String(16 * 2 ** 30));
    expect(readFileSync(join(env.CG, "user.slice/user-1000.slice/memory.swap.max"), "utf8").trim()).toBe("0");
    const group = readFileSync(join(dir, "group"), "utf8");
    expect(group).toContain("render:x:992:\n");
    expect(group).toContain("video:x:44:gille-gateway\n");
    const nft = readFileSync(join(dir, "state/loaded"), "utf8");
    expect(nft).toContain('iifname != "tailscale0" accept');
    expect(nft).toContain("tcp dport { 22, 8080 } accept");
    expect(nft).toContain("ct status dnat counter drop");
    expect(nft).not.toContain("udp dport");
    const unit = readFileSync(join(dir, "etc/systemd/system/m5-host-guard-net.service"), "utf8");
    expect(unit).toContain("PartOf=nftables.service");
    expect(unit).not.toContain("ReloadPropagatedFrom");
    expect(unit).toContain("ExecReload=/usr/sbin/nft -f /etc/m5-host-guard/tailnet.nft");
    expect(readFileSync(join(dir, "etc/systemd/system/m5-host-guard-net-check.timer"), "utf8")).toContain("OnCalendar=*:0/2");
    expect(existsSync(join(dir, "usr/local/sbin/m5-host-guard"))).toBe(true);
    // Idempotent.
    const again = run("apply");
    expect(again.status, again.stderr).toBe(0);
  });

  it("refuses to cap a session that already holds more than the cap, changing nothing", () => {
    writeFileSync(join(env.CG, "user.slice/user-1000.slice/memory.stat"), `anon ${8 * 2 ** 30}\nshmem ${5 * 2 ** 30}\n`);
    const r = run("apply");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("Nothing changed");
    expect(existsSync(join(dir, "etc/systemd/system/user-1000.slice.d"))).toBe(false);
    expect(readFileSync(join(dir, "group"), "utf8")).toContain("render:x:992:magnus");
  });

  it("refuses to apply while a login session holds the GPU (running envelope)", () => {
    const scope = join(env.CG, "user.slice/user-1000.slice/user@1000.service/app.slice/run u1.service");
    mkdirSync(scope, { recursive: true });
    writeFileSync(join(scope, "cgroup.procs"), "4242\n");
    mkdirSync(join(dir, "proc/4242/fd"), { recursive: true });
    symlinkSync("/dev/kfd", join(dir, "proc/4242/fd/7"));
    const r = run("apply");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("GPU process (pid 4242)");
    expect(existsSync(join(dir, "etc/systemd/system/user-1000.slice.d"))).toBe(false);
  });

  it("verify reports the GPU barrier incomplete while a login process still carries render", () => {
    expect(run("apply").status).toBe(0);
    writeFileSync(join(env.CG, "user.slice/user-1000.slice/cgroup.procs"), "77\n");
    mkdirSync(join(dir, "proc/77"), { recursive: true });
    writeFileSync(join(dir, "proc/77/status"), "Name:\ttmux\nUid:\t1000\t1000\t1000\t1000\nGroups:\t992 1000\n");
    const r = run("verify");
    expect(r.status).toBe(3);
    expect(r.stdout).toContain("1 login processes still carry a GPU group");
  });

  it("verify reports a named ACL on a GPU node as incomplete", () => {
    expect(run("apply").status).toBe(0);
    env.STUB_ACL = "user:magnus:rw-";
    const r = run("verify");
    expect(r.status).toBe(3);
    expect(r.stdout).toContain("named ACL entries (user:magnus:rw-)");
  });

  it("verify fails when the live table has an extra accept rule", () => {
    expect(run("apply").status).toBe(0);
    const loaded = join(dir, "state/loaded");
    writeFileSync(loaded, readFileSync(loaded, "utf8").replace("tcp dport { 22, 8080 } accept", "tcp dport { 22, 8080 } accept\n    tcp dport 18099 accept"));
    const r = run("verify");
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("differs");
  });

  it("refuses an account whose primary group is render", () => {
    writeFileSync(join(dir, "passwd"), readFileSync(join(dir, "passwd"), "utf8").replace("magnus:x:1000:1000:", "magnus:x:1000:992:"));
    const r = run("apply");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("primary group");
  });

  it("always keeps ssh in the allow-list and rejects bad ports", () => {
    env.ALLOW_TCP = "8080";
    expect(run("render-nft").stdout).toContain("tcp dport { 22, 8080 } accept");
    env.ALLOW_TCP = "8080 99999";
    expect(run("render-nft").status).not.toBe(0);
    env.ALLOW_TCP = "8080; flush ruleset";
    expect(run("render-nft").status).not.toBe(0);
    env.ALLOW_TCP = "8080";
    env.SSH_PORT = "22x";
    expect(run("plan").stderr).toContain("SSH_PORT must be one port");
  });

  it("allows the ssh port that only appears in ListenAddress, and checks socket-bind denials", () => {
    env.STUB_LISTEN = "listenaddress [::]:2222";
    env.STUB_SS_EXTRA = "tcp LISTEN 0 128 [::]:2222 [::]:* users:((\"sshd\",pid=2,fd=4))";
    expect(run("render-nft").stdout).toContain("tcp dport { 22, 8080 } accept");
    const r = run("apply");
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(join(dir, "state/loaded"), "utf8")).toContain("tcp dport { 22, 2222, 8080 } accept");
    env.STUB_NOBIND = "1";
    const v = run("verify");
    expect(v.status).toBe(1);
    expect(v.stdout).toContain("SocketBindDeny");
  });

  it("verify reports a GPU node not owned by root as incomplete", () => {
    expect(run("apply").status).toBe(0);
    env.STUB_DEV_OWNER = "magnus";
    const r = run("verify");
    expect(r.status).toBe(3);
    expect(r.stdout).toContain("owned by magnus, not root");
  });

  it("ignores ssh port forwards: loopback listeners and sshd-session sockets (INFER-616)", () => {
    env.STUB_SS_EXTRA = [
      "tcp LISTEN 0 128 127.0.0.1:55688 0.0.0.0:* users:((\"sshd-session\",pid=3,fd=9))",
      "tcp LISTEN 0 128 [::1]:55689 [::]:* users:((\"sshd\",pid=4,fd=9))",
      "tcp LISTEN 0 128 100.64.1.2:55690 0.0.0.0:* users:((\"sshd-session\",pid=5,fd=9))",
      "tcp LISTEN 0 128 [::1]%lo:55691 [::]:* users:((\"sshd\",pid=6,fd=9))",
    ].join("\n");
    const r = run("plan");
    expect(r.stderr).not.toContain("sshd listens on port");
    expect(r.stdout + r.stderr).not.toMatch(/55688|55689|55691/);
    // A forward bound to the tailnet is not an ssh port: it is not added to the allow-list.
    const allow = (r.stdout + r.stderr).split("\n").find((l) => l.includes("allow tcp {")) ?? "";
    expect(allow).toContain("22");
    expect(allow).not.toContain("55690");
  });

  it("still sees sshd when another holder (systemd socket activation) is listed first", () => {
    env.STUB_SS_EXTRA = "tcp LISTEN 0 128 0.0.0.0:2201 0.0.0.0:* users:((\"systemd\",pid=1,fd=50),(\"sshd\",pid=900,fd=3))";
    const r = run("plan");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("sshd listens on port 2201");
  });

  it("refuses when a running sshd listens on a port its configuration does not show", () => {
    env.STUB_SS_EXTRA = "tcp LISTEN 0 128 0.0.0.0:2200 0.0.0.0:* users:((\"sshd\",pid=2,fd=3))";
    const r = run("apply");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("sshd listens on port 2200");
    expect(existsSync(join(dir, "etc/m5-host-guard/accounts"))).toBe(false);
  });

  it("check-net re-loads a table whose rules were flushed", () => {
    expect(run("apply").status).toBe(0);
    writeFileSync(join(dir, "state/loaded"), "table inet m5_host_guard {\n}\n");
    const r = run("check-net");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("re-loading");
    expect(readFileSync(join(dir, "state/loaded"), "utf8")).toContain("tcp dport { 22, 8080 } accept");
  });

  it("check-net re-loads a table that still exists but drifted (INFER-600 item 3)", () => {
    expect(run("apply").status).toBe(0);
    const loaded = join(dir, "state/loaded");
    writeFileSync(
      loaded,
      readFileSync(loaded, "utf8").replace("tcp dport { 22, 8080 } accept", "tcp dport { 22, 8080 } accept\n    tcp dport 18099 accept"),
    );
    const r = run("check-net");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("re-loading");
    const after = readFileSync(loaded, "utf8");
    expect(after).toContain("tcp dport { 22, 8080 } accept");
    expect(after).not.toContain("18099");
  });

  it("recomputes SSH ports on reapply without keeping stale ports (INFER-600 item 1)", () => {
    env.ALLOW_TCP = "8080 9090";
    env.STUB_LISTEN = "listenaddress [::]:2222";
    env.STUB_SS_EXTRA = "tcp LISTEN 0 128 [::]:2222 [::]:* users:((\"sshd\",pid=2,fd=4))";
    expect(run("apply").status).toBe(0);
    const s1 = readFileSync(join(dir, "etc/m5-host-guard/settings"), "utf8");
    expect(s1).toContain('ALLOW_TCP_EXPLICIT="8080 9090"');
    expect(s1).toContain("2222");
    expect(readFileSync(join(dir, "state/loaded"), "utf8")).toContain("tcp dport { 22, 2222, 8080, 9090 } accept");

    // sshd moves back to port 22 only; reapply without ALLOW_TCP in env drops 2222 and keeps 8080/9090.
    delete env.ALLOW_TCP;
    env.STUB_LISTEN = "listenaddress 0.0.0.0:22";
    delete env.STUB_SS_EXTRA;
    const p = run("plan");
    expect(p.status, p.stderr).toBe(0);
    expect(p.stdout).toContain("allow tcp {22, 8080, 9090}");
    expect(p.stdout).not.toContain("2222");
    const r2 = run("apply");
    expect(r2.status, r2.stderr).toBe(0);
    const loaded = readFileSync(join(dir, "state/loaded"), "utf8");
    expect(loaded).toContain("tcp dport { 22, 8080, 9090 } accept");
    expect(loaded).not.toContain("2222");
    const s2 = readFileSync(join(dir, "etc/m5-host-guard/settings"), "utf8");
    expect(s2).toContain('ALLOW_TCP_EXPLICIT="8080 9090"');
    expect(s2).not.toContain("2222");
  }, 20_000);

  it("backs up and restores pre-existing runtime drop-ins for inactive slices (INFER-600 item 2)", () => {
    const ctl1002 = join(dir, "run/systemd/system.control/user-1002.slice.d");
    mkdirSync(ctl1002, { recursive: true });
    const origHigh = "# pre-existing custom limit\n[Slice]\nMemoryHigh=8G\n";
    writeFileSync(join(ctl1002, "50-MemoryHigh.conf"), origHigh);
    // Guard-only files written later while 1002 is stopped must be removed on rollback, while 50-MemoryHigh.conf is restored verbatim.
    expect(run("apply").status).toBe(0);
    expect(existsSync(join(dir, "etc/m5-host-guard/prior-runtime/1002/.recorded"))).toBe(true);
    expect(readFileSync(join(dir, "etc/m5-host-guard/prior-runtime/1002/50-MemoryHigh.conf"), "utf8")).toBe(origHigh);
    expect(readFileSync(join(dir, "etc/m5-host-guard/prior"), "utf8")).toMatch(/^1002 8G max max$/m);
    // Simulate runtime drop-ins left behind by guard.
    writeFileSync(join(ctl1002, "50-MemoryHigh.conf"), "[Slice]\nMemoryHigh=12G\n");
    writeFileSync(join(ctl1002, "50-MemoryMax.conf"), "[Slice]\nMemoryMax=16G\n");
    writeFileSync(join(ctl1002, "50-MemorySwapMax.conf"), "[Slice]\nMemorySwapMax=0\n");

    const rb = run("rollback");
    expect(rb.status, rb.stderr).toBe(0);
    expect(readFileSync(join(ctl1002, "50-MemoryHigh.conf"), "utf8")).toBe(origHigh);
    expect(existsSync(join(ctl1002, "50-MemoryMax.conf"))).toBe(false);
    expect(existsSync(join(ctl1002, "50-MemorySwapMax.conf"))).toBe(false);
    expect(existsSync(join(dir, "etc/m5-host-guard/prior-runtime"))).toBe(false);

    // Active-slice rollback case: prior_value preserves non-numeric systemd values (e.g. 8G).
    writeFileSync(join(ctl1002, "50-MemoryHigh.conf"), origHigh);
    expect(run("apply").status).toBe(0);
    mkdirSync(join(env.CG, "user.slice/user-1002.slice"), { recursive: true });
    writeFileSync(join(env.CG, "user.slice/user-1002.slice/memory.stat"), "anon 0\n");
    const rb2 = run("rollback");
    expect(rb2.status, rb2.stderr).toBe(0);
    expect(readFileSync(join(dir, "state/log"), "utf8")).toMatch(/set-property --runtime user-1002\.slice MemoryHigh=8G MemoryMax=infinity MemorySwapMax=infinity/);

    // After a reboot (different boot_id), pre-reboot runtime drop-ins are not resurrected on rollback.
    writeFileSync(join(ctl1002, "50-MemoryHigh.conf"), "# pre-existing custom limit\n[Slice]\nMemoryHigh=1.5G\n");
    expect(run("apply").status).toBe(0);
    writeFileSync(join(dir, "boot_id"), "boot-2\n");
    rmSync(join(env.CG, "user.slice/user-1002.slice"), { recursive: true, force: true });
    writeFileSync(join(ctl1002, "50-MemoryHigh.conf"), "[Slice]\nMemoryHigh=12G\n");
    expect(run("rollback").status).toBe(0);
    expect(existsSync(join(ctl1002, "50-MemoryHigh.conf"))).toBe(false);
  }, 20_000);

  it("includes tailnet.nft in nftables.conf before krutrok include, verifies order, and drops on rollback (INFER-600 item 4)", () => {
    const nftConf = join(dir, "etc/nftables.conf");
    const inc = `include "${dir}/etc/m5-host-guard/tailnet.nft"`;
    const krutrok = 'include "/etc/krutrok-egress/egress.nft"';
    mkdirSync(join(dir, "etc"), { recursive: true });
    writeFileSync(nftConf, `#!/usr/sbin/nft -f\nflush ruleset\n${krutrok}\n`);

    const r = run("apply");
    expect(r.status, r.stderr + r.stdout).toBe(0);
    const nonEmpty = () => readFileSync(nftConf, "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    expect(nonEmpty()).toEqual(["flush ruleset", inc, krutrok]);

    // Idempotent reapply keeps exactly one include immediately before krutrok.
    expect(run("apply").status).toBe(0);
    expect(nonEmpty()).toEqual(["flush ruleset", inc, krutrok]);

    // verify detects misordered include (after krutrok).
    writeFileSync(nftConf, `#!/usr/sbin/nft -f\nflush ruleset\n${krutrok}\n${inc}\n`);
    const vBad = run("verify");
    expect(vBad.status).toBe(1);
    expect(vBad.stdout).toContain("krutrok include is not last");
    // Reapply repairs the order.
    expect(run("apply").status).toBe(0);
    expect(nonEmpty()).toEqual(["flush ruleset", inc, krutrok]);

    // verify detects missing include.
    writeFileSync(nftConf, `#!/usr/sbin/nft -f\nflush ruleset\n${krutrok}\n`);
    const vMiss = run("verify");
    expect(vMiss.status).toBe(1);
    expect(vMiss.stdout).toContain("missing exact include");
    expect(run("apply").status).toBe(0);

    // rollback removes only host-guard's include (even if manually indented) and leaves krutrok's intact.
    writeFileSync(nftConf, `#!/usr/sbin/nft -f\nflush ruleset\n  ${inc}  \n${krutrok}\n`);
    expect(run("rollback").status).toBe(0);
    expect(nonEmpty()).toEqual(["flush ruleset", krutrok]);

    // Without krutrok include, host-guard appends cleanly at the end (even without trailing newline).
    writeFileSync(nftConf, "#!/usr/sbin/nft -f\nflush ruleset");
    expect(run("apply").status).toBe(0);
    expect(nonEmpty()).toEqual(["flush ruleset", inc]);
    expect(run("rollback").status).toBe(0);
    expect(nonEmpty()).toEqual(["flush ruleset"]);

    // Trailing comment on krutrok include is rejected instead of appending after krutrok.
    writeFileSync(nftConf, `#!/usr/sbin/nft -f\nflush ruleset\n${krutrok} # comment\n`);
    const badK = run("apply");
    expect(badK.status).not.toBe(0);
    expect(badK.stderr).toContain("could not prepare");
    expect(readFileSync(nftConf, "utf8")).toBe(`#!/usr/sbin/nft -f\nflush ruleset\n${krutrok} # comment\n`);
    expect(run("rollback").status).toBe(0);

    // Symlinked nftables.conf is refused in preflight (before changes) and does not block rollback.
    rmSync(nftConf);
    writeFileSync(join(dir, "real-nft.conf"), "flush ruleset\n");
    symlinkSync(join(dir, "real-nft.conf"), nftConf);
    const symA = run("apply");
    expect(symA.status).not.toBe(0);
    expect(symA.stderr).toContain("Nothing changed");
    expect(run("rollback").status).toBe(0);
  }, 20_000);

  it("apply fails closed when a login cgroup cannot be read", () => {
    const procs = join(env.CG, "user.slice/user-1000.slice/cgroup.procs");
    writeFileSync(procs, "1\n");
    chmodSync(procs, 0o000);
    const readable = spawnSync("cat", [procs]).status === 0;   // root reads it anyway
    if (!readable) {
      const r = run("apply");
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("GPU process check incomplete");
    }
    chmodSync(procs, 0o644);
  });

  it("verify fails when the table recovery timer is stopped", () => {
    expect(run("apply").status).toBe(0);
    rmSync(join(dir, "state/timer"));
    const r = run("verify");
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("m5-host-guard-net-check.timer not active");
  });

  it("verify fails when the table is gone or a new human account appears", () => {
    expect(run("apply").status).toBe(0);
    rmSync(join(dir, "state/loaded"));
    expect(run("verify").status).not.toBe(0);
    expect(run("apply").status).toBe(0);
    writeFileSync(join(dir, "passwd"), readFileSync(join(dir, "passwd"), "utf8") + "drone:x:1004:1004::/home/drone:/bin/bash\n");
    const r = run("verify");
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain("drone (1004) has no cap");
  });

  it("lift removes the cap with a self-restoring timer; restore puts it back", () => {
    expect(run("apply").status).toBe(0);
    const l = run("lift", "90");
    expect(l.status, l.stderr).toBe(0);
    expect(readFileSync(join(env.CG, "user.slice/user-1000.slice/memory.max"), "utf8").trim()).toBe("max");
    expect(existsSync(join(dir, "run/systemd/system/user-1000.slice.d/99-m5-host-guard-lift.conf"))).toBe(true);
    expect(readFileSync(join(dir, "state/log"), "utf8")).toMatch(/systemd-run .*--on-active=90m .*m5-host-guard restore/);
    expect(run("verify").stdout).toContain("LIFTED");
    expect(run("lift", "500").status).not.toBe(0);
    expect(run("lift", "30").stderr).toContain("already active");
    env.PATH = env.PATH.replace(/^[^:]*:/, `${join(dir, "bin")}:`);
    const r = run("restore");
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(join(env.CG, "user.slice/user-1000.slice/memory.max"), "utf8").trim()).toBe(String(16 * 2 ** 30));
    expect(existsSync(join(dir, "run/systemd/system/user-1000.slice.d/99-m5-host-guard-lift.conf"))).toBe(false);
  });

  it("lift keeps the cap when the restore timer cannot be armed", () => {
    expect(run("apply").status).toBe(0);
    env.STUB_RUN_FAIL = "1";
    const r = run("lift", "60");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("cap stays in force");
    expect(readFileSync(join(env.CG, "user.slice/user-1000.slice/memory.max"), "utf8").trim()).toBe(String(16 * 2 ** 30));
    expect(existsSync(join(dir, "run/systemd/system/user-1000.slice.d/99-m5-host-guard-lift.conf"))).toBe(false);
  });

  // INFER-604: a fake m5-jobd in its own process (spawnSync blocks this one's event loop).
  async function fakeJobd(mode: "ok" | "refuse" | "busy" | "persist_fail" | "legacy_id" | "timeout_hold"): Promise<{ log: string; stop: () => void }> {
    const sock = join(dir, "jobd.sock");
    const log = join(dir, "jobd.log");
    const py = `
import json, os, socket, sys, time
path, log, mode = sys.argv[1:4]
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); s.bind(path); s.listen(4)
open(path + ".ready", "w").close()
while True:
    c, _ = s.accept()
    req = json.loads(c.makefile().readline())
    open(log, "a").write(json.dumps(req) + "\\n")
    if req["op"] == "window_hold":
        if mode == "timeout_hold":
            time.sleep(3.5); c.close(); continue
        n = sum(1 for _ in open(log))
        hid = ("0193b1c2-7d3e-7abc-8def-%012d" % n) if mode == "legacy_id" else (req.get("id") or ("0193b1c2-7d3e-7abc-8def-%012d" % n))
        resp = {"ok": False, "error": "forbidden"} if mode == "refuse" else {"ok": True, "id": hid, "active": [{"project": "dronelab"}] if mode == "busy" else []}
    elif mode == "persist_fail":
        resp = {"ok": False, "error": "persist_failed"}
    else:
        resp = {"ok": True}
    c.sendall((json.dumps(resp) + "\\n").encode()); c.close()
`;
    const child = spawn("python3", ["-I", "-c", py, sock, log, mode], { stdio: "ignore" });
    for (let i = 0; i < 100 && !existsSync(sock + ".ready"); i++) await new Promise((r) => setTimeout(r, 20));
    env.M5_HOST_GUARD_JOBD_SOCK = sock;
    return { log, stop: () => child.kill() };
  }

  it("lift holds the job queue (running jobs continue) and restore releases the hold", async () => {
    expect(run("apply").status).toBe(0);
    const jobd = await fakeJobd("busy");
    try {
      const l = run("lift", "30");
      expect(l.status, l.stderr).toBe(0);
      expect(l.stderr).toContain("1 batch job(s) are running");
      // m5-jobd's own marker: no job starts while it exists.
      expect(existsSync(join(dir, "run/m5-host-guard-lift.active"))).toBe(true);
      env.PATH = env.PATH.replace(/^[^:]*:/, `${join(dir, "bin")}:`);
      expect(run("restore").status).toBe(0);
      const reqs = readFileSync(jobd.log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      // The lift's hold, a fresh hold at restore (kept until the caps are back), then both released.
      expect(reqs[0]).toMatchObject({ op: "window_hold", ttl_s: 2400, allow_running: true });
      expect(reqs[0].id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      expect(reqs[1]).toMatchObject({ op: "window_hold", ttl_s: 900, allow_running: true });
      expect(reqs[1].id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      expect(reqs[2]).toEqual({ op: "window_release", id: reqs[0].id });
      expect(reqs[3]).toEqual({ op: "window_release", id: reqs[1].id });
      expect(existsSync(join(dir, "run/m5-host-guard-lift.hold"))).toBe(false);
      expect(existsSync(join(dir, "run/m5-host-guard-lift.active"))).toBe(false);
    } finally {
      jobd.stop();
    }
  });

  it("rejects zero-padded minutes (bash would read them as octal for the hold)", () => {
    expect(run("apply").status).toBe(0);
    expect(run("lift", "0230").stderr).toContain("no leading zero");
  });

  it("the longest lift fits the queue's 4 h hold ceiling", async () => {
    expect(run("apply").status).toBe(0);
    const jobd = await fakeJobd("ok");
    try {
      expect(run("lift", "231").status).not.toBe(0);
      const l = run("lift", "230");
      expect(l.status, l.stderr).toBe(0);
      const req = JSON.parse(readFileSync(jobd.log, "utf8").trim().split("\n")[0]!);
      expect(req.ttl_s).toBeLessThanOrEqual(14_400);
    } finally {
      jobd.stop();
    }
  });

  it("an installed queue that is not listening refuses the lift", () => {
    expect(run("apply").status).toBe(0);
    const unit = join(dir, "m5-jobd.service");
    writeFileSync(unit, "[Service]\n");
    env.M5_HOST_GUARD_JOBD_UNIT = unit;
    env.M5_HOST_GUARD_JOBD_SOCK = join(dir, "absent.sock");
    const r = run("lift", "30");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("not listening");
    expect(existsSync(join(dir, "run/systemd/system/user-1000.slice.d/99-m5-host-guard-lift.conf"))).toBe(false);
  });

  it("restore keeps the hold id when m5-jobd does not confirm the release", async () => {
    expect(run("apply").status).toBe(0);
    let jobd = await fakeJobd("ok");
    try {
      expect(run("lift", "30").status).toBe(0);
    } finally {
      jobd.stop();
    }
    rmSync(join(dir, "jobd.sock"), { force: true }); rmSync(join(dir, "jobd.sock.ready"), { force: true });
    jobd = await fakeJobd("persist_fail");
    try {
      env.PATH = env.PATH.replace(/^[^:]*:/, `${join(dir, "bin")}:`);
      const r = run("restore");
      expect(r.status, r.stderr).toBe(0);
      expect(r.stderr).toContain("did not confirm");
      // Both the lift's hold and the renewed one stay recorded, so a later restore can release them.
      const logged = readFileSync(jobd.log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      const savedAfterFail = readFileSync(join(dir, "run/m5-host-guard-lift.hold"), "utf8").trim().split("\n");
      expect(savedAfterFail).toHaveLength(2);
      expect(savedAfterFail).toEqual([logged[1].id, logged[0].id]);
      // The caps are back, so the lift marker is gone.
      expect(existsSync(join(dir, "run/m5-host-guard-lift.active"))).toBe(false);
      // Next lift adds its hold to the unconfirmed ones instead of forgetting them.
      rmSync(join(dir, "jobd.sock"), { force: true }); rmSync(join(dir, "jobd.sock.ready"), { force: true });
      jobd.stop();
      jobd = await fakeJobd("ok");
      const l = run("lift", "30");
      expect(l.status, l.stderr).toBe(0);
      const ids = readFileSync(join(dir, "run/m5-host-guard-lift.hold"), "utf8").trim().split("\n");
      expect(ids).toHaveLength(3);
      expect(ids).toEqual(expect.arrayContaining(savedAfterFail));
    } finally {
      jobd.stop();
    }
  });

  it("restore keeps the queue held when a slice's cap does not come back", async () => {
    expect(run("apply").status).toBe(0);
    const jobd = await fakeJobd("ok");
    try {
      expect(run("lift", "30").status).toBe(0);
      env.PATH = env.PATH.replace(/^[^:]*:/, `${join(dir, "bin")}:`);
      env.STUB_SETPROP_NOOP = "1";
      const r = run("restore");
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("job queue stays held");
      expect(existsSync(join(dir, "run/m5-host-guard-lift.active"))).toBe(true);
      // The renewed hold (taken at restore) is never released while the cap is not back.
      const reqs = readFileSync(jobd.log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      const renewedId = reqs[1].id;
      expect(reqs.filter((x) => x.op === "window_release" && x.id === renewedId)).toHaveLength(0);
      expect(readFileSync(join(dir, "run/m5-host-guard-lift.hold"), "utf8")).toContain(renewedId);
      delete env.STUB_SETPROP_NOOP;
      const r2 = run("restore");
      expect(r2.status, r2.stderr).toBe(0);
      expect(existsSync(join(dir, "run/m5-host-guard-lift.active"))).toBe(false);
    } finally {
      jobd.stop();
    }
  });

  it("restore puts the cap back even when m5-jobd refuses the renewed hold", async () => {
    expect(run("apply").status).toBe(0);
    let jobd = await fakeJobd("ok");
    try {
      expect(run("lift", "30").status).toBe(0);
    } finally {
      jobd.stop();
    }
    rmSync(join(dir, "jobd.sock"), { force: true }); rmSync(join(dir, "jobd.sock.ready"), { force: true });
    jobd = await fakeJobd("refuse");
    try {
      env.PATH = env.PATH.replace(/^[^:]*:/, `${join(dir, "bin")}:`);
      const r = run("restore");
      expect(r.status, r.stderr).toBe(0);
      expect(r.stderr).toContain("could not renew");
      expect(readFileSync(join(env.CG, "user.slice/user-1000.slice/memory.max"), "utf8").trim()).toBe(String(16 * 2 ** 30));
      expect(existsSync(join(dir, "run/m5-host-guard-lift.active"))).toBe(false);
    } finally {
      jobd.stop();
    }
  });

  it("a lift whose restore did not finish (marker left) blocks a new lift until restore", async () => {
    expect(run("apply").status).toBe(0);
    const jobd = await fakeJobd("ok");
    try {
      // e.g. restore removed the drop-ins but daemon-reload failed: no drop-ins, marker still there.
      writeFileSync(join(dir, "run/m5-host-guard-lift.active"), "");
      const r = run("lift", "30");
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("has not been restored");
      expect(existsSync(join(dir, "run/m5-host-guard-lift.active"))).toBe(true);
      expect(existsSync(jobd.log)).toBe(false);
      env.PATH = env.PATH.replace(/^[^:]*:/, `${join(dir, "bin")}:`);
      expect(run("restore").status).toBe(0);
      expect(existsSync(join(dir, "run/m5-host-guard-lift.active"))).toBe(false);
    } finally {
      jobd.stop();
    }
  });

  it("lift keeps the cap when the job queue refuses the hold or does not answer", async () => {
    expect(run("apply").status).toBe(0);
    const jobd = await fakeJobd("refuse");
    try {
      const r = run("lift", "30");
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("refused the hold: forbidden");
      expect(readFileSync(join(env.CG, "user.slice/user-1000.slice/memory.max"), "utf8").trim()).toBe(String(16 * 2 ** 30));
    } finally {
      jobd.stop();
    }
    // A socket path that exists but nobody answers.
    const dead = join(dir, "dead.sock");
    const srv = spawnSync("python3", ["-I", "-c", "import socket,sys; s=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1])", dead]);
    expect(srv.status).toBe(0);
    env.M5_HOST_GUARD_JOBD_SOCK = dead;
    const r2 = run("lift", "30");
    expect(r2.status).not.toBe(0);
    expect(r2.stderr).toContain("did not answer");
    expect(existsSync(join(dir, "run/systemd/system/user-1000.slice.d/99-m5-host-guard-lift.conf"))).toBe(false);
  });

  it("records the client hold id before sending so a timeout releases it, and handles legacy daemon ids (INFER-622)", async () => {
    expect(run("apply").status).toBe(0);
    let jobd = await fakeJobd("timeout_hold");
    try {
      const l = run("lift", "30");
      expect(l.status).not.toBe(0);
      const reqs = readFileSync(jobd.log, "utf8").trim().split("\n").map((x) => JSON.parse(x));
      expect(reqs[0].op).toBe("window_hold");
      expect(reqs[0].id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      // do_lift's lift_release attempts to release the pre-recorded id even after the hold timed out.
      expect(reqs.some((x) => x.op === "window_release" && x.id === reqs[0].id)).toBe(true);
    } finally {
      jobd.stop();
    }
    rmSync(join(dir, "jobd.sock"), { force: true }); rmSync(join(dir, "jobd.sock.ready"), { force: true }); rmSync(join(dir, "jobd.log"), { force: true });
    jobd = await fakeJobd("legacy_id");
    try {
      const l = run("lift", "30");
      expect(l.status, l.stderr).toBe(0);
      expect(readFileSync(join(dir, "run/m5-host-guard-lift.hold"), "utf8").trim()).toBe("0193b1c2-7d3e-7abc-8def-000000000001");
      env.PATH = env.PATH.replace(/^[^:]*:/, `${join(dir, "bin")}:`);
      expect(run("restore").status).toBe(0);
      expect(existsSync(join(dir, "run/m5-host-guard-lift.hold"))).toBe(false);
    } finally {
      jobd.stop();
    }
  }, 20_000);

  it("rollback removes everything and restores GPU group membership", () => {
    expect(run("apply").status).toBe(0);
    const nftDropin = join(dir, "etc/systemd/system/nftables.service.d/90-m5-host-guard.conf");
    expect(readFileSync(nftDropin, "utf8")).toMatch(/\nExecReload=\/usr\/sbin\/nft -f \/etc\/m5-host-guard\/tailnet.nft/);
    writeFileSync(nftDropin, "[Service]\n");
    expect(run("verify").stdout).toContain("nftables.service.d");
    const r = run("rollback");
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(join(dir, "etc/systemd/system/user-1000.slice.d/90-m5-host-guard.conf"))).toBe(false);
    expect(existsSync(join(dir, "etc/systemd/system/m5-host-guard-net.service"))).toBe(false);
    expect(existsSync(nftDropin)).toBe(false);
    expect(existsSync(join(dir, "state/loaded"))).toBe(false);
    expect(existsSync(join(dir, "usr/local/sbin/m5-host-guard"))).toBe(false);
    expect(readFileSync(join(env.CG, "user.slice/user-1000.slice/memory.max"), "utf8").trim()).toBe("max");
    const group = readFileSync(join(dir, "group"), "utf8");
    expect(group).toContain("render:x:992:magnus");
    expect(group).toMatch(/video:x:44:.*magnus/);
    expect(readFileSync(join(dir, "state/log"), "utf8")).toMatch(/gpasswd -a magnus render/);
  });

  it("reports tailscale serve ports as served by tailscaled (not BLOCK) and warns outside allow-list in check-net (INFER-630)", () => {
    const absentPath = join(dir, "no-such-tailscale");
    const serveStateFile = join(dir, "run/m5-host-guard/tailscale-serve.json");
    env.ALLOW_TCP = "22 8080 8446";
    env.M5_HOST_GUARD_TAILSCALE = absentPath;
    expect(run("apply").status).toBe(0);
    expect(JSON.parse(readFileSync(serveStateFile, "utf8"))).toMatchObject({
      schema: "m5-host-guard-tailscale-serve/v1",
      status: "absent",
      ports: [],
    });
    const absentPlan = run("plan");
    expect(absentPlan.status, absentPlan.stderr).toBe(0);
    expect(absentPlan.stderr).not.toMatch(/could not read tailscale serve status/);

    const tsStub = join(dir, "bin/tailscale");
    writeFileSync(
      tsStub,
      `#!/bin/bash
if [ "$1" = serve ] && [ "$2" = status ] && [ "$3" = --json ]; then
  if [ -n "\${STUB_TS_FAIL:-}" ]; then exit 1; fi
  if [ -n "\${STUB_TS_JSON:-}" ]; then printf '%s\\n' "$STUB_TS_JSON"; exit 0; fi
  printf '%s\\n' '{"TCP":{"443":{"HTTPS":true},"8446":{"HTTPS":true}},"Web":{"m5.ts.net:443":{},"m5.ts.net:8446":{}},"AllowFunnel":{"m5.ts.net:9443":true}}'
  exit 0
fi
exit 1
`
    );
    chmodSync(tsStub, 0o755);

    env.M5_HOST_GUARD_TAILSCALE = tsStub;
    env.STUB_SS_EXTRA = 'tcp LISTEN 0 4096 100.64.1.2:443 0.0.0.0:* users:(("tailscaled",pid=5,fd=9))';
    const p = run("plan");
    delete env.STUB_SS_EXTRA;
    expect(p.status, p.stderr).toBe(0);
    expect(p.stdout).toMatch(/SERVE\s+tcp 443 100\.64\.1\.2 tailscaled \(served by tailscaled \(nft does not apply\)\)/);
    expect(p.stdout).toMatch(/SERVE\s+tcp 8446.*in allow-list/);
    expect(p.stdout).toMatch(/SERVE\s+tcp 443.*outside ALLOW_TCP allow-list/);
    expect(p.stdout).toMatch(/FUNNEL\s+tcp 9443/);
    expect(p.stdout).not.toMatch(/BLOCK\s+tcp 443\b/);

    delete env.ALLOW_TCP;
    const cn = run("check-net");
    expect(cn.status, cn.stderr).toBe(0);
    expect(cn.stderr).toMatch(/WARNING: tailscale serve port 443.*outside ALLOW_TCP allow-list/);
    expect(cn.stderr).toMatch(/WARNING: tailscale funnel active on port 9443/);
    expect(cn.stderr).not.toMatch(/tailscale serve port 8446/);
    const rawState = readFileSync(serveStateFile, "utf8");
    expect(rawState).not.toContain("m5.ts.net");
    expect(rawState).not.toContain("100.64.1.2");
    expect(JSON.parse(rawState)).toMatchObject({
      schema: "m5-host-guard-tailscale-serve/v1",
      status: "ok",
      ports: [
        { port: 443, modes: ["https"] },
        { port: 8446, modes: ["https"] },
        { port: 9443, modes: ["funnel"] },
      ],
    });

    // Invalid JSON or CLI failure warns and records status=error without breaking check-net.
    env.STUB_TS_JSON = "not-json";
    const badJson = run("check-net");
    delete env.STUB_TS_JSON;
    expect(badJson.status).toBe(0);
    expect(badJson.stderr).toMatch(/could not read tailscale serve status --json/);
    expect(JSON.parse(readFileSync(serveStateFile, "utf8"))).toMatchObject({ status: "error", ports: [] });

    env.STUB_TS_FAIL = "1";
    const failTs = run("check-net");
    delete env.STUB_TS_FAIL;
    expect(failTs.status).toBe(0);
    expect(failTs.stderr).toMatch(/could not read tailscale serve status --json/);
    expect(JSON.parse(readFileSync(serveStateFile, "utf8"))).toMatchObject({ status: "error", ports: [] });

    // Rollback cleans up tailscale-serve.json.
    expect(run("rollback").status).toBe(0);
    expect(existsSync(serveStateFile)).toBe(false);
  });

  it("warns in plan and verify when a human account holds a privileged escape group (INFER-632)", () => {
    const grpFile = join(dir, "group");
    const pwFile = join(dir, "passwd");
    const origGrp = readFileSync(grpFile, "utf8");
    const origPw = readFileSync(pwFile, "utf8");

    // Supplementary membership for human account magnus warns on lxd/docker/libvirt/incus;
    // existing nologin account svc (uid 1003) in docker must stay in the non-human NOTE only.
    writeFileSync(
      grpFile,
      origGrp +
        "lxd:x:101:magnus\n" +
        "docker:x:102:magnus,svc\n" +
        "libvirt:x:103:magnus\n" +
        "incus:x:105:magnus\n" +
        "disk:x:104:\n",
    );

    const p = run("plan");
    expect(p.status, p.stderr).toBe(0);
    expect(p.stderr).toMatch(/WARNING: human account magnus is in privileged group lxd/);
    expect(p.stderr).toMatch(/WARNING: human account magnus is in privileged group docker/);
    expect(p.stderr).toMatch(/WARNING: human account magnus is in privileged group libvirt/);
    expect(p.stderr).toMatch(/WARNING: human account magnus is in privileged group incus/);
    expect(p.stderr).not.toMatch(/WARNING: human account svc is in privileged group docker/);
    expect(p.stdout).toMatch(/NOTE: group docker has non-human members \(svc\)/);
    expect(p.stdout).not.toMatch(/non-human members \([^)]*magnus/);

    expect(run("apply").status).toBe(0);
    const appliedGrp = readFileSync(grpFile, "utf8");
    const v = run("verify");
    expect(v.status, v.stderr).toBe(0);
    expect(v.stderr).toMatch(/WARNING: human account magnus is in privileged group lxd/);
    expect(v.stderr).toMatch(/WARNING: human account magnus is in privileged group docker/);
    expect(v.stderr).toMatch(/WARNING: human account magnus is in privileged group libvirt/);
    expect(v.stderr).toMatch(/WARNING: human account magnus is in privileged group incus/);
    expect(v.stderr).not.toMatch(/WARNING: human account svc is in privileged group docker/);

    // Primary GID membership for a human account also triggers the warning.
    writeFileSync(pwFile, origPw.replace("magnus:x:1000:1000:", "magnus:x:1000:104:"));
    const vPrimary = run("verify");
    expect(vPrimary.status, vPrimary.stderr).toBe(0);
    expect(vPrimary.stderr).toMatch(/WARNING: human account magnus is in privileged group disk/);

    // Removing magnus from all privileged groups (keeping apply's GPU-group removals) clears the warning.
    writeFileSync(pwFile, origPw);
    writeFileSync(
      grpFile,
      appliedGrp
        .replace("lxd:x:101:magnus", "lxd:x:101:")
        .replace("docker:x:102:magnus,svc", "docker:x:102:svc")
        .replace("libvirt:x:103:magnus", "libvirt:x:103:")
        .replace("incus:x:105:magnus", "incus:x:105:"),
    );
    const vClean = run("verify");
    expect(vClean.status, vClean.stderr).toBe(0);
    expect(vClean.stderr).not.toMatch(/privileged group/);
  });

  it("the rendered ruleset parses with the real nft when available", () => {
    const has = spawnSync("nft", ["--version"]).status === 0;
    if (!has) return;
    const rules = spawnSync("bash", [SCRIPT, "render-nft"], { encoding: "utf8", env: { PATH: process.env.PATH! } }).stdout;
    const f = join(dir, "r.nft");
    writeFileSync(f, rules);
    const c = spawnSync("nft", ["-c", "-f", f], { encoding: "utf8" });
    if (/Operation not permitted|cache initialization/.test(c.stderr)) return;
    expect(c.status, c.stderr).toBe(0);
  });
});
