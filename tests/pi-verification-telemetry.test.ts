// Ported from code-battle gate-d-r3/telemetry/verification-telemetry.test.ts (main 88b1a8e), INFER-521.
import { test } from "vitest";
import { strict as assert } from "node:assert";
import { classifyCommand, summarizeNdjson } from "../scripts/pi-verification-telemetry.js";
type CheckKindName = "typecheck" | "tests";

const start = (id: string, tool: string, command?: string) =>
  JSON.stringify({ type: "tool_execution_start", toolCallId: id, toolName: tool, args: command === undefined ? {} : { command } });
const end = (id: string, tool: string, ok: boolean, code = 1) =>
  JSON.stringify({ type: "tool_execution_end", toolCallId: id, toolName: tool, isError: !ok,
    result: { content: [{ type: "text", text: ok ? "" : `boom\nCommand exited with code ${code}` }] } });
const turn = JSON.stringify({ type: "turn_start" });
const run = (...lines: string[]) => summarizeNdjson(lines.join("\n"));

test("classifier: common check commands", () => {
  assert.deepEqual(classifyCommand("npx tsc --noEmit -p tsconfig.json").kinds, ["typecheck"]);
  assert.deepEqual(classifyCommand("npm test").kinds, ["tests"]);
  assert.deepEqual(classifyCommand("npm run typecheck").kinds, ["typecheck"]);
  assert.deepEqual(classifyCommand("npx tsx test/paging.test.ts").kinds, ["tests"]);
  assert.deepEqual(classifyCommand("npx tsx --test test/*.test.ts").kinds, ["tests"]);
  assert.deepEqual(classifyCommand("node --test").kinds, ["tests"]);
  assert.deepEqual(classifyCommand("npx tsc --noEmit && npm test").kinds.sort(), ["tests", "typecheck"]);
});

test("wrapper queries and a quoted executable containing spaces are not checks", () => {
  for (const command of ['env --help npm test', 'npx --version tsc', 'command --bad tsc', '"npm test"']) {
    assert.deepEqual(classifyCommand(command).kinds, [], command);
  }
});

test("escaped newlines inside shell words join the word", () => {
  assert.deepEqual(classifyCommand("np\\\nm test").kinds, ["tests"]);
});

test("classifier: non-checks and attribution", () => {
  assert.deepEqual(classifyCommand("echo npm test").kinds, []);
  assert.deepEqual(classifyCommand("cat src/tsc.ts").kinds, []);
  assert.deepEqual(classifyCommand("ls test").kinds, []);
  assert.deepEqual(classifyCommand("npx tsx src/cli.ts").kinds, []);
  assert.equal(classifyCommand("npm test").attribution, "exact");
  assert.equal(classifyCommand("cd /w && npm test").attribution, "and-chain");
  assert.equal(classifyCommand("npm test | tail -5").attribution, "none");
  assert.equal(classifyCommand("npm test; echo done").attribution, "none");
  assert.equal(classifyCommand("npx tsc || true").attribution, "none");
  assert.equal(classifyCommand("sed -i 's/a/b/' src/x.ts").mutates, true);
  assert.equal(classifyCommand("npm test 2>&1").mutates, false);
});

test("stop right after the first edit: never-checked", () => {
  const s = run(turn, start("1", "read"), end("1", "read", true), turn, start("2", "edit"), end("2", "edit", true));
  assert.equal(s.verificationClass, "never-checked");
  assert.equal(s.edits, 1);
  assert.equal(s.firstEditTurn, 2);
  assert.equal(s.typecheckRuns + s.testRuns, 0);
});

test("checked green after the last edit", () => {
  const s = run(turn, start("1", "edit"), end("1", "edit", true), turn,
    start("2", "bash", "npx tsc --noEmit"), end("2", "bash", true), start("3", "bash", "npm test"), end("3", "bash", true));
  assert.equal(s.verificationClass, "checked-green-after-last-edit");
  assert.equal(s.typecheckAfterLastEdit && s.testsAfterLastEdit, true);
  assert.equal(s.lastTestOutcome, "passed");
  assert.equal(s.stoppedWithFailingCheck, false);
});

test("saw red, edited again, never re-checked", () => {
  const s = run(turn, start("1", "edit"), end("1", "edit", true), start("2", "bash", "npm test"), end("2", "bash", false),
    turn, start("3", "edit"), end("3", "edit", true));
  assert.equal(s.verificationClass, "checked-before-last-edit-only");
  assert.equal(s.lastTestOutcome, "failed");
});

test("saw red and stopped", () => {
  const s = run(turn, start("1", "edit"), end("1", "edit", true), start("2", "bash", "npx tsc --noEmit"), end("2", "bash", false, 2));
  assert.equal(s.verificationClass, "stopped-on-red");
  assert.equal(s.stoppedWithFailingCheck, true);
});

test("red then green rerun is not stopped-on-red", () => {
  const s = run(start("1", "edit"), end("1", "edit", true), start("2", "bash", "npm test"), end("2", "bash", false),
    start("3", "bash", "npm test"), end("3", "bash", true));
  assert.equal(s.verificationClass, "checked-green-after-last-edit");
});

test("piped checks are counted but their outcome is unknown", () => {
  const s = run(start("1", "edit"), end("1", "edit", true), start("2", "bash", "npm test | tail -3"), end("2", "bash", true));
  assert.equal(s.testRuns, 1);
  assert.equal(s.lastTestOutcome, "unknown");
  assert.equal(s.ambiguousCheckOutcomes, 1);
  assert.equal(s.verificationClass, "checked-after-last-edit-unknown");
});

