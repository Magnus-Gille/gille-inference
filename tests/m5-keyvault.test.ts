import { describe, expect, it } from "vitest";
import { NEXT_SERVICE, VAULT_SERVICE, fingerprint, parseArgs, runKeyvault } from "../client/m5-keyvault.mjs";

// Built from parts so no key-shaped literal is committed.
const OLD = ["hs", "guest", "A".repeat(43)].join("_");
const NEW = ["hs", "guest", "B".repeat(43)].join("_");
const PLAN = "rot_abcdefghijklmnop";
const GATEWAY = "krutrok-render-20261227T120000";

type Call = { command: string; args: string[]; input: string };
type Item = { token: string; comment?: string };
type Reply = { code: number; stdout: string; stderr?: string };

/** An in-memory Keychain and gateway keystore behind the same command surface as the Mac. */
function world(opts: {
  items?: Record<string, Item>;
  used?: boolean;
  storeFails?: (service: string) => boolean;
  clipboard?: string;
  dropWrites?: (service: string) => boolean;
  remote?: Partial<Record<string, (args: string[]) => Reply>>;
} = {}) {
  const calls: Call[] = [];
  const items = new Map<string, Item>(Object.entries(opts.items ?? {}));
  const state = { plan: undefined as string | undefined, revoked: [] as string[] };
  const defaults: Record<string, (args: string[]) => Reply> = {
    mint: () => ({ code: 0, stdout: `✓ minted\n\n  ${OLD}\n` }),
    revoke: (args) => { state.revoked.push(args.at(-1)!); return { code: 0, stdout: `✓ revoked '${args.at(-1)}'\n` }; },
    stage: () => { state.plan = "staged"; return { code: 0, stdout: `✓ staged\n  plan: ${PLAN}\n\n  ${NEW}\n` }; },
    preflight: () => (opts.used === false ? { code: 1, stdout: "", stderr: "no successful gateway authentication" } : { code: 0, stdout: "ok" }),
    commit: () => { state.plan = "committed"; return { code: 0, stdout: `✓ committed plan '${PLAN}'\n` }; },
    abort: () => { state.plan = "aborted"; return { code: 0, stdout: `✓ aborted plan '${PLAN}'\n` }; },
    rotations: () => ({ code: 0, stdout: state.plan ? `${PLAN}  krutrok  krutrok-r2  ${state.plan}  pending\n` : "No credential rotation plans.\n" }),
  };
  const run = async (command: string, args: string[], options: { input?: string; captureStdout?: boolean } = {}) => {
    const input = options.input ?? "";
    calls.push({ command, args, input });
    const flag = (name: string, from = args) => from[from.indexOf(name) + 1];
    if (command === "ssh") {
      const rest = args.slice(args.indexOf("sudo -n /bin/sh -s --") + 2);
      return { stderr: "", ...(opts.remote?.[rest[0]] ?? defaults[rest[0]])(rest) };
    }
    if (command === "/usr/bin/security") {
      const words = input.trim().split(" ");
      const service = flag("-s", words);
      const id = `${service}/${flag("-a", words)}`;
      if (opts.storeFails?.(service) || (items.has(id) && !words.includes("-U"))) return { code: 1, stdout: "", stderr: "store failed" };
      if (!opts.dropWrites?.(service)) items.set(id, { token: flag("-w", words), comment: words.includes("-j") ? flag("-j", words) : items.get(id)?.comment });
      return { code: 0, stdout: "", stderr: "" };
    }
    if (command === "security") {
      const id = `${flag("-s")}/${flag("-a")}`;
      const item = items.get(id);
      if (!item) return { code: 44, stdout: "", stderr: "not found" };
      if (args[0] === "delete-generic-password") { items.delete(id); return { code: 0, stdout: "", stderr: "" }; }
      const text = args.includes("-w") ? `${item.token}\n` : `attributes:\n    "icmt"<blob>=${item.comment ? `"${item.comment}"` : "<NULL>"}\n`;
      return { code: 0, stdout: options.captureStdout === false ? "" : text, stderr: "" };
    }
    if (command === "osascript") return { code: 0, stdout: input ? "42\n" : `${opts.clipboard ?? "cleared"}\n`, stderr: "" };
    throw new Error(`unexpected ${command}`);
  };
  let output = "";
  const exec = async (argv: string[], stdin = "") => {
    output = "";
    await runKeyvault(argv, {
      run,
      readStdin: async () => stdin,
      out: (text: string) => { output += text; },
      wait: async () => {},
      now: () => new Date("2026-12-27T12:00:00.000Z"),
    });
    return output;
  };
  const remote = () => calls.filter((call) => call.command === "ssh").map((call) => call.args.slice(call.args.indexOf("sudo -n /bin/sh -s --") + 2).join(" "));
  const assertNoLeak = () => {
    const visible = output + JSON.stringify(calls.map((call) => call.args));
    expect(visible).not.toContain(OLD);
    expect(visible).not.toContain(NEW);
  };
  return { calls, items, state, exec, remote, assertNoLeak };
}

