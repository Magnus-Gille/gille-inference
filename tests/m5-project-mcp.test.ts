import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { initDb } from "../src/db.js";
import { mintKey, revokeKey, stageKeyRotation } from "../src/homeserver/keystore.js";

const SCRIPT_PATH = "deploy/m5-project-mcp.sh";
const script = readFileSync(SCRIPT_PATH, "utf8");

function extractBlock(varName: string, endMarker: RegExp): string {
  const start = script.indexOf(`read -r -d '' ${varName} <<'`);
  if (start < 0) throw new Error(`block ${varName} not found`);
  const bodyStart = script.indexOf("\n", start) + 1;
  const endMatch = script.slice(bodyStart).match(endMarker);
  if (!endMatch || endMatch.index === undefined) throw new Error(`end of ${varName} not found`);
  return script.slice(bodyStart, bodyStart + endMatch.index + 1);
}

const pyValidateUrl = extractBlock("PY_VALIDATE_URL", /\nPY[A-Z]+\n/);
const pyInventory = extractBlock("PY_INVENTORY", /\nPY[A-Z]+\n/);
const pyConfigOp = extractBlock("PY_CONFIG_OP", /\nPY[A-Z]+\n/);
const jsKeystoreSnapshot = extractBlock("JS_KEYSTORE_SNAPSHOT", /\nJSSNAP\n/);

function validateUrl(url: string): boolean {
  const r = spawnSync("python3", ["-I", "-c", pyValidateUrl, url], { encoding: "utf8" });
  return r.status === 0;
}