test("and-chain: green attributes to every check, red to none", () => {
  const g = run(start("1", "edit"), end("1", "edit", true), start("2", "bash", "npx tsc --noEmit && npm test"), end("2", "bash", true));
  assert.equal(g.lastTypecheckOutcome, "passed");
  assert.equal(g.lastTestOutcome, "passed");
  const r = run(start("1", "edit"), end("1", "edit", true), start("2", "bash", "npx tsc --noEmit && npm test"), end("2", "bash", false));
  assert.equal(r.lastTypecheckOutcome, "unknown");
});

test("bash file mutations count as edits", () => {
  const s = run(start("1", "bash", "npm test"), end("1", "bash", true), start("2", "bash", "sed -i 's/x/y/' src/a.ts"), end("2", "bash", true));
  assert.equal(s.bashMutations, 1);
  assert.equal(s.verificationClass, "checked-before-last-edit-only");
});

test("failed edits and no edits", () => {
  assert.equal(run(start("1", "edit"), end("1", "edit", false)).verificationClass, "no-edit");
  assert.equal(run("not json", turn).unparseableLines, 1);
});

test("summary is content-blind", () => {
  const s = run(start("1", "edit"), end("1", "edit", true), start("2", "bash", "npm test -- --grep SECRET_TOKEN"), end("2", "bash", true));
  assert.ok(!JSON.stringify(s).includes("SECRET"));
});

test("edit-and-check in one command records the edit before the check (Codex review)", () => {
  const g = run(start("1", "bash", "sed -i 's/x/y/' src/a.ts && npm test"), end("1", "bash", true));
  assert.equal(g.bashMutations, 1);
  assert.equal(g.testsAfterLastEdit, true);
  assert.equal(g.verificationClass, "checked-green-after-last-edit");
  // The chain failed: the edit (first segment) surely ran, the test may have been skipped. INFER-521
  // deviation (third Codex review): an unconfirmed check is not counted as a run.
  const r = run(start("1", "bash", "sed -i 's/x/y/' src/a.ts && npm test"), end("1", "bash", false));
  assert.equal(r.edits, 1);
  assert.equal(r.testRuns, 0);
  assert.equal(r.verificationClass, "never-checked");
  // Check first, then edit: the check is before the last edit.
  const a = run(start("1", "bash", "npm test && sed -i 's/x/y/' src/a.ts"), end("1", "bash", true));
  assert.equal(a.verificationClass, "checked-before-last-edit-only");
  assert.deepEqual(classifyCommand("npm test > out.log").mutationPosition, null);
  // Interleaved: the final test follows the final edit (second Codex review).
  const i = run(start("1", "bash", "sed -i 's/a/b/' src/a.ts && npm test && sed -i 's/b/c/' src/a.ts && npm test"),
    end("1", "bash", true));
  assert.equal(i.verificationClass, "checked-green-after-last-edit");
  assert.equal(i.testRuns, 2); // repeated checks in one command are each counted (third Codex review)
  assert.equal(i.bashMutations, 1); // one tool call, one recorded edit
  assert.equal(classifyCommand("sed -i x a.ts").mutationPosition, "after-checks");
});

// INFER-521 Codex review: deviations from the code-battle original, pinned here.
test("classifier: only an invoked check counts", () => {
  assert.deepEqual(classifyCommand("command -v tsc").kinds, []);
  assert.deepEqual(classifyCommand("which vitest").kinds, []);
  assert.deepEqual(classifyCommand("grep -r 'npm test' README.md").kinds, []);
  assert.deepEqual(classifyCommand("./node_modules/.bin/tsc --noEmit").kinds, ["typecheck"]);
  assert.deepEqual(classifyCommand("CI=1 npm test").kinds, ["tests"]);
  assert.deepEqual(classifyCommand("timeout 60 npx --no-install tsc -p .").kinds, ["typecheck"]);
  assert.deepEqual(classifyCommand("cd /w && npx tsc --noEmit").kinds, ["typecheck"]);
  assert.equal(classifyCommand("npm test && sed -i 's/a/b/' src/x.ts").mutates, true);
  assert.equal(classifyCommand("npm test > out.log").mutates, false);
});

test("check then edit in one command: the check is before the last edit (upstream semantics)", () => {
  const s = run(
    turn, start("e1", "edit"), end("e1", "edit", true),
    start("b1", "bash", "npm test && sed -i 's/a/b/' src/x.ts"), end("b1", "bash", true),
  );
  assert.equal(s.edits, 2);
  assert.equal(s.testsAfterLastEdit, false);
  assert.equal(s.verificationClass, "checked-before-last-edit-only");
});

test("an anchored check with an env prefix still orders against the edit", () => {
  const s = run(start("1", "bash", "sed -i 's/x/y/' src/a.ts && CI=1 npx --no-install tsc --noEmit"), end("1", "bash", true));
  assert.equal(s.typecheckAfterLastEdit, true);
  assert.equal(s.verificationClass, "checked-green-after-last-edit");
});

test("`command -v tsc` after an edit is not verification", () => {
  const s = run(turn, start("e1", "edit"), end("e1", "edit", true), start("b1", "bash", "command -v tsc"), end("b1", "bash", true));
  assert.equal(s.verificationClass, "never-checked");
  assert.equal(s.typecheckRuns, 0);
});

test("a check's own log plumbing is not an edit", () => {
  assert.equal(classifyCommand("npm test 2>&1 | tee test.log").mutates, false);
  assert.equal(classifyCommand("echo x > src/a.ts").mutates, true);
});

