/**
 * Generic lifecycle of a guided operator procedure (INFER-577, ADR-011).
 *
 *   plan    read-only: every step and every root command with its reason
 *   run     verify checkout → preflight → sudo → prepare → key → dry run → confirm → start
 *           (a procedure with `finishAfterStart` then waits and finishes in the same command)
 *   status  unit state and allow-listed journal lines, no pager
 *   stop    graceful stop of the running unit (SIGTERM; the unit restores on its own)
 *   finish  wait for exit → procedure verifies end state → revoke keys → clean /run
 *   abort   from any state: stop gracefully, report, revoke every key of the procedure, clean
 *
 * Resumption derives the situation from systemd, the key inventory and the key file; preflight,
 * dry run and confirmation always run again. A unit that was ever started is never started again.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";

import { verifyCheckout } from "./checkout.js";
import { COMMON_ERRORS, OpError, describeError, type ErrorEntry } from "./errors.js";
import type { OpHost } from "./host.js";
import { Journal, swedishTime, v } from "./journal.js";
import { KeyBroker, credentialPath, runOfAlias } from "./keys.js";
import type { Procedure, ProcedureContext } from "./procedure.js";
import { ROOT_COMMAND_DISPLAY } from "./root-script.js";
import {
  isRunOf,
  listRuns,
  lockPath,
  openRun,
  recordIntent,
  runDir,
  saveState,
  uniqueRunId,
  type RunState,
} from "./state.js";
import { dryRunArgv, journalLines, requireTransientCredentials, resetFailedUnit, showUnit, startArgv, timespanSeconds } from "./systemd.js";

export interface EngineOptions {
  host: OpHost;
  repo: string;
  node: string;
  runRoot?: string;
  /** Poll interval while waiting for a unit (ms). */
  pollMs?: number;
  /** Progress line interval while waiting in `finish` (ms). */
  progressMs?: number;
  /**
   * INFER-655: start without the typed word, on the owner's yes in chat for exactly this run. `ref`
   * names that approval (e.g. the chat message id); `expect` holds the approved facts, all of which
   * must match what the dry run found. Recorded in the journal.
   */
  agentApproval?: { ref: string; expect: Record<string, string>; notAfter: string; residents: string };
  /** `run` returns after a verified start instead of waiting to finish (run `finish` later). */
  noWait?: boolean;
}

/** The journal and run state keep only this fingerprint of the chat approval reference. */
export function approvalFingerprint(ref: string): string {
  return createHash("sha256").update(ref).digest("hex");
}

/** Facts must match exactly: same keys, same values. Returns the mismatch lines (empty = match). */
export function approvalMismatch(facts: Record<string, string>, expect: Record<string, string>): string[] {
  const out: string[] = [];
  for (const [k, value] of Object.entries(facts)) {
    if (!(k in expect)) out.push(`${k}: godkänt värde saknas (nu ${value})`);
    else if (expect[k] !== value) out.push(`${k}: godkänt ${expect[k]}, nu ${value}`);
  }
  for (const k of Object.keys(expect)) if (!(k in facts)) out.push(`${k}: okänt i den här körningen`);
  return out;
}

export const ACTIONS = ["plan", "run", "status", "stop", "finish", "abort"] as const;
export type Action = (typeof ACTIONS)[number];

export class Engine {
  readonly host: OpHost;
  readonly journal: Journal;
  readonly keys: KeyBroker;
  private readonly pollMs: number;
  private readonly progressMs: number;
  /** Set when this process started the unit (for `finishAfterStart`). */
  private startedNow = false;

  constructor(
    private readonly proc: Procedure,
    private readonly options: EngineOptions,
  ) {
    this.host = options.host;
    this.journal = new Journal(options.host);
    this.keys = new KeyBroker(options.host, options.runRoot ?? "/run/m5-op");
    this.pollMs = options.pollMs ?? 2_000;
    this.progressMs = options.progressMs ?? 5 * 60_000;
  }

  get catalog(): Readonly<Record<string, ErrorEntry>> {
    return { ...COMMON_ERRORS, ...this.proc.errors };
  }

  private say(line: string): void {
    this.journal.say(line);
  }

