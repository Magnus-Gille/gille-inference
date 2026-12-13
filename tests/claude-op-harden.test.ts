import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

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
    expect(body).toContain('meta skuid "claude-op" oifname "lo" tcp dport != ${GATEWAY_PORT} reject');
    expect(body).not.toMatch(/\b(sudo|systemctl|mv|cmp|echo)\b/);
  });

  it("writes only the check into check-firewall.sh", () => {
    const body = heredoc("CHK");
    expect(body.startsWith("#!/bin/sh\nset -eu\n")).toBe(true);
    expect(body).not.toMatch(/\b(sudo|systemctl|chmod|mv)\b/);
  });

  it("keeps the unit's isolation and firewall gate", () => {
    const unit = heredoc("UNIT");
    expect(unit).toContain("User=claude-op");
    expect(unit).toContain("ExecStartPre=+/etc/claude-op/check-firewall.sh");
    expect(unit).toContain("ProtectProc=invisible");
    expect(unit).toContain("--settings /etc/claude-op/rc-settings.json");
    expect(unit).toContain("--permission-mode default");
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

  it("lets a project reach only its own loopback port range, never other local services", () => {
    const nft = block("NFT");
    expect(nft.indexOf("${reply}${dns}${lo}")).toBeLessThan(nft.indexOf("fib daddr type local reject"));
    expect(p).toContain('reply="    meta skuid $UID_N ip saddr 127.0.0.1 ip daddr 127.0.0.1 tcp sport $LO_PORTS ct direction reply accept"');
    expect(unit).toContain("SocketBindDeny=any");
    expect(unit).toContain("${LO_PORTS:+SocketBindAllow=ipv4:tcp:$LO_PORTS}");
    expect(p).toContain('lo="    meta skuid $UID_N ip daddr 127.0.0.1 tcp dport $LO_PORTS accept"');
    expect(p).toContain('ABORT: LO_PORTS covers protected port $port');
    expect(p).toContain('ABORT: another process listens in $LO_PORTS');
    expect(unit).toContain("PrivateDevices=yes");
    expect(p).toMatch(/sagascript\)[\s\S]*?LO_PORTS= ;;/);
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
    expect(guard).toContain("/usr/sbin/nft list table inet $TABLE");
    expect(guard).toContain("< /proc/meminfo");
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

  it("guards from the host network namespace and checks listener ownership", () => {
    expect(block("GUNIT")).not.toContain("PrivateNetwork");
    expect(block("GRD")).toContain('grep -v " uid:$UID_N "');
    expect(block("NFT")).toContain("${inchain}}");
    expect(p).toContain('iifname != \\"lo\\" tcp dport $LO_PORTS drop');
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
    expect(trapSet).toBeGreaterThan(0);
    expect(trapSet).toBeLessThan(firstChange);
    expect(enable).toBeGreaterThan(verify);
    expect(trapClear).toBeGreaterThan(enable);
  });

  it("leaves harden.sh and the base unit unchanged", () => {
    expect(src).toContain("if sudo grep -q 'system.slice/claude-rc.service'");
  });
});
