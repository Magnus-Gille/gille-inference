/**
 * Roster change as a guided operator procedure (INFER-607; first uses INFER-574 agent-swarm and
 * INFER-583 LFM3-1.7B).
 *
 * One command for the owner: `npm run op -- roster run`. The engine verifies the checkout, mints a
 * short-lived maintenance key, dry-runs the runner in the unit's exact identity (root), asks for one typed
 * confirmation, starts the unit, waits for it and finishes (verify, revoke) in the same command.
 * The runner (scripts/roster-change.ts) opens the exclusive maintenance window itself, applies the
 * reviewed spec in deploy/roster/current.json with promote-manual's transaction (rollback on any
 * failure), reloads the model that was resident before, proves residency, writes the model's
 * attestation, and releases the window only then. This is the INFER-563 reconciliation for roster
 * changes: llama-swap is restarted only inside a verified window held through restoration.
 *
 * The unit runs as root because the live llama-swap config is root-owned and the change restarts
 * llama-swap; the operator account already has full sudo, so this crosses no new boundary. The
 * checkout it runs from is the engine's verified, merged, clean checkout. The runner writes its
 * evidence only under the root-owned /var/lib/m5-roster/runs/<run id>/ (0755/0644), which this
 * procedure reads without sudo; it reads gateway.env and checks the listeners itself.
 *
 * Lifetimes (start = moment of confirmation):
 *   RuntimeMaxSec window−2min  <  window end start+window  <  key expiry (≥ runtime+stop+15min at start)
 */
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";

import { GATE_B_LIMITS, parseHostSample } from "../../gate-b-calibration.js";
import {
  parseRosterConfig, parseRosterRemoveConfig, parseRosterResidentsConfig, removedModelsText, residentSetsText, resolvedRosterSpec, ROSTER_LIMITS, ROSTER_RECOVER_WINDOW_SECONDS, ROSTER_RUNS_ROOT, rosterFinishChecks,
  runtimeIdentity, type RosterConfig, type RosterReceipt, type RosterRemoveConfig, type RosterResidentsConfig, type RosterServingSpec,
} from "../../roster-change.js";
import type { ErrorEntry } from "../errors.js";
import { OpError } from "../errors.js";
import type { CommandResult } from "../host.js";
import { GATEWAY_DEPLOYED_COMMIT_PATH } from "../../release-canary.js";
import { swedishTime, v } from "../journal.js";
import type { DryRunReport, FinishReport, PlanStep, Procedure, ProcedureContext } from "../procedure.js";
import { showUnit, type UnitSpec } from "../systemd.js";
import { snapshotGatewayInputs } from "./canary.js";
import { PROTECTED_UNITS } from "./gate-b.js";

export interface RosterPaths {
  gatewayEnv: string;
  proc: string;
  config: string;
  /** Where the root runner writes evidence (root-owned, world-readable). */
  runsRoot: string;
  /** The live gateway tree; its .deployed-commit is an agent start's `gateway` fact (INFER-671). */
  liveTree: string;
}

export const DEFAULT_ROSTER_PATHS: RosterPaths = {
  gatewayEnv: "/etc/gille-inference/gateway/gateway.env",
  proc: "/proc",
  config: "deploy/roster/current.json",
  runsRoot: ROSTER_RUNS_ROOT,
  liveTree: dirname(GATEWAY_DEPLOYED_COMMIT_PATH),
};

/** A removal has its own config, so current.json keeps describing the entry it last changed (INFER-750). */
export const DEFAULT_ROSTER_REMOVE_PATHS: RosterPaths = { ...DEFAULT_ROSTER_PATHS, config: "deploy/roster/remove.json" };
/** Which models stay loaded together (INFER-746). */
export const DEFAULT_ROSTER_RESIDENTS_PATHS: RosterPaths = { ...DEFAULT_ROSTER_PATHS, config: "deploy/roster/residents.json" };

export const MAX_WINDOW_SECONDS = ROSTER_LIMITS.maxWindowSeconds;
/**
 * A transaction in flight is never cut: the runner finishes it, then restores, then stops. The
 * grace covers the whole mutation budget (promotion, rollback, unload, restore) plus margin.
 */
export const STOP_TIMEOUT_SECONDS = ROSTER_LIMITS.mutationBudgetSeconds + 250;
export const KEY_MARGIN_SECONDS = 15 * 60;
export const KEY_TTL_SECONDS = 7200;