  private context(state: RunState): ProcedureContext {
    return {
      host: this.host,
      journal: this.journal,
      keys: this.keys,
      state,
      repo: this.options.repo,
      node: this.options.node,
      credentialPath: this.proc.key === null ? null : credentialPath(this.keys.runRoot, state.runId, this.proc.key.credential),
    };
  }

  private attach(state: RunState): void {
    this.journal.attach(join(runDir(this.host, state.runId), "journal.jsonl"));
  }

  /** Runs one action and returns the process exit code. Errors are printed from the catalog. */
  async dispatch(action: Action): Promise<number> {
    try {
      switch (action) {
        case "plan": await this.plan(); break;
        case "run":
          await this.locked(() => this.run());
          // The wait runs without the lock, so stop and abort stay available from another terminal.
          if (this.proc.finishAfterStart === true && this.startedNow && this.options.noWait === true) {
            this.say("");
            this.say(`Startad utan att vänta. Avsluta när enheten är klar:  npm run op -- ${this.proc.name} finish`);
          } else if (this.proc.finishAfterStart === true && this.startedNow) {
            this.say("");
            this.say("Verktyget väntar nu tills körningen är klar och avslutar sedan själv (samma som finish).");
            this.say(`Du kan stänga terminalen; körningen fortsätter. Kör då senare:  npm run op -- ${this.proc.name} finish`);
            await this.finish();
          }
          break;
        case "status": await this.status(); break;
        case "stop": await this.locked(() => this.stop()); break;
        case "finish": await this.finish(); break;
        case "abort": await this.locked(() => this.abort()); break;
      }
      return 0;
    } catch (error) {
      const op = error instanceof OpError ? error : new OpError("INTERNAL", [v(error instanceof Error ? error.name : "fel")]);
      this.journal.event("error", { procedure: this.proc.name, code: op.code });
      this.say("");
      for (const line of describeError(this.catalog, op)) this.say(line);
      return 1;
    } finally {
      try {
        this.writeReceipt();
      } catch {
        // The receipt is a convenience; never let it mask the real outcome.
      }
    }
  }

  private async locked(fn: () => Promise<void>): Promise<void> {
    const path = lockPath(this.host);
    if (!this.host.tryLock(path)) throw new OpError("LOCKED");
    try {
      await fn();
    } finally {
      this.host.unlock(path);
    }
  }

  private async withSudo<T>(fn: () => Promise<T>): Promise<T> {
    this.say("");
    this.say("Nu behövs sudo. Som root körs bara systembinärer (systemctl, systemd-run, nsenter, install, grep, sha256sum, ss, rm).");
    if (!(await this.host.sudoValidate())) throw new OpError("SUDO_DENIED");
    try {
      return await fn();
    } finally {
      await this.host.sudoForget();
    }
  }

  // ── plan ────────────────────────────────────────────────────────────────────────────────

  async plan(): Promise<void> {
    this.say(`${this.proc.title}: plan (ändrar ingenting)`);
    this.say("");
    const steps = this.proc.planSteps({ host: this.host, repo: this.options.repo });
    steps.forEach((step, i) => {
      this.say(`${i + 1}. ${step.title}`);
      this.say(`   Varför: ${step.why}`);
      for (const cmd of step.root ?? []) this.say(`   sudo: ${cmd}`);
    });
    this.say("");
    this.say("Rotskriptet (/bin/sh -s via sudo) har dessa operationer:");
    for (const line of ROOT_COMMAND_DISPLAY) this.say(`   ${line}`);
    this.say("");
    const open = openRun(this.host, this.proc.name);
    this.say(open === null ? "Ingen pågående körning." : `Pågående körning: ${v(open.runId)} (${v(open.phase)}).`);
    const extraArgs = this.proc.planRunArgs !== undefined && this.proc.planRunArgs.length > 0 ? ` ${this.proc.planRunArgs.join(" ")}` : "";
    this.say(`Nästa steg: npm run op -- ${this.proc.name} run${extraArgs}`);
  }

  // ── run ─────────────────────────────────────────────────────────────────────────────────

