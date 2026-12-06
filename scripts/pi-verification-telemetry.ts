import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Gate D's canonical transcript classifier. The runner and standalone CLI share this module.
// Originally derived from Code Battle's verification telemetry (CBATTLE-14, INFER-521).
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

/**
 * Split a shell command into the segments between `&&`, `||`, `;`, `&` and newlines, honouring
 * quotes and backslash escapes, so `echo "build && npm test"` is one segment (INFER-521 Codex
 * review). Pipes are recorded but do not split: `npm test | tail` is one check whose status is
 * hidden. A command it cannot reliably segment (unbalanced quotes, a heredoc, command
 * substitution) is unparseable: no checks are attributed to it.
 */
function splitShell(command: string): {
  segments: string[];
  /** The separator before each segment ("" for the first). */
  before: string[];
  separators: Set<string>;
  parseable: boolean;
} {
  const segments: string[] = [];
  const before: string[] = [];
  const separators = new Set<string>();
  let current = "";
  let lastSep = "";
  let quote: "'" | '"' | null = null;
  let parseable = true;
  const cut = () => {
    if (current.trim() !== "") { segments.push(current.trim()); before.push(segments.length === 1 ? "" : lastSep); }
    current = "";
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    const next = command[i + 1];
    if (quote === "'") { current += c; if (c === "'") quote = null; continue; }
    if (c === "\\" && next === "\n") {
      // A shell backslash-newline is line continuation, not a literal token. Dropping it also
      // leaves an empty conditional segment empty across following blank lines.
      i++;
      continue;
    }
    if (c === "\\") { current += c + (next ?? ""); i++; continue; }
    if (quote === '"') {
      if (c === "`" || (c === "$" && next === "(")) parseable = false;
      current += c; if (c === '"') quote = null; continue;
    }
    if (c === "'" || c === '"') { quote = c; current += c; continue; }
    if (c === "`" || (c === "$" && next === "(")) parseable = false;
    if (c === "<" && next === "<") parseable = false; // heredoc or here-string
    if (c === "#" && (current === "" || /\s$/.test(current))) {
      // An unquoted comment runs to the end of the line: nothing in it executes (Codex review).
      while (i + 1 < command.length && command[i + 1] !== "\n") i++;
      continue;
    }
    if ((c === "&" && next === "&") || (c === "|" && next === "|")) { separators.add(c + next); cut(); lastSep = c + next; i++; continue; }
    if (c === "|") { separators.add("|"); current += c; continue; }
    if (c === "&" && command[i - 1] !== ">" && next !== ">") { separators.add("&"); cut(); lastSep = "&"; continue; } // background
    if (c === "\n") {
      // A newline right after `&&`, `||` or `|` continues the command: the condition still holds
      // for the next line (Codex review).
      if (current.trim() === "" && (lastSep === "&&" || lastSep === "||")) continue;
      if (/\|\s*$/.test(current)) { current += " "; continue; }
    }
    if (c === ";" || c === "\n") { separators.add(c); cut(); lastSep = c; continue; }
    current += c;
  }
  if (quote !== null) parseable = false;
  cut();
  return { segments, before, separators, parseable };
}

/**
 * The segment without its leading `NAME=value` environment assignments, in one linear pass (a regex
 * with nested repetition backtracked exponentially on `A=b=c=…>x`: Codex review of #552). An
 * assignment directly followed by a redirect (`CI=1>log true`) ends the scan, so the redirect stays.
 */
function withoutAssignments(segment: string): string {
  const n = segment.length;
  let i = 0;
  for (;;) {
    let j = i;
    while (j < n && /\s/.test(segment[j]!)) j++;
    let k = j;
    if (k >= n || !/[A-Za-z_]/.test(segment[k]!)) return segment.slice(i);
    while (k < n && /[A-Za-z0-9_]/.test(segment[k]!)) k++;
    if (segment[k] !== "=") return segment.slice(i);
    k++;
    while (k < n && !/[\s<>;|&]/.test(segment[k]!)) {
      const c = segment[k]!;
      if (c === "'") {
        const close = segment.indexOf("'", k + 1);
        if (close < 0) return segment.slice(i);
        k = close + 1;
      } else if (c === '"') {
        k++;
        while (k < n && segment[k] !== '"') k += segment[k] === "\\" ? 2 : 1;
        if (k >= n) return segment.slice(i);
        k++;
      } else {
        k += c === "\\" ? 2 : 1;
      }
    }
    if (k < n && !/\s/.test(segment[k]!)) return segment.slice(i);
    i = k;
  }
}

