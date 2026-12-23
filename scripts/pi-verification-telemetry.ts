import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Gate D's canonical transcript classifier (evals ADR 0012: gille-inference owns Gate D mechanism).
// The runner, analysis of saved pi transcripts and Code Battle (via its pinned revision) share this
// module. Originally derived from Code Battle's verification telemetry (CBATTLE-14, INFER-521).
// INFER-550 replaced the regex normalization with one linear tokenizer plus token-level
// classification (see "Shell front end" below). The invariant is asymmetric: a check is credited
// only when certain it ran, an edit is recorded whenever one may have happened. Keep the schema
// string so rows say which classifier produced them.
/**
 * Content-blind verification-behaviour telemetry for one pi run (CBATTLE-14 §3).
 *
 * Reads pi's `--mode json` NDJSON events (the same stream gille-inference's
 * scripts/pi-benchmark-telemetry.ts consumes) and answers, per run: did the agent type-check, did it
 * run the tests, did it do so after its last edit, what were the outcomes, and did it stop while a
 * check it ran was red. The summary holds counters, enums and turn indices only: no commands, paths,
 * file contents or model text, so it may enter shared result rows (Guest traffic stays content-blind).
 *
 * This is the *explanatory* metric. The primary metric is grader-derived (`at-stop.sh` re-runs tsc
 * and the visible tests on the final workspace), because command classification can be fooled
 * (see DECISIONS.md D7 and the classifier limits documented below).
 */


type JsonObject = Record<string, unknown>;
export type CheckKind = "typecheck" | "tests";
export type Outcome = "passed" | "failed" | "unknown";
export type VerificationClass =
  | "no-edit"
  | "never-checked"
  | "checked-before-last-edit-only"
  | "stopped-on-red"
  | "checked-green-after-last-edit"
  | "checked-after-last-edit-unknown";

export interface VerificationSummary {
  schema: "gate-d-r3/verification-telemetry@1";
  turns: number;
  edits: number;
  bashMutations: number;
  /**
   * Bash edits (a subset of bashMutations) recorded only because they MAY have happened: every
   * mutating segment runs code the classifier cannot see (`node codemod.js`, `./fix.sh`), or was
   * conditional and may have been skipped (`npm test || sed -i …`).
   */
  uncertainEdits: number;
  firstEditTurn: number | null;
  lastEditTurn: number | null;
  typecheckRuns: number;
  testRuns: number;
  typecheckAfterLastEdit: boolean;
  testsAfterLastEdit: boolean;
  lastTypecheckOutcome: Outcome | null;
  lastTestOutcome: Outcome | null;
  /** A check that ran after the last edit ended red and was never re-run green. */
  stoppedWithFailingCheck: boolean;
  /** Check commands whose exit status cannot be attributed (pipes, `;`, `||`, compound failures). */
  ambiguousCheckOutcomes: number;
  verificationClass: VerificationClass;
  unparseableLines: number;
}

/**
 * How far a bash exit status can be attributed to the checks in the command:
 *  - exact: one segment, no pipe; its status is the check's status;
 *  - and-chain: `a && b && ...` without pipes; success means every check passed, failure is unknown;
 *  - none: pipes, `;`, `||` or newlines; the status says nothing reliable about any check.
 */
export type Attribution = "exact" | "and-chain" | "none";

interface PendingCheck {
  kinds: CheckKind[];
  /** Position of each check (parallel to kinds), from segmentPosition. */
  positions: number[];
  /** Segment index of each check (parallel to kinds). */
  segments: number[];
  attribution: Attribution;
  /** Per segment: it runs whatever the earlier segments did (first, or after `;`, `&`, newline). */
  unconditional: boolean[];
  /** As in Classification. */
  errexit: number | null;
}

interface PendingMutation {
  command: Classification;
  /** Position of each mutating segment (parallel to command.mutationSegments). */
  positions: number[];
}

/**
 * Whether segment i surely ran. A zero exit of an exact command or of a pure `&&` chain shows that
 * every segment ran; otherwise only segments that run unconditionally are known to have run
 * (`false && npm test; echo done` exits 0 without running the test: Codex review).
 */
function segmentRan(
  i: number,
  c: { unconditional: boolean[]; attribution: Attribution; errexit: number | null },
  isError: unknown,
): boolean {
  if (isError === false && c.attribution !== "none") return true;
  // Under `set -e` a failure ends the shell: a failed command may have stopped before i.
  if (c.errexit !== null && i > c.errexit && isError !== false) return false;
  return c.unconditional[i] === true;
}

/**
 * The mutating segments that may have edited something, given how the command ended, as indices
 * into mutationSegments. This is the
 * edit side of the invariant: a segment is dropped only when the exit status, or a literal
 * `true`/`false`, rules it out. `npm test || sed -i …` exits 0 whether the sed ran or not, so it
 * counts; in a failed `npm test && sed -i …` the sed either never ran or failed, so it does not.
 *
 * Two linear passes over the exit statuses each segment may leave behind (`$?` is zero or not):
 * forward for what is reachable, backward for what can still end in the observed status.
 */
function segmentsThatMayHaveEdited(c: Classification, exit: "passed" | "failed" | "error"): number[] {
  const n = c.segmentCount;
  const OK = 1, BAD = 2;
  // The status shows nothing about any one segment when the call was killed or refused, when a
  // background job was started, or when `set -e` may have ended the shell at any segment.
  const observed = exit === "error" || c.background || (c.errexit !== null && exit === "failed")
    ? OK | BAD
    : exit === "passed" ? OK : BAD;
  const runsAfter = (i: number, previous: number): number => {
    if (c.unconditional[i] === true) return OK | BAD;
    return c.before[i] === "&&" ? previous & OK : previous & BAD;
  };
  // reachable[i]: statuses possible just before segment i.
  const reachable: number[] = [OK];
  for (let i = 0; i < n; i++) {
    const previous = reachable[i]!;
    const ran = runsAfter(i, previous);
    reachable.push((ran !== 0 ? c.statuses[i]! : 0) | (c.unconditional[i] === true ? 0 : previous & ~ran));
  }
  // endable[i]: statuses after segment i - 1 from which the command can end as observed.
  const endable: number[] = new Array<number>(n + 1).fill(0);
  endable[n] = observed;
  for (let i = n - 1; i >= 0; i--) {
    for (const s of [OK, BAD]) {
      const after = runsAfter(i, s) !== 0 ? c.statuses[i]! : s;
      if ((after & endable[i + 1]!) !== 0) endable[i] = endable[i]! | s;
    }
  }
  return [...c.mutationSegments.keys()].filter((k) => {
    const segment = c.mutationSegments[k]!;
    if (runsAfter(segment, reachable[segment]!) === 0) return false;
    // A plain mutator that failed changed nothing; anything else may have edited before failing.
    const statuses = c.mutationEffects[k] === "all-or-nothing" ? OK : c.statuses[segment]!;
    return (statuses & endable[segment + 1]!) !== 0;
  });
}

interface CheckRecord {
  kind: CheckKind;
  seq: number;
  outcome: Outcome;
  /** The tool call and its [start, end] on the event clock, for overlap tests. */
  call: string;
  start: number;
  end: number;
}

interface EditRecord {
  call: string;
  start: number;
  end: number;
}

// ---------------------------------------------------------------------------------------------
// Shell front end (INFER-550). One linear tokenizer keeps word boundaries, quoting, expansions,
// redirects and assignment syntax; classification then works on tokens, never on re-joined text.
//
// Invariant: a check is credited only when the parser is CERTAIN the named checker ran with no
// query flag; an edit is recorded whenever one MAY have happened. Anything the front end cannot
// resolve (unknown wrapper flags, `$VAR` in a checker's argv, compound commands, over-length
// input) therefore earns no check credit, and its mutation tokens still count as an edit.
// Every scan below is a single pass or bounded by the token count: no nested-quantifier regexes
// run on transcript text.
// ---------------------------------------------------------------------------------------------

