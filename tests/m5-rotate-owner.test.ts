import { describe, expect, it } from "vitest";
import { main } from "../client/m5.mjs";
import { parseOverlapSeconds, planStatusFromRotations, rotateOwnerKey } from "../client/m5-rotate-owner.mjs";

const OLD = "hs_owner_old-never-print";
const NEW = "hs_owner_new-never-print";
const PUBLIC = "https://inference.example.test";
const TAILNET = "http://100.64.0.10:8080";
const PLAN = "rot_planABC123";

type Call = { command: string; args: string[]; input: string; env?: Record<string, string>; timeoutMs?: number };

function stageOutput(token = NEW) {
  return [
    "✓ staged 'gateway-owner' → replacement 'gateway-owner-r4'",
    `  plan: ${PLAN}`,
    "  overlap expires: 2026-12-20T11:00:00.000Z",
    "",
    `  ${token}`,
    "",
  ].join("\n");
}

function harness(overrides: {
  keychain?: string;
  accepted?: (url: string, token: string, phase: { committed: boolean }) => number | "throw";
  remote?: Partial<Record<string, (args: string[]) => { code: number; stdout: string; stderr?: string }>>;
  authCheck?: (args: string[]) => number;
  storeFails?: (token: string) => boolean;
} = {}) {
  const calls: Call[] = [];
  const state = { keychain: overrides.keychain ?? OLD, committed: false, aborted: false };
  const remoteDefaults: Record<string, (args: string[]) => { code: number; stdout: string; stderr?: string }> = {
    stage: () => ({ code: 0, stdout: stageOutput() }),
    preflight: () => ({ code: 0, stdout: `✓ replacement preflight passed for plan '${PLAN}' at 2026-12-20T10:01:00Z\n` }),
    commit: () => {
      state.committed = true;
      return { code: 0, stdout: `✓ committed plan '${PLAN}'; active replacement 'gateway-owner-r4'\n  retired: gateway-owner-r3\n` };
    },
    abort: () => {
      state.aborted = true;
      return { code: 0, stdout: `✓ aborted plan '${PLAN}'; prior credential set remains active\n` };
    },
    rotations: () => ({
      code: 0,
      stdout: "PLAN                  LOGICAL            REPLACEMENT          STATUS     PREFLIGHT\n" +
        `${PLAN}        gateway-owner      gateway-owner-r4     ${state.committed ? "committed" : "staged"}  2026-12-20T10:01:00Z\n`,
    }),
    list: () => ({
      code: 0,
      stdout: "ALIAS                LOGICAL          TIER   SCOPE ...\n" +
        "gateway-owner-r4     gateway-owner    owner  admin      60      200000    2000000   2    2027-01-19T10:00:00.000Z \n",
    }),
  };
  const remote = { ...remoteDefaults, ...overrides.remote };
  const run = async (command: string, args: string[], options: { input?: string; env?: Record<string, string>; timeoutMs?: number } = {}) => {
    calls.push({ command, args, input: options.input ?? "", env: options.env, timeoutMs: options.timeoutMs });
    if (command === "tailscale") return { code: 0, stdout: "100.64.0.10\n", stderr: "" };
    if (command === "security") return { code: 0, stdout: `${state.keychain}\n`, stderr: "" };
    if (command === "/usr/bin/security") {
      const token = (options.input ?? "").trim().split(" ").pop()!;
      if (overrides.storeFails?.(token)) return { code: 1, stdout: "", stderr: "store failed" };
      state.keychain = token;
      return { code: 0, stdout: "", stderr: "" };
    }
    if (command === "ssh") {
      const sub = args[args.indexOf("sudo -n /bin/sh -s --") + 2];
      const handler = remote[sub];
      if (!handler) throw new Error(`unexpected remote ${sub}`);
      const result = handler(args);
      return { stderr: "", ...result };
    }
    if (command === "/opt/m5-auth") {
      const accepted = overrides.authCheck ? overrides.authCheck(args) : state.keychain === NEW ? 0 : 4;
      return { code: accepted, stdout: "", stderr: "" };
    }
    throw new Error(`unexpected command ${command}`);
  };
  const fetches: Array<{ url: string; token: string }> = [];
  const accepted = overrides.accepted ?? ((_url, token, phase) => {
    if (token === NEW) return 200;
    if (token === OLD) return phase.committed ? 401 : 200;
    return 401;
  });
  const fetch = async (url: string, init: { headers: Record<string, string> }) => {
    const token = init.headers.authorization.replace(/^Bearer /, "");
    fetches.push({ url, token });
    const status = accepted(url, token, { committed: state.committed });
    if (status === "throw") throw new Error("network");
    return { status, body: { cancel: async () => {} } };
  };
  return { calls, state, run, fetch, fetches };
}

