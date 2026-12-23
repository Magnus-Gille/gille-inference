# Gate D corpus revisions

Gate D fixtures are deterministic, model-free graded, and append-only once used for evidence.

| revision | tasks | authored | purpose |
|---|---:|---|---|
| `gate-d-r1` | 01–10 | 2026-06-24 | Original harness comparison battery. |
| `gate-d-r2` | 01–14 | 2026-07-14 | Adds four fresh, model-unseen prompt-learning holdouts (#250). |

The `gate-d-r1` task tree is pinned by Git tree object
`5ab301a9cfd63debf37d9edd1823514f692dc872`. Tasks 01–10 must remain byte-identical so the
June evidence stays reproducible. `verify-fixtures.sh` checks the pinned commit/tree and refuses
any tracked or untracked drift below those ten task directories.

The reachable commit anchor is the public-history root
`9fbfddf6f1b6a46e4a39ad5f6df4ecfa4d5bf606`. It replaces the original private-history anchor
`d2d2541dd01519ddf50a9bbba8903d02fcea5284`, which was intentionally omitted during the public
history cutover. Both anchors resolve tasks 01–10 to the same content-addressed tree above; the
tree hash remains the immutable corpus identity, while the public commit makes strict verification
possible in a clean public clone.

Revision 2 only appends tasks 11–14:

- Cache-path containment and invalid-key rejection.
- Cross-file CLI formatter export/import integration.
- Test-file type correctness plus implementation behavior.
- Shared multi-file validation with a hidden oracle and protected callers.

## Holdout consumption contract

The machine-readable contract is [`corpus.json`](./corpus.json). Routine `run.sh all`, `sweep.sh`,
and `scripts/gate-d-code-loop.py` enumerate only `gate-d-r1`; they never glob `tasks/*`. Selecting
`gate-d-r2` requires the conspicuous `GATE_D_INCLUDE_HOLDOUT=1` environment opt-in, or
`--include-holdout` for the Python code-loop runner. An explicit task 11–14 selection is also
refused without that opt-in.

Every result row records `corpusRevision`, `taskRevision`, and `holdout`. Resume counts and
scoreboards filter by the active corpus revision; legacy rows without a revision are interpreted
as `gate-d-r1`, never as r2. The code-loop acceptance contracts are fixed at >=9/10 for r1 and
>=13/14 for the explicitly selected r2 corpus.

All revision-2 seeds and solutions are committed before Hugin selects experiment holdouts. Hugin
owns later matched execution and promotion; authoring and model-free fixture verification do not
run a model or judge.

## External corpora (`gate-d-r3`, INFER-521)

`gate-d-r3` is not in this repository and never will be: a sealed holdout in a public repository
is not sealed. code-battle's `gate-d-r3` generator (CBATTLE-14) materializes it in exact Gate D task
format, plus a `corpus-manifest.json` that pins each task directory's content digest. The runners
read it from an external root:

```bash
export GATE_D_TASKS_ROOT=/path/outside/this/checkout/r3-validation
bash gate-d/run.sh --list-tasks                 # validation tasks from the manifest
bash gate-d/run.sh pi all                       # or ARMS="pi" bash gate-d/sweep.sh
GATE_D_INCLUDE_HOLDOUT=1 bash gate-d/run.sh pi all   # sealed tasks only, for a declared final run
python3 scripts/gate-d-code-loop.py --tasks-root "$GATE_D_TASKS_ROOT" --list-tasks   # GATE_D_CL_REPO defaults to this checkout
```

Contract:

- **Location.** The root, after resolving symlinks, may neither lie inside this checkout nor
  contain it, and the work root may neither lie inside the task root nor contain it. Its path may
  not contain quotes, backslashes, `$`, backticks or control characters, because `check.sh` and
  `at-stop.sh` interpolate task paths into Python one-liners.
- **Integrity.** Each task directory's digest (sha256 over the component-wise sorted
  `relpath\0sha256(file)\n` entries, identical to the generator's `tree_digest`) must equal the
  manifest's `digest` before the arm, after the arm, and after grading. A mismatch, an added or
  removed file, or any symlink or special file aborts with exit 9 and no row. This replaces the
  `git status` guard, which cannot see outside the checkout; the committed-fixture guard still runs.
  `run.sh` pins the manifest's own sha256 when it starts (a sweep pins it once for every run), and
  every check parses only those bytes, so rewriting a task together with its manifest digest also
  aborts. The post-run checks must reproduce the pre-run identity exactly. Empty directories and file
  modes are outside the digest, as in the generator. There is no automatic restore for an external
  root: regenerate it (`generate.py --check-manifest` shows drift).
- **Enumeration.** The root may hold only `corpus-manifest.json` and the listed task directories;
  anything else (for example a leftover sealed task) aborts with exit 9, since a local arm could read
  it. Listing the corpus digest-verifies every task once and takes each digest and holdout status
  from that one pass, so a tampered `meta.json` (for example a validation task
  re-flagged `holdout: true`) aborts with exit 9 instead of silently shrinking the corpus.
- **Sealing.** A task is sealed when its `meta.json` says `holdout: true` or the manifest's split is
  `sealed`. Sealed tasks need `GATE_D_INCLUDE_HOLDOUT=1` (code-loop: `--include-holdout`), are left
  out of `all` without it, and are refused by name. **Local arms cannot run sealed tasks yet:** an
  arm runs as the operator and could read the task root's `oracle/` and `solution/`, which no digest
  check can detect. Until an OS boundary exists (a separate user or container that sees only the
  seed), `run.sh` and `sweep.sh` refuse any task root that holds a sealed task, even with the opt-in
  and even when only validation tasks are selected (the arm could read the sealed tasks next to its
  own, so a mixed root is not safer than a sealed one);
  `GATE_D_ACCEPT_UNISOLATED_SEALED=1` overrides that only on an explicit owner decision. Such
  rows carry `sealedInRoot: true` (every external row has the field), and resume and summaries
  key on it, so they never pool with rows from a root that held no sealed task. The code-loop runner is not affected: its arm runs remotely
  and receives only the seed files.
- **Identity.** Rows take `corpusRevision`, `holdout`, `family`, `split` and `trap` from the
  digest-verified `meta.json`, and record the manifest digest as `taskRevision`. The external
  revision may not reuse a committed one (`gate-d-r1`, `gate-d-r2`). Resume and summaries key on
  revision, digest and effective holdout status, so a regenerated task never counts toward its
  predecessor and a validation row never counts toward a sealed run of the same bytes.
- **Verification fields.** External rows always carry `atStopTypecheck`, `atStopVisibleTests` and
  `detectableFailureAtStop` from `at-stop.sh` (run after the arm, before `check.sh` stages the hidden
  oracle), and the pi-transcript fields `verificationClass`, `typecheckRuns`, `testRuns`,
  `typecheckAfterLastEdit`, `testsAfterLastEdit`, `lastTypecheckOutcome`, `lastTestOutcome`,
  `stoppedWithFailingCheck`, `ambiguousCheckOutcomes`, `firstEditTurn`, `lastEditTurn`, `edits` and
  `uncertainEdits`.
  `null` means not measured for the at-stop fields (a failed, timed-out or off-schema script, which
  also prints a warning). For the transcript fields use `verificationSchema`: it names the classifier
  when the fields were measured and is `null` otherwise (non-pi arms), because some of those fields
  are legitimately `null` when measured (no check ran, no edit). A check that hits `AT_STOP_CAP_S`
  is unmeasured (`null`), not red. `AT_STOP_CAP_S` (default 120) bounds each of at-stop's two
  checks; the outer at-stop wall (`AT_STOP_WALL_S`, default 300, in the code-loop runner fixed at
  300) is raised to at least `2 × (AT_STOP_CAP_S + 5) + 60` seconds, because each check runs in its
  own `timeout` process group that the outer kill cannot reach (INFER-529). Both runners refuse a
  cap that is not a positive whole number. r1/r2 rows are unchanged.
- **Gate R3-io.** A row passes only if the repository's `io-gate.mjs` AND `check.sh` pass, as in the
  corpus's own Harbor verifier. `check.sh` runs the hidden oracle in the same process as the
  candidate's modules, so a module that can read files could read the oracle at import time and
  tailor its answers. The gate is static and runs no candidate code: changed modules may import only
  relative `.ts` modules (tests also `node:test`/`node:assert`) and may not name `process`,
  `globalThis`, `require`, `eval`, `Function` and the like. A violation records `exitClass: "R3-io"`
  (a model outcome); a gate that cannot run records `R3-io-error` (a runner failure, never scored as
  incapability: resume and summaries skip it, so a repaired sweep re-runs that seed). The gate runs
  first, before any candidate code executes, at-stop's visible tests included. `check.sh` then runs
  with `NODE_OPTIONS=--disallow-code-generation-from-strings` and `TSX_DISABLE_CACHE=1`, which
  closes `(() => {}).constructor("…")`, the one escape a static gate cannot see, and with the
  preload `gate-d/no-net.mjs` (`--import`), which deletes `fetch`, `WebSocket` and
  `EventSource` from the global object, since the network globals need no import or banned name.
  Why a preload and not `--no-experimental-fetch`: Node 24 rejects that flag as an invalid
  negation (fetch is stable there). Both runners probe the hardening at startup and refuse to run
  (exit 3) if code generation or a network global still works. The probe, at-stop
  and `check.sh` all run in one explicit environment (`PATH`, a throwaway `HOME`/`TMPDIR`, `LANG`,
  exactly these `NODE_OPTIONS`): an inherited `NODE_OPTIONS` could add a preload that undoes the
  hardening, and no runner credential reaches candidate code. `GATE_D_GRADE_CAP_S` must be a
  positive whole number, checked before any arm runs. The I/O gate
  accepts an import only when it resolves exactly to a file it scanned, so a case, Unicode or 8.3
  alias of the skipped `.git` is refused. As defence in depth the runner's `git-alias-check` also
  fails R3-io when any code file sits under the work dir's `.git` or candidate code names a `.git`
  path component in any case. `check.sh` is capped
  at `GATE_D_GRADE_CAP_S` (default 600 s; the process group is killed), and a hung oracle records
  `exitClass: "grade-timeout"`. Its log lives in the runner's work root, not in the work dir, where
  the arm could have planted a FIFO. Why not run the
  gate for r1/r2 too: their recorded results were graded without it, and adding it there would
  change what an r1 pass means. Code-loop rows record it as `io_gate` (`pass`, `R3-io`,
  `R3-io-error`).
- **Scope.** For external tasks the runner's own scope check decides `G0-files`, and `check.sh` is
  not run on a violation: `check.sh` reads a newline-delimited file list and can miss paths this
  check rejects. A scope check or grader that cannot run records `grade-error`, a runner failure
  that resume and summaries skip, like `R3-io-error`.
- **Special files.** A FIFO, socket or device in the work dir is never read: the scope check runs
  first, and the run fails `G0-files` without R3-io, at-stop or `check.sh` (a read could block
  outside every timeout), and the pi
  telemetry recorder runs from the checkout rather than the work dir.
- **Executing candidate code.** at-stop runs only after R3-io passes and after a non-executing scope
  check (the same write allowlist as `check.sh`'s G0-files gate) passes, so a workspace grading will
  reject, such as a rewritten `package.json` test script, is never executed for it. It then runs on
  a throwaway copy of the work dir, without its `.git` (which R3-io and the scope check never scan),
  with a minimal environment (`PATH`, a throwaway `HOME`/`TMPDIR`, no inherited tokens), so neither
  metric can change pass/fail. at-stop.sh calls the toolchain's own `tsc` and `tsx --test
  test/*.test.ts` (never the workspace's npm scripts or binaries), and the runner names that
  toolchain explicitly (`AT_STOP_TOOLCHAIN`) instead of trusting the work dir's link. It runs with
  the same node hardening as `check.sh`. Together with R3-io, candidate modules that execute can
  import only workspace modules (and `node:test`/`node:assert` in tests), cannot name `process`,
  `require` or the global object, and cannot compile strings, so they have no handle on files,
  processes or the network. Why not a real sandbox (a separate user or container that cannot see the
  corpus, as the corpus's Harbor verifier uses): the operator hosts this runs on have no such
  facility today, and `check.sh` itself already runs the oracle in-process under the same boundary.
  Residual risk, unchanged from `check.sh`'s own oracle run: candidate code still runs as the
  operator's OS user, so any gap in the static gate would have the operator's access. Only a real
  sandbox removes that reliance on the gate.
- **Code-loop runner.** `scripts/gate-d-code-loop.py --tasks-root` applies the same enumeration,
  sealing, digest and identity rules (manifest read once, held in memory) and records the at-stop
  fields, but no transcript fields. It grades inside the checkout as before, since its arm runs
  remotely; it now links `node_modules` into the grading dir, which `check.sh`'s G0-toolchain gate
  requires. A refused start still writes a row, so the task is re-verified before that row is
  written, as after a normal run.

### Verifier source and external consumers

This repository owns `gate-d/check.sh` and its helpers, `gate-d/io-gate.mjs`,
`gate-d/no-net.mjs`, `gate-d/at-stop.sh`, and `scripts/pi-verification-telemetry.ts`.
The runners load their tools from this checkout. The external corpus manifest pins task directories.
The io-gate uses the TypeScript installation adjacent to the trusted verifier, as do the
`check.sh` helpers. Preserve that layout when assembling a verifier bundle.

External consumers pin a full commit and package verifier files from that commit with the
toolchain versions in its lockfile. Keep private task corpora and study analysis in their owning
repository. Historical imports came from Code Battle (CBATTLE-14, INFER-521).

The telemetry parser is also a standalone CLI for a local pi transcript:

```sh
./node_modules/.bin/tsx scripts/pi-verification-telemetry.ts path/to/pi.ndjson
```

Its summary keeps the `gate-d-r3/verification-telemetry@1` fields and uses one token-based command
classifier for both the runner and the CLI.

A check is credited only when it certainly ran; an edit is recorded whenever one may have happened.
A mutation after `||` or inside a failed `&&` chain therefore counts unless the exit status rules it
out, and running a script (`node codemod.js`, `./fix.sh`, `npm run format`, `make`) counts as an edit
because the script's effect is not visible. The cost is that trying out the program by hand after a
green test reads as "checked before the last edit". `uncertainEdits` counts the bash edits recorded
only on that basis, so an analysis can separate them: rows with `uncertainEdits` of 0 are unaffected.
Rows from before this rule (INFER-550, December 2026) have no `uncertainEdits` field; do not compare
their `edits` or `verificationClass` with later rows without re-running the CLI on the transcripts.

Known limits: a bare program the classifier does not know (`codegen`) counts as an edit only when its
arguments name a mutating program or a write flag, and a script in the background is ordered as if it
finished with its command.
