# Roadmap

**Last updated:** 2026-12-27

**Architecture:** [`architecture.md`](./architecture.md)

**Execution detail:** the owner's Plane `INFER` tickets (referenced by key; a migrated
GitHub issue `#N` is `INFER-N`) and repository pull requests. Private operator handoffs are not
tracked in this repository.

## Direction

The project has moved from evaluating a possible hardware purchase to operating and improving the
inference/evidence subsystem beneath Grimnir.

The objective is not to make every call local. It is to move bounded work onto owned compute when
privacy policy permits and capability evidence says quality will hold, while keeping the strongest
available model in the human-facing Conductor seat.

## Phases

| Phase | Outcome | State |
|---|---|---|
| 1. Model and hardware evaluation | Screen local candidates and decide whether to acquire hardware | **Complete** |
| 2. Production M5 serving | Authenticated gateway, llama-swap, admission, quotas, metrics, resilience | **Complete/deployed** |
| 3. Capability routing | Task taxonomy, verifiers, ledger, routing table, safe regression handling | **Complete/deployed** for eligible lanes |
| 4. Hybrid migration gates | Decide frontier versus local Conductor, local leaves, harness, serving | **Complete**: hybrid GO, local Conductor NO-GO |
| 5. Learning from real work | Owner-only harvest, shadow policy, cost traces, trustworthy promotion | **In progress/shadow** |
| 6. Durable fleet delegation | Hugin task lifecycle, node/provider routing, bounded agentic leaves | **Deployed; trial outcome/gap handed off, no trial reopened** |
| 7. Trust-aware resilience | End-to-end sensitivity and tested local/controlled/general-external fallback | **Partial** |
| 8. Evidence-maintained capability substrate | Manual model evaluation, guarded roster decisions, regression detection, actionable observability | **Partial/deployed** |

Hugin's expired validation window and pre-registered keep/reduce/remove thresholds are in
[`hugin-role-validation.md`](./hugin-role-validation.md).

## Near-term proof obligations

### Ordered delivery milestones

Execute M1 → M2 → M3 for the bounded routing path. M4 and M5 are independent workstreams with
the sequencing stated below. Each milestone has a finite acceptance boundary; a merged PR is
source evidence, not deployment or demonstrated organic usefulness. Individual implementation
leaves use separate worktrees, regression tests, independent review, and a PR before merge.
The Conductor owns integration, quality, and any separately authorized operational action.
Current issue bodies and acceptance evidence win over historical issue titles.

