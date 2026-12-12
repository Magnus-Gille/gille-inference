import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { encodeQr, qrSvg } from "../scripts/hackathon-diploma/qr.mjs";
import { PREVIEW_KEY, renderDiploma } from "../scripts/hackathon-diploma/diploma.mjs";
import { KEY_ALIAS, KEY_POLICY, makeDiploma, mintArgs } from "../scripts/hackathon-diploma/make.mjs";

const SECRET = "hs_guest_diploma-test-secret-never-print-0123456789";
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "diploma-test-"));
  tempDirs.push(dir);
  const configPath = join(dir, "config.json");
  writeFileSync(configPath, JSON.stringify({ version: 1, profiles: { codex: { publicGatewayUrl: "https://inference.example.com" } } }));
  return { dir, configPath, out: join(dir, "diplom.html") };
}

type Call = { command: string; args: string[] };
function fakeRun(onMint: () => { code: number; stdout: string; stderr: string }) {
  const calls: Call[] = [];
  const run = async (command: string, args: string[]) => {
    calls.push({ command, args });
    const keysArgs = args.slice(args.indexOf("sudo -n /bin/sh -s --") + 2);
    if (keysArgs[0] === "mint") return onMint();
    if (keysArgs[0] === "revoke") return { code: 0, stdout: `✓ revoked '${KEY_ALIAS}'\n`, stderr: "" };
    return { code: 1, stdout: "", stderr: "unexpected" };
  };
  return { run, calls };
}

const base = { name: "Vinnare", expiresAt: "2027-12-12T12:00:00Z", credits: 100_000_000, daily: 2_000_000, gatewayUrl: "https://inference.example.com" };

describe("QR encoder", () => {
  it("picks the smallest version and draws the three finder patterns", () => {
    expect(encodeQr("hello").length).toBe(21);
    const m = encodeQr(SECRET);
    expect(m.length).toBe(33); // 51 bytes at level M → version 4
    for (const [x, y] of [[0, 0], [m.length - 7, 0], [0, m.length - 7]]) {
      for (let i = 0; i < 7; i++) {
        expect(m[y][x + i]).toBe(true);
        expect(m[y + 6][x + i]).toBe(true);
        expect(m[y + i][x]).toBe(true);
        expect(m[y + i][x + 6]).toBe(true);
      }
      expect(m[y + 1][x + 1]).toBe(false);
      expect(m[y + 3][x + 3]).toBe(true);
    }
    // Timing pattern alternates on row 6.
    for (let x = 8; x < m.length - 8; x++) expect(m[6][x]).toBe(x % 2 === 0);
  });

  it("is deterministic and rejects oversized data", () => {
    expect(qrSvg("abc")).toBe(qrSvg("abc"));
    expect(() => encodeQr("x".repeat(3000))).toThrow(RangeError);
  });
});

describe("renderDiploma", () => {
  it("escapes every caller field", () => {
    const html = renderDiploma({ ...base, name: "<script>alert(1)</script>", project: 'A "b" & c', key: PREVIEW_KEY, preview: true });
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("A &quot;b&quot; &amp; c");
    expect(html).toContain("EXEMPEL");
  });

  it("refuses wrong key shapes, non-https gateways and control characters", () => {
    expect(() => renderDiploma({ ...base, key: "hs_owner_abcdefghijklmnopqrstuvwxyz" })).toThrow();
    expect(() => renderDiploma({ ...base, key: PREVIEW_KEY })).toThrow(); // example key without preview
    expect(() => renderDiploma({ ...base, key: SECRET, gatewayUrl: "http://inference.example.com" })).toThrow();
    expect(() => renderDiploma({ ...base, key: SECRET, gatewayUrl: "https://u:p@inference.example.com" })).toThrow();
    expect(() => renderDiploma({ ...base, name: "a\u0007b", key: SECRET })).toThrow();
  });

  it("puts the real key, base URL and expiry on the page without a watermark", () => {
    const html = renderDiploma({ ...base, key: SECRET });
    expect(html).toContain(SECRET);
    expect(html).toContain("https://inference.example.com/v1");
    expect(html).toContain("12 december 2027");
    expect(html).not.toContain('class="watermark"');
    // QR quiet zone of four modules on every side (version 4 → 33 + 8 = 41).
    expect(html).toContain('viewBox="0 0 41 41"');
  });
});

describe("handwritten winner", () => {
  it("renders blank lines when the name and build are left out", () => {
    const html = renderDiploma({ ...base, name: undefined, key: SECRET });
    expect(html).toContain("write-line");
    expect(html).toContain("project-line");
    const named = renderDiploma({ ...base, key: SECRET });
    expect(named).not.toContain('class="name write-line"');
  });

  it("mints without --name", async () => {
    const ws = workspace();
    const { run, calls } = fakeRun(() => ({ code: 0, stdout: `  ${SECRET}\n`, stderr: "" }));
    const code = await makeDiploma(["--profile", "codex", "--out", ws.out], { run, configPath: ws.configPath, log: () => {} });
    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(readFileSync(ws.out, "utf8")).toContain("write-line");
  });
});