/** Quoted text is data, not syntax: `echo "rm stale cache"` mutates nothing (Codex review). */
function unquoted(segment: string): string {
  return segment.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "''");
}

/**
 * Where segment i of n in the tool call numbered seq sits on the run's timeline: strictly inside
 * (seq - 0.5, seq + 0.5) and in segment order, so checks and mutations of one command are ordered
 * against each other and against every other tool call (edit/write tools sit at seq itself).
 */
function segmentPosition(seq: number, i: number, n: number): number {
  return seq - 0.45 + (0.9 * (i + 0.5)) / Math.max(n, 1);
}
// Patterns match the INVOKED executable at the start of a normalized segment (INFER-521 Codex
// review): a tool name merely appearing in a segment (`command -v tsc`, `cat src/tsc.ts`,
// `echo npm test`) is not a check run.
// `(?![\w\u0000])` instead of `\b`: a NUL stands for whitespace inside one shell word (see
// normalizeSegment), so `npm "test something"` is no `npm test` while `npm run test:unit` still is.
const TYPECHECK = [
  /^tsc(\s|$)/, // tsc, npx tsc, ./node_modules/.bin/tsc (prefixes stripped by normalizeSegment)
  /^npm\s+run\s+(typecheck|type-check|tsc|build)(?![\w\u0000])/,
  /^(pnpm|yarn)\s+(run\s+)?(typecheck|type-check|tsc)(?![\w\u0000])/,
];
const TESTS = [
  /^npm\s+(run\s+)?test(?![\w\u0000])/, /^npm\s+t(\s|$)/, /^(pnpm|yarn)\s+(run\s+)?test(?![\w\u0000])/,
  // `--test` exactly: `node --test-reporter=spec -e 0` runs no tests.
  /^tsx\s+--test(?=\s|$)/, /^node\s+(--import[\s=]+tsx\s+)?--test(?=\s|$)/,
  /^tsx\s+\S*test\S*\.ts(?![\w\u0000])/, // npx tsx test/foo.test.ts — running a test file directly
  /^(vitest|jest)(\s|$)/,
];
const REDIRECT = 1; // index of the output-redirect pattern below
const MUTATING_BASH = [/\bsed\s+-i/, /(^|[^>2&])>{1,2}\s*[^&\s]/, /\btee\b/, /\b(mv|cp|rm)\s/, /\bperl\s+-p?i/, /\bpatch\b/];

// The program of an already-normalized segment that edits files when run without a shell.
const ARGV_MUTATION = /^(sed\s+-i|perl\s+-p?i|(cp|mv|rm|tee|patch)(\s|$))/;

// `tsc --version`, `npm test --help` and the like discover a tool; they check nothing (Codex review).
// So are tsc's configuration queries (`tsc --showConfig`, `tsc --init`).
const INFO_ONLY = /(^|\s)(--version|-v|-V|--help|-h|--showConfig|--init)(\s|$)/;
// Checkers and runtimes whose own redirects (`npm test > out.log`) are not source edits.
const CHECK_TOOL = /^(npm|npx|pnpm|yarn|tsc|node|tsx|vitest|jest)(\s|$)/;

