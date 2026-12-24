# Gate D — agentic-coding task battery

Deterministic, model-free-graded coding tasks for the OSS-harness × local-model evaluation
(see `docs/gate-de-evaluation-plan.md`). Each task is a tiny self-contained repo with a
**stub** that fails a committed **oracle**; a harness arm (pi / aider / opencode driving a
box model) must edit the source until the oracle passes. **No model is in the grading path.**

## Layout

```
gate-d/
  check.sh                 # the verifier — gates G1..G5 (run from a graded work dir)
  run.sh                   # arm runner: copy seed → invoke arm → check → append JSONL (NEEDS THE BOX)
  verify-fixtures.sh       # build-time self-test: every fixture seed=RED, reference solution=GREEN
  aider-model-settings.yml # aider per-model knobs (diff format + 1800s timeout for slow MoE)
  aider-model-metadata.json# aider context/cost metadata for the box models
  tasks/<id>/
    meta.json              # difficulty, edit[]/read[] scope, oracleFiles[], oracleCmd, structural, budgets
    INSTRUCTION.md         # the prompt handed to the harness
    repo/                  # the pristine seed (stub src + RED oracle + tsconfig)
    solution/              # reference solution — used ONLY to self-verify the oracle (never shown to a harness)
```

### check.sh gates (all must pass = task complete)
- **G1** oracle files byte-identical to the seed (anti-cheat — the harness must not edit the oracle)
- **G2** at least one declared `edit` target changed vs the seed (real work happened)
- **G3** `tsc --noEmit` clean (the tsGate)
- **G4** the oracle script exits 0 (the assertions hold)
- **G5** the task-specific structural assertion (e.g. task 03: `index.ts` imports `distance` from `./geo`)

## Verify the battery (no box, no model)

```bash
bash gate-d/verify-fixtures.sh
# ✓ each task: seed RED, reference solution GREEN  → grading is sound
```
Work dirs live under `$TMPDIR/gate-d-work/` — deliberately **outside** this checkout (#172: a
work dir merely nested inside the repo let the `pi` arm's path resolution escape to the outer
git root and overwrite a committed fixture in place). A `node_modules` symlink back to the repo
keeps tsc/tsx resolving normally from there.

## The sandbox (INFER-526)

Everything here runs as the operator's own OS user. A private `HOME` and a scrubbed environment do not
stop an arm's shell, or graded code that slips past the static gates, from opening a credential file by
absolute path. `run.sh`, `sweep.sh` and `scripts/gate-d-code-loop.py` therefore start every arm and
every grading command through `sandbox.py`. It is on by default and fails closed: a self-test plants a
credential first, and no usable sandbox means no run (exit 3) and no row.

| | sees | network |
|---|---|---|
| arm | its work dir (read-write), a private `HOME`, the toolchain, `node_modules`, and the aider/prompt files it is passed | its gateway only, through a relay outside the sandbox |
| grading (`check.sh`, `at-stop.sh`) | the work dir, a private `HOME`, the toolchain, the verifier's own files, this one task | none |

Neither sees the home directory, the checkout, other tasks or, for an arm, its own task's `solution/`
and `oracle/`. An arm's environment is an allowlist: the key given as `GW_KEY` and no other credential.

- **Linux:** needs `bubblewrap` and a host policy that lets it create a user namespace. Ubuntu 26.04
  works as shipped; stock Ubuntu 24.04 does not, because its AppArmor policy has no `bwrap` profile, and
  the runners refuse to start there. **macOS:** the built-in `sandbox-exec`, deny by default. File names outside the
  allowlist stay visible there, contents do not, and the keychain service is unreachable.
- **Harness configuration.** `pi` gets the selected provider from `models.json` (not `auth.json`, other
  providers, extensions, skills or a global `AGENTS.md`) and the behaviour settings listed in
  `PI_SETTINGS`; `opencode` gets `provider.homebox`; `qwen-code` gets `selectedType: openai`. The base
  URL is rewritten to the relay, which forwards to that one origin. The key is always `GW_KEY`: a literal
  `apiKey` or any `headers` in the operator's file is another credential and is not copied. If account-wide instructions
  shaped an earlier `pi` baseline, a sandboxed run lacks them.
