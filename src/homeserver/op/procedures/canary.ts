/**
 * Release canary as a guided operator procedure (INFER-592; first use INFER-583, LFM3-1.7B).
 *
 * One command for the owner: `npm run op -- canary run`. The engine verifies the checkout, mints a
 * short-lived maintenance key, dry-runs the runner as the unit's user and environment (without the GPU groups), asks for one typed
 * confirmation, starts the unit, waits for it and finishes (verify, revoke) in the same command.
 * The runner (scripts/release-canary.ts) opens the exclusive maintenance window itself, runs the
 * arms of the reviewed config deploy/canary/current.json against a transient loopback llama-server,
 * stops it, and releases the window only once the server is proven gone. The tool never loads a
 * model in llama-swap and never changes the roster, the gateway configuration or production keys.
 *
 * Lifetimes (start = moment of confirmation, 90-minute window):
 *   RuntimeMaxSec 1h20m + TimeoutStopSec 5min (+ ≤ 60 s late start)  <  gateway fence (ends ≤ 3 min
 *   before the window end, verified against the granted expiresAt)  <  window end  <  key expiry.
 * The runner leaves the last 15 minutes of the fence for cleanup; unitRuntimeMaxSeconds() in
 * release-canary.ts holds the arithmetic.
 */
import { join } from "node:path";

import { lockMismatches } from "../checkout.js";
import { listRuns, openRun, opRoot, saveState } from "../state.js";
import { GATE_B_LIMITS, gatewayOriginFromEnv, parseHostSample } from "../../gate-b-calibration.js";
import { CANARY_LIMITS, CANARY_STOP_TIMEOUT_SECONDS, parseCanaryConfig, startFloorViolation, unitRuntimeMaxSeconds, type CanaryConfig } from "../../release-canary.js";
import type { ErrorEntry } from "../errors.js";
import { OpError } from "../errors.js";
import type { CommandResult } from "../host.js";
import { swedishTime, v } from "../journal.js";
import type { DryRunReport, FinishReport, PlanStep, Procedure, ProcedureContext } from "../procedure.js";
import { showUnit, type UnitSpec } from "../systemd.js";
import { listenerPids, PROTECTED_UNITS } from "./gate-b.js";

export interface CanaryPaths {
  gatewayEnv: string;
  /** The gateway's live tree; its `.deployed-commit` is an approval fact (INFER-655). */
  liveTree: string;
  proc: string;
  config: string;
  /** True when the caller explicitly passed `--config <name>` (INFER-645). */
  explicitConfig?: boolean;
}

export const DEFAULT_CANARY_PATHS: CanaryPaths = {
  gatewayEnv: "/etc/gille-inference/gateway/gateway.env",
  liveTree: "/home/magnus/home-server-eval",
  proc: "/proc",
  config: "deploy/canary/current.json",
};

/** Only the listener and the GPU device: no budgets, no secrets. */
export const CANARY_INPUTS_PATTERN = "^(HOMESERVER_GPU_SERVING_PCI_ADDRESS|HOMESERVER_HOST|HOMESERVER_PORT)=";

/** The longest window a config may ask for; the unit's lifetimes follow the config's own window. */
export const WINDOW_SECONDS = CANARY_LIMITS.maxWindowSeconds;
export const STOP_TIMEOUT_SECONDS = CANARY_STOP_TIMEOUT_SECONDS;
export { unitRuntimeMaxSeconds };
export const RUNTIME_MAX_SECONDS = unitRuntimeMaxSeconds(WINDOW_SECONDS);
export const KEY_MARGIN_SECONDS = 15 * 60;
export const KEY_TTL_SECONDS = 9000;

export const CANARY_ERRORS: Record<string, ErrorEntry> = {
  CONFIG_INVALID: { meaning: "Den valda canary-configen saknas eller är ogiltig.", next: "Stanna och lämna felet till en agent; configen granskas i en PR." },
  CONFIG_MISMATCH: { meaning: "En pågående canary-körning är bunden till en annan config än den som angavs.", next: "Kör utan --config för att återuppta samma körning, eller avsluta/avbryt den först." },
  PROTECTED_UNIT_DOWN: { meaning: "En skyddad tjänst (home-gateway, llama-swap, cloudflared) är inte aktiv.", next: "Canaryn körs bara på en frisk box. Kontrollera tjänsten och kör `run` igen." },
  MEMORY_LOW: { meaning: "Mindre användbart minne än configens startgolv (minst 8 GiB) just nu.", next: "Vänta tills minnet är ledigt (t.ex. tills llama-swap har laddat ur modeller efter sin TTL) och kör `run` igen." },
  OOM_UNREADABLE: { meaning: "oom_kill i /proc/vmstat går inte att läsa; stoppregeln kan inte bevakas.", next: "Stanna och lämna felet till en agent." },
  OTHER_CANARY_UNIT: { meaning: "En annan canary- eller gate-b-enhet är aktiv.", next: "Kör `status`; stoppa den gamla med `abort` om den är vår." },
  SNAPSHOT_FAILED: { meaning: "Gatewayens adress kunde inte läsas ut med sudo.", next: "Kontrollera att gateway.env finns och kör `run` igen." },
  SNAPSHOT_MODE: { meaning: "~/canary eller snapshotfilen har fel rättigheter efter skrivning.", next: "Kör `run` igen; upprepas felet, lämna kvittot till en agent." },
  LISTENER_MISMATCH: { meaning: "Lyssnaren på gatewayens adress (eller llama-swaps 8091) tillhör inte rätt tjänst.", next: "Stanna. Lämna kvittot till en agent; nyckeln får bara gå till gatewayens egen lyssnare." },
  STAGE_FAILED: { meaning: "Den låsta kopian av den godkända commiten kunde inte skapas eller kontrolleras; inget startades.", next: "Kör `abort` och sedan `run` igen; upprepas felet, lämna det till en agent." },
  RECEIPT_MISSING: { meaning: "Runnerns receipt.json saknas eller går inte att läsa.", next: "Kör `status` och läs journalen; kör sedan `abort` och lämna kvittot till en agent." },
};