test("INFER-527 P3-4/P3-5: quoted semicolon, subshell negation, and arbitrary redirect into workspace", () => {
  assert.deepEqual(classifyCommand('git log --grep="a; npm test"').kinds, []);
  assert.equal(classifyCommand("( ! npm test )").attribution, "none");
  assert.equal(classifyCommand("node gen.js > src/value.ts").mutates, true);
  assert.equal(classifyCommand("npm test > /tmp/../src/a.ts").mutates, true);
  assert.equal(classifyCommand("npm test > src/expected.out").mutates, true);
  assert.equal(classifyCommand("npm test > out.log").mutates, false);
  assert.equal(classifyCommand("npm test > /tmp/out.log").mutates, false);
});

// Second Codex review of INFER-521.
test("each check in one command is ordered against that command's edit", () => {
  const s = run(start("1", "bash", "npx tsc --noEmit && sed -i 's/x/y/' src/a.ts && npm test"), end("1", "bash", true));
  assert.equal(s.typecheckAfterLastEdit, false);
  assert.equal(s.testsAfterLastEdit, true);
  assert.equal(s.verificationClass, "checked-green-after-last-edit");
  assert.equal(s.edits, 1);
});

test("separators inside quotes do not create checks", () => {
  assert.deepEqual(classifyCommand('echo "Example: build && npm test && deploy"').kinds, []);
  assert.deepEqual(classifyCommand("echo 'a; npx tsc'").kinds, []);
  assert.equal(classifyCommand('npm test -- --grep "a|b"').attribution, "exact");
  assert.equal(classifyCommand("npm test 2>&1").attribution, "exact");
  assert.equal(classifyCommand("npm test &").attribution, "none");
  const s = run(start("e", "edit"), end("e", "edit", true), start("1", "bash", 'echo "build && npm test && deploy"'), end("1", "bash", true));
  assert.equal(s.verificationClass, "never-checked");
});

test("a command that cannot be segmented credits no check but still counts its edit", () => {
  assert.deepEqual(classifyCommand('echo "unterminated && npm test').kinds, []);
  assert.deepEqual(classifyCommand("npm test $(echo x)").kinds, []);
  const h = classifyCommand("cat > src/a.ts <<'EOF'\nexport const a = 1;\nEOF\nnpm test");
  assert.deepEqual(h.kinds, []);
  assert.equal(h.mutates, true);
});

// Third Codex review of INFER-521.
test("a failed && chain counts only its first segment as executed", () => {
  const f = run(start("e", "edit"), end("e", "edit", true), start("1", "bash", "false && npm test"), end("1", "bash", false));
  assert.equal(f.testRuns, 0);
  assert.equal(f.ambiguousCheckOutcomes, 1);
  // The test ran first and failed; the sed after it never ran, so the run stopped on red-or-unknown
  // after the last edit rather than "checked before the last edit".
  const t = run(start("e", "edit"), end("e", "edit", true), start("1", "bash", "npm test && sed -i 's/a/b/' src/x.ts"), end("1", "bash", false));
  assert.equal(t.edits, 1);
  assert.equal(t.testsAfterLastEdit, true);
  assert.equal(t.lastTestOutcome, "unknown");
});

test("version and help queries are not verification", () => {
  assert.deepEqual(classifyCommand("npx tsc --version").kinds, []);
  assert.deepEqual(classifyCommand("npm test --help").kinds, []);
  assert.deepEqual(classifyCommand("tsc -v").kinds, []);
  const s = run(start("e", "edit"), end("e", "edit", true), start("1", "bash", "npx tsc --version"), end("1", "bash", true));
  assert.equal(s.verificationClass, "never-checked");
});

test("separators inside shell comments do not create checks", () => {
  assert.deepEqual(classifyCommand("true # tests skipped; npm test").kinds, []);
  assert.deepEqual(classifyCommand("npx tsc --noEmit # then; npm test").kinds, ["typecheck"]);
  assert.deepEqual(classifyCommand("echo a#b && npm test").kinds, ["tests"]);
  assert.deepEqual(classifyCommand("# note\nnpm test").kinds, ["tests"]);
});

test("conditional segments after a skipped && do not count (Codex round 4)", () => {
  // `false && npm test; echo done` exits 0 without running the test.
  const s = run(turn, start("1", "edit"), end("1", "edit", true),
    start("2", "bash", "false && npm test; echo done"), end("2", "bash", true));
  assert.equal(s.testRuns, 0);
  assert.equal(s.verificationClass, "never-checked");
  assert.equal(s.ambiguousCheckOutcomes, 1);
  // A check after `;` runs unconditionally and is counted, with an unknown outcome.
  const t = run(turn, start("1", "edit"), end("1", "edit", true),
    start("2", "bash", "cd /nowhere && echo x; npm test"), end("2", "bash", true));
  assert.equal(t.testRuns, 1);
  assert.equal(t.lastTestOutcome, "unknown");
});

test("conditional mutation after a skipped && is not an edit", () => {
  const s = run(turn, start("1", "bash", "false && sed -i 's/a/b/' src/x.ts; echo done"), end("1", "bash", true));
  assert.equal(s.edits, 0);
  assert.equal(s.verificationClass, "no-edit");
  const t = run(turn, start("1", "bash", "sed -i 's/a/b/' src/x.ts; npm test"), end("1", "bash", false));
  assert.equal(t.edits, 1);
  assert.equal(t.testRuns, 1);
});

test("quoted mutation words are not mutations (Codex round 4)", () => {
  assert.equal(classifyCommand('echo "rm stale cache"').mutates, false);
  assert.equal(classifyCommand("echo 'sed -i x'").mutates, false);
  assert.equal(classifyCommand("rm -f stale.log").mutates, true);
});