/** A command longer than this is treated as unparseable (no check credit; edit if a mutation token appears). */
const MAX_COMMAND_CHARS = 8192;
/** Past this the text is not scanned at all, and may have edited. */
const MAX_FALLBACK_CHARS = 1_000_000;
const MAX_PAYLOAD_DEPTH = 3;

interface Word {
  text: string;
  /** Any part of the word was quoted or escaped. */
  quoted: boolean;
  /** The word contains a `$` parameter expansion (its value is unknown). */
  expands: boolean;
}
interface Redirect {
  op: ">" | ">>" | ">|" | "&>" | "&>>" | ">&" | "<" | "<>";
  target: Word | null;
}
interface Stage {
  words: Word[];
  redirects: Redirect[];
}
interface Scan {
  /** Segments between `&&`, `||`, `;`, `&` and newlines; each holds its pipeline stages. */
  segments: Stage[][];
  /** The separator before each segment ("" for the first). */
  before: string[];
  separators: Set<string>;
  parseable: boolean;
}

// Compound-command keywords at command position: the body's execution is conditional or repeated,
// so the whole command is unparseable (`while false; do npm test; done` ran no test).
const RESERVED = new Set(["if", "then", "else", "elif", "fi", "for", "while", "until", "do", "done", "case",
  "esac", "function", "select", "{", "}", "!", "[[", "]]", "coproc",
  // Builtins that end or redirect the shell: what follows them may never run (`exit 0 && npm test`).
  "exit", "return", "exec", "source", ".", "break", "continue", "trap"]);
const isAssignment = (w: Word) => !w.quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w.text);

/**
 * Tokenize a shell command in one pass. Pipes split a segment into stages without cutting the
 * segment, so `npm test | tail` stays one segment (its segment positions and attribution are part
 * of the telemetry contract). Unparseable: heredoc/here-string, command substitution, backticks,
 * `$'..'`, subshells/process substitution, unbalanced quotes, compound-command keywords, `{fd}>`.
 */
