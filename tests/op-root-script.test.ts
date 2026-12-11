import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { GATEWAY_KEYS_COMMAND, OP_INVENTORY_SNIPPET, rootResult, rootScript } from "../src/homeserver/op/root-script.js";

const KEY = "hs_owner_ROOTSCRIPTCANARYzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz";
const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function setup(): { bin: string; runRoot: string } {
  const base = mkdtempSync(join(tmpdir(), "op-root-"));
  dirs.push(base);
  const bin = join(base, "bin");
  mkdirSync(bin);
  const write = (name: string, body: string): void => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  write("systemctl", 'echo "${FAKE_PID:-4242}"');
  // install -d -m 0700 -o root -g root <dir>
  write("install", 'for last; do :; done; mkdir -p "$last" && chmod 700 "$last"');
  // nsenter -t pid -m -- sh -c <inner> sh <alias> <keys args...>
  // The op inventory form is: nsenter -t pid -m -- sh -c <inner> sh <snippet>.
  write("nsenter", String.raw`shift 4; shift 3
if [ "$#" -eq 2 ]; then
  case "$FAKE_MODE:$2" in
    ok:*listKeys*) echo '{"keys":[{"alias":"op-gate-b-x-k1","scope":"admin","expiresAt":null,"revokedAt":null}]}' ;;
    *) echo "cannot inspect" >&2; exit 1 ;;
  esac
  exit 0
fi
shift 2; sub="$1"
case "$FAKE_MODE:$sub" in
  ok:mint) printf "✓ minted owner key '%s'\n\n  %s\n\n" "$3" "${KEY}"; echo "warn" >&2 ;;
  two:mint) printf "✓ minted owner key '%s'\n  %s\n  %s\n" "$3" "${KEY}" "${KEY}x" ;;
  empty:mint) printf "✓ minted owner key '%s'\n" "$3" ;;
  chdir:mint) echo "sh: 1: cd: can't cd to /home/magnus/home-server-eval" >&2; exit 2 ;;
  *:revoke) if [ "$FAKE_MODE" = absent ]; then echo "✗ no such active key '$3'"; else echo "✓ revoked '$3'"; fi ;;
esac`);
  return { bin, runRoot: join(base, "run") };
}

function runRoot(env: { bin: string; runRoot: string }, mode: string, args: string[], pid = "4242"): { stdout: string; code: number } {
  const res = spawnSync("/bin/sh", ["-s", "--", ...args], {
    input: rootScript(env.runRoot),
    env: { PATH: `${env.bin}:/usr/bin:/bin`, FAKE_MODE: mode, FAKE_PID: pid },
    encoding: "utf8",
  });
  return { stdout: res.stdout + res.stderr, code: res.status ?? 1 };
}

describe("op root script", () => {
  it("keeps the nsenter/runuser core identical to client/m5-provision.mjs", () => {
    expect(readFileSync(new URL("../client/m5-provision.mjs", import.meta.url), "utf8")).toContain(GATEWAY_KEYS_COMMAND);
  });

  it("mint writes exactly the key to a 0600 file and prints only the result code", () => {
    const env = setup();
    const res = runRoot(env, "ok", ["mint", "gate-b-x", "op-gate-b-x-k1", "admin", "14400", "maintenance-key"]);
    expect(rootResult(res.stdout)).toBe("OK");
    expect(res.stdout).not.toContain("hs_owner_");
    const file = join(env.runRoot, "gate-b-x", "maintenance-key");
    expect(readFileSync(file, "utf8")).toBe(KEY);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(env.runRoot, "gate-b-x")).mode & 0o777).toBe(0o700);
    expect(rootResult(runRoot(env, "ok", ["has-key", "gate-b-x", "maintenance-key"]).stdout)).toBe("PRESENT");
    expect(rootResult(runRoot(env, "ok", ["remove-key", "gate-b-x", "maintenance-key"]).stdout)).toBe("OK");
    expect(rootResult(runRoot(env, "ok", ["has-key", "gate-b-x", "maintenance-key"]).stdout)).toBe("MISSING");
  });

  it("classifies ambiguous, empty and CHDIR mints without writing a key or printing one", () => {
    for (const [mode, code] of [["two", "KEY_OUTPUT_INVALID"], ["empty", "KEY_OUTPUT_INVALID"], ["chdir", "KEY_MINT_CHDIR"]] as const) {
      const env = setup();
      const res = runRoot(env, mode, ["mint", "gate-b-x", "op-gate-b-x-k1", "admin", "14400", "maintenance-key"]);
      expect(rootResult(res.stdout)).toBe(code);
      expect(res.stdout).not.toContain("hs_owner_");
      expect(rootResult(runRoot(env, "ok", ["has-key", "gate-b-x", "maintenance-key"]).stdout)).toBe("MISSING");
    }
  });

  it("refuses MainPID=0 and unsafe arguments", () => {
    const env = setup();
    expect(rootResult(runRoot(env, "ok", ["mint", "gate-b-x", "op-gate-b-x-k1", "admin", "14400", "maintenance-key"], "0").stdout)).toBe("GATEWAY_NO_PID");
    expect(rootResult(runRoot(env, "ok", ["mint", "../etc", "op-a-k1", "admin", "1", "k"]).stdout)).toBe("BAD_ARGS");
    expect(rootResult(runRoot(env, "ok", ["mint", "gate-b-x", "agent-foo", "admin", "1", "k"]).stdout)).toBe("BAD_ARGS");
    expect(rootResult(runRoot(env, "ok", ["mint", "gate-b-x", "op-a-k1", "root", "1", "k"]).stdout)).toBe("BAD_ARGS");
    expect(rootResult(runRoot(env, "ok", ["revoke", "cloud-claude"]).stdout)).toBe("BAD_ARGS");
    expect(rootResult(runRoot(env, "ok", ["remove-run", "a/../../b"]).stdout)).toBe("BAD_ARGS");
    expect(rootResult(runRoot(env, "ok", ["nope"]).stdout)).toBe("BAD_ARGS");
  });

  it("inventory prints the op-* JSON from the gateway namespace, and a failure becomes KEY_INVENTORY_FAILED", () => {
    const env = setup();
    const ok = runRoot(env, "ok", ["inventory"]);
    expect(rootResult(ok.stdout)).toBeNull();
    expect(JSON.parse(ok.stdout)).toEqual({ keys: [{ alias: "op-gate-b-x-k1", scope: "admin", expiresAt: null, revokedAt: null }] });
    expect(rootResult(runRoot(env, "fail", ["inventory"]).stdout)).toBe("KEY_INVENTORY_FAILED");
    expect(rootResult(runRoot(env, "ok", ["inventory"], "0").stdout)).toBe("GATEWAY_NO_PID");
  });

  it("the inventory snippet reads the live keystore (WAL open), not the read-only inventory copy", () => {
    expect(OP_INVENTORY_SNIPPET).toContain("listKeys({ includeRevoked: true })");
    expect(OP_INVENTORY_SNIPPET).not.toContain("'");
    expect(OP_INVENTORY_SNIPPET).not.toMatch(/keyHash|key_hash/);
    expect(rootScript()).not.toContain("inventory --json");
  });

  it("reports revoke and absent revoke", () => {
    const env = setup();
    expect(rootResult(runRoot(env, "ok", ["revoke", "op-gate-b-x-k1"]).stdout)).toBe("REVOKED");
    expect(rootResult(runRoot(env, "absent", ["revoke", "op-gate-b-x-k1"]).stdout)).toBe("ABSENT");
  });
});