  async run(): Promise<void> {
    const approval = this.options.agentApproval;
    // INFER-655: refuse an agent start this procedure cannot honour before any state, sudo or key.
    if (approval !== undefined && this.proc.approvalFacts === undefined) throw new OpError("AGENT_START_NOT_ALLOWED");
    const { sha } = await verifyCheckout(this.host, this.options.repo);
    if (approval !== undefined) {
      // The owner's yes covers a period: nothing may start once it has passed.
      const notAfterMs = Date.parse(approval.notAfter);
      if (!/Z$/.test(approval.notAfter) || !Number.isFinite(notAfterMs) || notAfterMs <= this.host.now()) {
        throw new OpError("APPROVAL_EXPIRED", [`godkänt till ${v(approval.notAfter)}`]);
      }
      const early = approvalMismatch({ runner: sha.slice(0, 12) }, { runner: approval.expect["runner"] ?? "" });
      if (early.length > 0) throw new OpError("APPROVAL_MISMATCH", early.map((m) => v(m)));
      this.assertApprovalUnused(approvalFingerprint(approval.ref), null);
    }
    let state = openRun(this.host, this.proc.name);
    if (state === null) {
      state = {
        version: 1,
        procedure: this.proc.name,
        runId: uniqueRunId(this.host, this.proc.name, this.host.now()),
        createdAt: new Date(this.host.now()).toISOString(),
        sha,
        phase: "created",
        keyGeneration: 0,
        keyAlias: null,
        keyExpiresAt: null,
        startIntentAt: null,
        startedAt: null,
        data: { ...(this.proc.initialData ?? {}) },
        intents: [],
      };
      saveState(this.host, state);
    }
    this.attach(state);
    this.journal.event("run", { procedure: this.proc.name, runId: state.runId, sha });
    this.say(`${this.proc.title}: körning ${v(state.runId)}`);
    if (state.sha !== sha) throw new OpError("SHA_CHANGED", [`körningen: ${v(state.sha.slice(0, 12))}`, `utcheckad: ${v(sha.slice(0, 12))}`]);
    const unit = await showUnit(this.host, `${state.runId}.service`);
    if (state.startIntentAt !== null || state.phase === "started" || unit.exists) {
      throw new OpError("UNIT_EXISTS", [`enhet: ${v(state.runId)}`]);
    }
    const ctx = this.context(state);

    this.say("");
    this.say("1. Checkout: ren och mergad på origin/main, node_modules matchar lockfilen. OK");
    this.say("2. Kontroller utan sudo:");
    if (this.proc.key !== null) await requireTransientCredentials(this.host);
    for (const line of await this.proc.preflight(ctx)) this.say(`   ${line}`);
    this.assertApprovalTime(ctx, true);

    await this.withSudo(async () => {
      this.say("3. Förberedelser med sudo:");
      for (const line of await this.proc.prepare(ctx)) this.say(`   ${line}`);
      this.assertApprovalTime(ctx, true);
      if (this.proc.key !== null) await this.ensureKey(state!);
      this.say("4. Torrkörning i exakt samma miljö som enheten:");
      await this.dryRun(ctx);
      await this.confirmAndStart(ctx);
    });
  }

  /** Reuse the run's key only when alias, file and lifetime all hold; otherwise revoke and re-mint. */
  private async ensureKey(state: RunState): Promise<void> {
    const need = this.proc.key!;
    const now = this.host.now();
    if (state.keyAlias !== null) {
      const active = (await this.keys.activeForRun(state.runId)).find((k) => k.alias === state.keyAlias);
      const remaining = active?.expiresAt == null ? -1 : (Date.parse(active.expiresAt) - now) / 1000;
      const file = await this.keys.hasKeyFile(state.runId, need.credential);
      if (active !== undefined && file && remaining >= this.proc.keyMinRemainingAtStartSeconds) {
        this.say(`   Nyckel ${v(state.keyAlias)} (${v(need.scope)}) finns kvar, giltig till ${v(swedishTime(active.expiresAt!))}.`);
        return;
      }
      this.say(`   Nyckel ${v(state.keyAlias)} kan inte återanvändas (${file ? "för kort livslängd kvar" : "filen saknas"}); återkallar och präglar ny.`);
      await this.dropKey(state);
    }
    // Any other active key of this run (e.g. from a crash between mint and save) goes first.
    await this.keys.revokeRun(state.runId);
    state.keyGeneration += 1;
    recordIntent(this.host, state, `mint k${state.keyGeneration}`);
    const alias = await this.keys.mint(state.runId, state.keyGeneration, need);
    state.keyAlias = alias;
    state.keyExpiresAt = new Date(now + need.ttlSeconds * 1000).toISOString();
    saveState(this.host, state);
    this.journal.event("key-minted", { alias, scope: need.scope, expiresAt: state.keyExpiresAt });
    this.say(`   Kortlivad nyckel ${v(alias)} (${v(need.scope)}) präglad, giltig till ${v(swedishTime(state.keyExpiresAt))}. Den visas aldrig.`);
  }

