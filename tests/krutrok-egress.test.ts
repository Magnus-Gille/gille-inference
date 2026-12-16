import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

// Behavioural test of deploy/krutrok-egress/install.sh (INFER-560). Root-only commands are stubs
// on PATH; installed paths are relocated under KRUTROK_EGRESS_PREFIX. The nft stub lists the
// loaded table with the numeric UID, as nft does on the M5.
const SCRIPT = resolve("deploy/krutrok-egress/install.sh");
// The flows take a real flock(1) lock (util-linux); macOS has none, CI and the M5 run Linux.
const HAS_FLOCK = spawnSync("flock", ["--version"]).status === 0;

const STUBS: Record<string, string> = {
  sudo: `#!/bin/bash
while [ $# -gt 0 ]; do
  case $1 in
    -n) shift ;;
    -u) export STUB_USER=$2; shift 2 ;;
    -l) [ "$2" = -U ] && { if [ -n "\${STUB_SUDOER:-}" ]; then echo "User $3 may run the following commands"; exit 0; fi; echo "User $3 is not allowed to run sudo on m5."; exit 1; }; shift ;;
    *) break ;;
  esac
done
[ $# -eq 0 ] && exit 0
exec "$@"
`,
  id: `#!/bin/bash
case "$*" in
  krutrok) echo "uid=1002(krutrok)" ;;
  "-u krutrok") echo "\${STUB_UID:-1002}" ;;
  "-nG krutrok") echo "\${STUB_GROUPS:-krutrok users}" ;;
  -u) echo 0 ;;
  *) exit 1 ;;
esac
`,
  pgrep: "#!/bin/bash\nexit 1\n",
  pkill: '#!/bin/bash\necho "pkill $*" >>"$STUB_STATE/log"\n',
  chown: "#!/bin/bash\nexit 0\n",
  install: `#!/bin/bash
while [ $# -gt 0 ]; do
  case $1 in -d) shift ;; -o|-g|-m) shift 2 ;; *) mkdir -p "$1"; shift ;; esac
done
`,
  nft: `#!/bin/bash
case "$*" in
  "-c -f "*)
    if [ "$3" = - ]; then
      content=$(cat)
    else
      content=$(cat "$3") || exit 1
    fi
    [ -z "\${STUB_NFT_CHECK_REJECT:-}" ] || { echo "syntax refused" >&2; exit 1; }
    if [[ "$content" == *'invalid fixture host statement'* ]]; then
      echo "invalid host rules" >&2
      exit 1
    fi
    exit 0 ;;
  "-f "*) cp "$2" "$STUB_STATE/loaded" ;;
  "list table inet krutrok_egress")
    [ -f "$STUB_STATE/loaded" ] || exit 1
    # Same shape as nft 1.0 lists it from a real kernel: numeric UID, implied ICMP types,
    # nfproto folded into the IPv6 reject, single-element sets without braces.
    sed -e '1,2d' -e 's/meta skuid "krutrok"/meta skuid 1002/' -e 's/priority 0;/priority filter;/' \\
      -e 's/nexthop { \\([0-9.]*\\) }/nexthop \\1/' -e 's/} reject$/} reject with icmp port-unreachable/' \\
      -e 's/meta nfproto ipv6 reject/reject with icmpv6 port-unreachable/' "$STUB_STATE/loaded" ;;
  "list tables") [ -f "$STUB_STATE/loaded" ] && echo "table inet krutrok_egress"; exit 0 ;;
  "delete table inet krutrok_egress") rm -f "$STUB_STATE/loaded" ;;
  *) echo "nft stub: $*" >&2; exit 2 ;;
esac
`,
  systemctl: `#!/bin/bash
[ "$1" = --quiet ] && shift
case $1 in
  daemon-reload) ;;
  enable) shift; [ "$1" = --now ] && [ -n "\${STUB_TIMER_FAIL:-}" ] && exit 1; now=0; for u; do case $u in --now) now=1 ;; *) touch "$STUB_STATE/enabled.$u"; if [ $now = 1 ]; then touch "$STUB_STATE/active.$u"; fi ;; esac; done ;;
  restart) touch "$STUB_STATE/active.$2"; nft -f "$KRUTROK_EGRESS_PREFIX/etc/krutrok-egress/egress.nft" ;;
  is-enabled) [ "$2" = --quiet ] && shift; [ -f "$STUB_STATE/enabled.$2" ] ;;
  is-active) [ "$2" = --quiet ] && shift; [ -f "$STUB_STATE/active.$2" ] ;;
  stop) shift; for u; do rm -f "$STUB_STATE/active.$u"; echo "stop $u" >>"$STUB_STATE/log"; done ;;
  list-units) for u in \${STUB_SCOPES:-}; do echo "$u loaded active running x"; done ;;
  disable) shift; for u; do rm -f "$STUB_STATE/enabled.$u" "$STUB_STATE/active.$u"; done ;;
  show)
    [ "$*" = "show tailscaled.service --property=LoadState --value" ] || exit 2
    [ -z "\${STUB_TAILSCALED_LOOKUP_FAILED:-}" ] || exit 1
    printf '%s\\n' "\${STUB_TAILSCALED_LOAD_STATE:-not-found}"
    ;;
  *) echo "systemctl stub: $*" >&2; exit 2 ;;
esac
`,
  ip: `#!/bin/bash
[ "$*" = "-4 route show default" ] && { echo "default via 10.0.0.1 dev eth0 proto dhcp"; exit 0; }
printf '%s\\n' "default via 10.0.0.1 dev eth0" "10.0.0.0/24 dev eth0 proto kernel scope link" \\
  "100.64.0.0/10 dev tailscale0" "local 127.0.0.1 dev lo table local" \${STUB_EXTRA_ROUTE:+"$STUB_EXTRA_ROUTE"}
`,
  tailscale: "#!/bin/bash\necho 100.64.0.10\n",
  sysctl: '#!/bin/bash\necho "${STUB_TIOCSTI:-0}"\n',
  setfacl: '#!/bin/bash\necho "setfacl $*" >>"$STUB_STATE/log"\n[ -z "${STUB_ACL_APPLY_FAIL:-}" ] || { echo "ACL application failed" >&2; exit 1; }\n',
  getfacl: '#!/bin/bash\necho "# file: $2"\necho "user::rwx"\n[ -n "${STUB_TS_OPEN:-}" ] || echo "user:krutrok:---"\necho "other::r-x"\n',
  crontab: '#!/bin/bash\necho "crontab $*" >>"$STUB_STATE/log"\n',
  setpriv: `#!/bin/bash
while [ $# -gt 0 ] && [ "$1" != -- ]; do shift; done
shift
exec "$@"
`,
  "systemd-run": `#!/bin/bash
unit=run-x; filtered=0
while [ $# -gt 0 ]; do
  case $1 in
    --scope|--quiet|--slice=*) shift ;;
    --unit=*) unit=\${1#--unit=}; shift ;;
    -p) case $2 in IPAddressDeny=*) filtered=1 ;; esac; shift 2 ;;
    *) break ;;
  esac
done
if [ "$1" = timeout ]; then
  echo "probe started in 0::/krutrok.slice/$unit.scope"
  if [ $filtered = 1 ] && [ -z "\${STUB_LEAK:-}" ]; then echo "bash: connect: Operation not permitted" >&2; exit 1; fi
  echo "probe connected"; exit 0
fi
[ "$1" = setpriv ] && [ "\${*: -1}" = /proc/self/cgroup ] && { echo "0::/krutrok.slice/$unit.scope"; exit 0; }
exec "$@"
`,
  timeout: `#!/bin/bash
shift
if [ "$1" = bash ] && [ "\${STUB_USER:-}" = krutrok ] && [ -z "\${STUB_LEAK:-}" ]; then
  echo "bash: connect: Connection refused" >&2; exit 1
fi
exit 0
`,
};