function lines(text: string): string[] {
  return text.split("\n").filter((l) => l.trim() !== "");
}

/**
 * Snapshot the three gateway settings (never secrets) into `<dir>/gateway-inputs.env` (0700/0600)
 * and prove that the gateway's listener and llama-swap's 8091 belong to their own units, so a key
 * only ever reaches the gateway itself. Shared by the canary and roster procedures. Returns the
 * gateway origin.
 */
export async function snapshotGatewayInputs(ctx: ProcedureContext, paths: { gatewayEnv: string; proc: string }, dir: string): Promise<string> {
  ctx.host.ensurePrivateDir(dir);
  const inputs = await ctx.host.run("grep", ["-E", CANARY_INPUTS_PATTERN, paths.gatewayEnv], { root: true });
  if (inputs.code > 1) throw new OpError("SNAPSHOT_FAILED");
  // Only lines matching the fixed pattern are kept, whatever grep returned.
  const envLines = lines(inputs.stdout).filter((l) => new RegExp(CANARY_INPUTS_PATTERN).test(l));
  const envText = `${envLines.join("\n")}\n`;
  ctx.host.writePrivate(join(dir, "gateway-inputs.env"), envText);
  for (const [path, want] of [[dir, 0o700], [join(dir, "gateway-inputs.env"), 0o600]] as const) {
    if (ctx.host.mode(path) !== want) throw new OpError("SNAPSHOT_MODE", [v(path)]);
  }
  let origin: string;
  try {
    origin = gatewayOriginFromEnv(envText);
  } catch {
    throw new OpError("LISTENER_MISMATCH", ["HOMESERVER_HOST/PORT är inte loopback eller Tailscale"]);
  }
  const ss = await ctx.host.run("ss", ["-ltnpH"], { root: true });
  if (ss.code !== 0) throw new OpError("LISTENER_MISMATCH", ["ss kunde inte köras"]);
  for (const [target, unit] of [[origin, "home-gateway.service"], ["http://127.0.0.1:8091", "llama-swap.service"]] as const) {
    const pids = listenerPids(ss.stdout, target);
    if (pids.length === 0) throw new OpError("LISTENER_MISMATCH", [`ingen lyssnare på ${v(target)}`]);
    for (const pid of pids) {
      const cg = pid > 0 ? await ctx.host.run("cat", [join(paths.proc, String(pid), "cgroup")], { root: true }) : null;
      if (cg === null || cg.code !== 0 || !cg.stdout.includes(`/${unit}`)) {
        throw new OpError("LISTENER_MISMATCH", [`${v(target)} tillhör inte ${v(unit)}`]);
      }
    }
  }
  return origin;
}

function snapshotDir(ctx: { host: { home: string } }): string {
  return join(ctx.host.home, "canary");
}

/**
 * INFER-656: the run's own read-only copy of the verified commit (git archive) plus the verified
 * node_modules. Both the dry run and the live unit run from it, so a later change to the shared
 * checkout cannot change the runner or the helper scripts its arms load.
 */
export function stageDir(ctx: { host: ProcedureContext["host"]; state: { runId: string } }): string {
  return join(opRoot(ctx.host), "stage", ctx.state.runId);
}

export const STAGE_RELEASE_FILE = ".op-release";

async function removeStage(ctx: ProcedureContext): Promise<void> {
  const dir = stageDir(ctx);
  ctx.host.remove(`${dir}.tar`);
  if (ctx.host.mode(dir) === null) return;
  await ctx.host.run("chmod", ["-R", "u+w", dir], { timeoutMs: 120_000 });
  ctx.host.remove(dir);
}

/**
 * Cleanup that never blocks what must follow (key revocation, the finish report): a failure is a
 * warning line, and the next finish/abort/run tries again.
 */
async function removeStageSafely(ctx: ProcedureContext): Promise<string[]> {
  try {
    await removeStage(ctx);
    return [];
  } catch {
    return [`Varning: den låsta kopian ${v(stageDir(ctx))} kunde inte tas bort och ligger kvar; nästa canary run tar bort kopior från avslutade körningar.`];
  }
}