test("wrappers from upstream aae56ca: payloads, exec and timeout options", () => {
  assert.deepEqual(classifyCommand("npx -c 'npm test'").kinds, ["tests"]);
  assert.deepEqual(classifyCommand('env -S "npx tsc --noEmit"').kinds, ["typecheck"]);
  assert.deepEqual(classifyCommand("/usr/bin/env npm test").kinds, ["tests"]);
  assert.deepEqual(classifyCommand("pnpm exec tsc --noEmit").kinds, ["typecheck"]);
  assert.deepEqual(classifyCommand("timeout -k 5 60 npm test").kinds, ["tests"]);
  assert.deepEqual(classifyCommand("command -pv tsc").kinds, []);
  assert.deepEqual(classifyCommand("npx -c 'echo npm test'").kinds, []);
});

test("legacy wrapper arities and basenames remain recognized", () => {
  const commands: Array<[string, string[]]> = [
    ["CI=1 timeout 60 npx --no-install tsc --noEmit", ["typecheck"]],
    ["timeout -s KILL --preserve-status 60 npx tsc --noEmit", ["typecheck"]],
    ["timeout --kill-after=5 60 npm test", ["tests"]],
    ["npx --package typescript tsc --noEmit", ["typecheck"]],
    ["npx -p typescript -c 'tsc --noEmit'", ["typecheck"]],
    ["npx --package=typescript --yes tsc --noEmit", ["typecheck"]],
    ["/usr/bin/env CI=1 npm test", ["tests"]],
    ["/usr/bin/timeout 60 npm test", ["tests"]],
    ["./node_modules/.bin/npx tsx --test test/a.test.ts", ["tests"]],
    ["env -S 'CI=1 npm test'", ["tests"]],
    ["env --split-string=\"npm test\"", ["tests"]],
    ["env -u CI npm test", ["tests"]],
    ["env -C /tmp npm test", ["tests"]],
    ["time -p npm test", ["tests"]],
    ["nice -n 5 npm test", ["tests"]],
    ["nice --adjustment=5 npm test", ["tests"]],
    ["gtimeout -k 5 60 npm test", ["tests"]],
    ["timeout -sKILL 60 npx tsc --noEmit", ["typecheck"]],
    ["pnpm exec tsx --test test/a.test.ts", ["tests"]],
    ["yarn exec tsc --noEmit", ["typecheck"]],
    ["command -p tsc --noEmit", ["typecheck"]],
    ["/usr/bin/command -v tsc", []],
  ];
  for (const [command, expected] of commands) assert.deepEqual(classifyCommand(command).kinds, expected, command);
  assert.deepEqual(classifyCommand("npx -p tsc echo nope").kinds, []);
  assert.deepEqual(classifyCommand("env -u CI echo npm test").kinds, []);
  assert.deepEqual(classifyCommand("command -pv tsc").kinds, []);
});

test("a newline after && keeps the condition (Codex round 5)", () => {
  const c = classifyCommand("false &&\nnpm test");
  assert.deepEqual(c.unconditional, [true, false]);
  const s = run(turn, start("1", "edit"), end("1", "edit", true), start("2", "bash", "false &&\nnpm test"), end("2", "bash", false));
  assert.equal(s.testRuns, 0);
  assert.equal(classifyCommand("npm test |\ntail -5").segmentCount, 1);
});

test("escaped newline followed by blank lines keeps the conditional segment conditional", () => {
  const command = "false && \\\n\n\nnpm test";
  const c = classifyCommand(command);
  assert.deepEqual(c.kinds, ["tests"]);
  assert.deepEqual(c.unconditional, [true, false]);
  const s = run(turn, start("1", "edit"), end("1", "edit", true),
    start("2", "bash", command), end("2", "bash", false));
  assert.equal(s.testRuns, 0);
  assert.equal(s.verificationClass, "never-checked");
});

test("legacy summary API preserves the established @1 fields", () => {
  const s = run(turn, start("1", "edit"), end("1", "edit", true),
    start("2", "bash", "npm test"), end("2", "bash", true));
  assert.equal(s.schema, "gate-d-r3/verification-telemetry@1");
  assert.equal(s.testRuns, 1);
  assert.equal(s.testsAfterLastEdit, true);
  assert.equal(s.verificationClass, "checked-green-after-last-edit");
  assert.equal("unparseableLines" in s, true);
});

test("a compound npx -c payload is no attributable check (Codex round 5)", () => {
  assert.deepEqual(classifyCommand("npx -c 'npm test; true'").kinds, []);
  assert.deepEqual(classifyCommand("npx -c 'npm test'").kinds, ["tests"]);
});

test("a check overlapping another call's edit is not after that edit (Codex round 5)", () => {
  // The edit call starts first, the test call starts and ends inside it, then the edit lands.
  const s = run(turn, start("1", "bash", "sed -i 's/a/b/' src/x.ts"), start("2", "bash", "npm test"),
    end("2", "bash", true), end("1", "bash", true));
  assert.equal(s.testRuns, 1);
  assert.equal(s.testsAfterLastEdit, false);
  assert.equal(s.verificationClass, "checked-before-last-edit-only");
  // Sequential calls still order normally.
  const t = run(turn, start("1", "bash", "sed -i 's/a/b/' src/x.ts"), end("1", "bash", true),
    start("2", "bash", "npm test"), end("2", "bash", true));
  assert.equal(t.verificationClass, "checked-green-after-last-edit");
});

test("verification follow-ups: substitution payloads and in-flight edits", () => {
  assert.deepEqual(classifyCommand("npx -c 'npm test $(echo --help)'").kinds, []);
  // The transcript ends while an edit call is still running: a later green test is not after it.
  const s = run(turn, start("1", "bash", "sed -i 's/a/b/' src/x.ts"), end("1", "bash", true),
    start("2", "edit"), start("3", "bash", "npm test"), end("3", "bash", true));
  assert.equal(s.testsAfterLastEdit, false);
});