const host = ["--m5-host", "magnus@m5", "--alias", "krutrok-render"];
const main = `${VAULT_SERVICE}/krutrok-render`;
const next = `${NEXT_SERVICE}/krutrok-render`;
const minted = { [main]: { token: OLD, comment: `gateway=${GATEWAY}` } };

describe("m5-keyvault mint", () => {
  it("stores through stdin, records the gateway name and prints only a fingerprint", async () => {
    const w = world();
    const out = await w.exec(["mint", ...host, "--tier", "guest", "--scope", "render", "--ttl", "7776000"]);
    expect(out).toContain(fingerprint(OLD));
    expect(w.items.get(main)).toEqual({ token: OLD, comment: `gateway=${GATEWAY}` });
    expect(w.remote()).toEqual([`mint --alias ${GATEWAY} --tier guest --scope render --ttl 7776000`]);
    w.assertNoLeak();
  });

  it("refuses an existing item or an implicit scope before contacting the M5", async () => {
    const w = world({ items: minted });
    await expect(w.exec(["mint", ...host, "--tier", "guest", "--scope", "render"])).rejects.toMatchObject({ code: "keychain_item_exists" });
    await expect(w.exec(["mint", ...host, "--tier", "owner"])).rejects.toThrow(/explicit --scope/);
    expect(w.remote()).toEqual([]);
  });

  it.each([
    ["storage fails", { storeFails: () => true }],
    ["the key cannot be read back", { dropWrites: () => true }],
    ["the output holds two keys", { remote: { mint: () => ({ code: 0, stdout: `${OLD} ${NEW}` }) } }],
    ["the key has another tier", { remote: { mint: () => ({ code: 0, stdout: ["hs", "owner", "C".repeat(43)].join("_") }) } }],
  ])("revokes only the key it created when %s", async (_name, opts) => {
    const w = world(opts);
    await expect(w.exec(["mint", ...host, "--tier", "guest", "--scope", "render"])).rejects.toMatchObject({ code: "mint_failed_revoked" });
    expect(w.state.revoked).toEqual([GATEWAY]);
  });
});

describe("m5-keyvault interruption", () => {
  it("revokes the new key when Ctrl-C ends the Keychain step", async () => {
    const before = process.listenerCount("SIGINT");
    // The terminal signals the whole group: the child dies and this process gets the event.
    const w = world({ storeFails: () => { process.emit("SIGINT"); return true; } });
    await expect(w.exec(["mint", ...host, "--tier", "guest", "--scope", "render"])).rejects.toMatchObject({ code: "mint_failed_revoked" });
    expect(w.state.revoked).toEqual([GATEWAY]);
    expect(process.listenerCount("SIGINT")).toBe(before);
  });

  it("does not hold Ctrl-C during commit, so a cancelled commit cannot go on to retire the old key", async () => {
    const before = process.listenerCount("SIGINT");
    const during: number[] = [];
    const w = world({ items: { ...minted }, remote: { rotations: () => {
      during.push(process.listenerCount("SIGINT"));
      return { code: 0, stdout: `${PLAN}  krutrok  krutrok-r2  ${w.state.plan}  pending\n` };
    } } });
    await w.exec(["rotate", ...host]);
    await w.exec(["commit", ...host]);
    expect(during).toEqual([before, before]);
  });
});