function rotate(h: ReturnType<typeof harness>) {
  return rotateOwnerKey({
    sshTarget: "magnus@m5",
    profileConfig: { publicGatewayUrl: PUBLIC },
    authHelper: "/opt/m5-auth",
    run: h.run,
    fetch: h.fetch,
  });
}

function remoteSubcommands(calls: Call[]) {
  return calls
    .filter((call) => call.command === "ssh")
    .map((call) => call.args.slice(call.args.indexOf("sudo -n /bin/sh -s --") + 2).join(" "));
}

describe("m5 rotate-owner overlap ceremony (INFER-602)", () => {
  it("stages, proves both paths, updates Keychain, commits and proves the retired key is rejected", async () => {
    const h = harness();
    const summary = await rotate(h);

    expect(summary).toEqual({
      logical_alias: "gateway-owner",
      plan: PLAN,
      replacement_alias: "gateway-owner-r4",
      retired_aliases: ["gateway-owner-r3"],
      m5_auth_check: { public: 0, tailnet: 0 },
      retired_probe: { public: 401, tailnet: 401 },
      expires_at: "2027-01-19T10:00:00.000Z",
      status: "rotated",
      steps: expect.any(Array),
    });
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain(OLD);
    expect(serialized).not.toContain(NEW);
    expect(h.state.keychain).toBe(NEW);
    expect(remoteSubcommands(h.calls)).toEqual([
      "stage --alias gateway-owner --tier owner --scope admin --overlap 3600",
      `preflight --plan ${PLAN}`,
      `commit --plan ${PLAN}`,
      "list",
    ]);
    // Credentials never appear in any argv; the Keychain update uses -U and stdin only.
    for (const call of h.calls) {
      expect(call.args.join(" ")).not.toContain(OLD);
      expect(call.args.join(" ")).not.toContain(NEW);
    }
    const store = h.calls.find((call) => call.command === "/usr/bin/security")!;
    expect(store.args).toEqual(["-i"]);
    expect(store.input).toBe(`add-generic-password -U -a gateway-owner -s gille-inference -w ${NEW}\n`);
    // Keychain steps leave the owner time to answer a macOS access dialog.
    expect(store.timeoutMs).toBe(180_000);
    expect(h.calls.find((call) => call.command === "security")!.timeoutMs).toBe(180_000);
    // Both m5-auth checks run against the profile's public base and the default Keychain item.
    const checks = h.calls.filter((call) => call.command === "/opt/m5-auth");
    expect(checks.map((call) => call.args)).toEqual([["--check"], ["--check", "--tailnet"]]);
    expect(checks[0].env?.M5_GATEWAY_URL).toBe(PUBLIC);
    expect(checks[0].env?.GILLE_KEYCHAIN_ACCOUNT).toBeUndefined();
    // The retired key was probed on both paths after commit.
    expect(h.fetches.filter((f) => f.token === OLD).map((f) => f.url)).toEqual([
      `${PUBLIC}/v1/capabilities/learning-task`,
      `${TAILNET}/v1/capabilities/learning-task`,
      `${PUBLIC}/v1/capabilities/learning-task`,
      `${TAILNET}/v1/capabilities/learning-task`,
    ]);
  });

  it("refuses to stage when the current credential is not accepted on one path", async () => {
    const h = harness({ accepted: (url) => (url.startsWith(TAILNET) ? 401 : 200) });
    await expect(rotate(h)).rejects.toMatchObject({ code: "current_credential_not_accepted" });
    expect(remoteSubcommands(h.calls)).toEqual([]);
    expect(h.state.keychain).toBe(OLD);
  });

  it("aborts without touching Keychain when the replacement is rejected", async () => {
    const h = harness({ accepted: (_url, token) => (token === OLD ? 200 : 401) });
    await expect(rotate(h)).rejects.toMatchObject({ code: "replacement_probe_failed_aborted" });
    expect(h.state.aborted).toBe(true);
    expect(h.state.keychain).toBe(OLD);
    expect(h.calls.some((call) => call.command === "/usr/bin/security")).toBe(false);
  });

  it("aborts when stage output does not carry exactly one credential", async () => {
    const h = harness({ remote: { stage: () => ({ code: 0, stdout: stageOutput("no-token-here") }) } });
    const error = await rotate(h).catch((e) => e);
    expect(error).toMatchObject({ code: "stage_output_invalid_aborted" });
    expect(h.state.aborted).toBe(true);
  });

  it("aborts when preflight fails", async () => {
    const h = harness({ remote: { preflight: () => ({ code: 1, stdout: "", stderr: "no proof" }) } });
    await expect(rotate(h)).rejects.toMatchObject({ code: "preflight_failed_aborted" });
    expect(h.state.keychain).toBe(OLD);
  });

  it("restores the prior Keychain value and aborts when an m5-auth check fails", async () => {
    const h = harness({ authCheck: (args) => (args.includes("--tailnet") ? 3 : 0) });
    const error = await rotate(h).catch((e) => e);
    expect(error).toMatchObject({ code: "m5_auth_check_failed_aborted" });
    expect(error.message).not.toContain(OLD);
    expect(error.message).not.toContain(NEW);
    expect(h.state.keychain).toBe(OLD);
    expect(h.state.aborted).toBe(true);
    expect(h.state.committed).toBe(false);
  });

  it("restores and aborts when commit fails and the keystore shows the plan still staged", async () => {
    const h = harness({ remote: { commit: () => ({ code: 1, stdout: "", stderr: "rolled back" }) } });
    await expect(rotate(h)).rejects.toMatchObject({ code: "commit_failed_aborted" });
    expect(h.state.keychain).toBe(OLD);
    expect(h.state.aborted).toBe(true);
  });

  it("accepts a commit with lost output only when the keystore reports the plan committed", async () => {
    let state: { committed: boolean } | undefined;
    const h = harness({
      remote: {
        commit: () => {
          state!.committed = true;
          return { code: 255, stdout: "", stderr: "connection closed" };
        },
      },
    });
    state = h.state;
    const summary = await rotate(h);
    expect(summary.status).toBe("rotated");
    expect(h.state.keychain).toBe(NEW);
    expect(h.state.aborted).toBe(false);
    expect(remoteSubcommands(h.calls)).toContain("rotations");
  });

  it("never infers commit from a retired-key 401 when plan state is unreadable", async () => {
    const h = harness({
      remote: {
        commit: () => ({ code: 255, stdout: "", stderr: "connection closed" }),
        rotations: () => ({ code: 255, stdout: "", stderr: "connection closed" }),
      },
      // Even a 401 for the old key on both paths must not count as proof of commit.
      accepted: (_url, token, phase) => (token === OLD && phase.committed ? 401 : token === OLD ? 200 : 200),
    });
    const error = await rotate(h).catch((e) => e);
    expect(error).toMatchObject({ code: "commit_unknown" });
    expect(error.message).toContain(PLAN);
    expect(error.message).not.toContain(NEW);
    // The replacement is valid committed or staged, so it stays; nothing is aborted blindly.
    expect(h.state.keychain).toBe(NEW);
    expect(h.state.aborted).toBe(false);
  });

  it("keeps the committed replacement when the retired key is still accepted but the replacement works on both paths", async () => {
    const h = harness({ accepted: () => 200 });
    const error = await rotate(h).catch((e) => e);
    expect(error).toMatchObject({ code: "retired_credential_not_rejected" });
    expect(error.message).toMatch(/Keychain keeps the committed replacement/);
    expect(h.state.keychain).toBe(NEW);
  });

  it("restores the retired key to Keychain when only it still works on both paths after commit", async () => {
    const h = harness({ accepted: (_url, token, phase) => (token === OLD ? 200 : phase.committed ? 401 : 200) });
    const error = await rotate(h).catch((e) => e);
    expect(error).toMatchObject({ code: "retired_credential_not_rejected" });
    expect(error.message).toMatch(/restored to Keychain/);
    expect(error.message).not.toContain(OLD);
    expect(h.state.keychain).toBe(OLD);
  });

  it("leaves the plan staged instead of aborting when the Keychain restore cannot be confirmed", async () => {
    const h = harness({
      authCheck: (args) => (args.includes("--tailnet") ? 3 : 0),
      storeFails: (token) => token === OLD,
    });
    const error = await rotate(h).catch((e) => e);
    expect(error).toMatchObject({ code: "m5_auth_check_failed_restore_failed" });
    expect(error.message).toContain(PLAN);
    expect(h.state.aborted).toBe(false);
    expect(h.state.keychain).toBe(NEW);
  });

  it("does not abort a still-staged plan after a failed commit when the restore fails", async () => {
    const h = harness({
      remote: { commit: () => ({ code: 1, stdout: "", stderr: "rolled back" }) },
      storeFails: (token) => token === OLD,
    });
    await expect(rotate(h)).rejects.toMatchObject({ code: "commit_failed_restore_failed" });
    expect(h.state.aborted).toBe(false);
  });

  it("reports an unconfirmed abort before Keychain changes as uncommitted with the prior key still in Keychain", async () => {
    const h = harness({
      accepted: (_url, token) => (token === OLD ? 200 : 401),
      remote: { abort: () => ({ code: 255, stdout: "", stderr: "connection closed" }) },
    });
    const error = await rotate(h).catch((e) => e);
    expect(error).toMatchObject({ code: "replacement_probe_failed_abort_unknown" });
    expect(error.message).toMatch(/prior credential \(in Keychain\) stays active/);
    expect(h.state.keychain).toBe(OLD);
  });

  it("restores and aborts when the Keychain read-back after the update does not show the replacement", async () => {
    const h = harness({ storeFails: () => false });
    // Simulate `security -i` reporting success without changing the item.
    const run = h.run;
    const swallowing = async (command: string, args: string[], options: { input?: string; timeoutMs?: number } = {}) => {
      if (command === "/usr/bin/security" && (options.input ?? "").includes(NEW)) return { code: 0, stdout: "", stderr: "" };
      return run(command, args, options);
    };
    const error = await rotateOwnerKey({
      sshTarget: "magnus@m5",
      profileConfig: { publicGatewayUrl: PUBLIC },
      authHelper: "/opt/m5-auth",
      run: swallowing,
      fetch: h.fetch,
    }).catch((e) => e);
    expect(error).toMatchObject({ code: "keychain_store_failed_aborted" });
    expect(h.state.keychain).toBe(OLD);
    expect(h.state.aborted).toBe(true);
  });

  it("parses plan status from the sanitized rotations table", () => {
    const table = "PLAN                  LOGICAL            REPLACEMENT          STATUS     PREFLIGHT\n" +
      "rot_aaaaaaaaaaaaaaaa  gateway-owner      gateway-owner-r4     committed  2026-12-20T10:01:00Z\n" +
      "rot_bbbbbbbbbbbbbbbb  hugin              hugin-r4             staged     pending\n";
    expect(planStatusFromRotations(table, "rot_aaaaaaaaaaaaaaaa")).toBe("committed");
    expect(planStatusFromRotations(table, "rot_bbbbbbbbbbbbbbbb")).toBe("staged");
    expect(planStatusFromRotations(table, "rot_cccccccccccccccc")).toBeUndefined();
  });

  it("validates the overlap bounds", () => {
    expect(parseOverlapSeconds(undefined)).toBe(3600);
    expect(parseOverlapSeconds("600")).toBe(600);
    expect(() => parseOverlapSeconds("59")).toThrow(/between 60 and 86400/);
    expect(() => parseOverlapSeconds("86401")).toThrow(/between 60 and 86400/);
    expect(() => parseOverlapSeconds("1e3")).toThrow(/between 60 and 86400/);
  });
});