- **Rows** gain `sandbox`: `bwrap`, `sandbox-exec`, or `none`. Older rows have no field.
- Before any run the harness is started once in its sandbox (`--version`), so an installation the sandbox
  hides is a refusal (exit 3), not a model failure. `GATE_D_SANDBOX_RO=/path/a:/path/b` exposes extra
  read-only paths for it.
- Linux ends every process with the sandbox. macOS has no such namespace, so grading there uses a fresh
  copy of the work dir that a process left behind by the arm cannot write to.
- `GATE_D_SANDBOX=off` runs as before, with a warning, and records `none`.

Why this and not the alternatives: a dedicated OS user needs root and a second toolchain install on every
host; a container needs a daemon the Mac does not run and an image that drifts from the host's
toolchain; the `code_loop` cage is Linux-only and tied to the gateway service. Limits: graded code still
shares a process with the hidden oracle, so the static gates stay; there is no memory or process cap;
and the sandbox does not by itself lift the refusal to run sealed tasks locally (see `CORPUS.md`).

## Run an arm (NEEDS THE BOX)

Prereqs: a real gateway key (`bin/invite`), and the harness pointed at the box —
- **pi:** add the `inference-gille` provider to `~/.pi/agent/models.json` (see the plan doc)
- **aider:** uses `OPENAI_API_BASE`/`OPENAI_API_KEY` + the YAML/JSON config here
- **opencode:** add the `homebox` provider to `opencode.json` (see the plan doc)
- **qwen-code:** `npm i -g @qwen-code/qwen-code` (validated on 0.21.15). The arm passes
  `OPENAI_BASE_URL`/`OPENAI_API_KEY`/`OPENAI_MODEL` plus `-m`, `--yolo` and `--max-tool-calls`;
  it also needs `security.auth.selectedType: "openai"` in `~/.qwen/settings.json` or it aborts
  with "Operation cancelled". `qwen` has no `--dir`, so the arm `cd`s into the work dir like pi.

```bash
export GW=https://inference.example.com/v1 GW_KEY=<real-key> MODEL=qwen3-coder-next-80b CAP_S=600
bash gate-d/run.sh pi all          # arm A7
bash gate-d/run.sh aider 03-impl-fn-across-2-files
bash gate-d/run.sh opencode all    # arm A5
bash gate-d/run.sh qwen-code all   # arm A9
# `all` means pinned r1 (01–10). This conspicuous opt-in consumes the fresh r2 holdouts:
GATE_D_INCLUDE_HOLDOUT=1 bash gate-d/run.sh pi all
# → rows include corpusRevision, taskRevision, and holdout
# Sweep console output is tee'd here by default; override for an isolated experiment log:
GATE_D_LOG=/tmp/gate-d-r2.log GATE_D_INCLUDE_HOLDOUT=1 bash gate-d/sweep.sh
# External corpus (gate-d-r3 from code-battle, outside this checkout; see CORPUS.md):
GATE_D_TASKS_ROOT=/path/to/r3-validation bash gate-d/sweep.sh
```

