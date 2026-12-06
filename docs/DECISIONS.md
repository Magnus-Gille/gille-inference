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

## ADR-008: concurrent model starts are debited; start leases are a separate change (INFER-352)

**Decision:** Host-memory admission debits the full declared budget of every *other* model that
`/running` shows `starting` (`inFlightDebitBytes`). Starts this gateway admitted that `/running`
does not show yet, because they were admitted concurrently or are queued in llama-swap, are not
debited in this change. They get a separate start-lease design:
- a short decision mutex that linearizes the snapshot, the memory read and lease creation;
- one lease token per request instead of one entry per model;
- release only on proven pre-dispatch cancel, an upstream HTTP response, a `ready` observation
  made under the mutex after the lease, or a per-call deadline.

**Why:** with `HOMESERVER_MAX_INFLIGHT=2`, a `starting` model has consumed only part of its budget,
so counting it as free is a false allow. The stateless debit fixes that part with no lifecycle
state. The process-local reservation store first tried for the rest failed three consecutive Codex
rounds on PR #541:
- stale snapshots retired newer reservations;
- same-model holders overwrote each other;
- HTTP close and fetch timeouts were treated as backend settlement;
- a fixed TTL was shorter than the configurable call timeout;
- a cancelled background review was still charged.

Each patch added edge cases. A design review traced the cause to unlinearized decisions plus
per-model state, so the replacement is redesigned rather than patched.

**Why not:**
- *(a) Serialize every start behind one lock held for the whole start.* A lease stranded by a
  client abort after dispatch would block every cold start until the deadline, where a debit blocks
  only starts that do not fit.
- *(b) Debit only the not-yet-allocated part.* The allocated part is not observable per model.
- *(c) Persist reservations in SQLite.* A restart also drops the requests that made them.
- *(d) Keep the patched store in this PR.* Admission is shadow-only, and enforce needs gate C anyway.

**Consequence:** shadow logs `inFlightDebitBytes`. Concurrent cold starts that `/running` does not
yet show are still under-counted, so the ≥3-day shadow comparison for gate C starts only after the
start-lease change lands. A `starting` model without a declared budget debits 0; the lease change
also refuses in enforce while such a row exists.

## ADR-009: owner diff review goes through a client-side `m5 review` helper (INFER-249)

**Decision:** Read-only review of a diff from an owner repository reaches the M5 only through
`m5 review --base <rev> --head <rev>`. Provenance is three checks: the repository root (realpath)
must be a checkout listed in a separate opt-in `~/.config/m5/review.json`
(`repositories: {"<checkout>": "Owner/repo"}`), `origin` must have exactly one raw URL, naming that
same GitHub repository exactly (no surrounding whitespace) and not rewritten by `insteadOf`, and the base must be contained in a local
`refs/remotes/origin/*` ref. That last check trusts the listed checkout's own tracking refs; it does
not prove they were fetched from the listed repository. Git is run by absolute path from fixed
system directories, never via the inherited `PATH`, and hardened: system/global config ignored, an
empty `GIT_ALLOW_PROTOCOL` (no transport on any Git version, overriding repository
`protocol.<name>.allow`), no lazy fetch, credential helper, prompt, pager, fsmonitor, diff order
file, external diff or textconv, `HOME`/`XDG_CONFIG_HOME` pointed at a nonexistent path so older Git
cannot read global config either, a 30 s deadline per call, inter-hunk context pinned to 0, Git 2.30 or newer, and diffs always from
the root with submodules as commit ids. The helper applies the INFER-524 secret denylist to every path
on both sides of a rename, a token/private-key scan (gateway keys, OAuth tokens and invite codes
included, plus two percent-decoded passes, matching the gateway) to every hunk, and a private-key marker search over every changed file's whole base and
head blob (read by object id, so filenames cannot misdirect it and binary blobs are included; a
filename that is not valid UTF-8 is refused; name-status is read as bytes and each path decoded strictly, so a validly encoded U+FFFD is an ordinary character), caps size, and sends one `ask`
with `content_capture:"none"` (only a patch that is valid UTF-8, so no lossy decode can hide an edit) and a JSON-schema verdict that it re-validates in full (lengths in
code points); a token-limited answer is reported as `truncated`, and an answer without a confirmed
`truncated:false` as `completion_unconfirmed`, never as a review (WHY: an unknown finish could be a
cut-off JSON that still parses; WHY NOT accept a parseable verdict: parseability does not prove completion). Every failing
check is returned as a closed code with an index (`file#N`, `hunk#N`), never the path, content or
git's error output, and exits 3 before any credential lookup or network call. A denial is terminal
for that content.

**Authority:** `review.json` is a feature opt-in and a provenance allowlist, not a grant of
authority. Whether an L1 may send owner content to the M5 at all comes from the owner's standing L1
clause, once the owner installs it; without the clause an L1 should not invoke the helper on its
own initiative.

**Why:** the 2026-09-02 refusal came from the delegating L1's own data policy, not the gateway. The
L1 needs a deterministic, inspectable route whose safety it can rely on without re-judging each diff.

**Why not a gateway `review_envelope` (sketch v1):** the gateway cannot verify the repository,
operation or input classes, so the envelope would be a self-attested label that an L1 could omit;
it would record "allowed" for any prompt carrying it. **Why not a gateway that fetches the diff from
GitHub:** it needs repository credentials and widens gateway authority. **Why not the clause alone:**
nothing would enforce the secret exclusions or size limits. **Why not an owner allowlist
(`reviewOwners`, the first draft):** a remote URL is local text anyone can set, so an owner match
alone let any clone, fork or unrelated checkout borrow the opt-in; listing exact checkouts and
requiring the base to be contained in a local origin-tracking ref ties the review to repositories the owner actually works in. **Why not in
the m5 profile:** the profile schema is deliberately limited to two non-secret URLs; a separate
file, like `build.json`, keeps review an explicit opt-in. **Why not bind the base to a fetched snapshot recorded
outside the checkout:** it needs an owner-maintained record of approved tips per repository, a new
moving part for little gain, since the checkout is one the owner listed by path and its refs are
the owner's own; the contract states the weaker guarantee instead. **Why not require Git 2.45+ for
`GIT_NO_LAZY_FETCH`:** the empty protocol allowlist already blocks every transport, and the HOME and
empty-fsmonitor settings isolate older versions, so a 2.45 gate would refuse working installs (Apple
Git on macOS lags behind) for no added guarantee. **Why the denylist is duplicated in
the client:** the npm client is dependency-free and cannot import gateway TypeScript.

**Consequence:** no gateway change and no new key scope. The first validation is reproducing the
original refusal with the clause in place; if the L1 vendor policy still refuses, the helper alone
does not satisfy acceptance criterion 1.
