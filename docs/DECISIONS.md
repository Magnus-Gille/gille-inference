# Architecture Decisions

## ADR-001: OpenRouter for all API calls

**Decision:** Use a single OpenRouter API key for inference (local model proxying) and both judges (Opus, o4-mini).

**Rationale:** Simplest possible setup. OpenRouter is OpenAI-compatible, so the openai SDK works without modification. Single billing surface.

**Consequence:** Phase A results are "hosted proxy upper bound" — NOT local performance. All published results must be labelled accordingly.

## ADR-002: Single SQLite file, no migrations machinery

**Decision:** All tables created via a single `CREATE TABLE IF NOT EXISTS` DDL block in `db.ts`. No migration framework.

**Rationale:** This is a one-shot evaluation project, not a long-lived production system. Migrations add complexity with no benefit here. If the schema needs to change, the db file is deleted and recreated.

## ADR-003: Node16 module resolution with .js imports

**Decision:** Use `"module": "Node16"` and `"moduleResolution": "Node16"` in tsconfig. All intra-project imports use `.js` extensions.

**Rationale:** Required for ESM compatibility in Node.js. Without `.js` extensions Node16 resolution fails at runtime.

## ADR-004: M5 routing ownership — Hugin macro-routes nodes, homeserver micro-routes models, the ledger is the one knowledge base

**Decision:** Hugin owns intake + macro-routing (*which node/provider*) for durable delegated tasks and registers the M5 as one runtime behind the homeserver gateway (`:8080`). Homeserver owns micro-routing (*which model on the M5*) + serial-GPU admission + the external gateway/keystore/quota. `ledger.ts` stays the **single** capability knowledge base — Hugin reads or writes evidence through the gateway's defined contract and never replicates it. Nightly/autonomous local sub-tasks route through `POST /delegate` (verified + ledger-learning), not raw `/v1/chat/completions`. Interactive clients may call the gateway directly; Hugin is not mandatory for raw inference.

**Rationale:** The two layers are different altitudes, not duplicates; wiring the M5 ad-hoc would build two divergent routing DBs and break RQ7 ("which node+model is best per task type"). Writing the seam down before arrival is cheap now, expensive later.

**Consequence:** Bounded Hugin work is required (it is not a drop-in): extend `DispatcherRuntime`/`Provider` unions, add a `baseUrl` carrier + Bearer-auth executor, hold an owner-tier gateway key. Full design, code references, alternatives, and follow-ups in [`adr-004-m5-routing-ownership.md`](./adr-004-m5-routing-ownership.md).

## ADR-005: Hybrid steady state — replaceable frontier Conductor, evidence-gated local execution

**Decision:** Keep the strongest available model/harness in the human-facing L1 Conductor seat.
Move bounded leaf work to owned inference only when task authority, data policy, and capability
evidence permit it. Treat a local top-level Conductor as a future experiment, not the production
destination.

**Rationale:** Migration Gates A-D validated local leaves, serving, routing, and pi-harness execution.
Gate E found that local brains could answer nearly as well but under-read retrieval tasks and failed
to recognize gaps reliably. The system's durable value is therefore the replaceable substrate and
learning loop, not a weaker duplicate L1.

**Consequence:** Hugin is a durable macro-broker, not a generic second Conductor. Direct M5 access
remains supported. Shadow and verifier-backed evidence determine which lanes become autonomous.
Canonical architecture: [`architecture.md`](./architecture.md); evidence:
[`migration-go-no-go-verdict.md`](./migration-go-no-go-verdict.md); full decision:
[`adr-005-hybrid-steady-state.md`](./adr-005-hybrid-steady-state.md).

## ADR-006: bounded local-review lane, distinct from `code-review` (#74)

**Decision:** A new, narrow `review-bounded` task type MAY route locally for three bounded review
subtasks — classify already-identified findings, detect a fixed anti-pattern, verify output shape —
each with a fixed prompt contract and an exact, machine-checkable structured output schema.
`code-review` (open-ended, whole-patch PR review) remains a frontier-escalation gap type,
unchanged. Local `review-bounded` output is advisory evidence only, never an authoritative
merge/decision gate, until an operator explicitly promotes it
(`delegatePolicy.promotedAdvisoryTaskTypes`) after a measured pass rate.

