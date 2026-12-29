/**
 * Gate B as a guided operator procedure (INFER-577 → INFER-558, runner
 * scripts/gate-b-calibration.ts, runbook docs/gate-b-calibration-runbook.md).
 *
 * The procedure supplies what is specific to gate B: read-only host checks, the sanitized owner
 * snapshot (written by the tool itself, mode-checked), the gateway listener proof, the runner's
 * dry run with `--check-key`, the unit with its pinned properties and lifetimes, and the finish
 * check of the runner's receipt plus the live llama-swap residency. The tool itself never sends a
 * backend mutation: the runner loads, unloads, restores and releases inside its own window.
 *
 * Lifetimes (start = moment of confirmation):
 *   RuntimeMaxSec 2h57m  <  window end start+3h  <  key expiry (≥ 3h28m left at start, 4h at mint)
 * The runner's own window TTL ends 2 minutes before the window end and its recovery before that;
 * TimeoutStopSec=16min covers a graceful stop's recovery. Hence the key always outlives the window
 * and every recovery path, and the server TTL stays the window's backstop.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";

import {
  GATE_B_LIMITS,
  gatewayOriginFromEnv,
  parseHostSample,
  parseRunning,
} from "../../gate-b-calibration.js";
import { existingKeys } from "../../manual-promotion.js";
import type { ErrorEntry } from "../errors.js";
import { OpError } from "../errors.js";
import type { CommandResult } from "../host.js";
import { swedishTime, v } from "../journal.js";
import { openRun } from "../state.js";
import type { DryRunReport, FinishReport, PlanStep, Procedure, ProcedureContext } from "../procedure.js";
import { GATE_B_ROSTER_PATTERN, rootResult, rootScript } from "../root-script.js";
import { showUnit, type UnitSpec } from "../systemd.js";

export interface GateBPaths {
  liveConfig: string;
  gatewayEnv: string;
  liveTree: string;
  proc: string;
  llamaSwapRunning: string;
}

export const DEFAULT_GATE_B_PATHS: GateBPaths = {
  liveConfig: "/etc/gille-inference/llama-swap/config.yaml",
  gatewayEnv: "/etc/gille-inference/gateway/gateway.env",
  liveTree: "/home/magnus/home-server-eval",
  proc: "/proc",
  llamaSwapRunning: "http://127.0.0.1:8091/running",
};

export const PROTECTED_UNITS = ["home-gateway.service", "llama-swap.service", "cloudflared.service"] as const;
export const ROSTER_PATTERN = GATE_B_ROSTER_PATTERN;
export const GATEWAY_INPUTS_PATTERN = "^(HOMESERVER_HOST_MEMORY_MODEL_BUDGETS_GIB|HOMESERVER_GPU_SERVING_PCI_ADDRESS|HOMESERVER_HOST|HOMESERVER_PORT)=";

export const KEY_TTL_SECONDS = 4 * 3600;
export const WINDOW_SECONDS = 3 * 3600;
export const RUNTIME_MAX_SECONDS = WINDOW_SECONDS - 180;
export const STOP_TIMEOUT_SECONDS = 16 * 60;
export const KEY_MARGIN_SECONDS = 15 * 60;
/** The plan keeps the 40th load for restoration. */
export const MAX_PLANNED_LOADS = GATE_B_LIMITS.maxLoads - 1;