function queryInventory(report: unknown, want: string, mode: "status" | "active" | "any" | "staged_plans") {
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
    // WAL-safe live keystore snapshot + staged rotation with pre-commit fingerprint check + verified revoke.
    expect(script).toContain("gw_keystore_json()");
    expect(script).toContain('tsx -e "$1"');
    expect(script).toContain(`sh "$@"' sh "$@" </dev/null`);
    expect(script).toContain(`sh "$1"' sh "$JS_KEYSTORE_SNAPSHOT" </dev/null`);
    expect(script).not.toContain("gw_keys inventory");
    expect(script).not.toContain("gw_keys rotations");
    expect(script).toContain("ABORT: failed to read gateway keystore snapshot");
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
    expect(script).toContain("continuing to revoke active keys");
    expect(script).toContain('*"✓ revoked"*');
    expect(script).not.toContain('startswith(want + "-")');
  });

  it("matches staged_plans exactly without 17/19-char truncation collisions", () => {
    const report = {
      keys: [],
      rotations: [
        {
          planId: "rot_1111111111111111",
          logicalAlias: "claude-abcdefghij",
          replacementAlias: "claude-abcdefghij-r1",
          status: "staged",
        },
        {
          planId: "rot_2222222222222222",
          logicalAlias: "claude-abcdefghijk",
          replacementAlias: "claude-abcdefghijk-r1",
          status: "staged",
        },
        {
          planId: "rot_3333333333333333",
          logicalAlias: "claude-abcdefghij",
          replacementAlias: "claude-abcdefghij-r0",
          status: "committed",
        },
        {
          planId: "rot_4444444444444444",
          logicalAlias: "claude-abcdefghij",
          replacementAlias: "claude-abcdefghij-r2",
          status: "aborted",
        },
      ],
    };
    const exact17 = queryInventory(report, "claude-abcdefghij", "staged_plans");
    expect(exact17.status).toBe(0);
    expect(exact17.stdout.trim().split("\n")).toEqual(["rot_1111111111111111"]);

    const longer = queryInventory(report, "claude-abcdefghijk", "staged_plans");
    expect(longer.status).toBe(0);
    expect(longer.stdout.trim().split("\n")).toEqual(["rot_2222222222222222"]);

    const none = queryInventory(report, "claude-abcdefghijkl", "staged_plans");
    expect(none.status).toBe(0);
    expect(none.stdout).toBe("");
  });

  it("reads live WAL-mode keystore snapshot without leaking hashes or tokens", () => {
    const base = mkdtempSync(join(tmpdir(), "mcp-wal-"));
    const dbPath = join(base, "eval.db");
    const prevEnv = process.env["EVAL_DB_PATH"];
    let holder: Database.Database | null = null;
    try {
      process.env["EVAL_DB_PATH"] = dbPath;
      initDb(dbPath);
      const defaults = { rpm: 60, tpm: 100_000, dailyTokenBudget: 1_000_000, maxParallel: 2 };
      const mintedActive = mintKey({ alias: "agy-waltest-active", tier: "guest", scope: "inference" }, defaults);
      const mintedRevoked = mintKey({ alias: "agy-waltest-revoked", tier: "guest", scope: "inference" }, defaults);
      revokeKey("agy-waltest-revoked");
      const staged = stageKeyRotation("agy-waltest-active", { tier: "guest", scope: "inference" }, defaults);

      // Keep a separate WAL-mode connection open with an uncommitted write so the WAL sidecar exists.
      holder = new Database(dbPath);
      holder.pragma("journal_mode = WAL");
      holder.prepare("CREATE TABLE IF NOT EXISTS _wal_probe (id INTEGER PRIMARY KEY)").run();
      holder.exec("BEGIN IMMEDIATE; INSERT INTO _wal_probe DEFAULT VALUES;");
      expect(existsSync(`${dbPath}-wal`)).toBe(true);

      const localKeystorePath = resolve("src/homeserver/keystore.ts");
      const snippet = jsKeystoreSnapshot.replace(
        "/home/magnus/home-server-eval/src/homeserver/keystore.ts",
        localKeystorePath,
      );
      const r = spawnSync("npx", ["--no-install", "tsx", "-e", snippet], {
        env: { ...process.env, EVAL_DB_PATH: dbPath },
        encoding: "utf8",
      });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).not.toContain("keyHash");
      expect(r.stdout).not.toContain("hs_");
      expect(r.stdout).not.toContain(mintedActive.plaintextKey);
      expect(r.stdout).not.toContain(mintedRevoked.plaintextKey);
      expect(r.stdout).not.toContain(staged.plaintextKey);

      const parsed = JSON.parse(r.stdout) as {
        keys: Array<{ alias: string; logicalAlias: string | null; status: string }>;
        rotations: Array<{ planId: string; logicalAlias: string; status: string }>;
      };
      expect(parsed.keys.find((k) => k.alias === "agy-waltest-active")?.status).toBe("active");
      expect(parsed.keys.find((k) => k.alias === "agy-waltest-revoked")?.status).toBe("revoked");
      expect(parsed.rotations.find((p) => p.planId === staged.plan.planId)).toMatchObject({
        logicalAlias: "agy-waltest-active",
        status: "staged",
      });
    } finally {
      if (holder) {
        try {
          holder.exec("ROLLBACK");
        } catch {
          // ignore
        }
        holder.close();
      }
      if (prevEnv === undefined) delete process.env["EVAL_DB_PATH"];
      else process.env["EVAL_DB_PATH"] = prevEnv;
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("matches inventory JSON rows accurately without truncation or prefix collisions", () => {
    // Empty keystore must succeed cleanly with no output.
    const empty = queryInventory({ keys: [], rotations: [] }, "agy-mariefred", "active");
    expect(empty.status).toBe(0);
    expect(empty.stdout).toBe("");

    // Real 24-char ISO timestamps, long rotated aliases, and prefix-collision decoys.
    const report = {
      rotations: [],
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

      // Invalid non-empty JSON must be refused in precheck before touching the keystore.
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

      // A 0-byte empty mcp_config.json (created by agy on first launch) is treated as {}.
      const home5 = join(base, "home5");
      const agyCfgDir = join(home5, ".gemini", "config");
      const agyCfgPath = join(agyCfgDir, "mcp_config.json");
      mkdirSync(agyCfgDir, { recursive: true });
      writeFileSync(agyCfgPath, "");

      const emptyPre = spawnSync(
        "python3",
        ["-I", "-c", pyConfigOp, "precheck", "agy", home5, ".gemini/config/mcp_config.json", "1000", "1000", ""],
        { encoding: "utf8" },
      );
      expect(emptyPre.status, emptyPre.stderr).toBe(0);

      const emptyStatus = spawnSync(
        "python3",
        ["-I", "-c", pyConfigOp, "status", "agy", home5, ".gemini/config/mcp_config.json", "1000", "1000", ""],
        { encoding: "utf8" },
      );
      expect(emptyStatus.status, emptyStatus.stderr).toBe(0);
      expect(emptyStatus.stdout).toContain("m5 not configured");

      const emptyRevoke = spawnSync(
        "python3",
        ["-I", "-c", pyConfigOp, "revoke", "agy", home5, ".gemini/config/mcp_config.json", "1000", "1000", ""],
        { encoding: "utf8" },
      );
      expect(emptyRevoke.status, emptyRevoke.stderr).toBe(0);

      const emptyAttach = spawnSync(
        "python3",
        ["-I", "-c", pyConfigOp, "attach", "agy", home5, ".gemini/config/mcp_config.json", "1000", "1000", "https://inference.example.com/mcp"],
        { input: "hs_empty_123\n", encoding: "utf8" },
      );
      expect(emptyAttach.status, emptyAttach.stderr).toBe(0);
      expect(statSync(agyCfgPath).mode & 0o777).toBe(0o600);
      const written = JSON.parse(readFileSync(agyCfgPath, "utf8")) as {
        mcpServers: { m5: { serverUrl: string; headers: { Authorization: string } } };
      };
      expect(written.mcpServers.m5).toMatchObject({
        serverUrl: "https://inference.example.com/mcp",
        headers: { Authorization: "Bearer hs_empty_123" },
      });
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
