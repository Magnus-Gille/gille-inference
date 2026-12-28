# Observability & privacy (M5 inference gateway)

The gateway's observability layer is **content-blind and pseudonymous by design**. It lets the
operator answer fleet questions — *how many distinct users, how concurrent, time-to-first-token,
throughput, outcomes* — **without ever storing any non-owner prompt or response content**.

There are four data sinks. Three are metadata-only; one (the owner-log) is the single place content
can live, and it is strictly owner-only.

## 1. `request_log` (SQLite) — durable, metadata-only, for EVERYONE

`src/homeserver/request-log.ts`. One row per request, written best-effort from **both** the HTTP
path (`gateway.ts`) and the MCP path (`mcp.ts`). A write failure can never fail, slow, or alter a
request (every insert is wrapped in try/catch).

**Stored (metadata only):**

| column | meaning |
|---|---|
| `id` | request id (PK) |
| `ts` | epoch ms |
| `alias` | **the pseudonym** — the per-key alias (e.g. `alice`), the identity of record |
| `tier` | `owner` \| `guest` \| null |
| `key_hash` | sha256 of the minted key (nullable) — for the **owner's own** joins; never the raw key |
| `model` | canonical model id, or `none`/`unknown` (never a raw user string) |
| `route`, `status`, `outcome`, `error_class` | request shape + result |
| `prompt_tokens`, `completion_tokens`, `total_tokens` | usage counts (`usage.*`) |
| `queue_wait_ms`, `ttft_ms`, `total_ms`, `admission` | timing (`queue_wait_ms` when >5 ms) + admission outcome |
| `prefill_ms`, `decode_ms` | llama.cpp `timings.prompt_ms` / `timings.predicted_ms` (nullable `REAL`, chat completions) |
| `prefill_tokens`, `decode_tokens` | llama.cpp `timings.prompt_n` / `timings.predicted_n` (nullable `INTEGER`; `prefill_tokens` excludes cached prefix tokens) |
| `energy_kwh`, `energy_share_ms` | measured SoC energy and shared machine time (nullable `REAL`; null when not fully measured), see [energy-methodology.md](energy-methodology.md) |

**Never stored:** prompt text, response text, message content, message arrays, bearer tokens, IP
addresses. There is **no content column at all** — the schema (and the `requestLogColumns()`
allow-list it is built from) makes content capture impossible by construction, and a test asserts
no `prompt`/`response`/`messages`/`completion`/`content`/`body`/`text` column can ever exist.

**Identity is the pseudonym `alias`** (per-key, operator-chosen). `key_hash` is an optional hash the
owner can use to join their own rows; the raw plaintext key is never stored anywhere.

Gate: `HOMESERVER_REQUEST_LOG` (`on` | `off`, default `on`).

### MCP `ask` writes TWO rows — transport `/mcp` vs inference `/mcp/ask`

A single MCP `ask` tools/call produces **two** distinct request_log rows, separated by `route`:

| `route` | written by | meaning |
|---|---|---|
| `/mcp` | gateway `handleRequest` finally | the **transport** row — the JSON-RPC POST envelope (always HTTP 200 for a well-formed call, even when the `ask` itself failed) |
| `/mcp/ask` | `runChatCompletion` | the **inference** row — the actual model call, carrying the real outcome (`ok` / `rate_limited` / `busy` / `error`), token usage, and the canonical model label |

The two routes mean the rows are **unambiguous and never conflated**: count MCP inference activity
via `route = '/mcp/ask'` (not `/mcp`), so the transport envelope does not inflate inference counts.
**Every** `ask` attempt writes exactly one `/mcp/ask` row — including pre-admission refusals
(model-not-allowed, credits/quota exhausted → `rate_limited`, admission reject → `busy`), which also
increment the matching `/metrics` counter (`homeserver_rate_limited_total{surface="quota"}` /
`homeserver_admission_rejections_total{lane}`). A failed `ask` is therefore never hidden behind the
transport's HTTP 200.

