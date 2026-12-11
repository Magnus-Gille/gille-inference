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

**Update 2026-12-05 (INFER-352, start leases implemented):** the lease design above is now in
`host-memory-admission.ts` (`StartLeaseRegistry`, `admitHostMemoryWithLease`). Details chosen in the
implementation:
- Every request the gateway lets through to a possible start holds a lease, including a request
  shadow mode would have refused, because in shadow it still reaches the backend.
- A request for a model that another request holds a lease on is checked like any other start
  (its own model's leases are not debited) and takes its own lease. Treating it as `not_needed`
  would let a stranded lease skip the check for that model.
- The lease debit skips a model `/running` shows `starting` (already debited statelessly) or
  `ready` (already allocated), and counts each model once.
- A request for a model `/running` already shows `starting` also takes a lease, so the start stays
  debited if the next snapshot is unavailable (Codex round 3 on #553). (Round 11 extends this to
  every request, see below.)
- Holders release on the backend's HTTP answer or on any exit before dispatch (chat, SystemOne,
  MCP `ask`, tokenize), through `dispatchHoldingLease`. A failure that proves nothing was sent releases too (refused or unreachable connection, DNS
  failure, connect timeout, invalid URL). The classifier walks cause chains and
  `AggregateError.errors` (one attempt per address) and releases only when every leaf is such a
  failure (a node with both `errors` and `cause` must prove both; a shared error object is not
  mistaken for a cycle); a mixed or unknown tree keeps the lease, since one attempt may have reached the backend. A tokenizer redirect is received as an HTTP answer
  (`redirect: "manual"`, never followed) and releases. Plain MCP `ask` and `tokenize` now get
  the client-close signal, so a caller that left during admission is not dispatched. A call that fails after
  dispatch in any other way (client gone, timeout, reset) keeps its lease until the deadline, because llama-swap may
  already have accepted the start (Codex round 1 on #553). A caller that leaves while admission is
  observing is not dispatched and releases at once. Internal starters (code loop, orchestrator, review cascade, admin model
  load) use the older `ModelStartAdmission` interface, which cannot report the backend's answer,
  so they take **no** lease: their starts are debited only once `/running` shows them `starting`.
  This is the remaining gap before gate C.
- The deadline is the gateway's `callTimeoutMs` plus 30 s, so it can never be shorter than the call
  that holds it (the fixed-TTL bug of the first attempt).
- In enforce, a concurrent start without a declared budget refuses as transient
  `insufficient_memory` with reason `inflight_budget_unknown`.

**Why not release on `/running` showing `starting`:** the stateless debit already covers that
model, and keeping the lease until `ready` avoids a gap if the snapshot flickers. **Why internal starters
hold no lease rather than one that expires:** a lease nobody releases outlives a failed start by up
to the whole call timeout, and in enforce it would refuse unrelated starts all that time (fail
closed for the wrong reason). Plumbing a release through every internal starter is a separate,
mechanical change; admission is shadow-only until gate C. **Why not a lock held for the whole start:** see (a) above; the mutex is
held only for the observations (≤750 ms) and the decision. **Why not reconcile leases
released during the memory read (Codex round 1, P2):** the lease set is sampled before the memory
read, so a lease released while the read runs is still debited. The opposite order could miss a
start whose answer arrived but whose memory the sample predates, which under-counts. The
over-count is bounded to one decision and errs on the safe side. **Eviction credit is revalidated (Codex round 5, P2):** a
resident counted as reclaimable in the first snapshot may be evicted by a concurrent start before
the memory read, and its memory is then already in MemAvailable. A second `/running` read after the
memory read keeps credit only for residents still `ready`; if that read fails, no credit is given.
This costs one extra observation, only on decisions that need a start and have a ready resident;
the resident fast path is unchanged. WHY NOT read memory first: the lease set and residency must be
sampled under the same order the lease rules rely on (above). **The mutex wait counts against the
admission deadline (Codex round 5, P2):** otherwise a queue of starts stretches how long each
request holds its admission slot. A waiter that does not get the mutex within the 750 ms deadline
never runs its (stale) decision: `enforce` refuses it transiently (`admission_busy`, retry), and
`shadow` lets it through holding a lease. WHY NOT give the wait its own budget: that only doubles
the worst case instead of bounding it. **Round 6 refinements (Codex on #553):** the mutex handoff
checks the absolute deadline too, since a delayed event loop can let the handoff beat the timer, and
an observation with no budget left is skipped rather than granted another millisecond. A start that
appears `starting` only in the second snapshot (for example an internal starter, which holds no
lease, evicting a resident) is debited, each model once across both snapshots and the leases. Leases
issued after a snapshot was requested (only a shadow `admission_busy` lease, granted outside the
mutex) are neither retired by that snapshot's `ready` rows nor hidden by them from the debit. Round 7: leases granted while the observations run are added to the decision's lease
sample (union, so a release meanwhile cannot erase a debit), and any other model that is `starting`
or already `ready` in the second snapshot but absent from the first is debited as an in-flight start,
since it may have allocated after the memory sample. Round 8: every model granted a lease while a
decision observes is recorded at acquisition (so one granted and released in between still counts),
and every other model `starting` at the recheck is debited, including a resident that is reloading. Round 9: while another model's start is leased, a request for a model observed `ready` holds a
*pinned* lease (released on the backend's answer like any other, never retired by a `ready`
observation), because the competing start may evict that model before the request is served, which
then reloads it outside `/running`. The lease is not debited while the model shows `ready` and is
debited once it is gone. With no competing start the fast path stays lease-free. WHY NOT run the full
memory check for such a request: the model is resident now, so a refusal would be wrong; the lease
only has to keep a possible reload visible to later decisions. A budget used up by queueing (the
mutex wait took at least as long as the residency read) before host memory is read is reported as
transient `admission_busy`, not as the operator-fault `host_memory_unknown`. Round 10: the pinned lease is taken by *every* request for a
`ready` model, not only under a visible competing start, because a competitor can finish and
release during the observation, so its absence proves nothing; the cost is one in-memory entry per
request until the backend answers. A shadow `admission_busy` lease is pinned too (its residency was
never observed). A first-snapshot `ready` row that the recheck no longer shows (or a failed recheck)
no longer hides that model's lease debit. A residency read that failed or timed out stays an
observation failure even after a long queue wait. **Round 11 (supersedes the retirement and pinning above):** a `ready`
observation never ends a lease, because it cannot show that a particular unanswered request was
served (a request that joined a start, or one whose residency read failed, could still reload the
model after an eviction). Every forwarded request holds a lease until its own answer, a proven
pre-send failure, or the deadline; a lease is not debited while `/running` shows its model
`starting` or `ready` (except a shadow lease issued after the snapshot was requested, which that
snapshot cannot speak for), and each model is debited once. WHY NOT keep retirement for the common
case: every variant Codex reviewed (rounds 9–11) left an ordering where retirement erased an
unanswered request. Cost: one in-memory entry per in-flight request; an ambiguous post-dispatch
failure can over-debit its model for at most the call timeout plus 30 s, while that model is
absent from `/running` or the residency recheck fails (conservative; the log's `revalidation`
field says `failed` in the second case, so calibration can tell it from measured pressure).
**The same-id reload gap (above) also affects lease suppression, not only eviction credit
(Codex round 12):** if both reads show a model `ready` but the memory sample fell between its
eviction and reload, a held lease for it is suppressed and the decision can `fit` with zero eviction
credit. Gate C evidence must therefore count allows that depended on suppressing a held lease for a
`ready` model (logged as `suppressedLeaseBytes`), as well as allows decided by eviction credit; the residency generation remains the
enforce prerequisite.
**Known gap, blocks enforce (not shadow):** `/running` exposes no residency generation, so a
resident evicted and reloaded under the same model id between the two reads looks continuously
`ready` and its reclaim is credited against memory it no longer frees. Closing it needs a
generation (or start time) per row from llama-swap; until then gate C must measure how often eviction
credit decided an allow before enforce is turned on. WHY NOT drop eviction credit entirely: with
the large models, almost every start needs an eviction, so enforce would refuse nearly all swaps.

**Update 2026-12-08: internal starters hold a start lease (INFER-556).** This closes the "remaining
gap" above. `ModelStartAdmission` now resolves to the `StartLease` (a shared no-op lease in off
mode) and still throws `HostMemoryAdmissionError` on an enforced refusal. The lease follows the same
rules as a forwarded request's:

- **Released on the backend's HTTP answer, reported at the transport.** `runLmStudioInference`
  takes `startLease` hooks and wraps the SDK's `fetchWithTimeout`: `dispatched()` right before the
  request leaves, `answered()` when the response headers arrive (any status, before the SDK reads an
  error body) or when the attempt failed provably before sending. A connection that fails after
  sending fires nothing and keeps the lease to its deadline.
- **One attempt per lease.** A leased call sets `maxRetries: 0`: an answer to an SDK retry says
  nothing about an earlier attempt that may have reached llama-swap. Callers that retry (the
  orchestrator's format retry) re-admit and take a fresh lease per attempt. Without a real lease
  (admission off) the SDK keeps its retries. For the same reason leased calls and the admin warm-up
  do not follow redirects, and leased calls ask for `accept-encoding: identity`, because openai 4's
  node-fetch resolved a deflate response only after its first body chunk (Codex round 2; kept under
  openai 6's undici, where it costs nothing). A non-HTTP(S) URL or a header name or raw value the
  transport would reject fails before dispatch is marked (Codex round 3). The wrapper copies the
  SDK's headers entry by entry, because openai 6 passes a `Headers` instance. Under undici the body
  goes as a one-shot stream, because fetch itself re-sends a replayable body on HTTP 421, and a URL
  with credentials or a fetch "bad port" is refused before dispatch; TLS verification errors count
  as unsent (Codex round 4, INFER-570). WHY NOT `undici.request` for leased calls: it would bypass
  `createOpenAIClient`'s shared dispatcher and retry-after handling for one code path. The admin
  warm-up sends its body the same way, both keep `Content-Length` (no chunked framing for the
  backend), and `INVALID_PURPOSE` counts as a TLS pre-send failure (Codex round 1 on #568).
- **Released when nothing was dispatched.** `startLeaseGuard(lease).settle()` (in `finally`)
  releases unless the transport marked dispatch. That covers a cancel after admission, a thrown
  setup step, a request the SDK could not build, and the code-loop deadline wrapper.
- **The deadline is the caller's own timeout plus 30 s** (`callTimeoutMs` option): the shadow lane,
  disagreement gate and review cascade have timeouts of their own, and a shared TTL shorter than the
  call would bring back the fixed-TTL bug.
- **Admin load** wraps its warm-up `fetch` in `dispatchHoldingLease`, like a forwarded request.
- **The code loop takes the decision only and releases at once.** It never calls the backend itself:
  every engine turn reaches the gateway through the relay and holds the forwarded request's lease.

WHY NOT a lease that only expires: a failed start would then refuse unrelated starts for the whole
timeout (rejected above). WHY NOT keep SDK retries and release on any answer (Codex round 1 on
#562): after a reset the retry's answer released the lease while the first attempt could still be
starting its model, and a competing start reported `fits`. WHY NOT mark dispatch in the caller's
argument list (first version): the SDK can fail before sending, which then held the lease to its
deadline. WHY NOT release on `ready`: round 11. WHY NOT a run-long code-loop lease:
runs last far longer than one call, so it would either be suppressed (model `ready`) or falsely
debit an evicted model, and it duplicates the per-turn leases. WHY NOT return the runner's raw error
so callers can classify pre-send failures: unsound with SDK retries, and it would put error objects
into result types that are logged. (Design reviewed with Fable.)

**Update 2026-12-08: residency generation from the process identity (INFER-557).** llama-swap's
`/running` rows carry no generation, and `proxy`, the port, `ttl` and `cmd` survive a reload. The
kernel identity of the upstream process does not: boot id + PID + start time (`/proc/<pid>/stat`
field 22). With `HOMESERVER_HOST_MEMORY_RESIDENCY_GENERATION=procfs` the gateway maps each upstream
port to that identity, from the processes in the `llama-swap.service` cgroup and the `--port` in
their argv (a port claimed twice is ambiguous and maps to nothing). The reads bracket the decision:
identity G0, then a fresh snapshot, then the memory read, the revalidation snapshot, identity G3. A
resident earns eviction credit, and its `ready` row may suppress a held lease, only if it is `ready`
on the same port in the bracketing and revalidation snapshots and G0 equals G3. Anything else (an
identity that changed, could not be read, or is ambiguous; a row without a port) earns no credit
and leaves the lease debited. The log adds `creditGeneration` (`proven`, `changed`, `unavailable`,
`not_checked`) and `creditDeniedBytes`. The procfs reads and the extra snapshot happen only on
decisions that have a creditable resident; the resident fast path is unchanged. The option defaults
to `off`, so deploying the code does not change shadow decisions mid gate C; enforce must not be
switched on without it (the gateway warns at startup).

WHY the identity before a fresh snapshot rather than after the first one: a reload between the
first snapshot and a later identity read would give two equal identities for a process that was
still loading when memory was sampled. WHY NOT gateway-observed transitions: a stop and reload
between polls is invisible, and llama-swap also evicts on TTL and for clients that bypass the
gateway. WHY NOT a bare PID: PIDs are reused. WHY NOT `proxy`/port/`ttl`/`cmd`: stable across
reloads. WHY NOT wait for an upstream llama-swap field: it blocks enforce on an external release;
if llama-swap later adds a per-row start counter, it should replace the procfs source behind the
same dependency. WHY NOT drop eviction credit: see above. **To check on the box before turning it
on:** that `home-gateway.service` can read the llama-swap cgroup and `/proc/<pid>/{cmdline,stat}`
(no `hidepid`/`ProtectProc` blocking it) and that each upstream is one process with one `--port`.
If not, every slow-path decision logs `creditGeneration: unavailable`, which gate C shows at once.
(Design reviewed with Fable.)

Codex round 1 on #564 tightened the proof. All three snapshots must show exactly one `ready` row for
the resident, with a port no other row claims, and the same port each time (before, the closing
snapshot's port was unchecked and duplicate rows multiplied credit). A proven reload (identity or port changed) is debited as an
in-flight start, because its replacement may have allocated after the memory sample; an unproven
one only loses credit, since nothing shows a reload. A process that has a child in the cgroup gets
no identity (a wrapper keeps its PID while the serving child reloads), and only a loopback `proxy`
names a local port. The proof is read only when credit or a suppressible lease is at stake, the
opening bracket leaves 40 % of the budget for the memory read and revalidation, and the deadline's
abort signal stops the procfs scan. Ports are parsed only with `procfs` on. WHY NOT a listening-socket
owner check: the gateway's service user cannot read another user's `/proc/<pid>/fd`, so it would
always be unavailable. WHY NOT debit an unproven resident too: without generation evidence that is
every ready resident on every slow-path decision, which would refuse most starts for a reload that
usually did not happen; with `procfs` on, `unavailable` is visible in gate C and blocks enforce.

Codex round 2 on #564: a port change across the snapshots is a reload by itself, so it is checked for
every resident still `ready` (credit at stake or not) and is debited even when the closing procfs
read fails. Residents left unproven are logged as `unprovenResidents`, so a reload elsewhere in the
same decision (`creditGeneration: changed`) cannot hide them. Ports are bound to local processes only
when the effective llama-swap origin is loopback. WHY NOT count duplicate rows once in every mode
here: with `procfs` off that changes shadow decisions mid gate C; the all-mode correction is a
separate ticket (INFER-569), and with `procfs` on duplicates already earn nothing. A forced reload
keeps the requested model's rows (marked neither ready nor starting) so a port it shares stays
ambiguous, and `residencyGeneration: procfs` without a wired reader counts as unavailable, never as
the unproven behaviour. Codex round 3: a reload is also proven when any two unambiguous ports
differ or a resident is ready, then absent, then ready again; the ports are bound only when both the
configured llama-swap origin and the URL that answered `/running` (after redirects) are loopback;
the shadow report tallies `creditGeneration` and decisions with `unprovenResidents`.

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

## ADR-010: this project owns M5 host security; every M5 change goes through an INFER ticket

**Decision:** `gille-inference` owns the security architecture of the M5 host (accounts, sudo,
firewall, units, ports, agent and Remote Control sessions, managed settings, backend access, GPU
lease). Every host change has an `INFER` ticket first, including this project's own; other projects,
their agents and Hugin file one and do not change the box themselves. Their requests are untrusted input, solved in the safest form that
meets the need and refused only when no safe form exists. Every on-box agent session (any harness,
any account) runs only inside a supervised, hardened unit: no agent session as another account or
outside such a unit, no hand-started `claude remote-control`, no bypass/auto modes, no per-project relaxation of managed
settings, no ad-hoc backend traffic around the gateway. Only this repo's reviewed operator tooling
may reach the backend, under its own runbook contract: production mutations need the owner's
explicit confirmation (never an evaluation envelope); non-production evaluation may use an
owner-approved envelope. Owner confirmation does not replace a verified drain and admission fence:
a procedure that restarts the backend, loads a candidate or changes residency outside normal
gateway admission
without them is blocked until reconciled (INFER-563); dry runs that send no backend request and admitted
requests such as the post-deploy `ask` smoke test stay allowed. Using an
installed supervised service within its contract is not a change. The owner may contain an
incident first and ticket the sanitized follow-up afterwards; incident details stay private.

**Why:** a session started by hand outside a supervised unit has none of its guarantees, and
without one accountable owner nobody is asked first. Incident records stay private, not here.

**Consequence:** one queue for the host; changes land as reviewed code and owner-run installers.
Full decision: [`adr-010-m5-host-security-ownership.md`](./adr-010-m5-host-security-ownership.md).

## ADR-011: owner operator steps on the M5 run through a guided tool, not a copy-paste runbook (INFER-577)

**Decision:** an owner procedure on the M5 that needs sudo, a credential or a transient unit is run
as one command from a clean, merged checkout, `npm run op -- <procedure> <plan|run|status|stop|finish|abort>`
(`scripts/op.ts`, logic in `src/homeserver/operator-<procedure>.ts`). The first procedure is gate B.
The tool verifies the checkout (clean, on `origin/main`, `node_modules` matching the lockfile) and
never changes it; runs the read-only preflight (systemd version, protected units, gateway PID);
takes sudo only after those checks and drops it at the end; writes the sanitized snapshot itself;
proves the gateway and llama-swap ports belong to their units; mints a short-lived owner/admin key
`op-gate-b-<run>` inside the live gateway's mount namespace (the same fixed path as `m5 provision`)
straight into the root-only `/run/m5-op/<run>/m5-maintenance-key`; runs the dry run in the exact
unit environment with `--check-key` (one GET of the window, no backend request); asks for one typed
confirmation; and starts `gate-b-<run>` with the key passed only by `LoadCredential=`. Lifetimes are
ordered runner deadline < window end < key expiry (window end + 30 min). `finish` revokes the key only
after the window is proven inactive; `abort` is safe from any state. Every failure is a named code
with its meaning and the next step. Children never page or need terminfo (`TERM=dumb`,
`SYSTEMD_PAGER=cat`). Step state is derived from the world (unit, credential, window), and an
existing unit is never started again; one lock admits one command at a time.

**Why:** on 2026-12-10 the gate B runbook asked the owner to paste about ten sudo, grep and
systemd-run commands. The owner could not tell which key was meant; the owner key was agent scope
(403 on the window); an ad-hoc mint as `gille-gateway` failed with `200/CHDIR` because the gateway
runs in its own mount namespace; the terminal (no terminfo for its `TERM`) broke the editor and the
pager; and the owner paused the run. Agents cannot do these steps on the box (ADR-010), so the owner
path has to check itself and explain its own failures.

**Why not a better runbook or a shell script:** still blind, no state between steps and no checks
of what a step really did. **Why not an agent on the box:** ADR-010 forbids sessions with sudo or
outside a supervised unit, and the on-box Remote Control unit may not reach the backend. **Why not
Ansible, make or just:** a new package on the host (an ADR-010 change), no typed checks and no reuse
of the runner's modules. **Why not a long-lived admin key in `~/.gille-gate-b.env`:** admin keys are
explicit and exceptional (credential lifecycle runbook), and a file in `$HOME` outlives the run.
**Why not mint through `POST /admin/keys`:** it needs an admin key already. **Why not hold the key in
the tool and pipe it to the unit:** it ties an hours-long unit to the owner's SSH session, and
`SetCredential=` is visible in `systemctl show`. **Why not run the tool as root or `sudo -v` before
`npm ci`:** code in a tree the owner's account can write, including install scripts, would run as
root; only system binaries run under sudo, and the shown argv is transparency for the owner, not a
security boundary. **Why not let the tool check out and install the release:** it would change the
code it is running; it verifies and tells the owner the two commands instead. **Why not a general
procedure framework now:** one user; it is extracted when the INFER-563 roster promotion becomes the
second. **Why not a TUI:** terminal fragility was part of the incident. **Why not self-revocation by
the runner:** the window release is the runner's job and the key is still needed by `finish` to
prove it; the root revoke path plus the short expiry covers it with less runner code.

**Consequence:** the gate B runbook's manual steps are replaced by the tool; the manual commands
stay documented only as the fallback reference. Raw evidence stays on the box under
`~/m5-op/gate-b/<run>/`; only `summary.md` goes to INFER-352.