/** Copies (and tarballs) left by canary runs that are no longer open: removed on the next run. */
async function sweepClosedStages(ctx: ProcedureContext): Promise<void> {
  const root = join(opRoot(ctx.host), "stage");
  // Allow-list: only runs whose readable state says finished or aborted; unknown stages stay.
  const closed = new Set(listRuns(ctx.host, "canary").filter((r) => r.phase === "finished" || r.phase === "aborted").map((r) => r.runId));
  for (const name of ctx.host.list(root)) {
    const runId = name.replace(/\.tar$/, "");
    if (runId === ctx.state.runId || !closed.has(runId)) continue;
    try {
      await removeStage({ ...ctx, state: { ...ctx.state, runId } });
    } catch { /* tried again by the next run; never blocks this one */ }
  }
}

async function stageRelease(ctx: ProcedureContext): Promise<string> {
  const dir = stageDir(ctx);
  await sweepClosedStages(ctx);
  await removeStage(ctx);
  ctx.host.ensurePrivateDir(join(opRoot(ctx.host), "stage"));
  ctx.host.ensurePrivateDir(dir);
  const tar = `${dir}.tar`;
  const step = async (label: string, command: string, args: string[]): Promise<void> => {
    const res = await ctx.host.run(command, args, { timeoutMs: 10 * 60_000 });
    if (res.code !== 0) throw new OpError("STAGE_FAILED", [label]);
  };
  await step("git archive", "git", ["-C", ctx.repo, "archive", "--format=tar", "-o", tar, ctx.state.sha]);
  await step("tar", "tar", ["-xf", tar, "-C", dir]);
  ctx.host.remove(tar);
  await step("node_modules", "cp", ["-a", join(ctx.repo, "node_modules"), join(dir, "node_modules")]);
  ctx.host.writePrivate(join(dir, STAGE_RELEASE_FILE), `${ctx.state.sha}\n`);
  const mismatch = lockMismatches(ctx.host, dir, 3);
  if (mismatch.length > 0) throw new OpError("STAGE_FAILED", mismatch.map((m) => v(m)));
  await step("chmod", "chmod", ["-R", "a-w", dir]);
  return dir;
}

function outRoot(ctx: ProcedureContext): string {
  return join(ctx.host.home, "eval-runs", "canary", ctx.state.runId);
}

