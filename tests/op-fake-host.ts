/**
 * A fake M5 for the INFER-577 operator tool tests: fake sudo, fake systemd, a fake gateway key
 * store and maintenance window, a fake gate B runner, and crash injection at any host call.
 * Every minted key and several unexpected outputs carry CANARY, which must never reach stdout,
 * the journal, the receipt or the state.
 */
import type { CommandResult, OpHost, RunOptions } from "../src/homeserver/op/host.js";

export const CANARY = "hs_owner_CANARYzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz";
export const SHA = "a".repeat(40);
export const LIVE = "b".repeat(40);
export const CONFIG_SHA = "c".repeat(64);
export const HOME = "/home/magnus";
export const REPO = "/home/magnus/repos/gille-inference";
export const NODE = "/usr/bin/node";

export interface FakeUnit {
  activeState: string;
  subState: string;
  result: string;
  timeoutStop: string;
  argv: string[];
}

interface FakeKey {
  scope: string;
  status: "active" | "expired" | "revoked";
  expiresAt: string;
  secret: string;
}

export class InjectedCrash extends Error {}

export class FakeM5 implements OpHost {
  readonly home = HOME;
  readonly user = "magnus";
  readonly uid = 1000;
  t = Date.parse("2026-12-11T02:00:00Z");
  out: string[] = [];
  files = new Map<string, { text: string; mode: number }>();
  units = new Map<string, FakeUnit>();
  keys = new Map<string, FakeKey>();
  keyFiles = new Map<string, string>();
  runDirs = new Set<string>();
  windowActive = false;
  running: Array<{ model: string; state: string }> = [{ model: "qwen3-30b-instruct", state: "ready" }];
  locks = new Set<string>();
  sudo = false;
  sudoValidations = 0;
  /** After this many `git rev-parse` calls the checkout reports another commit (null = never). */
  headMovesAfter: number | null = null;
  revParses = 0;
  stageFails: "tar" | null = null;
  chmods: string[] = [];
  answer: string | null = "gate-b";
  gatewayPid = 100;
  mintMode: "ok" | "chdir" | "fail" | "invalid" | "agent-scope" = "ok";
  dryRunExtra: Record<string, unknown> = {};
  calls = 0;
  crashAt: number | null = null;
  rootCommands: string[][] = [];
  revokedBySelf = false;

  constructor() {
    this.files.set("/home/magnus/home-server-eval/.deployed-commit", { text: `${LIVE}\n`, mode: 0o644 });
    this.files.set("/proc/meminfo", { text: "MemTotal: 134000000 kB\nMemAvailable: 60000000 kB\n", mode: 0o444 });
    this.files.set("/proc/vmstat", { text: "oom_kill 0\n", mode: 0o444 });
    this.files.set(`${REPO}/package-lock.json`, {
      text: JSON.stringify({ packages: { "": {}, "node_modules/tsx": { version: "4.19.0" }, "node_modules/@esbuild/aix": { version: "1.0.0", optional: true } } }),
      mode: 0o644,
    });
    this.files.set(`${REPO}/node_modules/tsx/package.json`, { text: JSON.stringify({ version: "4.19.0" }), mode: 0o644 });
  }

  private tick(): void {
    this.calls += 1;
    if (this.crashAt !== null && this.calls === this.crashAt) throw new InjectedCrash(`crash at ${this.calls}`);
  }

  now(): number {
    return this.t;
  }

  async sleep(ms: number): Promise<void> {
    this.t += ms;
    this.onSleep?.();
  }

  onSleep: (() => void) | null = null;

  async sudoValidate(): Promise<boolean> {
    this.tick();
    this.sudo = true;
    this.sudoValidations += 1;
    return true;
  }

  async sudoForget(): Promise<void> {
    this.sudo = false;
  }

  readText(path: string): string | null {
    return this.files.get(path)?.text ?? null;
  }

  writePrivate(path: string, text: string): void {
    this.files.set(path, { text, mode: 0o600 });
  }

  appendPrivate(path: string, text: string): void {
    const cur = this.files.get(path)?.text ?? "";
    this.files.set(path, { text: cur + text, mode: 0o600 });
  }

  ensurePrivateDir(path: string): void {
    this.files.set(path, { text: "", mode: 0o700 });
  }

  mode(path: string): number | null {
    return this.files.get(path)?.mode ?? null;
  }

  list(dir: string): string[] {
    const prefix = `${dir}/`;
    const names = new Set<string>();
    for (const p of this.files.keys()) if (p.startsWith(prefix)) names.add(p.slice(prefix.length).split("/")[0]!);
    return [...names].sort();
  }

  remove(path: string): void {
    for (const p of [...this.files.keys()]) if (p === path || p.startsWith(`${path}/`)) this.files.delete(p);
  }