  private async dropKey(state: RunState): Promise<void> {
    recordIntent(this.host, state, "revoke run keys");
    await this.keys.revokeRun(state.runId);
    if (this.proc.key !== null) await this.keys.removeKeyFile(state.runId, this.proc.key.credential);
    state.keyAlias = null;
    state.keyExpiresAt = null;
    saveState(this.host, state);
    this.journal.event("key-revoked", { runId: state.runId });
  }

  private async resetFailed(unit: string): Promise<void> {
    try {
      if (await resetFailedUnit(this.host, unit)) {
        this.journal.event("unit-reset-failed", { unit });
      }
    } catch {
      // Best-effort cleanup: never fail finish/abort or mask dry-run errors.
    }
  }

  private async dryRun(ctx: ProcedureContext): Promise<void> {
    const spec = this.proc.unit(ctx, "dry-run");
    const argv = dryRunArgv(spec);
    // Like the live start: the exact dry-run launch (paths only, never a key) before it happens.
    const launchText = `${JSON.stringify({ unit: `${spec.name}-dryrun`, release: ctx.state.sha, argv }, null, 2)}\n`;
    const dryHash = createHash("sha256").update(launchText).digest("hex");
    // Content-addressed: a retried dry run (e.g. with a re-minted key alias) never overwrites a record.
    this.host.writePrivate(join(runDir(this.host, ctx.state.runId), `launch-dryrun-${dryHash.slice(0, 12)}.json`), launchText);
    recordIntent(this.host, ctx.state, "dry-run");
    this.journal.event("dry-run-intent", { unit: `${spec.name}-dryrun`, sha: ctx.state.sha, launcher: dryHash });
    const res = await this.host.run(argv[0]!, argv.slice(1), { root: true, timeoutMs: 5 * 60_000 });
    const report = this.proc.readDryRun(ctx, res);
    this.journal.event("dry-run", { status: report.problems.length === 0 && report.keyCode === undefined ? "ok" : "problem", code: report.keyCode ?? null });
    for (const line of report.lines) this.say(`   ${line}`);
    if (report.keyCode === "KEY_REJECTED") {
      await this.dropKey(ctx.state);
      await this.resetFailed(`${spec.name}-dryrun.service`);
      throw new OpError("KEY_REJECTED");
    }
    if (report.keyCode !== undefined) {
      await this.resetFailed(`${spec.name}-dryrun.service`);
      throw new OpError(report.keyCode);
    }
    if (report.problems.length > 0) {
      await this.resetFailed(`${spec.name}-dryrun.service`);
      throw new OpError("DRY_RUN_FAILED", report.problems);
    }
  }

  /**
   * The whole occupation (for the canary: the exclusive window) must end within the approved period.
   * Checked as an estimate before sudo and before the key, and exactly after `beforeStart`.
   */
  private assertApprovalTime(ctx: ProcedureContext, estimate: boolean): void {
    const approval = this.options.agentApproval;
    if (approval === undefined) return;
    const until = this.proc.occupiedUntil?.(ctx, estimate) ?? null;
    const untilMs = until === null ? NaN : Date.parse(until);
    if (!Number.isFinite(untilMs) || untilMs > Date.parse(approval.notAfter)) {
      throw new OpError("APPROVAL_EXPIRED", [`körningen håller till ${v(until ?? "okänt")}`, `godkänt till ${v(approval.notAfter)}`]);
    }
  }