export function createCanaryProcedure(paths: CanaryPaths = DEFAULT_CANARY_PATHS): Procedure {
  let origin: string | null = null;
  let config: CanaryConfig | null = null;
  let activeConfigPath: string | null = null;

  const configPathOf = (ctx: { state?: ProcedureContext["state"] }): string => {
    const saved = ctx.state?.data["configPath"];
    const isLegacyOpenRun = ctx.state !== undefined
      && (ctx.state.intents.length > 0 || ctx.state.keyGeneration > 0 || Object.keys(ctx.state.data).length > 0);
    const bound = typeof saved === "string" && saved !== ""
      ? saved
      : isLegacyOpenRun ? DEFAULT_CANARY_PATHS.config : null;
    if (bound !== null) {
      if (paths.explicitConfig === true && bound !== paths.config) {
        throw new OpError("CONFIG_MISMATCH", [`körningen: ${v(bound)}`, `angiven: ${v(paths.config)}`]);
      }
      return bound;
    }
    return activeConfigPath ?? paths.config;
  };

  const readConfig = (ctx: { host: ProcedureContext["host"]; repo: string; state?: ProcedureContext["state"] }): CanaryConfig => {
    const path = configPathOf(ctx);
    const text = ctx.host.readText(join(ctx.repo, path));
    if (text === null) throw new OpError("CONFIG_INVALID", ["filen saknas"]);
    try {
      return parseCanaryConfig(text);
    } catch (err) {
      throw new OpError("CONFIG_INVALID", [v(err instanceof Error ? err.message : "ogiltig")]);
    }
  };

  /** The config's window (read in preflight, which always runs before the unit is built). */
  const windowSeconds = (): number => config?.windowSeconds ?? WINDOW_SECONDS;

  const unitFor = (ctx: ProcedureContext, mode: "dry-run" | "start"): UnitSpec => {
    const nodeDir = ctx.node.slice(0, ctx.node.lastIndexOf("/")) || "/usr/bin";
    const environment: Record<string, string> = {
      PATH: `${nodeDir}:/usr/local/bin:/usr/bin:/bin`,
      HOME: ctx.host.home,
      CANARY_GATEWAY_ENV: join(snapshotDir(ctx), "gateway-inputs.env"),
    };
    if (ctx.state.keyAlias !== null) environment["CANARY_KEY_ALIAS"] = ctx.state.keyAlias;
    // The tool_choice none mode the owner saw in the dry run; the runner stops if it changed (INFER-608).
    const toolChoiceNone = ctx.state.data["toolChoiceNone"];
    if (toolChoiceNone === "gateway" || toolChoiceNone === "raw") environment["CANARY_TOOL_CHOICE_NONE"] = toolChoiceNone;
    // INFER-655: the unit must run exactly the commit and config the dry run (and an approval) saw.
    const configSha12 = ctx.state.data["configSha12"];
    if (typeof configSha12 === "string" && /^[0-9a-f]{12}$/.test(configSha12)) environment["CANARY_APPROVED_CONFIG_SHA12"] = configSha12;
    const runtimeSha256 = ctx.state.data["runtimeBundleSha256"] ?? ctx.state.data["runtimeBinarySha256"];
    if (typeof runtimeSha256 === "string" && /^[0-9a-f]{64}$/.test(runtimeSha256)) environment["CANARY_APPROVED_RUNTIME_SHA256"] = runtimeSha256;
    environment["CANARY_APPROVED_RUNNER"] = ctx.state.sha;
    // An agent start fixes the resident set the owner approved; the runner stops on a model outside it.
    const residents = ctx.state.data["approvedResidents"];
    if (typeof residents === "string" && mode === "start") {
      environment["CANARY_APPROVED_RESIDENTS"] = residents;
      const gatewayCommit = ctx.state.data["approvedGateway"];
      if (typeof gatewayCommit === "string" && /^[0-9a-f]{40}$/.test(gatewayCommit)) environment["CANARY_APPROVED_GATEWAY"] = gatewayCommit;
    }
    const base = [ctx.node, "--import", "tsx", "scripts/release-canary.ts", "--config", configPathOf(ctx)];
    const windowEnd = typeof ctx.state.data["windowEnd"] === "string" ? ctx.state.data["windowEnd"] : "";
    return {
      name: ctx.state.runId,
      uid: ctx.host.user,
      workingDirectory: stageDir(ctx),
      environment,
      properties: [
        `RuntimeMaxSec=${unitRuntimeMaxSeconds(windowSeconds())}`,
        `TimeoutStopSec=${STOP_TIMEOUT_SECONDS}`,
        "KillMode=mixed",
        // The INFER-595 host guard removed human accounts from render/video; this unit runs as
        // the owner and its transient llama-server needs the GPU nodes (narrowed to group render).
        // The unit itself holds the verified exclusive window and proves every server stopped
        // before releasing it, which is what INFER-599 requires of a GPU envelope launcher.
        "SupplementaryGroups=render video",
      ],
      credentials: ctx.credentialPath === null ? [] : [{ name: "maintenance-key", path: ctx.credentialPath }],
      command: mode === "dry-run"
        ? [...base, "--dry-run", "--check-key"]
        : [...base, "--window-end", windowEnd, "--out-root", outRoot(ctx)],
    };
  };

  const explicitMatch = paths.explicitConfig === true ? /^deploy\/canary\/([a-z0-9][a-z0-9-]{0,63})\.json$/.exec(paths.config) : null;
  const planRunArgs = explicitMatch === null ? undefined : (["--config", explicitMatch[1]!] as const);

  return {
    name: "canary",
    title: "Release-canary (ny modell i GPU-fönster, INFER-592)",
    confirmWord: "canary",
    key: { scope: "maintenance", ttlSeconds: KEY_TTL_SECONDS, credential: "maintenance-key" },
    keyMinRemainingAtStartSeconds: RUNTIME_MAX_SECONDS + STOP_TIMEOUT_SECONDS + KEY_MARGIN_SECONDS,
    minStopTimeoutSeconds: STOP_TIMEOUT_SECONDS,
    finishAfterStart: true,
    ...(planRunArgs === undefined ? {} : { planRunArgs }),
    initialData: { configPath: paths.config },
    errors: CANARY_ERRORS,

    planSteps: (ctx) => {
      const open = openRun(ctx.host, "canary");
      let what = `modellen i ${paths.config}`;
      let win: number = WINDOW_SECONDS;
      let floor: number = CANARY_LIMITS.minStartUsableGiB;
      // Resolve the effective config path (may throw CONFIG_MISMATCH when an open run conflicts with --config).
      const resolvedPath = configPathOf(open === null ? {} : { state: open });
      what = `modellen i ${resolvedPath}`;
      try {
        const c = readConfig({ ...ctx, ...(open === null ? {} : { state: open }) });
        what = `${c.model} (${c.ticket}), armar ${c.arms.map((a) => a.label).join(", ")}, port ${c.port}${c.loom === null ? "" : `, Loom-träd ${[c.loom, c.loomBaseline].flatMap((t) => (t === null ? [] : [`${t.root} (manifest ${t.manifestSha256.slice(0, 12)})`])).join(" och jämförelseträd ")}`}${c.gufo === null ? "" : `, Gufo ${c.gufo.launcher} (avbild ${c.gufo.imageSha256.slice(0, 12)})`}`;
        win = c.windowSeconds;
        floor = c.minStartUsableGiB;
      } catch (err) {
        if (err instanceof OpError && err.code === "CONFIG_MISMATCH") throw err;
        /* otherwise shown by run */
      }
      return [
        { title: "Kontrollera checkouten (ren, mergad på origin/main, node_modules = lockfil). Ändrar inget.", why: "Den låsta kopian som enheten kör görs härifrån; fel kod ska stoppas innan något händer." },
        { title: `Läsande kontroller utan sudo: config (${what}), skyddade tjänster, minne ≥ ${floor} GiB (configens startgolv), oom_kill, inga andra canary- eller gate-b-enheter.`, why: "Canaryn får bara starta på en frisk box." },
        {
          title: "Gatewayens adress och GPU-adress till ~/canary (0700/0600) och lyssnarkontroll. Låst kopia av den verifierade commiten (git archive + node_modules, skrivskyddad) i ~/m5-op/stage/<körning>.",
          why: "Runnern får bara tre gateway-inställningar, aldrig hemligheter; nyckeln får bara gå till gatewayens egen lyssnare.",
          root: [`grep -E '${CANARY_INPUTS_PATTERN}' ${paths.gatewayEnv}`, "ss -ltnpH", "cat /proc/<lyssnar-pid>/cgroup"],
        },
        {
          title: `Kortlivad maintenance-nyckel op-canary-<körning>-k<n>, giltig ${KEY_TTL_SECONDS / 3600} h, skrivs av root till /run/m5-op/<körning>/maintenance-key.`,
          why: "Runnern måste öppna underhållsfönstret. Nyckeln visas aldrig och återkallas efter verifierat slut.",
          root: [`/bin/sh -s -- mint <körning> <alias> maintenance ${KEY_TTL_SECONDS} maintenance-key   (rotskriptet)`],
        },
        {
          title: "Torrkörning som samma användare och med samma miljö som enheten, men utan GPU-grupperna (den startar ingen server), med --check-key (en GET /admin/maintenance/window).",
          why: "Bevisar att nyckeln når underhållsrutterna, att inget fönster är aktivt, GGUF-hashen, runtime-binären, att porten är ledig, disk och minne innan något startas.",
          root: ["systemd-run --unit=<körning>-dryrun --pipe --wait --collect --uid=magnus -p LoadCredential=maintenance-key:… node --import tsx scripts/release-canary.ts --dry-run --check-key"],
        },
        { title: "Du skriver canary för att starta.", why: "En enda medveten bekräftelse." },
        {
          title: `Start av <körning>.service: RuntimeMaxSec=${unitRuntimeMaxSeconds(win)}s, TimeoutStopSec=${STOP_TIMEOUT_SECONDS / 60}min, KillMode=mixed, NoNewPrivileges, SupplementaryGroups=render video (GPU-åtkomst), nyckeln via LoadCredential; källfilen tas bort när enheten är aktiv.`,
          why: `Runnern öppnar fönstret, kör testerna mot en tillfällig modellserver (llama-server, loom-serve för Loom-armar eller Gufo för Gufo-armar) på loopback, stoppar den och släpper fönstret; fönstret slutar senast ${win / 60} min efter start, och enheten inklusive stopptid är borta innan gatewayens spärr släpps. Host guard (INFER-595) har tagit bort dig ur render/video, så enheten får GPU-grupperna själv; torrkörningen får dem inte eftersom den inte startar någon server.`,
          root: [`systemd-run --unit=<körning> -p 'SupplementaryGroups=render video' … --window-end <start+${win / 60}min> --out-root ~/eval-runs/canary/<körning>`, "/bin/sh -s -- remove-key <körning> maintenance-key"],
        },
        {
          title: "Samma kommando väntar sedan, kontrollerar receipt.json (fönster släppt, servern stoppad, port stängd, llama-swap orörd), återkallar nyckeln och skriver ut resultatet.",
          why: "Nyckeln återkallas först när sluttillståndet är bevisat. Avbryts väntan går det att köra finish senare.",
          root: ["/bin/sh -s -- inventory", "/bin/sh -s -- revoke op-canary-<körning>-k<n>", "/bin/sh -s -- remove-run <körning>"],
        },
        {
          title: "abort (från vilket läge som helst): stoppar enheten snällt, rapporterar fönstret, återkallar alla op-canary-* och tömmer /run/m5-op.",
          why: "Inga föräldralösa nycklar, enheter eller filer. Ett fönster som hålls släpps av servern vid sin TTL.",
          root: ["systemctl stop <körning>.service", "/bin/sh -s -- revoke <alias>"],
        },
      ] satisfies PlanStep[];
    },

    async preflight(ctx) {
      const out: string[] = [];
      const effectivePath = configPathOf(ctx);
      activeConfigPath = effectivePath;
      if (typeof ctx.state.data["configPath"] !== "string" || ctx.state.data["configPath"] === "") {
        ctx.state.data["configPath"] = effectivePath;
        saveState(ctx.host, ctx.state);
      }
      config = readConfig(ctx);
      out.push(`Config: ${v(config.model)} (${v(config.ticket)}), armar ${v(config.arms.map((a) => a.label).join(", "))}, port ${v(config.port)}`);
      for (const unit of PROTECTED_UNITS) {
        const s = await showUnit(ctx.host, unit);
        if (s.activeState !== "active") throw new OpError("PROTECTED_UNIT_DOWN", [`${v(unit)}: ${v(s.activeState)}`]);
        if (unit === "home-gateway.service" && s.mainPid <= 0) throw new OpError("GATEWAY_NO_PID");
      }
      out.push(`Skyddade tjänster aktiva: ${PROTECTED_UNITS.join(", ")}`);
      const meminfo = ctx.host.readText(join(paths.proc, "meminfo"));
      const vmstat = ctx.host.readText(join(paths.proc, "vmstat"));
      if (meminfo === null) throw new OpError("MEMORY_LOW", ["/proc/meminfo går inte att läsa"]);
      const sample = parseHostSample(ctx.host.now(), meminfo, ctx.host.readText(join(paths.proc, "pressure", "memory")), vmstat, null);
      if (sample.oomKill === null) throw new OpError("OOM_UNREADABLE");
      const gib = Math.round((sample.usableBytes / 1024 ** 3) * 10) / 10;
      if (sample.usableBytes < GATE_B_LIMITS.minUsableBytes) throw new OpError("MEMORY_LOW", [`användbart: ${gib} GiB`]);
      // The config's start floor, read-only and before sudo or a key (ADR-011); the runner checks
      // it again before every model load because memory can change meanwhile.
      if (startFloorViolation(config, sample.usableBytes) !== null) {
        throw new OpError("MEMORY_LOW", [`användbart: ${gib} GiB, startgolv ${config.minStartUsableGiB} GiB`]);
      }
      out.push(`Användbart minne: ${gib} GiB, oom_kill: ${sample.oomKill}`);
      // A gate B run also holds the exclusive window and the GPU: neither may overlap.
      const busy: string[] = [];
      for (const pattern of ["canary-*", "gate-b-*", "roster-*"]) {
        const listed = await ctx.host.run("systemctl", ["list-units", pattern, "--all", "--plain", "--no-legend", "--no-pager"]);
        busy.push(...lines(listed.stdout).filter((l) => / (active|activating|deactivating) /.test(` ${l} `) && !l.startsWith(`${ctx.state.runId}-dryrun`)));
      }
      if (busy.length > 0) throw new OpError("OTHER_CANARY_UNIT", busy.slice(0, 5).map((l) => v(l.trim().split(/\s+/)[0])));
      out.push("Inga andra canary- eller gate-b-enheter.");
      return out;
    },

    async prepare(ctx) {
      origin = await snapshotGatewayInputs(ctx, paths, snapshotDir(ctx));
      const staged = await stageRelease(ctx);
      return [
        `Gatewayens lyssnare: ${v(origin)} (home-gateway), llama-swap: 127.0.0.1:8091`,
        `Låst kopia av ${v(ctx.state.sha.slice(0, 12))} (git archive + node_modules, skrivskyddad): ${v(staged)}; torrkörning och enhet körs därifrån.`,
      ];
    },

    beforeStart(ctx) {
      ctx.state.data["windowEnd"] = new Date(Math.floor(ctx.host.now() / 1000) * 1000 + windowSeconds() * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    },

    unit: unitFor,

    // INFER-655: the owner's chat yes covers this model, this exact config and this grading mode.
    approvalFacts(ctx) {
      const s = (k: string): string => (typeof ctx.state.data[k] === "string" ? ctx.state.data[k] as string : "");
      // The live gateway commit, read fresh here (right before start): a redeploy since the ask
      // changes it and the start is refused; a missing file gives "" and is refused too.
      const deployed = (ctx.host.readText(join(paths.liveTree, ".deployed-commit")) ?? "").trim();
      const gateway = /^[0-9a-f]{40}$/.test(deployed) ? deployed.slice(0, 12) : "";
      // The full commit goes to the unit, which checks it again once the window is open.
      if (gateway !== "") ctx.state.data["approvedGateway"] = deployed;
      else delete ctx.state.data["approvedGateway"];
      const facts: Record<string, string> = { model: s("model"), config: s("configSha12"), toolChoiceNone: s("toolChoiceNone"), gateway };
      if (config !== null && config.arms.some((a) => a.benchmark !== undefined)) {
        const runtimeFull = s("runtimeBundleSha256") || s("runtimeBinarySha256");
        facts["runtime"] = /^[0-9a-f]{64}$/.test(runtimeFull) ? runtimeFull.slice(0, 12) : "";
      }
      return facts;
    },

    // Before beforeStart (preflight, staging, key) this is the earliest possible end if started now.
    occupiedUntil(ctx, estimate) {
      if (estimate) return config === null ? null : new Date(ctx.host.now() + windowSeconds() * 1000).toISOString();
      return typeof ctx.state.data["windowEnd"] === "string" ? ctx.state.data["windowEnd"] : null;
    },

    readDryRun(ctx, result: CommandResult): DryRunReport {
      const problems: string[] = [];
      let r: Record<string, unknown>;
      try {
        const start = result.stdout.indexOf("{");
        r = JSON.parse(result.stdout.slice(start)) as Record<string, unknown>;
      } catch {
        return { lines: [`Torrkörningen gav ingen läsbar JSON (exit ${result.code}).`], problems: ["ogiltig utdata från torrkörningen"] };
      }
      const keyCheck = (r["keyCheck"] ?? null) as { httpStatus?: unknown; windowActive?: unknown } | null;
      if (keyCheck?.httpStatus === 403) return { lines: ["Nyckelkontroll: 403 (nyckeln saknar maintenance-scope)."], problems: [], keyCode: "KEY_AGENT_SCOPE" };
      if (keyCheck?.httpStatus === 401) return { lines: ["Nyckelkontroll: 401 (avvisad)."], problems: [], keyCode: "KEY_REJECTED" };
      if (keyCheck?.httpStatus === 200 && keyCheck.windowActive === true) return { lines: ["Nyckelkontroll: OK, men ett fönster är aktivt."], problems: [], keyCode: "WINDOW_ACTIVE" };
      if (keyCheck?.httpStatus !== 200 || keyCheck.windowActive !== false) problems.push(`nyckelkontrollen gick inte igenom (HTTP ${v(keyCheck?.httpStatus ?? "inget svar")})`);
      const protectedUnits = Array.isArray(r["protected"]) ? (r["protected"] as Array<{ unit?: unknown; activeState?: unknown }>) : [];
      if (r["dryRun"] !== true) problems.push("dryRun saknas");
      if (r["backendRequests"] !== 0) problems.push("backendRequests är inte 0");
      if (r["gatewayRequests"] !== 1) problems.push("fel antal gateway-anrop i torrkörningen");
      ctx.state.data["toolChoiceNone"] = r["gatewayToolChoiceNone"] === true ? "gateway" : "raw";
      ctx.state.data["configSha12"] = typeof r["configSha256"] === "string" ? r["configSha256"].slice(0, 12) : "";
      const bundleField = typeof r["runtimeBundleSha256"] === "string" ? r["runtimeBundleSha256"] : r["runtimeBinarySha256"];
      if (typeof bundleField === "string" && /^[0-9a-f]{64}$/.test(bundleField)) {
        ctx.state.data["runtimeBundleSha256"] = bundleField;
      } else {
        delete ctx.state.data["runtimeBundleSha256"];
        if (config !== null && config.arms.some((a) => a.benchmark !== undefined)) {
          problems.push("runtime-buntens sha256 saknas");
        }
      }
      ctx.state.data["model"] = typeof r["model"] === "string" ? r["model"] : "";
      if (r["ready"] !== true) problems.push("runnern säger inte ready");
      for (const p of Array.isArray(r["problems"]) ? r["problems"] : []) problems.push(`runnern: ${v(p)}`);
      if (origin === null || r["gatewayOrigin"] !== origin) problems.push(`gatewayOrigin ${v(r["gatewayOrigin"])} matchar inte lyssnaren`);
      if (config === null || r["model"] !== config.model || r["port"] !== config.port) problems.push("modell eller port skiljer sig från configen");
      if (r["ggufSha256Ok"] !== true) problems.push("GGUF-hashen stämmer inte");
      if (config !== null && config.draftGguf !== null && r["draftGgufSha256Ok"] !== true) problems.push("draft-GGUF-hashen stämmer inte");
      if (config !== null && config.mmproj !== null && r["mmprojSha256Ok"] !== true) problems.push("mmproj-hashen stämmer inte");
      if (config !== null && config.loom !== null && r["loomTreeOk"] !== true) problems.push("Loom-trädet stämmer inte med manifestet");
      if (config !== null && config.gufo !== null && r["gufoReleaseOk"] !== true) problems.push("Gufo-versionen eller dess vikter stämmer inte med configen");
      for (const unit of PROTECTED_UNITS) {
        if (!protectedUnits.some((u) => u.unit === unit && u.activeState === "active")) problems.push(`${unit} inte aktiv`);
      }
      if (r["runnerRelease"] !== ctx.state.sha) problems.push("runnerns commit är inte den verifierade checkouten");
      if (r["uid"] !== ctx.host.uid) problems.push("torrkörningen körde inte som du");
      if (typeof r["oomKill"] !== "number") problems.push("oom_kill oläsbar i enheten");

      const startMs = ctx.host.now();
      const runtimeLine = config !== null && config.arms.some((a) => a.benchmark !== undefined) && typeof bundleField === "string" && /^[0-9a-f]{64}$/.test(bundleField)
        ? [`Runtime-bunt SHA-256: ${v(bundleField.slice(0, 12))} (${v(bundleField)})`]
        : [];
      const out = [
        "Nyckel: bekräftad, inget fönster aktivt.",
        `Modell: ${v(r["model"])}, GGUF-hash OK: ${v(r["ggufSha256Ok"] === true)}${config !== null && config.draftGguf !== null ? `, draft-GGUF-hash OK: ${v(r["draftGgufSha256Ok"] === true)}` : ""}${config !== null && config.mmproj !== null ? `, mmproj-hash OK: ${v(r["mmprojSha256Ok"] === true)}` : ""}, port ${v(r["port"])} ledig, disk ${v(r["diskFreeGB"])} GB ledigt.`,
        `Användbart minne: ${v(r["usableGiB"])} GiB. Runner ${v(ctx.state.sha.slice(0, 12))}.`,
        ...runtimeLine,
        r["gatewayToolChoiceNone"] === true
          ? "Verktygstest, tool_choice none: som gatewayen skickar det (gatewayen tar bort verktygen, INFER-608)."
          : "Verktygstest, tool_choice none: rått anrop som blockerar (gatewayen saknar INFER-608-rättningen; driftsätt den först om modellen läcker anropsmarkering).",
        `Om du startar nu: M5:ans modeller är upptagna för alla andra från ca ${v(swedishTime(startMs))} till senast ${v(swedishTime(startMs + (windowSeconds() - 120) * 1000))} (svensk tid). Nyckeln gäller till ${v(ctx.state.keyExpiresAt === null ? "-" : swedishTime(ctx.state.keyExpiresAt))}.`,
      ];
      if (problems.length > 0) out.push(`Problem: ${problems.length}`);
      return { lines: out, problems };
    },

    journalAllow: (line) => /^\[canary \d{4}-\d{2}-\d{2}T[0-9:.]+Z\] /.test(line),

    async verifyFinish(ctx): Promise<FinishReport> {
      const root = outRoot(ctx);
      const runs = ctx.host.list(root);
      const out: string[] = [];
      if (runs.length === 0) throw new OpError("RECEIPT_MISSING");
      const latest = join(root, runs[runs.length - 1]!);
      const text = ctx.host.readText(join(latest, "receipt.json"));
      if (text === null) throw new OpError("RECEIPT_MISSING");
      let receipt: {
        verdict?: unknown; stopReason?: unknown; anomaly?: unknown; startError?: unknown; closeError?: unknown; windowOpened?: unknown;
        windowClosed?: unknown; serversStopped?: unknown; residency?: unknown; residencyRead?: unknown; keySelfRevoked?: unknown;
      };
      try {
        receipt = JSON.parse(text);
      } catch {
        throw new OpError("RECEIPT_MISSING");
      }
      const unit = await showUnit(ctx.host, `${ctx.state.runId}.service`);
      out.push(`Enhetens resultat: ${unit.exists ? v(unit.result) : "klar (städad av systemd)"}`);
      const residency = Array.isArray(receipt.residency) ? receipt.residency : null;
      const opened = receipt.windowOpened !== false;
      // Every check fails closed: a missing or malformed field is a NO.
      const checks: Array<[boolean, string]> = [
        [receipt.serversStopped === true, "den tillfälliga modellservern är stoppad och porten stängd"],
        [
          receipt.windowClosed === true && (!opened || receipt.closeError === null),
          opened ? "fönstret släppt och verifierat stängt av gatewayen" : "inget fönster öppnades, och gatewayen bekräftar att inget är aktivt",
        ],
        [!opened || (receipt.residencyRead === true && residency !== null && residency.length === 0), "llama-swap orörd (inget nytt laddat under fönstret)"],
        [receipt.anomaly === null, "ingen OOM-kill och inga ändrade skyddade tjänster"],
      ];
      for (const [ok, label] of checks) out.push(`${ok ? "OK " : "NEJ"} ${label}`);
      if (typeof receipt.startError === "string") out.push(`Startade inte: ${v(receipt.startError)}`);
      if (typeof receipt.stopReason === "string") out.push(`Stoppregel: ${v(receipt.stopReason)}`);
      if (typeof receipt.anomaly === "string") out.push("Fönstret hålls kvar till sin TTL; titta på boxen innan något annat körs (abort återkallar nyckeln).");
      if (residency !== null && residency.length > 0) out.push(`llama-swap: ${v(residency.join("; "))}`);
      out.push(`Runnern återkallade sin nyckel själv: ${v(receipt.keySelfRevoked === true)}`);
      out.push(`Resultat: ${v(receipt.verdict)}`);
      const summary = ctx.host.readText(join(latest, "summary.md")) ?? "";
      if (!unit.exists || unit.activeState === "inactive" || unit.activeState === "failed") out.push(...await removeStageSafely(ctx));
      return {
        ok: checks.every(([ok]) => ok),
        lines: out,
        report: [...summary.split("\n").map((l) => v(l)), "", `Rådata på M5: ${v(latest)}`],
      };
    },

    async afterAbort(ctx) {
      const cleanup = await removeStageSafely(ctx);
      const root = outRoot(ctx);
      const runs = ctx.host.list(root);
      const windowEnd = typeof ctx.state.data["windowEnd"] === "string" ? ctx.state.data["windowEnd"] : null;
      if (runs.length === 0) {
        return [...cleanup, ctx.state.startIntentAt === null ? "Inget startades; inget fönster öppnades." : "Runnern skrev inget kvitto; den hann troligen inte öppna fönstret."];
      }
      const text = ctx.host.readText(join(root, runs[runs.length - 1]!, "receipt.json"));
      let receipt: { windowClosed?: unknown; windowOpened?: unknown; serversStopped?: unknown } = {};
      try {
        receipt = text === null ? {} : JSON.parse(text);
      } catch {
        receipt = {};
      }
      const out: string[] = [...cleanup];
      // Only the gateway's own answer at the end of the run counts; "never opened" is not proof.
      if (receipt.windowClosed === true) out.push("Gatewayen bekräftade att inget fönster är aktivt.");
      else out.push(`Fönstret är inte bevisat släppt. Servern släpper det själv vid sin TTL, senast ${v(windowEnd === null ? "90 min efter start" : swedishTime(Date.parse(windowEnd) - 120_000))}.`);
      out.push(receipt.serversStopped === true ? "Den tillfälliga modellservern är stoppad." : "Den tillfälliga modellservern är inte bevisat stoppad; enhetens stopp dödar hela dess process-grupp.");
      return out;
    },
  };
}