  tryLock(path: string): boolean {
    if (this.locks.has(path)) return false;
    this.locks.add(path);
    return true;
  }

  unlock(path: string): void {
    this.locks.delete(path);
  }

  async getJson(): Promise<{ status: number; body: unknown }> {
    this.tick();
    return { status: 200, body: { running: this.running } };
  }

  async ask(): Promise<string | null> {
    return this.answer;
  }

  print(line: string): void {
    this.out.push(line);
  }

  // ── world helpers ────────────────────────────────────────────────────────────────────────

  activeKeys(): string[] {
    return [...this.keys.entries()].filter(([, k]) => k.status === "active" && Date.parse(k.expiresAt) > this.t).map(([a]) => a);
  }

  activeUnits(): string[] {
    return [...this.units.entries()].filter(([, u]) => u.activeState === "active" || u.activeState === "activating").map(([n]) => n);
  }

  /** Everything the tool wrote or printed, for the canary check. */
  everythingVisible(): string {
    const written = [...this.files.entries()].filter(([p]) => p.startsWith(`${HOME}/m5-op`)).map(([, f]) => f.text);
    return [...this.out, ...written].join("\n");
  }

  protected outRootOf(unit: FakeUnit): string | null {
    const i = unit.argv.indexOf("--out-root");
    return i < 0 ? null : unit.argv[i + 1]!;
  }

  /** The fake runner finishes: measures, restores, releases and (optionally) revokes itself. */
  completeRunner(unitName: string, options: { clean?: boolean; selfRevoke?: boolean } = {}): void {
    const unit = this.units.get(unitName)!;
    const clean = options.clean ?? true;
    const outRoot = this.outRootOf(unit)!;
    const alias = (unit.argv.find((a) => a.startsWith("Environment=GATE_B_KEY_ALIAS=")) ?? "").split("=")[2] ?? "";
    if (clean) {
      this.windowActive = false;
      this.running = [{ model: "qwen3-30b-instruct", state: "ready" }];
      if (options.selfRevoke !== false && this.keys.has(alias)) {
        this.keys.get(alias)!.status = "revoked";
        this.revokedBySelf = true;
      }
    }
    const dir = `${outRoot}/2026-12-11T02-00-05-000Z`;
    this.files.set(`${dir}/receipt.json`, {
      text: JSON.stringify({
        windowClosed: clean,
        keySelfRevoked: clean && options.selfRevoke !== false,
        startError: null,
        closeError: clean ? null : "maintenance window retained until server expiry",
        restored: "qwen3-30b-instruct",
        outcome: { aborted: clean ? null : "interrupted by SIGTERM", safeToRelease: clean, recovery: { verified: clean } },
      }),
      mode: 0o600,
    });
    this.files.set(`${dir}/summary.md`, { text: `## Gate B calibration\n\n| Model | Loads |\n| --- | --- |\n| gpt-oss-120b | 5 |\n${CANARY}\n`, mode: 0o600 });
    unit.activeState = "inactive";
    unit.subState = "dead";
    unit.result = clean ? "success" : "exit-code";
  }

  // ── commands ─────────────────────────────────────────────────────────────────────────────