describe("m5 rotate-owner CLI wiring", () => {
  const sink = () => {
    let text = "";
    return { write: (chunk: string) => { text += chunk; return true; }, get text() { return text; } };
  };

  it("passes the selected profile and flags to the rotator and prints only the summary", async () => {
    const output = sink();
    const error = sink();
    let received: Record<string, unknown> | undefined;
    const code = await main(
      ["--profile", "codex", "--m5-host", "m5", "--auth-helper", "/opt/m5-auth", "--overlap", "900", "--yubikey", "backup", "rotate-owner"],
      {
        output,
        error,
        configLoader: () => ({ version: 1, profiles: { codex: { publicGatewayUrl: PUBLIC } } }),
        ownerRotator: async (options: Record<string, unknown>) => {
          received = options;
          return { status: "rotated", replacement_alias: "gateway-owner-r4" };
        },
      },
    );
    expect(code).toBe(0);
    expect(received).toMatchObject({ sshTarget: "m5", authHelper: "/opt/m5-auth", overlapSeconds: 900, yubikey: "backup" });
    expect(JSON.parse(output.text)).toEqual({ status: "rotated", replacement_alias: "gateway-owner-r4" });
  });

  it("rejects a relative auth helper and --overlap on other commands before any I/O", async () => {
    const run = (argv: string[]) => main(argv, {
      output: sink(),
      error: sink(),
      configLoader: () => { throw new Error("config must not load"); },
      ownerRotator: async () => { throw new Error("must not run"); },
    });
    expect(await run(["--profile", "codex", "--m5-host", "m5", "--auth-helper", "m5-auth", "rotate-owner"])).not.toBe(0);
    expect(await run(["--profile", "codex", "--overlap", "900", "doctor"])).not.toBe(0);
    expect(await run(["--profile", "codex", "--auth-helper", "/opt/m5-auth", "rotate-owner"])).not.toBe(0);
    expect(await run(["--profile", "codex", "--yubikey", "backup", "doctor"])).not.toBe(0);
    expect(await run(["--profile", "codex", "--m5-host", "m5", "--auth-helper", "/opt/m5-auth", "--yubikey", "spare", "rotate-owner"])).not.toBe(0);
  });
});

describe("Keychain store via security -i (INFER-602)", () => {
  it("refuses values that would need quoting on the security -i command line", async () => {
    const { storeKeychainCredential } = await import("../client/m5-provision.mjs");
    const calls: string[] = [];
    const run = async (command: string) => { calls.push(command); return { code: 0, stdout: "", stderr: "" }; };
    for (const bad of ["hs_owner_a b", "hs_owner_a\n-w x", "hs_owner_\"x\"", "not-a-key", ""]) {
      await expect(storeKeychainCredential(run, "gateway-owner", bad, { update: true })).rejects.toMatchObject({ code: "keychain_store_invalid" });
    }
    await expect(storeKeychainCredential(run, "bad account", NEW)).rejects.toMatchObject({ code: "keychain_store_invalid" });
    expect(calls).toEqual([]);
  });

  it("redacts the value from a failed store's diagnostics", async () => {
    const { storeKeychainCredential } = await import("../client/m5-provision.mjs");
    const run = async () => ({ code: 1, stdout: "", stderr: `security> add-generic-password -w ${NEW}: failed` });
    const error = await storeKeychainCredential(run, "gateway-owner", NEW, { update: true }).catch((e: Error) => e);
    expect(String(error.message)).not.toContain(NEW);
  });
});