**Rationale:** grimnir session 2026-07-24 (recorded on gille-inference#25): 4/4 BOUNDED
single-question M5 review calls on real merged PRs were useful and correct, versus a whole-patch
adversarial review of a ~160-line safety-relevant diff (gille-inference#78) whose 4 findings were
ALL refuted on validation, one of which would have removed safety-relevant claim-token fencing. The
boundary that data supports is bounded-vs-open-ended, not general model review capability.

**Consequence:** `taxonomy.ts` gains a `review-bounded` type keyed on fixed contract markers (never
ordinary review prose, so wording cannot silently change the route);
`delegate-policy.ts`'s `decideDelegatePolicy` gains an advisory-only guardrail that runs after every
other evidence check; the ledger gains a `reviewer_usefulness` overlay
(`pass`\|`partial`\|`redo`\|`wrong`) distinct from the deterministic verifier `outcome`; and
`GET /v1/capabilities/review-lane` lets an orchestrator ask which lane it will get before sending a
prompt. Full design: [`review-bounded-lane.md`](./review-bounded-lane.md).

## Hugin timed deprecation trial

**Decision:** Freeze expansion and validate Hugin's narrow durable-supervisor role from 2026-07-11
through 2026-08-22. Keep, reduce, or remove it using pre-registered demand, usefulness, durability,
reliability, security, and maintenance thresholds. Delete the internal mini-Conductor unless it
earns a distinct measured niche.

**Rationale:** The architecture explains why a broker can be valuable despite a stronger L1, but
current real usage is too light to justify the maintenance surface by intent alone.

**Consequence:** No manufactured traffic and no forced Hugin path for direct inference. Governing
criteria: [`hugin-role-validation.md`](./hugin-role-validation.md).

## ADR-007: connector diagnostics stop at the client boundary (INFER-242)

**Decision:** The standalone `m5 doctor` and `bin/m5-network-doctor.mjs` deliberately do not
inspect the interactive host connector session (Claude Code / Codex MCP host state); they keep
reporting `connector.status=unsupported` / `connector_session: not_inspected`. A transport failure
before any response carries no `request_id`; only gateway answers (such as the `server_busy`
refusal of a retry) carry the gateway's own `request_id`, and that id belongs to the retry alone.

**Why:** The host connector session lives inside the L1 host process, which exposes no stable,
content-free API to a separate CLI; reading its state would mean scraping host-private files or
logs, which can contain credentials and prompts. A gateway `request_id` names a server-side
record. A timeout before any HTTP response does not prove the gateway never received the request
(it may have assigned an id and logged it while the response was lost), so delivery is *unknown*;
but the client has no id to report, and copying the retry's id onto the first failure would point
the operator at the wrong record.

**Why not:** (a) *Install the authenticated `list_models` route monitor in production* — useful,
but it observes the gateway route, not the host connector, and installing it is an
owner-attended production step outside this ticket. (b) *Client-generated correlation id sent on
every call* — the prescribed retry is a new tool call issued by the L1, so the client cannot
know two calls belong together without trusting caller-supplied ids; that is a protocol change
that deserves its own ticket if a real incident needs it.

**Consequence:** Regression tests cover the "public base unconfigured + tailnet stopped" local
diagnostic (`tests/m5-network-doctor.test.ts`) and the mixed-health sequence "discovery ok, ask
connector timeout, retry busy" (`tests/m5-mcp-bridge.test.ts`); each failure names a distinct
layer and none leaks a locator or credential.

## ADR-008: concurrent model starts reserve their budget (INFER-352)

**Decision:** Host-memory admission debits the full declared budget of every other model start that
has not reached `ready`: models `/running` shows `starting`, and starts this gateway admitted that
the snapshot does not yet show. Reservations are process-local. One ends when (a) a residency
snapshot requested *after* the reservation was made shows the model `ready` (ordered by a sequence
number, so an older snapshot can never retire a newer reservation), (b) its holder signal aborts
because the request that would start the model was cancelled before dispatch or has settled, or
(c) after 11 minutes, above the 600 s default upstream timeout. A model with a live reservation
earns no eviction credit, because its `ready` row in that snapshot is stale. Codex round 2 on
PR #541 found the earlier rule (end on any `ready` row or after 60 s of absence) unsafe: a
concurrent stale snapshot could delete a newer reservation, a request queued in llama-swap has no
`starting` row, and a preempted background review was still charged.

**Why:** with `HOMESERVER_MAX_INFLIGHT=2`, two requests for different non-resident models could both
be admitted against one snapshot, and a `starting` model had consumed only part of its budget. Each
decision alone fitted; together they could exhaust the host — a false allow, the dangerous
direction. Found in the Sprint 2 review of the offline budget proposal.

**Why not:** (a) *serialize all model starts behind one lock* — blocks a fitting small start behind
a slow large one and still misses starts the snapshot already shows; (b) *debit only the
not-yet-allocated part* — the allocated part is not observable per model, so any split is a guess
in the unsafe direction; double-counting the allocated part only refuses more; (c) *persist
reservations in SQLite* — a restart also drops the requests that made them, and a stale persisted
reservation would block starts after a crash.

**Why no absence rule:** absence from `/running` does not prove that a dispatched start will not
happen. **Known gap before enforce:** `/v1/tokenize` and internal starts that pass no signal (the
orchestrator and code-loop callers) fall back to rule (a) or the TTL, so a failed start there can
cause conservative refusals for up to 11 minutes. Wire holders there before gate C.

**Consequence:** enforce can be validated without a concurrent-start race. Shadow logs
`inFlightDebitBytes` so the ≥3-day comparison can see how often concurrency changes a decision.