  async run(command: string, args: readonly string[], options: RunOptions = {}): Promise<CommandResult> {
    this.tick();
    const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });
    if (options.root === true) {
      if (!this.sudo) return { code: 1, stdout: "", stderr: "sudo: a password is required" };
      this.rootCommands.push([command, ...args]);
    }
    if (command === "git") {
      const sub = args[2];
      if (sub === "status") return ok("");
      if (sub === "rev-parse") {
        this.revParses += 1;
        return ok(`${this.headMovesAfter !== null && this.revParses > this.headMovesAfter ? "b".repeat(40) : SHA}\n`);
      }
      return ok("");
    }
    if (command === "systemctl") return this.systemctl(args, options);
    if (command === "journalctl") return ok(`[gate-b 2026-12-11T02:00:01.000Z] step 1/30 cycle gpt-oss-120b\nkey=${CANARY}\n`);
    if (command === "grep") {
      if (args[2]!.endsWith("config.yaml")) return ok('  "qwen3-30b-instruct":\n  "gpt-oss-120b":\n');
      return ok(`HOMESERVER_HOST_MEMORY_MODEL_BUDGETS_GIB=gpt-oss-120b:70\nHOMESERVER_HOST=127.0.0.1\nHOMESERVER_PORT=8080\nHOMESERVER_ADMIN=${CANARY}\n`);
    }
    if (command === "sha256sum") return ok(`${CONFIG_SHA}  /etc/gille-inference/llama-swap/config.yaml\n`);
    if (command === "ss") {
      return ok([
        `LISTEN 0 511 127.0.0.1:8080 0.0.0.0:* users:(("node",pid=${this.gatewayPid + 1},fd=20))`,
        `LISTEN 0 511 127.0.0.1:8091 0.0.0.0:* users:(("llama-swap",pid=200,fd=3))`,
      ].join("\n"));
    }
    if (command === "cat") {
      if (args[0] === `/proc/${this.gatewayPid + 1}/cgroup`) return ok("0::/system.slice/home-gateway.service\n");
      if (args[0] === "/proc/200/cgroup") return ok("0::/system.slice/llama-swap.service\n");
      return { code: 1, stdout: "", stderr: "" };
    }
    // INFER-656 staging: git archive + tar copy the checkout's tracked files, cp -a copies a tree.
    if (command === "tar" && args[0] === "-xf" && args[2] === "-C") {
      if (this.stageFails === "tar") return { code: 2, stdout: "", stderr: "tar: error" };
      for (const [path, f] of [...this.files.entries()]) {
        if (path.startsWith(`${REPO}/`) && !path.startsWith(`${REPO}/node_modules/`)) this.files.set(`${args[3]}${path.slice(REPO.length)}`, { ...f });
      }
      return ok("");
    }
    if (command === "cp" && args[0] === "-a") {
      for (const [path, f] of [...this.files.entries()]) {
        if (path.startsWith(`${args[1]}/`)) this.files.set(`${args[2]}${path.slice(args[1]!.length)}`, { ...f });
      }
      return ok("");
    }
    if (command === "chmod") {
      this.chmods.push(args.join(" "));
      return ok("");
    }
    if (command === "/bin/sh") return this.rootScript(args.slice(2));
    if (command === "systemd-run") return this.systemdRun(args);
    throw new Error(`unexpected command ${command} ${args.join(" ")}`);
  }

  private systemctl(args: readonly string[], options: RunOptions): CommandResult {
    const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });
    if (args[0] === "--version") return ok("systemd 258 (258.2-1ubuntu1)\n+PAM\n");
    if (args[0] === "list-units" || args[0] === "list-timers") return ok("");
    if (args[0] === "show") {
      const name = args[1]!;
      if (["home-gateway.service", "llama-swap.service", "cloudflared.service"].includes(name)) {
        return ok(`LoadState=loaded\nActiveState=active\nSubState=running\nResult=success\nMainPID=${name === "home-gateway.service" ? this.gatewayPid : 300}\nTimeoutStopUSec=1min 30s\n`);
      }
      const u = this.units.get(name);
      if (u === undefined) return ok("LoadState=not-found\nActiveState=inactive\nSubState=dead\nResult=success\nMainPID=0\n");
      return ok(`LoadState=loaded\nActiveState=${u.activeState}\nSubState=${u.subState}\nResult=${u.result}\nMainPID=${u.activeState === "active" ? 999 : 0}\nTimeoutStopUSec=${u.timeoutStop}\n`);
    }
    if (args[0] === "stop" && options.root === true) {
      const name = args[args.length - 1]!;
      const u = this.units.get(name);
      if (u !== undefined && u.activeState === "active") {
        if (name.endsWith("-dryrun.service")) {
          u.activeState = "inactive";
          u.subState = "dead";
        } else this.completeRunner(name, { clean: true });
      }
      return ok("");
    }
    if (args[0] === "reset-failed" && options.root === true) {
      const name = args[1] === "--" ? args[2] : args[1];
      if (!name || args[1] !== "--") throw new Error("systemctl reset-failed must pass -- <unit>");
      const u = this.units.get(name);
      if (u !== undefined && u.activeState === "failed") {
        u.activeState = "inactive";
        u.subState = "dead";
        u.result = "success";
      }
      return ok("");
    }
    throw new Error(`unexpected systemctl ${args.join(" ")}`);
  }

  protected keyFileFor(argv: readonly string[]): string | null {
    const cred = argv.find((a) => a.startsWith("LoadCredential="));
    return cred === undefined ? null : cred.split(":")[1]!;
  }

  protected systemdRun(args: readonly string[]): CommandResult {
    const unitArg = args.find((a) => a.startsWith("--unit="))!.slice("--unit=".length);
    const keyFile = this.keyFileFor(args);
    const secret = keyFile === null ? undefined : this.keyFiles.get(keyFile);
    const alias = [...this.keys.entries()].find(([, k]) => k.secret === secret)?.[0];
    const key = alias === undefined ? undefined : this.keys.get(alias);
    if (args.includes("--pipe")) {
      const status = key === undefined || key.status !== "active" ? 401 : key.scope === "maintenance" ? 200 : 403;
      const report = {
        dryRun: true,
        backendRequests: 0,
        gatewayRequests: 1,
        ready: status === 200 && !this.windowActive,
        problems: status === 200 ? [] : [`the key is not maintenance scope (HTTP ${status})`],
        keyCheck: { httpStatus: status, admin: status === 200, windowActive: status === 200 ? this.windowActive : null, error: null },
        plan: { steps: [], loads: 19, unbudgeted: ["qwen3-30b-instruct"], roster: ["qwen3-30b-instruct", "gpt-oss-120b"] },
        liveConfigSha256: CONFIG_SHA,
        liveRelease: LIVE,
        runnerRelease: SHA,
        gatewayOrigin: "http://127.0.0.1:8080",
        protected: ["home-gateway.service", "llama-swap.service", "cloudflared.service"].map((unit) => ({ unit, activeState: "active" })),
        usableGiB: 57.2,
        oomKill: 0,
        uid: 1000,
        ...this.dryRunExtra,
      };
      return { code: report.ready ? 0 : 1, stdout: JSON.stringify(report, null, 2), stderr: `debug ${CANARY}\n` };
    }
    if (this.units.has(`${unitArg}.service`)) return { code: 1, stdout: "", stderr: "Unit already exists" };
    if (secret === undefined) return { code: 1, stdout: "", stderr: "LoadCredential source missing" };
    this.units.set(`${unitArg}.service`, { activeState: "active", subState: "running", result: "success", timeoutStop: "16min", argv: [...args] });
    this.windowActive = true;
    this.running = [];
    return { code: 0, stdout: "", stderr: "" };
  }

  private rootScript(args: readonly string[]): CommandResult {
    const ok = (stdout: string): CommandResult => ({ code: 0, stdout: `${stdout}\n`, stderr: "" });
    const [op, ...rest] = args;
    if (op === "mint") {
      const [runId, alias, scope, ttl, name] = rest as [string, string, string, string, string];
      if (this.gatewayPid <= 0) return ok("OP_RESULT=GATEWAY_NO_PID");
      this.runDirs.add(runId);
      if (this.mintMode === "chdir") return ok("OP_RESULT=KEY_MINT_CHDIR");
      if (this.mintMode === "fail") return ok("OP_RESULT=KEY_MINT_FAILED");
      const secret = `${CANARY}${alias}`;
      this.keys.set(alias, {
        scope: this.mintMode === "agent-scope" ? "agent" : scope,
        status: "active",
        expiresAt: new Date(this.t + Number(ttl) * 1000).toISOString(),
        secret,
      });
      if (this.mintMode === "invalid") return ok("OP_RESULT=KEY_OUTPUT_INVALID");
      this.keyFiles.set(`/run/m5-op/${runId}/${name}`, secret);
      return ok("OP_RESULT=OK");
    }
    if (op === "revoke") {
      const k = this.keys.get(rest[0]!);
      if (k === undefined || k.status !== "active") return ok("OP_RESULT=ABSENT");
      k.status = "revoked";
      return ok("OP_RESULT=REVOKED");
    }
    if (op === "inventory") {
      const keys = [
        // Same shape as the root script's op inventory (alias, scope, expiresAt, revokedAt). The
        // non-op row with a hash proves the broker drops everything that is not op-*.
        { alias: "cloud-claude", scope: "ask", expiresAt: null, revokedAt: null, keyHash: CANARY },
        ...[...this.keys.entries()].map(([alias, k]) => ({
          alias,
          scope: k.scope,
          expiresAt: k.expiresAt,
          revokedAt: k.status === "revoked" ? new Date(this.t).toISOString() : null,
        })),
      ];
      return { code: 0, stdout: JSON.stringify({ keys }), stderr: "" };
    }
    if (op === "has-key") return ok(this.keyFiles.has(`/run/m5-op/${rest[0]}/${rest[1]}`) ? "OP_RESULT=PRESENT" : "OP_RESULT=MISSING");
    if (op === "remove-key") {
      this.keyFiles.delete(`/run/m5-op/${rest[0]}/${rest[1]}`);
      return ok("OP_RESULT=OK");
    }
    if (op === "remove-run") {
      for (const p of [...this.keyFiles.keys()]) if (p.startsWith(`/run/m5-op/${rest[0]}/`)) this.keyFiles.delete(p);
      this.runDirs.delete(rest[0]!);
      return ok("OP_RESULT=OK");
    }
    if (op === "list-runs") return ok([...this.runDirs, "OP_RESULT=OK"].join("\n"));
    if (op === "snapshot-config") return ok(`OP_SHA256=${CONFIG_SHA}\n  "qwen3-30b-instruct":\n  "gpt-oss-120b":\nOP_RESULT=OK`);
    return ok("OP_RESULT=BAD_ARGS");
  }

  /** Simulate a reboot: /run is gone, units and windows are gone. */
  reboot(): void {
    this.keyFiles.clear();
    this.runDirs.clear();
    this.units.clear();
    this.windowActive = false;
    this.locks.clear();
  }
}