export const GATE_B_ERRORS: Record<string, ErrorEntry> = {
  LIVE_TREE_MISSING: { meaning: "Live-trädet /home/magnus/home-server-eval/.deployed-commit går inte att läsa; detta är inte M5 eller inte magnus.", next: "Kör verktyget som magnus på M5." },
  PROTECTED_UNIT_DOWN: { meaning: "En skyddad tjänst (home-gateway, llama-swap, cloudflared) är inte aktiv.", next: "Gate B körs bara på en frisk box. Kontrollera tjänsten och kör `run` igen." },
  MEMORY_LOW: { meaning: "Mindre än 8 GiB användbart minne just nu.", next: "Vänta tills minnet är ledigt (eller avlasta) och kör `run` igen." },
  OOM_UNREADABLE: { meaning: "oom_kill i /proc/vmstat går inte att läsa; stoppregeln kan inte bevakas.", next: "Stanna och lämna felet till en agent." },
  OTHER_GATE_B_UNIT: { meaning: "En annan gate-b-enhet är aktiv eller väntar på sin timer.", next: "Kör `status`; stoppa den gamla med `abort` om den är vår." },
  SNAPSHOT_FAILED: { meaning: "Den sanerade snapshoten kunde inte läsas ut med sudo.", next: "Kontrollera att filerna i /etc/gille-inference finns och kör `run` igen." },
  SNAPSHOT_EMPTY: { meaning: "Snapshoten innehåller ingen roster eller ingen budgetrad.", next: "Stanna och lämna kvittot till en agent; konfigurationen ser inte ut som väntat." },
  SNAPSHOT_MODE: { meaning: "~/gate-b eller en snapshotfil har fel rättigheter efter skrivning.", next: "Kör `run` igen; upprepas felet, lämna kvittot till en agent." },
  LISTENER_MISMATCH: { meaning: "Lyssnaren på gatewayens adress (eller llama-swaps 8091) tillhör inte rätt tjänst.", next: "Stanna. Lämna kvittot till en agent; nyckeln får bara gå till gatewayens egen lyssnare." },
  MODELS_MISMATCH: { meaning: "En pågående gate B-körning är bunden till ett annat modellval än det som angavs.", next: "Kör utan --models för att återuppta samma körning, eller avsluta/avbryt den först med `finish`/`abort`." },
  RECEIPT_MISSING: { meaning: "Runnerns receipt.json saknas eller går inte att läsa.", next: "Kör `status` och läs journalen; kör sedan `abort` och lämna kvittot till en agent." },
};

function lines(text: string): string[] {
  return text.split("\n").filter((l) => l.trim() !== "");
}

function snapshotDir(ctx: { host: { home: string } }): string {
  return join(ctx.host.home, "gate-b");
}

function outRoot(ctx: ProcedureContext): string {
  return join(ctx.host.home, "gate-b", "runs", ctx.state.runId);
}

/** Does an `ss -ltnpH` local address serve the origin's host:port? Wildcards count. */
export function listenerServes(local: string, origin: string): boolean {
  const u = new URL(origin);
  const port = u.port;
  const m = /^(.*):(\d+)$/.exec(local);
  if (m === null || m[2] !== port) return false;
  const host = m[1]!.replace(/%.*$/, "");
  if (host === "0.0.0.0" || host === "*" || host === "[::]") return true;
  return host === u.hostname || (u.hostname === "127.0.0.1" && host === "[::1]");
}

/** PIDs of the listeners serving an origin, from `ss -ltnpH`. */
export function listenerPids(ssOutput: string, origin: string): number[] {
  const pids = new Set<number>();
  for (const line of lines(ssOutput)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 5 || !listenerServes(cols[3]!, origin)) continue;
    for (const m of line.matchAll(/pid=(\d+)/g)) pids.add(Number(m[1]));
    if (!/pid=\d+/.test(line)) pids.add(0);
  }
  return [...pids];
}