// INFER-550: token-based classifier. Invariant: a check is credited only when certain it ran;
// an edit is recorded whenever one may have happened.
const kindsOf = (c: string) => classifyCommand(c).kinds;

test("INFER-550: commands that must NOT be credited as checks", () => {
  const notChecks = [
    "npm 'run typecheck'", // one quoted word is not `npm run typecheck`
    "npm run test:lint",
    "npm run typecheck:fast",
    "/tmp/tsc --noEmit",
    "npx tsx scripts/latest.ts",
    "while false; do\nnpm test\ndone",
    "if false; then\nnpm test\nfi",
    "! npm test",
    "npm $SCRIPT test",
    "npm test -- --help",
    "npx tsc --showConfig",
    "npx tsc --listFilesOnly",
    "npm run build --if-present",
    "npm test --dry-run",
    "vitest list",
    "jest --listTests",
    '"CI=1" npm test', // a command named `CI=1`, not an assignment
    "npx -c 'npm test; true'",
    "npx -c 'npm test $(echo x)'",
    "env -S 'npm test && true'",
    "timeout npm test", // no duration word to peel: unresolved
    "nice -x npm test",
    "command -v npm test",
    "npm test <<EOF\nx\nEOF",
  ];
  for (const c of notChecks) assert.deepEqual(kindsOf(c), [], c);
});

test("INFER-550: commands that ARE credited", () => {
  const checks: [string, CheckKindName][] = [
    ["npm test", "tests"], ["npm run test", "tests"], ["npm run typecheck", "typecheck"],
    ["pnpm test", "tests"], ["yarn run typecheck", "typecheck"],
    ["npx --no-install tsc -p .", "typecheck"], ["time npm test", "tests"], ["nice -n 5 npm test", "tests"],
    ["env CI=1 npm test", "tests"], ["env -i CI=1 npm test", "tests"], ["FOO=1 BAR=2 npm test", "tests"],
    ["timeout --kill-after=5 60 npm test", "tests"], ["command -p npm test", "tests"],
    ["npm test -- --grep 'a b'", "tests"], ["npx tsx --test test/*.test.ts", "tests"],
    ["node --import tsx --test", "tests"], ["npx vitest run", "tests"], ["npx tsx tests/foo.test.ts", "tests"],
    ["./node_modules/.bin/tsc --noEmit", "typecheck"], ["npm test > out.log 2>&1", "tests"],
  ];
  for (const [c, k] of checks) assert.deepEqual(kindsOf(c), [k], c);
});

test("INFER-550: an edit is recorded whenever one may have happened", () => {
  const edits = [
    "npx -c 'sed -i s/a/b/ x.ts; npm test'", // edit inside an unattributable `npx -c`
    "npm test | tee src/a.ts",
    "echo x >> src/a.ts", "echo x >| src/a.ts", "echo x &> src/a.ts", "echo x >&src/a.ts",
    "cat a > b", "sed --in-place s/a/b/ a.ts", "sed -i.bak s/a/b/ a.ts", "perl -pi -e 1 a.ts",
    "touch src/new.ts", "git checkout -- src/a.ts", "git apply fix.patch",
    "bash -c 'echo x > a.ts'", "sh -c \"sed -i s/a/b/ a.ts\"", "node -e \"require('fs').writeFileSync('a','b')\"",
    "xargs rm < list", "find . -name x -delete", "python3 -c 'open(1).write()'",
    "true; rm -rf build", "if true; then sed -i s/a/b/ a.ts; fi", // unparseable: textual fallback
  ];
  for (const c of edits) assert.equal(classifyCommand(c).mutates, true, c);
  const quiet = ["echo 'x > y'", "echo done", "npm test 2>&1", "npm test > /dev/null", "ls > /dev/null 2>&1",
    "echo x >&2", "git status", "git diff", "sed -n 1p a.ts", "npm test 2>&1 | tee test.log", "cat a.ts | grep x"];
  for (const c of quiet) assert.equal(classifyCommand(c).mutates, false, c);
});

test("INFER-550: reserved words are only reserved at command position", () => {
  assert.deepEqual(kindsOf("echo done && npm test"), ["tests"]);
  assert.deepEqual(kindsOf("npm test -- --grep if"), ["tests"]);
});

test("INFER-550: segment shape is preserved for the observer", () => {
  assert.equal(classifyCommand("npm test |\ntail -5").segmentCount, 1);
  assert.equal(classifyCommand("npm test | tail -5").segmentCount, 1);
  assert.equal(classifyCommand("a\\\n b && npm test").segmentCount, 2);
  const c = classifyCommand("npx tsc && sed -i s/a/b/ x.ts && npm test");
  assert.deepEqual(c.checkSegments, [0, 2]);
  assert.deepEqual(c.mutationSegments, [1]);
});

test("INFER-550: pathological and oversized input stays linear and uncredited", () => {
  const t0 = Date.now();
  const long = "npm test " + "a".repeat(200_000);
  assert.deepEqual(kindsOf(long), []);
  for (const bad of ["a ".repeat(50_000) + "&&".repeat(1), "'".repeat(100_001), "\\".repeat(100_001),
    "$(".repeat(30_000), ">".repeat(60_000), ("npm test && ".repeat(5_000)) + "x", `echo ${"\"a\" ".repeat(20_000)}`]) {
    classifyCommand(bad);
  }
  assert.ok(Date.now() - t0 < 2000, "classifier must be linear");
  // An over-cap command that contains a mutation token still counts as an edit.
  assert.equal(classifyCommand("rm x " + "a".repeat(20_000)).mutates, true);
});

