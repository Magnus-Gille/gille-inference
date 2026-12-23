import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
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
const pyInventory = extractPythonBlock("PY_INVENTORY");
const pyMatchStaged = extractPythonBlock("PY_MATCH_STAGED");
const pyConfigOp = extractPythonBlock("PY_CONFIG_OP");

function validateUrl(url: string): boolean {
  const r = spawnSync("python3", ["-I", "-c", pyValidateUrl, url], { encoding: "utf8" });
  return r.status === 0;
}

function queryInventory(report: unknown, want: string, mode: "status" | "active" | "any" | "all_active") {
  return spawnSync("python3", ["-I", "-c", pyInventory, want, mode], {
    input: JSON.stringify(report),
    encoding: "utf8",
  });
}

describe("m5-project-mcp.sh (INFER-665)", () => {
  it("parses cleanly with bash -n and enforces security invariants", () => {
    execFileSync("bash", ["-n", SCRIPT_PATH]);
    expect(script).toContain("TIER=guest");
    expect(script).toContain("case $TIER in guest|owner) ;;");
    expect(script).toContain("case $SCOPE in inference|ask) ;;");
    expect(script).toContain('--scope ask requires explicit --tier owner');
    expect(script).not.toMatch(/--scope\s+(admin|agent)/);
    expect(script).not.toMatch(/zero-outage/i);
    expect(script).not.toContain('sudo -u "$ACCT"');
    expect(script).not.toContain('sudo -n -u "$ACCT"');
    expect(script).not.toMatch(/echo\s+.*\$TOKEN/);
    expect(script).not.toMatch(/printf\s+.*TOKEN.*>>/);
    expect(script).toContain("unset out");
    expect(script).toContain("unset TOKEN");
    // Real dir_fd + O_NOFOLLOW + privilege drop defenses (no path-based chown/open/mkstemp).
    expect(script).toContain("os.O_DIRECTORY | os.O_NOFOLLOW");
    expect(script).toContain("os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW");
    expect(script).toContain("os.setgroups([])");
    expect(script).toContain("os.setegid(gid)");
    expect(script).toContain("os.seteuid(uid)");
    expect(script).toContain("os.fchmod(fd, 0o600)");
    expect(script).toContain("src_dir_fd=parent_fd, dst_dir_fd=parent_fd");
    expect(script).not.toContain("tempfile.mkstemp");
    // Structured JSON inventory + staged rotation with pre-commit fingerprint check + verified revoke.
    expect(script).toContain("gw_keys inventory --all --json");
    expect(script).toContain(`sh "$@"' sh "$@" </dev/null`);
    expect(script).toContain("stage_args=(stage --alias \"$ALIAS\")");
    expect(script).toContain("gw_keys preflight --plan");
    expect(script).toContain("verify_token");
    expect(script).toContain("gw_keys commit --plan");
    expect(script).toContain("gw_keys abort --plan");
    expect(script).toContain("trap cleanup_on_exit EXIT");
    expect(script).toContain("trap 'exit 130' INT");
    expect(script).toContain("trap 'exit 143' TERM HUP");
    expect(script).toContain("gw_keys rotate --alias \"$ALIAS\" --tier \"$TIER\" --scope \"$SCOPE\"");
    expect(script).toContain("sed -nE 's/^  (hs_[A-Za-z0-9_-]+)$/\\1/p'");
    expect(script).toContain('print(f"EXACT:{plan_id}")');
    expect(script).toContain('print(f"TRUNC:{plan_id}")');
    expect(script).toContain("len(want) < 17");
    expect(script).toContain("len(matches) == 1 and matches[0] in actives");
    expect(script).toContain("cannot be aborted after revocation");
    expect(script).toContain("continuing to revoke active keys");
    expect(script).toContain('*"✓ revoked"*');
    expect(script).not.toContain('startswith(want + "-")');
  });

  it("avoids cross-project collisions on truncated LOGICAL (17) and REPLACEMENT (19) columns", () => {
    const hdr = `${"PLAN".padEnd(21)} ${"LOGICAL".padEnd(18)} ${"REPLACEMENT".padEnd(20)} ${"STATUS".padEnd(10)} PREFLIGHT`;
    // Case 1: exact 17-char want=claude-abcdefghij vs staged plan for claude-abcdefghijk (displayed truncated to 17 chars).
    const t1 = [
      hdr,
      `${"rot_aaaaaaaaaaaaaaaa".padEnd(21)} ${"claude-abcdefghij".padEnd(18)} ${"claude-abcdefghijk-".padEnd(20)} ${"staged".padEnd(10)} pending`,
    ].join("\n");
    const r1 = spawnSync(
      "python3",
      ["-I", "-c", pyMatchStaged, "claude-abcdefghij", "claude-abcdefghij", "claude-abcdefghij\nclaude-abcdefghijk-r2"],
      { input: t1, encoding: "utf8" },
    );
    expect(r1.status).toBe(0);
    expect(r1.stdout.trim()).toBe("TRUNC:rot_aaaaaaaaaaaaaaaa");

    // Case 2: two 15-char claude- names sharing the first 19 chars of REPLACEMENT.
    const t2 = [
      hdr,
      `${"rot_bbbbbbbbbbbbbbbb".padEnd(21)} ${"claude-abcdefghij".padEnd(18)} ${"claude-abcdefghijkl".padEnd(20)} ${"staged".padEnd(10)} pending`,
    ].join("\n");
    const r2 = spawnSync(
      "python3",
      [
        "-I",
        "-c",
        pyMatchStaged,
        "claude-abcdefghijklmno",
        "claude-abcdefghijklmno-r1",
        "claude-abcdefghijklmno-r1\nclaude-abcdefghijklmnp-r1",
      ],
      { input: t2, encoding: "utf8" },
    );
    expect(r2.status).toBe(0);
    expect(r2.stdout.trim()).toBe("TRUNC:rot_bbbbbbbbbbbbbbbb");

    // Case 3: unique global replacement match owned by us returns EXACT.
    const r3 = spawnSync(
      "python3",
      [
        "-I",
        "-c",
        pyMatchStaged,
        "claude-abcdefghijklmno",
        "claude-abcdefghijklmno-r1",
        "claude-abcdefghijklmno-r1",
      ],
      { input: t2, encoding: "utf8" },
    );
    expect(r3.status).toBe(0);
    expect(r3.stdout.trim()).toBe("EXACT:rot_bbbbbbbbbbbbbbbb");
  });

  it("matches inventory JSON rows accurately without truncation or prefix collisions", () => {
    // Empty keystore must succeed cleanly with no output.
    const empty = queryInventory({ keys: [] }, "agy-mariefred", "active");
    expect(empty.status).toBe(0);
    expect(empty.stdout).toBe("");

    // Real 24-char ISO timestamps, long rotated aliases, and prefix-collision decoys.
    const report = {
      keys: [
        {
          alias: "claude-mariefred",
          logicalAlias: "claude-mariefred",
          tier: "owner",
          scope: "inference",
          status: "revoked",
          expiresAt: "2027-03-23T12:00:00.000Z",
        },
        {
          alias: "claude-mariefred-r1",
          logicalAlias: "claude-mariefred",
          tier: "owner",
          scope: "inference",
          status: "active",
          expiresAt: "2027-03-23T12:00:00.000Z",
        },
        {
          alias: "claude-mariefred-laptop",
          logicalAlias: "claude-mariefred-laptop",
          tier: "owner",
          scope: "inference",
          status: "active",
          expiresAt: "2027-03-23T12:00:00.000Z",
        },
        {
          alias: "agy-mariefred",
          logicalAlias: "agy-mariefred",
          tier: "owner",
          scope: "inference",
          status: "active",
          expiresAt: "2027-06-01T00:00:00.000Z",
        },
      ],
    };

    const claudeActive = queryInventory(report, "claude-mariefred", "active");
    expect(claudeActive.status).toBe(0);
    expect(claudeActive.stdout.trim().split("\n")).toEqual(["claude-mariefred-r1"]);

    const claudeAny = queryInventory(report, "claude-mariefred", "any");
    expect(claudeAny.stdout.trim().split("\n")).toEqual(["claude-mariefred", "claude-mariefred-r1"]);

    const agyStatus = queryInventory(report, "agy-mariefred", "status");
    expect(agyStatus.status).toBe(0);
    expect(agyStatus.stdout).toContain("status=active");
    expect(agyStatus.stdout).toContain("expires=2027-06-01T00:00:00.000Z");
    expect(agyStatus.stdout).not.toContain("laptop");

    const allActive = queryInventory(report, "agy-mariefred", "all_active");
    expect(allActive.status).toBe(0);
    expect(allActive.stdout.trim().split("\n")).toEqual([
      "claude-mariefred-r1",
      "claude-mariefred-laptop",
      "agy-mariefred",
    ]);
  });

  it("accepts valid public HTTPS /mcp URLs and rejects local/private/tailnet/malformed URLs", () => {
    expect(validateUrl("https://inference.example.com/mcp")).toBe(true);
    expect(validateUrl("https://inference.example.com/mcp/")).toBe(true);

    for (const bad of [
      "",
      "http://inference.example.com/mcp",
      "https://localhost/mcp",
      "https://foo.localhost/mcp",
      "https://127.0.0.1/mcp",
      "https://127.1/mcp",
      "https://0x7f.0.0.1/mcp",
      "https://100.64.0.10/mcp",
      "https://192.168.1.10/mcp",
      "https://mybox.local/mcp",
      "https://mybox.internal/mcp",
      "https://m5.tail1234.ts.net/mcp",
      "https://m5.beta.tailscale.net/mcp",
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

      const okVerify = spawnSync(
        "python3",
        ["-I", "-c", pyConfigOp, "verify_token", "agy", home, ".gemini/config/mcp_config.json", "1000", "1000", ""],
        { input: "hs_test_secret_token_123\n", encoding: "utf8" },
      );
      expect(okVerify.status).toBe(0);

      const badVerify = spawnSync(
        "python3",
        ["-I", "-c", pyConfigOp, "verify_token", "agy", home, ".gemini/config/mcp_config.json", "1000", "1000", ""],
        { input: "hs_wrong_token_999\n", encoding: "utf8" },
      );
      expect(badVerify.status).toBe(1);
      expect(badVerify.stderr).toContain("token changed");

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

  it("refuses symlinks, hardlinks, and invalid JSON in precheck and attach", () => {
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
      expect(r1.stderr).toContain("symlink");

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
      expect(r2.stderr).toContain("cannot safely open directory component");

      // Hardlink must be refused.
      const home3 = join(base, "home3");
      mkdirSync(home3);
      linkSync(realFile, join(home3, ".claude.json"));
      const r3 = spawnSync(
        "python3",
        ["-I", "-c", pyConfigOp, "precheck", "claude", home3, ".claude.json", "1000", "1000", ""],
        { encoding: "utf8" },
      );
      expect(r3.status).toBe(1);
      expect(r3.stderr).toContain("hardlinked");

      // Invalid JSON must be refused in precheck before touching the keystore.
      const home4 = join(base, "home4");
      mkdirSync(home4);
      writeFileSync(join(home4, ".claude.json"), "{broken");
      const r4 = spawnSync(
        "python3",
        ["-I", "-c", pyConfigOp, "precheck", "claude", home4, ".claude.json", "1000", "1000", ""],
        { encoding: "utf8" },
      );
      expect(r4.status).toBe(1);
      expect(r4.stderr).toContain("invalid JSON");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("keeps revoke loops intact even when sudo drains stdin", () => {
    const fnStart = script.indexOf("gw_keys() {");
    const fnEnd = script.indexOf("\n}\n", fnStart);
    expect(fnStart).toBeGreaterThan(-1);
    expect(fnEnd).toBeGreaterThan(fnStart);
    const gwKeysDef = script.slice(fnStart, fnEnd + 2);

    const probe = `
set -euo pipefail
sudo() {
  cat >/dev/null
  printf 'call:%s\\n' "$*"
}
${gwKeysDef}
staged_plans=$'EXACT:rot_1111111111111111\\nEXACT:rot_2222222222222222\\nEXACT:rot_3333333333333333'
seen_plans=()
while read -r entry; do
  [ -n "$entry" ] || continue
  pid=\${entry#*:}
  gw_keys abort --plan "$pid" >/dev/null
  seen_plans+=("$pid")
done <<<"$staged_plans"
actives=$'agy-mariefred-r1\\nagy-mariefred-r2\\nagy-mariefred-r3'
seen_actives=()
while read -r a; do
  [ -n "$a" ] || continue
  gw_keys revoke --alias "$a" >/dev/null
  seen_actives+=("$a")
done <<<"$actives"
printf 'plans=%s\\n' "\${seen_plans[*]}"
printf 'actives=%s\\n' "\${seen_actives[*]}"
`;
    const r = spawnSync("bash", ["-c", probe], { encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("plans=rot_1111111111111111 rot_2222222222222222 rot_3333333333333333");
    expect(r.stdout).toContain("actives=agy-mariefred-r1 agy-mariefred-r2 agy-mariefred-r3");
  });
});