let dir: string;
let prefix: string;
let state: string;

function run(cmd: string, env: Record<string, string> = {}) {
  return spawnSync("bash", [SCRIPT, cmd], {
    encoding: "utf8",
    env: {
      PATH: `${join(dir, "bin")}:/usr/bin:/bin`,
      HOME: dir,
      KRUTROK_EGRESS_PREFIX: prefix,
      KRUTROK_RESOLV_CONF: join(dir, "resolv.conf"),
      STUB_STATE: state,
      ...env,
    },
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "krutrok-egress-"));
  prefix = join(dir, "root");
  state = join(dir, "state");
  mkdirSync(join(dir, "bin"));
  mkdirSync(state);
  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(join(dir, "bin", name), body);
    chmodSync(join(dir, "bin", name), 0o755);
  }
  writeFileSync(join(dir, "resolv.conf"), "nameserver 127.0.0.53\noptions edns0\n");
  mkdirSync(join(prefix, "etc"), { recursive: true });
  writeFileSync(join(prefix, "etc/nftables.conf"), "flush ruleset\ntable inet filter {\n}\n");
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const etc = () => join(prefix, "etc/krutrok-egress");

describe.skipIf(!HAS_FLOCK)("krutrok egress install.sh", () => {
  it("installs, verifies a numeric-uid listing and only then opens admission", () => {
    const r = run("install");
    expect(r.stdout + r.stderr).toContain("installed and verified");
    expect(r.status).toBe(0);
    expect(readFileSync(join(etc(), "expected.txt"), "utf8")).toContain("meta skuid 1002 fib daddr type local reject");
    expect(existsSync(join(etc(), "verified"))).toBe(true);
    expect(existsSync(join(state, "active.krutrok-egress-check.timer"))).toBe(true);
    const unit = readFileSync(join(prefix, "etc/systemd/system/krutrok-egress.service"), "utf8");
    expect(unit).toContain(`ExecStop=-${join(prefix, "usr/local/sbin/krutrok-egress-watchdog")} --stop-all`);
    const listing = readFileSync(join(etc(), "expected.txt"), "utf8");
    expect(listing).toMatch(/meta skuid 1002 oifname "eth0" rt ip nexthop 10\.0\.0\.1 accept\n\s*meta skuid 1002 reject\n/);
    const check = readFileSync(join(prefix, "etc/systemd/system/krutrok-egress-check.service"), "utf8");
    expect(check).toContain(`ExecStart=${join(prefix, "usr/local/sbin/krutrok-egress-watchdog")}\n`);
    const launcher = readFileSync(join(prefix, "usr/local/sbin/krutrok-session"), "utf8");
    expect(launcher).toContain("-p Requisite=krutrok-egress.service -p BindsTo=krutrok-egress.service");
    expect(launcher).toContain("--slice=krutrok.slice");
    expect(launcher).toContain('-p "IPAddressDeny=127.0.0.0/8 169.254.0.0/16 224.0.0.0/4 10.0.0.0/8');
    expect(launcher).toContain('-p "IPAddressAllow=127.0.0.53"');
    expect(launcher).toContain("setpriv --reuid=krutrok --regid=krutrok --init-groups --reset-env --");
    expect(launcher).not.toMatch(/runuser/);
    expect(readFileSync(join(prefix, "etc/nftables.conf"), "utf8")).toBe(
      `flush ruleset\ntable inet filter {\n}\ninclude "${join(etc(), "egress.nft")}"\n`,
    );
    expect(run("verify").status).toBe(0);
    expect(run("install").status).toBe(0); // idempotent: the include line is not duplicated
    expect(readFileSync(join(prefix, "etc/nftables.conf"), "utf8").split("include").length).toBe(2);
  });

  it("keeps admission closed when krutrok can reach the backend", () => {
    const r = run("install", { STUB_LEAK: "1" });
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).toContain("model backend");
    expect(existsSync(join(etc(), "verified"))).toBe(false);
    expect(existsSync(join(state, "enabled.krutrok-egress-check.timer"))).toBe(false);
  });

  it("closes admission when an explicit verify fails, and keeps the lock root-only", () => {
    expect(run("install").status).toBe(0);
    expect(statSync(join(etc(), "lock")).mode & 0o777).toBe(0o600);
    expect(run("verify", { STUB_LEAK: "1" }).status).not.toBe(0);
    expect(existsSync(join(etc(), "verified"))).toBe(false);
    expect(run("verify").stderr).toContain("admission is closed; run install");
    expect(run("install").status).toBe(0);
    expect(run("verify").status).toBe(0);
    expect(existsSync(join(etc(), "verified"))).toBe(true);
  });

  it("refuses an account with subordinate IDs", () => {
    writeFileSync(join(prefix, "etc/subuid"), "krutrok:100000:65536\n");
    const r = run("install");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("subordinate IDs");
  });

  it("denies cron and the tailscaled socket to krutrok, requires TIOCSTI off, and undoes it on remove", () => {
    mkdirSync(join(prefix, "run/tailscale"), { recursive: true });
    expect(run("install", { STUB_TIOCSTI: "1" }).stderr).toContain("dev.tty.legacy_tiocsti");
    expect(run("install").status).toBe(0);
    expect(readFileSync(join(prefix, "etc/cron.deny"), "utf8")).toBe("krutrok\n");
    expect(readFileSync(join(prefix, "etc/polkit-1/rules.d/49-krutrok-no-linger.rules"), "utf8")).toContain(
      'action.id == "org.freedesktop.login1.set-self-linger" && subject.user == "krutrok"',
    );
    const dropin = readFileSync(join(prefix, "etc/systemd/system/tailscaled.service.d/krutrok-no-localapi.conf"), "utf8");
    expect(dropin).toMatch(/ExecStartPre=-\S*setfacl -m u:krutrok:--- \S*\/run\/tailscale\n/);
    expect(readFileSync(join(state, "log"), "utf8")).toContain(`setfacl -m u:krutrok:--- ${join(prefix, "run/tailscale")}`);
    const gate = join(prefix, "usr/local/sbin/krutrok-egress-check");
    const env = { ...process.env, PATH: `${join(dir, "bin")}:/usr/bin:/bin`, STUB_STATE: state };
    expect(spawnSync(gate, [], { env }).status).toBe(0);
    expect(spawnSync(gate, [], { env: { ...env, STUB_TS_OPEN: "1" } }).status).not.toBe(0);
    expect(spawnSync(gate, [], { env: { ...env, STUB_TIOCSTI: "1" } }).status).not.toBe(0);
    writeFileSync(join(prefix, "etc/cron.deny"), "");
    expect(spawnSync(gate, [], { env }).status).not.toBe(0);
    writeFileSync(join(prefix, "etc/cron.deny"), "krutrok\n");
    expect(run("remove").status).toBe(0);
    expect(readFileSync(join(prefix, "etc/cron.deny"), "utf8")).toBe("");
    expect(existsSync(join(prefix, "etc/systemd/system/tailscaled.service.d/krutrok-no-localapi.conf"))).toBe(false);
    expect(existsSync(join(prefix, "etc/polkit-1/rules.d/49-krutrok-no-linger.rules"))).toBe(false);
  });

  it("appends the include on its own line when nftables.conf lacks a final newline", () => {
    writeFileSync(join(prefix, "etc/nftables.conf"), "flush ruleset");
    expect(run("install").status).toBe(0);
    expect(readFileSync(join(prefix, "etc/nftables.conf"), "utf8")).toBe(`flush ruleset\ninclude "${join(etc(), "egress.nft")}"\n`);
  });

  it("refuses a resolver other than the systemd-resolved stub", () => {
    writeFileSync(join(dir, "resolv.conf"), "nameserver 10.0.0.1\n");
    const r = run("install");
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).toContain("is not the systemd-resolved stub");
  });

  it("never opens admission when the timer cannot be started", () => {
    const r = run("install", { STUB_TIMER_FAIL: "1" });
    expect(r.status).not.toBe(0);
    expect(existsSync(join(etc(), "verified"))).toBe(false);
  });

  it("refuses an account with an extra group or a sudo rule before loading anything", () => {
    for (const env of [{ STUB_GROUPS: "krutrok users render" }, { STUB_SUDOER: "1" }]) {
      const r = run("install", env);
      expect(r.status).not.toBe(0);
      expect(existsSync(join(state, "loaded"))).toBe(false);
    }
  });

  it("gate fails closed on a closed admission or an uncovered route", () => {
    const dhcpHostRoute = "203.0.113.5 via 10.0.0.1 dev eth0 proto dhcp";
    const installed = run("install", { STUB_EXTRA_ROUTE: dhcpHostRoute });
    expect(installed.status, installed.stderr).toBe(0);
    const gate = join(prefix, "usr/local/sbin/krutrok-egress-check");
    const env = { ...process.env, PATH: `${join(dir, "bin")}:/usr/bin:/bin`, STUB_STATE: state };
    expect(spawnSync(gate, [], { env }).status).toBe(0);
    expect(spawnSync(gate, [], { env: { ...env, STUB_EXTRA_ROUTE: "203.0.113.0/24 dev wg0" } }).status).not.toBe(0);
    // A host route via a recorded default gateway on its device is the internet path (DHCP host route).
    expect(spawnSync(gate, [], { env: { ...env, STUB_EXTRA_ROUTE: dhcpHostRoute } }).status).toBe(0);
    for (const r of ["203.0.113.5 via 10.0.0.9 dev eth0", "203.0.113.5 via 10.0.0.1 dev wg0", "203.0.113.0/24 dev eth0 scope link"]) {
      expect(spawnSync(gate, [], { env: { ...env, STUB_EXTRA_ROUTE: r } }).status).not.toBe(0);
    }
    expect(spawnSync(gate, [], { env: { ...env, STUB_UID: "1003" } }).status).not.toBe(0);
    writeFileSync(join(prefix, "etc/nftables.conf"), "flush ruleset\ntable inet filter {\n}\n");
    expect(spawnSync(gate, [], { env }).status).not.toBe(0);
    writeFileSync(join(prefix, "etc/nftables.conf"), `flush ruleset\ninclude "${join(etc(), "egress.nft")}"\nflush ruleset\n`);
    expect(spawnSync(gate, [], { env }).status).not.toBe(0);
    writeFileSync(join(prefix, "etc/nftables.conf"), `flush ruleset\ntable inet filter {\n}\ninclude "${join(etc(), "egress.nft")}"\n# end\n`);
    expect(spawnSync(gate, [], { env }).status).toBe(0);
    rmSync(join(etc(), "verified"));
    expect(spawnSync(gate, [], { env }).status).not.toBe(0);
    expect(spawnSync(gate, ["--structure-only"], { env }).status).toBe(0);
  });

  it("watchdog skips during maintenance and latches admission closed on a failed gate", () => {
    expect(run("install").status).toBe(0);
    const watchdog = join(prefix, "usr/local/sbin/krutrok-egress-watchdog");
    const env = { ...process.env, PATH: `${join(dir, "bin")}:/usr/bin:/bin`, STUB_STATE: state };
    const lock = join(etc(), "lock");
    const held = spawnSync("bash", ["-c", 'exec 9<"$1"; flock -x 9; "$2"; exit $?', "_", lock, watchdog], {
      env: { ...env, STUB_EXTRA_ROUTE: "203.0.113.0/24 dev wg0" },
    });
    expect(held.status).toBe(0);
    expect(existsSync(join(etc(), "verified"))).toBe(true);
    expect(spawnSync(watchdog, [], { env }).status).toBe(0);
    // A session scope whose launcher is gone is stopped; the probe stub has no such launcher.
    expect(spawnSync(watchdog, [], { env: { ...env, STUB_SCOPES: "krutrok-session-999999999.scope" } }).status).toBe(0);
    expect(readFileSync(join(state, "log"), "utf8")).toContain("stop krutrok-session-999999999.scope");
    expect(spawnSync(watchdog, [], { env: { ...env, STUB_EXTRA_ROUTE: "203.0.113.0/24 dev wg0" } }).status).toBe(1);
    expect(existsSync(join(etc(), "verified"))).toBe(false);
    // The condition going away does not reopen admission.
    expect(spawnSync(watchdog, [], { env }).status).toBe(1);
    expect(existsSync(join(etc(), "verified"))).toBe(false);
  });

  it("removes the table, units and admission, but not while a session holds the lock", () => {
    expect(run("install").status).toBe(0);
    const held = spawnSync("bash", ["-c", 'exec 9<"$1"; flock -s 9; bash "$2" remove; exit $?', "_", join(etc(), "lock"), SCRIPT], {
      encoding: "utf8",
      env: { PATH: `${join(dir, "bin")}:/usr/bin:/bin`, HOME: dir, KRUTROK_EGRESS_PREFIX: prefix, STUB_STATE: state },
    });
    expect(held.stderr).toContain("holds"); expect(held.status).not.toBe(0);
    expect(existsSync(join(etc(), "verified"))).toBe(true);
    const r = run("remove");
    expect(r.status).toBe(0);
    expect(existsSync(join(state, "loaded"))).toBe(false);
    expect(existsSync(etc())).toBe(false);
    expect(existsSync(join(prefix, "etc/systemd/system/krutrok-egress.service"))).toBe(false);
    expect(readFileSync(join(prefix, "etc/nftables.conf"), "utf8")).toBe("flush ruleset\ntable inet filter {\n}\n");
  });
});