### M5 compute-utilization filter epoch (#244)

The Heimdall utilization poster and the authenticated `/ops/summary` use the same closed,
content-blind predicate from `src/homeserver/compute-request-filter.ts`. Filter epoch
`m5-admitted-compute-v2` counts exactly one row for each admitted M5 inference request:
`/mcp/ask` and the internal async image-worker `image` route are included, while the outer
`/mcp` transport, image-job submission row, discovery/monitor routes, `model='none'`, non-M5 rows,
and pre-admission refusals are excluded. Daily utilization, the recent headline, and per-model
rollups all use this predicate and therefore reconcile.

This epoch creates a historical break. Panels or summaries generated before it used route-only or
otherwise inconsistent filters and must not be compared directly with epoch-v2 values; republish
the current panels before treating a trend as continuous.

```sql
-- MCP inference outcomes (NOT the transport envelope)
SELECT outcome, COUNT(*) FROM request_log WHERE route = '/mcp/ask' GROUP BY outcome;
```

Example owner queries:

```sql
-- distinct users in the last 24h
SELECT COUNT(DISTINCT alias) FROM request_log WHERE ts > (strftime('%s','now')-86400)*1000;
-- p50/p95 time-to-first-token per model (streaming)
SELECT model, COUNT(*) , AVG(ttft_ms) FROM request_log WHERE ttft_ms IS NOT NULL GROUP BY model;
-- outcomes breakdown
SELECT outcome, COUNT(*) FROM request_log GROUP BY outcome;
```

## 2. `/metrics` (Prometheus) — aggregate, content-blind, NO per-user labels

`src/homeserver/metrics.ts`. Counters/histograms/gauges only; labels are restricted to low-
cardinality, content-blind values (`model`, `outcome`, `tier`, `direction`, `lane`, `surface`).
**No per-user labels** — the per-user dimension lives in the SQLite `request_log` (queryable by the
owner), deliberately never in Prometheus.

New series in this layer:

- `homeserver_ttft_seconds{model}` — time-to-first-token histogram (streaming requests only).
- `homeserver_inflight_requests` / `homeserver_inflight_by_lane{lane}` — current in-flight gauge,
  driven by admission acquire/release.
- `homeserver_poison_clear_total{model,outcome}` — recurrent-model unloads triggered by an abrupt
  client disconnect (the Qwen3-Next `?????` resilience fix; `outcome` = `ok`|`failed`). A rising
  `failed` count means the box could not self-heal a dirty recurrent model and may need a manual
  restart. See `docs/m5-qwen3next-recurrent-degeneration-2026-06-24.md`.

## 3. `adoption_evidence` (SQLite) — declared M5-agent adoption, content-blind

The separate private [`execution_feedback` overlay](execution-feedback.md) joins an exact
completed execution to one owner judgment. It contains opaque row handles and the originating
key hash; these are never added to this coarse adoption table or exported reports. Its closed
report counts explicit organic, current, non-shadow, available results and missing judgments,
not opportunities or automatic routing quality. Prepared async bindings stay excluded until a
trusted durable result exists. Existing coarse adoption retention and aggregation remain unchanged.

`src/homeserver/adoption-evidence.ts`. This is a narrow, opt-in observation written by the
owner-agent MCP tool `record_adoption_evidence` (or `m5 adoption report`). It exists because a
healthy gateway/request count does **not** prove that eligible implementation work actually used
M5 rather than silently falling back to a frontier model.

Every report has only these closed, low-cardinality fields:

| field | allowed values / meaning |
|---|---|
| `harness` | `claude`, `codex_cli`, `codex_app`, `pi`, `direct_cli`, `evaluation_runner` |
| `execution_mode` | `ask`, `code_loop`, `delegate` |
| `traffic_purpose` | `organic`, `evaluation`, `synthetic` |
| `result` | `completed`, `refused`, `failed`, `not_attempted` |
| `deterministic_check` | `pass`, `fail`, `not_run` |
| `reviewer_usefulness` | `pass`, `partial`, `redo`, `wrong`, `not_reported` |
| `fallback_reason` | closed reason enum, including **separate** `m5_tool_missing` and `m5_auth_unavailable` |
| `eligible_opportunities` | non-negative L1-declared count; `0` means the denominator was unknown, never inferred from raw call volume |