/** `models`: measure five cycles of exactly these instead of the default plan (INFER-690). */
export function createGateBProcedure(paths: GateBPaths = DEFAULT_GATE_B_PATHS, models?: string): Procedure {
  let snapshot: { roster: string[]; envText: string; sha256: string; origin: string } | null = null;
  let liveRelease: string | null = null;

  const readLiveRelease = (ctx: ProcedureContext): string => {
    const text = ctx.host.readText(join(paths.liveTree, ".deployed-commit"));
    const sha = text?.trim() ?? "";
    if (!/^[0-9a-f]{7,40}$/.test(sha)) throw new OpError("LIVE_TREE_MISSING");
    return sha;
  };

  /** The run's own choice, saved when it was created; an open run is never re-bound to another one. */
  const modelsOf = (ctx: Pick<ProcedureContext, "state">): string | null => {
    const saved = ctx.state.data["models"];
    const bound = typeof saved === "string" && saved !== "" ? saved : null;
    if (models !== undefined && models !== bound) throw new OpError("MODELS_MISMATCH", [`körningen: ${v(bound ?? "standardplanen")}`, `angivet: ${v(models)}`]);
    return bound;
  };

  const unitFor = (ctx: ProcedureContext, mode: "dry-run" | "start"): UnitSpec => {
    const dir = snapshotDir(ctx);
    const nodeDir = ctx.node.slice(0, ctx.node.lastIndexOf("/")) || "/usr/bin";
    const environment: Record<string, string> = {
      PATH: `${nodeDir}:/usr/local/bin:/usr/bin:/bin`,
      HOME: ctx.host.home,
      LLAMASWAP_CONFIG: join(dir, "roster.yaml"),
      GATE_B_GATEWAY_ENV: join(dir, "gateway-inputs.env"),
      GATE_B_LIVE_TREE: paths.liveTree,
    };
    if (ctx.state.keyAlias !== null) environment["GATE_B_KEY_ALIAS"] = ctx.state.keyAlias;
    // INFER-655: the unit must run exactly the commit and config the dry run (and an approval) saw.
    const configSha12 = ctx.state.data["configSha12"];
    if (typeof configSha12 === "string" && /^[0-9a-f]{12}$/.test(configSha12)) environment["GATE_B_APPROVED_CONFIG_SHA12"] = configSha12;
    const rosterSha12 = ctx.state.data["rosterSha12"];
    if (typeof rosterSha12 === "string" && /^[0-9a-f]{12}$/.test(rosterSha12)) environment["GATE_B_APPROVED_ROSTER_SHA12"] = rosterSha12;
    const inputsSha12 = ctx.state.data["inputsSha12"];
    if (typeof inputsSha12 === "string" && /^[0-9a-f]{12}$/.test(inputsSha12)) environment["GATE_B_APPROVED_INPUTS_SHA12"] = inputsSha12;
    const loads = ctx.state.data["loads"];
    if (typeof loads === "string" && /^\d+$/.test(loads)) environment["GATE_B_APPROVED_LOADS"] = loads;
    environment["GATE_B_APPROVED_RUNNER"] = ctx.state.sha;
    // An agent start fixes the resident set and live gateway commit the owner approved.
    const residents = ctx.state.data["approvedResidents"];
    if (typeof residents === "string" && mode === "start") {
      environment["GATE_B_APPROVED_RESIDENTS"] = residents;
      const gatewayCommit = ctx.state.data["approvedGateway"];
      if (typeof gatewayCommit === "string" && /^[0-9a-f]{40}$/.test(gatewayCommit)) environment["GATE_B_APPROVED_GATEWAY"] = gatewayCommit;
    }
    const chosen = modelsOf(ctx);
    const base = [ctx.node, "--import", "tsx", "scripts/gate-b-calibration.ts", ...(chosen === null ? [] : ["--models", chosen])];
    const windowEnd = typeof ctx.state.data["windowEnd"] === "string" ? ctx.state.data["windowEnd"] : "";
    return {
      name: ctx.state.runId,
      uid: ctx.host.user,
      workingDirectory: ctx.repo,
      environment,
      properties: [
        `RuntimeMaxSec=${RUNTIME_MAX_SECONDS}`,
        `TimeoutStopSec=${STOP_TIMEOUT_SECONDS}`,
        "KillMode=mixed",
      ],
      credentials: ctx.credentialPath === null ? [] : [{ name: "maintenance-key", path: ctx.credentialPath }],
      command: mode === "dry-run"
        ? [...base, "--dry-run", "--check-key"]
        : [...base, "--window-end", windowEnd, "--out-root", outRoot(ctx)],
    };
  };

  return {
    name: "gate-b",
    title: "Gate B (minneskalibrering, INFER-558)",
    confirmWord: "gate-b",
    key: { scope: "maintenance", ttlSeconds: KEY_TTL_SECONDS, credential: "maintenance-key" },
    keyMinRemainingAtStartSeconds: RUNTIME_MAX_SECONDS + STOP_TIMEOUT_SECONDS + KEY_MARGIN_SECONDS,
    minStopTimeoutSeconds: STOP_TIMEOUT_SECONDS,
    errors: GATE_B_ERRORS,
    ...(models === undefined ? {} : { planRunArgs: ["--models", models], initialData: { models } }),

    planSteps: (ctx) => {
      const open = openRun(ctx.host, "gate-b");
      const chosen = open === null ? (models ?? null) : modelsOf({ state: open });
      return [
        ...(chosen === null ? [] : [{ title: `Mäter bara ${v(chosen)}, fem laddningar var, i stället för standardplanen.`, why: "Ersätter en uppskattad budget med en mätt (INFER-690)." }]),
        { title: "Kontrollera checkouten (ren, mergad på origin/main, node_modules = lockfil). Ändrar inget.", why: "Enheten kör koden härifrån; fel kod ska stoppas innan något händer." },
        { title: "Läsande kontroller utan sudo: systemd-version, skyddade tjänster, gatewayens MainPID, minne ≥ 8 GiB, oom_kill, live-release, inga andra gate-b-enheter.", why: "Gate B får bara starta på en frisk box." },
        {
          title: "Sanerad snapshot till ~/gate-b (0700/0600) och lyssnarkontroll.",
          why: "Runnern får bara roster-id:n och fyra gateway-inställningar, aldrig hemligheter; nyckeln får bara gå till gatewayens egen lyssnare.",
          root: [
            `/bin/sh -s -- snapshot-config ${paths.liveConfig}   (rotskriptet: engångsläsning → sha256sum + grep -E '${ROSTER_PATTERN}')`,
            `grep -E '${GATEWAY_INPUTS_PATTERN}' ${paths.gatewayEnv}`,
            "ss -ltnpH",
            "cat /proc/<lyssnar-pid>/cgroup",
          ],
        },
        {
          title: `Kortlivad maintenance-nyckel op-gate-b-<körning>-k<n>, giltig ${KEY_TTL_SECONDS / 3600} h, skrivs av root till /run/m5-op/<körning>/maintenance-key.`,
          why: "Gate B måste öppna underhållsfönstret. Nyckeln visas aldrig och återkallas efter verifierat slut.",
          root: ["/bin/sh -s -- mint <körning> <alias> maintenance 14400 maintenance-key   (rotskriptet)"],
        },
        {
          title: "Torrkörning i enhetens exakta identitet och miljö, med --check-key (en GET /admin/maintenance/window).",
          why: "Bevisar att nyckeln når underhållsrutterna, att inget fönster är aktivt, roster, ≤ 39 laddningar, tjänster och release innan något startas.",
          root: ["systemd-run --unit=<körning>-dryrun --pipe --wait --collect --uid=magnus -p LoadCredential=maintenance-key:/run/m5-op/<körning>/maintenance-key … node --import tsx scripts/gate-b-calibration.ts --dry-run --check-key"],
        },
        { title: "Du skriver gate-b för att starta.", why: "En enda medveten bekräftelse." },
        {
          title: `Start av <körning>.service: RuntimeMaxSec=${RUNTIME_MAX_SECONDS}s, TimeoutStopSec=${STOP_TIMEOUT_SECONDS / 60}min, KillMode=mixed, NoNewPrivileges, nyckeln via LoadCredential; källfilen tas bort när enheten är aktiv.`,
          why: "Runnern mäter, återställer residenten och släpper fönstret själv; fönstret slutar senast 3 h efter start.",
          root: ["systemd-run --unit=<körning> … --window-end <start+3h> --out-root ~/gate-b/runs/<körning>", "/bin/sh -s -- remove-key <körning> maintenance-key"],
        },
        { title: "status: enhetens läge och journalen (bara runnerns egna rader), ingen pager.", why: "Följa körningen utan att läsa systemd-utdata." },
        {
          title: "finish: väntar på exit, kontrollerar receipt.json (fönster släppt, resident återställd) och llama-swap /running, återkallar sedan nyckeln och skriver ut tabellen för INFER-352.",
          why: "Nyckeln återkallas först när sluttillståndet är bevisat.",
          root: ["/bin/sh -s -- inventory", "/bin/sh -s -- revoke op-gate-b-<körning>-k<n>", "/bin/sh -s -- remove-run <körning>"],
        },
        {
          title: "abort (från vilket läge som helst): stoppar enheten snällt, rapporterar fönster och resident, återkallar alla op-gate-b-* och tömmer /run/m5-op.",
          why: "Inga föräldralösa nycklar, enheter eller filer. Verktyget laddar aldrig modeller själv (INFER-563); ett fönster som hålls släpps av servern vid sin TTL.",
          root: ["systemctl stop <körning>.service", "/bin/sh -s -- revoke <alias>"],
        },
      ] satisfies PlanStep[];
    },

    async preflight(ctx) {
      const out: string[] = [];
      const chosen = modelsOf(ctx); // a conflicting --models stops here, before sudo
      if (chosen !== null) out.push(`Valda modeller: ${v(chosen)}`);
      liveRelease = readLiveRelease(ctx);
      out.push(`Live-release: ${v(liveRelease.slice(0, 12))}`);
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
      out.push(`Användbart minne: ${gib} GiB, oom_kill: ${sample.oomKill}`);
      const listed = await ctx.host.run("systemctl", ["list-units", "gate-b-*", "--all", "--plain", "--no-legend", "--no-pager"]);
      const timers = await ctx.host.run("systemctl", ["list-timers", "gate-b-*", "--all", "--plain", "--no-legend", "--no-pager"]);
      const busy = lines(listed.stdout).filter((l) => / (active|activating|deactivating) /.test(` ${l} `) && !l.startsWith(`${ctx.state.runId}-dryrun`));
      if (busy.length > 0 || lines(timers.stdout).length > 0) {
        throw new OpError("OTHER_GATE_B_UNIT", [...busy, ...lines(timers.stdout)].slice(0, 5).map((l) => v(l.trim().split(/\s+/)[0])));
      }
      out.push("Inga andra gate-b-enheter eller timers.");
      return out;
    },

    async prepare(ctx) {
      const out: string[] = [];
      const dir = snapshotDir(ctx);
      ctx.host.ensurePrivateDir(dir);
      const snap = await ctx.host.run("/bin/sh", ["-s", "--", "snapshot-config", paths.liveConfig], { root: true, input: rootScript() });
      const inputs = await ctx.host.run("grep", ["-E", GATEWAY_INPUTS_PATTERN, paths.gatewayEnv], { root: true });
      if (snap.code !== 0 || rootResult(snap.stdout) !== "OK" || inputs.code > 1) throw new OpError("SNAPSHOT_FAILED");
      const sha256 = /^OP_SHA256=([0-9a-f]{64})$/m.exec(snap.stdout)?.[1];
      if (sha256 === undefined) throw new OpError("SNAPSHOT_FAILED");
      // Only lines matching the fixed patterns are kept, whatever the command returned.
      // POSIX [[:space:]] in ROSTER_PATTERN is for grep -E; match the same horizontal/CR whitespace (excluding \n) in JS.
      const rosterLines = snap.stdout.split("\n").filter((l) => /^  "[^"]+":[ \t\r\f\v]*$/.test(l)).join("\n");
      const ids = [...existingKeys(`models:\n${rosterLines}`)];
      const envLines = lines(inputs.stdout).filter((l) => new RegExp(GATEWAY_INPUTS_PATTERN).test(l));
      if (sha256 === undefined || ids.length === 0 || !envLines.some((l) => l.startsWith("HOMESERVER_HOST_MEMORY_MODEL_BUDGETS_GIB="))) {
        throw new OpError("SNAPSHOT_EMPTY");
      }
      // The runner reads this file with existingKeys(), which needs the `models:` header since
      // INFER-547 (b4037c0). Without it the runner saw an empty roster and its dry run died with
      // no JSON (owner run 2026-12-19→25, INFER-558).
      const rosterText = `models:\n${ids.map((id) => `  "${id}":\n`).join("")}`;
      const envText = `${envLines.join("\n")}\n`;
      ctx.host.writePrivate(join(dir, "roster.yaml"), rosterText);
      ctx.host.writePrivate(join(dir, "gateway-inputs.env"), envText);
      ctx.host.writePrivate(join(dir, "roster.sha256"), `${sha256}  ${paths.liveConfig}\n`);
      ctx.state.data["rosterSha12"] = createHash("sha256").update(rosterText).digest("hex").slice(0, 12);
      ctx.state.data["inputsSha12"] = createHash("sha256").update(envText).digest("hex").slice(0, 12);
      for (const [path, want] of [[dir, 0o700], [join(dir, "roster.yaml"), 0o600], [join(dir, "gateway-inputs.env"), 0o600], [join(dir, "roster.sha256"), 0o600]] as const) {
        if (ctx.host.mode(path) !== want) throw new OpError("SNAPSHOT_MODE", [v(path)]);
      }
      let origin: string;
      try {
        origin = gatewayOriginFromEnv(envText);
      } catch {
        throw new OpError("LISTENER_MISMATCH", ["HOMESERVER_HOST/PORT är inte loopback eller Tailscale"]);
      }
      snapshot = { roster: ids, envText, sha256, origin };
      out.push(`Snapshot: ${ids.length} modeller i rostern, config sha256 ${v(sha256.slice(0, 12))}`);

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
      out.push(`Gatewayens lyssnare: ${v(origin)} (home-gateway), llama-swap: 127.0.0.1:8091`);
      const prev = ctx.state.data["configSha256"];
      if (typeof prev === "string" && prev !== sha256) out.push("Obs: llama-swap-configen har ändrats sedan förra försöket; ny snapshot används.");
      ctx.state.data["configSha256"] = sha256;
      return out;
    },

    async beforeStart(ctx) {
      // Re-hash the root-owned live llama-swap config right before launch so drift after prepare() fails closed.
      const prev = ctx.state.data["configSha256"];
      if (typeof prev === "string" && /^[0-9a-f]{64}$/.test(prev)) {
        const sum = await ctx.host.run("sha256sum", [paths.liveConfig], { root: true });
        const nowSha = sum.code === 0 ? /^([0-9a-f]{64})\s/.exec(sum.stdout)?.[1] : undefined;
        if (nowSha !== prev) throw new OpError("APPROVAL_MISMATCH", ["llama-swap-configen ändrades efter torrkörningen"]);
      }
      ctx.state.data["windowEnd"] = new Date(Math.floor(ctx.host.now() / 1000) * 1000 + WINDOW_SECONDS * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    },

    unit: unitFor,

    // INFER-655: the owner's chat yes covers this live config, load count, runner and gateway commit.
    approvalFacts(ctx) {
      const s = (k: string): string => (typeof ctx.state.data[k] === "string" ? ctx.state.data[k] as string : "");
      const deployed = (ctx.host.readText(join(paths.liveTree, ".deployed-commit")) ?? "").trim();
      const gateway = /^[0-9a-f]{40}$/.test(deployed) ? deployed.slice(0, 12) : "";
      if (gateway !== "") ctx.state.data["approvedGateway"] = deployed;
      else delete ctx.state.data["approvedGateway"];
      const chosen = modelsOf(ctx);
      return { config: s("configSha12"), loads: s("loads"), gateway, ...(chosen === null ? {} : { models: chosen }) };
    },

    // Before beforeStart this is the earliest possible end if started now.
    occupiedUntil(ctx, estimate) {
      if (estimate) return new Date(ctx.host.now() + WINDOW_SECONDS * 1000).toISOString();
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

      const plan = (r["plan"] ?? {}) as { loads?: unknown; roster?: unknown; unbudgeted?: unknown; steps?: unknown; cycled?: unknown };
      const roster = Array.isArray(plan.roster) ? plan.roster.filter((x): x is string => typeof x === "string") : [];
      const unbudgeted = Array.isArray(plan.unbudgeted) ? plan.unbudgeted.filter((x): x is string => typeof x === "string") : [];
      const loads = typeof plan.loads === "number" ? plan.loads : Number.NaN;
      const protectedUnits = Array.isArray(r["protected"]) ? (r["protected"] as Array<{ unit?: unknown; activeState?: unknown }>) : [];
      const want = snapshot;
      if (r["dryRun"] !== true) problems.push("dryRun saknas");
      if (r["backendRequests"] !== 0) problems.push("backendRequests är inte 0");
      if (r["gatewayRequests"] !== 1) problems.push("fel antal gateway-anrop i torrkörningen");
      if (r["ready"] !== true) problems.push("runnern säger inte ready");
      for (const p of Array.isArray(r["problems"]) ? r["problems"] : []) problems.push(`runnern: ${v(p)}`);
      if (want === null || r["gatewayOrigin"] !== want.origin) problems.push(`gatewayOrigin ${v(r["gatewayOrigin"])} matchar inte lyssnaren`);
      if (want === null || [...roster].sort().join(",") !== [...want.roster].sort().join(",")) problems.push("rostern skiljer sig från snapshoten");
      if (!(loads >= 1 && loads <= MAX_PLANNED_LOADS)) problems.push(`antal laddningar ${v(loads)} är inte 1–${MAX_PLANNED_LOADS}`);
      const chosen = modelsOf(ctx);
      if (chosen !== null && (!Array.isArray(plan.cycled) || plan.cycled.join(",") !== chosen)) problems.push("runnerns plan gäller inte de valda modellerna");
      if (protectedUnits.length !== PROTECTED_UNITS.length || protectedUnits.some((u) => u.activeState !== "active")) problems.push("inte alla skyddade tjänster aktiva");
      if (liveRelease === null || r["liveRelease"] !== liveRelease) problems.push("live-release skiljer sig från .deployed-commit");
      if (r["runnerRelease"] !== ctx.state.sha) problems.push("runnerns commit är inte den verifierade checkouten");
      if (want === null || r["liveConfigSha256"] !== want.sha256) problems.push("config-hashen i snapshoten stämmer inte");
      if (r["uid"] !== ctx.host.uid) problems.push("torrkörningen körde inte som du");
      if (typeof r["oomKill"] !== "number") problems.push("oom_kill oläsbar i enheten");
      if (want !== null && /^[0-9a-f]{64}$/.test(want.sha256)) ctx.state.data["configSha12"] = want.sha256.slice(0, 12);
      else delete ctx.state.data["configSha12"];
      if (Number.isInteger(loads) && loads >= 1) ctx.state.data["loads"] = String(loads);
      else delete ctx.state.data["loads"];

      const startMs = ctx.host.now();
      const out = [
        `Nyckel: bekräftad, inget fönster aktivt.`,
        `Modeller: ${roster.length} i rostern${unbudgeted.length > 0 ? `, ${unbudgeted.length} utan budget (${v(unbudgeted.join(", "))})` : ""}.`,
        ...(chosen === null ? [] : [`Mäts: ${v(chosen)}, fem laddningar var.`]),
        `Laddningar: ${v(loads)} av högst ${MAX_PLANNED_LOADS} (den 40:e är reserverad för återställning).`,
        `Release: live ${v(String(r["liveRelease"] ?? "").slice(0, 12))}, runner ${v(ctx.state.sha.slice(0, 12))}. Användbart minne: ${v(r["usableGiB"])} GiB.`,
        `Om du startar nu: M5:ans modeller är upptagna för alla andra från ca ${v(swedishTime(startMs))} till senast ${v(swedishTime(startMs + (WINDOW_SECONDS - 120) * 1000))} (svensk tid). Nyckeln gäller till ${v(ctx.state.keyExpiresAt === null ? "-" : swedishTime(ctx.state.keyExpiresAt))}.`,
      ];
      if (problems.length > 0) out.push(`Problem: ${problems.length}`);
      return { lines: out, problems };
    },

    journalAllow: (line) => /^\[gate-b \d{4}-\d{2}-\d{2}T[0-9:.]+Z\] /.test(line) || /^(the calibration|Run (completed|aborted))/.test(line),

    async verifyFinish(ctx): Promise<FinishReport> {
      const root = outRoot(ctx);
      const runs = ctx.host.list(root);
      const out: string[] = [];
      if (runs.length === 0) throw new OpError("RECEIPT_MISSING");
      const latest = join(root, runs[runs.length - 1]!);
      const text = ctx.host.readText(join(latest, "receipt.json"));
      if (text === null) throw new OpError("RECEIPT_MISSING");
      let receipt: {
        windowClosed?: unknown; keySelfRevoked?: unknown; startError?: unknown; closeError?: unknown; restored?: unknown;
        outcome?: { aborted?: unknown; safeToRelease?: unknown; recovery?: { verified?: unknown } } | null;
      };
      try {
        receipt = JSON.parse(text);
      } catch {
        throw new OpError("RECEIPT_MISSING");
      }
      const unit = await showUnit(ctx.host, `${ctx.state.runId}.service`);
      out.push(`Enhetens resultat: ${unit.exists ? v(unit.result) : "klar (städad av systemd)"}`);
      const checks: Array<[boolean, string]> = [
        [receipt.startError === null, "runnern startade sin körning"],
        [receipt.outcome?.safeToRelease === true, "inga stoppregler kräver att fönstret hålls"],
        [receipt.outcome?.recovery?.verified === true, "runnern bevisade att residenten är återställd"],
        [receipt.windowClosed === true && receipt.closeError === null, "fönstret släppt och verifierat stängt av gatewayen"],
      ];
      const restored = typeof receipt.restored === "string" ? receipt.restored : null;
      let liveOk = false;
      let liveKnown = false;
      try {
        const res = await ctx.host.getJson(paths.llamaSwapRunning);
        const rows = parseRunning(res.body);
        liveKnown = res.status === 200;
        liveOk = liveKnown && (restored === null ? rows.length === 0 : rows.length === 1 && rows[0]!.model === restored && rows[0]!.state === "ready");
      } catch {
        liveOk = false;
      }
      for (const [ok, label] of checks) out.push(`${ok ? "OK " : "NEJ"} ${label}`);
      // Why (INFER-558, owner run 2026-12-25): finish often runs long after the window closed, and
      // by then ordinary gateway traffic may legitimately have swapped models. The runner's own
      // proof (recovery verified inside the window, window verified closed) is the evidence; the
      // live residency is shown for information only (without that proof finish fails anyway).
      const runnerProved = checks.every(([ok]) => ok);
      const liveLabel = `llama-swap kör nu ${restored === null ? "ingen modell" : v(restored)}, som före fönstret`;
      if (liveOk) out.push(`OK  ${liveLabel}`);
      else if (runnerProved && liveKnown) out.push(`INFO llama-swap ${restored === null ? "är inte längre tom" : `kör inte längre bara ${v(restored)}`}; fönstret är stängt, så vanlig trafik kan ha bytt modell. Runnerns bevis gäller.`);
      else if (runnerProved) out.push("INFO llama-swap /running kunde inte läsas; det aktuella läget är okänt. Runnerns bevis gäller.");
      else out.push(`NEJ ${liveLabel}`);
      checks.push([liveOk || runnerProved, liveLabel]);
      if (typeof receipt.outcome?.aborted === "string") out.push(`Körningen avbröts: ${v(receipt.outcome.aborted)}`);
      out.push(`Runnern återkallade sin nyckel själv: ${v(receipt.keySelfRevoked === true)}`);
      const summary = ctx.host.readText(join(latest, "summary.md")) ?? "";
      return {
        ok: checks.every(([ok]) => ok),
        lines: out,
        report: [...summary.split("\n").map((l) => v(l)), "", `Rådata på M5: ${v(latest)}`],
      };
    },

    async afterAbort(ctx) {
      const out: string[] = [];
      const root = outRoot(ctx);
      const runs = ctx.host.list(root);
      const windowEnd = typeof ctx.state.data["windowEnd"] === "string" ? ctx.state.data["windowEnd"] : null;
      if (runs.length === 0) {
        out.push(ctx.state.startIntentAt === null ? "Inget startades; inget fönster öppnades." : "Runnern skrev inget kvitto; den hann troligen inte öppna fönstret.");
        return out;
      }
      const text = ctx.host.readText(join(root, runs[runs.length - 1]!, "receipt.json"));
      let receipt: { windowClosed?: unknown; restored?: unknown; outcome?: { recovery?: { verified?: unknown } } | null } = {};
      try {
        receipt = text === null ? {} : JSON.parse(text);
      } catch {
        receipt = {};
      }
      if (receipt.windowClosed === true) out.push("Fönstret är släppt och verifierat stängt.");
      else out.push(`Fönstret är inte bevisat släppt. Servern släpper det själv vid sin TTL, senast ${v(windowEnd === null ? "3 h efter start" : swedishTime(Date.parse(windowEnd) - 120_000))}.`);
      if (receipt.outcome?.recovery?.verified === true) out.push("Residenten är återställd.");
      else {
        out.push("Residenten är inte bevisat återställd. Verktyget laddar inga modeller själv (INFER-563);");
        out.push("efter fönstret laddas modellen vid nästa förfrågan genom gatewayen.");
      }
      return out;
    },
  };
}