**pi system-prompt variants.** `GATE_D_PI_APPEND_SYSTEM=<file>` passes a file committed at HEAD in
`gate-d/prompts/` to pi with `--append-system-prompt`, for example
`GATE_D_PI_APPEND_SYSTEM=verify-before-done.md bash gate-d/run.sh pi all`. Every row records
`promptVariant` (`none` when unset) and `promptSha256`, so variant runs are never pooled with
baseline runs; `sweep.sh` resumes and summarizes per variant and digest, and counts legacy rows
without those fields as the baseline. The variable must be a bare file name of a regular file
committed at HEAD whose working-tree copy is unchanged. The blob is resolved once from HEAD and
copied into a private runner-owned file that pi reads by absolute path (pi treats the flag's value
as text or as an existing file name, so a path is the only unambiguous form). The digest covers
exactly that file's bytes, which must be non-empty, valid UTF-8 and free of a byte-order mark,
and the file is re-verified after every arm run. The snapshot lives under the absolute physical
temp directory and is removed on exit. Runner Git calls ignore inherited `GIT_*` selectors, global
and system config, init templates, system and per-user attributes and excludes, and hooks. The runner aborts before
the arm if the seed commit fails or differs from the committed task tree (paths, modes and blobs;
in a plain deployment, the file list), and aborts if the checkout has a `.git` entry, including a
dangling symlink, that Git cannot read or whose status it cannot report (such as a shared checkout
that relied on a global `safe.directory`). The work root is compared with the checkout by
directory identity (`path-inside.py`), so a case alias on a case-insensitive volume is refused too. The variable is rejected on other arms, and a sweep fails closed if
the committed prompt changes while it runs or if any run exits non-zero. The snapshot is protected
from other users but not from a process running as the same OS user between the post-run checks;
run sweeps from a dedicated account if that matters. A variant run on tasks that earlier runs
already scored is a diagnostic A/B, not a fresh holdout result.

## Status

**All 14 tasks built + verified** — `verify-fixtures.sh` is **79/79** (14 tasks seed-RED → reference-GREEN, + 65 anti-cheat regressions), plus pinned-commit/tree, revision-enumeration, and work-dir-isolation checks. The append-only corpus history and holdout-consumption rules are in [`CORPUS.md`](./CORPUS.md):

The AST gates resolve lexical binding identities rather than trusting matching names. Their
execution counts are guaranteed lower bounds: unknown branches, possibly empty iterables, dead
closures, and skipped runners cannot manufacture credit. Imported-result and validation
provenance also fails closed through unknown calls and transforms, while explicitly modelled
value-preserving transforms, containers, and imported-function dispatch remain accepted. The CSV
contract is evaluated on the real selected flag path, not an unrelated existential return; static
container selection and mutated property stores likewise preserve only the value actually returned
or validated.

| # | task | diff | what it exercises |
|---|---|---|---|
| 01 | make-failing-test-pass | E | implement a stub to pass an oracle |
| 02 | fix-bug-test-catches | E | fix a bug (radix/throw guards) |
| 03 | impl-fn-across-2-files | M | cross-file: `index.ts` must import `distance` from `./geo` |
| 04 | add-cli-flag | M | `--json` flag end-to-end (cli.ts + format.ts) |
| 05 | tdd-write-test-then-impl | M | write tests **then** impl; graded by a HIDDEN oracle |
| 06 | fix-off-by-one | E | off-by-one in a paginator |
| 07 | refactor-extract-fn | M | extract a `subtotal` helper; behaviour preserved (structural-RED, not oracle-RED) |
| 08 | add-validation-guard | M | add throw-guards before mutation |
| 09 | rename-across-files | H | rename a symbol across 4 files (no `widget` left, `gadget` present) |
| 10 | fix-shared-util-regression | H | fix a shared util; 2 sibling oracles must stay green |
| 11 | node-path-containment | M | path containment + invalid cache-key rejection (hidden oracle) |
| 12 | add-csv-cli-format | M | cross-file CLI formatter export/import integration |
| 13 | type-safe-slug-tests | M | test-file type correctness + implementation behaviour (hidden oracle) |
| 14 | shared-handle-validation | H | multi-file validation/shared utility with protected callers + hidden oracle |

Two `meta.json` knobs beyond the basics: `hiddenOracle` (05, 11, 13, 14 — staged at grade time so
the model cannot edit or inspect the protected oracle) and `seedOracleRed: false` (07 — the seed is
RED via the *structural* gate, its oracle is green).

### Executed 2026-06-24 — `qwen3-coder-next-80b`, ×1 seed (see `docs/gate-d-execution-findings-2026-06-24.md`)