The closed cross-field contract is:

- `completed` uses `fallback_reason=none`.
- `failed` uses a non-`none` fallback and may retain an observed deterministic-check or reviewer
  outcome. This is how an unreachable attempt with a separately verified fallback, or a metered
  but unusable partial review, remains visible.
- `refused` and `not_attempted` use a non-`none` fallback with
  `deterministic_check=not_run` and `reviewer_usefulness=not_reported`, because no local result was
  available to assess.

**Never stored or accepted:** prompt/output text, file paths, repository names, aliases, key hashes,
user/session IDs, free-text notes, or caller-provided timestamps. The writer rejects unknown fields
before storage. It has no event ID or precise timestamp: the server derives only a UTC calendar day
for the rolling-week query. Accepted and rejected authenticated report calls deliberately suppress
the normal per-request access/request/owner logs, so this table cannot be correlated to a principal
or an exact transport time. This makes the reporting tool a deliberate narrow audit blind spot.
It is bounded by a transient per-key telemetry rate limit and a 25-row server-day limit on
individually attributed rows. Later valid reports are coalesced into `adoption_evidence_overflow_v2`,
keyed by day and closed harness, execution-mode, purpose, result, check, usefulness, and fallback
enums. Repeated buckets increment counters rather than append events. Both overflow tables have
a 90-day retention policy. No principal, request, precise time, or content is stored. Legacy
`adoption_evidence_overflow` rows remain unchanged and lack harness and mode attribution. The acknowledgement distinguishes
`retained`, `aggregated`, and `dropped`, scopes limit reasons to telemetry, and states that inference
availability is unaffected. A `telemetry_daily_cap` aggregate is non-fatal and only the telemetry
write must not be retried until the next UTC day. Invalid, transiently telemetry-rate-limited, or
unavailable writes remain visible as dropped hard tool errors without echoing input or exposing a
credential, principal, request, database, or path detail.

An `invalid_report` response also carries one fixed content-blind diagnostic: `invalid_shape`,
`unknown_field`, `invalid_field` plus a known schema field, or `invalid_invariant` plus one of the
documented fixed invariant codes. Unknown caller keys are never returned, because a key could
itself contain a path, identity, or task text.

The weekly Heimdall poster (`scripts/post-m5-adoption-panel.ts`) has four separate panels. A window
containing legacy overflow or malformed attribution is explicitly labelled **INCOMPLETE**. Valid
v2 aggregates preserve harness and mode; the poster counts individual, legacy, and v2 reports
once each. Retention completeness does not imply complete opportunity or assessment coverage:

- **MEASURED — organic M5 agent adoption:** only `traffic_purpose=organic`, by harness.
- **MEASURED — organic M5 agent adoption by harness:** closed, content-free per-harness rows
  alongside the fleet total.
- **MEASURED — organic M5 fallback reasons:** closed aggregate counts, including tool/auth gaps.
- **LAB — evaluation and synthetic M5 evidence:** formal evaluation/probe traffic, never added to
  the primary organic panel.

Use the maturity labels literally:

- **MEASURED** means a number came from submitted reports; an empty panel is not evidence of zero
  eligible work.
- **ENFORCED** means the schema rejects content/high-cardinality fields and the primary query
  filters out evaluation/synthetic traffic.
- **SHADOW** means adoption measurement itself does not route, block, or authorize work. It cannot
  prove quality, production autonomy, cost savings, or a routing policy change.

The repository's local `data/` directory is gitignored scratch space, not production evidence.
Tests and local experiments must write to explicitly named, isolated temporary stores; files left
under `data/` are private working artifacts and are not valid evidence until they have passed the
applicable provenance, retention, and review gates.