describe("m5-keyvault rotation", () => {
  it("rotates a key it minted: the current key stays until commit", async () => {
    const w = world({ items: { ...minted } });
    const out = await w.exec(["rotate", ...host]);
    expect(w.remote()).toEqual([`stage --alias ${GATEWAY} --overlap 86400`]);
    expect(out).toContain(PLAN);
    expect(w.items.get(main)!.token).toBe(OLD);
    expect(w.items.get(next)).toEqual({ token: NEW, comment: `gateway=${GATEWAY},plan=${PLAN}` });
    w.assertNoLeak();

    await w.exec(["commit", ...host]);
    expect(w.items.get(main)).toEqual({ token: NEW, comment: `gateway=${GATEWAY}` });
    expect(w.items.has(next)).toBe(false);
    w.assertNoLeak();
  });

  it("keeps both keys when the consumer has not used the new one", async () => {
    const w = world({ items: { ...minted }, used: false });
    await w.exec(["rotate", ...host]);
    await expect(w.exec(["commit", ...host])).rejects.toMatchObject({ code: "commit_refused" });
    expect(w.items.get(main)!.token).toBe(OLD);
    expect(w.items.get(next)!.token).toBe(NEW);
  });

  it("resumes a commit whose Keychain step failed", async () => {
    let failing = true;
    const w = world({ items: { ...minted }, storeFails: (service) => failing && service === VAULT_SERVICE });
    await w.exec(["rotate", ...host]);
    await expect(w.exec(["commit", ...host])).rejects.toMatchObject({ code: "keychain_store_failed" });
    expect(w.items.get(next)!.token).toBe(NEW);
    failing = false;
    await w.exec(["commit", ...host]);
    expect(w.items.get(main)!.token).toBe(NEW);
    expect(w.remote().filter((line) => line.startsWith("commit"))).toHaveLength(1);
  });

  it("aborts the plan when the replacement cannot be stored, and never touches the current key", async () => {
    const w = world({ items: { ...minted }, storeFails: (service) => service === NEXT_SERVICE });
    await expect(w.exec(["rotate", ...host])).rejects.toMatchObject({ code: "rotate_failed_aborted" });
    expect(w.state.plan).toBe("aborted");
    expect(w.items.get(main)!.token).toBe(OLD);
  });

  it("abort withdraws the replacement, and refuses after a commit", async () => {
    const w = world({ items: { ...minted } });
    await w.exec(["rotate", ...host]);
    await w.exec(["abort", ...host]);
    expect(w.items.has(next)).toBe(false);
    expect(w.items.get(main)!.token).toBe(OLD);

    const late = world({ items: { ...minted }, remote: { abort: () => ({ code: 1, stdout: "", stderr: "not staged" }) } });
    await late.exec(["rotate", ...host]);
    late.state.plan = "committed";
    await expect(late.exec(["abort", ...host])).rejects.toMatchObject({ code: "already_committed" });
    expect(late.items.get(next)!.token).toBe(NEW);
  });

  it("refuses the owner key, an unknown gateway name and a second rotation", async () => {
    const w = world({ items: { [main]: { token: OLD } } });
    await expect(w.exec(["rotate", ...host])).rejects.toMatchObject({ code: "gateway_alias_required" });
    await expect(w.exec(["rotate", ...host, "--gateway-alias", "gateway-owner"])).rejects.toMatchObject({ code: "owner_key_refused" });
    expect(w.remote()).toEqual([]);
    await w.exec(["rotate", ...host, "--gateway-alias", "krutrok-render"]);
    await expect(w.exec(["rotate", ...host, "--gateway-alias", "krutrok-render"])).rejects.toMatchObject({ code: "rotation_pending" });
  });
});

describe("m5-keyvault import, copy and arguments", () => {
  it("imports from stdin, replaces only when told to, and forgets the old gateway name", async () => {
    const w = world({ items: { ...minted } });
    await expect(w.exec(["import", "--alias", "krutrok-render"], `${NEW}\n`)).rejects.toMatchObject({ code: "keychain_item_exists" });
    await w.exec(["import", "--alias", "krutrok-render", "--replace"], `${NEW}\n`);
    expect(w.items.get(main)).toEqual({ token: NEW, comment: "unrecorded" });
    w.assertNoLeak();
  });

  it("copies concealed and clears the clipboard only if it is unchanged", async () => {
    const w = world({ items: { ...minted } });
    await w.exec(["copy", "--alias", "krutrok-render", "--clear-after", "5"]);
    const osa = w.calls.filter((call) => call.command === "osascript");
    expect(osa.map((call) => call.input)).toEqual([OLD, ""]);
    expect(osa[1].args.join(" ")).toContain("=== 42");
    w.assertNoLeak();
    const stuck = world({ items: { ...minted }, clipboard: "failed" });
    await expect(stuck.exec(["copy", "--alias", "krutrok-render"])).rejects.toMatchObject({ code: "clipboard_not_cleared" });
  });

  it("rejects unsafe or misplaced arguments without echoing them", () => {
    for (const argv of [
      ["mint", "--alias", "a b"], ["mint", "--ttl", "1;rm"], ["mint", "--scop", "render"], ["mint", "--scope", "--ttl", "5"],
      ["copy", "--alias", "Upper"], ["copy", "--alias", "a", "--alias", "b"], ["import", "--alias", "a", "--m5-host", "m5"],
      ["mint", "--alias", "a", "--m5-host", "-oProxyCommand=x"], ["constructor"],
    ]) expect(() => parseArgs(argv), argv.join(" ")).toThrow();
    for (const argv of [[NEW], ["copy", NEW], ["copy", "--alias", "a", `--${NEW}`]]) {
      try { parseArgs(argv); expect.unreachable(); } catch (error) { expect(String(error)).not.toContain(NEW); }
    }
  });
});