| Milestone | Finished outcome | State |
|---|---|---|
| **M1 — Paired quality-protected release** | The schema-grounding gateway and matching client are released together, verified, and recoverable | **Complete (2026-09-06):** client 1.3.6 / gateway v9 paired acceptance passed; [sanitized release receipt](https://github.com/Magnus-Gille/gille-inference/issues/285#issuecomment-5561882175). Readiness INFER-284 resolved by [#290](https://github.com/Magnus-Gille/gille-inference/pull/290) |
| **M2 — Auditable usefulness and provenance** | Exact model/task feedback, organic-use evidence, cost provenance with unknowns preserved, and a served-model provenance snapshot state what is proven, failed, or unknown | **Evidence/report acceptance complete; milestone release pending:** INFER-243 (feedback join) and INFER-245 (historical [UNKNOWABLE/HOLD report](m2-adoption-review.md)) are done. INFER-293 is done after a fresh but incomplete operator snapshot ([comment 5600506798](https://github.com/Magnus-Gille/gille-inference/issues/293#issuecomment-5600506798)); implementation [PR #294](https://github.com/Magnus-Gille/gille-inference/pull/294) and process-view documentation [PR #302](https://github.com/Magnus-Gille/gille-inference/pull/302) provide traceability, loaded-model binding remains unproven and unknowns are preserved. INFER-512 (the November roadmap refresh) is done. INFER-82 (cost calibration) was closed without calibration on 2026-12-27 because no energy meter is connected; reopen it if one is. No M2 ticket is open, so no ticket tracks the pending milestone release receipt. Fresh prospective organic evidence belongs to M3 INFER-85 |
| **M3 — First bounded routing canary** | One narrow lane completes a predeclared canary and receives an evidence-backed keep/revert decision | **Decision unchanged (HOLD) since September; no lane qualified.** Completed: qualification report INFER-286 (HOLD), first-canary v2 evaluator contract INFER-304 and candidate-bound evidence export INFER-306. Parent INFER-85 remains open and keeps the goal. INFER-308 (prospective organic evidence), INFER-287 (canary/rollback integration) and INFER-288 (live canary and keep/revert) were closed on 2026-12-27 as parked, not completed; reopen or recreate them when evidence collection resumes. Quality exclusion INFER-237 stays open; INFER-25 is done and INFER-228 was closed without a fix; code review stays excluded from automatic promotion. Other lanes remain shadow |
| **M4 — Reliable cross-platform agent access** | Supported M5 agent setup and recovery are repeatable on macOS; Windows support is parked | **Independent workstream, in progress:** guided provisioning INFER-184, on-box agent access INFER-450, client rollout INFER-498, connector/outage diagnostics INFER-242 and remote build/test INFER-347 are done. Windows support INFER-266 was closed as parked on 2026-12-27. Open: agent-swarm model residency INFER-644; ordered project-access tickets are in the supporting backlog below |
| **M5 — Controlled runtime and model upgrades** | Runtime-update evaluation and hand-picked model promotion have controlled, recoverable paths | **Independent tooling/evaluation:** transactional roster promotion INFER-217, the upgrade assessment INFER-280 and exclusive maintenance INFER-196 are done. Protected roster observer INFER-113 was closed as superseded by the guided roster procedure. Open: readiness outcomes INFER-250 and the weekly serving-speed watch INFER-653. Measured performance experiments follow the M2 baseline |
| **M6 — Memory safety and admission** | Host memory is admitted, contained and diagnosable so one model start cannot take down the host | **Partial; enforcement not yet on:** after the 2026-10-01 host OOM, whole-host memory admission runs in shadow mode ([#351](https://github.com/Magnus-Gille/gille-inference/pull/351)), the model runtime is the preferred OOM victim ([#366](https://github.com/Magnus-Gille/gille-inference/pull/366)) and cumulative OOM evidence is in protected diagnostics ([#398](https://github.com/Magnus-Gille/gille-inference/pull/398)). INFER-350, INFER-354 and INFER-355 are done. Open: INFER-352 (calibrate admission, validate enforce) with INFER-690 (decide the model budgets), INFER-345 (production model pins and budgets, now also covering the resident interactive model from INFER-342), INFER-604 (shared queue for heavy jobs) with INFER-691 (turn on its gateway protection), INFER-595 (no model servers outside supervised units), INFER-376 (resident versus serving diagnostics) and INFER-700 (time-limited model hold). INFER-409 (activity-aware install admission) was closed on 2026-12-27; its rules are built and tested but not in use on the host. Admission for non-chat model starts landed earlier in INFER-353 |
| **M7 — Credential lifecycle and authority** | Gateway credentials are least-scope, expiring and rotatable, and private-review authority is explicit | **Partial:** INFER-152 (expire and least-scope legacy credentials), INFER-56 (dedicated key for a consolidation job), INFER-249 (scoped private-repo review authority) and INFER-511 (host-owner policy candidate) are done. Open: INFER-636 (rotate the gateway owner key), INFER-341 (hardware-presence for privileged keys) and INFER-513 (non-blocking hardening from the INFER-511 review; in progress) |
| **M8 — Guest serving contract correctness** | Guest-facing serving behaves as documented: stable model identity, accurate errors and limits, visible capture behavior | **Partial; builds on the guest-serving fixes INFER-500, INFER-501, INFER-502, INFER-503, INFER-504, INFER-505, INFER-506, INFER-507, INFER-509 (batch limits, context overflow including Clef, billing, credit headroom and replenishment, retryable failures, usable-context publication, 255 choice options; closed by 2026-11-06).** INFER-510 (post-deploy overflow probe), INFER-343 (canonical model identity and aliases), INFER-344 (effective content-capture behavior), INFER-477 (runbook re-pin step) and INFER-326 (re-run identity friction) are done. INFER-18 (owner priority through contention) was closed as largely covered: an end-to-end test with a saturated upstream and a starvation bound for guests were not done, and remaining installation is in INFER-640 and INFER-700. Open: INFER-63 (durable admit-then-queue contract; in progress) and INFER-125 (effective context certification) |
| **M9 — Loom as an M5 engine** | A decision per model on whether Loom replaces the current engine, with quality compared before any switch | **In progress; the owner has approved preparing Loom as the standard for Qwen 4, not yet the deploy:** parent INFER-537. Open: that switch INFER-685, NemoChonk INFER-686, Glimmer 1.5 INFER-687, guaranteed JSON output INFER-692, INFER-693, INFER-694 and INFER-695, forced tool calls INFER-701, and restarting the evaluation queue afterwards INFER-689. The per-call timeout proposal INFER-688 is done |
| **M10 — M5 alerts and overview** | The owner is alerted to host problems and can see host state in one place | **In progress:** INFER-618 (alert delivery), then INFER-601 (alerts and host dashboard) |
| **R — Envelope-gated evaluations** | A pool, not an ordered milestone: model, runtime and harness experiments run only under a separately approved evaluation envelope | **Open pool:** INFER-346, INFER-421, INFER-495, INFER-508 and INFER-610 (Swedish voice assistant; in progress). Cancelled: INFER-124, INFER-126, INFER-127, INFER-128, INFER-129, INFER-130, INFER-181, INFER-195, INFER-212, INFER-252, INFER-262, INFER-283, INFER-317, INFER-333. Each open evaluation needs a predeclared isolated A/B and a GO/HOLD report; none changes production |

**Current status (2026-12-27).** M2 evidence/report acceptance remains complete through the [historical adoption review](m2-adoption-review.md); the milestone release receipt is still pending, and report acceptance does not establish organic usefulness or qualify M3. M3 is unchanged: HOLD, no lane qualified, with the strict v1 evaluator cost-gated and the [first-canary v2 contract](m3-qualification.md) separating non-cost canary eligibility from full economic qualification without supplying missing production evidence. INFER-308, INFER-287 and INFER-288 are parked; when the work resumes under INFER-85, prospective candidate-bound observations still precede canary integration and the live canary. INFER-82 is closed without calibration because no plug-level meter/UPS measurement is connected; unknown costs remain unknown, with no savings or economic qualification claim and no product-TDP substitute. The conditional 2026-09-09 to 09-16 [INFER-245 window](https://github.com/Magnus-Gille/gille-inference/issues/245#issuecomment-5584785708) did not start because its genuine-task feedback precondition was unmet before the boundary; any replacement window must be declared prospectively. The owner-declined [Hugin #165](https://github.com/Magnus-Gille/hugin/issues/165) trial was not reopened; its outcome/gap was handed off in [INFER-245 comment 5584071494](https://github.com/Magnus-Gille/gille-inference/issues/245#issuecomment-5584071494).

**Since September.** Work shifted to guest serving and host safety: the SystemOne/guest serving fixes INFER-500, INFER-501, INFER-502, INFER-503, INFER-504, INFER-505, INFER-506, INFER-507, INFER-509 closed by 2026-11-06 (including the Clef overflow fix, where an over-context request returned an opaque 502 instead of `context_length_exceeded`), and modules M6-M8 were added to collect the memory, credential and serving-contract backlog that had no milestone. In December, access for other projects joined M4, and new modules M9 and M10 collect the Loom engine work and the host alerts. These are source and ticket closures, not evidence of routing quality.

**Cycles.** Sprints 1 to 3 (2026-11-09 to 12-18) are completed. Sprint 4 (2026-12-21 to 2027-01-15, current) puts other projects into operation on the M5; open: INFER-564, INFER-574, INFER-578. Sprint 5 (2027-01-19 to 01-30, upcoming) covers observability and memory quality; open: INFER-352. Cycle membership is a scheduling aid and does not change a ticket's acceptance boundary.

#### M1 activities and acceptance — historical contract (completed 2026-09-06)

**Accepted outcome (2026-09-06):** the
[published receipt](https://github.com/Magnus-Gille/gille-inference/issues/285#issuecomment-5561882175)
records reviewed source/package gates, the explicitly approved paired installation, canonical
deployment verification, and both strict synthetic compatibility controls. The positive control
returned the exact allowed diff after compile and nonzero-test schema success. The negative
control compiled, failed the intended schema assertion, and withheld its diff and summary.
Both jobs completed cleanup, and final health, version and source verification passed.

Known-good gateway/client rollback artifacts were verified before the switch. Rollback readiness
is artifact/baseline verification here, not a claim that rollback was newly exercised in this
successful attempt. Idle work/bridge checks preceded the switch; disk installation was not
treated as refreshing an already-running bridge. The pre-switch check found no active code-loop
units, so there was no in-flight v8 code-loop work to carry across the v9 switch; this is an
idle-window result, not evidence that mixed-version in-flight execution is supported. Exact
operational evidence stays private.

The numbered contract below is the historical M1 acceptance boundary completed on 2026-09-06,
not a current task list. Its imperative verbs describe the requirements for that completed
acceptance, not future instructions. The conditional rollback requirement was not triggered.
Source history
remains in [#277](https://github.com/Magnus-Gille/gille-inference/pull/277),
[#278](https://github.com/Magnus-Gille/gille-inference/pull/278),
[#282](https://github.com/Magnus-Gille/gille-inference/pull/282), and
[#290](https://github.com/Magnus-Gille/gille-inference/pull/290). The latter records Claude Fable 5.1
review, CI, focused tests, and the passing bounded-parallel full suite, with the initial timeout
failures and reruns disclosed. Those checks are regression evidence, not model evaluations.

1. Complete bounded readiness source work in
   INFER-284, then finish the reviewed
   version/package contract in #278. The explicit-write fixture in
   [#282](https://github.com/Magnus-Gille/gille-inference/pull/282) exists but does not substitute
   for paired acceptance. Verify exact client archive contents,
   package/CLI version parity, focused client/bridge/package tests, typechecks and CI. Retain the
   already-reviewed #277 behavioral regression evidence; do not call packaging tests model evals.
2. Complete paired acceptance in INFER-285;
   source readiness alone is not acceptance: all gates must meet the M1 boundary.
   Record an immutable paired release and verified previous
   client/gateway rollback artifacts.
   Check compatibility for long-lived MCP bridges and outstanding v8 code-loop work before the
   v9 switch. Do not assume a package install updates an already-running bridge.
3. Obtain just-in-time approval for the exact artifact, publication/install actions, release SHA,
   target, canonical deploy/verify commands and paired rollback. Coordinate an idle window with
   other sessions and preserve bandwidth headroom; do not interrupt their downloads or jobs.
4. Publish and verify the package bytes, install the accepted client, refresh affected clients
   with their owners, and deploy through the authoritative [runbook](../deploy/README.md).
5. Verify source identity, health, authenticated capability and client/gateway contract parity.
   Record an explicitly authorized bounded smoke for both a rejected schema-mismatched result
   and a valid result, or keep that live behavioral proof visibly outstanding. Such smoke is
   synthetic compatibility evidence, not organic model quality. On failure, restore the accepted
   previous gateway/client pair and verify it; a restored old pair is not M1 success.

**Done when:** review/CI/package gates pass, the paired install and production verification pass,
the compatibility smoke passes, and a sanitized release receipt links the evidence. Exact operator
paths, live state, credentials and deployment coordination stay in the private operations tracker
or local handoff. No roster, routing, model, host-profile or credential rotation is included.

**Expected benefit:** reject some wrong generated tests before acceptance, with clearer failure
diagnostics and less downstream rework. Extra verification can add latency; no claim of faster
tokens, reduced memory use or measured organic savings follows from shipping this milestone.

#### M2 activities and acceptance

INFER-82 was closed without calibration on
2026-12-27 and stays outside this M2 boundary. Reopen it only with suitable measured energy evidence and a declared
comparison; model specifications or product TDP are not substitutes for measured wall energy. Until
then, unknown costs remain unknown and do not support savings or economic qualification claims.

1. Reconcile existing
   INFER-243/INFER-245
   implementations and missing acceptance evidence before coding. The INFER-245 exporter is already
   shipped per its issue comment and
   [PR #256](https://github.com/Magnus-Gille/gille-inference/pull/256)/
   [PR #275](https://github.com/Magnus-Gille/gille-inference/pull/275);
   keep the already-shipped measurement-epoch repairs and do not rebuild the exporter. The exact
   feedback work is merged and reviewed green in [PR #292](https://github.com/Magnus-Gille/gille-inference/pull/292).
   Never invent historical attribution. INFER-243's fresh canonical read-only deployed verification is
   recorded in its sanitized [closure comment](https://github.com/Magnus-Gille/gille-inference/issues/243#issuecomment-5575645568).
2. Record acceptance evidence for INFER-243's owner-authorized opaque feedback handle bound to the
   exact model/task execution. Cover synchronous and durable asynchronous results,
   retry/restart idempotence, conflicting feedback rejection and access isolation. Keep
   usefulness separate from a deterministic verifier result; feedback alone must not change
   routing.
3. Add content-blind model × task × source × usefulness reporting, including absent feedback,
   eligibility/attempt denominators, policy epochs, retention and unknown attribution. Test
   joins, duplicate/conflicting submissions, missing rows and privacy boundaries with fixtures.
   Export only closed low-cardinality dimensions with an explicit unknown bucket, never raw labels.
4. Produce INFER-245's reproducible bounded read-only report and threshold decision from the shipped
   exporter, then publish the sanitized report.
   Preserve its predeclared target of at least 20 eligible organic opportunities and at least
   60% useful completions among attempts; separate organic work, synthetic probes and evaluation.
   This is the overdue 2026-08-28 review: freeze and record the historical trial bounds plus a
   separate current-policy snapshot cutoff before export. Produce the decision from that fixed
   bundle without waiting for additional samples; insufficient evidence means HOLD, not GO.
   Report pass/fail/unknowable rather than manufacturing enough favorable samples. A new
   collection window must be declared prospectively, not substituted for the overdue review.
   The current evidence gap is recorded in the [INFER-245 gap comment](https://github.com/Magnus-Gille/gille-inference/issues/245#issuecomment-5575664993).
5. Implement and verify INFER-293's
   versioned, sanitized, read-only operator JSON export for exactly one already-served model
   through an authorized operator workflow. Bind weights and any applicable projector to actual
   content checksums or verified immutable artifact identities tied to the serving instance;
   include runtime, tokenizer/chat-template, quantization, gateway, context/decoding and bounded
   hardware/resource evidence with observed, declared and unknown fields separated. Collection
   must be explicit and outside inference requests, with freshness and cache invalidation defined.
   Replacement/restart races or unavailable evidence must produce incomplete/stale output, never
   a false complete claim. Exclude private paths, raw launch commands, credentials and
   request/response content, and do not add a client-facing API in this release.
6. Record queue/busy rates, latency, operator rework, feedback coverage and cost provenance where
   available. Missing cost or memory measurements remain unknown, not zero or inferred savings.
   Do not make savings or economic qualification claims from unknown cost. Open tightly scoped
   follow-ups for gaps that prevent a decision.
7. Reconcile the Hugin trial that ended 2026-08-22 against its existing keep/reduce/remove
   contract. Link the owning repository's recorded decision, or record the exact evidence gap
   and route a bounded follow-up to that owner. Do not extend the trial silently, change Hugin
   here, or count direct M5 work and synthetic smoke as durable Hugin demand.

**Done when:** INFER-243's merged implementation has accepted review, test and any separately
authorized rollout evidence; INFER-245 has a reproducible report with explicit denominators,
missingness and a next decision; INFER-293 has its versioned export, evidence-integrity tests,
sanitized retention example/instructions and one operator-verified snapshot; and the Hugin
outcome/gap handoff is explicit. If the INFER-293 snapshot is pending, record implementation complete
but operational validation outstanding and leave M2 open. An honest, reproducible negative or
unknowable INFER-245 report satisfies that report's acceptance, but cannot qualify M3. Remaining M2
acceptance retains the INFER-243/INFER-245/INFER-293 and Hugin outcome requirements; INFER-82 is closed without calibration and outside M2.

**Expected benefit:** know which model/task pairs actually save work, instead of optimizing for
attempt counts, syntactically valid output or impressive benchmark scores.

#### M3 activities and acceptance

1. Select and qualify exactly one low-blast-radius, non-judgment-bearing task lane from current
   evidence under INFER-286.
   Predeclare the INFER-85 quality/sample, availability, latency and, where applicable, cost gates,
   observation window, trusted behavioral verifier, canary ceiling, watchdog and keep/revert rules
   before enabling it. The current strict evaluator remains cost-gated and its historical HOLD is
   unchanged. See the versioned first-canary evaluator contract in INFER-304.
2. A first canary may be qualified on quality, reliability and latency with cost explicitly
   unassessed only after explicit reviewed evaluator support as specified in INFER-304. Without that support, cost remains a
   gate. Where cost is assessed, separate verified displaced frontier work from shadow projections
   and report cost per accepted task, including retries and verification. Unknown cost is not zero,
   a savings claim or an economic qualification, and product TDP/specifications do not substitute
   for measured energy evidence. Keep privacy/destination eligibility ahead of cost optimization.
   This exception changes only cost assessment; identity/provenance, organic evidence, the trusted
   verifier, data/authority, resource ceilings, rollback and JIT authorization gates remain required.
   The INFER-293 provenance work is an M2 evidence-integrity obligation, not a blanket M3 blocker;
   only a selected lane's specific missing identity evidence can add a qualification dependency.
3. Resolve the selected lane's blocking availability and authority prerequisites. Test outage,
   cancellation, restart/recovery, contention and rollback before the operational decision.
4. Complete canary integration and tests (contract in
   INFER-287, parked) before seeking operational
   approval. After the evidence gate passes and the exact operational change is authorized, run
   the bounded live canary through the fail-closed routing writer/diff path and record its
   keep/revert outcome (contract in INFER-288, parked) with
   quality, reliability, latency, availability and the declared cost status (measured or explicitly
   unassessed under reviewed evaluator support).

**Done when:** the qualified canary has completed its observation and a verified keep or revert
decision is recorded. A pre-canary HOLD is safe progress but leaves M3 incomplete. Expanding to
other lanes needs a new acceptance decision; no generic local Conductor or autonomous review.

### Prioritized supporting backlog

These are concrete follow-up activities, not prerequisites that silently expand M1. Reconcile
implemented portions before opening a new PR. Use the smallest issue-scoped change first.

| Order | Activity / existing tickets | Completion evidence and placement |
|---|---|---|
| P0 (owner, 2026-12-10), M4 | Other projects' access to the M5. Done: INFER-572 (Sagascript offline build cache), INFER-573 (sAIda batch inference), INFER-562 (krutrok render runner), INFER-571 (Sagascript diarization benchmark), INFER-591 (Sagascript's own account and capped Remote Control unit, `deploy/claude-op/project-rc.sh`), HUGIN-428 (Hugin's gateway credential renewed) and INFER-579 (agent-swarm endpoint report). INFER-586 was closed as superseded by INFER-596. Open, in the existing order: INFER-596 (drone-lab: own account and unit; replaces hand-started model servers, see INFER-595), INFER-590 (Sagascript runs the SoU40 benchmark in its own M5 environment; set up, awaiting Sagascript's confirmation), INFER-574 (agent-swarm pinned evaluation endpoint) and INFER-613 (gille-voice: Hermes Agent API server in a locked account and unit, egress only to the gateway, scoped guest key, `deploy/hermes-voice/`). Also open, not ordered here: INFER-597 (drone-lab evaluation lane), INFER-627 (agent-swarm run path), INFER-633 (krutrok GPU rendering), INFER-664, INFER-679 and INFER-681 (mariefred-lidar access and sessions) | Each request is untrusted input under [ADR-010](adr-010-m5-host-security-ownership.md): solve it in the safest form, and record any refusal together with a proposed workaround in the ticket, then agree the workaround with the requesting project there. No new ingress around the gateway, no backend started outside admission, no agent session outside the supervised unit. The ticket comments hold the current order and per-option decisions. Ranks ahead of the rows below, except that a confirmed active risk is still escalated first. |
| P0, M7 | Credential lifecycle: INFER-636, INFER-341 and INFER-513 (INFER-152, INFER-56, INFER-249 and INFER-511 are done) | Secret-safe inventory and consumer tests; narrow scopes, overlap/rollback and retired-key rejection for separately approved rotations. No private-review expansion before its authority contract is accepted. INFER-184 (provisioning CLI) is done. Escalate a confirmed active risk ahead of feature work. |
| P0, M6 | Memory safety: INFER-352 with INFER-690, INFER-345, INFER-376; also open in M6: INFER-595, INFER-604, INFER-691, INFER-700 (INFER-350, INFER-354 and INFER-355 are done) | Deterministic admission, containment and diagnostic tests; calibrate from shadow evidence before enforcing. Do not weaken memory safeguards for performance work. |
| P1, M8 | Guest serving: INFER-125, INFER-63 (INFER-510, INFER-343, INFER-344, INFER-477 and INFER-326 are done; INFER-18 is closed with the exceptions in the M8 row) | Deterministic queue/restart/cancel tests for INFER-63. Measure busy/retry reduction against a baseline; don't claim parallel GPU capacity. |
| P1, quality exclusions | Preserve negative regressions for unsafe/inaccurate assistance: INFER-237, INFER-228, INFER-25 (only INFER-237 is open; INFER-228 was closed without a fix) | Wrong-answer controls remain rejected; these judgment-bearing tasks stay excluded from automatic promotion without trusted ground truth. |
| P2, M5 | Maintenance and serving lifecycle: INFER-250 (INFER-196 and INFER-217 are done, INFER-113 is closed) | Test full serving contracts, synthetic labels and rollback; route cross-repository work to its owner. Source merge does not promote a live model. |
| P3, R, bounded research | Model evaluations INFER-346, INFER-421, INFER-508 and execution profile INFER-495 | Predeclared isolated A/B study and GO/HOLD report under a separately approved evaluation envelope; no competing GPU jobs, production changes or relaxed memory safeguards. |

This table does not rank M9, M10, INFER-610, INFER-644 or INFER-653; their tickets hold their status.

Parallelism is for independent tests, fixtures, evidence inventories and scoped implementations.
It does not authorize concurrent production operations, overlapping file ownership or extra GPU
experiments. Hugin/fleet value and end-to-end trust obligations below remain in force.

### Evidence integrity

- Preserve structured OpenAI message content in agentic owner traffic.
- Version task interpretation and judge policy so corrected semantics can be re-applied safely.
- Accumulate a clean current-policy sample before enabling production harvest.
- Keep judgment-quality lanes behind trusted-verifier allow-lists.

### Hugin value

- Dogfood recurring tasks that genuinely benefit from durability or macro-routing.
- Measure useful completion, continuation after L1 closes, operator attention saved, and operational
  maintenance.
- Keep generic mini-Conductor expansion frozen unless a narrow task shows a measured quality,
  availability, cost, or repeatability advantage.
- Keep direct M5 access available; do not inflate Hugin usage by forcing interactive inference
  through it.

### Trust and fallback

- Carry sensitivity and allowed destinations from L1 through Hugin, gateway, harness, judges, and
  evidence.
- Distinguish owned/local, controlled external such as Berget, and general external providers.
- Test explicit outage/fallback behavior without silently weakening data policy.

### Economics

- Base savings on verified displaced frontier calls.
- Calibrate local energy/amortization assumptions against real utilization.
- Keep unknown costs unknown; do not claim savings, economic qualification or hardware ROI without
  suitable measured energy evidence. Report shadow projections separately from realized savings.

## Longer horizon

- Re-test the local Conductor seat only when a specific intervention targets the measured
  under-reading and gap-blindness failures.
- Expand local agentic execution when task envelopes, cages, and verifiers support it—not merely
  because a larger model is available.
- Allow model and harness rosters to change underneath stable task, policy, and evidence contracts.
- Keep Grimnir useful during individual provider, subscription, hardware, and geopolitical failure
  modes without promising a quality level the fallback has not earned.

## Explicit non-goals

- Replacing Claude Code/Codex with a weaker local clone for ideological symmetry.
- Turning Hugin into a second general-purpose Conductor.
- Duplicating the capability ledger in Hugin.
- Sending sensitive work to a cheaper but ineligible destination.
- Claiming autonomous self-improvement from shadow evidence.