export const ROSTER_ERRORS: Record<string, ErrorEntry> = {
  CONFIG_INVALID: { meaning: "Configen i deploy/roster/ eller dess spec saknas eller är ogiltig.", next: "Stanna och lämna felet till en agent; configen granskas i en PR." },
  PROTECTED_UNIT_DOWN: { meaning: "En skyddad tjänst (home-gateway, llama-swap, cloudflared) är inte aktiv.", next: "Ändringen görs bara på en frisk box. Kontrollera tjänsten och kör `run` igen." },
  MEMORY_LOW: { meaning: "Mindre än 8 GiB användbart minne just nu.", next: "Vänta tills minnet är ledigt och kör `run` igen." },
  OOM_UNREADABLE: { meaning: "oom_kill i /proc/vmstat går inte att läsa; stoppregeln kan inte bevakas.", next: "Stanna och lämna felet till en agent." },
  OTHER_CANARY_UNIT: { meaning: "En annan roster-, canary- eller gate-b-enhet är aktiv.", next: "Kör `status`; stoppa den gamla med `abort` om den är vår." },
  SNAPSHOT_FAILED: { meaning: "Gatewayens adress kunde inte läsas ut med sudo.", next: "Kontrollera att gateway.env finns och kör `run` igen." },
  SNAPSHOT_MODE: { meaning: "~/roster eller snapshotfilen har fel rättigheter efter skrivning.", next: "Kör `run` igen; upprepas felet, lämna kvittot till en agent." },
  LISTENER_MISMATCH: { meaning: "Lyssnaren på gatewayens adress (eller llama-swaps 8091) tillhör inte rätt tjänst.", next: "Stanna. Lämna kvittot till en agent; nyckeln får bara gå till gatewayens egen lyssnare." },
  ARTIFACT_PERMISSIONS: { meaning: "Modellfilen eller runtime-binären kunde inte göras skrivskyddad för andra.", next: "Stanna och lämna kvittot till en agent." },
  RECEIPT_MISSING: { meaning: "Runnerns receipt.json saknas eller går inte att läsa.", next: "Kör `status` och läs journalen; kör sedan `abort` och lämna kvittot till en agent." },
};

function lines(text: string): string[] {
  return text.split("\n").filter((l) => l.trim() !== "");
}

function snapshotDir(ctx: { host: { home: string } }): string {
  return join(ctx.host.home, "roster");
}

function outRoot(ctx: ProcedureContext, runsRoot: string): string {
  return join(runsRoot, ctx.state.runId);
}


export function createRosterProcedure(paths: RosterPaths = DEFAULT_ROSTER_PATHS): Procedure {
  return rosterProcedure(paths, "change");
}

/**
 * Take one or more entries out of the roster (INFER-750): the same steps, window, approval and finish check as
 * a change. It has no spec, GGUF or runtime to verify, and it deletes no model file.
 */
export function createRosterRemoveProcedure(paths: RosterPaths = DEFAULT_ROSTER_REMOVE_PATHS): Procedure {
  return rosterProcedure(paths, "remove");
}

/**
 * Change which models llama-swap keeps loaded together (INFER-746): the same steps, window, approval and
 * finish check. The runner loads the first set inside the transaction and rolls back unless it fits.
 */
export function createRosterResidentsProcedure(paths: RosterPaths = DEFAULT_ROSTER_RESIDENTS_PATHS): Procedure {
  return rosterProcedure(paths, "residents");
}

