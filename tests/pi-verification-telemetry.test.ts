// Ported from code-battle gate-d-r3/telemetry/verification-telemetry.test.ts (main 88b1a8e), INFER-521.
import { test } from "vitest";
import { strict as assert } from "node:assert";
import { classifyCommand, summarizeNdjson } from "../scripts/pi-verification-telemetry.js";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

test("an executed wrapper payload's edit counts, a quoted data argument does not (Codex review of #552)", () => {
  // Conditional edits inside a payload count: the outer exit status cannot tell which branch ran, and
  // a possible edit must never let an earlier green check pass as verifying it.
  for (const command of ["npx -c 'cp src/a.ts src/b.ts'", "npx -c 'echo x > src/a.ts'", "env -S 'sed -i s/a/b/ src/x.ts'",
    "npx -c 'cp -v a b'", "cp -v a b", "npx -c 'true; cp a b'", "npx -c 'true && cp a b'",
    "npx -c 'false && cp a b; true'", "env -S 'cp source' dest", "CI=1>log true"]) {
    assert.equal(classifyCommand(command).mutates, true, command);
  }
  for (const command of ["echo 'cp a b'", "env -S 'echo hello > result.txt'", "npx -c 'npm test > log'",
    "TMPDIR=/tmp/patch echo ok", "cp --version", "env -S 'cp --version'", "cp --help a b"]) {
    assert.equal(classifyCommand(command).mutates, false, command);
  }
  const s = run(turn, start("1", "bash", "npm test"), end("1", "bash", true),
    start("2", "bash", "npx -c 'cp src/a.ts src/b.ts'"), end("2", "bash", true));
  assert.equal(s.testsAfterLastEdit, false);
});

test("one quoted shell word is one argument (Codex review of #552)", () => {
  assert.deepEqual(classifyCommand("npm 'run typecheck'").kinds, []);
  assert.deepEqual(classifyCommand("npm \"run test\"").kinds, []);
  assert.deepEqual(classifyCommand("npm test -- --grep 'two words'").kinds, ["tests"]);
  assert.deepEqual(classifyCommand("npm \"test something\"").kinds, []);
  assert.deepEqual(classifyCommand("npm 'test --help'").kinds, []);
  assert.deepEqual(classifyCommand("npm test --help").kinds, []);
  // Forwarded help prints the runner's usage and exits 0; a missed check is safe, a false one is not.
  assert.deepEqual(classifyCommand("npm test -- --help").kinds, []);
  // Whitespace inside a path operand does not hide a real check.
  assert.deepEqual(classifyCommand("node --test 'test/sum cases.test.js'").kinds, ["tests"]);
  assert.deepEqual(classifyCommand("tsc --project 'fixture files'").kinds, ["typecheck"]);
  assert.deepEqual(classifyCommand("tsc -p 'my project' > log").kinds, ["typecheck"]);
  assert.equal(classifyCommand("tsc -p 'my project' > log").mutates, false);
  assert.deepEqual(classifyCommand("npm run test:unit").kinds, ["tests"]);
});

test("bare time is the Bash keyword; only a pathed time takes GNU options (Codex review of #552)", () => {
  assert.deepEqual(classifyCommand("time -f %e npm test").kinds, []);
  assert.deepEqual(classifyCommand("time -p npm test").kinds, ["tests"]);
  assert.deepEqual(classifyCommand("/usr/bin/time -f %e npm test").kinds, ["tests"]);
  // After a wrapper, `time` is the external program again.
  assert.deepEqual(classifyCommand("env time -f %e npm test").kinds, ["tests"]);
  assert.deepEqual(classifyCommand("command time -f %e npm test").kinds, ["tests"]);
});

test("escapes inside double quotes and backslash-newline inside single quotes (Codex review of #552)", () => {
  assert.deepEqual(classifyCommand('npm test -- --grep "returns \\"ok\\""').kinds, ["tests"]);
  assert.deepEqual(classifyCommand("npm test -- --grep 'a\\\nb'").kinds, ["tests"]);
});

test("fractional GNU timeout durations (Codex review of #552)", () => {
  for (const d of [".5", "1.", "1.5", "2s", "1.5m", "1e1", "2.5E-1s"]) {
    assert.deepEqual(classifyCommand(`timeout ${d} npm test`).kinds, ["tests"], d);
    assert.deepEqual(classifyCommand(`gtimeout ${d} npm test`).kinds, ["tests"], d);
  }
  for (const d of [".", "1e", "e1"]) assert.deepEqual(classifyCommand(`timeout ${d} npm test`).kinds, [], d);
});

test("the standalone CLI runs when invoked through a symlinked path (Codex review of #552)", () => {
  const dir = mkdtempSync(join(tmpdir(), "telemetry-cli-"));
  try {
    const transcript = join(dir, "events.ndjson");
    writeFileSync(transcript, [turn, start("1", "bash", "npm test"), end("1", "bash", true)].join("\n"));
    const link = join(dir, "cli.ts");
    symlinkSync(join(process.cwd(), "scripts", "pi-verification-telemetry.ts"), link);
    const r = spawnSync(process.execPath, ["--import", "tsx", link, transcript], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).testRuns, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("assignment stripping is linear on adversarial input (Codex review of #552)", () => {
  const evil = "A=" + "b=".repeat(5000) + ">x true";
  const t0 = Date.now();
  assert.equal(classifyCommand(evil).mutates, true);
  assert.ok(Date.now() - t0 < 1000, `took ${Date.now() - t0} ms`);
});

test("round-4 cases: lookups, failing wrapper scripts, redirects, assignments, env -S (Codex review of #552)", () => {
  // A lookup is neither a check nor an edit.
  assert.equal(classifyCommand("command -v patch").mutates, false);
  // A wrapper script that edits and then fails still edited.
  const s = run(turn, start("1", "bash", "npm test"), end("1", "bash", true),
    start("2", "bash", "npx -c 'cp fixed.ts src/a.ts && npm test'"), end("2", "bash", false));
  assert.equal(s.testsAfterLastEdit, false);
  // A single redirected checker inside npx -c is still that check.
  assert.deepEqual(classifyCommand("npx -c 'npm test > log'").kinds, ["tests"]);
  assert.deepEqual(classifyCommand("npx -c 'tsc --noEmit 2>log'").kinds, ["typecheck"]);
  // Assignments only where a shell or env reads them.
  assert.deepEqual(classifyCommand("nice -n 5 CI=1 npm test").kinds, []);
  assert.deepEqual(classifyCommand("CI=1 npm test").kinds, ["tests"]);
  assert.deepEqual(classifyCommand("env CI=1 npm test").kinds, ["tests"]);
  // A query's outer redirect still writes; a non-check program's redirect is an edit.
  assert.equal(classifyCommand("env -S 'printf %s' --help > src/message.ts").mutates, true);
  assert.equal(classifyCommand("env -S 'node -p' 42 > src/version.ts").mutates, true);
  assert.deepEqual(classifyCommand("env -S 'node -p' 42 > src/version.ts").kinds, []);
  // env -S expands ${NAME}: no credit for an unknown argument.
  assert.deepEqual(classifyCommand("MODE=--help env -S 'node --test ${MODE}'").kinds, []);
  // Configuration queries and --test-prefixed options are no checks.
  assert.deepEqual(classifyCommand("env -S 'tsc' --showConfig").kinds, []);
  assert.deepEqual(classifyCommand("tsc --init").kinds, []);
  assert.deepEqual(classifyCommand("env -S 'node --test-reporter=spec' -e '0'").kinds, []);
  assert.deepEqual(classifyCommand("node --test --test-reporter=spec").kinds, ["tests"]);
});