  /** A chat approval starts at most one run: refuse when another run that started already holds it. */
  private assertApprovalUnused(fingerprint: string, currentRunId: string | null): void {
    const used = listRuns(this.host, this.proc.name).some((r) =>
      r.runId !== currentRunId && r.data["approvalRefSha256"] === fingerprint && r.startIntentAt !== null);
    if (used) throw new OpError("APPROVAL_USED");
  }

  private async confirmAndStart(ctx: ProcedureContext): Promise<void> {
    const state = ctx.state;
    this.say("");
    const approval = this.options.agentApproval;
    if (approval !== undefined) {
      // INFER-655: the owner approved this exact run in chat; the facts bind that yes to what starts.
      if (this.proc.approvalFacts === undefined) throw new OpError("AGENT_START_NOT_ALLOWED");
      const fingerprint = approvalFingerprint(approval.ref);
      const facts = { runner: state.sha.slice(0, 12), ...this.proc.approvalFacts(ctx) };
      const mismatch = approvalMismatch(facts, approval.expect);
      if (mismatch.length > 0) {
        this.journal.event("agent-approval-mismatch", { approvalRef: fingerprint });
        throw new OpError("APPROVAL_MISMATCH", mismatch.map((m) => v(m)));
      }
      this.assertApprovalUnused(fingerprint, state.runId);
      this.journal.event("agent-approved", { approvalRef: fingerprint, approvedFacts: Object.entries(facts).map(([k, x]) => `${k}=${x}`).join(",") });
      this.say(`5. Start godkänd av ägaren i chatten (referens sha256 ${v(fingerprint.slice(0, 12))}); värdena stämmer: ${Object.entries(facts).map(([k, x]) => `${k}=${v(x)}`).join(", ")}.`);
    } else {
      const answer = await this.host.ask(`5. Skriv ${this.proc.confirmWord} för att starta (allt annat avbryter): `);
      if (answer === null) throw new OpError("CONFIRM_REQUIRED");
      if (answer !== this.proc.confirmWord) throw new OpError("NOT_CONFIRMED");
    }
    if (this.proc.key !== null) {
      const remaining = state.keyExpiresAt === null ? -1 : (Date.parse(state.keyExpiresAt) - this.host.now()) / 1000;
      if (remaining < this.proc.keyMinRemainingAtStartSeconds) throw new OpError("KEY_EXPIRING");
    }
    // INFER-655: the checkout the dry run (and any approval) saw must still be the one that starts:
    // clean and at the same commit. The unit's own preflight checks the pins again.
    const again = await verifyCheckout(this.host, this.options.repo);
    if (again.sha !== state.sha) throw new OpError("CHECKOUT_CHANGED", [`${v(state.sha.slice(0, 12))} → ${v(again.sha.slice(0, 12))}`]);
    await this.proc.beforeStart(ctx);
    this.assertApprovalTime(ctx, false);
    if (approval !== undefined) state.data["approvedResidents"] = approval.residents;
    else delete state.data["approvedResidents"];
    const spec = this.proc.unit(ctx, "start");
    const argv = startArgv(spec);
    // The exact launch, before it happens: the full argv (paths only, never a key) in the run's
    // private directory, its sha256 in the journal.
    const launchText = `${JSON.stringify({ unit: spec.name, release: state.sha, argv }, null, 2)}\n`;
    const launchHash = createHash("sha256").update(launchText).digest("hex");
    this.host.writePrivate(join(runDir(this.host, state.runId), `launch-${launchHash.slice(0, 12)}.json`), launchText);
    // One yes, one started run: the approval is bound in the same state write as the start intent,
    // and a manual (typed) start clears any binding left by an earlier, unstarted agent attempt.
    if (approval !== undefined) {
      const fingerprint = approvalFingerprint(approval.ref);
      this.assertApprovalUnused(fingerprint, state.runId);
      state.data["approvalRefSha256"] = fingerprint;
    } else {
      delete state.data["approvalRefSha256"];
    }
    state.startIntentAt = new Date(this.host.now()).toISOString();
    recordIntent(this.host, state, "start");
    this.journal.event("start-intent", { unit: spec.name, launcher: launchHash });
    const res = await this.host.run(argv[0]!, argv.slice(1), { root: true, timeoutMs: 60_000 });
    if (res.code !== 0) throw new OpError("UNIT_START_FAILED");
    let unit = await showUnit(this.host, `${spec.name}.service`);
    for (let i = 0; i < 30 && unit.activeState === "activating"; i += 1) {
      await this.host.sleep(1_000);
      unit = await showUnit(this.host, `${spec.name}.service`);
    }
    // systemd copied the credential into the unit at start; the source is no longer needed.
    if (this.proc.key !== null) await this.keys.removeKeyFile(state.runId, this.proc.key.credential);
    if (unit.activeState !== "active") throw new OpError("UNIT_START_FAILED", [`tillstånd: ${v(unit.activeState)}/${v(unit.subState)}`]);
    state.phase = "started";
    state.startedAt = new Date(this.host.now()).toISOString();
    saveState(this.host, state);
    this.startedNow = true;
    this.journal.event("started", { unit: spec.name });
    this.say(`Startad: ${v(spec.name)}.service (${v(swedishTime(state.startedAt))}).`);
    if (this.proc.finishAfterStart !== true) {
      this.say(`Följ med:  npm run op -- ${this.proc.name} status`);
      this.say(`När den är klar:  npm run op -- ${this.proc.name} finish`);
    }
  }

