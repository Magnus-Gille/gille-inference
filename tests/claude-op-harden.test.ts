import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

// Static contract checks for deploy/claude-op/harden.sh (INFER-540). The script needs root on the
// host, so these tests only guard its structure: each heredoc holds exactly the file it writes.
const SCRIPT = "deploy/claude-op/harden.sh";
const src = readFileSync(SCRIPT, "utf8");

function heredoc(tag: string): string {
  const lines = src.split("\n");
  const start = lines.findIndex((l) => new RegExp(`<<'?${tag}'?( |$)`).test(l));
  expect(start, `heredoc ${tag} not found`).toBeGreaterThanOrEqual(0);
  const end = lines.findIndex((l, i) => i > start && l === tag);
  expect(end, `heredoc ${tag} not closed`).toBeGreaterThan(start);
  return lines.slice(start + 1, end).join("\n");
}

describe("claude-op harden.sh", () => {
  it("parses as bash", () => {
    execFileSync("bash", ["-n", SCRIPT]);
  });

  it("writes only nft syntax into the firewall rule", () => {
    const body = heredoc("NFT");
    expect(body.split("\n")[0]).toBe("table inet claude_op");
    expect(body).toContain('meta skuid "claude-op" oifname "lo" tcp dport ${GATEWAY_PORT} accept\n    meta skuid "claude-op" oifname "lo" reject');
    expect(body).not.toMatch(/\b(sudo|systemctl|mv|cmp|echo)\b/);
  });

  it("writes only the check into check-firewall.sh", () => {
    const body = heredoc("CHK");
    expect(body.startsWith("#!/bin/sh\nset -eu\n")).toBe(true);
    expect(body).not.toMatch(/\b(sudo|systemctl|chmod|mv)\b/);
  });

  // INFER-561: the real rules and the real start check, in a network namespace of their own.
  const root = (cmd: string): boolean => spawnSync("unshare", ["-n", "sh", "-c", cmd]).status === 0;
  it.skipIf(!root("ip link set lo up && nft list ruleset"))("lets the account reach the gateway and the internet, and nothing local", () => {
    const blocked = /^BLOCKED_V4='(.+)'$/m.exec(src)![1]!;
    expect(/^BLOCKED_V4='(.+)'$/m.exec(readFileSync("deploy/claude-op/project-rc.sh", "utf8"))![1]).toBe(blocked);
    const dir = mkdtempSync(join(tmpdir(), "claude-op-nft-"));
    const uid = "64123";
    const fill = (text: string): string => text.replaceAll("${GATEWAY_PORT}", "8080").replaceAll("${BLOCKED_V4}", blocked);
    writeFileSync(join(dir, "firewall.nft"), fill(heredoc("NFT")).replaceAll('"claude-op"', uid));
    writeFileSync(join(dir, "check.sh"), fill(heredoc("CHK")).replace(/\\([$\\`])/g, "$1")
      .replaceAll("/etc/claude-op/", `${dir}/`).replace("$(id -u claude-op)", uid).replaceAll("/run/tailscale", `${dir}/tailscale`));
    writeFileSync(join(dir, "probe.py"), `
import errno, os, socket, sys
servers = []
for port in (8080, 8091):
    s = socket.socket(); s.bind(("0.0.0.0", port)); s.listen(); servers.append(s)
os.setuid(int(sys.argv[1]))
def tcp(host, port):
    try:
        s = socket.socket(socket.AF_INET6 if ":" in host else socket.AF_INET); s.settimeout(0.3)
        s.connect((host, port)); return "open"
    except TimeoutError: return "sent"
    except OSError as e: return errno.errorcode[e.errno]
def udp(host, port):
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try: s.sendto(b"x", (host, port)); return "sent"
    except OSError as e: return errno.errorcode[e.errno]
print(tcp("127.0.0.1", 8080), tcp("203.0.113.9", 8080), tcp("127.0.0.1", 8091), tcp("203.0.113.9", 8091),
      tcp("198.51.100.7", 443), tcp("192.168.1.9", 443), tcp("100.64.0.10", 22), tcp("2001:db8::7", 443),
      udp("127.0.0.53", 53), udp("127.0.0.1", 9), udp("198.51.100.7", 443), udp("192.168.1.9", 53), udp("100.64.0.10", 53))
`);
    const run = (user: string, check: string): string => execFileSync("unshare", ["-n", "sh", "-ec", `
      ip link set lo up; ip link add d0 type veth peer name d1; ip addr add 203.0.113.9/24 dev d0; ip link set d1 up; ip link set d0 up
      ip route add default via 203.0.113.1; ip -6 addr add 2001:db8::9/64 dev d0 nodad && ip -6 route add default dev d0 || true
      ${check}; python3 -I ${dir}/probe.py ${user}`], { encoding: "utf8" }).trim();
    const no = "ECONNREFUSED"; // a kernel without IPv6 says EAFNOSUPPORT for that one probe
    // UDP that a rule rejects fails with EPERM in the sender.
    expect(run(uid, `sh ${dir}/check.sh`).replace("EAFNOSUPPORT", no)).toBe(`open open ${no} ${no} sent ${no} ${no} ${no} sent EPERM sent EPERM EPERM`);
    expect(run("65534", `sh ${dir}/check.sh`)).toMatch(/^open open open open sent sent sent/); // others are not affected
    // The start check refuses a file in which one of the rules is gone.
    const rules = readFileSync(join(dir, "firewall.nft"), "utf8");
    writeFileSync(join(dir, "firewall.nft"), rules.replace(/^.*nfproto ipv6 reject\n/m, ""));
    expect(() => run(uid, `sh ${dir}/check.sh`)).toThrow(/missing rule: .*ipv6/);
    rmSync(dir, { recursive: true, force: true });
  });

  it("stops before any change when the account is logged out, and prints no token", () => {
    const start = src.indexOf("# This script restarts the server");
    const end = src.indexOf('echo "== 1. OS boundary check"');
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    expect(src.slice(0, start)).not.toMatch(/^\s*sudo (tee|install|mv|systemctl)\b/m);
    const home = mkdtempSync(join(tmpdir(), "claude-op-login-"));
    mkdirSync(join(home, ".claude"));
    const run = (content?: string) => {
      const file = join(home, ".claude/.credentials.json");
      rmSync(file, { force: true });
      if (content !== undefined) writeFileSync(file, content);
      const script = `set -euo pipefail\nCO_HOME=${home}\nsudo() { shift 3; "$@"; }\n${src.slice(start, end)}`;
      return spawnSync("bash", ["-c", script], { encoding: "utf8" });
    };
    const login = (accessToken: unknown, refreshToken: unknown) => JSON.stringify({ claudeAiOauth: { accessToken, refreshToken } });
    expect(run(login("made-up-a", "made-up-r"))).toMatchObject({ status: 0, stdout: "login present\n", stderr: "" });
    for (const bad of [undefined, "", "{}", "[]", '{"claudeAiOauth":null}', login("", ""), login("made-up-a", ""), login(" ", "made-up-r"), login("made-up-a", null)]) {
      const r = run(bad);
      expect(r, String(bad)).toMatchObject({ status: 1, stdout: expect.stringContaining("not logged in"), stderr: "" });
      expect(r.stdout).not.toContain("made-up");
    }
    rmSync(home, { recursive: true, force: true });
  });

  it("leaves no scheduler that could run as the account outside the unit, and loads the rules at boot (INFER-561)", () => {
    const start = src.indexOf('echo "== 1b.');
    const block = src.slice(start, src.indexOf('echo "== 2.'));
    expect(src.indexOf('sudo mv -f /etc/claude-op/firewall.nft.new')).toBeGreaterThan(start); // stops before it changes the rules
    const dir = mkdtempSync(join(tmpdir(), "claude-op-cron-"));
    const etc = join(dir, "etc"), spool = join(dir, "var/spool/cron");
    mkdirSync(etc, { recursive: true });
    mkdirSync(join(spool, "crontabs"), { recursive: true });
    const run = () => spawnSync("bash", ["-c", `set -euo pipefail\nsudo() { "$@"; }\n${block.replaceAll("/etc/", `${etc}/`).replaceAll("/var/spool/cron", spool)}`], { encoding: "utf8" });
    writeFileSync(join(etc, "at.deny"), "other\n");
    for (let i = 0; i < 2; i++) expect(run()).toMatchObject({ status: 0, stderr: "" });
    expect(readFileSync(join(etc, "cron.deny"), "utf8")).toBe("claude-op\n");
    expect(readFileSync(join(etc, "at.deny"), "utf8")).toBe("other\nclaude-op\n");
    writeFileSync(join(spool, "crontabs/claude-op"), "@reboot true\n");
    expect(run()).toMatchObject({ status: 1, stdout: expect.stringContaining("has a crontab") });
    rmSync(dir, { recursive: true, force: true });
    const boot = heredoc("FWUNIT");
    expect(boot).toContain("ExecStart=/usr/sbin/nft -f /etc/claude-op/firewall.nft");
    expect(boot).toMatch(/^Before=.*\bcron\.service\b.*\bclaude-rc\.service\b/m);
    expect(boot).toMatch(/^After=nftables\.service$/m);
  });

  it("denies the account the tailscaled socket, at once and after a tailscaled restart (INFER-561)", () => {
    expect(src).toContain("if sudo test -e /run/tailscale; then sudo setfacl -m u:claude-op:--- /run/tailscale; fi");
    expect(src).toContain('"ExecStartPre=-$(command -v setfacl) -m u:claude-op:--- /run/tailscale"');
    expect(src.indexOf("setfacl -m u:claude-op:--- /run/tailscale; fi")).toBeLessThan(src.indexOf("sudo /etc/claude-op/check-firewall.sh\n"));
  });

  it("keeps the unit's isolation and firewall gate", () => {
    const unit = heredoc("UNIT");
    expect(unit).toContain("User=claude-op");
    expect(unit).toContain("ExecStartPre=+/etc/claude-op/check-firewall.sh");
    expect(unit).toContain("ProtectProc=invisible");
    expect(unit).toContain("--settings /etc/claude-op/rc-settings.json");
    expect(unit).toContain("--permission-mode default");
  });

  it("caps the shared Remote Control unit's memory without killing the unit on one OOM (INFER-604)", () => {
    const unit = heredoc("UNIT");
    for (const k of ["MemoryHigh=7G", "MemoryMax=8G", "MemorySwapMax=0", "OOMPolicy=continue"]) expect(unit).toContain(k);
  });

  it("requires managed-only rules and hooks and disables auto and bypass modes", () => {
    const settings = JSON.parse(heredoc("JSON"));
    expect(settings.allowManagedPermissionRulesOnly).toBe(true);
    expect(settings.allowManagedHooksOnly).toBe(true);
    expect(settings.permissions.disableAutoMode).toBe("disable");
    expect(settings.permissions.disableBypassPermissionsMode).toBe("disable");
    expect(settings.permissions.allow).toBeUndefined();
  });

  it("enables the unit only after the verified start", () => {
    const enable = src.lastIndexOf("sudo systemctl enable claude-rc");
    const verify = src.indexOf('echo "ABORT: claude-rc did not start"');
    expect(enable).toBeGreaterThanOrEqual(0);
    expect(verify).toBeGreaterThanOrEqual(0);
    expect(enable).toBeGreaterThan(verify);
  });

  it("installs the unit atomically, checks post-start tmux cgroup, restarts on group drift, and uses sentinel dir_state codes (INFER-551)", () => {
    expect(src).toContain("sudo tee /etc/systemd/system/claude-rc.service.new >/dev/null <<'UNIT'");
    expect(src).toContain("sudo install -o root -g root -m 0644 /etc/systemd/system/claude-rc.service.new /etc/systemd/system/claude-rc.service.stage");
    expect(src).toContain("sudo mv -f /etc/systemd/system/claude-rc.service.stage /etc/systemd/system/claude-rc.service");
    expect(src).toContain('sudo -u claude-op find "$CO_HOME/.claude/projects" -maxdepth 2 -name bridge-pointer.json');
    expect(src).not.toContain('bridge-pointer.json" "$WORKDIR"');
    expect(src).toContain('unit_groups_clean()');
    expect(src).toContain('[ "$groups_stale" = 0 ]');
    const postCheck = src.indexOf("ABORT: tmux server for claude-rc is missing or outside system.slice/claude-rc.service");
    const enable = src.lastIndexOf("sudo systemctl enable claude-rc");
    expect(postCheck).toBeGreaterThan(0);
    expect(postCheck).toBeLessThan(enable);
    // Behavioral test of dir_state sentinel codes (sudo rc=1 must map to 9, not 1=absent).
    const fnStart = src.indexOf("dir_state()");
    const fnEnd = src.indexOf("\nfor d in", fnStart);
    const dirStateFn = src.slice(fnStart, fnEnd);
    const runDirState = (sudoCode: number) =>
      execFileSync(
        "bash",
        ["-c", `set -euo pipefail\nsudo() { return ${sudoCode}; }\n${dirStateFn}\ndir_state /x`],
        { encoding: "utf8" },
      ).trim();
    expect(runDirState(10)).toBe("0");
    expect(runDirState(11)).toBe("1");
    expect(runDirState(12)).toBe("2");
    expect(runDirState(1)).toBe("9");

    // Static contract check for post-start MainPID verification (systemd MainPID, /proc/<pid>/exe, anchored cgroup).
    expect(src).toContain('post_tmux_pid=$(systemctl show -p MainPID --value claude-rc)');
    expect(src).toContain('"/proc/$post_tmux_pid/exe"');
    expect(src).toContain("^0::/system\\.slice/claude-rc\\.service$");

    // Behavioral test of REQUIRED_FILES sentinel mapping (10=check, 11=missing, other=sudo failed).
    const reqStart = src.indexOf('for f in "${REQUIRED_FILES[@]}"; do');
    const reqEnd = src.indexOf("\ndone\n", reqStart);
    const reqLoop = src.slice(reqStart, reqEnd + "\ndone".length);
    const runReqFile = (sudoCode: number) =>
      execFileSync(
        "bash",
        [
          "-c",
          `set -euo pipefail
REQUIRED_FILES=(/secret)
fail=0
sudo() { return ${sudoCode}; }
check() { echo "CHECK:$1:$2:$3"; }
${reqLoop}
echo "FAIL=$fail"`,
        ],
        { encoding: "utf8" },
      );
    expect(runReqFile(10)).toBe("CHECK:-r:/secret:read\nFAIL=0\n");
    expect(runReqFile(11)).toContain("required /secret missing");
    expect(runReqFile(11)).toContain("FAIL=1");
    expect(runReqFile(1)).toContain("sudo failed for /secret (rc=1)");
    expect(runReqFile(1)).toContain("FAIL=1");

    // Behavioral test of unit_groups_clean() against group drift, outside pids, and unreadable live pids.
    const ugStart = src.indexOf("unit_groups_clean() {");
    const ugEnd = src.indexOf("\n}\n", ugStart);
    const ugFn = src.slice(ugStart, ugEnd + "\n}".length);
    const runUnitGroups = (body: string) => {
      try {
        execFileSync("bash", ["-c", `set -euo pipefail\nCO_UID=999\nCO_GID=999\n${body}\n${ugFn}\nunit_groups_clean`], {
          encoding: "utf8",
          stdio: "pipe",
        });
        return 0;
      } catch (err) {
        return (err as { status?: number }).status ?? 1;
      }
    };
    expect(
      runUnitGroups(`
pgrep() { echo 101; }
sudo() {
  if [ "$1" = test ]; then return 0; fi
  if [ "$1" = grep ]; then printf '0::/system.slice/claude-rc.service\\n' | grep -Eq "$3"; return $?; fi
  if [ "$1" = awk ]; then echo "999"; return 0; fi
}`),
    ).toBe(0);
    expect(
      runUnitGroups(`
pgrep() { echo 101; }
sudo() {
  if [ "$1" = test ]; then return 0; fi
  if [ "$1" = grep ]; then printf '0::/system.slice/claude-rc.service\\n' | grep -Eq "$3"; return $?; fi
  if [ "$1" = awk ]; then echo "999 27"; return 0; fi
}`),
    ).toBe(1);
    expect(
      runUnitGroups(`
pgrep() { echo 101; }
sudo() {
  if [ "$1" = test ]; then return 0; fi
  if [ "$1" = grep ]; then printf '0::/user.slice/user-1000.slice\\n' | grep -Eq "$3"; return $?; fi
  if [ "$1" = awk ]; then echo "999 27"; return 0; fi
}`),
    ).toBe(0);
    expect(
      runUnitGroups(`
pgrep() { echo 101; }
sudo() {
  if [ "$1" = test ]; then return 0; fi
  if [ "$1" = grep ]; then printf '0::/system.slice/claude-rc.service\\n' | grep -Eq "$3"; return $?; fi
  if [ "$1" = awk ]; then return 1; fi
}`),
    ).toBe(1);
    expect(
      runUnitGroups(`
pgrep() { echo 101; }
sudo() {
  if [ "$1" = test ]; then return 1; fi
  if [ "$1" = grep ]; then printf '0::/system.slice/claude-rc.service\\n' | grep -Eq "$3"; return $?; fi
  if [ "$1" = awk ]; then return 1; fi
}`),
    ).toBe(0);
    // pgrep error (rc=2) fails closed.
    expect(
      runUnitGroups(`
pgrep() { return 2; }
sudo() { return 0; }`),
    ).toBe(1);
    // Unreadable cgroup file (grep rc=2) for a live process fails closed.
    expect(
      runUnitGroups(`
pgrep() { echo 101; }
sudo() {
  if [ "$1" = test ]; then return 0; fi
  if [ "$1" = grep ]; then return 2; fi
  if [ "$1" = awk ]; then echo "999"; return 0; fi
}`),
    ).toBe(1);
    // Process exits between initial test -e and awk failure -> skipped (returns 0).
    expect(
      runUnitGroups(`
pgrep() { echo 101; }
calls=0
sudo() {
  if [ "$1" = test ]; then calls=$((calls + 1)); [ "$calls" -eq 1 ]; return $?; fi
  if [ "$1" = grep ]; then printf '0::/system.slice/claude-rc.service\\n' | grep -Eq "$3"; return $?; fi
  if [ "$1" = awk ]; then return 1; fi
}`),
    ).toBe(0);
  });
});

// INFER-591: other projects get their own account and a capped unit; never claude-op's.
describe("claude-op project-rc.sh", () => {
  const SCRIPT_P = "deploy/claude-op/project-rc.sh";
  const p = readFileSync(SCRIPT_P, "utf8");
  const block = (tag: string) => {
    const start = p.indexOf(`<<${tag}\n`);
    expect(start, `heredoc ${tag}`).toBeGreaterThan(0);
    return p.slice(start, p.indexOf(`\n${tag}\n`, start));
  };
  const unit = block("UNIT");

  it("parses as bash", () => {
    execFileSync("bash", ["-n", SCRIPT_P]);
  });

  it("rejects names outside the allow-list before touching the host", () => {
    for (const name of ["../../etc", "other", "op"]) {
      let out = "";
      try {
        execFileSync("bash", [SCRIPT_P, "add", name], { encoding: "utf8", stdio: "pipe" });
      } catch (err) {
        out = String((err as { stdout?: string }).stdout ?? "");
      }
      expect(out).toContain("is not an approved project");
    }
    expect(p.indexOf("not an approved project (see")).toBeLessThan(p.indexOf("sudo -n true"));
  });

  it("runs under the project's own account, never claude-op", () => {
    expect(p).toContain("ACCT=claude-$NAME");
    expect(unit).toContain("User=$ACCT");
    expect(unit).not.toContain("claude-op/.local");
    expect(p).toContain('[ "$UID_N" != "$(id -u claude-op)" ]');
    expect(p).toContain("/home/claude-op)"); // claude-op's home is a protected path for the account
  });

  it("keeps the hardened Remote Control contract", () => {
    expect(unit).toContain("ExecStartPre=+$ETC/check-egress.sh");
    expect(unit).toContain("ProtectProc=invisible");
    expect(unit).toContain("--settings /etc/claude-op/rc-settings.json");
    expect(unit).toContain("--permission-mode default");
    expect(unit).toContain("--spawn worktree");
    expect(p).toContain('s.get("allowManagedPermissionRulesOnly") is True');
  });

  it("limits egress to the DNS stub and the public internet", () => {
    const nft = block("NFT");
    expect(nft).toContain("meta skuid $UID_N fib daddr type local reject");
    expect(nft).toContain("meta skuid $UID_N ip daddr { $BLOCKED_V4 } reject");
    expect(nft).toContain("meta skuid $UID_N meta nfproto ipv6 reject");
    expect(nft.trimEnd().split("\n").slice(-3)[0]).toContain("meta skuid $UID_N reject");
    expect(unit).toContain("InaccessiblePaths=-/run/tailscale");
    expect(unit).toMatch(/IPAddressDeny=127\.0\.0\.0\/8 .*::\/0/);
    expect(unit).toContain("IPAddressAllow=127.0.0.53 127.0.0.54");
  });

  it("gives no project loopback TCP, so the backend stays unreachable during firewall reloads", () => {
    expect(p).not.toContain("LO_PORTS");
    expect(unit).toContain("SocketBindDeny=any");
    expect(unit).not.toContain("SocketBindAllow");
    // cgroup filter independent of nftables: all of 127.0.0.0/8 except the DNS stub.
    expect(unit).toMatch(/^IPAddressDeny=127\.0\.0\.0\/8 /m);
    expect(unit).toMatch(/^IPAddressAllow=127\.0\.0\.53 127\.0\.0\.54$/m);
    expect(unit).toContain("PrivateDevices=yes");
  });

  it("proves the kernel enforces the cgroup filter and drops new inbound connections on every start", () => {
    const chk = block("CHK");
    expect(unit).toContain("ExecStartPre=+$ETC/check-egress.sh unit");
    expect(chk).toContain("grep -qx '0::/system.slice/$UNIT.service' /proc/self/cgroup");
    expect(chk).toContain("setpriv --reuid=65534");
    expect(chk).toContain('*"not permitted"*) ;;');
    // A dropped SYN (timeout 124) counts only after a control probe to the DNS stub connects.
    expect(chk).toContain('[ "\\$rc" = 124 ] && systemd-run --scope');
    expect(chk).toContain('ct state new socket cgroupv2 level 2 "system.slice/$UNIT.service" drop');
    expect(block("GRD")).toContain("nft list chain inet ${TABLE}_in in");
  });

  it("re-checks the host policy before every start, not only at install", () => {
    const policy = block("'POLICY'");
    expect(policy).toContain('s.get("allowManagedPermissionRulesOnly") is True');
    expect(policy).toContain('"Bash(sudo *)"');
    expect(policy).toContain("managed-settings.d");
    expect(policy).toContain('fail "$d is not root-owned or is group- or other-writable"');
    expect(block("CHK")).toContain("$ETC/check-policy.sh");
    expect(unit).toContain("ExecStartPre=+$ETC/check-egress.sh");
  });

  it("never connects a root tmux client to the project's socket", () => {
    expect(p).not.toMatch(/sudo (env [^ ]+ )?tmux/);
    expect(p).toContain('tmux_pid=$(systemctl show -p MainPID --value "$UNIT")');
    expect(p).toContain('readlink "/proc/$tmux_pid/exe" 2>/dev/null)" = /usr/bin/tmux');
    const consoleStart = p.indexOf('if [ "$ACTION" = console ]');
    const consoleBlock = p.slice(consoleStart, p.indexOf("\nfi\n", consoleStart));
    expect(consoleBlock).toContain("systemd-run --pty");
    expect(consoleBlock).toContain('--uid="$ACCT"');
    expect(consoleBlock).toContain("IPAddressDeny=any");
    expect(consoleBlock).toContain('BindsTo="$UNIT.service"');
    expect(block("GRD")).toContain('"0::/system.slice/$CONSOLE.service"');
  });

  it("confines console and login and serializes changes per project", () => {
    const consoleBlock = p.slice(p.indexOf('if [ "$ACTION" = console ]'), p.indexOf("exec 8>"));
    expect(consoleBlock).toContain("InaccessiblePaths=-/run/tailscale");
    const login = p.slice(p.indexOf('if [ "$ACTION" = login ]'));
    expect(login).toContain('--uid="$ACCT"');
    expect(login).toContain("InaccessiblePaths=-/run/tailscale");
    expect(login).toContain("PrivateDevices=yes");
    expect(login).toContain('"$ETC/claude" auth login');
    expect(p).not.toMatch(/sudo -u "?\$ACCT"? [^\n]*auth login/);
    expect(p.indexOf("flock -n 8")).toBeLessThan(p.indexOf('if [ "$ACTION" = remove ]'));
    expect(p).toContain('check -r "$d" list; check -x "$d" traverse; done');
  });

  it("pins the accepted claude binary and verifies live rules, not table names", () => {
    expect(p).toContain('[ "${ACCEPT_CLAUDE_SHA256:-}" = "$CLAUDE_SHA" ]');
    expect(p).not.toContain("BASE_SHA");
    expect(block("CHK")).toContain("cannot read the mandatory settings");
    expect(p).not.toContain('exec sudo systemd-run --pty --wait --collect --quiet --unit="$UNIT-login"');
    expect(block("CHK")).toContain("$ETC/claude.sha256");
    expect(unit).toContain("Environment=DISABLE_AUTOUPDATER=1");
    const guard = block("GRD");
    expect(guard).toContain("nft list chain inet $TABLE out");
    expect(guard).not.toContain("nft list table inet");
    // The timeout path needs the same backend endpoint reachable from outside the cgroup.
    expect(block("CHK")).toMatch(/systemd-run --scope[\s\S]*dev\/tcp\/127\.0\.0\.1\/\$BACKEND_PORT/);
    expect(p).toContain('sudo "$ETC/check-egress.sh" login');
  });

  it("executes only the root-owned binary copy and re-checks isolation on every start", () => {
    expect(unit).toContain("new-session -d -s rc $ETC/claude remote-control");
    expect(p).toContain('"$ETC/claude" auth login');
    expect(p).not.toMatch(/\$HOME_DIR\/\.local\/bin\/claude"? (remote-control|auth)/);
    const chk = block("CHK");
    expect(chk).toContain("sha256sum $ETC/claude");
    expect(chk).toContain("id -nG $ACCT");
    expect(chk).toContain("getfacl -cp /run/tailscale");
    expect(chk).toContain("memory.swap.max");
    expect(p).toContain('ExecStartPre=-$(command -v setfacl) -m u:$ACCT:--- /run/tailscale');
    expect(block("GRD")).toContain("lost the ACL denying $ACCT");
  });

  it("records workspace trust without an agent session outside the unit", () => {
    expect(p).toContain('entry["hasTrustDialogAccepted"] = True');
    const doc = readFileSync("docs/m5-onbox-remote-control.md", "utf8");
    expect(doc).not.toMatch(/answer "trust this folder" once/);
    expect(doc).toContain("project-rc.sh console sagascript");
  });

  it("caps memory, swap and CPU and makes the unit the first OOM victim", () => {
    for (const k of ["MemoryMax=$MEM_MAX", "MemoryHigh=$MEM_HIGH", "MemorySwapMax=0", "CPUQuota=$CPU_QUOTA",
      "CPUWeight=idle", "Nice=19", "OOMScoreAdjust=1000", "PrivateTmp=yes", "TemporaryFileSystem=/dev/shm:size=$SHM"]) {
      expect(unit).toContain(k);
    }
    expect(readFileSync("deploy/systemd/llama-swap-memory.conf", "utf8")).toContain("OOMScoreAdjust=900");
  });

  it("reserves host memory at start and SIGKILLs the whole unit when memory runs short", () => {
    expect(block("CHK")).toMatch(/MemAvailable[\s\S]*-ge "\\\$need"/);
    const guard = block("GRD");
    expect(guard).toContain('echo 1 > "\\$cg/cgroup.kill"');
    expect(guard).toContain("/usr/sbin/nft list chain inet $TABLE out");
    expect(guard).toContain("< /proc/meminfo");
    // The memory loop never waits on the process/table scans, which run in their own loop.
    expect(guard).toContain("scan_loop &");
    expect(guard.indexOf("scan_loop &")).toBeLessThan(guard.lastIndexOf("< /proc/meminfo"));
    expect(guard).toContain('kill -0 "\\$scan"');
    expect(p).toContain("OOMScoreAdjust=-1000");
    expect(unit).toContain("BindsTo=$GUARD.service");
  });

  it("closes interactive logins for the project account", () => {
    expect(p).toContain('sudo usermod -L -s /usr/sbin/nologin "$ACCT"');
    expect(p).toContain("DenyUsers %s");
    expect(p).toContain("user-$UID_N.slice.d");
    expect(p).toContain(".ssh/authorized_keys");
    expect(unit).toContain("NoNewPrivileges=yes");
    expect(unit).not.toContain("ProcSubset=pid");
  });

  it("requires m5-job can-submit to confirm project, command, and exe before lowering caps (INFER-622)", () => {
    const start = p.indexOf("queue_route() {");
    const fn = p.slice(start, p.indexOf("\n}\n", start) + 3);
    const stubs = [
      'systemctl() { return 0; }',
      'sudo() { if [ "$1" = -u ]; then shift 2; if [ "$1" = /usr/local/bin/m5-job ]; then printf "%s" "$MOCK_OUT"; return "$MOCK_RC"; fi; fi; case "$1" in stat) echo 0;; *) return 0;; esac; }',
    ].join("\n");
    const run = (out: string, rc = 0) => {
      try {
        execFileSync("bash", ["-c", `${stubs}\n${fn}\nqueue_route dronelab claude-dronelab eval /x`], {
          env: { PATH: process.env.PATH, MOCK_OUT: out, MOCK_RC: String(rc) },
          stdio: "ignore",
        });
        return true;
      } catch {
        return false;
      }
    };
    expect(run(JSON.stringify({ ok: true, project: "dronelab", command: "eval", exe: "/x" }))).toBe(true);
    expect(run(JSON.stringify({ ok: false, error: "workdir_not_trusted" }), 1)).toBe(false);
    expect(run(JSON.stringify({ ok: false, error: "unknown_op" }), 1)).toBe(false);
    expect(run(JSON.stringify({ ok: true, project: "dronelab", command: "eval", exe: "/other" }))).toBe(false);
    expect(run(JSON.stringify({ ok: true, project: "other", command: "eval", exe: "/x" }))).toBe(false);
    expect(run("not-json")).toBe(false);
  });

  it("gives interactive units 6G and lets the guard spare the project's own queued jobs (INFER-604)", () => {
    for (const name of ["dronelab", "mariefred"]) {
      const line = p.slice(p.indexOf(`  ${name})`)).split("\n").find((l) => l.trimStart().startsWith("MEM_HIGH="))!;
      expect(line).toContain("MEM_HIGH=5G MEM_MAX=6G");
      expect(line).toContain("SHM=1G");
      expect(line).toContain("FLOOR=8G");
    }
    // Without a working queue route (m5-jobd, policy entry, installed command) dronelab keeps 32G.
    expect(p).toContain('! queue_route dronelab claude-dronelab eval /usr/local/lib/m5-jobs/bin/dronelab-eval');
    // The route check runs only after the unit and its guard are stopped.
    expect(p.indexOf('! queue_route dronelab')).toBeGreaterThan(p.indexOf('disable_all || { echo "ABORT: could not stop $UNIT"; exit 1; }\nsudo rm -f "$APPLIED"'));
    expect(p).toContain("MEM_HIGH=30G MEM_MAX=32G SHM=4G FLOOR=16G");
    // Without a working queue route mariefred keeps 24G (INFER-664).
    expect(p).toContain('! queue_route mariefred claude-mariefred pilot /usr/local/lib/m5-jobs/bin/mariefred-pilot');
    expect(p.indexOf('! queue_route mariefred')).toBeGreaterThan(p.indexOf('disable_all || { echo "ABORT: could not stop $UNIT"; exit 1; }\nsudo rm -f "$APPLIED"'));
    expect(p).toContain("MEM_HIGH=22G MEM_MAX=24G SHM=2G FLOOR=16G");
    // Run the guard's own process-scan pattern against cgroup lines.
    const guard = block("GRD");
    const m = /job = re\.compile\((r"[^\n]*\n\s*\+ r"[^)]*)\)/.exec(guard);
    expect(m).not.toBeNull();
    const expr = m![1]!.replace(/\n\s*/g, " ");
    const py = `import re, sys\nproject = "dronelab"\njob = re.compile(${expr})\nfor l in sys.stdin.read().split("\\n"):\n    print("1" if job.fullmatch(l) else "0")`;
    const lines = [
      "0::/m5jobs.slice/m5jobs-dronelab.slice/m5job-dronelab-0193b1c2-7d3e-7abc-8def-0123456789ab.service",
      "0::/m5jobs.slice/m5jobs-sagascript.slice/m5job-sagascript-0193b1c2-7d3e-7abc-8def-0123456789ab.service",
      "0::/m5jobs.slice/m5jobs-dronelab.slice/m5job-dronelab-0193b1c2-7d3e-7abc-8def-0123456789ab.service/x",
      "0::/user.slice/user-1000.slice/m5job-dronelab-0193b1c2-7d3e-7abc-8def-0123456789ab.service",
      "0::/m5jobs.slice/m5jobs-dronelab.slice/m5job-dronelab-../../evil.service",
    ];
    const out = execFileSync("python3", ["-I", "-c", py], { input: lines.join("\n"), encoding: "utf8" }).trim().split("\n");
    expect(out).toEqual(["1", "0", "0", "0", "0"]);
    expect(guard).toContain("$UID_N $NAME \"0::/system.slice/$UNIT.service\"");
  });

  it("guards from the host network namespace and fails closed on scan errors", () => {
    expect(block("GUNIT")).not.toContain("PrivateNetwork");
    const guard = block("GRD");
    expect(guard).toContain('kill_unit "process scan failed"');
    expect(guard).toContain("os.pidfd_open(int(name))");
    expect(guard).toContain("signal.pidfd_send_signal(fd, signal.SIGKILL)");
    expect(guard.indexOf("os.pidfd_open")).toBeLessThan(guard.indexOf("/proc/{name}/cgroup"));
  });

  it("remove refuses claude-op and projects it did not install", () => {
    expect(p).toContain('[ "$NAME" != op ]');
    expect(p.indexOf('sudo test -d "$ETC" || { echo "ABORT: no installed project')).toBeLessThan(p.indexOf("usermod -L"));
  });

  it("closes cron and linger and never widens at", () => {
    expect(p).toContain('echo "$ACCT" | sudo tee -a /etc/cron.deny');
    expect(p).toContain('action.id == "org.freedesktop.login1.set-self-linger"');
    expect(p).toMatch(/elif sudo test -e \/etc\/at\.deny; then/);
  });

  it("stays stopped and disabled on any abort until verification passes", () => {
    const trapSet = p.indexOf("trap 'echo \"aborting");
    const firstChange = p.indexOf("sudo tee -a /etc/cron.deny");
    const verify = p.indexOf('echo "ABORT: verification failed');
    const enable = p.lastIndexOf('sudo systemctl enable "$UNIT"');
    const trapClear = p.indexOf("trap - EXIT");
    expect(trapClear).toBeGreaterThan(p.indexOf('ABORT: $UNIT stopped after verification'));
    expect(trapSet).toBeGreaterThan(0);
    expect(trapSet).toBeLessThan(firstChange);
    expect(enable).toBeGreaterThan(verify);
    expect(trapClear).toBeGreaterThan(enable);
  });

  it("leaves harden.sh and the base unit unchanged", () => {
    expect(src).toContain("if sudo grep -q 'system.slice/claude-rc.service'");
  });
});

// INFER-621: a project may get a reviewed permission allowlist, scoped to its own unit only.
describe("claude-op project allowlist (INFER-621)", () => {
  const p = readFileSync("deploy/claude-op/project-rc.sh", "utf8");
  const policy = p.slice(p.indexOf("<<'POLICY'\n"), p.indexOf("\nPOLICY\n"));
  const vStart = policy.indexOf("breaks the INFER-621 contract\"\n");
  const validator = policy.slice(policy.indexOf("\n", vStart) + 1, policy.indexOf("\nPY\n", vStart));
  const dir = mkdtempSync(join(tmpdir(), "infer-621-"));
  const validate = (settings: unknown): boolean => {
    const file = join(dir, "50-project.json");
    writeFileSync(file, JSON.stringify(settings));
    try {
      execFileSync("python3", ["-I", "-c", validator, file], { stdio: "pipe" });
      return true;
    } catch {
      return false;
    }
  };
  const dronelab = JSON.parse(readFileSync("deploy/claude-op/projects/dronelab.json", "utf8"));

  it("accepts the reviewed drone-lab allowlist", () => {
    expect(validator).toContain("import json, re, sys");
    expect(validate(dronelab)).toBe(true);
  });

  it("accepts the reviewed sagascript allowlist (INFER-590) and keeps its push rules equal to drone-lab's", () => {
    const sagascript = JSON.parse(readFileSync("deploy/claude-op/projects/sagascript.json", "utf8"));
    expect(validate(sagascript)).toBe(true);
    const s = sagascript.permissions as Record<string, string[]>;
    const d = dronelab.permissions as Record<string, string[]>;
    expect(s.ask).toEqual(d.ask);
    expect(s.deny).toEqual(expect.arrayContaining(d.deny));
    expect(s.deny).toEqual(expect.arrayContaining(["Edit(~/.cargo/config*)", "Edit(~/.cargo/env)"]));
    expect(s.allow.filter((r) => r.startsWith("Edit("))).toEqual(["Edit(~/work/**)"]);
    expect(s.allow.filter((r) => r.startsWith("Read("))).toEqual(["Read(~/**)", "Read(//tmp/**)"]);
    expect(s.allow).toEqual(expect.arrayContaining(["Bash(cargo *)", "Bash(/usr/bin/time *)"]));
    // No network clients, model servers or job-queue route beyond what the unit's sandbox needs.
    expect(s.allow.some((r) => /^Bash\((curl|wget|ss|hf|huggingface-cli|m5-job|\/usr\/local\/bin\/m5-job)\b/.test(r))).toBe(false);
    expect(s.allow.some((r) => r.includes("llama"))).toBe(false);
  });

  it("accepts the reviewed mariefred allowlist (INFER-664) and keeps its push rules equal to drone-lab's", () => {
    const mariefred = JSON.parse(readFileSync("deploy/claude-op/projects/mariefred.json", "utf8"));
    expect(validate(mariefred)).toBe(true);
    const m = mariefred.permissions as Record<string, string[]>;
    const d = dronelab.permissions as Record<string, string[]>;
    expect(m.ask).toEqual(d.ask);
    expect(m.deny).toEqual(expect.arrayContaining(d.deny));
    expect(m.deny).toEqual(expect.arrayContaining([
      "Bash(tix -f*)", "Bash(tix --f)", "Bash(tix --f *)", "Bash(tix --f=*)",
      "Bash(tix --p)", "Bash(tix --p *)", "Bash(tix --p=*)",
      "Bash(tix * -f*)", "Bash(tix * --f)", "Bash(tix * --f *)", "Bash(tix * --f=*)",
      "Bash(tix * -p * -p*)", "Bash(tix * --p)", "Bash(tix * --p *)", "Bash(tix * --p=*)",
      "Read(//run/credentials/**)", "Bash(cat /run/credentials*)",
    ]));
    // Must not accidentally block flags like --priority or --from (INFER-664 review follow-up).
    expect(m.deny).not.toContain("Bash(tix *--f*)");
    expect(m.deny).not.toContain("Bash(tix * -p *-p*)");
    expect(m.deny).not.toContain("Bash(tix * --file*)");
    expect(m.deny).not.toContain("Bash(tix * --project*)");
    // Evaluate Bash(*) glob rules against real tix strict parseArgs flags (-f/--f, -p/--p).
    const globToRegex = (rule: string): RegExp => {
      const inner = rule.slice("Bash(".length, -1);
      const escaped = inner.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
      return new RegExp(`^${escaped}$`);
    };
    const tixAllow = m.allow.filter((r) => r.startsWith("Bash(tix ")).map(globToRegex);
    const tixDeny = m.deny.filter((r) => r.startsWith("Bash(tix ")).map(globToRegex);
    const verdict = (cmd: string): "allowed" | "denied" | "prompt" => {
      if (tixDeny.some((re) => re.test(cmd))) return "denied";
      if (tixAllow.some((re) => re.test(cmd))) return "allowed";
      return "prompt";
    };
    for (const [cmd, expected] of [
      ["tix comment LIDAR-1 --f x", "denied"],
      ["tix comment LIDAR-1 --f=x", "denied"],
      ["tix comment LIDAR-1 --f", "denied"],
      ["tix comment LIDAR-1 -fx", "denied"],
      ["tix -f x comment LIDAR-1", "denied"],
      ["tix --f x comment LIDAR-1", "denied"],
      ["tix --f=x comment LIDAR-1", "denied"],
      ["tix new -p LIDAR --p INFER -t t", "denied"],
      ["tix new -p LIDAR --p=INFER -t t", "denied"],
      ["tix new -p LIDAR --p", "denied"],
      ["tix new -p LIDAR -t t -pINFER", "denied"],
      ["tix --p INFER new -t t", "denied"],
      ["tix --p=INFER new -t t", "denied"],
      ["tix new -p LIDAR -t t --priority high --from mariefred", "allowed"],
      ["tix comment LIDAR-1 -b hello", "allowed"],
    ] as const) {
      expect(verdict(cmd), cmd).toBe(expected);
    }
    expect(m.allow.filter((r) => r.startsWith("Edit("))).toEqual(["Edit(~/work/**)"]);
    expect(m.allow.filter((r) => r.startsWith("Read("))).toEqual(["Read(~/**)", "Read(//tmp/**)"]);
    expect(m.allow).toEqual(expect.arrayContaining([
      "Bash(m5-job *)", "Bash(/usr/local/bin/m5-job *)", "Bash(ruff *)",
      "Bash(gdalinfo *)", "Bash(gdalwarp *)", "Bash(gdal_translate *)", "Bash(ogrinfo *)", "Bash(pdal *)",
      "Bash(tix ls *)", "Bash(tix show *)", "Bash(tix comment LIDAR-*)", "Bash(tix edit LIDAR-*)", "Bash(tix new -p LIDAR *)",
    ]));
    // No network clients, model servers, or blanket tix.
    expect(m.allow.some((r) => /^Bash\((curl|wget|ss|hf|huggingface-cli|top)\b/.test(r))).toBe(false);
    expect(m.allow.some((r) => r.includes("llama"))).toBe(false);
    expect(m.allow).not.toContain("Bash(tix *)");
  });

  it("fails closed on mariefred's optional LoadCredential=geotorget (INFER-664)", () => {
    expect(p).toContain('CRED_SRC=$ETC/geotorget.cred');
    expect(p).toContain('sudo test -f "$CRED_SRC" && ! sudo test -L "$CRED_SRC"');
    expect(p).toContain('stat -c \'%u %g %a\' "$CRED_SRC")" = "0 0 400"');
    expect(p).toContain("LoadCredential=geotorget:$CRED_SRC");
    expect(p).toContain("Environment=MARIEFRED_GEOTORGET_CRED_FILE=%d/geotorget");
    expect(p).toContain("${CRED_UNIT_LINES}ProtectProc=invisible");
    expect(p).toContain("${CRED_CHECK_LINES}if [ -e /run/tailscale ]; then");
    expect(p).not.toContain("systemctl show -p LoadCredential");
    expect(p).toContain('if unit_txt=$(systemctl cat "$UNIT"); then');
    expect(p).toContain('grep -Fxq "LoadCredential=geotorget:$CRED_SRC" <<<"$unit_txt"');
    expect(p).toContain('grep -Fxq "Environment=MARIEFRED_GEOTORGET_CRED_FILE=%d/geotorget" <<<"$unit_txt"');
    expect(p).not.toContain('test -r "/run/credentials/$UNIT.service/geotorget"');
    expect(p).toContain("os.open(sys.argv[1], os.O_RDONLY | os.O_NOFOLLOW)");
    expect(p).toContain("stat.S_ISREG(st.st_mode) and st.st_size > 0");
    expect(p).toContain('if proc_env=$(sudo cat "/proc/$tmux_pid/environ" | tr \'\\0\' \'\\n\'); then');
    expect(p).toContain('grep -Fxq "MARIEFRED_GEOTORGET_CRED_FILE=/run/credentials/$UNIT.service/geotorget" <<<"$proc_env"');

    // Render and execute the credential block against fake files/stat and verify non-mariefred is empty.
    const blkStart = p.indexOf('CRED_UNIT_LINES=""');
    const blkEnd = p.indexOf('\nsudo tee "$ETC/check-egress.sh"', blkStart);
    expect(blkStart).toBeGreaterThan(0);
    expect(blkEnd).toBeGreaterThan(blkStart);
    const blk = p.slice(blkStart, blkEnd);
    const testDir = mkdtempSync(join(tmpdir(), "infer-664-cred-"));
    try {
      const regFile = join(testDir, "geotorget.cred");
      const subDir = join(testDir, "dir.cred");
      const symLink = join(testDir, "link.cred");
      writeFileSync(regFile, "dummy");
      mkdirSync(subDir);
      symlinkSync(regFile, symLink);

      // Other projects get empty CRED_* lines.
      const otherOut = execFileSync("bash", ["-c", `set -euo pipefail\nNAME=dronelab ETC="${testDir}"\n${blk}\nprintf '%s|%s' "$CRED_UNIT_LINES" "$CRED_CHECK_LINES"`], { encoding: "utf8" });
      expect(otherOut).toBe("|");

      // Render CRED_CHECK_LINES for mariefred with a passing stub, then run it under /bin/sh with real files + stubbed stat.
      const renderScript = `set -euo pipefail\nNAME=mariefred ETC="${testDir}"\nsudo() { if [ "$1" = test ]; then shift; [ "$1" = -L ] && return 1; return 0; fi; if [ "$1" = stat ]; then echo "0 0 400"; return 0; fi; }\n{\n${blk}\n} >/dev/null\nprintf '%s' "$CRED_CHECK_LINES"`;
      const checkLine = execFileSync("bash", ["-c", renderScript], { encoding: "utf8" });
      const runCheck = (target: string, statOut: string): boolean => {
        const line = checkLine.replaceAll(regFile, target);
        const wrapper = `set -eu\nstat() { echo "${statOut}"; }\n${line}`;
        try {
          execFileSync("sh", ["-c", wrapper], { stdio: "pipe" });
          return true;
        } catch {
          return false;
        }
      };
      expect(runCheck(regFile, "0 0 400")).toBe(true);
      expect(runCheck(regFile, "0 0 440")).toBe(false);
      expect(runCheck(regFile, "1000 1000 400")).toBe(false);
      expect(runCheck(symLink, "0 0 400")).toBe(false);
      expect(runCheck(subDir, "0 0 400")).toBe(false);
    } finally {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it("validates the mariefred-pilot m5-jobs wrapper (INFER-664)", () => {
    const wrapperPath = "deploy/m5-jobs/bin/mariefred-pilot";
    execFileSync("bash", ["-n", wrapperPath]);
    const raw = readFileSync(wrapperPath, "utf8");
    const testDir = mkdtempSync(join(tmpdir(), "infer-664-pilot-"));
    try {
      const workRoot = execFileSync("python3", ["-I", "-c", "import os,sys; print(os.path.realpath(sys.argv[1]))", testDir], { encoding: "utf8" }).trim();
      const rendered = join(workRoot, "mariefred-pilot-test");
      writeFileSync(rendered, raw.replace("WORK_ROOT=/var/lib/m5-jobs/work/mariefred", `WORK_ROOT=${workRoot}`), { mode: 0o755 });
      const repoDir = join(workRoot, "repo");
      const venvBin = join(repoDir, ".venv", "bin");
      mkdirSync(venvBin, { recursive: true });
      const fakePyScript = `#!/usr/bin/env bash\nprintf 'CWD=%s\\nHOME=%s\\nTMPDIR=%s\\nMPL=%s\\nLC_ALL=%s\\nGDAL=%s\\nOMP=%s\\nARGS=%s\\n' "$(pwd -P)" "$HOME" "$TMPDIR" "$MPLCONFIGDIR" "$LC_ALL" "$GDAL_CACHEMAX" "$OMP_NUM_THREADS" "$*"\n`;
      const fakePy = join(venvBin, "python");
      writeFileSync(fakePy, fakePyScript, { mode: 0o755 });

      const runPilot = (args: string[], cwd = workRoot): { status: number; stdout: string; stderr: string } => {
        try {
          const stdout = execFileSync("bash", [rendered, ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
          return { status: 0, stdout, stderr: "" };
        } catch (err) {
          const e = err as { status?: number; stdout?: string; stderr?: string };
          return { status: e.status ?? -1, stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? "") };
        }
      };

      // Happy path: forwards argv, sets cwd=repo and bounded offline UTF-8 env with disk TMPDIR.
      const ok = runPilot(["-m", "mariefred_lidar.pilot", "--tile", "10km"]);
      expect(ok.status).toBe(0);
      expect(ok.stdout).toContain(`CWD=${repoDir}`);
      expect(ok.stdout).toContain(`HOME=${workRoot}/.home`);
      expect(ok.stdout).toContain(`TMPDIR=${workRoot}/.tmp`);
      expect(ok.stdout).toContain(`MPL=${workRoot}/.tmp`);
      expect(ok.stdout).toContain("LC_ALL=C.UTF-8");
      expect(ok.stdout).toContain("GDAL=512");
      expect(ok.stdout).toContain("OMP=8");
      expect(ok.stdout).toContain("ARGS=-m mariefred_lidar.pilot --tile 10km");

      // Empty args rejected (exit 2).
      const emptyArgs = runPilot([]);
      expect(emptyArgs.status).toBe(2);
      expect(emptyArgs.stderr).toContain("usage: mariefred-pilot");

      // Wrong cwd rejected (exit 1).
      const wrongCwd = runPilot(["-V"], tmpdir());
      expect(wrongCwd.status).toBe(1);
      expect(wrongCwd.stderr).toContain("must run from");

      // Symlinked .home rejected (exit 1).
      rmSync(join(workRoot, ".home"), { recursive: true, force: true });
      symlinkSync(tmpdir(), join(workRoot, ".home"));
      const symHome = runPilot(["-V"]);
      expect(symHome.status).toBe(1);
      expect(symHome.stderr).toContain(".home must not be a symlink");
      rmSync(join(workRoot, ".home"), { force: true });

      // Broken bin/python symlink (e.g. uv Python hidden by ProtectHome=tmpfs) rejected with specific message.
      rmSync(fakePy, { force: true });
      symlinkSync("/nonexistent/uv/python3.12", fakePy);
      const brokenSym = runPilot(["-V"]);
      expect(brokenSym.status).toBe(1);
      expect(brokenSym.stderr).toContain("not visible in the job sandbox");

      // Escaping .venv directory rejected (exit 1).
      const outsideVenv = mkdtempSync(join(tmpdir(), "infer-664-outside-venv-"));
      try {
        mkdirSync(join(outsideVenv, "bin"), { recursive: true });
        writeFileSync(join(outsideVenv, "bin", "python"), fakePyScript, { mode: 0o755 });
        rmSync(join(repoDir, ".venv"), { recursive: true, force: true });
        symlinkSync(outsideVenv, join(repoDir, ".venv"));
        const escaping = runPilot(["-V"]);
        expect(escaping.status).toBe(1);
        expect(escaping.stderr).toContain("escapes");
      } finally {
        rmSync(outsideVenv, { recursive: true, force: true });
      }

      // Symlinked repo rejected even when the target contains a valid venv (exit 1).
      const realRepo = join(workRoot, "real-repo");
      const realVenvBin = join(realRepo, ".venv", "bin");
      mkdirSync(realVenvBin, { recursive: true });
      writeFileSync(join(realVenvBin, "python"), fakePyScript, { mode: 0o755 });
      rmSync(repoDir, { recursive: true, force: true });
      symlinkSync(realRepo, repoDir);
      const symRepo = runPilot(["-V"]);
      expect(symRepo.status).toBe(1);
      expect(symRepo.stderr).toContain("must not be a symlink");
      rmSync(repoDir, { force: true });

      // Fallback to $WORK_ROOT/.venv when repo/ does not exist.
      const fallbackBin = join(workRoot, ".venv", "bin");
      mkdirSync(fallbackBin, { recursive: true });
      writeFileSync(join(fallbackBin, "python"), fakePyScript, { mode: 0o755 });
      const fallback = runPilot(["-m", "mariefred_lidar.pilot"]);
      expect(fallback.status).toBe(0);
      expect(fallback.stdout).toContain(`CWD=${workRoot}`);

      // No venv anywhere rejected (exit 1).
      rmSync(join(workRoot, ".venv"), { recursive: true, force: true });
      const noVenv = runPilot(["-V"]);
      expect(noVenv.status).toBe(1);
      expect(noVenv.stderr).toContain("no executable .venv/bin/python");
    } finally {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it("refuses blanket, protected-path and mode-changing drop-ins", () => {
    for (const bad of [
      { permissions: { allow: ["Bash(*)"] } },
      { permissions: { allow: ["Bash"] } },
      { permissions: { allow: ["Read(//etc/gille-inference/**)"] } },
      { permissions: { allow: ["Edit(~/../magnus/x)"] } },
      { permissions: { allow: ["Bash(sudo *)"] } },
      { permissions: { allow: ["Bash(curl http://127.0.0.1:8091/*)"] } },
      { permissions: { allow: ["mcp__x__y"] } },
      { permissions: { defaultMode: "acceptEdits", allow: ["Bash(ls *)"] } },
      { permissions: { allow: ["Bash(ls *)"] }, disableAutoMode: "enable" },
      { permissions: { allow: ["Bash(ls *)"] }, allowManagedPermissionRulesOnly: false },
      { permissions: {} },
    ]) {
      expect(validate(bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it("keeps main, force pushes and the account's own config out of the allowlist", () => {
    const { allow, ask, deny } = dronelab.permissions as Record<string, string[]>;
    expect(deny).toEqual(expect.arrayContaining([
      "Bash(git push * main)", "Bash(git push *:main)", "Bash(git push *refs/heads/main*)", "Edit(~/.ssh/**)",
      // Global-option forms (git -C dir push ...): 12-18 acceptance showed they bypass "git push *".
      "Bash(git * push * main)", "Bash(git * push *:main)", "Bash(git * push *refs/heads/main*)",
    ]));
    expect(ask).toEqual(expect.arrayContaining(["Bash(git push)", "Bash(git push *--force*)", "Bash(git * push *)"]));
    expect(allow).toContain("Edit(~/work/**)");
    expect(allow.filter((r) => r.startsWith("Edit("))).toEqual(["Edit(~/work/**)"]);
    expect(allow.some((r) => r.startsWith("Bash(curl") && r !== "Bash(curl --unix-socket *)")).toBe(false);
  });

  it("mounts the allowlist into its own unit only and verifies it on every start and after install", () => {
    expect(p).toContain("BindReadOnlyPaths=$DROPIN_DIR:/etc/claude-code/managed-settings.d");
    expect(p).toContain("${PERMS_BIND}# cgroup BPF filter");
    expect(policy).toContain('fail "project allowlist differs from the digest add installed"');
    expect(policy).toContain('fail "$pd exists without a recorded digest"');
    expect(p).toContain('sudo nsenter -t "$tmux_pid" -m --');
    expect(p).toContain('MISMATCH: host managed-settings.d is not empty');
    // The host-wide policy check still refuses any host drop-in and any managed allow rule.
    expect(policy).toContain('not p.get("allow") and not p.get("ask")');
    expect(policy).toContain('fail "$d has drop-ins or is not a plain directory"');
    // "+" ExecStartPre still runs in the unit's mount namespace on systemd 259 (12-18 add failure).
    expect(p).toContain("ExecStartPre=+$ETC/check-egress.sh unit");
  });

  it("accepts the unit's own bind mount over managed-settings.d and no other drop-in", () => {
    // Regression (2026-12-18): systemd 259 runs "+" ExecStartPre inside the unit's mount
    // namespace, so check-policy.sh saw the bind-mounted allowlist and refused every start.
    const start = policy.indexOf("d=/etc/claude-code/managed-settings.d\n");
    const end = policy.indexOf("  test \"$(stat -c '%u %g' \"$d\")\"", start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const root = mkdtempSync(join(tmpdir(), "infer-621-view-"));
    const pe = join(root, "projects", "x");
    const pd = join(pe, "managed-settings.d");
    mkdirSync(pd, { recursive: true });
    const script = join(root, "frag.sh");
    // PID 1's mount namespace is stood in for by a symlink, so both views can be exercised.
    const hostNs = join(root, "pid1-ns");
    const frag = policy.slice(start, end)
      .replace("d=/etc/claude-code/managed-settings.d", "d=$D")
      .replace("readlink /proc/1/ns/mnt", `readlink "${hostNs}"`);
    expect(frag).toContain(hostNs);
    writeFileSync(script, `set -eu\nfail() { echo "policy check: $*" >&2; exit 1; }\n${frag}fi\n`);
    const ownNs = readlinkSync("/proc/self/ns/mnt");
    const run = (d: string, view: "unit" | "host" = "unit"): boolean => {
      rmSync(hostNs, { force: true });
      symlinkSync(view === "host" ? ownNs : "mnt:[1]", hostNs);
      try {
        execFileSync("sh", ["-c", `. "${script}"`, join(pe, "check-policy.sh")], { env: { ...process.env, D: d }, stdio: "pipe" });
        return true;
      } catch {
        return false;
      }
    };
    const host = join(root, "host.d");
    mkdirSync(host);
    expect(run(host)).toBe(true); // empty host directory
    expect(run(join(root, "absent"))).toBe(true);
    writeFileSync(join(pd, "50-project.json"), "{}");
    expect(run(pd)).toBe(false); // the unit's view, but no recorded digest
    writeFileSync(join(pe, "permissions.sha256"), "x");
    expect(run(pd)).toBe(true); // same device and inode as the installed allowlist
    expect(run(pd, "host")).toBe(false); // that mount in PID 1's namespace would be host-wide
    const unreadable = (): boolean => {
      rmSync(hostNs, { force: true }); // readlink fails: PID 1's namespace is unknown
      try {
        execFileSync("sh", ["-c", `. "${script}"`, join(pe, "check-policy.sh")], { env: { ...process.env, D: pd }, stdio: "pipe" });
        return true;
      } catch {
        return false;
      }
    };
    expect(unreadable()).toBe(false);
    symlinkSync(join(pd), join(root, "link.d"));
    expect(run(join(root, "link.d"))).toBe(false); // a symlink to the allowlist directory
    writeFileSync(join(host, "50-project.json"), "{}");
    expect(run(host)).toBe(false); // an identical copy on the host is still a host drop-in
    rmSync(root, { recursive: true, force: true });
  });

  it("fails closed on a bad copy and checks what the account itself can read", () => {
    expect(p).toContain('ABORT: installed allowlist differs from $HEAD_SHA:$PERMS_REL');
    expect(p).toContain('ABORT: cannot copy $PERMS_REL');
    expect(p).toContain("$ACCT cannot read its permission allowlist");
    expect(p).toContain("MISMATCH: $ACCT cannot read its allowlist inside $UNIT");
    expect(p).toContain("MISMATCH: the allowlist mount in $UNIT is not read-only");
    expect(p).toContain('for f in "$(dirname "$pe")" "$pe" "$pe/permissions.sha256"');
    expect(p).toContain("RestrictNamespaces=yes");
    expect(p).toContain("ExecStart=${START_CHECK}/usr/bin/tmux");
    expect(p).toContain(`START_CHECK="/bin/sh -c '$ETC/check-view.sh && exec \\"\\$\\$@\\"' check-view "`);
    expect(p).toContain('is not read-only in the unit');
  });

  it("installs only the committed revision and requires the owner's main-protection attestation", () => {
    expect(p).toContain('git -C "$REPO_TOP" show "$HEAD_SHA:$PERMS_REL"');
    expect(p).toContain('differs from $HEAD_SHA');
    expect(p).toContain('exists but is not committed at $HEAD_SHA');
    expect(p).toContain('[ "${ACCEPT_UNPROMPTED_PUSH:-}" = "$slug" ]');
    expect(p).toContain("remote get-url --push --all origin");
    expect(p).toContain("pushes to more than one repository");
    expect(p).not.toMatch(/push URL[^"]*\(\$push_url/);
    expect(p).toContain("has url.*.insteadOf rewrites");
    expect(p).toContain('if [ "$tmux_ok" = 1 ]; then');
    expect(dronelab.permissions.ask).toEqual(expect.arrayContaining(["Bash(git push -d *)", "Bash(git push * -d)"]));
    // Process listings that can print argv are not pre-approved; only "pgrep -f|-x -- <pattern>".
    const procAllow = (dronelab.permissions.allow as string[]).filter((r) => /^Bash\((ps|pgrep)\b/.test(r));
    expect(procAllow).toEqual(["Bash(pgrep -f -- *)", "Bash(pgrep -x -- *)"]);
    // The abort trap's root rm must not run before the symlink checks.
    expect(p.indexOf('"$ETC/push-accepted" "$ETC/check-view.sh"')).toBeLessThan(p.indexOf("trap 'echo \"aborting"));
    expect(p).toContain('ABORT: $f is a symlink');
    expect(p).toContain('pe=$(dirname "$0")');
    expect(dronelab.permissions.ask).toContain("Bash(git push *--prune*)");
    // An existing host directory is never re-moded before check-policy.sh judges it.
    expect(p).toContain("if ! sudo test -e /etc/claude-code/managed-settings.d && ! sudo test -L /etc/claude-code/managed-settings.d; then");
  });
});

// INFER-623: every script project-rc.sh writes must parse after the heredoc expands (an apostrophe
// inside the guard's embedded python once made guard.sh a syntax error, so the unit could not run),
// and a guard memory kill must leave a readable event and a revive marker.
describe("project-rc.sh generated scripts and revive (INFER-623)", () => {
  const SCRIPT_P = "deploy/claude-op/project-rc.sh";
  const p = readFileSync(SCRIPT_P, "utf8");
  const env = {
    ...process.env, ETC: "/E", STATE: "/s", UNIT: "claude-rc-x", NAME: "x", MEM_MAX: "6G", FLOOR: "8G",
    CONSOLE: "c", TABLE: "t", ACCT: "a", UID_N: "1", CPU_QUOTA: "1600%", BACKEND_PORT: "8091", FOLDER: "/f",
  };
  const render = (tag: string, writer: string): string => {
    const start = p.indexOf(`${writer} >/dev/null <<${tag}\n`);
    expect(start, `writer for ${tag}`).toBeGreaterThan(0);
    const end = p.indexOf(`\n${tag}\n`, start);
    const body = `cat <<${tag}\n` + p.slice(p.indexOf("\n", start) + 1, end) + `\n${tag}\n`;
    return execFileSync("bash", ["-c", body], { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  };
  const dir = mkdtempSync(join(tmpdir(), "infer-623-"));

  for (const [tag, writer] of [
    ["GRD", 'sudo tee "$ETC/guard.sh"'], ["CHK", 'sudo tee "$ETC/check-egress.sh"'],
    ["REV", 'sudo tee "$ETC/revive.sh"'], ["VIEW", 'sudo tee "$ETC/check-view.sh"'],
  ] as const) {
    it(`writes a ${tag} script that bash can parse`, () => {
      const file = join(dir, `${tag}.sh`);
      writeFileSync(file, render(tag, writer));
      execFileSync("bash", ["-n", file]);
    });
  }

  // printf %(...)T needs bash >= 4.2 (the M5 runs 5.x; macOS /bin/bash is 3.2).
  const bashOk = /^(4\.([2-9]|\d\d)|[5-9])/.test(
    execFileSync("bash", ["-c", "echo $BASH_VERSION"], { encoding: "utf8" }).trim());
  it.skipIf(!bashOk)("marks only memory kills for revive, lets security kills override, logs once", () => {
    const guard = render("GRD", 'sudo tee "$ETC/guard.sh"');
    const fn = guard.slice(guard.indexOf("kill_unit() {"), guard.indexOf("\n}\n", guard.indexOf("kill_unit() {")) + 3);
    const state = mkdtempSync(join(tmpdir(), "infer-623-state-"));
    const script = fn.replaceAll("/s/", `${state}/`).replace(/systemctl stop[^\n]*/, "true");
    const run = (calls: string) => execFileSync("bash", ["-c", `${script}\ncg=/nonexistent\n${calls}`],
      { env: { ...process.env, TZ: "UTC" }, stdio: "pipe" });
    run(`kill_unit "MemAvailable '1' KiB < 2 KiB" memory\nkill_unit "MemAvailable '2' KiB < 2 KiB" memory`);
    expect(readFileSync(join(state, "revive"), "utf8")).toBe("");
    // A security kill after (or during) a memory kill turns the marker into a stop.
    run(`kill_unit "egress missing"\nkill_unit "egress missing"\nkill_unit "MemAvailable '1' KiB < 2 KiB" memory`);
    expect(readFileSync(join(state, "revive"), "utf8").trim()).toBe("security");
    const log = readFileSync(join(state, "events.log"), "utf8").trim().split("\n");
    expect(log).toHaveLength(3);
    expect(log[0]).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ guard killed the unit: MemAvailable '1' KiB < 2 KiB; it restarts by itself once MemAvailable >= 6G \+ 8G/);
    expect(log[1]).toContain("egress missing; it stays stopped");
    expect(log[2]).toContain("MemAvailable '1' KiB"); // new guard run, logged again, marker stays "security"
    rmSync(state, { recursive: true });
  });

  it("revives only an enabled unit after a marked kill, under the project lock, and never during add", () => {
    const rev = render("REV", 'sudo tee "$ETC/revive.sh"');
    expect(rev).toContain("[ -e /s/revive ] && [ ! -s /s/revive ] || exit 0");
    expect(rev).toContain("flock -n 8 || exit 0");
    expect(rev).toContain("systemctl is-enabled --quiet claude-rc-x.service");
    expect(p).toContain('for u in "$REVIVE.timer" "$UNIT" "$GUARD"; do');
    expect(p).toContain('sudo systemctl enable --now "$REVIVE.timer"');
    expect(p).toContain("ALLOW_SESSION_INTERRUPT");
    expect(p).toContain('"$REVIVE.service" "$REVIVE.timer"; do');
  });

  it("counts open sessions without tripping set -e/pipefail, whatever process comes last", () => {
    const start = p.indexOf("  n=$( { sudo find");
    const line = p.slice(start, p.indexOf("\n  if [", start)).replace(/sudo find [^|]*\|\| true; \}/, "printf \"$PIDS\"; }")
      .replace('cat "/proc/$pid/comm" 2>/dev/null || true', 'echo "$pid"');
    for (const [pids, want] of [["claude\\nbash\\n", "1"], ["bash\\nclaude\\nclaude\\n", "2"], ["tmux\\n", "0"], ["", "0"]]) {
      const out = execFileSync("bash", ["-c", `set -euo pipefail\n${line}\necho "$n"`], { env: { ...process.env, PIDS: pids }, encoding: "utf8" });
      expect(out.trim(), pids).toBe(want);
    }
    expect(p).toContain("StateDirectory=$UNIT");
  });
});