describe("make diploma", () => {
  it("mints the least-authority guest key and never logs it", () => {
    expect(KEY_POLICY.tier).toBe("guest");
    expect(KEY_POLICY.scope).toBe("inference");
    expect(KEY_POLICY.ttlSeconds).toBeLessThanOrEqual(365 * 24 * 60 * 60);
    expect(mintArgs()).toEqual([
      "mint", "--alias", "hackathon-2026-vinnare", "--tier", "guest", "--scope", "inference",
      "--credits", "100000000", "--daily", "2000000", "--rpm", "30", "--tpm", "60000", "--parallel", "1",
      "--ttl", "31536000",
    ]);
  });

  it("writes the key only into a new 0600 file", async () => {
    const ws = workspace();
    const lines: string[] = [];
    const { run, calls } = fakeRun(() => ({ code: 0, stdout: `✓ minted guest key '${KEY_ALIAS}'\n\n  ${SECRET}\n\n`, stderr: "" }));
    const code = await makeDiploma(["--name", "Vinnare", "--project", "Bygget", "--profile", "codex", "--out", ws.out], {
      run, configPath: ws.configPath, log: (l: string) => lines.push(l), now: new Date("2026-12-12T15:00:00Z"),
    });
    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].command).toBe("ssh");
    expect(calls[0].args).toContain("sudo -n /bin/sh -s --");
    expect(readFileSync(ws.out, "utf8")).toContain(SECRET);
    expect(statSync(ws.out).mode & 0o777).toBe(0o600);
    expect(lines.join("\n")).not.toContain(SECRET);
    expect(lines.join("\n")).not.toContain("hs_guest_");
  });

  it("never overwrites an existing file and mints nothing then", async () => {
    const ws = workspace();
    writeFileSync(ws.out, "old");
    const { run, calls } = fakeRun(() => ({ code: 0, stdout: SECRET, stderr: "" }));
    const code = await makeDiploma(["--name", "V", "--profile", "codex", "--out", ws.out], { run, configPath: ws.configPath, log: () => {} });
    expect(code).toBe(1);
    expect(calls).toHaveLength(0);
    expect(readFileSync(ws.out, "utf8")).toBe("old");
  });

  it("validates the diploma text before minting", async () => {
    const ws = workspace();
    const { run, calls } = fakeRun(() => ({ code: 0, stdout: SECRET, stderr: "" }));
    const code = await makeDiploma(["--name", "x".repeat(200), "--profile", "codex", "--out", ws.out], { run, configPath: ws.configPath, log: () => {} });
    expect(code).toBe(1);
    expect(calls).toHaveLength(0);
  });

  it("revokes when the file cannot be written", async () => {
    const ws = workspace();
    const lines: string[] = [];
    const { run, calls } = fakeRun(() => ({ code: 0, stdout: `  ${SECRET}\n`, stderr: "" }));
    const code = await makeDiploma(["--name", "V", "--profile", "codex", "--out", ws.out], {
      run, configPath: ws.configPath, log: (l: string) => lines.push(l), wait: async () => {},
      writeFile: () => { throw new Error("disk full"); },
    });
    expect(code).toBe(1);
    expect(calls.map((c) => c.args.at(-2))).toContain("--alias");
    expect(calls.some((c) => c.args.includes("revoke"))).toBe(true);
    expect(lines.join("\n")).not.toContain(SECRET);
  });

  it("revokes when the output holds anything but exactly one guest key", async () => {
    const ws = workspace();
    const { run, calls } = fakeRun(() => ({ code: 0, stdout: `${SECRET}\nhs_guest_another-one-0123456789abcdef\n`, stderr: "" }));
    const code = await makeDiploma(["--name", "V", "--profile", "codex", "--out", ws.out], { run, configPath: ws.configPath, log: () => {}, wait: async () => {} });
    expect(code).toBe(1);
    expect(calls.some((c) => c.args.includes("revoke"))).toBe(true);
  });

  it("does not revoke an alias that already existed", async () => {
    const ws = workspace();
    const { run, calls } = fakeRun(() => ({ code: 1, stdout: "", stderr: `a key with alias '${KEY_ALIAS}' already exists` }));
    const code = await makeDiploma(["--name", "V", "--profile", "codex", "--out", ws.out], { run, configPath: ws.configPath, log: () => {} });
    expect(code).toBe(1);
    expect(calls.some((c) => c.args.includes("revoke"))).toBe(false);
  });

  it("writes a watermarked example without contacting the M5", async () => {
    const ws = workspace();
    const { run, calls } = fakeRun(() => ({ code: 0, stdout: SECRET, stderr: "" }));
    const code = await makeDiploma(["--preview", "--name", "V", "--out", ws.out], { run, configPath: ws.configPath, log: () => {} });
    expect(code).toBe(0);
    expect(calls).toHaveLength(0);
    expect(readFileSync(ws.out, "utf8")).toContain("EXEMPEL");
  });
});
