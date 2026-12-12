import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { encodeQr, qrSvg } from "../scripts/hackathon-diploma/qr.mjs";
import { PREVIEW_KEY, renderDiploma } from "../scripts/hackathon-diploma/diploma.mjs";
import { KEY_ALIAS, KEY_POLICY, checkDiploma, makeDiploma, mintArgs, writeNewPrivateFile } from "../scripts/hackathon-diploma/make.mjs";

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
    expect(named).toContain('class="project-line"'); // name given, build left blank
    const both = renderDiploma({ ...base, project: "Bygget", key: SECRET });
    expect(both).not.toContain('class="project-line"');
  });

  it("mints without --name", async () => {
    const ws = workspace();
    const { run, calls } = fakeRun(() => ({ code: 0, stdout: `  ${SECRET}\n`, stderr: "" }));
    const code = await makeDiploma(["--profile", "codex", "--out", ws.out], { run, configPath: ws.configPath, log: () => {}, freshCheck: () => 0 });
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
    const checked: string[] = [];
    const { run, calls } = fakeRun(() => ({ code: 0, stdout: `✓ minted guest key '${KEY_ALIAS}'\n\n  ${SECRET}\n\n`, stderr: "" }));
    const code = await makeDiploma(["--name", "Vinnare", "--project", "Bygget", "--profile", "codex", "--out", ws.out], {
      run, configPath: ws.configPath, log: (l: string) => lines.push(l), now: new Date("2026-12-12T15:00:00Z"),
      freshCheck: (file: string) => { checked.push(file); return 0; },
    });
    expect(checked).toEqual([ws.out]);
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

describe("writing the diploma", () => {
  it("removes a partly written file when the write fails", () => {
    const ws = workspace();
    expect(() => writeNewPrivateFile(ws.out, { toString() { throw new Error("boom"); } } as unknown as string)).toThrow();
    expect(existsSync(ws.out)).toBe(false);
    writeNewPrivateFile(ws.out, "ok");
    expect(readFileSync(ws.out, "utf8")).toBe("ok");
    expect(() => writeNewPrivateFile(ws.out, "again")).toThrow();
    expect(readFileSync(ws.out, "utf8")).toBe("ok");
  });
});

describe("checking the printed key", () => {
  function fakeFetch(responses: Record<string, { status: number; body: unknown }>) {
    const seen: { url: string; auth: string | undefined; body?: string }[] = [];
    const fetchImpl = async (url: string, init: { headers: Record<string, string>; body?: string }) => {
      seen.push({ url, auth: init.headers.authorization, body: init.body });
      const path = new URL(url).pathname;
      const r = responses[path] ?? { status: 404, body: {} };
      return { status: r.status, json: async () => r.body };
    };
    return { fetchImpl, seen };
  }
  const ok = {
    "/v1/models": { status: 200, body: { data: [{ id: "big-model", owned_by: "home-gateway" }, { id: "qwen3-30b-instruct", owned_by: "home-gateway" }, { id: "whisper", owned_by: "x" }] } },
    "/v1/chat/completions": { status: 200, body: { choices: [{ message: { content: "Ja" } }] } },
    "/portal/me": { status: 200, body: { tier: "guest", scope: "inference", credits: { remaining: 99_999_000 } } },
  };

  it("reads key and URL from the file, sends the key only as a bearer and never logs it", async () => {
    const ws = workspace();
    writeFileSync(ws.out, renderDiploma({ ...base, key: SECRET }));
    const { fetchImpl, seen } = fakeFetch(ok);
    const lines: string[] = [];
    const code = await checkDiploma(ws.out, { expectedGateway: "https://inference.example.com", fetchImpl, log: (l: string) => lines.push(l) });
    expect(code).toBe(0);
    expect(seen.map((s) => new URL(s.url).pathname)).toEqual(["/v1/models", "/v1/chat/completions", "/portal/me"]);
    expect(seen.every((s) => s.url.startsWith("https://inference.example.com/") && s.auth === `Bearer ${SECRET}`)).toBe(true);
    expect(seen.some((s) => s.url.includes(SECRET) || (s.body ?? "").includes(SECRET))).toBe(false);
    expect(JSON.parse(seen[1].body!).model).toBe("qwen3-30b-instruct");
    expect(lines.join("\n")).not.toContain("hs_guest_");
  });

  it("fails when the key does not have guest/inference authority or the chat call fails", async () => {
    const ws = workspace();
    writeFileSync(ws.out, renderDiploma({ ...base, key: SECRET }));
    const wrong = fakeFetch({ ...ok, "/portal/me": { status: 200, body: { tier: "owner", scope: "agent" } } });
    expect(await checkDiploma(ws.out, { expectedGateway: "https://inference.example.com", fetchImpl: wrong.fetchImpl, log: () => {} })).toBe(1);
    const down = fakeFetch({ ...ok, "/v1/chat/completions": { status: 503, body: { error: { code: "backend_unavailable" } } } });
    expect(await checkDiploma(ws.out, { expectedGateway: "https://inference.example.com", fetchImpl: down.fetchImpl, log: () => {} })).toBe(1);
  });

  it("never sends the key to a gateway other than the trusted profile's", async () => {
    const ws = workspace();
    writeFileSync(ws.out, renderDiploma({ ...base, key: SECRET, gatewayUrl: "https://attacker.example.net" }));
    const { fetchImpl, seen } = fakeFetch(ok);
    expect(await checkDiploma(ws.out, { expectedGateway: "https://inference.example.com", fetchImpl, log: () => {} })).toBe(1);
    expect(await checkDiploma(ws.out, { fetchImpl, log: () => {} })).toBe(1);
    expect(seen).toHaveLength(0);
    // The CLI refuses --check without a profile and uses the profile's URL, not the file's.
    expect(await makeDiploma(["--check", ws.out], { configPath: ws.configPath, log: () => {}, fetchImpl })).toBe(2);
    expect(await makeDiploma(["--check", ws.out, "--profile", "codex"], { configPath: ws.configPath, log: () => {}, fetchImpl })).toBe(1);
    // There is no flag that names a destination URL.
    expect(await makeDiploma(["--check", ws.out, "--expect-gateway", "https://attacker.example.net"], { configPath: ws.configPath, log: () => {}, fetchImpl })).toBe(2);
    expect(seen).toHaveLength(0);
  });

  it("reports a failed check after minting without revoking", async () => {
    const ws = workspace();
    const { run, calls } = fakeRun(() => ({ code: 0, stdout: `  ${SECRET}\n`, stderr: "" }));
    const code = await makeDiploma(["--profile", "codex", "--out", ws.out], { run, configPath: ws.configPath, log: () => {}, freshCheck: () => 1 });
    expect(code).toBe(3);
    expect(calls.some((c) => c.args.includes("revoke"))).toBe(false);
  });
});
