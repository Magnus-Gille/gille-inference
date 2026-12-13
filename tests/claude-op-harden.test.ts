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

// INFER-591: extra folders served by their own capped unit with the same isolation.
describe("claude-op add-folder.sh", () => {
  const ADD = "deploy/claude-op/add-folder.sh";
  const add = readFileSync(ADD, "utf8");
  const block = (tag: string) => {
    const start = add.indexOf(`<<${tag}\n`);
    expect(start, `heredoc ${tag}`).toBeGreaterThan(0);
    return add.slice(start, add.indexOf(`\n${tag}\n`, start));
  };
  const unit = block("UNIT");

  it("parses as bash", () => {
    execFileSync("bash", ["-n", ADD]);
  });

  it("rejects names outside the allow-list before touching the host", () => {
    for (const name of ["../../etc", "other"]) {
      let out = "";
      try {
        execFileSync("bash", [ADD, "add", name], { encoding: "utf8", stdio: "pipe" });
      } catch (err) {
        out = String((err as { stdout?: string }).stdout ?? "");
      }
      expect(out).toContain("is not an approved extra folder");
    }
    expect(add.indexOf("not an approved extra folder")).toBeLessThan(add.indexOf("sudo -n true"));
  });

  it("keeps the base unit's isolation and firewall gate", () => {
    expect(unit).toContain("User=claude-op");
    expect(unit).toContain("ExecStartPre=+/etc/claude-op/check-firewall.sh");
    expect(unit).toContain("ExecStartPre=+${PRECHECK}");
    expect(unit).toContain("ProtectProc=invisible");
    expect(unit).toContain("--settings /etc/claude-op/rc-settings.json");
    expect(unit).toContain("--permission-mode default");
    expect(unit).toContain("--spawn worktree");
  });

  it("cannot reach the uncapped base tmux server", () => {
    expect(unit).toContain("PrivateTmp=yes");
    expect(unit).toMatch(/tmux -S \$\{SOCK\} new-session/);
    expect(unit).not.toMatch(/tmux -L /);
    expect(add).toContain("SOCK=/run/$UNIT/tmux.sock");
  });

  it("caps memory, swap, CPU and makes the unit the first OOM victim", () => {
    for (const k of ["MemoryMax=${MEM_MAX}", "MemoryHigh=${MEM_HIGH}", "MemorySwapMax=0",
      "CPUQuota=${CPU_QUOTA}", "CPUWeight=idle", "Nice=19", "OOMScoreAdjust=1000"]) {
      expect(unit).toContain(k);
    }
    // llama-swap is 900 (deploy/systemd/llama-swap-memory.conf): this unit must die first.
    expect(readFileSync("deploy/systemd/llama-swap-memory.conf", "utf8")).toContain("OOMScoreAdjust=900");
  });

  it("reserves host memory at start and stops the unit when it runs short", () => {
    expect(block("CHK")).toMatch(/MemAvailable[\s\S]*-ge \$\{NEED_KIB\}/);
    const guard = block("GRD");
    expect(guard).toMatch(/-lt \$\{FLOOR_KIB\}/);
    expect(guard).toContain("systemctl stop --no-block ${UNIT}.service");
    expect(unit).toContain("BindsTo=${GUARD}.service");
  });

  it("follows the base unit and never runs without it", () => {
    expect(unit).toContain("PartOf=claude-rc.service");
    expect(unit).toContain("Requisite=claude-rc.service");
  });

  it("closes cron, at and linger for claude-op", () => {
    expect(add).toContain('deny "$CRON_ALLOW" "$CRON_DENY"');
    expect(add).toContain('deny "$AT_ALLOW" "$AT_DENY"');
    expect(add).toContain('action.id == "org.freedesktop.login1.set-self-linger"');
    expect(add).toContain("POLKIT_RULE=/etc/polkit-1/rules.d/49-claude-op-no-linger.rules");
  });

  it("requires the verified base hardening and enables only after verification", () => {
    expect(add).toContain("/etc/claude-op/applied.sha256");
    const enable = add.lastIndexOf('sudo systemctl enable "$UNIT"');
    const verify = add.indexOf('echo "ABORT: verification failed');
    const trapSet = add.indexOf("trap 'echo \"aborting");
    const trapClear = add.indexOf("trap - EXIT");
    expect(verify).toBeGreaterThan(0);
    expect(enable).toBeGreaterThan(verify);
    expect(trapSet).toBeGreaterThan(0);
    expect(trapClear).toBeGreaterThan(enable);
  });

  it("is recognised as managed by harden.sh only after add-folder.sh verified it", () => {
    expect(src).toContain('[ "$cg" = /system.slice/claude-rc.service ]');
    expect(src).toContain("/etc/claude-op/extra-${BASH_REMATCH[1]}.sha256");
  });
});
