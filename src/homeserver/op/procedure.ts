/**
 * A guided operator procedure (INFER-577, ADR-011).
 *
 * The engine owns the generic lifecycle: checkout verification, lock, intents, sudo session,
 * short-lived key, dry run in the unit's exact environment, one typed confirmation, start,
 * status, stop, finish (verify, then revoke) and abort. A procedure supplies only what is specific
 * to its task: read-only preflight, the root-side preparation, the unit it runs, how to read its
 * dry run, and how to verify its end state.
 */
import type { CommandResult } from "./host.js";
import type { ErrorEntry } from "./errors.js";
import type { Journal } from "./journal.js";
import type { KeyBroker, KeyNeed } from "./keys.js";
import type { OpHost } from "./host.js";
import type { RunState } from "./state.js";
import type { UnitSpec } from "./systemd.js";

export interface ProcedureContext {
  host: OpHost;
  journal: Journal;
  keys: KeyBroker;
  state: RunState;
  /** Absolute path of the verified checkout the unit runs from. */
  repo: string;
  /** Absolute path of the node binary running the tool (the unit uses the same one). */
  node: string;
  /** Root-only credential path in /run/m5-op, or null when the procedure needs no key. */
  credentialPath: string | null;
}

export interface PlanStep {
  title: string;
  why: string;
  /** Commands that run through `sudo -n`, shown verbatim (root script calls by operation). */
  root?: string[];
}

export interface DryRunReport {
  /** Lines for the owner (already safe). */
  lines: string[];
  /** Problems that stop the run (already safe). */
  problems: string[];
  /** A key problem the engine handles specially. */
  keyCode?: "KEY_AGENT_SCOPE" | "KEY_REJECTED" | "WINDOW_ACTIVE";
}

export interface FinishReport {
  ok: boolean;
  /** Verification lines (already safe). */
  lines: string[];
  /** Result block to paste into a ticket (already safe). */
  report: string[];
}

export interface Procedure {
  /** Short lowercase name, also the unit and alias prefix (≤ 10 chars). */
  name: string;
  title: string;
  /** Word the owner types to start. */
  confirmWord: string;
  key: KeyNeed | null;
  /** The key must still be valid this long when the unit starts (runtime + stop grace + margin). */
  keyMinRemainingAtStartSeconds: number;
  /**
   * `run` waits for the unit and finishes (verify, revoke) in the same command, so the owner
   * starts the whole procedure with one command. `finish` still works if the wait is interrupted.
   */
  finishAfterStart?: boolean;
  /** Optional extra args appended to `npm run op -- <name> run` in `plan` output (e.g. `--config <name>`). */
  readonly planRunArgs?: readonly string[];
  /** Optional non-secret initial `state.data` entries persisted when creating a new run. */
  readonly initialData?: Readonly<Record<string, string | number | boolean | null>>;
  /** TimeoutStopSec the unit must have before `stop`/`abort` may stop it. */
  minStopTimeoutSeconds: number;
  errors: Readonly<Record<string, ErrorEntry>>;
  planSteps(ctx: { host: OpHost; repo: string }): PlanStep[];
  /** Read-only, no sudo. Returns summary lines; throws OpError. */
  preflight(ctx: ProcedureContext): Promise<string[]>;
  /** Root-side preparation (snapshots, listener checks). Returns summary lines; throws OpError. */
  prepare(ctx: ProcedureContext): Promise<string[]>;
  /** Called once just before the start intent; may set `ctx.state.data` or re-check live inputs. */
  beforeStart(ctx: ProcedureContext): void | Promise<void>;
  unit(ctx: ProcedureContext, mode: "dry-run" | "start"): UnitSpec;
  readDryRun(ctx: ProcedureContext, result: CommandResult): DryRunReport;
  /**
   * Opt-in for an agent start (`run --approved-by-chat`, INFER-655): the facts the owner approved in
   * chat, read after a clean dry run (e.g. config hash, grading mode). The engine adds `runner` (the
   * verified checkout) and requires every fact to equal the caller's `--expect`. Absent = only the
   * typed confirmation can start this procedure.
   */
  approvalFacts?(ctx: ProcedureContext): Record<string, string>;
  /**
   * With `approvalFacts`: the ISO time (Z) by which everything the run occupies is released, after
   * `beforeStart` (`estimate` false), or if it started now (`estimate` true, before sudo and before
   * the key). An agent start is refused when it is later than the approval's `--not-after`.
   */
  occupiedUntil?(ctx: ProcedureContext, estimate: boolean): string | null;
  /** Journal lines that may be shown by `status` (allow-list). */
  journalAllow(line: string): boolean;
  verifyFinish(ctx: ProcedureContext): Promise<FinishReport>;
  /** After the unit is stopped on abort: report what still needs the owner (no backend mutation). */
  afterAbort(ctx: ProcedureContext): Promise<string[]>;
}
