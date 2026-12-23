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
}

interface PendingMutation {
  /** Segment index and position of each mutating segment. */
  segments: number[];
  positions: number[];
  segmentCount: number;
  attribution: Attribution;
  /** Per segment, as in PendingCheck. */
  unconditional: boolean[];
  /** Per segment: separator immediately preceding that segment (INFER-550). */
  before: string[];
}

/**
 * Whether segment i surely ran. A zero exit of an exact command or of a pure `&&` chain shows that
 * every segment ran; otherwise only segments that run unconditionally are known to have run
 * (`false && npm test; echo done` exits 0 without running the test: Codex review).
 */
function segmentRan(i: number, unconditional: boolean[], attribution: Attribution, isError: unknown): boolean {
  if (isError === false && attribution !== "none") return true;
  return unconditional[i] === true;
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
  "exit", "return", "source", ".", "break", "continue", "trap"]);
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
  for (let guard = 0; guard < 16; guard++) {
    let k = 0;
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
      w = a.slice(j); continue;
    }
    if (name === "command") {
      let j = 0;
      while (j < a.length && a[j]!.text.startsWith("-")) {
        const f = a[j]!.text;
        if (f === "--") { j++; break; }
        if (/^-[pvV]+$/.test(f)) { if (/[vV]/.test(f)) return out(a.slice(j + 1), { lookup: true }); j++; continue; }
        return stuck(w);
      }
      w = a.slice(j); continue;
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
      w = a.slice(j + 1); continue;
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
      w = rest;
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
      if (payload !== null) { w = payload; continue; }
      w = a.slice(j); continue;
    }
    if ((name === "pnpm" || name === "yarn") && a[0]?.text === "exec") { w = a.slice(1); continue; }
    return out(w);
  }
  return stuck(w);
}

// ---- check recognition -----------------------------------------------------------------------

// Query flags make a tool discover rather than check. Scanned across ALL arguments, past `--`
// (`npm test -- --help` prints help).
// Compared case-insensitively and with single or double dashes (tsc accepts `-version`, `--Version`).
const QUERY_FLAGS = new Set(["--version", "-version", "-v", "--help", "-help", "-h", "-?", "--showconfig", "--listfilesonly",
  "--init", "--dry-run", "--dry", "--clean", "--listtests", "--list", "--if-present", "--clearcache", "--all"]);
const EVAL_FLAG = /^(?:-[A-Za-z]*[ecp]|--eval|--print|--check)(?:=|$)/;
const TYPECHECK_SCRIPTS = new Set(["typecheck", "type-check", "tsc", "build"]);
const TEST_FILE = /(?:^|\/)[^/]*\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)tests?\/[^\s]*\.[cm]?[jt]sx?$/;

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
  return args.some((x) => QUERY_FLAGS.has(x.text.toLowerCase())) ? { kind: null, info: true } : { kind, info: false };
}

// ---- mutation recognition --------------------------------------------------------------------

const CHECK_TOOL = new Set(["npm", "npx", "pnpm", "yarn", "tsc", "node", "tsx", "vitest", "jest"]);
const ALWAYS_MUTATING = new Set(["mv", "cp", "rm", "patch", "touch", "ln", "mkdir", "rmdir", "chmod", "chown",
  "rsync", "truncate", "tar", "unzip", "install"]);
