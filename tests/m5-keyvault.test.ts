import { describe, expect, it } from "vitest";
import { fingerprint, parseArgs, runKeyvault } from "../client/m5-keyvault.mjs";

const SECRET = "hs_owner_" + "A".repeat(43);
type Call = { command: string; args: string[]; input?: string };

function fakeRun(opts: { exists?: boolean; failStore?: boolean; mintOut?: string } = {}) {
  const calls: Call[] = [];
  let stored: string | undefined;
  const run = async (command: string, args: string[], o: { input?: string } = {}) => {
    calls.push({ command, args, input: o.input });
    if (command === "ssh") {
      const sub = args.includes("revoke") ? "revoke" : "mint";
      return { code: 0, stdout: sub === "revoke" ? `✓ revoked '${args.at(-1)}'` : (opts.mintOut ?? `✓ minted\n\n  ${SECRET}\n`), stderr: "" };
    }
    if (command === "/usr/bin/security") {
      if (opts.failStore) return { code: 1, stdout: "", stderr: "boom" };
      stored = (o.input ?? "").trim().split(" -w ")[1];
      return { code: 0, stdout: "", stderr: "" };
    }
    if (command === "security" && args[0] === "find-generic-password") {
      if (args.includes("-w") && stored) return { code: 0, stdout: stored + "\n", stderr: "" };
      return { code: opts.exists ? 0 : 44, stdout: "", stderr: "" };
    }
    if (command === "security") return { code: 0, stdout: "", stderr: "" };
    if (command === "osascript") return { code: 0, stdout: "42\n", stderr: "" };
    return { code: 1, stdout: "", stderr: "" };
  };
  return { run, calls };
}

const base = ["--m5-host", "magnus@m5", "--alias", "krutrok-render"];

describe("m5-keyvault", () => {
  it("mints, stores via stdin only, prints only a fingerprint", async () => {
    const { run, calls } = fakeRun();
    let out = "";
    await runKeyvault(["mint", ...base, "--tier", "guest", "--scope", "render", "--ttl", "7776000"], { run, out: (s: string) => { out += s; } });
    expect(out).toContain(fingerprint(SECRET));
    expect(out).not.toContain(SECRET);
    expect(JSON.stringify(calls.map((c) => c.args))).not.toContain(SECRET);
    expect(calls.find((c) => c.command === "/usr/bin/security")!.input).toContain(SECRET);
    const ssh = calls.find((c) => c.command === "ssh")!;
    expect(ssh.args).toEqual(expect.arrayContaining(["mint", "--tier", "guest", "--scope", "render", "--ttl", "7776000"]));
  });
  it("refuses an existing item and revokes a fresh mint when storage fails", async () => {
    await expect(runKeyvault(["mint", ...base, "--tier", "owner"], { run: fakeRun({ exists: true }).run, out: () => {} })).rejects.toThrow(/already has/);
    const { run, calls } = fakeRun({ failStore: true });
    await expect(runKeyvault(["mint", ...base, "--tier", "owner"], { run, out: () => {}, wait: async () => {} })).rejects.toThrow(/revoked/);
    const revoke = calls.find((c) => c.command === "ssh" && c.args.includes("revoke"))!;
    expect(revoke.args.join(" ")).toMatch(/krutrok-render-\d{8}T\d{6}/);
  });
  it("rejects ambiguous mint output", async () => {
    const { run } = fakeRun({ mintOut: `${SECRET} hs_owner_${"B".repeat(43)}` });
    await expect(runKeyvault(["mint", ...base, "--tier", "owner"], { run, out: () => {}, wait: async () => {} })).rejects.toThrow();
  });
  it("imports from stdin and copies concealed, clearing afterwards", async () => {
    const { run, calls } = fakeRun();
    await runKeyvault(["import", "--alias", "krutrok-render"], { run, readStdin: async () => `${SECRET}\n`, out: () => {} });
    await runKeyvault(["copy", "--alias", "krutrok-render", "--clear-after", "5"], { run, out: () => {}, wait: async () => {} });
    const osa = calls.filter((c) => c.command === "osascript");
    expect(osa).toHaveLength(2);
    expect(osa[0].input).toBe(SECRET);
    expect(osa[1].args.join(" ")).toContain("=== 42");
    expect(JSON.stringify(calls.map((c) => c.args))).not.toContain(SECRET);
  });
  it("validates flags", () => {
    expect(() => parseArgs(["mint", "--alias", "a b"])).toThrow();
    expect(() => parseArgs(["mint", "--ttl", "1;rm"])).toThrow();
    expect(() => parseArgs(["mint", "--scop", "render"])).toThrow(/Unknown flag/);
    expect(() => parseArgs(["mint", "--scope", "--ttl", "5"])).toThrow();
  });
});