/** Tokenize one already-segmented shell command without evaluating expansions. */
function shellWords(input: string): string[] | null {
  const words: string[] = [];
  let word = "";
  let started = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < input.length; i++) {
    const c = input[i]!;
    const next = input[i + 1];
    // Inside single quotes every character is literal, a backslash-newline included (Codex review).
    if (quote === "'") { if (c === "'") quote = null; else word += c; started = true; continue; }
    if (c === "\\" && next === "\n") { i++; continue; }
    if (c === "\\" && quote !== '"') { word += next ?? ""; i++; started = true; continue; }
    if (quote === '"') {
      // In double quotes a backslash escapes only " \\ $ and ` (POSIX); elsewhere it is literal.
      if (c === "\\" && next !== undefined && '"\\$`'.includes(next)) { word += next; i++; }
      else if (c === '"') quote = null;
      else if (c === "`" || (c === "$" && next === "(")) return null;
      else word += c;
      started = true;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; started = true; continue; }
    if (c === "`" || (c === "$" && next === "(")) return null;
    if (/\s/.test(c)) {
      if (started) { words.push(word); word = ""; started = false; }
      continue;
    }
    word += c;
    started = true;
  }
  if (quote !== null) return null;
  if (started) words.push(word);
  return words;
}

interface Wrapper {
  flags?: readonly string[];
  values?: readonly string[];
  payloads?: readonly string[];
  duration?: boolean;
}

const TIMEOUT: Wrapper = {
  flags: ["--preserve-status", "--foreground", "--verbose", "-v"],
  values: ["-k", "--kill-after", "-s", "--signal"],
  duration: true,
};
// Wrappers whose payload is a shell script (`npx -c` runs it through sh); `env -S` only splits words.
const SHELL_PAYLOAD = new Set(["npx"]);
const BASH_TIME: Wrapper = { flags: ["-p"] }; // the Bash keyword: only -p, and no GNU options
const WRAPPERS = new Map<string, Wrapper>([
  ["command", { flags: ["-p"] }],
  ["env", {
    flags: ["-i", "--ignore-environment"],
    values: ["-u", "--unset", "-C", "--chdir"],
    payloads: ["-S", "--split-string"],
  }],
  ["nice", { values: ["-n", "--adjustment"] }],
  ["time", { flags: ["-p", "--portability", "-v", "--verbose", "-a", "--append"],
    values: ["-f", "--format", "-o", "--output"] }],
  ["timeout", TIMEOUT],
  ["gtimeout", TIMEOUT],
  ["npx", {
    flags: ["--no-install", "--yes", "-y", "--quiet", "-q"],
    values: ["-p", "--package", "-w", "--workspace"],
    payloads: ["-c", "--call"],
  }],
]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Remove known wrappers and their operands without interpreting a shell. */
interface Payloads { shell: string[]; argv: boolean; query: boolean }
const newPayloads = (): Payloads => ({ shell: [], argv: false, query: false });
function normalizeSegment(seg: string, payloads: Payloads = newPayloads()): string {
  let words = shellWords(seg) ?? [];
  let first = true; // only the segment's own first program can be the Bash `time` keyword
  let assignments = true; // NAME=value words are environment only for the shell and for env
  while (words.length > 0) {
    let i = 0;
    while (assignments && i < words.length && ASSIGNMENT.test(words[i]!)) i++;
    const program = words[i++] ?? "";
    const name = program.slice(program.lastIndexOf("/") + 1);
    if (!name || /\s/.test(name)) return "";
    if ((name === "pnpm" || name === "yarn") && words[i] === "exec") {
      words = words.slice(i + 1);
      continue;
    }

    // A bare `time` in a Bash tool call is the shell keyword, which takes only -p: `time -f %e npm test`
    // runs `-f` and never npm. Only a pathed program is GNU time (Codex review of #552).
    const wrapper = first && name === "time" && program === "time" ? BASH_TIME : WRAPPERS.get(name);
    first = false;
    // `nice -n 5 CI=1 npm test` asks nice to run a program named `CI=1` (Codex review of #552).
    assignments = name === "env";
    // One shell word stays one token (Codex reviews of #552): whitespace inside a word becomes a NUL,
    // which neither \s nor the check patterns' word boundary accept, so `npm 'run typecheck'` is no
    // check while `node --test 'my test.mjs'` and `tsc -p 'my project'` still are.
    if (!wrapper) return [name, ...words.slice(i)].map((w) => w.replace(/\s/g, "\u0000")).join(" ");

    let payload: string | undefined;
    while (i < words.length && words[i]!.startsWith("-")) {
      const token = words[i++]!;
      if (token === "--") break;
      if (wrapper.flags?.includes(token)) continue;
      const match = (opt: string) => token === opt
        || (opt.startsWith("--") ? token.startsWith(`${opt}=`) : token.startsWith(opt));
      const payloadOption = wrapper.payloads?.find(match);
      const option = payloadOption ?? wrapper.values?.find(match);
      // Includes command -v/-V and wrapper help/version queries: a lookup, never a check or an edit.
      if (!option) { payloads.query = true; return ""; }
      const value = token === option ? words[i++] : token.slice(option.length + (option.startsWith("--") ? 1 : 0));
      if (!value) return "";
      if (payloadOption) { payload = value; break; }
    }

    if (payload !== undefined) {
      // A script that runs (see classifyCommand), or argv words such as `env -S` where `>` is literal.
      if (SHELL_PAYLOAD.has(name)) {
        payloads.shell.push(payload);
        // A single command with plain redirects (`npx -c 'npm test > log'`, `tsc --noEmit 2>log`) is
        // still that command; anything compound or expanding has no attributable outcome.
        const bare = payload.replace(/\d*>{1,2}(?:&\d+|\s*[^\s;&|<>$`]+)/g, " ");
        if (/[;&|\n$`<>]/.test(bare) || i !== words.length) return "";
        words = shellWords(payload) ?? [];
      } else {
        // `env -S 'cp source' dest` splits the payload into words and appends the rest; nothing in it
        // is shell syntax, so `>` there is a literal argument.
        payloads.argv = true;
        // GNU env -S expands ${NAME}: an unknown argument earns no check.
        const split = payload.includes("$") ? null : shellWords(payload);
        if (split === null) return "";
        words = [...split, ...words.slice(i)];
      }
    } else {
      if (wrapper.duration && !/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?[smhd]?$/.test(words[i++] ?? "")) return "";
      words = words.slice(i);
    }
  }
  return "";
}

function object(v: unknown): JsonObject | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as JsonObject) : null;
}