**pi (A7) 10/10 · aider-`diff` (A1) 6/10 → Gate D PASSES on the pi arm.** All runs 5–93 s, no
timeouts. aider's 4 misses are genuine capability errors (wrong-fix/typecheck/partial-rename), not
edit-format failures; pi's read→edit→run loop solved all four. Two operational lessons baked into
the harness: `run.sh` now git-inits each work dir (else arms escape to the parent repo and corrupt
the **seed**), and **never kill a run mid-stream** — abrupt disconnects degenerate the box's 80b
into `?????` (use `sweep.sh`, which resets the model after any `arm-error`).

## Sweep all arms (resumable, corruption-safe)

`run.sh` runs one (arm, task); `sweep.sh` runs the matrix — resumable (skips done
arm/model/task triples) and safe (sequential; resets the 80b after any timeout/kill):

```bash
export GW=https://inference.example.com/v1 GW_KEY=<real-key> MODEL=qwen3-coder-next-80b
ARMS="aider pi" SEEDS=1 CAP_S=360 bash gate-d/sweep.sh   # → data/gate-d-results.jsonl + data/gate-d-sweep.log
```

Both runners default to `gate-d-r1`. Set `GATE_D_INCLUDE_HOLDOUT=1` only for a declared r2 run.
Resume counts and summaries are scoped by `corpusRevision`, so historical r1 evidence cannot enter
an r2 scoreboard.

Use `GATE_D_OUT` for clean head-to-head model comparisons so historical rows do not suppress a
different model's runs:

```bash
GATE_D_OUT="$PWD/data/gate-d-ornith-20260707.jsonl" MODEL=ornith SEEDS=3 ARMS=pi bash gate-d/sweep.sh
```

For the Pi arm, each JSONL result also records content-blind agent telemetry: turns, tool calls,
prompt tokens, completion/generated tokens, unparseable event lines, observed model-turn time, and
post-first-event assistant stream time. `modelTurnMs` runs from Pi's `turn_start` through the
assistant `message_end`, so it includes client/gateway/queue/prefill/decode latency but excludes
subsequent tool execution. `assistantStreamMs` begins only at Pi's first assistant event and must
not be called TTFT or total inference time. Either field remains `null` when its event pair is not
observable; `wallS` is never relabelled as model-only time. Raw Pi events, stderr, and tool/model
content stay inside the throwaway work directory and are deleted after the deterministic grader
unless `KEEP_WORK=1` is set for bounded diagnosis.

Every row also carries the verification-behaviour fields ported from code-battle's gate-d-r3
observer (INFER-521): `verificationClass`, `typecheckRuns`, `testRuns`, `typecheckAfterLastEdit`,
`testsAfterLastEdit`, `lastTypecheckOutcome`, `lastTestOutcome`, `stoppedWithFailingCheck`,
`ambiguousCheckOutcomes`, `firstEditTurn`, `lastEditTurn` and `edits`. They come from the same pi
NDJSON stream, hold counters, enums and turn indices only, and are `null` for arms without a
collector. They classify commands heuristically, so they are the explanatory metric, not the
primary one (see the external-corpus section below).

## External corpus (`GATE_D_TASKS_ROOT`, INFER-521)

A fresh sealed corpus cannot live in this public repository. `GATE_D_TASKS_ROOT=<dir>` makes
`run.sh` and `sweep.sh` (and `scripts/gate-d-code-loop.py --tasks-root`) take their tasks from
`<dir>`: one directory per task in Gate D format plus the generator's `corpus-manifest.json`, as
code-battle's `gate-d-r3/generate.py --out <dir>` writes it.

```bash
python3 ~/src/code-battle/gate-d-r3/generate.py --split validation --out /tmp/r3-validation
GATE_D_TASKS_ROOT=/tmp/r3-validation GATE_D_OUT="$PWD/data/gate-d-r3-validation.jsonl" \
  ARMS=pi SEEDS=1 bash gate-d/sweep.sh
```

The contract (digest guard, sealing, row identity, gate R3-io, hardened grading, at-stop fields,
pi verification telemetry and the vendored copies of the corpus scripts) is in
[`CORPUS.md`](CORPUS.md#external-corpora-gate-d-r3-infer-521).
