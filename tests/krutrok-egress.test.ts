import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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
  "-c -f "*) exit 0 ;;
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
  reload) echo "reload $2" >>"$STUB_STATE/log" ;;
  restart) touch "$STUB_STATE/active.$2"; nft -f "$KRUTROK_EGRESS_PREFIX/etc/krutrok-egress/egress.nft" ;;
  is-enabled) [ "$2" = --quiet ] && shift; [ -f "$STUB_STATE/enabled.$2" ] ;;
  is-active) [ "$2" = --quiet ] && shift; [ -f "$STUB_STATE/active.$2" ] ;;
  stop) shift; for u; do rm -f "$STUB_STATE/active.$u"; echo "stop $u" >>"$STUB_STATE/log"; done ;;
  list-units) for u in \${STUB_SCOPES:-}; do echo "$u loaded active running x"; done ;;
  disable) shift; for u; do rm -f "$STUB_STATE/enabled.$u" "$STUB_STATE/active.$u"; done ;;
  *) echo "systemctl stub: $*" >&2; exit 2 ;;
esac
`,
  ip: `#!/bin/bash
[ "$*" = "-4 route show default" ] && { echo "default via 10.0.0.1 dev eth0 proto dhcp"; exit 0; }
printf '%s\\n' "default via 10.0.0.1 dev eth0" "10.0.0.0/24 dev eth0 proto kernel scope link" \\
  "100.64.0.0/10 dev tailscale0" "local 127.0.0.1 dev lo table local" \${STUB_EXTRA_ROUTE:+"$STUB_EXTRA_ROUTE"}
`,
  // Answers from the drop-in, as an sshd_config with the usual Include would.
  // Long after the denyusers line, like the real one, so that a reader that stops early is seen.
  sshd: `#!/bin/bash
root=$KRUTROK_EGRESS_PREFIX
conf="$root/etc/ssh/sshd_config.d/49-krutrok.conf"
[ -d "$root/run/sshd" ] || { echo "Missing privilege separation directory" >&2; exit 255; }
case "$*" in
  -t) [ -z "\${STUB_SSHD_INVALID:-}" ] || [ ! -e "$conf" ] ;;
  "-T -C user=krutrok,host="*)
    [ "\${STUB_SSHD_ONLY_LOCAL:-}" = 1 ] && [[ $* != *addr=127.0.0.1 ]] || sed -n 's/^DenyUsers/denyusers/p' "$conf"
    seq -f "option%g some-value-to-fill-the-pipe-buffer" 2000 ;;
  *) exit 2 ;;
esac
`,
  tailscale: "#!/bin/bash\necho 100.64.0.10\n",
  sysctl: '#!/bin/bash\necho "${STUB_TIOCSTI:-0}"\n',
  setfacl: '#!/bin/bash\necho "setfacl $*" >>"$STUB_STATE/log"\n',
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
  mkdirSync(join(prefix, "etc/ssh/sshd_config.d"), { recursive: true });
  writeFileSync(join(prefix, "etc/nftables.conf"), "flush ruleset\ntable inet filter {\n}\n");
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const etc = () => join(prefix, "etc/krutrok-egress");

// Each test runs the installer several times, which takes over 5 s on a loaded CI machine.
describe.skipIf(!HAS_FLOCK)("krutrok egress install.sh", { timeout: 30_000 }, () => {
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

  it("closes SSH to krutrok, checks that sshd really denies it, and undoes it on remove", () => {
    const dropin = join(prefix, "etc/ssh/sshd_config.d/49-krutrok.conf");
    const log = () => (existsSync(join(state, "log")) ? readFileSync(join(state, "log"), "utf8") : "");
    const failing = [{ STUB_SSHD_INVALID: "1" }, { STUB_SSHD_ONLY_LOCAL: "1" }];
    for (const env of failing) {
      expect(run("install", env).status).not.toBe(0);
      expect(existsSync(dropin)).toBe(false);
      expect(existsSync(join(etc(), "verified"))).toBe(false);
    }
    expect(run("install").status).toBe(0); // sshd idle (socket activation): nothing to reload
    expect(log()).not.toContain("reload");
    expect(readFileSync(dropin, "utf8")).toMatch(/^DenyUsers krutrok$/m);
    // A later failure keeps the drop-in that already worked.
    for (const env of failing) {
      expect(run("install", env).status).not.toBe(0);
      expect(readFileSync(dropin, "utf8")).toMatch(/^DenyUsers krutrok$/m);
    }
    writeFileSync(join(state, "active.ssh.service"), "");
    expect(run("install").status).toBe(0);
    expect(log()).toContain("reload ssh.service");
    const gate = join(prefix, "usr/local/sbin/krutrok-egress-check");
    const env = { ...process.env, PATH: `${join(dir, "bin")}:/usr/bin:/bin`, STUB_STATE: state };
    expect(spawnSync(gate, [], { env }).status).toBe(0);
    rmSync(join(prefix, "etc/ssh/sshd_config.d"), { recursive: true });
    expect(spawnSync(gate, [], { env }).status).not.toBe(0);
    expect(run("install").stderr).toContain("cannot deny krutrok");
    mkdirSync(join(prefix, "etc/ssh/sshd_config.d"));
    expect(run("install").status).toBe(0);
    rmSync(join(state, "log"));
    expect(run("remove").status).toBe(0);
    expect(existsSync(dropin)).toBe(false);
    expect(log()).toContain("reload ssh.service");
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
    expect(run("install").status).toBe(0);
    const gate = join(prefix, "usr/local/sbin/krutrok-egress-check");
    const env = { ...process.env, PATH: `${join(dir, "bin")}:/usr/bin:/bin`, STUB_STATE: state };
    expect(spawnSync(gate, [], { env }).status).toBe(0);
    expect(spawnSync(gate, [], { env: { ...env, STUB_EXTRA_ROUTE: "203.0.113.0/24 dev wg0" } }).status).not.toBe(0);
    // A host route via a recorded default gateway on its device is the internet path (DHCP host route).
    expect(spawnSync(gate, [], { env: { ...env, STUB_EXTRA_ROUTE: "203.0.113.5 via 10.0.0.1 dev eth0 proto dhcp" } }).status).toBe(0);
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