// Programs that run an operand as code: they may have edited anything.
const OPAQUE_RUNNERS = new Set(["eval", "exec", "xargs", "sudo", "doas", "find"]);
const INTERPRETERS = new Set(["node", "tsx", "ts-node", "bun", "deno", "python", "python2", "python3", "pypy3", "perl", "ruby", "php"]);
const PYTHON_MODULES_READ_ONLY = new Set(["pytest", "unittest", "py_compile"]);
const isPythonName = (name: string) => /^python\d*(?:\.\d+)*$|^pypy\d*$/.test(name);
const isInterpreterName = (name: string) => INTERPRETERS.has(name) || isPythonName(name);
// Programs that only read or print: operands are never scanned for mutators.
const READ_ONLY = new Set(["echo", "printf", "cat", "ls", "grep", "egrep", "rg", "head", "tail", "wc", "diff", "sort", "uniq", "pwd",
  "cd", "which", "type", "true", "false", "date", "sleep", "stat", "file", "test", "[", "basename", "dirname", "realpath",
  "pgrep", "pkill", "whereis", "hash", "man", "fd", "ag", "tree", "du", "df", "ps", "whoami", "uname", "id", "env", "printenv", "less", "more", "jq", "cut", "tr", "nl", "column"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash"]);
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

/** Conservative textual fallback for commands the tokenizer cannot trust. Linear: one regex over bounded text. */
function textMayMutate(text: string): boolean {
  const t = text.slice(0, MAX_COMMAND_CHARS * 2);
  const words = /(?:^|[\s;&|(){}`])(?:sed|perl|tee|mv|cp|rm|patch|touch|ln|mkdir|rmdir|chmod|chown|rsync|truncate|dd|tar|unzip|curl|wget|prettier|eslint|git|install|awk|xargs|eval|exec|python|python3|node|ruby|sh|bash|zsh|nohup|stdbuf|setsid|flock|ssh|busybox)(?=\s|$)/;
  if (words.test(t)) return true;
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

function programMutates(argv: Word[], depth: number): boolean {
  if (argv.length === 0) return false;
  const name = programName(argv[0]!);
  const args = argv.slice(1).map((x) => x.text);
  const flag = (re: RegExp) => args.some((x) => re.test(x));
  if (ALWAYS_MUTATING.has(name)) return true;
  switch (name) {
    case "sed": return flag(/^(?:-[A-Za-z]*i|--in-place)/);
    case "perl": case "ruby": if (flag(/^-[A-Za-z]*i/)) return true; break;
    case "awk": return flag(/^(?:-i|inplace)/);
    case "tee": return args.some((x) => !x.startsWith("-") && !isScratchPath(x));
    case "dd": return flag(/^of=/);
    case "curl": return flag(/^(?:-o|-O|--output|--remote-name)/);
    case "wget": return flag(/^(?:-O|--output-document)/) || !flag(/^--spider/);
    case "prettier": return flag(/^(?:--write|-w)$/);
    case "eslint": return flag(/^--fix/);
    case "git": return GIT_MUTATING.has(gitSubcommand(args));
    default: break;
  }
  if (OPAQUE_RUNNERS.has(name)) return name !== "find" || flag(/^(?:-exec|-execdir|-delete|-ok|-fprint)/);
  if (isInterpreterName(name)) {
    // Query flags BEFORE the first operand (`node -v`, `python3 --help`, `python3 -V`, `ruby --version`)
    // and known test/check runs are exempt. Executing an arbitrary script or reading stdin may mutate.
    // Flags are parsed strictly up to the first operand or `-m` so script options (e.g.
    // `node fix.js --check`, `python3 -m pytest -p no:cacheprovider`, `deno test -c deno.json`)
    // are never mistaken for interpreter flags.
    const info = checkOf(argv);
    if (info.kind !== null || info.info) return false;
    const pythonInterp = isPythonName(name);
    const isRuby = name === "ruby";
    const isNode = name === "node";
    const isInterpQuery = (tok: string) => {
      const low = tok.toLowerCase();
      if (low === "--version" || low === "--help" || low === "-help" || low === "-h" || low === "-?") return true;
      if (tok === "-V") return pythonInterp || isRuby || name === "perl" || name === "php";
      // Python and Ruby `-v` enable verbose mode and STILL execute the script.
      if (tok === "-v") return !pythonInterp && !isRuby;
      return false;
    };
    let sawNodeCheck = false;
    let sawUnsafeNodeFlag = false;
    for (let j = 0; j < args.length; j++) {
      const a = args[j]!;
      if (isNode && (a === "--import" || a === "-r" || a === "--require" || a === "--loader" || a === "--experimental-loader")) {
        sawUnsafeNodeFlag = true;
        j++;
        continue;
      }
      if (isNode && /^(?:--import|--require|--loader|--experimental-loader)=/.test(a)) { sawUnsafeNodeFlag = true; continue; }
      if (pythonInterp && (a === "-W" || a === "-X" || a === "--check-hash-based-pycs")) { j++; continue; }
      if (isNode && (a === "--check" || a === "-c")) { sawNodeCheck = true; continue; }
      if (EVAL_FLAG.test(a)) return true;
      if (pythonInterp && (a === "-m" || (a.startsWith("-m") && a.length > 2))) {
        const mod = a === "-m" ? args[j + 1] : a.slice(2);
        return mod === undefined || !PYTHON_MODULES_READ_ONLY.has(mod);
      }
      if (isInterpQuery(a)) return false;
      if (a === "--") return !(isNode && sawNodeCheck && !sawUnsafeNodeFlag);
      if (a === "-" || !a.startsWith("-")) {
        if (isNode && sawNodeCheck && !sawUnsafeNodeFlag) return false;
        if ((name === "bun" || name === "deno") && (a === "test" || a === "check" || a === "lint") && !flag(/^--fix/)) {
          return false;
        }
        if ((isNode || name === "tsx" || name === "ts-node") && /(?:^|\/)node_modules\/\.bin\/[^/]+$/.test(a) && depth < MAX_PAYLOAD_DEPTH) {
          return programMutates(argv.slice(j + 1), depth + 1);
        }
        return true;
      }
    }
    return true;
  }
  if (WRAPPERS.has(name)) return textMayMutate(args.join(" "));
  if (SHELLS.has(name)) {
    const ci = args.indexOf("-c");
    if (ci < 0) return true; // `sh script.sh` or a bare `sh` reading stdin runs unknown code
    const payload = args[ci + 1];
    if (payload === undefined) return true;
    return depth >= MAX_PAYLOAD_DEPTH ? textMayMutate(payload) : classifyInner(payload, depth + 1).mutates;
  }
  // An unrecognised program may be a wrapper (`docker exec c sed -i`, `unbuffer rm`) or a local
  // script (`./fix.sh`, `scripts/codemod.sh`): scan unquoted operands for mutator names and treat
  // any path-qualified unknown executable as potentially mutating. Read-only programs and checkers are exempt.
  if (READ_ONLY.has(name) || CHECK_TOOL.has(name)) return false;
  if (argv[0]!.text.includes("/")) return true;
  return textMayMutate(argv.slice(1).filter((x) => !x.quoted).map((x) => x.text).join(" "));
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
  /** Per segment: whether it runs whatever earlier segments returned. */
  unconditional: boolean[];
  /** Per segment: separator immediately preceding that segment ("" for first). */
  before: string[];
  /** Where the last mutating segment sits relative to the check segments (null when nothing mutates). */
  mutationPosition: "before-checks" | "after-checks" | null;
};

function unparseableShape(command: string): Classification {
  // No check is credited to a command the classifier cannot trust; a mutation anywhere in it
  // still counts as an edit, after anything it might have checked.
  const mutates = textMayMutate(command);
  // Two segments, the mutation in the first: the observer drops a mutation that is the LAST
  // segment of a failed command, and a command that cannot be parsed may have edited anyway.
  return { kinds: [], checkSegments: [], segmentCount: 2, attribution: "none", mutates,
    mutationSegment: mutates ? 0 : null, mutationSegments: mutates ? [0] : [],
    mutationPosition: mutates ? "after-checks" : null, unconditional: [true, true], before: ["", ";"] };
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
  split.segments.forEach((stages, i) => {
    const head = resolve(stages[0]!.words);
    const { kind, info } = head.unresolved || head.lookup ? { kind: null, info: false } : checkOf(head.argv);
    if (info || head.lookup) return; // neither a check nor an edit
    let mutates = false;
    if (kind !== null) {
      kinds.push(kind); checkSegments.push(i); lastCheck = i;
      mutates = stages[0]!.redirects.some((r) =>
        redirectMutates(r) && !(r.target !== null && !r.target.expands && isScratchPath(r.target.text)));
    } else if (head.unresolved) {
      mutates = textMayMutate(head.residual) || stages[0]!.redirects.some(redirectMutates);
    } else {
      const checkTool = head.argv.length > 0 && CHECK_TOOL.has(programName(head.argv[0]!)) && !programMutates(head.argv, depth);
      // A checker's own scratch log redirects (`npm test > out.log`) are not source edits,
      // but redirecting into a workspace file (`node gen.js > src/value.ts`) is (INFER-527).
      const redirectEdits = stages[0]!.redirects.some((r) =>
        redirectMutates(r) && !(checkTool && r.target !== null && !r.target.expands && isScratchPath(r.target.text)));
      mutates = programMutates(head.argv, depth) || redirectEdits;
    }
    // Later pipeline stages are separate programs: `npm test | tee src/a.ts` writes a source file.
    for (const stage of stages.slice(1)) {
      const r = resolve(stage.words);
      if (r.lookup) continue;
      if (r.unresolved ? textMayMutate(r.residual) : programMutates(r.argv, depth)) mutates = true;
      if (stage.redirects.some(redirectMutates)) mutates = true;
    }
    if (mutates) { lastMutation = i; mutationSegments.push(i); }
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
    mutationSegment: mutates ? lastMutation : null, mutationSegments, mutationPosition, unconditional, before: split.before };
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
                attribution: c.attribution, unconditional: c.unconditional });
            }
            if (c.mutationSegment !== null) {
              pendingMutations.set(id, { segments: c.mutationSegments, positions: c.mutationSegments.map(at),
                segmentCount: c.segmentCount, attribution: c.attribution, unconditional: c.unconditional, before: c.before });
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
          // Count a mutating segment when it surely ran, follows `||`, or follows `&&` in a chain
          // containing `||` (where exit status cannot prove the `&&` branch was skipped), under the
          // invariant "an edit is recorded whenever one may have happened". A failed command whose
          // last non-`||` segment is the mutation is still taken as the mutation itself failing.
          const hasOr = m.before.includes("||");
          let at: number | null = null;
          for (const [i, segment] of m.segments.entries()) {
            const afterOr = m.before[segment] === "||";
            const maybeRan = afterOr || (hasOr && m.before[segment] === "&&");
            if (!segmentRan(segment, m.unconditional, m.attribution, ev["isError"]) && !maybeRan) continue;
            if (!afterOr && ev["isError"] !== false && segment === m.segmentCount - 1) continue;
            at = m.positions[i]!;
          }
          if (at !== null) {
            bashMutations++;
            noteEdit(at, id, start, end);
          }
        }
        const p = pending.get(id);
        if (p !== undefined) {
          pending.delete(id);
          const raw = outcomeOf(ev);
          let outcome: Outcome = raw === "error" ? "unknown" : raw;
          const ran = p.segments.map((segment) => segmentRan(segment, p.unconditional, p.attribution, ev["isError"]));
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
      const overlapsEdit = (c: CheckRecord) => [...editCalls, ...open].some((e) => e.call !== c.call && e.start < c.end && c.start < e.end);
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
        turns, edits, bashMutations, firstEditTurn, lastEditTurn,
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