describe("krutrok egress ACL preflight", () => {
  const nftConf = () => join(prefix, "etc/nftables.conf");
  const expectUnchanged = (beforeNft: string) => {
    expect(existsSync(etc())).toBe(false);
    expect(existsSync(join(prefix, "etc/systemd/system"))).toBe(false);
    expect(existsSync(join(prefix, "usr/local/sbin"))).toBe(false);
    expect(existsSync(join(state, "loaded"))).toBe(false);
    expect(readFileSync(nftConf(), "utf8")).toBe(beforeNft);
  };

  function withMissingAcl(...missing: string[]): Record<string, string> {
    const bin = join(dir, "bin");
    for (const name of missing) rmSync(join(bin, name));
    // Keep host ACL tools out of PATH even when the CI image has them installed.
    for (const name of ["bash", "true", "test", "dirname", "mkdir", "touch", "chmod", "grep"]) {
      const binary = ["/usr/bin", "/bin"].map((directory) => join(directory, name)).find(existsSync);
      if (!binary) throw new Error(`fixture requires ${name}`);
      symlinkSync(binary, join(bin, name));
    }
    writeFileSync(join(bin, "flock"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    return { PATH: bin };
  }

  it.each(["setfacl", "getfacl"])("requires %s before the first write on a tailscaled host", (missing) => {
    const env = withMissingAcl(missing);
    const beforeNft = readFileSync(nftConf(), "utf8");
    expect(existsSync(join(prefix, "run/tailscale"))).toBe(false);
    const r = run("install", { ...env, STUB_TAILSCALED_LOAD_STATE: "loaded" });

    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(`${missing} is missing (apt install acl)`);
    expectUnchanged(beforeNft);
  });

  it.each([
    ["lookup failure", "STUB_TAILSCALED_LOOKUP_FAILED", "1"],
    ["unit load error", "STUB_TAILSCALED_LOAD_STATE", "error"],
  ])("rejects tailscaled %s before the first write", (_label, variable, value) => {
    const beforeNft = readFileSync(nftConf(), "utf8");
    const r = run("install", { [variable]: value });

    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("cannot determine tailscaled.service load state");
    expectUnchanged(beforeNft);
  });

  it("allows missing ACL tools when tailscaled is confirmed absent", () => {
    const env = withMissingAcl("setfacl", "getfacl");
    const r = run("install", { ...env, STUB_SUDOER: "1" });

    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("krutrok has a sudo rule");
  });
});

describe("krutrok egress install preflight", () => {
  const nftConf = () => join(prefix, "etc/nftables.conf");

  beforeEach(() => {
    // These checks must finish before the installer reaches the lock. The ordinary install suite
    // above still exercises the real flock on Linux.
    writeFileSync(join(dir, "bin/flock"), `#!/bin/sh\n: >"$STUB_STATE/lock-attempted"\nexit 0\n`, { mode: 0o755 });
  });

  function expectNoInstall(beforeNft: string) {
    expect(existsSync(etc())).toBe(false);
    expect(existsSync(join(prefix, "etc/systemd/system"))).toBe(false);
    expect(existsSync(join(prefix, "usr/local/sbin"))).toBe(false);
    expect(existsSync(join(state, "loaded"))).toBe(false);
    expect(existsSync(join(state, "lock-attempted"))).toBe(false);
    expect(readFileSync(nftConf(), "utf8")).toBe(beforeNft);
  }

  it("accepts a host route via a default gateway without writing policy or opening admission", () => {
    const before = readFileSync(nftConf(), "utf8");
    const r = run("preflight", { STUB_EXTRA_ROUTE: "203.0.113.5 via 10.0.0.1 dev eth0 proto dhcp" });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("preflight passed");
    expectNoInstall(before);
  });

  it.each(["cron.allow", "at.allow"])("rejects membership in %s before the first write", (allow) => {
    writeFileSync(join(prefix, "etc", allow), "root\nkrutrok\n");
    const before = readFileSync(nftConf(), "utf8");
    const r = run("install");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(`krutrok is listed in ${join(prefix, "etc", allow)}`);
    expectNoInstall(before);
  });

  it.each(["cron.deny", "at.deny"])("rejects a directory at the %s deny file before the first write", (deny) => {
    mkdirSync(join(prefix, "etc", deny));
    const before = readFileSync(nftConf(), "utf8");
    const r = run("install");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(`${join(prefix, "etc", deny)} must be a writable regular file`);
    expectNoInstall(before);
  });

  it("rejects an invalid whole host config before writing install state", () => {
    const before = "flush ruleset\ninvalid fixture host statement\n";
    writeFileSync(nftConf(), before);
    const r = run("install");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(`prospective ${nftConf()} does not parse`);
    expectNoInstall(before);
  });

  it("preserves admission when an invalid whole host config already includes the managed file", () => {
    const before = `flush ruleset\ninvalid fixture host statement\ninclude "${join(etc(), "egress.nft")}"\n`;
    writeFileSync(nftConf(), before);
    mkdirSync(etc());
    writeFileSync(join(etc(), "verified"), "previous admission\n");
    writeFileSync(join(etc(), "egress.nft"), "previous policy\n");
    writeFileSync(join(state, "active.krutrok-egress-check.timer"), "");
    const r = run("install");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(`prospective ${nftConf()} does not parse`);
    expect(readFileSync(join(etc(), "verified"), "utf8")).toBe("previous admission\n");
    expect(readFileSync(join(etc(), "egress.nft"), "utf8")).toBe("previous policy\n");
    expect(existsSync(join(state, "active.krutrok-egress-check.timer"))).toBe(true);
    expect(existsSync(join(state, "lock-attempted"))).toBe(false);
    expect(readFileSync(nftConf(), "utf8")).toBe(before);
  });

  it("rejects a misplaced existing managed include before changing the firewall", () => {
    const before = `include "${join(etc(), "egress.nft")}"\nflush ruleset\n`;
    writeFileSync(nftConf(), before);
    const r = run("install");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("krutrok include is not the last statement");
    expectNoInstall(before);
  });

  it("rejects a repeated managed include in the prospective configuration", () => {
    const include = `include "${join(etc(), "egress.nft")}"\n`;
    const before = `flush ruleset\n${include}${include}`;
    writeFileSync(nftConf(), before);
    const r = run("preflight");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("multiple krutrok include statements");
    expectNoInstall(before);
  });

  it("rejects a symlinked nft configuration before writing install state", () => {
    const before = readFileSync(nftConf(), "utf8");
    const target = join(dir, "owned-nft-conf");
    writeFileSync(target, before);
    rmSync(nftConf());
    symlinkSync(target, nftConf());
    const r = run("install");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("is a symlink");
    expectNoInstall(before);
  });

  it.each([
    "203.0.113.0/24 dev wg0",
    "203.0.113.5 via 10.0.0.1 dev wg0",
    "203.0.113.5 via 10.0.0.9 dev eth0",
  ])("rejects an uncovered route before the first write: %s", (route) => {
    const before = readFileSync(nftConf(), "utf8");
    const r = run("install", { STUB_EXTRA_ROUTE: route });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("an IPv4 route lies outside the refused ranges");
    expectNoInstall(before);
  });

  it("retains the current marker, policy and timer when candidate syntax is rejected", () => {
    const before = readFileSync(nftConf(), "utf8");
    mkdirSync(etc());
    writeFileSync(join(etc(), "verified"), "previous admission\n");
    writeFileSync(join(etc(), "egress.nft"), "previous policy\n");
    writeFileSync(join(state, "active.krutrok-egress-check.timer"), "");
    const r = run("install", { STUB_NFT_CHECK_REJECT: "1" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("generated rules do not parse");
    expect(readFileSync(join(etc(), "verified"), "utf8")).toBe("previous admission\n");
    expect(readFileSync(join(etc(), "egress.nft"), "utf8")).toBe("previous policy\n");
    expect(existsSync(join(state, "active.krutrok-egress-check.timer"))).toBe(true);
    expect(existsSync(join(state, "lock-attempted"))).toBe(false);
    expect(readFileSync(nftConf(), "utf8")).toBe(before);
  });

  it("keeps firewall and scheduler files intact if the required ACL fails to apply", () => {
    mkdirSync(join(prefix, "run/tailscale"), { recursive: true });
    const before = readFileSync(nftConf(), "utf8");
    const r = run("install", { STUB_ACL_APPLY_FAIL: "1" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("ACL application failed");
    expect(readFileSync(nftConf(), "utf8")).toBe(before);
    expect(existsSync(join(etc(), "egress.nft"))).toBe(false);
    expect(existsSync(join(etc(), "verified"))).toBe(false);
    expect(existsSync(join(prefix, "etc/cron.deny"))).toBe(false);
    expect(existsSync(join(prefix, "etc/systemd/system/tailscaled.service.d/krutrok-no-localapi.conf"))).toBe(false);
    expect(existsSync(join(state, "loaded"))).toBe(false);
  });
});

describe("krutrok egress launcher policy", () => {
  it("requires the same deny rules as the INFER-540 hardener", () => {
    const deny = (src: string, start: RegExp) => {
      const from = src.search(start);
      const block = src.slice(from, src.indexOf("]", from) + 1);
      return [...block.matchAll(/"((?:Read|Edit|Bash)\([^"]*\))"/g)].map((m) => m[1]).sort();
    };
    const harden = deny(readFileSync("deploy/claude-op/harden.sh", "utf8"), /"deny": \[/);
    const mine = deny(readFileSync(SCRIPT, "utf8"), /REQUIRED_DENY='\[/);
    expect(harden.length).toBe(17);
    expect(mine).toEqual(harden);
  });
});