function rosterProcedure(paths: RosterPaths, kind: "change" | "remove" | "residents"): Procedure {
  const removing = kind === "remove";
  const specless = kind !== "change";
  let config: RosterConfig | null = null;
  let edit: RosterRemoveConfig | RosterResidentsConfig | null = null;
  let spec: RosterServingSpec | null = null;

  const readConfig = (ctx: { host: ProcedureContext["host"]; repo: string }): { config: RosterConfig; spec: RosterServingSpec } => {
    const text = ctx.host.readText(join(ctx.repo, paths.config));
    if (text === null) throw new OpError("CONFIG_INVALID", ["filen saknas"]);
    try {
      const c = parseRosterConfig(text);
      const specText = ctx.host.readText(join(ctx.repo, c.spec));
      if (specText === null) throw new Error(`${c.spec} saknas`);
      return { config: c, spec: resolvedRosterSpec(specText, c) };
    } catch (err) {
      throw new OpError("CONFIG_INVALID", [v(err instanceof Error ? err.message : "ogiltig")]);
    }
  };

  const readEdit = (ctx: { host: ProcedureContext["host"]; repo: string }): RosterRemoveConfig | RosterResidentsConfig => {
    const text = ctx.host.readText(join(ctx.repo, paths.config));
    if (text === null) throw new OpError("CONFIG_INVALID", ["filen saknas"]);
    try {
      return removing ? parseRosterRemoveConfig(text) : parseRosterResidentsConfig(text);
    } catch (err) {
      throw new OpError("CONFIG_INVALID", [v(err instanceof Error ? err.message : "ogiltig")]);
    }
  };

  /** The models a removal names, or the sets, as the runner reports them. */
  const subject = (e: RosterRemoveConfig | RosterResidentsConfig): string => (e.action === "remove" ? removedModelsText(e.models) : residentSetsText(e.sets));
  const describe = (e: RosterRemoveConfig | RosterResidentsConfig): string =>
    e.action === "remove" ? `ta bort ${e.models.join(", ")} (${e.ticket})` : `modeller som ligger laddade ihop: ${e.sets.length === 0 ? "inga" : subject(e)} (${e.ticket})`;

  const windowSeconds = (): number => (config ?? edit)?.windowSeconds ?? MAX_WINDOW_SECONDS;

  const unitFor = (ctx: ProcedureContext, mode: "dry-run" | "start"): UnitSpec => {
    const nodeDir = ctx.node.slice(0, ctx.node.lastIndexOf("/")) || "/usr/bin";
    const environment: Record<string, string> = {
      PATH: `${nodeDir}:/usr/local/bin:/usr/bin:/bin`,
      HOME: ctx.host.home,
    };
    if (ctx.state.keyAlias !== null) environment["ROSTER_KEY_ALIAS"] = ctx.state.keyAlias;
    // INFER-671: a real run must use exactly the commit, config and spec the dry run (and any
    // approval) saw; on an agent start also the resident set and gateway commit the owner approved.
    if (mode === "start") {
      environment["ROSTER_APPROVED_RUNNER"] = ctx.state.sha;
      for (const [k, env] of [["configSha12", "ROSTER_APPROVED_CONFIG_SHA12"], ["specSha12", "ROSTER_APPROVED_SPEC_SHA12"]] as const) {
        const x = ctx.state.data[k];
        if (typeof x === "string" && /^[0-9a-f]{12}$/.test(x)) environment[env] = x;
      }
      const residents = ctx.state.data["approvedResidents"];
      if (typeof residents === "string") {
        environment["ROSTER_APPROVED_RESIDENTS"] = residents;
        const gatewayCommit = ctx.state.data["approvedGateway"];
        if (typeof gatewayCommit === "string" && /^[0-9a-f]{40}$/.test(gatewayCommit)) environment["ROSTER_APPROVED_GATEWAY"] = gatewayCommit;
      }
    }
    const base = [ctx.node, "--import", "tsx", "scripts/roster-change.ts", ...(specless ? [`--${kind}`] : []), "--config", paths.config];
    const windowEnd = typeof ctx.state.data["windowEnd"] === "string" ? ctx.state.data["windowEnd"] : "";
    return {
      name: ctx.state.runId,
      uid: "root",
      workingDirectory: ctx.repo,
      environment,
      properties: [
        `RuntimeMaxSec=${windowSeconds() - 120}`,
        `TimeoutStopSec=${STOP_TIMEOUT_SECONDS}`,
        "KillMode=mixed",
      ],
      credentials: ctx.credentialPath === null ? [] : [{ name: "maintenance-key", path: ctx.credentialPath }],
      command: mode === "dry-run"
        ? [...base, "--dry-run", "--check-key"]
        : [...base, "--window-end", windowEnd, "--run-id", ctx.state.runId],
    };
  };

  return {
    name: { change: "roster", remove: "roster-rm", residents: "roster-res" }[kind],
    title: removing
      ? "Ta bort modeller ur llama-swap (GPU-fönster med återställning, INFER-750)"
      : kind === "residents"
      ? "Modeller som ligger laddade ihop i llama-swap (GPU-fönster med återställning, INFER-746)"
      : "Modelländring i llama-swap (GPU-fönster med återställning, INFER-607)",
    confirmWord: specless ? kind : "roster",
    key: { scope: "maintenance", ttlSeconds: KEY_TTL_SECONDS, credential: "maintenance-key" },
    keyMinRemainingAtStartSeconds: MAX_WINDOW_SECONDS - 120 + STOP_TIMEOUT_SECONDS + KEY_MARGIN_SECONDS,
    minStopTimeoutSeconds: STOP_TIMEOUT_SECONDS,
    finishAfterStart: true,
    errors: ROSTER_ERRORS,

    planSteps: (ctx) => {
      let what = `modellen i ${paths.config}`;
      let win: number = MAX_WINDOW_SECONDS;
      try {
        if (specless) {
          const r = readEdit(ctx);
          what = describe(r);
          win = r.windowSeconds;
        } else {
          const r = readConfig(ctx);
          what = `${r.config.action === "add" ? "lägg till" : "byt"} ${r.spec.key} (${r.config.ticket}), runtime ${runtimeIdentity(r.config).slice(0, 12)}`;
          win = r.config.windowSeconds;
        }
      } catch { /* shown by run */ }
      return [
        { title: "Kontrollera checkouten (ren, mergad på origin/main, node_modules = lockfil). Ändrar inget.", why: "Enheten kör koden härifrån som root; fel kod ska stoppas innan något händer." },
        { title: `Läsande kontroller utan sudo: config (${what}), skyddade tjänster, minne ≥ 8 GiB, oom_kill, inga andra roster-, canary- eller gate-b-enheter.`, why: "Ändringen får bara starta på en frisk box." },
        {
          title: "Gatewayens adress och GPU-adress till ~/roster (0700/0600) och lyssnarkontroll. Ändrar inget på boxen.",
          why: specless ? "Lyssnaren ska vara gatewayens egen innan nyckeln används." : "Lyssnaren ska vara gatewayens egen innan nyckeln används. Modellfil och runtime måste redan vara skrivskyddade för andra (chmod go-w av ägaren); annars stoppar torrkörningen.",
          root: ["grep -E '<HOMESERVER_HOST|PORT|GPU-adress>' gateway.env", "ss -ltnpH", "cat /proc/<lyssnar-pid>/cgroup"],
        },
        {
          title: `Kortlivad maintenance-nyckel op-<körning>-k<n>, giltig ${KEY_TTL_SECONDS / 3600} h, skrivs av root till /run/m5-op/<körning>/maintenance-key.`,
          why: "Runnern måste öppna underhållsfönstret. Nyckeln visas aldrig och återkallas efter verifierat slut.",
          root: [`/bin/sh -s -- mint <körning> <alias> maintenance ${KEY_TTL_SECONDS} maintenance-key   (rotskriptet)`],
        },
        {
          title: "Torrkörning som root i enhetens exakta miljö, med --check-key (GET /admin/maintenance/window, och för grant-only GET /admin/models/grant-only).",
          why: removing ? "Bevisar att nyckeln når underhållsrutterna, att inget fönster är aktivt, att modellerna finns i rostern och att inget annat i configen pekar på dem." : kind === "residents" ? "Bevisar att nyckeln når underhållsrutterna, att inget fönster är aktivt, att modellerna finns i rostern och att gatewayens egen inställning inte lovar mer än den nya." : "Bevisar att nyckeln når underhållsrutterna, att inget fönster är aktivt, GGUF-hashen, runtime-versionen, rättigheter och att rostern tillåter ändringen innan något startas.",
          root: [`systemd-run --unit=<körning>-dryrun --pipe --wait --collect --uid=root -p LoadCredential=maintenance-key:… node --import tsx scripts/roster-change.ts${specless ? ` --${kind}` : ""} --dry-run --check-key`],
        },
        { title: `Du skriver ${specless ? kind : "roster"} för att starta.`, why: "En enda medveten bekräftelse." },
        {
          title: `Start av <körning>.service: RuntimeMaxSec=${win - 120}s, TimeoutStopSec=${STOP_TIMEOUT_SECONDS / 60}min, KillMode=mixed, NoNewPrivileges, nyckeln via LoadCredential.`,
          why: `Runnern öppnar fönstret, ${removing ? "tar bort modellerna ur configen (filerna ligger kvar)" : kind === "residents" ? "skriver vilka modeller som ligger laddade ihop, laddar den första uppsättningen och kontrollerar minnet," : "gör ändringen"} med promote-manuals transaktion (automatisk återställning vid fel), laddar tillbaka modellen som låg i minnet före, och släpper fönstret först när det är bevisat; senast ${win / 60} min efter start.`,
          root: [`systemd-run --unit=<körning> --uid=root … --window-end <start+${win / 60}min> --run-id <körning>   (bevis i ${ROSTER_RUNS_ROOT}/<körning>, root-ägt, läsbart)`, "/bin/sh -s -- remove-key <körning> maintenance-key"],
        },
        {
          title: "Samma kommando väntar sedan, kontrollerar receipt.json (fönster släppt, samma modell laddad som före, ingen avbruten ändring), återkallar nyckeln och skriver ut resultatet.",
          why: "Nyckeln återkallas först när sluttillståndet är bevisat. Avbryts väntan går det att köra finish senare.",
          root: ["/bin/sh -s -- inventory", "/bin/sh -s -- revoke op-<körning>-k<n>", "/bin/sh -s -- remove-run <körning>"],
        },
        {
          title: "abort (från vilket läge som helst): stoppar enheten snällt (en pågående transaktion får bli klar), rapporterar fönstret, återkallar uppgiftens nycklar och tömmer /run/m5-op.",
          why: "Inga föräldralösa nycklar, enheter eller filer. Ett fönster som hålls släpps av servern vid sin TTL.",
          root: ["systemctl stop <körning>.service", "/bin/sh -s -- revoke <alias>"],
        },
      ] satisfies PlanStep[];
    },

    async preflight(ctx) {
      const out: string[] = [];
      if (specless) {
        edit = readEdit(ctx);
        out.push(`Config: ${v(describe(edit))}, fönster ${v(edit.windowSeconds / 60)} min`);
      } else {
        const r = readConfig(ctx);
        config = r.config;
        spec = r.spec;
        out.push(`Config: ${v(config.action)} ${v(spec.key)} (${v(config.ticket)}), spec ${v(config.spec)}, fönster ${v(config.windowSeconds / 60)} min`);
      }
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
      // Every procedure that holds the exclusive window or the GPU excludes the others.
      const busy: string[] = [];
      for (const pattern of ["roster-*", "canary-*", "gate-b-*"]) {
        const listed = await ctx.host.run("systemctl", ["list-units", pattern, "--all", "--plain", "--no-legend", "--no-pager"]);
        busy.push(...lines(listed.stdout).filter((l) => / (active|activating|deactivating) /.test(` ${l} `) && !l.startsWith(`${ctx.state.runId}-dryrun`)));
      }
      if (busy.length > 0) throw new OpError("OTHER_CANARY_UNIT", busy.slice(0, 5).map((l) => v(l.trim().split(/\s+/)[0])));
      out.push("Inga andra roster-, canary- eller gate-b-enheter.");
      return out;
    },

    async prepare(ctx) {
      const origin = await snapshotGatewayInputs(ctx, paths, snapshotDir(ctx));
      if (spec === null && edit === null) throw new OpError("CONFIG_INVALID", ["preflight har inte körts"]);
      // Nothing on the box changes before the typed confirmation: the confirmed runner (root)
      // removes group/other write from the artifacts itself.
      return [`Gatewayens lyssnare: ${v(origin)} (home-gateway), llama-swap: 127.0.0.1:8091`];
    },

    beforeStart(ctx) {
      ctx.state.data["windowEnd"] = new Date(Math.floor(ctx.host.now() / 1000) * 1000 + windowSeconds() * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    },

    unit: unitFor,

    // INFER-671: the owner's chat yes covers this model and action, this exact config and spec, the
    // pinned GGUF and runtime, and the live gateway commit (re-read here, right before start).
    approvalFacts(ctx): Record<string, string> {
      const s = (k: string): string => (typeof ctx.state.data[k] === "string" ? ctx.state.data[k] as string : "");
      const deployed = (ctx.host.readText(join(paths.liveTree, ".deployed-commit")) ?? "").trim();
      const gateway = /^[0-9a-f]{40}$/.test(deployed) ? deployed.slice(0, 12) : "";
      if (gateway !== "") ctx.state.data["approvedGateway"] = deployed;
      else delete ctx.state.data["approvedGateway"];
      // A removal has no spec, GGUF or runtime; its config digest covers the model and the window.
      // For resident sets the config digest covers the sets, the timeouts and the memory floor.
      if (kind === "residents") return { action: edit?.action ?? "", config: s("configSha12"), gateway };
      if (removing) return { model: edit === null ? "" : subject(edit), action: edit?.action ?? "", config: s("configSha12"), gateway };
      return {
        model: spec?.key ?? "",
        action: config?.action ?? "",
        config: s("configSha12"),
        spec: s("specSha12"),
        gguf: config?.ggufSha256.slice(0, 12) ?? "",
        runtime: config === null ? "" : runtimeIdentity(config).slice(0, 12),
        gateway,
      };
    },

    // Before beforeStart this is the latest end if started now.
    occupiedUntil(ctx, estimate) {
      if (estimate) return new Date(ctx.host.now() + windowSeconds() * 1000).toISOString();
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
      const wantRequests = config?.grantOnly === true ? 2 : 1;
      if (r["gatewayRequests"] !== wantRequests) problems.push("fel antal gateway-anrop i torrkörningen");
      if (config?.grantOnly === true && r["grantOnlyLive"] !== true) problems.push("gatewayen döljer inte modellen för nycklar som inte nämner den");
      if (config?.requireToolChoiceNoneStrip === true && r["gatewayToolChoiceNone"] !== true) {
        problems.push("gatewayen annonserar inte toolChoiceNone=strip-tools-v1 (INFER-608)");
      }
      if (r["ready"] !== true) problems.push("runnern säger inte ready");
      for (const p of Array.isArray(r["problems"]) ? r["problems"] : []) problems.push(`runnern: ${v(p)}`);
      const wanted = config ?? edit;
      if (wanted === null || r["model"] !== (edit === null ? spec?.key : subject(edit)) || r["action"] !== wanted.action) problems.push("modell eller åtgärd skiljer sig från configen");
      if (removing && r["removable"] !== true) problems.push("modellerna går inte att ta bort ur den aktuella configen");
      if (kind === "residents" && r["applicable"] !== true) problems.push("den aktuella configen kan inte ta emot ändringen");
      if (!specless && r["ggufSha256Ok"] !== true) problems.push("GGUF-hashen stämmer inte");
      if (!specless && r["runtimeCommitOk"] !== true) problems.push("runtimen stämmer inte med den pinnade versionen");
      for (const unit of PROTECTED_UNITS) {
        if (!protectedUnits.some((u) => u.unit === unit && u.activeState === "active")) problems.push(`${unit} inte aktiv`);
      }
      if (r["runnerRelease"] !== ctx.state.sha) problems.push("runnerns commit är inte den verifierade checkouten");
      if (r["uid"] !== 0) problems.push("torrkörningen körde inte som root");
      if (r["worktreeClean"] !== true) problems.push("checkouten är inte ren enligt enheten (git status som checkoutens ägare)");
      // INFER-671: the digests the unit (and an agent start's facts) are pinned to. They must equal
      // op's own hash of the files its preflight parsed (model, action, GGUF and runtime facts).
      const local: Record<string, string | null> = { configSha256: null, specSha256: null };
      const cfgText = ctx.host.readText(join(ctx.repo, paths.config));
      if (cfgText !== null) local["configSha256"] = createHash("sha256").update(cfgText).digest("hex");
      const specText = config === null ? null : ctx.host.readText(join(ctx.repo, config.spec));
      if (specText !== null) local["specSha256"] = createHash("sha256").update(specText).digest("hex");
      for (const [field, key] of [["configSha256", "configSha12"], ["specSha256", "specSha12"]] as const) {
        if (specless && field === "specSha256") continue;
        const x = r[field];
        if (typeof x === "string" && /^[0-9a-f]{64}$/.test(x) && x === local[field]) ctx.state.data[key] = x.slice(0, 12);
        else {
          delete ctx.state.data[key];
          problems.push(`${field} saknas i torrkörningen eller skiljer sig från op:s egen läsning`);
        }
      }
      if (typeof r["oomKill"] !== "number") problems.push("oom_kill oläsbar i enheten");

      const startMs = ctx.host.now();
      const out = [
        "Nyckel: bekräftad, inget fönster aktivt.",
        removing ? `Ändring: ta bort ${v(r["model"])}, modeller i rostern nu: ${v(r["rosterSize"])}. Modellernas filer ligger kvar.` : edit?.action === "residents" ? `Ändring: laddade ihop blir ${v(r["model"])}, nu ${v(r["liveSets"])}. Minst ${v(edit.minFreeGib)} GiB ska vara ledigt med den första uppsättningen laddad, annars återställs allt.` : `Ändring: ${v(r["action"])} ${v(r["model"])}, GGUF-hash OK: ${v(r["ggufSha256Ok"] === true)}, runtime OK: ${v(r["runtimeCommitOk"] === true)}, modeller i rostern nu: ${v(r["rosterSize"])}.`,
        `Användbart minne: ${v(r["usableGiB"])} GiB. Runner ${v(ctx.state.sha.slice(0, 12))}.`,
        `Om du startar nu: M5:ans modeller är upptagna för alla andra från ca ${v(swedishTime(startMs))} till senast ${v(swedishTime(startMs + (windowSeconds() - 120) * 1000))} (svensk tid), oftast bara några minuter. Nyckeln gäller till ${v(ctx.state.keyExpiresAt === null ? "-" : swedishTime(ctx.state.keyExpiresAt))}.`,
      ];
      if (problems.length > 0) out.push(`Problem: ${problems.length}`);
      return { lines: out, problems };
    },

    journalAllow: (line) => /^\[roster \d{4}-\d{2}-\d{2}T[0-9:.]+Z\] /.test(line),

    async verifyFinish(ctx): Promise<FinishReport> {
      const root = outRoot(ctx, paths.runsRoot);
      const runs = ctx.host.list(root);
      if (runs.length === 0) throw new OpError("RECEIPT_MISSING");
      const latest = join(root, [...runs].sort().at(-1)!);
      const text = ctx.host.readText(join(latest, "receipt.json"));
      if (text === null) throw new OpError("RECEIPT_MISSING");
      let receipt: RosterReceipt & { promoteError?: unknown; startError?: unknown };
      try {
        receipt = JSON.parse(text);
      } catch {
        throw new OpError("RECEIPT_MISSING");
      }
      const unit = await showUnit(ctx.host, `${ctx.state.runId}.service`);
      const out: string[] = [`Enhetens resultat: ${unit.exists ? v(unit.result) : "klar (städad av systemd)"}`];
      const checks = rosterFinishChecks({ ...receipt, mode: kind });
      for (const [ok, label] of checks) out.push(`${ok ? "OK " : "NEJ"} ${label}`);
      out.push(`${removing ? "Borttagen" : "Ändrad"}: ${v(receipt.promoted === true)}${receipt.rolledBack === true ? " (återställd till förra configen)" : ""}${specless ? "" : `, attestering skriven: ${v(receipt.attestationWritten === true)}`}`);
      out.push(`Återladdad modell: ${v(receipt.restoreTarget ?? "ingen låg i minnet")}`);
      if (typeof receipt.startError === "string") out.push(`Startade inte: ${v(receipt.startError)}`);
      if (typeof receipt.promoteError === "string") out.push(`Ändringen misslyckades: ${v(receipt.promoteError)}`);
      if (receipt.mutated === false && typeof receipt.childError === "string") out.push(`Stoppade före ändringen: ${v(receipt.childError)}`);
      if (receipt.recoveryNeeded === true) out.push("En avbruten ändring finns kvar. Stanna: kör inte promote-manual --recover för hand. Återställ inne i ett nytt exklusivt fönster med: npm run op -- roster recover (INFER-620).");
      if (typeof receipt.anomaly === "string") out.push(`Värdavvikelse: ${v(receipt.anomaly)}. Titta på boxen innan något annat körs.`);
      const residency = Array.isArray(receipt.residency) ? receipt.residency : [];
      if (residency.length > 0) out.push(`llama-swap: ${v(residency.join("; "))}`);
      out.push(`Runnern återkallade sin nyckel själv: ${v(receipt.keySelfRevoked === true)}`);
      out.push(`Resultat: ${v(receipt.verdict)}`);
      const summary = ctx.host.readText(join(latest, "summary.md")) ?? "";
      return {
        ok: checks.every(([ok]) => ok),
        lines: out,
        report: [...summary.split("\n").map((l) => v(l)), "", `Rådata på M5: ${v(latest)}`],
      };
    },

    async afterAbort(ctx) {
      const root = outRoot(ctx, paths.runsRoot);
      const runs = ctx.host.list(root);
      const windowEnd = typeof ctx.state.data["windowEnd"] === "string" ? ctx.state.data["windowEnd"] : null;
      if (runs.length === 0) {
        return [ctx.state.startIntentAt === null ? "Inget startades; inget fönster öppnades." : "Runnern skrev inget kvitto; den hann troligen inte öppna fönstret."];
      }
      const text = ctx.host.readText(join(root, [...runs].sort().at(-1)!, "receipt.json"));
      let receipt: RosterReceipt = {};
      try {
        receipt = text === null ? {} : JSON.parse(text);
      } catch {
        receipt = {};
      }
      const out: string[] = [];
      if (receipt.windowClosed === true) out.push("Gatewayen bekräftade att inget fönster är aktivt.");
      else out.push(`Fönstret är inte bevisat släppt. Servern släpper det själv vid sin TTL, senast ${v(windowEnd === null ? "en timme efter start" : swedishTime(Date.parse(windowEnd) - 120_000))}.`);
      if (receipt.recoveryNeeded === true) out.push("En avbruten ändring finns kvar (promote.pending). Återställ med: npm run op -- roster recover.");
      return out;
    },
  };
}

/**
 * Guided fenced recovery for an interrupted promote-manual transaction (INFER-620).
 * Runs `scripts/roster-change.ts --recover` as a transient root unit inside a verified exclusive
 * maintenance window held through residency restoration. Owner-confirmed only (`confirmWord: "recover"`).
 */
export function createRosterRecoverProcedure(paths: RosterPaths = DEFAULT_ROSTER_PATHS): Procedure {
  const winSeconds = ROSTER_RECOVER_WINDOW_SECONDS;
  const unitFor = (ctx: ProcedureContext, mode: "dry-run" | "start"): UnitSpec => {
    const nodeDir = ctx.node.slice(0, ctx.node.lastIndexOf("/")) || "/usr/bin";
    const environment: Record<string, string> = {
      PATH: `${nodeDir}:/usr/local/bin:/usr/bin:/bin`,
      HOME: ctx.host.home,
    };
    if (ctx.state.keyAlias !== null) environment["ROSTER_KEY_ALIAS"] = ctx.state.keyAlias;
    const base = [ctx.node, "--import", "tsx", "scripts/roster-change.ts", "--recover"];
    const windowEnd = typeof ctx.state.data["windowEnd"] === "string" ? ctx.state.data["windowEnd"] : "";
    return {
      name: ctx.state.runId,
      uid: "root",
      workingDirectory: ctx.repo,
      environment,
      properties: [
        `RuntimeMaxSec=${winSeconds - 120}`,
        `TimeoutStopSec=${STOP_TIMEOUT_SECONDS}`,
        "KillMode=mixed",
      ],
      credentials: ctx.credentialPath === null ? [] : [{ name: "maintenance-key", path: ctx.credentialPath }],
      command: mode === "dry-run"
        ? [...base, "--dry-run", "--check-key"]
        : [...base, "--window-end", windowEnd, "--run-id", ctx.state.runId],
    };
  };

  return {
    name: "roster-rec",
    title: "Återställ avbruten modelländring i exklusivt GPU-fönster (INFER-620)",
    confirmWord: "recover",
    key: { scope: "maintenance", ttlSeconds: KEY_TTL_SECONDS, credential: "maintenance-key" },
    keyMinRemainingAtStartSeconds: winSeconds - 120 + STOP_TIMEOUT_SECONDS + KEY_MARGIN_SECONDS,
    minStopTimeoutSeconds: STOP_TIMEOUT_SECONDS,
    finishAfterStart: true,
    errors: ROSTER_ERRORS,

    planSteps: () => [
      { title: "Kontrollera checkouten (ren, mergad på origin/main, node_modules = lockfil). Ändrar inget.", why: "Enheten kör koden härifrån som root; fel kod ska stoppas innan något händer." },
      { title: "Läsande kontroller utan sudo: skyddade tjänster, minne ≥ 8 GiB, oom_kill, inga andra roster-, canary- eller gate-b-enheter.", why: "Återställningen får bara starta på en frisk box." },
      { title: "Gatewayens adress och GPU-adress till ~/roster (0700/0600) och lyssnarkontroll. Ändrar inget på boxen.", why: "Lyssnaren ska vara gatewayens egen innan nyckeln används.", root: ["grep -E '<HOMESERVER_HOST|PORT|GPU-adress>' gateway.env", "ss -ltnpH", "cat /proc/<lyssnar-pid>/cgroup"] },
      { title: `Kortlivad maintenance-nyckel op-roster-rec-<körning>-k<n>, giltig ${KEY_TTL_SECONDS / 3600} h, skrivs av root till /run/m5-op/<körning>/maintenance-key.`, why: "Runnern måste öppna underhållsfönstret. Nyckeln visas aldrig och återkallas efter verifierat slut." },
      { title: "Torrkörning som root med --recover --dry-run --check-key.", why: "Kontrollerar att nyckeln når underhållsrutterna, att inget fönster är aktivt och att promote.pending + säkerhetskopia finns innan något startas." },
      { title: "Du skriver recover för att starta.", why: "Endast ägaren får bekräfta en återställning (ingen agentstart)." },
      { title: `Start av <körning>.service: öppnar exklusivt fönster (${winSeconds / 60} min), kör promote-manual --recover under lås, återladdar förra modellen och släpper fönstret först när allt är bevisat.`, why: "Löser INFER-563/INFER-620: llama-swap startas aldrig om utanför ett verifierat exklusivt fönster." },
      { title: "Verifierar receipt.json, återkallar nyckeln och skriver ut resultatet.", why: "Nyckeln återkallas först när sluttillståndet är bevisat." },
    ] satisfies PlanStep[],

    async preflight(ctx) {
      const out: string[] = [];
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
      const busy: string[] = [];
      for (const pattern of ["roster-*", "canary-*", "gate-b-*"]) {
        const listed = await ctx.host.run("systemctl", ["list-units", pattern, "--all", "--plain", "--no-legend", "--no-pager"]);
        busy.push(...lines(listed.stdout).filter((l) => / (active|activating|deactivating) /.test(` ${l} `) && !l.startsWith(`${ctx.state.runId}-dryrun`)));
      }
      if (busy.length > 0) throw new OpError("OTHER_CANARY_UNIT", busy.slice(0, 5).map((l) => v(l.trim().split(/\s+/)[0])));
      out.push("Inga andra roster-, canary- eller gate-b-enheter.");
      return out;
    },

    async prepare(ctx) {
      const origin = await snapshotGatewayInputs(ctx, paths, snapshotDir(ctx));
      return [`Gatewayens lyssnare: ${v(origin)} (home-gateway), llama-swap: 127.0.0.1:8091`];
    },

    beforeStart(ctx) {
      ctx.state.data["windowEnd"] = new Date(Math.floor(ctx.host.now() / 1000) * 1000 + winSeconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    },

    unit: unitFor,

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
      if (r["mode"] !== "recover") problems.push("mode är inte recover");
      if (r["backendRequests"] !== 0) problems.push("backendRequests är inte 0");
      if (r["gatewayRequests"] !== 1) problems.push("fel antal gateway-anrop i torrkörningen");
      if (r["pendingRecovery"] !== true) problems.push("ingen avbruten ändring (promote.pending) att återställa");
      if (r["backupExists"] !== true) problems.push("säkerhetskopian saknas på disk");
      if (r["ready"] !== true) problems.push("runnern säger inte ready");
      for (const p of Array.isArray(r["problems"]) ? r["problems"] : []) problems.push(`runnern: ${v(p)}`);
      for (const unit of PROTECTED_UNITS) {
        if (!protectedUnits.some((u) => u.unit === unit && u.activeState === "active")) problems.push(`${unit} inte aktiv`);
      }
      if (r["runnerRelease"] !== ctx.state.sha) problems.push("runnerns commit är inte den verifierade checkouten");
      if (r["uid"] !== 0) problems.push("torrkörningen körde inte som root");
      if (typeof r["oomKill"] !== "number") problems.push("oom_kill oläsbar i enheten");

      const startMs = ctx.host.now();
      const out = [
        "Nyckel: bekräftad, inget fönster aktivt.",
        `Återställning: promote.pending finns, säkerhetskopia ${v(r["backupId"] ?? "-")} finns på disk.`,
        `Användbart minne: ${v(r["usableGiB"])} GiB. Runner ${v(ctx.state.sha.slice(0, 12))}.`,
        `Om du startar nu: M5:ans modeller är upptagna för alla andra från ca ${v(swedishTime(startMs))} till senast ${v(swedishTime(startMs + (winSeconds - 120) * 1000))} (svensk tid), oftast bara några minuter.`,
      ];
      if (problems.length > 0) out.push(`Problem: ${problems.length}`);
      return { lines: out, problems };
    },

    journalAllow: (line) => /^\[roster \d{4}-\d{2}-\d{2}T[0-9:.]+Z\] /.test(line),

    async verifyFinish(ctx): Promise<FinishReport> {
      const root = outRoot(ctx, paths.runsRoot);
      const runs = ctx.host.list(root);
      if (runs.length === 0) throw new OpError("RECEIPT_MISSING");
      const latest = join(root, [...runs].sort().at(-1)!);
      const text = ctx.host.readText(join(latest, "receipt.json"));
      if (text === null) throw new OpError("RECEIPT_MISSING");
      let receipt: RosterReceipt & { promoteError?: unknown; startError?: unknown };
      try {
        receipt = JSON.parse(text);
      } catch {
        throw new OpError("RECEIPT_MISSING");
      }
      const unit = await showUnit(ctx.host, `${ctx.state.runId}.service`);
      const out: string[] = [`Enhetens resultat: ${unit.exists ? v(unit.result) : "klar (städad av systemd)"}`];
      const checks = rosterFinishChecks({ ...receipt, mode: "recover" });
      for (const [ok, label] of checks) out.push(`${ok ? "OK " : "NEJ"} ${label}`);
      out.push(`Återställd säkerhetskopia: ${v(receipt.recoveredBackupId ?? "-")}`);
      out.push(`Återladdad modell: ${v(receipt.restoreTarget ?? "ingen låg i minnet")}`);
      if (typeof receipt.startError === "string") out.push(`Startade inte: ${v(receipt.startError)}`);
      if (typeof receipt.promoteError === "string") out.push(`Återställningen misslyckades: ${v(receipt.promoteError)}`);
      if (receipt.mutated === false && typeof receipt.childError === "string") out.push(`Stoppade före ändringen: ${v(receipt.childError)}`);
      if (receipt.recoveryNeeded === true) out.push("En avbruten ändring finns kvar (promote.pending). Stanna och läs journalen innan du gör något mer.");
      if (typeof receipt.anomaly === "string") out.push(`Värdavvikelse: ${v(receipt.anomaly)}. Titta på boxen innan något annat körs.`);
      const residency = Array.isArray(receipt.residency) ? receipt.residency : [];
      if (residency.length > 0) out.push(`llama-swap: ${v(residency.join("; "))}`);
      out.push(`Runnern återkallade sin nyckel själv: ${v(receipt.keySelfRevoked === true)}`);
      out.push(`Resultat: ${v(receipt.verdict)}`);
      const summary = ctx.host.readText(join(latest, "summary.md")) ?? "";
      return {
        ok: checks.every(([ok]) => ok),
        lines: out,
        report: [...summary.split("\n").map((l) => v(l)), "", `Rådata på M5: ${v(latest)}`],
      };
    },

    async afterAbort(ctx) {
      const root = outRoot(ctx, paths.runsRoot);
      const runs = ctx.host.list(root);
      const windowEnd = typeof ctx.state.data["windowEnd"] === "string" ? ctx.state.data["windowEnd"] : null;
      if (runs.length === 0) {
        return [ctx.state.startIntentAt === null ? "Inget startades; inget fönster öppnades." : "Runnern skrev inget kvitto; den hann troligen inte öppna fönstret."];
      }
      const text = ctx.host.readText(join(root, [...runs].sort().at(-1)!, "receipt.json"));
      let receipt: RosterReceipt = {};
      try {
        receipt = text === null ? {} : JSON.parse(text);
      } catch {
        receipt = {};
      }
      const out: string[] = [];
      if (receipt.windowClosed === true) out.push("Gatewayen bekräftade att inget fönster är aktivt.");
      else out.push(`Fönstret är inte bevisat släppt. Servern släpper det själv vid sin TTL, senast ${v(windowEnd === null ? `${winSeconds / 60} min efter start` : swedishTime(Date.parse(windowEnd) - 120_000))}.`);
      if (receipt.recoveryNeeded === true) out.push("En avbruten ändring finns kvar (promote.pending). Lämna kvittot till en agent innan något annat körs.");
      return out;
    },
  };
}