The initial review is deliberately not a raw-call target: by **2026-08-28**, review whether at
least **20 known organic eligible opportunities** have been reported and whether useful completions
(`pass` or `partial`, without a deterministic-check failure) are at least **60% of attempted
delegations**. Reconsider the measure and the adoption path then; do not optimize the number of
reports.

### Local evidence bundle export (#245)

The read-only local report
`tsx scripts/export-m5-adoption-evidence.ts --from <UTC-day-start> --through-exclusive <UTC-day-start>`
produces one deterministic JSON bundle for an exact half-open time window. Add `--db <path>` to
inspect a specific `EVAL_DB_PATH`, and `--generated-at <timestamp>` when a reproducible artifact
timestamp is required. Bounds must be full UTC calendar days because `adoption_evidence` stores
only a server-derived UTC day; request, delegation, and cost rows use the exact same
`[from, throughExclusive)` bounds. The command opens a private query-only snapshot through the
existing read-only DB helper, refuses an active WAL or missing required schema, and writes only to
stdout.

Bundle contract v2 reports separate legacy and attributed aggregate counts, preserves new
post-cap harness/mode breakdowns, and leaves historical missing attribution unknown. Missing
checks or judgments still block threshold acceptance and promotion, even when retention is
complete. The bundle carries the shared `m5-admitted-compute-v2` filter epoch plus UTC-day/tier/route/node/
model utilization and exclusion reconciliations; closed adoption dimensions (purpose, harness, mode,
result, usefulness, and fallback); a bounded current M5 task×model×verifier×source×outcome matrix;
cost, delegator-attribution, token, and local-calibration coverage; content-blind identity/policy/
LearningTask coverage plus exclusive current-M5/shadow/superseded/non-M5/invalid state counts and
retention-window coverage; and explicit `pass`/`fail`/`unknowable` threshold states. Current-policy
applicability is reported only as current/stale/missing counts using `HARVEST_JUDGE_POLICY`; raw
policy stamps are never exported. New request-log writes stamp `compute_filter_epoch` from the
server's shared compute-filter constant, never from caller input. The additive migration leaves
historical rows null; exporting an older schema does not migrate it. Among exact-window,
current-filter matches, `historicalApplicability` counts `currentRows`, `missingRows`, and
`otherRows`, with `ambiguousRows = missingRows + otherRows`. It reports `current`, `mixed`,
`unknown`, or `no-evidence`; arbitrary stored epoch labels are never exported. Only a nonempty,
all-current sample clears the historical-metric gate. Mixed and legacy samples remain ambiguous;
stamping does not repair past evidence or clear any other promotion requirement. Cost reconciliation separately
reports missing links and duplicate links/rows; exactly one complete cost row per current delegation
is required for promotion. LearningTask binding is required across the full current-M5 population.
The promotion-readiness gate also requires complete current-M5 identity, applicable LearningTask
binding, reviewer and cost coverage, reconciliation, and no ambiguous historical comparison. The bundle's maturity labels are evidence-only (`measured` when
rows exist, otherwise `aspirational`); they do not infer deployment state. It never exports prompts, responses, excerpts, hashes,
aliases, key material, IDs, notes, paths, repositories, or raw unbounded labels; unknown dimensions
collapse to a bounded bucket and missing evidence remains unknown rather than zero. The report also
emits one deterministic smallest next action: `improve_agent_access`, `repair_measurement`,
`keep_routing_shadow`, or `propose_separately_reviewed_lane_promotion`.

## 4. `owner_request_log` (SQLite) — the ONLY content log, owner-only

`src/homeserver/owner-log.ts`. This is the **only** log that captures request/response content, and
it is captured **only** for the operator's own real, deliberately-minted owner keys. The guard is:

```
tier === "owner" && keyHash !== null
```