// INFER-550 Fable review follow-ups.
test("INFER-550: a failed unparseable command keeps its edit", () => {
  const s = run(start("e", "edit"), end("e", "edit", true), start("a", "bash", "npm test"), end("a", "bash", true),
    start("1", "bash", "for f in a b; do sed -i s/a/b/ $f; done; npm test"), end("1", "bash", false));
  assert.equal(s.edits, 2);
  assert.notEqual(s.verificationClass, "checked-green-after-last-edit");
});

test("INFER-550: unknown wrappers, interpreters and git options may edit", () => {
  for (const c of ["stdbuf -o0 sed -i s/a/b/ src/a.ts", "nohup rm x", "busybox rm x", "setsid rm x", "./rm x",
    "ssh h rm x", "node -pe 1", "perl -pe 1", "node --eval=1", "git -C . checkout -- src/a.ts",
    "python3 - <<'EOF'\nopen('a','w')\nEOF"]) assert.equal(classifyCommand(c).mutates, true, c);
});

test("INFER-550: query-like flags, braces and early exits earn no check credit", () => {
  for (const c of ["tsx -e 'process.exit(0)' --test", "node --test --eval=1", "jest --clearCache", "tsc --all", "tsc -version",
    "tsc --Version", "tsc -help", "tsc '-?'", "tsc {--version,}", "exit 0 && npm test", "PATH=/tmp npm test",
    "NODE_OPTIONS=--require=x npm test", "| npm test"]) assert.deepEqual(kindsOf(c), [], c);
});

test("INFER-550: long digit runs and assignment runs stay fast", () => {
  const t0 = Date.now();
  classifyCommand("9".repeat(8000) + " ; echo " + "9".repeat(8000));
  classifyCommand("a= ".repeat(1300) + "! ".repeat(2000));
  assert.ok(Date.now() - t0 < 100);
});

test("INFER-550: second Fable review follow-ups", () => {
  for (const c of ["tsx scripts/gen.ts --test", "node --check --test a.js", "env PATH=/tmp/fake:$PATH tsc --noEmit",
    "PATH=/tmp/fake:$PATH && tsc --noEmit"]) assert.deepEqual(kindsOf(c), [], c);
  for (const c of ["unbuffer sed -i s/a/b/ src/a.ts", "chronic sed -i s/a/b/ f", "docker exec c sed -i s/a/b/ f",
    "tsx -e 'fs.writeFileSync(1,2)'", "cat fix.txt | sh", "echo x | bash", "sh < fix.sh"]) assert.equal(classifyCommand(c).mutates, true, c);
  assert.equal(classifyCommand("grep rm README.md").mutates, false);
  assert.deepEqual(kindsOf("tsx --test tests/a.test.ts"), ["tests"]);
});

test("INFER-550: export of an unsafe variable; read-only lookups are not edits", () => {
  assert.deepEqual(kindsOf("export PATH=/tmp/fake:$PATH && tsc --noEmit"), []);
  for (const c of ["pgrep -f node", "man rm", "fd node"]) assert.equal(classifyCommand(c).mutates, false, c);
});

test("wrapper operands: expansions, --, attached values, validation and env option order (Codex on #565)", () => {
  const cases: Array<[string, string[]]> = [
    // An expanding operand can change what runs: no credit.
    ["env -C $DEST npm test", []],
    ["npx -p $PKG tsc --noEmit", []],
    ["npx --package=$PKG tsc --noEmit", []],
    ["timeout -k $K 60 npm test", []],
    // `--` ends wrapper options.
    ["env -C /tmp -- npm test", ["tests"]],
    ["nice --adjustment 5 -- npm test", ["tests"]],
    ["timeout -sKILL -- 60 npm test", ["tests"]],
    // Attached values.
    ["env -C/tmp npm test", ["tests"]],
    ["npx -p=typescript tsc --noEmit", ["typecheck"]],
    ["npx -w=pkg tsc --noEmit", ["typecheck"]],
    ["nice -n5 npm test", ["tests"]],
    ["nice -5 npm test", ["tests"]],
    ["timeout --kill-after=5 --signal=TERM 60 npm test", ["tests"]],
    // Invalid values make the wrapper exit before the command runs.
    ["nice --adjustment nope npm test", []],
    ["timeout -kbogus 60 npm test", []],
    ["timeout -s KILL nope npm test", []],
    ["timeout 60", []],
    // env stops reading options at the first assignment.
    ["env CI=1 -C /tmp npm test", []],
    ["env -C /tmp CI=1 npm test", ["tests"]],
    ["env -C /tmp NODE_OPTIONS=--x npm test", []],
  ];
  for (const [command, expected] of cases) assert.deepEqual(classifyCommand(command).kinds, expected, command);
});

// INFER-550 follow-ups: conditional mutations and scripts whose effect is not visible.
const edit = [start("e", "edit"), end("e", "edit", true)];
const bash = (id: string, command: string, ok: boolean, code = 1) => [start(id, "bash", command), end(id, "bash", ok, code)];

