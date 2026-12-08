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