which excludes legacy static admins (`keyHash === null`) and **never** logs
guests. Gate: `HOMESERVER_OWNER_REQUEST_LOG` (`on` | `off`, default `on`). The observability layer
does not change this guard or widen content capture. A caller may also opt out per call
(`X-Content-Capture: none` / `content_capture: "none"`, #487): the row is then metadata-only
(`messages_json` and `completion` empty, `content_capture = 'suppressed'`) on every outcome, and
content readers skip it; see `docs/gateway-api-contract.md`. MCP `ask` owner opt-in native reasoning
(`#441`) is returned separately and is not added to any content log, metrics, request log or
delegation evidence; the existing prompt and final-answer logging contract is unchanged.

One store outside this log holds model output for delivery, not for logging: `delegate_jobs.result_json`
keeps the outcome of an accepted `POST /delegate/jobs` job for 24 hours, so that its submitter can
fetch it (INFER-63). It never holds the prompt, only the submitting principal can read it, and it
applies to every owner/admin caller of that route, static admin keys included.
`HOMESERVER_OWNER_REQUEST_LOG=off` does not turn it off; `HOMESERVER_DELEGATE_JOBS=off` does, for new
jobs. A request that asks for `X-Content-Capture: none` is refused on that route.

## Trusted-catalogue model labels

For empty-allow-list (owner/admin) keys, the model label is validated against a short-TTL cache of
**resident** model ids (the trusted backend catalogue). A known model is recorded with its id; an
unknown/arbitrary string collapses to `unknown` — a raw, user-controlled model string is never used
as a metric label or a log value. The catalogue is read synchronously and refreshed in the
background, so it never blocks the request hot path.

## GPU memory held outside the model service (INFER-355)

`GET /models/residency` returns a content-blind `gpuAttribution` object next to `hostMemory`. It
brackets the device-wide GTT counter against what the resident models can hold:

- `unattributedGpuBytesMin` = GTT used − Σ declared peak start budget
  (`HOMESERVER_HOST_MEMORY_MODEL_BUDGETS_GIB`, INFER-352). A peak is a whole-host upper bound on a
  model's footprint and therefore also on its GTT share, so this is a *lower* bound on memory held
  outside the model service.
- `unattributedGpuBytes` = GTT used − Σ declared GTT lower bound
  (`HOMESERVER_GPU_MODEL_GTT_MIN_GIB`, `modelId=gttMinGiB`). A model without one contributes 0, so
  this stays a valid *upper* bound. The admission reclaim estimate is deliberately not used: it
  bounds whole-host memory released on eviction, not GTT held, and subtracting it could hide a
  tenant.
- `exceedsBaseline` is true only when the lower bound is above the allowance: memory is certainly
  held outside the model service. `mayExceedBaseline` uses the upper bound: possible, not proven.
  With large models resident and no GTT lower bounds declared, `mayExceedBaseline` alone is not an
  incident.
- `status:"nothing_resident"` — llama-swap reports no resident model, so both bounds equal GTT
  used and `inUseWhileNothingResident` is true above the allowance. This is the sharpest signal.
- `status:"unknown"` with a fixed `reason`: `gtt_unavailable`, `residency_unknown`,
  `residency_transition` (a model is starting or stopping, or residency changed between the
  snapshots taken before and after the counter read), or `estimate_missing` (a resident model has
  no declared peak; `residentWithoutEstimate` counts them, never names them), or
  `estimate_inconsistent` (the residents' declared GTT minimum exceeds the GTT in use, or a model
  declares a GTT minimum above its peak; a wrong declaration must not produce a falsely clean
  upper bound). The second residency snapshot runs only within a 2.5 s attribution budget for
  the whole handler and at most 2 s, body included; otherwise the result is `residency_unknown`,
  so a slow first snapshot never pushes the readiness check past its deadline.
  llama-swap exposes no residency generation, so a reload under the same model id, or a model
  that starts and exits between the two snapshots, is not detected
  (`residencyCheck: "model_ids_only"`): the bounds are estimates conditional on stable residency
  between the snapshots, and a single flag is a reason to look, not proof. Attribution reads GTT
  only from the GPU at `HOMESERVER_GPU_SERVING_PCI_ADDRESS` (a PCI address, because DRM `cardN`
  names can change across reboots); unset, the result is `gtt_device_unbound`, because the first
  readable card need not be the one serving the models. That read is capped by the remaining
  attribution budget and at most one is outstanding at a time. When a slow first snapshot has
  already used the budget, neither the GTT read nor the second snapshot is attempted and the
  reason is `gtt_unavailable`; `residency_unknown` means the counter was read but the second
  snapshot failed or timed out.
  Raw `hostMemory` still reports the first readable pair, and the admission path never reads more
  cards than it did before. Until the INFER-352
  budgets are declared, any resident model makes attribution unknown.

The allowance is `HOMESERVER_GPU_UNATTRIBUTED_BASELINE_GIB` (default 4 GiB: above the idle
driver/desktop GTT baseline seen in calibration and below the smallest roster model's footprint).
The object never contains model names, process names, command lines, PIDs, or paths. Feeding the
unattributed amount into the admission decision is deferred until the INFER-352 budgets are
calibrated.

**Why bracket instead of one estimate:** declared peaks are admission margins, not measurements of
steady residency, and reclaim figures are whole-host. A single subtraction would either flag every
large resident model permanently or hide a tenant next to one. Two bounds keep the certain and the
possible cases apart.

### Policy for out-of-band GPU tenants (proposed; owner approval pending, gate E)

A process that holds GPU memory on the M5 outside `home-gateway.service` / llama-swap is an
out-of-band tenant. Such a tenant **either holds the durable GPU lease and is counted against the
host budget, or does not run**:

1. **Leased and counted.** A transient tenant (benchmark, calibration, controlled-evaluation unit)
   runs only inside an owner-approved envelope, holds the canonical GPU lease (`gpu` CLI /
   maintenance window) for its whole lifetime, and declares its peak in the envelope so admission
   and the operator can count it.
2. **Long-lived tenants are not allowed.** No always-on model server, embedding daemon, or desktop
   application may keep GPU memory resident outside the model service. A model it needs is added to
   the llama-swap roster instead, where admission, budgets, and residency diagnostics cover it.
3. **Detection and response.** `gpuAttribution.exceedsBaseline=true` (or
   `inUseWhileNothingResident=true`) outside an active lease or envelope is an incident: the
   operator identifies the tenant on the host, stops it or brings it under rule 1, and records the
   resolution in the private operations tracker, not in this repository.

**Why:** GPU memory that admission cannot see makes every budget wrong in the unsafe direction;
an earlier host OOM (INFER-350) had exactly this as a contributing cause.

**Why not:** (a) *subtract the unattributed amount from admission now* — without calibrated
budgets the figure is too wide and would refuse fitting starts; deferred to INFER-352. (b) *expose
the tenant's process name or command line* — that leaks host-private detail through a
monitor-readable surface; the operator already has shell access to identify it. (c) *allow
long-lived tenants with a static declared budget* — a declaration cannot be verified and drifts
silently; the roster path gives the same capability with measured evidence.

## Retention & rotation

`request_log` and `owner_request_log` are unbounded by default. Suggested operator hygiene:

- **`request_log` (metadata):** keep ~90 days; it is small and content-blind. Prune with e.g.
  `DELETE FROM request_log WHERE ts < (strftime('%s','now')-90*86400)*1000;` on a cron/`VACUUM`.
- **`owner_request_log` (content):** the most sensitive table — keep the shortest window you find
  useful (e.g. 30 days) or set `HOMESERVER_OWNER_REQUEST_LOG=off` if you don't need content capture.
  Prune by `ts` and `VACUUM`.
- **`adoption_evidence` (content-blind):** the canonical retention registry enforces its
  predeclared 90-day trial window; it has no per-user value to join.
- Back up the eval DB (`EVAL_DB_PATH`, default `./data/eval.db`) like any private dataset; it
  contains your own content in `owner_request_log`.