test("INFER-550: a conditional mutation counts unless the exit status rules it out", () => {
  // [command, exited zero, edits expected]
  const cases: Array<[string, boolean, number]> = [
    // After `||`: a zero exit does not show whether the mutation ran.
    ["npm test || sed -i 's/a/b/' src/x.ts", true, 1],
    ["npm test || sed -i 's/a/b/' src/x.ts", false, 0], // the sed was the last to fail
    ["true || sed -i 's/a/b/' src/x.ts", true, 0],
    ["false || sed -i 's/a/b/' src/x.ts", true, 1],
    // In a failed `&&` chain: a later segment may be the one that failed.
    ["npm test && sed -i 's/a/b/' src/x.ts && npm run typecheck", false, 1],
    ["npm test && sed -i 's/a/b/' src/x.ts", false, 0],
    ["false && sed -i 's/a/b/' src/x.ts && npm test", false, 0],
    // The status of an earlier list is not visible.
    ["npm test && sed -i 's/a/b/' src/x.ts; echo done", true, 1],
    ["npm test && sed -i 's/a/b/' src/x.ts\nnpm test", false, 1],
    ["false && sed -i 's/a/b/' src/x.ts; echo done", true, 0],
    ["false && true || sed -i 's/a/b/' src/x.ts", true, 1],
    // The exit status of a background list is not reported.
    ["npm test && sed -i 's/a/b/' src/x.ts &", false, 1],
    // `set -e` may end the shell anywhere.
    ["set -e; sed -i 's/a/b/' src/x.ts; npm test; echo done", false, 1],
  ];
  for (const [command, ok, edits] of cases) assert.equal(run(...bash("1", command, ok)).edits, edits, `${command} -> ${ok}`);
});

test("INFER-550: a conditional mutation after a green check is not reported as verified", () => {
  const s = run(...edit, ...bash("1", "npm test", true), ...bash("2", "npm run typecheck || sed -i 's/a/b/' src/x.ts", true));
  assert.equal(s.verificationClass, "checked-before-last-edit-only");
  assert.equal(s.uncertainEdits, 1);
});

test("INFER-550: a failed command may still have edited, except a plain mutator on one target", () => {
  const cases: Array<[string, number]> = [
    ["sed -i 's/a/b/' src/x.ts", 0], ["mv a b", 0], ["rm a", 0], ["git checkout -- a", 0],
    ["sed -i 's/a/b/' src/x.ts src/y.ts", 1], ["sed -i 's/a/b/' src/*.ts", 1], ["rm a b", 1], ["cp -r a b", 1],
    ["git merge topic", 1], ["patch -p1 -i a.patch", 1], ["npx eslint --fix src", 1],
    ["npm test > src/expected.txt", 1], ["node codemod.js", 1], ["bash -c 'sed -i s/a/b/ x.ts; npm test'", 1],
    ["bash -c 'sed -i s/a/b/ x.ts'", 0], ["sed -i s/a/b/ x.ts | false", 1],
  ];
  for (const [command, edits] of cases) assert.equal(run(...bash("1", command, false)).edits, edits, command);
  // Killed or refused (no exit code in the result): nothing is known.
  const killed = JSON.stringify({ type: "tool_execution_end", toolCallId: "1", toolName: "bash", isError: true,
    result: { content: [{ type: "text", text: "Command timed out after 60 seconds" }] } });
  const s = run(start("1", "bash", "npm test && sed -i 's/a/b/' src/x.ts"), killed);
  assert.deepEqual([s.edits, s.uncertainEdits], [1, 1]);
});

test("INFER-550: running a script may edit", () => {
  for (const c of ["node codemod.js", "node scripts/fix.mjs src", "npx tsx scripts/gen.ts", "ts-node gen.ts", "python3 fix.py",
    "python -m tools.gen", "node < fix.js", "./fix.sh", "scripts/fix.sh src", "/w/tools/gen", "../gen.sh", "bash fix.sh", "make", "make gen",
    "npm run format", "npm run lint:fix", "npm install", "npm audit fix", "pnpm codegen", "yarn", "npx biome check --write",
    "npm test && node codemod.js", "npm test | node report.js", "CI=1 timeout 5 ./fix.sh", "source fix.sh", ". ./fix.sh",
    "for f in a b; do ./fix.sh $f; done", "(cd x && npm run format)", "bash -lc 'node codemod.js'",
  ]) assert.equal(classifyCommand(c).mutates, true, c);
  for (const c of ["node --version", "node -v", "python3 --version", "node --check src/a.js", "npm ls", "npm view x version", "npm run",
    "npm --version", "npm audit", "npm config get registry", "make --version", "npm test", "npm run typecheck", "node --test", "npx tsx --test test/a.test.ts",
    "npx prettier --check .", "npx eslint src", "./node_modules/.bin/biome check", "/usr/bin/grep x a.ts", "bash -lc 'npm test'",
    "for i in 1 2; do npm test; done", "if npm run typecheck; then echo ok; fi", "cat ./src/a.ts", "ls /tmp"]) {
    assert.equal(classifyCommand(c).mutates, false, c);
  }
});

test("INFER-550: uncertainEdits separates possible edits from certain ones", () => {
  const of = (command: string, ok = true) => { const s = run(...bash("1", command, ok)); return [s.edits, s.bashMutations, s.uncertainEdits]; };
  assert.deepEqual(of("node codemod.js"), [1, 1, 1]);
  assert.deepEqual(of("sed -i s/a/b/ x.ts"), [1, 1, 0]);
  assert.deepEqual(of("node gen.js > src/value.ts"), [1, 1, 0]); // the redirect surely wrote
  assert.deepEqual(of("sed -i s/a/b/ x.ts && node codemod.js"), [1, 1, 0]);
  assert.deepEqual(of("npm test || sed -i s/a/b/ x.ts"), [1, 1, 1]);
  assert.equal(run(...edit).uncertainEdits, 0);
});

test("INFER-550: under set -e a check after a possible failure is not certain to have run", () => {
  const red = run(...edit, ...bash("1", "set -e\nnpx tsc --noEmit\nnpm test", false));
  assert.deepEqual([red.typecheckRuns, red.testRuns], [1, 0]);
  const green = run(...edit, ...bash("1", "set -euo pipefail\nnpx tsc --noEmit\nnpm test", true));
  assert.deepEqual([green.typecheckRuns, green.testRuns], [1, 1]);
  assert.equal(run(...edit, ...bash("1", "set -e; npm test", false)).testRuns, 1);
});