  // ── status / stop ───────────────────────────────────────────────────────────────────────

  private latestRun(): RunState | null {
    const runs = listRuns(this.host, this.proc.name);
    return openRun(this.host, this.proc.name) ?? (runs.length === 0 ? null : runs[runs.length - 1]!);
  }

  async status(): Promise<void> {
    const state = this.latestRun();
    if (state === null) throw new OpError("NO_RUN");
    const unit = await showUnit(this.host, `${state.runId}.service`);
    this.say(`${this.proc.title}: körning ${v(state.runId)}, fas ${v(state.phase)}`);
    if (state.startedAt !== null) this.say(`Startad: ${v(swedishTime(state.startedAt))}`);
    this.say(`Enhet: ${unit.exists ? `${v(unit.activeState)}/${v(unit.subState)}` : "finns inte (klar eller inte startad)"}`);
    if (state.keyAlias !== null && state.phase !== "finished" && state.phase !== "aborted") {
      this.say(`Nyckel: ${v(state.keyAlias)}, giltig till ${v(state.keyExpiresAt === null ? "-" : swedishTime(state.keyExpiresAt))}`);
    }
    const lines = state.startIntentAt === null ? [] : await journalLines(this.host, `${state.runId}.service`, (l) => this.proc.journalAllow(l));
    if (lines === null) this.say("Journalen gick inte att läsa.");
    else if (lines.length > 0) {
      this.say("Senaste raderna i journalen:");
      for (const line of lines) this.say(`  ${v(line)}`);
    }
    const running = unit.exists && (unit.activeState === "active" || unit.activeState === "activating" || unit.activeState === "deactivating");
    if (state.phase === "started" && !running) {
      this.say("");
      this.say(`!!! Enheten har avslutats men finish är inte kört. Kör nu:  npm run op -- ${this.proc.name} finish`);
    } else if (state.phase === "created" && state.startIntentAt === null) {
      this.say(`Inget är startat. Fortsätt med:  npm run op -- ${this.proc.name} run   (eller abort för att städa)`);
    }
  }

  private async assertStopTimeout(unitName: string): Promise<void> {
    const unit = await showUnit(this.host, unitName);
    const seconds = timespanSeconds(unit.timeoutStopUSec);
    if (seconds === null || seconds < this.proc.minStopTimeoutSeconds) {
      throw new OpError("STOP_TIMEOUT_TOO_SHORT", [`TimeoutStopSec: ${v(unit.timeoutStopUSec || "okänd")}`]);
    }
  }