function scan(command: string): Scan {
  const segments: Stage[][] = [];
  const before: string[] = [];
  const separators = new Set<string>();
  let parseable = command.length <= MAX_COMMAND_CHARS;
  let stages: Stage[] = [];
  let stage: Stage = { words: [], redirects: [] };
  let lastSep = "";
  let afterPipe = false;
  let pendingRedirect: Redirect | null = null;
  let commandStarted = false; // a non-assignment word has begun the current stage's command
  let word: string | null = null;
  let quoted = false;
  let expands = false;

  const stageHasContent = () => stage.words.length > 0 || stage.redirects.length > 0;
  const endWord = () => {
    if (word === null) return;
    const w: Word = { text: word, quoted, expands };
    word = null; quoted = false; expands = false;
    if (pendingRedirect !== null) { pendingRedirect.target = w; pendingRedirect = null; return; }
    // A reserved word makes the command unparseable only where a command starts (after any
    // leading assignments), never as an argument (`echo done`).
    if (!commandStarted && !w.quoted && RESERVED.has(w.text)) parseable = false;
    if (!isAssignment(w)) commandStarted = true;
    stage.words.push(w);
  };
  const endStage = () => {
    endWord();
    if (stageHasContent() || stages.length > 0) stages.push(stage);
    stage = { words: [], redirects: [] };
    commandStarted = false;
  };
  const cut = () => {
    endStage();
    const real = stages.filter((s) => s.words.length > 0 || s.redirects.length > 0);
    if (real.length > 0) { segments.push(real); before.push(segments.length === 1 ? "" : lastSep); }
    stages = [];
  };
  const startRedirect = (op: Redirect["op"]) => {
    const r: Redirect = { op, target: null };
    stage.redirects.push(r);
    pendingRedirect = r;
  };
  if (!parseable) return { segments, before, separators, parseable };

  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    const next = command[i + 1];
    if (c === "'") {
      const close = command.indexOf("'", i + 1);
      if (close < 0) { parseable = false; break; }
      word = (word ?? "") + command.slice(i + 1, close); quoted = true; i = close; continue;
    }
    if (c === '"') {
      word = word ?? ""; quoted = true;
      let j = i + 1;
      for (; j < command.length && command[j] !== '"'; j++) {
        const d = command[j]!;
        if (d === "\\") { word += command[j + 1] ?? ""; j++; continue; }
        if (d === "`" || (d === "$" && command[j + 1] === "(")) parseable = false;
        if (d === "$" && /[A-Za-z_{0-9@*#?!$-]/.test(command[j + 1] ?? "")) expands = true;
        word += d;
      }
      if (j >= command.length) { parseable = false; break; }
      i = j; continue;
    }
    if (c === "\\") {
      if (next === "\n") { i++; continue; } // line continuation
      word = (word ?? "") + (next ?? ""); quoted = true; i++; continue;
    }
    if (c === "`" || (c === "$" && (next === "(" || next === "'" || next === '"')) || c === "(" || c === ")") {
      parseable = false; word = (word ?? "") + c; continue;
    }
    if (c === "$" || c === "{") { expands = true; word = (word ?? "") + c; continue; }
    if (c === " " || c === "\t" || c === "\r") { endWord(); continue; }
    if (c === "#" && word === null) { while (i + 1 < command.length && command[i + 1] !== "\n") i++; continue; }
    if (c === "<") {
      if (next === "<") { parseable = false; i++; continue; } // heredoc or here-string
      if (next === "(") { parseable = false; continue; }
      // An all-digit unquoted word before a redirect operator is its fd number, not an argument.
      if (word !== null && !quoted && /^\d+$/.test(word)) word = null; else endWord();
      if (next === ">") { startRedirect("<>"); i++; } else startRedirect("<");
      continue;
    }
    if (c === ">" || (c === "&" && next === ">")) {
      if (word !== null && /^\{[A-Za-z0-9_]+\}$/.test(word)) parseable = false; // {fd}> allocation
      if (word !== null && !quoted && /^\d+$/.test(word)) word = null; else endWord();
      let op: Redirect["op"];
      if (c === "&") { // &> or &>>
        op = command[i + 2] === ">" ? "&>>" : "&>"; i += op.length - 1;
      } else if (next === ">") { op = ">>"; i++; }
      else if (next === "|") { op = ">|"; i++; }
      else if (next === "&") { op = ">&"; i++; }
      else op = ">";
      startRedirect(op);
      continue;
    }
    if ((c === "&" && next === "&") || (c === "|" && next === "|")) {
      separators.add(c + next); cut(); lastSep = c + next; afterPipe = false; i++; continue;
    }
    if (c === "|") {
      separators.add("|");
      if (word === null && !stageHasContent()) parseable = false; // `| cmd`: a syntax error
      endStage(); if (next === "&") i++; afterPipe = true; continue;
    }
    if (c === "&") { separators.add("&"); cut(); lastSep = "&"; afterPipe = false; continue; }
    if (c === "\n") {
      endWord();
      // A newline right after `&&`, `||` or `|` continues the command: the condition still holds.
      if (afterPipe && !stageHasContent()) continue;
      if (!stageHasContent() && stages.length === 0 && (lastSep === "&&" || lastSep === "||")) continue;
      separators.add("\n"); cut(); lastSep = "\n"; continue;
    }
    if (c === ";") { separators.add(";"); cut(); lastSep = ";"; afterPipe = false; if (next === ";" || next === "&") parseable = false; continue; }
    if (afterPipe) afterPipe = false;
    word = (word ?? "") + c;
  }
  endWord();
  if (pendingRedirect !== null) parseable = false; // a redirect with no target
  // A trailing `&&`, `||` or `|` is a syntax error: the shell runs nothing.
  if (!stageHasContent() && (afterPipe || (stages.length === 0 && (lastSep === "&&" || lastSep === "||")))) parseable = false;
  cut();
  return { segments, before, separators, parseable };
}

// ---- wrapper resolution ----------------------------------------------------------------------

interface Resolved {
  /** The invoked program and its arguments once wrappers are peeled. */
  argv: Word[];
  /** `command -v`-style lookup: the program is named, not run. */
  lookup: boolean;
  /** A wrapper or payload could not be peeled with certainty. */
  unresolved: boolean;
  /** Text of an unresolved payload, scanned conservatively for mutations. */
  residual: string;
}

const UNSAFE_ASSIGNMENT = /^(?:PATH|NODE_OPTIONS|BASH_ENV|ENV|LD_[A-Z_]+|DYLD_[A-Z_]+|SHELL|IFS|NODE_PATH)=/;
const SYSTEM_BIN = /^(?:\/usr\/local\/bin|\/usr\/bin|\/bin|\/opt\/homebrew\/bin)\//;
/** The program's name: bare, a `node_modules/.bin/` entry, or a standard system bin path. */
function programName(w: Word): string {
  const t = w.text;
  if (!t.includes("/")) return t;
  if (/^\.\/[^/]+$/.test(t)) return t.slice(2);
  const m = /^(?:\.{0,2}\/)?(?:[^/]+\/)*node_modules\/\.bin\/([A-Za-z0-9_.-]+)$/.exec(t);
  if (m !== null) return m[1]!;
  if (SYSTEM_BIN.test(t)) return t.slice(t.lastIndexOf("/") + 1);
  return t; // `/tmp/tsc` is not tsc
}

/** A single simple command in a quoted payload (`npx -c`, `env -S`): else null. */
function simplePayload(text: string): Word[] | null {
  const s = scan(text);
  if (!s.parseable || s.segments.length !== 1 || s.segments[0]!.length !== 1) return null;
  const stage = s.segments[0]![0]!;
  return stage.redirects.length === 0 && s.separators.size === 0 ? stage.words : null;
}

const NICE_ADJUSTMENT = /^[+-]?\d+$/;
const DURATION = /^\d+(?:\.\d+)?[smhd]?$/;
const SIGNAL = /^(?:\d+|(?:SIG)?[A-Z][A-Z0-9+-]*)$/;

/**
 * Match a value option at a[j] in the forms the tool accepts: `-x V`, `-xV`, `-x=V`, `--long V`,
 * `--long=V`. Returns the value word (undefined when missing) and the index after it, or null when
 * a[j] is not one of the options.
 */
function parseOption(a: Word[], j: number, options: readonly string[]): { value: Word | undefined; next: number } | null {
  const f = a[j]!;
  for (const opt of options) {
    if (f.text === opt) return { value: a[j + 1], next: j + 2 };
    if (opt.startsWith("--")) {
      if (f.text.startsWith(`${opt}=`)) return { value: { ...f, text: f.text.slice(opt.length + 1) }, next: j + 1 };
    } else if (f.text.startsWith(opt) && f.text.length > opt.length) {
      const rest = f.text.slice(opt.length);
      return { value: { ...f, text: rest.startsWith("=") ? rest.slice(1) : rest }, next: j + 1 };
    }
  }
  return null;
}

function resolve(words: Word[]): Resolved {
  let w = words;
  const out = (argv: Word[], over: Partial<Resolved> = {}): Resolved => ({ argv, lookup: false, unresolved: false, residual: "", ...over });
  const stuck = (rest: Word[]): Resolved => out(rest, { unresolved: true, residual: rest.map((x) => x.text).join(" ") });
  // Only the shell, `time` and `env` read leading assignments: `timeout 30 CI=1 npm test` tries to
  // run a program named `CI=1`.
  let assignable = true;
  for (let guard = 0; guard < 16; guard++) {
    let k = 0;
    if (!assignable && w[0] !== undefined && isAssignment(w[0])) return stuck(w);
    while (k < w.length && isAssignment(w[k]!)) {
      // Assignments that change which program or code runs make the command unresolvable.
      if (UNSAFE_ASSIGNMENT.test(w[k]!.text)) return stuck(w.slice(k));
      k++;
    }
    w = w.slice(k);
    if (w.length === 0) return out([]);
    const head = w[0]!;
    if (head.expands) return stuck(w);
    const name = programName(head);
    const a = w.slice(1);
    if (name === "time") { w = a[0]?.text === "-p" ? a.slice(1) : a; continue; }
    if (name === "nice") {
      // nice [-n N | -nN | --adjustment N | --adjustment=N | -N] [--] COMMAND
      let j = 0;
      const head0 = a[0];
      if (head0 !== undefined && head0.text !== "--" && head0.text.startsWith("-")) {
        const opt = parseOption(a, 0, ["-n", "--adjustment"]);
        let value: Word | undefined;
        if (opt) { value = opt.value; j = opt.next; }
        else if (/^-\d+$/.test(head0.text)) { value = { ...head0, text: head0.text.slice(1) }; j = 1; }
        else return stuck(w);
        if (value === undefined || value.expands || !NICE_ADJUSTMENT.test(value.text)) return stuck(w);
      }
      if (a[j]?.text === "--") j++;
      w = a.slice(j); assignable = false; continue;
    }
    if (name === "command") {
      let j = 0;
      while (j < a.length && a[j]!.text.startsWith("-")) {
        const f = a[j]!.text;
        if (f === "--") { j++; break; }
        if (/^-[pvV]+$/.test(f)) { if (/[vV]/.test(f)) return out(a.slice(j + 1), { lookup: true }); j++; continue; }
        return stuck(w);
      }
      w = a.slice(j); assignable = false; continue;
    }
    if (name === "timeout" || name === "gtimeout") {
      // timeout [OPTION]... [--] DURATION COMMAND; an invalid value makes timeout exit before COMMAND.
      let j = 0;
      while (j < a.length && a[j]!.text.startsWith("-")) {
        const f = a[j]!;
        if (f.expands) return stuck(w);
        if (f.text === "--") { j++; break; }
        if (["--foreground", "--preserve-status", "-v", "--verbose"].includes(f.text)) { j++; continue; }
        const kill = parseOption(a, j, ["-k", "--kill-after"]);
        if (kill) {
          if (kill.value === undefined || kill.value.expands || !DURATION.test(kill.value.text)) return stuck(w);
          j = kill.next; continue;
        }
        const signal = parseOption(a, j, ["-s", "--signal"]);
        if (signal) {
          if (signal.value === undefined || signal.value.expands || !SIGNAL.test(signal.value.text)) return stuck(w);
          j = signal.next; continue;
        }
        return stuck(w);
      }
      const duration = a[j];
      if (duration === undefined || duration.expands || !DURATION.test(duration.text)) return stuck(w);
      w = a.slice(j + 1); assignable = false; continue;
    }
    if (name === "env") {
      // env [OPTION]... [--] [NAME=VALUE]... [COMMAND]: options end at the first non-option word,
      // so an option after an assignment is the program name, not an option.
      let j = 0;
      let payload: Word[] | null = null;
      while (j < a.length && a[j]!.text.startsWith("-") && !isAssignment(a[j]!)) {
        const f = a[j]!;
        if (f.expands) return stuck(w);
        if (f.text === "--") { j++; break; }
        if (f.text === "-i" || f.text === "--ignore-environment") { j++; continue; }
        const valued = parseOption(a, j, ["-u", "--unset", "-C", "--chdir"]);
        if (valued) {
          if (valued.value === undefined || valued.value.expands) return stuck(w);
          j = valued.next; continue;
        }
        const split = parseOption(a, j, ["-S", "--split-string"]);
        if (split) {
          const p = split.value === undefined || split.value.expands ? null : simplePayload(split.value.text);
          if (p === null) return stuck(w);
          payload = p; j = split.next; break;
        }
        return stuck(w);
      }
      let rest = a.slice(j);
      for (const f of rest) {
        if (!isAssignment(f)) break;
        if (UNSAFE_ASSIGNMENT.test(f.text)) return stuck(w);
      }
      if (payload !== null) rest = payload.concat(rest);
      w = rest; assignable = true;
      continue;
    }
    if (name === "npx") {
      let j = 0;
      let payload: Word[] | null = null;
      for (; j < a.length; j++) {
        const word = a[j]!;
        const f = word.text;
        if (word.expands && f.startsWith("-")) return stuck(w);
        if (f === "--no-install" || f === "--yes" || f === "-y" || f === "--no" || f === "-q" || f === "--quiet") continue;
        if (f === "--") { j++; break; }
        // Value options select what npx installs, not what runs: skip the option and its value.
        const valued = parseOption(a, j, ["-p", "--package", "-w", "--workspace"]);
        if (valued) {
          if (valued.value === undefined || valued.value.expands) return stuck(w);
          j = valued.next - 1; continue;
        }
        const call = parseOption(a, j, ["-c", "--call"]);
        if (call) {
          const p = call.value === undefined || call.value.expands ? null : simplePayload(call.value.text);
          if (p === null) return stuck(w);
          payload = p; j = call.next; break;
        }
        if (f.startsWith("-")) return stuck(w);
        break;
      }
      if (payload !== null) { w = payload; assignable = true; continue; }
      w = a.slice(j); assignable = false; continue;
    }
    if ((name === "pnpm" || name === "yarn") && a[0]?.text === "exec") { w = a.slice(1); assignable = false; continue; }
    return out(w);
  }
  return stuck(w);
}

// ---- check recognition -----------------------------------------------------------------------

// Query flags make a tool discover rather than check. Scanned across ALL arguments, past `--`
// (`npm test -- --help` prints help).
// Compared without case, dashes or value: tsc accepts `-showConfig` and `--Version`, jest `--list-tests`.
const QUERY_FLAGS = new Set(["version", "v", "help", "h", "?", "showconfig", "listfilesonly",
  "init", "dryrun", "dry", "clean", "listtests", "list", "ifpresent", "clearcache", "all"]);
const flagName = (text: string) => (text.startsWith("-") ? text.toLowerCase().replace(/=.*$/s, "").replace(/-/g, "") : "");
const EVAL_FLAG = /^(?:-[A-Za-z]*[ecp]|--eval|--print|--check)(?:=|$)/;
// Not `build`: it may bundle without checking types (`vite build`), and it writes files.
const TYPECHECK_SCRIPTS = new Set(["typecheck", "type-check", "tsc"]);
// The file name must say it is a test: `tests/generate-fixtures.ts` is a script.
const TEST_FILE = /(?:^|\/)[^/]*\.(?:test|spec)\.[cm]?[jt]sx?$/;
/** Test-runner flags that rewrite snapshot files. */
const SNAPSHOT_UPDATE = new Set(["u", "update", "updatesnapshot", "updatesnapshots", "testupdatesnapshots"]);
const PYTEST_MUTATE_FLAGS = new Set(["snapshotupdate", "forceregen", "regenall", "inlinesnapshot"]);

function checkOf(argv: Word[]): { kind: CheckKind | null; info: boolean } {
  const none = { kind: null, info: false };
  if (argv.length === 0) return none;
  const name = programName(argv[0]!);
  const args = argv.slice(1);
  // `$VAR` anywhere in a checker's argv: its structure is unknown, so no credit.
  if (args.some((x) => x.expands)) return none;
  let kind: CheckKind | null = null;
  if (name === "tsc") kind = "typecheck";
  else if (name === "npm") {
    const run = args[0]?.text === "run" || args[0]?.text === "run-script";
    const script = run ? args[1]?.text : args[0]?.text;
    if (script === "test" || (!run && (script === "t" || script === "tst"))) kind = "tests";
    else if (run && script !== undefined && TYPECHECK_SCRIPTS.has(script)) kind = "typecheck";
  } else if (name === "pnpm" || name === "yarn") {
    const run = args[0]?.text === "run";
    const script = run ? args[1]?.text : args[0]?.text;
    if (script === "test") kind = "tests";
    else if (script === "typecheck" || script === "type-check" || script === "tsc") kind = "typecheck";
  } else if (name === "vitest" || name === "jest") {
    kind = args[0]?.text === "list" ? null : "tests";
  } else if (name === "tsx") {
    // Only flags before the script are tsx's own: `tsx gen.ts --test` passes --test to the script.
    const first = args.findIndex((x) => !x.text.startsWith("-"));
    const own = first < 0 ? args : args.slice(0, first);
    if (own.some((x) => x.text === "--test")) kind = "tests";
    else if (first >= 0 && TEST_FILE.test(args[first]!.text)) kind = "tests";
  } else if (name === "node") {
    for (let j = 0; j < args.length; j++) {
      const f = args[j]!.text;
      if (f === "--test") { kind = "tests"; break; }
      if (f === "--import" || f === "-r" || f === "--require" || f === "--loader" || f === "--experimental-loader") { j++; continue; }
      if (!f.startsWith("-")) break;
    }
  }
  if (kind === null) return none;
  if ((name === "tsx" || name === "node") && args.some((x) => EVAL_FLAG.test(x.text))) return none; // `tsx -e … --test`
  return args.some((x) => QUERY_FLAGS.has(flagName(x.text))) ? { kind: null, info: true } : { kind, info: false };
}

// ---- mutation recognition --------------------------------------------------------------------

const CHECK_TOOL = new Set(["npm", "npx", "pnpm", "yarn", "tsc", "node", "tsx", "vitest", "jest"]);
const ALWAYS_MUTATING = new Set(["mv", "cp", "rm", "patch", "touch", "ln", "mkdir", "rmdir", "chmod", "chown",
  "rsync", "truncate", "tar", "unzip", "install", "jscodeshift"]);
// Programs that run an operand as code: they may have edited anything.
const OPAQUE_RUNNERS = new Set(["eval", "exec", "xargs", "sudo", "doas", "find"]);
const INTERPRETERS = new Set(["node", "tsx", "ts-node", "bun", "deno", "python", "python2", "python3", "pypy3", "perl", "ruby", "php"]);
const PYTHON_MODULES_READ_ONLY = new Set(["pytest", "unittest", "py_compile"]);
const isPythonName = (name: string) => /^(?:python|pypy)\d*(?:\.\d+)*t?$/.test(name);
const isInterpreterName = (name: string) => INTERPRETERS.has(name) || isPythonName(name);
// Programs that only read or print: operands are never scanned for mutators.
const READ_ONLY = new Set(["echo", "printf", "cat", "ls", "grep", "egrep", "rg", "head", "tail", "wc", "diff", "sort", "uniq", "pwd",
  "cd", "which", "type", "true", "false", "date", "sleep", "stat", "file", "test", "[", "basename", "dirname", "realpath",
  "pgrep", "pkill", "whereis", "hash", "man", "fd", "ag", "tree", "du", "df", "ps", "whoami", "uname", "id", "env", "printenv", "less", "more", "jq", "cut", "tr", "nl", "column"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash"]);
// Task runners: the recipe is project code.
const TASK_RUNNERS = new Set(["make", "gmake", "just"]);
// Package-manager subcommands that only read or print. Every other one installs, rewrites
// package.json or runs a project script, and may edit.
const PACKAGE_READ_ONLY = new Set(["ls", "list", "ll", "la", "view", "info", "show", "outdated", "help", "root", "prefix",
  "bin", "whoami", "ping", "search", "explain", "why", "docs", "licenses"]);
const PRINT_ONLY_FLAG = /^(?:--version|--help|-h|-V)$/;
/** `npm …` / `pnpm …` / `yarn …` arguments that checkOf did not recognise as a check. */
function packageManagerMayEdit(args: string[]): boolean {
  const j = args.findIndex((x) => !x.startsWith("-"));
  if (j < 0) return false;
  const sub = args[j]!;
  if (sub === "run" || sub === "run-script") {
    const script = args.slice(j + 1).find((x) => !x.startsWith("-"));
    // A bare `npm run` lists the scripts; the check scripts are only checks.
    return script !== undefined && script !== "test" && !TYPECHECK_SCRIPTS.has(script);
  }
  if (["test", "t", "tst", "typecheck", "type-check", "tsc"].includes(sub)) return false;
  if (sub === "audit") return args.includes("fix") || args.includes("--fix");
  if (sub === "config" || sub === "pkg") return !["get", "list", "ls"].includes(args[j + 1] ?? "");
  return !PACKAGE_READ_ONLY.has(sub);
}
/** Whether an interpreter runs a program (a script operand, a module, stdin) rather than printing. */
function interpreterRunsCode(name: string, args: string[]): boolean {
  if (args.length === 0) return true; // the program comes from stdin
  const isPython = isPythonName(name);
  const isNode = name === "node";
  const isNodeLike = isNode || name === "tsx" || name === "ts-node";
  const isRuby = name === "ruby";
  const isPrintQuery = (tok: string) => {
    if (tok === "--version" || tok === "--help" || tok === "-h" || tok === "-?") return true;
    if (tok === "-V") return isPython || isRuby || name === "perl" || name === "php";
    // Python and Ruby `-v` enable verbose mode and still execute the script.
    if (tok === "-v") return !isPython && !isRuby;
    return false;
  };
  let sawNodeCheck = false;
  let sawUnsafeNodeFlag = false;
  for (let j = 0; j < args.length; j++) {
    const a = args[j]!;
    if (isNodeLike && (a === "--import" || a === "-r" || a === "--require" || a === "--loader" || a === "--experimental-loader")) {
      sawUnsafeNodeFlag = true;
      j++;
      continue;
    }
    if (isNodeLike && /^(?:--import|--require|--loader|--experimental-loader)=/.test(a)) {
      sawUnsafeNodeFlag = true;
      continue;
    }
    if (isPython && (a === "-W" || a === "-X" || a === "--check-hash-based-pycs")) { j++; continue; }
    if (isNode && (a === "--check" || a === "-c")) { sawNodeCheck = true; continue; }
    if (EVAL_FLAG.test(a)) return true;
    if (isPython && (a === "-m" || (a.startsWith("-m") && a.length > 2))) {
      const mod = a === "-m" ? args[j + 1] : a.slice(2);
      if (mod === undefined || !PYTHON_MODULES_READ_ONLY.has(mod)) return true;
      if (mod === "pytest") {
        const rest = args.slice(j + (a === "-m" ? 2 : 1));
        return rest.some((x) => {
          const fn = flagName(x);
          return SNAPSHOT_UPDATE.has(fn) || PYTEST_MUTATE_FLAGS.has(fn);
        });
      }
      return false;
    }
    if (isPrintQuery(a)) return false;
    if (a === "--") return !(isNode && sawNodeCheck && !sawUnsafeNodeFlag);
    if (a === "-" || !a.startsWith("-")) {
      if (isNode && sawNodeCheck && !sawUnsafeNodeFlag) return false;
      if (j === 0 && (name === "bun" || name === "deno") && (a === "test" || a === "check" || a === "lint")
        && !args.some((x) => /^--fix/.test(x) || /^(?:--preload|--require|--import)(?:=|$)/.test(x) || /^-r/.test(x) || (name === "bun" && (/^-c/.test(x) || /^--config(?:=|$)/.test(x))) || SNAPSHOT_UPDATE.has(flagName(x)))) {
        return false;
      }
      if (j === 0 && isNodeLike && !sawUnsafeNodeFlag && /(?:^|\/)node_modules\/\.bin\/[^/]+$/.test(a)) {
        const bin = a.slice(a.lastIndexOf("/") + 1);
        const rest = args.slice(j + 1);
        if ((bin === "tsc" || bin === "vitest" || bin === "jest")
          && rest[0] !== "init"
          && !rest.some((x) => SNAPSHOT_UPDATE.has(flagName(x)) || flagName(x) === "init")) {
          return false;
        }
      }
      return true;
    }
  }
  return true;
}
const GIT_MUTATING = new Set(["apply", "checkout", "restore", "stash", "reset", "clean", "merge", "pull", "rebase",
  "mv", "rm", "cherry-pick", "revert", "switch", "am"]);
// Wrappers whose operands are another command; peeled textually (their flags are not modelled).
const WRAPPERS = new Set(["nohup", "stdbuf", "setsid", "flock", "ssh", "busybox", "builtin", "ionice", "taskset", "chroot", "script"]);
/** The git subcommand, skipping `-C dir`, `-c k=v` and other global options. */
function gitSubcommand(args: string[]): string {
  for (let j = 0; j < args.length; j++) {
    const f = args[j]!;
    if (f === "-C" || f === "-c" || f === "--git-dir" || f === "--work-tree" || f === "--namespace") { j++; continue; }
    if (!f.startsWith("-")) return f;
  }
  return "";
}
function isScratchPath(target: string): boolean {
  if (target === "/dev/null" || target === "/dev/stdout" || target === "/dev/stderr") return true;
  if (target.split("/").includes("..")) return false;
  if (target.startsWith("/tmp/")) return target.length > "/tmp/".length;
  return !target.includes("/") && /\.(?:log|out)$/.test(target);
}

/** Conservative textual fallback for commands the tokenizer cannot trust. Linear: no regex here rescans a suffix. */
function textMayMutate(t: string): boolean {
  if (t.length > MAX_FALLBACK_CHARS) return true;
  const words = /(?:^|[\s;&|(){}`])(?:sed|perl|tee|mv|cp|rm|patch|touch|ln|mkdir|rmdir|chmod|chown|rsync|truncate|dd|tar|unzip|curl|wget|prettier|eslint|git|install|awk|xargs|eval|exec|source|(?:python|pypy)\d*(?:\.\d+)*t?|node|tsx|ts-node|bun|deno|php|make|gmake|just|ruby|sh|bash|zsh|nohup|stdbuf|setsid|flock|ssh|busybox)(?=\s|$)/;
  if (words.test(t)) return true;
  // A program given by path where a command starts (`for f in *; do ./fix.sh $f; done`), and
  // sourced files. The space run is bounded to keep the scan linear.
  if (/(?:^|[;&|(){}`\n]|\b(?:do|then|else))[ \t]{0,8}(?:\.[ \t]|(?!(?:\.?\/)?node_modules\/\.bin\/|\/(?:usr\/)?(?:local\/)?bin\/)[\w.~-]{0,64}\/[^\s/])/.test(t)) return true;
  // Package scripts and installs; `npm test` and the typecheck scripts are checks, not edits.
  for (const m of t.matchAll(/\b(?:npm|pnpm|yarn)[ \t]{1,8}([\w:.-]+)(?:[ \t]{1,8}([\w:.-]+))?/g)) {
    if (packageManagerMayEdit(m[2] === undefined ? [m[1]!] : [m[1]!, m[2]])) return true;
  }
  // A redirect that is not an fd dup or /dev/null.
  const stripped = t.replace(/>&[0-9]+|>>?\s*\/dev\/null/g, " ");
  return stripped.includes(">");
}

const writes = (r: Redirect) => r.op !== "<";
function redirectMutates(r: Redirect): boolean {
  if (!writes(r)) return false;
  const t = r.target;
  if (t === null) return true;
  if (r.op === ">&" && (/^\d+$/.test(t.text) || t.text === "-")) return false; // fd dup / close
  if (!t.expands && /^\/dev\/(?:null|stdout|stderr)$/.test(t.text)) return false;
  return true;
}

/**
 * What a mutating segment may have done:
 *  - all-or-nothing: a plain mutator on one target; if it failed, nothing changed;
 *  - partial: it writes, and may have written before failing (redirects, several operands, `git
 *    merge` conflicts, `eslint --fix` with problems left);
 *  - opaque: it runs code or text the classifier cannot see, so it may not have edited at all.
 */
type MutationEffect = "all-or-nothing" | "partial" | "opaque";
type Effect = MutationEffect | null;
const EFFECT_RANK = { opaque: 1, "all-or-nothing": 2, partial: 3 } as const;
/** Both ran: a certain write outranks a possible one, and any chance of a partial write is kept. */
function combine(a: Effect, b: Effect): Effect {
  if (a === null) return b;
  if (b === null) return a;
  if (a !== b && (a === "opaque" || b === "opaque")) return "partial";
  return EFFECT_RANK[a] >= EFFECT_RANK[b] ? a : b;
}

const GIT_ATOMIC = new Set(["apply", "checkout", "restore", "reset", "switch"]);
/** The effect of a mutator known by name: atomic only when it has a single, literal target. */
function moverEffect(name: string, args: string[]): MutationEffect {
  if (["patch", "rsync", "tar", "unzip", "jscodeshift", "truncate"].includes(name)) return "partial";
  const operands = args.filter((x) => !x.startsWith("-"));
  const single = ["mv", "cp", "ln", "install", "chmod", "chown"].includes(name) ? 2 : 1;
  const recursive = args.some((x) => /^(?:-[A-Za-z]*[rRa]|--recursive$|--archive$)/.test(x));
  return operands.length > single || recursive || operands.some((x) => /[*?[{$]/.test(x)) ? "partial" : "all-or-nothing";
}

function programEffect(argv: Word[], depth: number): Effect {
  if (argv.length === 0) return null;
  const word = argv[0]!.text;
  const name = programName(argv[0]!);
  const args = argv.slice(1).map((x) => x.text);
  const flag = (re: RegExp) => args.some((x) => re.test(x));
  const partialIf = (yes: boolean): Effect => (yes ? "partial" : null);
  const opaqueIf = (yes: boolean): Effect => (yes ? "opaque" : null);
  if (ALWAYS_MUTATING.has(name)) return moverEffect(name, args);
  switch (name) {
    case "sed": {
      if (!flag(/^(?:-[A-Za-z]*i|--in-place)/)) return null;
      const operands = args.filter((x) => !x.startsWith("-"));
      return operands.length > 2 || operands.slice(1).some((x) => /[*?[{$]/.test(x)) || flag(/^(?:-[A-Za-z]*[ef]$|--expression|--file)/)
        ? "partial" : "all-or-nothing";
    }
    case "sort": return partialIf(flag(/^(?:-[A-Za-z]*o|--output)/));
    case "awk": return partialIf(flag(/^(?:-i|inplace)/));
    case "tee": return partialIf(args.some((x) => !x.startsWith("-") && !isScratchPath(x)));
    case "dd": return partialIf(flag(/^of=/));
    case "curl": return partialIf(flag(/^(?:-o|-O|--output|--remote-name)/));
    case "wget": return partialIf(flag(/^(?:-O|--output-document)/) || !flag(/^--spider/));
    case "prettier": return partialIf(flag(/^(?:--write|-w)$/));
    case "eslint": return partialIf(flag(/^--fix/));
    case "git": {
      const sub = gitSubcommand(args);
      if (sub === "format-patch" || flag(/^--output(?:=|$)/) || (sub === "archive" && flag(/^-o/))) return "partial";
      if (sub === "apply" && flag(/^(?:--reject|--3way|-3)$/)) return "partial";
      return !GIT_MUTATING.has(sub) ? null : GIT_ATOMIC.has(sub) ? "all-or-nothing" : "partial";
    }
    case "npm": case "pnpm": case "yarn":
      // A bare `yarn` installs; bare `npm` and `pnpm` print help.
      return opaqueIf((name === "yarn" && args.length === 0) || packageManagerMayEdit(args));
    default: break;
  }
  if (OPAQUE_RUNNERS.has(name)) return opaqueIf(name !== "find" || flag(/^(?:-exec|-execdir|-delete|-ok|-fprint)/));
  if (isInterpreterName(name)) return opaqueIf(interpreterRunsCode(name, args));
  if (TASK_RUNNERS.has(name)) return opaqueIf(!args.some((x) => PRINT_ONLY_FLAG.test(x)));
  if (WRAPPERS.has(name)) return opaqueIf(textMayMutate(args.join(" ")));
  if (SHELLS.has(name)) {
    const ci = args.findIndex((x) => /^-[A-Za-z]*c$/.test(x)); // `-c`, `-lc`
    // `sh script.sh` or a bare `sh` reading stdin runs unknown code.
    const payload = ci < 0 ? undefined : args[ci + 1];
    if (payload === undefined) return "opaque";
    if (depth >= MAX_PAYLOAD_DEPTH) return opaqueIf(textMayMutate(payload));
    const inner = classifyInner(payload, depth + 1);
    return inner.segmentCount === 1 ? inner.mutationEffects[0] ?? null : opaqueIf(inner.mutates);
  }
  // Any other program given by path is a script or a project binary: `./fix.sh`, `scripts/gen`.
  if (word.includes("/") && (name.includes("/") || word === `./${name}`)) return "opaque";
  // An unrecognised program may be a wrapper (`docker exec c sed -i`, `unbuffer rm`): scan its
  // unquoted operands for mutator names. Read-only programs and checkers are exempt.
  if (READ_ONLY.has(name) || CHECK_TOOL.has(name)) return null;
  if (flag(/^--(?:write|fix|in-place|apply)(?:=|$)/)) return "partial"; // `biome check --write`
  return opaqueIf(textMayMutate(argv.slice(1).filter((x) => !x.quoted).map((x) => x.text).join(" ")));
}

// ---- classification --------------------------------------------------------------------------

type Classification = {
  kinds: CheckKind[];
  /** Segment index of each entry of kinds. */
  checkSegments: number[];
  segmentCount: number;
  attribution: Attribution;
  mutates: boolean;
  /** Segment index of the last mutating segment (null when nothing mutates). */
  mutationSegment: number | null;
  /** Every mutating segment's index, in order. */
  mutationSegments: number[];
  /** The effect of each entry of mutationSegments. */
  mutationEffects: MutationEffect[];
  /** The separator before each segment ("" for the first). */
  before: string[];
  /** Per segment: the exit statuses it may leave, as bits (1 zero, 2 non-zero). */
  statuses: number[];
  /** The first segment after a `set -e` that can fail and so end the shell before later ones (null when none). */
  errexit: number | null;
  /** Some segment was started in the background, so the exit status is not the last segment's. */
  background: boolean;
  /** Per segment: whether it runs whatever earlier segments returned. */
  unconditional: boolean[];
  /** Where the last mutating segment sits relative to the check segments (null when nothing mutates). */
  mutationPosition: "before-checks" | "after-checks" | null;
};

function unparseableShape(command: string): Classification {
  // No check is credited to a command the classifier cannot trust; a mutation anywhere in it
  // still counts as an edit, after anything it might have checked.
  const mutates = textMayMutate(command);
  // An opaque effect: a command that cannot be parsed may have edited whatever its exit status.
  return { kinds: [], checkSegments: [], segmentCount: 1, attribution: "none", mutates,
    mutationSegment: mutates ? 0 : null, mutationSegments: mutates ? [0] : [],
    mutationEffects: mutates ? ["opaque"] : [], before: [""], statuses: [3], errexit: null, background: false,
    mutationPosition: mutates ? "after-checks" : null, unconditional: [true] };
}

/** The exit statuses a segment may leave (1 zero, 2 non-zero): known only for literal builtins. */
function literalStatus(stages: Stage[]): number {
  const stage = stages[0]!;
  if (stages.length !== 1 || stage.redirects.length > 0 || stage.words.length === 0) return 3;
  const { text } = stage.words[0]!;
  if (stage.words.some((x) => x.expands)) return 3; // `set -u` ends the shell on an unset variable
  return text === "true" || text === ":" || text === "echo" ? 1 : text === "false" ? 2 : 3;
}
/** `set -e`, `set -u`, `set -euo pipefail`, `set -o errexit`: a later error may end the shell. */
function setsErrexit(argv: Word[]): boolean {
  return argv[0]?.text === "set" && argv.slice(1).some((x) => /^-[A-Za-z]*[eu]/.test(x.text) || x.text === "errexit" || x.text === "nounset");
}

function classifyInner(command: string, depth: number): Classification {
  const split = scan(command);
  if (!split.parseable) return unparseableShape(command);
  // `PATH=/x && tsc`: a standalone unsafe assignment changes what every later segment runs.
  if (split.segments.some((st) => st[0]!.words.length > 0 && st[0]!.words.every(isAssignment)
    && st[0]!.words.some((x) => UNSAFE_ASSIGNMENT.test(x.text)))
    || split.segments.some((st) => st[0]!.words[0]?.text === "export" && st[0]!.words.some((x) => UNSAFE_ASSIGNMENT.test(x.text)))) {
    return unparseableShape(command);
  }
  const kinds: CheckKind[] = []; // one entry per check segment, so `npm test && … && npm test` counts twice
  const checkSegments: number[] = [];
  let lastCheck = -1;
  let lastMutation = -1;
  const mutationSegments: number[] = [];
  const mutationEffects: MutationEffect[] = [];
  const statuses = split.segments.map(literalStatus);
  let exitsOnError = false;
  let errexit: number | null = null;
  split.segments.forEach((stages, i) => {
    const head = resolve(stages[0]!.words);
    if (exitsOnError && errexit === null && statuses[i] !== 1) errexit = i;
    if (setsErrexit(head.argv)) exitsOnError = true;
    const found = head.unresolved || head.lookup ? { kind: null, info: false } : checkOf(head.argv);
    // The shell opens `< file` first and runs nothing if it is missing.
    const kind = stages[0]!.redirects.some((r) => r.op === "<" && r.target?.text !== "/dev/null") ? null : found.kind;
    let effect: Effect = null;
    const redirects = (yes: boolean) => { if (yes) effect = combine(effect, "partial"); };
    if (kind !== null) {
      kinds.push(kind); checkSegments.push(i); lastCheck = i;
      if (kind === "tests" && head.argv.some((x) => SNAPSHOT_UPDATE.has(flagName(x.text)))) effect = "opaque";
      redirects(stages[0]!.redirects.some((r) =>
        redirectMutates(r) && !(r.target !== null && !r.target.expands && isScratchPath(r.target.text))));
    } else if (head.unresolved) {
      if (textMayMutate(head.residual)) effect = "opaque";
      redirects(stages[0]!.redirects.some(redirectMutates));
    } else {
      // A query or a lookup runs no program that edits (but `tsc --init` writes tsconfig.json);
      // its redirects and later pipeline stages still count.
      if (!found.info && found.kind === null && !head.lookup) effect = programEffect(head.argv, depth);
      else if (head.argv.some((x) => flagName(x.text) === "init") && !head.lookup) effect = "partial";
      const checkTool = head.argv.length > 0 && CHECK_TOOL.has(programName(head.argv[0]!)) && effect === null;
      // A checker's own scratch log redirects (`npm test > out.log`) are not source edits,
      // but redirecting into a workspace file (`node gen.js > src/value.ts`) is (INFER-527).
      redirects(stages[0]!.redirects.some((r) =>
        redirectMutates(r) && !(checkTool && r.target !== null && !r.target.expands && isScratchPath(r.target.text))));
    }
    // Later pipeline stages are separate programs: `npm test | tee src/a.ts` writes a source file.
    for (const stage of stages.slice(1)) {
      const r = resolve(stage.words);
      if (r.lookup) continue;
      effect = combine(effect, r.unresolved ? (textMayMutate(r.residual) ? "opaque" : null) : programEffect(r.argv, depth));
      redirects(stage.redirects.some(redirectMutates));
    }
    // A pipeline's status is its last stage's: it does not show that a mutator in it failed.
    if (stages.length > 1 && effect === "all-or-nothing") effect = "partial";
    if (effect !== null) { lastMutation = i; mutationSegments.push(i); mutationEffects.push(effect); }
  });
  const hidden = ["|", "||", ";", "&", "\n"].some((sep) => split.separators.has(sep));
  const attribution: Attribution = hidden ? "none" : split.segments.length > 1 || kinds.length > 1 ? "and-chain" : "exact";
  const mutates = lastMutation >= 0;
  // "before-checks": some check runs after the last mutation (`sed && test`, `sed && test && sed && test`);
  // "after-checks": nothing re-checks after it (`test && sed`, or a mutation with no check at all).
  const mutationPosition = !mutates ? null : lastCheck > lastMutation ? "before-checks" : "after-checks";
  // A segment surely runs when it starts the command or follows `;`, `&` or a newline; one after
  // `&&` or `||` runs only conditionally.
  const unconditional = split.before.map((sep, i) => i === 0 || sep === ";" || sep === "&" || sep === "\n");
  return { kinds, checkSegments, segmentCount: split.segments.length, attribution, mutates,
    mutationSegment: mutates ? lastMutation : null, mutationSegments, mutationEffects, mutationPosition,
    before: split.before, statuses, errexit, background: split.separators.has("&"), unconditional };
}

/**
 * Where segment i of n in the tool call numbered seq sits on the run's timeline: strictly inside
 * (seq - 0.5, seq + 0.5) and in segment order, so checks and mutations of one command are ordered
 * against each other and against every other tool call (edit/write tools sit at seq itself).
 */
function segmentPosition(seq: number, i: number, n: number): number {
  return seq - 0.45 + (0.9 * (i + 0.5)) / Math.max(n, 1);
}

/** Which checks a shell command runs. Exported for the classifier tests. */
export function classifyCommand(command: string): Classification {
  return classifyInner(command, 0);
}

function object(v: unknown): JsonObject | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as JsonObject) : null;
}

/** Outcome of a finished pi bash tool call; pi appends `Command exited with code N` on failure. */
function outcomeOf(ev: JsonObject): "passed" | "failed" | "error" {
  if (ev["isError"] === false) return "passed";
  const content = object(ev["result"])?.["content"];
  if (ev["isError"] === true && Array.isArray(content)) {
    const text = content.map((p) => (object(p)?.["type"] === "text" ? String(object(p)?.["text"] ?? "") : "")).join("");
    if (/(?:^|\n)Command exited with code [1-9]\d*\s*$/.test(text)) return "failed";
  }
  return "error";
}

export function createVerificationTelemetry() {
  let turns = 0;
  let seq = 0;
  let edits = 0;
  let bashMutations = 0;
  let uncertainEdits = 0;
  let firstEditTurn: number | null = null;
  let lastEditTurn: number | null = null;
  // Positions: edit/write tools sit at their tool-call number; checks and mutations inside a bash
  // command sit at their own segment's position within it (segmentPosition), so `tsc && sed &&
  // npm test` puts the typecheck before the edit and the test after it.
  let lastEditSeq = -1;
  let unparseableLines = 0;
  let ambiguousCheckOutcomes = 0;
  const pending = new Map<string, PendingCheck>();
  const pendingMutations = new Map<string, PendingMutation>();
  const pendingEdits = new Map<string, number>();
  // Event clock: pi can run sibling tool calls concurrently, so a call's start position alone does not
  // order it against another call that overlaps it (Codex review). Every start and end ticks it.
  let clock = 0;
  const callStart = new Map<string, number>();
  const editCalls: EditRecord[] = [];
  const checks: CheckRecord[] = [];

  function noteEdit(at: number, call: string, start: number, end: number) {
    editCalls.push({ call, start, end });
    edits++;
    lastEditSeq = Math.max(lastEditSeq, at);
    lastEditTurn = turns;
    if (firstEditTurn === null) firstEditTurn = turns;
  }

  return {
    observe(ev: JsonObject): void {
      const type = ev["type"];
      const id = typeof ev["toolCallId"] === "string" ? (ev["toolCallId"] as string) : null;
      const tool = ev["toolName"];
      if (type === "turn_start") turns++;
      if (type === "tool_execution_start" && id !== null) {
        seq++;
        callStart.set(id, ++clock);
        if (tool === "edit" || tool === "write") pendingEdits.set(id, seq);
        if (tool === "bash") {
          const command = object(ev["args"])?.["command"];
          if (typeof command === "string") {
            const c = classifyCommand(command);
            const at = (i: number) => segmentPosition(seq, i, c.segmentCount);
            if (c.kinds.length > 0) {
              pending.set(id, { kinds: c.kinds, positions: c.checkSegments.map(at), segments: c.checkSegments,
                attribution: c.attribution, unconditional: c.unconditional, errexit: c.errexit });
            }
            if (c.mutationSegment !== null) {
              pendingMutations.set(id, { command: c, positions: c.mutationSegments.map(at) });
            }
          }
        }
      }
      if (type === "tool_execution_end" && id !== null) {
        const end = ++clock;
        const start = callStart.get(id) ?? end;
        callStart.delete(id);
        const editAt = pendingEdits.get(id);
        pendingEdits.delete(id);
        if (editAt !== undefined && ev["isError"] === false) noteEdit(editAt, id, start, end);
        const m = pendingMutations.get(id);
        if (m !== undefined) {
          pendingMutations.delete(id);
          const { command: c, positions } = m;
          const exit = outcomeOf(ev);
          const edited = segmentsThatMayHaveEdited(c, exit);
          const last = edited[edited.length - 1];
          if (last !== undefined) {
            bashMutations++;
            const certain = exit !== "error" && edited.some((k) => c.mutationEffects[k] !== "opaque"
              && segmentRan(c.mutationSegments[k]!, c, ev["isError"]));
            if (!certain) uncertainEdits++;
            noteEdit(positions[last]!, id, start, end);
          }
        }
        const p = pending.get(id);
        if (p !== undefined) {
          pending.delete(id);
          const raw = outcomeOf(ev);
          let outcome: Outcome = raw === "error" ? "unknown" : raw;
          const ran = p.segments.map((segment) => segmentRan(segment, p, ev["isError"]));
          // Exact status only for an exact command or a green `&&` chain; a red chain only shows
          // that something failed, and `;`, `||` or pipes say nothing about any check.
          const exact = p.attribution === "exact" || (p.attribution === "and-chain" && ev["isError"] === false);
          if (!exact || ran.some((r) => !r)) {
            ambiguousCheckOutcomes++;
            if (!exact) outcome = "unknown";
          }
          p.kinds.forEach((kind, i) => {
            // A check that may never have run is not counted as a run (Codex review).
            if (!ran[i]) return;
            checks.push({ kind, seq: p.positions[i]!, outcome, call: id, start, end });
          });
        }
      }
    },
    unparseable(): void {
      unparseableLines++;
    },
    summary(): VerificationSummary {
      const of = (k: CheckKind) => checks.filter((c) => c.kind === k);
      // A check counts as after the last edit only if it also overlaps no edit of another call:
      // a concurrent call may have run against the old workspace (Codex review). Within one bash
      // call, segment order still decides.
      // A mutating call still in flight when the transcript ends (no end event) may write at any
      // later point: it overlaps every check that started after it (Codex review).
      const open = [...pendingEdits.keys(), ...pendingMutations.keys()]
        .map((call) => ({ call, start: callStart.get(call) ?? Infinity, end: Infinity }));
      const overlaps = (c: CheckRecord, e: EditRecord) => e.call !== c.call && e.start < c.end && c.start < e.end;
      // editCalls is in end order, so the scan stops at the first edit that ended before the check
      // began: linear for sequential calls.
      const overlapsEdit = (c: CheckRecord) => {
        for (let i = editCalls.length - 1; i >= 0 && editCalls[i]!.end > c.start; i--) {
          if (overlaps(c, editCalls[i]!)) return true;
        }
        return open.some((e) => overlaps(c, e));
      };
      const after = (k: CheckKind) => of(k).filter((c) => c.seq > lastEditSeq && !overlapsEdit(c));
      const last = (xs: CheckRecord[]) => (xs.length === 0 ? null : xs[xs.length - 1]!.outcome);
      const tcAfter = after("typecheck");
      const tsAfter = after("tests");
      const stoppedRed = [tcAfter, tsAfter].some((xs) => last(xs) === "failed");
      let cls: VerificationClass;
      if (edits === 0) cls = "no-edit";
      else if (checks.length === 0) cls = "never-checked";
      else if (tcAfter.length === 0 && tsAfter.length === 0) cls = "checked-before-last-edit-only";
      else if (stoppedRed) cls = "stopped-on-red";
      else if ([tcAfter, tsAfter].every((xs) => xs.length === 0 || last(xs) === "passed")) cls = "checked-green-after-last-edit";
      else cls = "checked-after-last-edit-unknown";
      return {
        schema: "gate-d-r3/verification-telemetry@1",
        turns, edits, bashMutations, uncertainEdits, firstEditTurn, lastEditTurn,
        typecheckRuns: of("typecheck").length,
        testRuns: of("tests").length,
        typecheckAfterLastEdit: tcAfter.length > 0,
        testsAfterLastEdit: tsAfter.length > 0,
        lastTypecheckOutcome: last(of("typecheck")),
        lastTestOutcome: last(of("tests")),
        stoppedWithFailingCheck: stoppedRed,
        ambiguousCheckOutcomes,
        verificationClass: cls,
        unparseableLines,
      };
    },
  };
}

export function summarizeNdjson(text: string): VerificationSummary {
  const t = createVerificationTelemetry();
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const ev = object(JSON.parse(line) as unknown);
      if (ev === null) t.unparseable();
      else t.observe(ev);
    } catch {
      t.unparseable();
    }
  }
  return t.summary();
}

// Standalone compatibility entry point: tsx pi-verification-telemetry.ts <pi-events.ndjson>
function isEntryPoint(): boolean {
  const argv1 = process.argv[1];
  if (argv1 === undefined) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(argv1);
  } catch {
    return false;
  }
}
if (isEntryPoint()) {
  const args = process.argv.slice(2);
  if (args.length !== 1) {
    console.error("usage: pi-verification-telemetry.ts <pi-events.ndjson>");
    process.exitCode = 2;
  } else {
    try {
      console.log(JSON.stringify(summarizeNdjson(readFileSync(args[0]!, "utf8"))));
    } catch (error) {
      console.error(`could not read transcript: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  }
}