test("INFER-550: the observer stays linear in the number of segments", () => {
  const t0 = Date.now();
  for (const command of ["rm a||".repeat(1300) + "x", "rm a;".repeat(1600), "npm ".repeat(5000), "do ".repeat(6000), "; ".repeat(9000)]) {
    run(...bash("1", command, true));
  }
  assert.ok(Date.now() - t0 < 500);
});

// Codex review of #734.
test("INFER-550: Codex on #734, missed edits", () => {
  // [command, exited zero]
  const edits: Array<[string, boolean]> = [
    ["npx tsc --showConfig > tsconfig.effective.json", true],
    ["npx tsc --version | tee versions.txt", true],
    ["npx tsc --init", true],
    ["npx vitest run --update", true], ["npx jest -u", true], ["npm test -- -u", true],
    ["git apply --reject changes.patch", false],
    ['make -j"$(nproc)" generate', true],
    ["cd src || exit 1; scripts/generate", true],
    ["npm run build", true],
    ["npx tsx tests/generate-fixtures.ts", true],
    [`printf '%s' '${"x".repeat(16384)}' > src/generated.ts`, true],
    ["sort -o src/words.txt src/words.txt", true],
    ["git diff --output=changes.patch", true],
    ["truncate -s0 src/a.ts missing/b.ts", false],
  ];
  for (const [command, ok] of edits) assert.equal(run(...bash("1", command, ok)).edits, 1, command.slice(0, 60));
  for (const c of ["npx tsc --version", "npx tsc --version | cat", "command -v tsc", "git diff", "sort a.txt",
    "cd src || exit 1; /usr/bin/grep x a.ts", "(node_modules/.bin/tsc --noEmit)"]) assert.equal(classifyCommand(c).mutates, false, c);
});

test("INFER-550: Codex on #734, checks that did not certainly run", () => {
  for (const c of ["npm run build", "npx tsx tests/generate-fixtures.ts", "npx tsc -showConfig", "npx jest --list-tests",
    "exec true && npm test", "timeout 30 CI=1 npm test", "npm test < missing.txt", "npm test &&", "npm test |"]) {
    assert.deepEqual(kindsOf(c), [], c);
  }
  assert.deepEqual(kindsOf("npm test < /dev/null"), ["tests"]);
  assert.deepEqual(kindsOf("CI=1 timeout 30 env FOO=1 npm test"), ["tests"]);
  assert.equal(run(...edit, ...bash("1", 'set -euo pipefail; echo "$UNSET"; npm test', false)).testRuns, 0);
});

test("INFER-550: Codex on #734, linear scans", () => {
  const t0 = Date.now();
  classifyCommand("tsx " + "test/".repeat(1600) + "x");
  const calls = (n: number, tool: string) => Array.from({ length: n }, (_, i) => bash(`${tool}${i}`, tool, true)).flat();
  const s = run(...calls(10_000, "touch a"), ...calls(10_000, "npm test"));
  assert.equal(s.testRuns, 10_000);
  assert.ok(Date.now() - t0 < 1000);
});

test("INFER-550 follow-up: versioned python, node --check preload flags, and interpreter queries", () => {
  for (const cmd of [
    "python3.12 fix.py",
    "python3 -v fix.py",
    "ruby -v fix.rb",
    "node fix.js --check",
    "node codemod.js -c cfg",
    "node --check -r evil.js a.js",
    "node --check --experimental-loader ./evil.mjs a.js",
    "node --check --experimental-loader=./evil.mjs a.js",
    "python3 -m http.server",
    "python3 -m pytest --snapshot-update",
    "python3 -m pytest --force-regen",
    "python3 -m pytest --regen-all",
    "python3 -m pytest --inline-snapshot=fix",
    "nohup python3.12 fix.py",
    "nohup pypy3 fix.py",
    "pypy3.10 fix.py",
    "nohup pypy3.10 fix.py",
    "python3.13t fix.py",
    "nohup python3.13t fix.py",
    "bun --cwd test gen.ts",
    "bun test -u",
    "bun test --update-snapshots",
    "bun test --preload ./evil.ts",
    "bun test --require ./evil.ts",
    "bun test --import=./evil.ts",
    "bun test -r ./evil.ts",
    "bun test -r=./evil.ts",
    "bun test -r./evil.ts",
    "bun test -c ./evil-bunfig.toml",
    "bun test --config=./evil.toml",
    "deno test -- --update",
    "deno lint --fix",
    "node node_modules/.bin/tsx gen.ts",
    "node node_modules/.bin/npm run fix",
    "node node_modules/.bin/vitest -u",
    "node node_modules/.bin/vitest init browser",
    "node node_modules/.bin/jest --updateSnapshot",
    "node node_modules/.bin/tsc --init",
    "node -r ./evil.js node_modules/.bin/vitest run",
    "node --import=./evil.mjs node_modules/.bin/tsc",
    "node -C node_modules/.bin/vitest evil.js",
    "tsx --import=./evil.mjs node_modules/.bin/vitest run",
    "ts-node --require=./evil.js node_modules/.bin/tsc",
  ]) {
    assert.equal(classifyCommand(cmd).mutates, true, cmd);
  }
  for (const cmd of [
    "node --version foo.js",
    "node --check a.js",
    "ruby --version",
    "python3 -V",
    "python3 -m pytest",
    "python3 -m pytest -p no:cacheprovider",
    "python3 -W error -m pytest",
    "python3 -X dev -m pytest",
    "bun test",
    "deno test",
    "deno test -c deno.json",
    "node node_modules/.bin/vitest run",
  ]) {
    assert.equal(classifyCommand(cmd).mutates, false, cmd);
  }
});