  async stop(): Promise<void> {
    const state = openRun(this.host, this.proc.name);
    if (state === null || state.startIntentAt === null) throw new OpError("NO_RUN");
    this.attach(state);
    const name = `${state.runId}.service`;
    const unit = await showUnit(this.host, name);
    if (!unit.exists || unit.activeState === "inactive" || unit.activeState === "failed") {
      this.say(`Enheten kör inte. Kör:  npm run op -- ${this.proc.name} finish`);
      return;
    }
    await this.assertStopTimeout(name);
    await this.withSudo(async () => {
      recordIntent(this.host, state, "stop");
      const res = await this.host.run("systemctl", ["stop", "--no-block", name], { root: true });
      if (res.code !== 0) throw new OpError("UNIT_STILL_RUNNING");
    });
    this.journal.event("stop-requested", { unit: state.runId });
    this.say("Stopp begärt (SIGTERM). Enheten återställer och släpper själv inom sin stoppfrist.");
    this.say(`Kör sedan:  npm run op -- ${this.proc.name} finish`);
  }

  // ── finish ──────────────────────────────────────────────────────────────────────────────

  private async waitForExit(unitName: string): Promise<void> {
    let lastProgress = this.host.now();
    for (;;) {
      const unit = await showUnit(this.host, unitName);
      const running = unit.exists && (unit.activeState === "active" || unit.activeState === "activating" || unit.activeState === "deactivating" || unit.activeState === "reloading");
      if (!running) return;
      if (this.host.now() - lastProgress >= this.progressMs) {
        this.say(`  ${v(swedishTime(this.host.now()))}: kör fortfarande (${v(unit.subState)}). Ctrl-C går bra; kör finish igen senare.`);
        lastProgress = this.host.now();
      }
      await this.host.sleep(this.pollMs);
    }
  }

  async finish(): Promise<void> {
    const state = openRun(this.host, this.proc.name);
    if (state === null) throw new OpError("NO_RUN");
    this.attach(state);
    if (state.startIntentAt === null) {
      this.say(`Inget har startats i ${v(state.runId)}. Kör run för att starta, eller abort för att städa.`);
      throw new OpError("NO_RUN");
    }
    const name = `${state.runId}.service`;
    this.say(`${this.proc.title}: väntar på att ${v(name)} avslutas ...`);
    // Waiting takes no lock: `stop` and `abort` must work meanwhile. Verification and revocation
    // take it, and re-read the run so an abort in between is respected.
    await this.waitForExit(name);
    await this.locked(async () => {
      const current = openRun(this.host, this.proc.name);
      if (current === null || current.runId !== state.runId) throw new OpError("NO_RUN");
      this.attach(current);
      const unit = await showUnit(this.host, name);
      if (unit.exists && ["active", "activating", "deactivating", "reloading"].includes(unit.activeState)) throw new OpError("UNIT_STILL_RUNNING");
      await this.finishRun(current);
    });
  }

  private async finishRun(state: RunState): Promise<void> {
    const ctx = this.context(state);
    this.say("Enheten har avslutats. Verifierar sluttillståndet:");
    const report = await this.proc.verifyFinish(ctx);
    for (const line of report.lines) this.say(`  ${line}`);
    if (!report.ok) {
      this.journal.event("finish-unverified", { runId: state.runId });
      throw new OpError("FINISH_NOT_VERIFIED");
    }
    await this.withSudo(async () => {
      recordIntent(this.host, state, "revoke after verified finish");
      const revoked = await this.keys.revokeRun(state.runId);
      await this.keys.removeRunDir(state.runId);
      this.journal.event("keys-revoked", { count: revoked.length });
      this.say(`Nycklar återkallade och kontrollerade: ${revoked.length === 0 ? "ingen aktiv kvar (enheten återkallade sin egen)" : v(revoked.join(", "))}.`);
      // Clear failed state only after verifyFinish() has inspected the unit and receipt.
      await this.resetFailed(`${state.runId}.service`);
    });
    state.phase = "finished";
    saveState(this.host, state);
    this.journal.event("finished", { runId: state.runId });
    this.say("");
    this.say("Klart. Resultat att klistra in i ticketen:");
    this.say("");
    for (const line of report.report) this.say(line);
  }

