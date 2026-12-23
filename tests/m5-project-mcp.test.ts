import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SCRIPT_PATH = "deploy/m5-project-mcp.sh";
const script = readFileSync(SCRIPT_PATH, "utf8");

function extractPythonBlock(varName: string): string {
  const start = script.indexOf(`read -r -d '' ${varName} <<'`);
  if (start < 0) throw new Error(`block ${varName} not found`);
  const bodyStart = script.indexOf("\n", start) + 1;
  const endMatch = script.slice(bodyStart).match(/\nPY[A-Z]+\n/);
  if (!endMatch || endMatch.index === undefined) throw new Error(`end of ${varName} not found`);
  return script.slice(bodyStart, bodyStart + endMatch.index + 1);
}

const pyValidateUrl = extractPythonBlock("PY_VALIDATE_URL");
const pyConfigOp = extractPythonBlock("PY_CONFIG_OP");

function validateUrl(url: string): boolean {
  const r = spawnSync("python3", ["-I", "-c", pyValidateUrl, url], { encoding: "utf8" });
  return r.status === 0;
}

describe("m5-project-mcp.sh (INFER-665)", () => {
  it("parses cleanly with bash -n and enforces security invariants", () => {
    execFileSync("bash", ["-n", SCRIPT_PATH]);
    expect(script).toContain('case $SCOPE in inference|ask) ;;');
    expect(script).not.toMatch(/--scope\s+(admin|agent)/);
    expect(script).not.toContain('sudo -u "$ACCT"');
    expect(script).not.toContain('sudo -n -u "$ACCT"');
    expect(script).not.toMatch(/echo\s+.*\$token/);
    expect(script).not.toMatch(/printf\s+.*token.*>>/);
    expect(script).toContain("unset out");
    expect(script).toContain("unset token");
    expect(script).toContain("O_NOFOLLOW".replace("O_NOFOLLOW", "S_ISLNK"));
    // Unused legacy helper should not sneak in; header-offset parser is used.
    expect(script).toContain("active_family_rows");
  });

  it("accepts valid public HTTPS /mcp URLs and rejects local/private/malformed URLs", () => {
    expect(validateUrl("https://inference.example.com/mcp")).toBe(true);
    expect(validateUrl("https://inference.example.com/mcp/")).toBe(true);

    for (const bad of [
      "",
      "http://inference.example.com/mcp",
      "https://localhost/mcp",
      "https://127.0.0.1/mcp",
      "https://100.64.0.1/mcp",
      "https://192.168.1.10/mcp",
      "https://mybox.local/mcp",
      "https://mybox.internal/mcp",
      "https://user:pass@inference.example.com/mcp",
      "https://inference.example.com/v1",
      "https://inference.example.com/mcp?x=1",
      "https://inference.example.com/mcp#frag",
      "https://inference.example.com/mcp bad",
      "https://barehost/mcp",
    ]) {
      expect(validateUrl(bad), bad).toBe(false);
    }
  });

  it("merges, inspects, and revokes agy mcp_config.json while preserving existing servers", () => {
    const home = mkdtempSync(join(tmpdir(), "mcp-agy-"));
    try {
      const cfgDir = join(home, ".gemini", "config");
      const cfgPath = join(cfgDir, "mcp_config.json");
      mkdirSync(cfgDir, { recursive: true });
      writeFileSync(cfgPath, JSON.stringify({ mcpServers: { other: { serverUrl: "https://other.example.com/mcp" } } }));

      const attach = spawnSync(
        "python3",
        ["-I", "-c", pyConfigOp, "attach", "agy", home, ".gemini/config/mcp_config.json", "1000", "1000", "https://inference.example.com/mcp"],
        { input: "hs_test_secret_token_123\n", encoding: "utf8" },
      );
      expect(attach.status).toBe(0);
      expect(statSync(cfgPath).mode & 0o777).toBe(0o600);
      const merged = JSON.parse(readFileSync(cfgPath, "utf8")) as { mcpServers: Record<string, unknown> };
      expect(merged.mcpServers.other).toEqual({ serverUrl: "https://other.example.com/mcp" });
      expect(merged.mcpServers.m5).toEqual({
        serverUrl: "https://inference.example.com/mcp",
        headers: { Authorization: "Bearer hs_test_secret_token_123" },
        timeoutSeconds: 600,
      });

      const status = spawnSync(
        "python3",
        ["-I", "-c", pyConfigOp, "status", "agy", home, ".gemini/config/mcp_config.json", "1000", "1000", ""],
        { encoding: "utf8" },
      );
      expect(status.status).toBe(0);
      expect(status.stdout).toContain("https://inference.example.com/mcp");
      expect(status.stdout).not.toContain("hs_test_secret_token_123");

      const revoke = spawnSync(
        "python3",
        ["-I", "-c", pyConfigOp, "revoke", "agy", home, ".gemini/config/mcp_config.json", "1000", "1000", ""],
        { encoding: "utf8" },
      );
      expect(revoke.status).toBe(0);
      const after = JSON.parse(readFileSync(cfgPath, "utf8")) as { mcpServers: Record<string, unknown> };
      expect(after.mcpServers.other).toBeDefined();
      expect(after.mcpServers.m5).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("merges and revokes claude .claude.json while preserving projects/trust keys", () => {
    const home = mkdtempSync(join(tmpdir(), "mcp-claude-"));
    try {
      const cfgPath = join(home, ".claude.json");
      writeFileSync(cfgPath, JSON.stringify({ projects: { "/home/claude-mariefred/work/mariefred": { hasTrustDialogAccepted: true } } }));

      const attach = spawnSync(
        "python3",
        ["-I", "-c", pyConfigOp, "attach", "claude", home, ".claude.json", "1000", "1000", "https://inference.example.com/mcp"],
        { input: "hs_claude_secret_456\n", encoding: "utf8" },
      );
      expect(attach.status).toBe(0);
      expect(statSync(cfgPath).mode & 0o777).toBe(0o600);
      const merged = JSON.parse(readFileSync(cfgPath, "utf8")) as {
        projects: Record<string, unknown>;
        mcpServers: Record<string, unknown>;
      };
      expect(merged.projects["/home/claude-mariefred/work/mariefred"]).toEqual({ hasTrustDialogAccepted: true });
      expect(merged.mcpServers.m5).toEqual({
        type: "http",
        url: "https://inference.example.com/mcp",
        headers: { Authorization: "Bearer hs_claude_secret_456" },
      });

      const revoke = spawnSync(
        "python3",
        ["-I", "-c", pyConfigOp, "revoke", "claude", home, ".claude.json", "1000", "1000", ""],
        { encoding: "utf8" },
      );
      expect(revoke.status).toBe(0);
      const after = JSON.parse(readFileSync(cfgPath, "utf8")) as {
        projects: Record<string, unknown>;
        mcpServers: Record<string, unknown>;
      };
      expect(after.projects["/home/claude-mariefred/work/mariefred"]).toBeDefined();
      expect(after.mcpServers.m5).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("refuses symlinks in parent directory or target file", () => {
    const base = mkdtempSync(join(tmpdir(), "mcp-sym-"));
    try {
      const realFile = join(base, "real.json");
      writeFileSync(realFile, "{}");
      chmodSync(realFile, 0o600);
      const home = join(base, "home");
      mkdirSync(home);
      symlinkSync(realFile, join(home, ".claude.json"));

      const r1 = spawnSync(
        "python3",
        ["-I", "-c", pyConfigOp, "attach", "claude", home, ".claude.json", "1000", "1000", "https://inference.example.com/mcp"],
        { input: "hs_sym_789\n", encoding: "utf8" },
      );
      expect(r1.status).toBe(1);
      expect(r1.stderr).toContain("non-symlink");

      const home2 = join(base, "home2");
      const realDir = join(base, "real-dir");
      mkdirSync(home2);
      mkdirSync(realDir);
      symlinkSync(realDir, join(home2, ".gemini"));
      const r2 = spawnSync(
        "python3",
        ["-I", "-c", pyConfigOp, "attach", "agy", home2, ".gemini/config/mcp_config.json", "1000", "1000", "https://inference.example.com/mcp"],
        { input: "hs_sym_789\n", encoding: "utf8" },
      );
      expect(r2.status).toBe(1);
      expect(r2.stderr).toContain("non-symlink");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