/** Which checks a shell command runs. Exported for the classifier tests. */
export function classifyCommand(command: string): {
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
  /**
   * Mutating segments whose edit may have happened even when the command failed: a wrapper script
   * (`npx -c 'cp a b && npm test'`) can edit and then fail on a later inner step (Codex review of #552).
   */
  stickyMutations: number[];
  /** Per segment: whether it runs whatever earlier segments returned. */
  unconditional: boolean[];
  /** Where the last mutating segment sits relative to the check segments (null when nothing mutates). */
  mutationPosition: "before-checks" | "after-checks" | null;
} {
  const split = splitShell(command);
  if (!split.parseable) {
    // No check is credited to a command the classifier cannot segment; a mutation anywhere in it
    // still counts as an edit (`cat > src/a.ts <<EOF ...`), after anything it might have checked.
    const mutates = MUTATING_BASH.some((re) => re.test(command));
    return { kinds: [], checkSegments: [], segmentCount: 1, attribution: "none", mutates,
      mutationSegment: mutates ? 0 : null, mutationSegments: mutates ? [0] : [], stickyMutations: [],
      mutationPosition: mutates ? "after-checks" : null, unconditional: [true] };
  }
  const segments = split.segments;
  const kinds: CheckKind[] = []; // one entry per check segment, so `npm test && … && npm test` counts twice
  const checkSegments: number[] = [];
  let checkSegmentCount = 0;
  let lastCheck = -1;
  let lastMutation = -1;
  const mutationSegments: number[] = [];
  const stickyMutations: number[] = [];
  segments.forEach((raw, i) => {
    const payloads = newPayloads();
    const seg = normalizeSegment(raw, payloads);
    const shellText = unquoted(withoutAssignments(raw)); // what the outer shell itself interprets
    // A help or version flag anywhere makes a checker invocation a query, also after `--` (`npm test --
    // --help` prints vitest's usage and exits 0). The price is that `--grep --help` earns no check: a
    // missed check is safe, a credited one that never ran is not. Other programs are queries only with
    // a long --help/--version anywhere or a lone short flag, so `cp -v a b` still copies.
    const query = CHECK_TOOL.test(seg) ? INFO_ONLY.test(seg)
      : /(^|\s)(--help|--version)(\s|$)/.test(seg) || /^\S+\s+(-v|-V|-h)$/.test(seg);
    // `npx -c '<script>'` runs a shell script: classify it with the top-level redirect rules
    // (`npx -c 'npm test > log'` edits nothing). Any edit in it counts, conditional ones included: the
    // outer exit status cannot tell which inner branch ran, and an edit that may have happened must
    // never let an earlier green check pass as verifying it. `env -S 'sed -i …'` runs its words
    // directly: only the executed program can edit, and a `>` there is literal. Codex reviews of #552.
    const shellPayloadMutates = payloads.shell.some((p) => classifyCommand(p).mutates);
    if (shellPayloadMutates) stickyMutations.push(i);
    const mutation = (isMutation: boolean) => {
      if (!isMutation) return;
      lastMutation = i;
      mutationSegments.push(i);
    };
    // A lookup (`command -v patch`) or query runs no check, and its operands are no edit; only the
    // outer shell's own redirect can still write (`env -S 'printf %s' --help > src/m.ts`).
    if (payloads.query || query) {
      mutation(shellPayloadMutates || MUTATING_BASH[REDIRECT]!.test(shellText));
      return;
    }
    const payloadMutates = shellPayloadMutates || (payloads.argv && ARGV_MUTATION.test(seg));
    let hit = false;
    if (TYPECHECK.some((re) => re.test(seg))) { kinds.push("typecheck"); checkSegments.push(i); hit = true; }
    if (TESTS.some((re) => re.test(seg))) { kinds.push("tests"); checkSegments.push(i); hit = true; }
    if (hit) {
      checkSegmentCount++;
      lastCheck = i;
    } else {
      // Only a recognized check's redirect is exempt (`npm test > log`); any other program writing
      // through a redirect edits, checker binaries included (`env -S 'node -p' 42 > src/v.ts`).
      // Leading assignments are environment, not commands: `TMPDIR=/tmp/patch echo ok` edits nothing.
      mutation(payloadMutates || MUTATING_BASH.some((re) => re.test(shellText)));
    }
  });
  // A pipe hides the check's exit status (`npm test | tail` exits with tail's status); so do `;`,
  // `||`, `&` and newlines. Only separators outside quotes count.
  const hidden = ["|", "||", ";", "&", "\n"].some((sep) => split.separators.has(sep));
  const attribution: Attribution = hidden ? "none" : segments.length > 1 || checkSegmentCount > 1 ? "and-chain" : "exact";
  const mutates = lastMutation >= 0;
  // "before-checks": some check runs after the last mutation (`sed && test`, `sed && test && sed && test`);
  // "after-checks": nothing re-checks after it (`test && sed`, or a mutation with no check at all).
  const mutationPosition = !mutates ? null : lastCheck > lastMutation ? "before-checks" : "after-checks";
  // A segment surely runs when it starts the command or follows `;`, `&` or a newline; one after
  // `&&` or `||` runs only conditionally (Codex review).
  const unconditional = split.before.map((sep, i) => i === 0 || sep === ";" || sep === "&" || sep === "\n");
  return { kinds, checkSegments, segmentCount: segments.length, attribution, mutates,
    mutationSegment: mutates ? lastMutation : null, mutationSegments, stickyMutations, mutationPosition, unconditional };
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
                sticky: c.stickyMutations,
                segmentCount: c.segmentCount, attribution: c.attribution, unconditional: c.unconditional });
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
          // Count a mutating segment only when it surely ran. A failed command whose last segment is
          // the mutation is taken as the mutation failing; earlier mutating segments that ran stand.
          let at: number | null = null;
          for (const [i, segment] of m.segments.entries()) {
            if (!segmentRan(segment, m.unconditional, m.attribution, ev["isError"])) continue;
            if (ev["isError"] !== false && segment === m.segmentCount - 1 && !m.sticky.includes(segment)) continue;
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

// Standalone compatibility entry point: tsx verification-telemetry.ts <pi-events.ndjson>
function invokedDirectly(): boolean {
  // Canonical paths: through a symlink (macOS /tmp -> /private/tmp) argv[1] keeps the invoked path
  // while import.meta.url names the physical file (Codex review of #552).
  if (process.argv[1] === undefined) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
if (invokedDirectly()) {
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