  // ── abort ───────────────────────────────────────────────────────────────────────────────

  async abort(): Promise<void> {
    const open = listRuns(this.host, this.proc.name).filter((s) => s.phase === "created" || s.phase === "started");
    const state = open.length === 0 ? null : open[open.length - 1]!;
    if (state !== null) this.attach(state);
    this.say(`${this.proc.title}: abort${state === null ? " (ingen pågående körning; städar nycklar och /run)" : ` av ${v(state.runId)}`}`);
    await this.withSudo(async () => {
      for (const run of open) {
        recordIntent(this.host, run, "abort");
        for (const name of [`${run.runId}.service`, `${run.runId}-dryrun.service`]) {
          const unit = await showUnit(this.host, name);
          if (!unit.exists || unit.activeState === "inactive" || unit.activeState === "failed") continue;
          // Only the procedure's own unit recovers on stop and needs the long stop grace; the
          // read-only dry-run unit uses systemd's default and is stopped without that check.
          const dryRunUnit = name.endsWith("-dryrun.service");
          if (!dryRunUnit) await this.assertStopTimeout(name);
          this.say(`Stoppar ${v(name)} (SIGTERM, väntar på att den återställer själv) ...`);
          const seconds = timespanSeconds(unit.timeoutStopUSec) ?? 0;
          const res = await this.host.run("systemctl", ["stop", name], { root: true, timeoutMs: (Math.min(seconds, 3600) + 120) * 1000 });
          if (res.code !== 0) throw new OpError("UNIT_STILL_RUNNING");
          this.journal.event("unit-stopped", { unit: name });
        }
        for (const line of await this.proc.afterAbort(this.context(run))) this.say(`  ${line}`);
        // Clear failed state only after afterAbort() has had a chance to inspect unit/journal state.
        for (const name of [`${run.runId}.service`, `${run.runId}-dryrun.service`]) {
          await this.resetFailed(name);
        }
      }
      // Every op key of this procedure goes, whichever run it belongs to.
      const ours = (runId: string | null): boolean => runId !== null && isRunOf(this.proc.name, runId);
      const active = (await this.keys.inventory()).filter((k) => k.status === "active" && ours(runOfAlias(k.alias)));
      for (const key of active) await this.keys.revoke(key.alias);
      const left = (await this.keys.inventory()).filter((k) => k.status === "active" && ours(runOfAlias(k.alias)));
      if (left.length > 0) throw new OpError("KEY_REVOKE_FAILED", left.map((k) => `kvar: ${v(k.alias)}`));
      for (const dir of await this.keys.runDirs()) {
        if (ours(dir)) await this.keys.removeRunDir(dir);
      }
      this.say(`Nycklar: ${active.length === 0 ? "inga aktiva" : `${active.length} återkallade`}; /run/m5-op städad.`);
    });
    for (const run of open) {
      run.phase = "aborted";
      run.keyAlias = null;
      saveState(this.host, run);
    }
    this.journal.event("aborted", { count: open.length });
    this.say("Abort klar.");
  }

  // ── receipt ─────────────────────────────────────────────────────────────────────────────

  /** A short, safe summary of the newest run for pasting to an agent. */
  private writeReceipt(): void {
    const state = this.latestRun();
    if (state === null) return;
    const journal = this.host.readText(join(runDir(this.host, state.runId), "journal.jsonl")) ?? "";
    const lines = [
      `# op ${this.proc.name} ${state.runId}`,
      "",
      `- fas: ${v(state.phase)}`,
      `- commit: ${v(state.sha)}`,
      `- enhet: ${v(state.runId)}.service`,
      `- nyckel: ${v(state.keyAlias)} (giltig till ${v(state.keyExpiresAt)})`,
      `- startad: ${v(state.startedAt)}`,
      "",
      "## Avsikter",
      ...state.intents.map((i) => `- ${v(i.at)} ${v(i.action)}`),
      "",
      "## Journal (tillåtelselista)",
      "```",
      ...journal.trim().split("\n").slice(-60),
      "```",
      "",
    ];
    this.host.writePrivate(join(runDir(this.host, state.runId), "receipt.md"), lines.join("\n"));
  }
}
