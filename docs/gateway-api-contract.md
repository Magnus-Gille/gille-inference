# Home-server Gateway — JSON API Contract

**Status:** stable reference for the BosGame M5 home-server gateway.
**Audience:** Hugin's macro-router (the M5 runtime/executor), Heimdall's inference-observability collector, and any LAN client.
**Source of truth:** `src/homeserver/gateway.ts` (routing), `src/homeserver/learning-task-contract.ts` (LearningTaskContract preflight/stamp/echo), `src/homeserver/review-bounded.ts` (review-lane capability preflight, #74), `src/homeserver/ledger.ts` (`/ledger`), `src/homeserver/model-admin.ts` (`/models`, `/admin/*` entry point — uses `llamaswap-admin.ts`; the deprecated LM Studio adapter has been removed), `src/homeserver/errors.ts` (envelopes). This doc is derived from those files — if they change, update this doc in the same PR.

Per **ADR-004** (`docs/adr-004-m5-routing-ownership.md`): Hugin owns *macro*-routing (which node), the home-server gateway owns *micro*-routing + external admission, `ledger.ts` is the single capability KB (read via `/ledger`), and nightly local sub-tasks route through `/delegate`.

---

## Base & transport

- **Base URL:** `http://<m5-host>:8080`. The gateway binds via `HOMESERVER_HOST` (default `127.0.0.1`) and `HOMESERVER_PORT` (default `8080`). On the M5 this is the single runtime entry Hugin macro-routes to. (Clients such as Hugin's executor point at it via their own `HOMESERVER_GATEWAY_URL` — that is a client-side var, *not* read by the gateway.)
- **Authenticated harness bases:** `eval "$(m5-auth --env)"` exports `M5_GATEWAY_URL` at the gateway root and `M5_OPENAI_BASE_URL` at that root plus `/v1`; it also retains `M5_BASE_URL` as an OpenAI-base compatibility alias. Public mode requires at least one of those base variables to be explicitly configured and fails before Keychain access when none is set; it never guesses a loopback public route. The helper also refuses empty or inconsistent overrides before reading the token: after trailing-slash normalization, the OpenAI base must equal the gateway root plus `/v1`. Compose routes exactly as `"$M5_GATEWAY_URL/delegate"`, `"$M5_GATEWAY_URL/ledger"`, and `"$M5_OPENAI_BASE_URL/chat/completions"`. Do not append `/delegate` or `/ledger` to either OpenAI-base variable: that produces the non-route `/v1/delegate` or `/v1/ledger`. `--tailnet` changes both bases to the authenticated tailnet gateway, never to loopback. Before a consequential call, `m5-auth --check` (or `m5-auth --check --tailnet`) performs a non-emitting authenticated preflight; see the rotation and recovery runbook in [`../deploy/README.md`](../deploy/README.md#credential-preflight-and-owner-recovery).

| Supplied environment | Result |
|---|---|
| `M5_GATEWAY_URL` only | Derives `M5_OPENAI_BASE_URL=$M5_GATEWAY_URL/v1`. |
| `M5_OPENAI_BASE_URL` only | Derives the gateway root by removing its final `/v1`. |
| Legacy `M5_BASE_URL` only | Treats it as the OpenAI base and derives the gateway root. |
| Both first-class variables | Requires `M5_OPENAI_BASE_URL=$M5_GATEWAY_URL/v1`. |
| Empty, path/query/fragment gateway, non-HTTP(S) gateway, or an inconsistent pair | Fails closed before reading or emitting the bearer token. |
- **Bind / authentication:** a keyless gateway may bind loopback for local setup, but every protected route always requires a valid bearer credential, including when the keystore is empty or the last key is revoked or expires. A non-loopback bind still fails startup with no configured or minted key. Mint the first credential directly through the local CLI; new owner keys default to `agent`, so pass `--scope admin` when HTTP operator routes are required. There is no anonymous HTTP bootstrap route.
- **Content type:** `application/json` for all bodies and responses (except `/v1/chat/completions` streaming, which is `text/event-stream`, and the render lane's `GET /v1/render/jobs/{id}/log` (`text/plain`) and `GET /v1/render/jobs/{id}/result` (`application/x-tar`), and `POST /v1/audio/speech`, which answers `audio/wav`).
- **Public HTTPS edge client contract (`INFER-786`, `INFER-787`):**
  - **Explicit `User-Agent` (`INFER-786`):** The public HTTPS tunnel endpoint behind Cloudflare/edge WAF rejects Python stdlib `urllib`'s default `Python-urllib/*` `User-Agent` with `HTTP 403`. Python `urllib` clients targeting the public HTTPS gateway MUST send an explicit `User-Agent` header (e.g. `<client-name>/<version>`).
  - **`HTTPS_PROXY` & no-redirect (`INFER-787`):** Python `urllib` clients that disable proxies (`ProxyHandler({})`) for local LAN or loopback `http://` endpoints should honor `https_proxy`/`HTTPS_PROXY` (lowercase `https_proxy` takes precedence, and an explicit empty `https_proxy=""` clears `HTTPS_PROXY`, matching `urllib`/`curl`) via an explicit `{"https": <proxy>}` proxy map only when targeting a non-loopback `https://` gateway URL from a proxied sandbox (keeping `ProxyHandler({})` for `http://` and loopback `https://`), while ALWAYS preserving a no-redirect handler so bearer tokens are never forwarded across redirects. **Stdlib limitation:** Python `urllib.request.ProxyHandler` only supports `http://` CONNECT proxies and silently downgrades `https://` or non-HTTP proxy URLs (such as `socks5://`) to plaintext TCP `CONNECT` (exposing any `Proxy-Authorization` header in cleartext); clients MUST fail closed unless the configured proxy URL scheme is `http://`.

## Auth model

Per-key Bearer tokens (`Authorization: Bearer <key>`), hashed in the keystore, each with a
privacy/admission tier, route scope, and model allow-list:

| Dimension | Value | Meaning |
|---|---|---|
| Tier | `owner` | Deliberate owner-content logging (per-call opt-out: see below) and owner-priority admission. |
| Tier | `guest` | Content-blind guest admission; cannot carry privileged scopes. |
| Scope | `admin` | Operator routes plus agent/inference surfaces. Explicit for new keys; legacy null-scope owner rows retain it compatibly. |
| Scope | `agent` | `ask` + `code_loop` and ordinary owner inference, but never `/delegate`, `/admin/*`, or `/ledger`. |
| Scope | `ask` | Owner tier only (INFER-450). MCP `ask` and `ask_batch` plus the read-only helpers `list_models`, `model_status`, `tokenize`; and the preflight reads `GET /portal/me`, `GET /portal/capture-policy`, `GET /v1/models`, `GET /healthz`. Enforced as a closed route allow-list (every other route, including `/v1/chat/completions`, returns `403 route_not_allowed`), and per MCP tool: `tools/list` omits, and `tools/call` answers the unknown-tool error for, `code_loop_*` and `record_adoption_evidence`; `ask.files` is rejected and not advertised unless the operator granted that exact key file roots with `keys files` (INFER-524; the roots only narrow `HOMESERVER_BLIND_CONTEXT_ROOTS`, and rotation drops the grant); `ask_batch` (INFER-525) is available because every task runs through `ask`; the asynchronous job tools `submit_batch`, `job_status`, `job_result`, `job_cancel` and `list_jobs` (INFER-573) are available on the same grounds, each job bound to the exact submitting key or OAuth grant; no execution-feedback handle. The read-only `host_snapshot` tool (INFER-594) is never available to a bare `ask` key (so `keys restrict` to `ask` cannot add it); only an owner-consented connector sign-in whose OAuth grant id is listed in `HOMESERVER_HOST_SNAPSHOT_OAUTH_GRANTS` gets it, whatever its backing key's owner scope, so narrowing never adds access. Otherwise it is omitted and unknown-tool-shaped. Intended for an unprivileged on-box agent account. `ask` keys are owner tier: prompts enter the owner content log and get owner-priority admission, so always mint them with `--models` and credit/quota limits. A gateway older than this scope reads the stored value as owner `inference`; run `keys revoke --scope ask --confirm` before any rollback below this version. |
| Scope | `inference` | Ordinary inference only. Legacy guest-key default. |
| Scope | `monitor` | Read-only `GET /healthz`, `/models*`, `/metrics`, `/ledger*`, `/ops/summary`, and `/ops/queue`; no inference or mutation. |
| Scope | `render` | Guest or owner (INFER-562). The krutrok render lane only: `POST /v1/render/jobs`, `GET /v1/render/jobs/{id}`, `GET …/log?offset=N`, `POST …/cancel`, `GET …/result`, plus `GET /healthz`. Closed route allow-list: every other route, including `/portal/*`, `/v1/models` and `/mcp`, returns `403 route_not_allowed`. A key sees only the jobs it submitted. Off unless `HOMESERVER_RENDER_JOBS=on`. A gateway older than this scope reads the stored value as `inference`; run `keys revoke --scope render --confirm` against the live keystore before any rollback below this version (deploy/README.md "Rollback"). API: `src/homeserver/README.md`. |
| Scope | `tts` | Guest or owner (INFER-706), at most 90 days. `POST /v1/audio/speech` and `GET /healthz` only. Closed route allow-list: every other route returns `403 route_not_allowed`. A gateway older than this scope reads the stored value as `inference`, so revoke active ones (`keys revoke --scope tts --confirm`) before a rollback below this version. |
| Scope | `maintenance` | Owner tier only (INFER-341), at most 24 hours. What the operator runners call: `GET` and `POST /admin/maintenance/window`, `GET /admin/models/grant-only`, `DELETE /admin/keys/{its own alias}` and `GET /healthz`. Closed route allow-list; it can never create a key. A gateway older than this scope reads the stored value as owner `inference`, so revoke active ones (`keys revoke --scope maintenance`) before a rollback below this version. |

Tier does not imply admin authority. New owner credentials default to `agent`; admin must be
explicit. New credentials are lifetime-bounded (admin 30 days, agent and ask 90 days, inference/monitor
365 days). Existing owner rows without a stored scope resolve compatibly to `admin` so they can be
migrated through the staged lifecycle in `docs/credential-lifecycle-runbook.md`.

Legacy static environment keys (`HOMESERVER_ADMIN_API_KEYS`, `HOMESERVER_API_KEYS`,
`HOMESERVER_MONITOR_API_KEYS`) have no expiry or revocation. `HOMESERVER_DISABLE_STATIC_KEYS`
(default off, so behaviour is unchanged) switches them off: `on` disables all three lists, or a
comma-separated subset of `admin,user,monitor` disables those. A disabled static key resolves to
no principal, so protected routes return `401 invalid_api_key`, identical to an unknown token;
minted keys are unaffected. An invalid value aborts startup without echoing it. Startup logs one
content-free line with the switch state and the configured counts per list. Lists that are
disabled do not count as configured keys for the non-loopback bind check. A value configured in
several lists is refused when any list containing it is disabled (startup logs a count-only
warning about such overlap). The switch is read through the same environment/`.env` path as the
lists. `resolvePrincipal` is the only consumer of the static lists, so `/mcp`, `/metrics`,
`/portal/*` and every other route inherit the switch.

Operator-only CLI (no HTTP surface): `keys inventory [--static|--plan] [--json]` reports static
counts and a per-key migration worksheet; `keys restrict --alias A [--scope X] [--expires-in S]
[--dry-run]` narrows a minted key in place. Narrowing order: `admin` to `agent`/`ask`/`inference`/
`monitor`, `agent` to `ask`/`inference`, and `inference` to `ask` (owner-tier only); nothing else, and expiry may only be set or shortened
within the resulting scope's maximum lifetime.

Quotas (sliding-window RPM/TPM + daily budget) are enforced per key → `429`. Error messages name the request units already metered by each route: chat/MCP use tokens, transcription uses worst-case audio-seconds, and image generation uses image units. On post-call reconciliation for `owner`-tier chat and MCP `ask` calls that report real token usage, backend-confirmed prefix-cached prompt tokens (`usage.prompt_tokens_details.cached_tokens`, `usage.cache_read_input_tokens`, or `timings.cache_n`, bounded by prompt tokens and never discounting completion tokens) are refunded from the 60s in-memory TPM sliding window while RPM, daily budgets, lifetime credits, metrics, and guest TPM stay unchanged (`INFER-784`). Shared static-tier buckets retain their existing shared accounting across callers and routes. Owner-preempts-guest admission for the serial GPU → `503` + `Retry-After`.

Audio transcription has a separate non-queuing upload-memory bound before multipart buffering: at most two active audio handlers process-wide, at most one guest handler process-wide (leaving one slot available to owner traffic), and at most `min(2, key.maxParallel)` per authenticated alias. Saturated uploads receive `503 server_busy` with `Retry-After`; no body is buffered and no credit, quota, or GPU admission is reserved. Restricted keys without canonical `whisper-1` access are rejected before reading the multipart body because all accepted Whisper aliases route to that one backend model.

## Per-call content-capture opt-out (#487)

Owner traffic is content-logged by default (`owner_request_log`, the capability-ledger prompt
excerpt, code_loop durable results). A caller handling Restricted material can opt out **per call**:

| Surface | How to opt out | Echo when honoured |
|---|---|---|
| `POST /v1/chat/completions` | header `X-Content-Capture: none` (case-insensitive) | response header `X-Content-Capture: suppressed` |
| `POST /mcp` → `ask` | argument `content_capture: "none"`, or the header on the `/mcp` POST | `_meta.content_capture: "suppressed"` on success, truncation and failure |
| `POST /mcp` → `code_loop_start` | argument `content_capture: "none"`, or the header on the `/mcp` POST | top-level `content_capture: "suppressed"` on the start (and recovered start) response |

`"none"` is the only accepted value. Any other value, a duplicated header, or a malformed argument
is rejected (`400 invalid_request_error`, `param: "x-content-capture"`, or an MCP tool error /
`invalid-request` refusal) before any inference; the bad value and the request body are never
echoed. Omitting the field keeps today's behaviour byte-for-byte.

When honoured, the gateway persists **metadata only**:

- `owner_request_log` still gets a row per call (alias, model, route, timings, token counts,
  outcome) with `messages_json = ""`, `completion = ""` and `content_capture = 'suppressed'`. This
  holds on every outcome, including streaming `stream_failed` / `client_closed` / `degenerate`.
  `owner-log.ts` discards content for a suppressed row itself, whichever call site writes it.
- The capability ledger (`delegations`) keeps its task-type/model/outcome/token row with
  `prompt_excerpt = NULL`, `prompt_hash = 'suppressed'` and `content_capture = 'suppressed'`.
- Harvest and replay readers (`scripts/gate-chat-replay.ts` → `harvest-verdicts`,
  `replay-gate-experiment`, `gate-shadow-measure`) and the task-exposure startup backfill exclude
  suppressed rows explicitly.
- `code_loop`: every per-turn `/v1/chat/completions` call is stamped `X-Content-Capture: none` by
  the confined relay (an agent-supplied value is always stripped, so the caged agent cannot choose
  capture either way); the ledger row is metadata-only; the durable run record never stores
  `result` (the store forces `null` on every write); the result is held **in memory only** until
  the 24 h TTL or a gateway restart, after which `code_loop_result` reports
  `terminal result unavailable after restart`; the sandbox and host-side Git index are deleted as
  soon as cleanup of the transient unit is proved (the sweep reclaims a suppressed sandbox without
  waiting for the TTL if cleanup was pending). Seed files exist on disk only while the job runs.
  `content_capture` is part of the `client_run_id` request fingerprint, so a suppressed retry never
  recovers a content-capturing run or vice versa. A suppressed run's `request_fingerprint` is a
  keyed `hmac-sha256:<key id>:<hex>` (the plain `sha256:` form would be a guess-confirmable digest
  of the instruction and seed files); after a key rotation a suppressed retry conflicts rather than
  recovers. `content_capture: "none"` cannot be combined with `learning_task_stamp` (its durable
  echo must reproduce the stamp's plain digest) and is refused. A runtime that cannot stamp
  per-turn calls (confinement `off`) refuses with `content-capture-unsupported` before any
  admission or write.

Still recorded (no prompt or completion text): the content-blind `request_log`, metrics, and a
**keyed** task-exposure fingerprint (`docs/task-exposure-contract.md`). A suppressed call never
stores an unkeyed digest of its prompt — a short Restricted prompt (an identity number) would be
brute-forceable from a plain SHA-256. The registry stores
`HMAC-SHA256(key, "task-exposure-v1\0" + <trim-utf8-sha256-v1 hex digest>)` under
`fingerprint_version = "trim-utf8-sha256-hmac-v1:<key id>"`, for the rendered prompt and for any
stamp-supplied canonical digest. The key is gateway-held (`HOMESERVER_EXPOSURE_FINGERPRINT_KEY`,
≥ 32 bytes, private environment only, never in Git, the database or logs). Lookups derive the
same value in memory, so exam-contamination checks still match suppressed calls.

**Missing key ⇒ fail closed (refuse).** Without a valid key the gateway does not advertise the
opt-out and refuses every request for it (`400 invalid_request_error` on HTTP, `_meta.m5_code:
"content_capture_unavailable"` on `ask`, `content-capture-unsupported` on `code_loop_start`)
before any inference; it never falls back to an unkeyed digest. Key provisioning is a deploy step
(`deploy/README.md`). After a key rotation, rows written under the old key cannot be compared:
lookups then report `coverage.keyed_fingerprints.unmatchable_rows_present: true`,
`coverage_complete: false` and `unseen_claim_supported: false`, never a silent "fresh".

Surfaces that cannot honour the opt-out **refuse** it rather than capture content: any other
non-read request carrying `X-Content-Capture: none` (`/delegate`, `/v1/embeddings`,
`/v1/systemone`, `/v1/audio/transcriptions`, `/v1/audio/speech`, `/v1/images/generations`, admin routes, …) gets
`400 invalid_request_error` (`param: "x-content-capture"`) and is not processed. `GET`/`HEAD`
requests ignore the header. Guest keys are content-blind already; the header is accepted and
echoed for them.

**Preflight.** When the key is provisioned, `GET /portal/me` returns
`contentCaptureOptOut: "content-capture-none-v1"` for every authenticated key, and `tools/list` advertises `content_capture` (`enum: ["none"]`) on `ask` and
`code_loop_start`. An older gateway silently ignores the unknown argument or header, so a caller must
check one of these before sending Restricted content; the m5 client and stdio bridge do this
automatically. This is a per-call capability advertisement; the effective-capture policy is below.

**Effective capture preflight (`GET /portal/capture-policy`, INFER-344).** Authenticated, read-only,
`Cache-Control: no-store`, content-free, and available to every scope except `monitor`, `render`, `tts` and `maintenance` (including
the closed `ask` allow-list). It reports what the gateway would persist for the *calling* principal
and never reads logs, keystore rows, paths or backend configuration. It is computed from the same
`shouldCaptureOwnerContent` decision the runtime routes use, so it cannot drift from behaviour.

```json
{ "contract": "capture-policy-v1", "observed_at": "2026-11-17T00:00:00.000Z", "policy_id": "<16 hex>",
  "principal": { "tier": "owner", "scope": "agent" },
  "routes": { "chat": { "available": true, "capture": "content",
    "retention": { "horizon_days": "unknown", "declared_days": 30 }, "per_call_opt_out": true },
    "ask": {}, "code_loop": {}, "delegate": {}, "embeddings": {} } }
```

- `capture`: `content` (request/response content persisted), `metadata_only` (content-blind
  telemetry only), or `none` (no durable per-request record: only a guest with the request log and
  the access log both off; an owner call always leaves content-blind exposure digests). `ask`
  reports `content` for any minted owner key even with the owner log off, because the capability
  ledger keeps a prompt excerpt. Tier and scope are reported
  separately: scope decides `available`, tier/key decides `capture`. Guests and legacy static admin
  keys are never `content`.
- `retention.horizon_days` is `"unknown"` whenever anything is persisted: the gateway does not
  enforce a window itself (pruning is an operator job), so a capturing or metadata route is never
  presented as non-retaining. `declared_days` is the documented target from the retention registry
  (or `null`), not a guarantee. `"not_applicable"` appears only with `capture: "none"`.
- `per_call_opt_out` is `true` only where `X-Content-Capture: none` / `content_capture:"none"` is
  honoured for this caller and route, and the gateway key is provisioned.
- `observed_at` and `policy_id` (a hash of the inputs that change the answer) identify the snapshot;
  re-fetch rather than caching it. Observing a policy is not authorization to process data under it.

Only the listed route classes are described; other content-capturing surfaces (audio, image
owner-log capture) are not covered by this response and must not be inferred from `chat`.

Ordinary client preflight: call `GET /portal/capture-policy` with the key you will use, check the
entry for the route you intend to call, and send Restricted content only if `capture` is acceptable
or `per_call_opt_out` is `true` and you send the opt-out. Needs no admin log access and no inference.

## Error envelope (OpenAI-shaped)

**Every inference and auth error path** uses an `errors.ts` envelope so OpenAI-SDK clients parse them natively:

```json
{ "error": { "message": "<human text>", "type": "<error_type>", "code": "<machine_code>", "param": "<field|null>" } }
```

A few **protocol/admin** endpoints intentionally keep their own structured shapes: `/admin/models/{load,unload,download}` return the backend `{ ok, message, … }` result (raw backend detail stays server-side), `GET /mcp` returns a JSON-RPC-style `405`, and `/portal/stats` returns a minimal `{ error: { code, message } }`. These are not part of the OpenAI inference surface.

| HTTP | Typical `code` | Cause |
|------|----------------|-------|
| 400 | `invalid_request_error`, `model_not_found` | Missing/invalid body field; **malformed JSON body**; unknown model; **malformed percent-encoding in a decoded path segment** (`/ledger/{id}`, `/v1/images/generations/jobs/{id}`, `/admin/keys/{alias}`) — a decode failure is a client-input error, not a missing resource, so it 400s rather than 404ing or 500ing (#229) |
| 401 | `invalid_api_key` | Missing/unknown Bearer key |
| 403 | `route_not_allowed` (guest → `/delegate`; non-admin scope → `/admin/*` or `/ledger`), `model_not_allowed` (a key's model allow-list on chat) | Scope/tier/route or model not permitted |
| 404 | `not_found` | Unknown route / no such resource |
| 409 | `learning_task_conflict`, `reviewer_usefulness_conflict` | A stamped request reuses an admitted idempotency, task-attempt, or request identity; OR a reviewer-usefulness write failed closed because the row is the wrong task type, shadow/current-ineligible, lacks a verifier, or is already recorded differently |
| 413 | `payload_too_large` | Request body exceeds the size cap |
| 429 | `rate_limit_exceeded` | RPM/TPM/daily budget exceeded. The message names whether the limit is per-key or shared static-tier and gives a plain-language rate/window plus retry or UTC-day reset delay. TPM/daily messages use the route's metered units: tokens for chat/MCP, worst-case audio-seconds for transcription, and requested image units for image generation. `error.quota.requested` is the corresponding pre-admission estimate/count; machine quota values, header limits, resets, and accounting retain the existing quota behavior. Shared static-tier buckets keep their existing shared accounting. A zero-RPM allowance requires the gateway operator to restore capacity; waiting does not restore it. `error.quota` carries `{reason,scope,window,limit,requested,counted:false,retry_after_seconds}`; isolated keys also carry `used_before`, while shared buckets omit it. `X-RateLimit-Limit` is the rejected dimension's limit (including the daily limit for daily failures). `Retry-After` and `X-RateLimit-Reset` retain the quota engine's relative retry delay: next rolling-window event expiry for RPM/TPM, UTC midnight for daily, or the existing one-second delay for an empty zero-RPM bucket. `X-RateLimit-Remaining` is emitted only for isolated key buckets; it is omitted for shared static-tier buckets to avoid exposing other consumers' usage. |
| 502 | `upstream_unavailable` | Model backend refused/reset the connection, OR returned a **non-404 error** (its status + body are normalized, never echoed — they can carry internal detail). On M5 chat completions `error.upstream_reason` says what the gateway observed: `connection_failed` (never connected, so nothing ran), `connection_lost` (the backend dropped the request; a crash, restart and unload look the same from here) or `backend_error` (it answered with an error status) |
| 503 | `server_busy` (backend) | M5 chat completions and SystemOne: the backend answered but could not take the request now (backend 503; on chat also 429), for example while it loads a model. `busy_reason: "upstream_busy"` + `Retry-After`; billed `0` and not counted by the chat model backoff |
| 502 | `upstream_model_mismatch` | (`HOMESERVER_SERVED_MODEL_IDENTITY=enforce` only) The backend answered, but its reported `model` is neither the requested roster ID nor an operator-declared alias of it (INFER-343). Response withheld, billed `0`; `param:"model"`; the served identity is never echoed (it can be a private path). Retrying will not help until the operator fixes the served identity. See "Served model identity". |
| 503 | `server_busy` (admission) | Guest rejected because the serial GPU is at capacity (e.g. owner preemption) or its per-key `max_parallel` is full, maintenance fence is engaged, owner hit immediate `key_parallel_cap` (`max_parallel <= 0`, failed live lookup, or missing/empty `keyId`), or the owner queue timed out on global capacity or per-key `max_parallel`; client should retry after `Retry-After` seconds |
| 503 | `model_temporarily_unavailable` | Three eligible backend failures for one minted key/known model within 60s opened a fixed 30s cooldown. `Retry-After` and `error.backoff {scope:"key_model", retry_after_seconds, unavailable_until}` identify the refusal; no new quota/credit reservation or backend call. Other keys/models and legacy static policy are unaffected; underlying cause remains unknown. |
| 503 | `insufficient_memory` | Whole-host memory admission (opt-in, `enforce` mode only): the host cannot afford starting the requested non-resident model now, or another model start of undeclared size is in progress, or admission was busy deciding other starts and could not decide this one within its 750 ms deadline (no memory was measured; the message says so, and the log reason is `admission_busy`); carries `Retry-After`; nothing reached the backend and nothing was billed |
| 503 | `m5_memory_busy` | Whole-host memory admission while batch jobs from the M5 job queue (`m5-jobd`, INFER-604) are running or their state is unknown, with `HOMESERVER_HOST_MEMORY_JOB_ENFORCE=on`: any refusal of a model start is enforced, even in `shadow`. `Retry-After` is the earliest job deadline clamped to 5–600 s (else the configured retry); `Cache-Control: no-store`; `param:null`. Resident models are unaffected. Nothing reached the backend and nothing was billed. Retryable. |
| 503 | `memory_admission_unavailable` | Whole-host memory admission (opt-in, `enforce` mode only) cannot decide (no declared budget for the model, or host memory unreadable); no `Retry-After`, retrying will not help until the operator fixes it |
| 504 | `upstream_timeout` | Backend exceeded the call timeout (often a cold model load); carries `Retry-After` |
| 500 | `internal_error` | Uniform envelope; raw detail (SQLite/stack) is logged server-side, never leaked |

**502 and 504 on the public route (INFER-804).** Cloudflare replaces the body of an origin 502 or 504
with its own error page. A request that arrives through Cloudflare (header `cf-ray`) therefore gets
**503** with the same JSON body, and the real status in the header `X-Gille-Status`. Branch on
`error.code`, not on the status: `upstream_unavailable`, `upstream_timeout` and
`upstream_model_mismatch` keep their meaning. The
tailnet route still answers 502 and 504. A Cloudflare page without JSON now means that the tunnel or
the gateway itself did not answer.

Mid-stream failures (`stream:true`) cannot change the already-sent `200`; the gateway emits a terminal `data: {"error":{…,"code":"upstream_error"}}` frame then `data: [DONE]` so clients detect truncation. A stream that closes cleanly without a finish reason or a `[DONE]` marker, or that carries a backend error frame, is failed too: same terminal frame, billed `0` (INFER-640). A **client disconnect** mid-call aborts the upstream generation (the GPU is freed) and is billed `0` — recorded as the content-blind `client_closed` outcome. See `docs/errors.md` for the full user-facing table.

#### Keepalive while a streaming call waits (INFER-793)

Cloudflare answers HTTP 524 when a response stays silent for about 100 seconds, which queueing, a
model load or a long prefill can exceed. For `POST /v1/chat/completions` with `stream:true` that
arrived through Cloudflare (a `CF-Ray` or `CF-Connecting-IP` header from a trusted proxy peer), the gateway therefore:

- sends nothing for the first `HOMESERVER_SSE_KEEPALIVE_AFTER_MS` (default 80 s). Every error in that
  time keeps its real HTTP status, headers and `Retry-After`;
- then answers `200` with `Content-Type: text/event-stream` and the SSE comment `: keepalive`, and
  repeats the comment after each `HOMESERVER_SSE_KEEPALIVE_INTERVAL_MS` (default 15 s) of silence,
  also between events of a running stream. SSE clients ignore comment lines;
- sends a later error as the last event, because the status is already on the wire. It is the normal
  envelope plus the status and wait the headers would have carried, followed by `data: [DONE]`:

```
data: {"error":{"message":"…","type":"server_error","code":"server_busy","param":null,"busy_reason":"owner_queue_timeout","status":503,"retry_after_seconds":2}}
```

`error.status` is always present on such an event; `error.retry_after_seconds` only when the error
has a `Retry-After`. Treat them exactly like the HTTP status and header: a client that retries only
on HTTP status does not see this error, but without the keepalive it would have received a 524 with
no wait at all. Billing is the same as for the HTTP error, and the request log records the error
status, not the `200`. A failure of the model's own stream after it started keeps the frame
described under mid-stream failures above, without `error.status`. Requests that do not pass
Cloudflare, non-streaming requests and MCP are unchanged.

### Admission queue and `503 server_busy`

- **Queueing:** Owner-lane requests that hit global capacity (`HOMESERVER_MAX_INFLIGHT`) or their own positive, tracked per-key `max_parallel` cap wait in a bounded queue (FIFO within each key) up to `HOMESERVER_OWNER_QUEUE_MAX_MS` (code default `5000` ms). While one key is capped, other keys proceed immediately whenever global slots are free. Guest requests never queue and receive an immediate `503 server_busy`, except for a decision model with its own slot (`HOMESERVER_RESIDENT_LANE_MODEL`, INFER-746): there a guest may wait up to `HOMESERVER_RESIDENT_LANE_QUEUE_MS` (default 10 s, at most 8 guests at once and at most `max_parallel` per key) before it gets `at_capacity`, or `key_parallel_cap` when its own key was the reason. `GET /admin/maintenance` adds that slot to `inflight` and `maxInflight` from the first such request on. Owners with `max_parallel <= 0`, a missing/empty `keyId`, or a failed live cap lookup also reject immediately as `key_parallel_cap`. Disconnecting while queued removes the waiter without consuming a slot or counting a refusal.
- **Timeout and `Retry-After`:** When a queued owner exceeds `HOMESERVER_OWNER_QUEUE_MAX_MS` (waiting on either a global slot or its per-key `max_parallel` cap), the gateway removes the waiter, records `owner_queue_timeout`, and returns `503 server_busy` with `Retry-After: HOMESERVER_BUSY_RETRY_AFTER_S`: the caller has already waited the whole bound, and a retry waits in the queue again. Other rejections return `Retry-After: HOMESERVER_BUSY_RETRY_AFTER_S` (guest at capacity, failed live cap lookup, or an already-queued owner evicted at drain time because its live cap dropped to `<= 0`), `Retry-After: max(1, ceil(HOMESERVER_OWNER_QUEUE_MAX_MS / 1000))` (owner `max_parallel <= 0` or missing/empty `keyId` at cap), `Retry-After: 1` (guest per-key cap), `Retry-After: HOMESERVER_MAINTENANCE_RETRY_AFTER_S` (maintenance), or the remaining time of a model hold, at most 900 s (`model_hold`).
- **Growing `Retry-After`:** For a guest's `at_capacity` and `key_parallel_cap`, the values above are the first answer. While the same minted key keeps being refused, the wait becomes as long as the refusals have lasted so far, up to 30 s (or the configured value, if higher). It starts over when a request from the key is admitted, or after 90 s without a refusal. It is advice, not an estimate of when a slot opens (the gateway cannot know that) and not a block: an early retry is judged like any other. Shared static keys always get the first value, so that one caller cannot see another's refusals.
- **Message:** `error.message` (and the MCP text) says why the request was refused, that the request itself is fine, and how many seconds to wait, because many harnesses show only the text. The wording may change; decide on `busy_reason`.
- **Machine-readable fields:** HTTP clients receive the OpenAI error envelope (`error.code: "server_busy"`), `Cache-Control: no-store`, the `Retry-After` header, and a closed content-blind `error.busy_reason` (`"maintenance" | "model_hold" | "key_parallel_cap" | "at_capacity" | "owner_queue_timeout" | "lane_busy" | "upstream_busy"`). The full holder/queue occupancy view remains admin-only on `GET /admin/admission` (`rejections.byReason` also tracks `memory_admission`, `gpu_lease`, `job_key_limit`, and `job_gateway_limit`), and Prometheus `homeserver_admission_rejections_total{lane}` counts refusals by lane. MCP `ask` returns `code: "server_busy"`, `_meta.retryable: true`, and `_meta.retry_after_seconds`, plus `_meta.busy_reason` with the same values as HTTP (also on `tokenize`). For `model_hold` the message gives the latest end time; the hold can last for hours, so do not poll it. Async ask jobs report it at once as that item's error.
- **Recommended client retry:** Treat `503 server_busy` as retryable backpressure (nothing ran and nothing was billed). Use a bounded retry budget with backoff starting at `Retry-After`, jitter, and an overall caller deadline; if a key repeatedly hits `busy_reason: "owner_queue_timeout"` or `"key_parallel_cap"`, reduce client/harness subagent concurrency (with `max_parallel: 1`, a harness cannot run parallel requests on one key) or raise `max_parallel` via `keys limits` / `POST /admin/keys/limits`. Before dispatching work, MCP callers can read `model_status.occupancy` (`slot_free`, `slots_max`, `slots_in_use`, `queued`, `maintenance`, `model_in_flight`, `caller_key_in_flight`, `caller_key_queued`, `caller_key_holds_slot`, `caller_key_oldest_inflight_ms`) to see whether slots are free without triggering inference or exposing other callers' aliases. Guest callers receive `null` for `slots_max`, `slots_in_use`, `queued`, and `model_in_flight`, and only `"off" | "active"` for `maintenance` (owners also see `"model_hold"`), so they cannot observe owner activity or queue depth. `caller_key_*` tracks direct admitted requests only (async image worker jobs are counted in owner aggregate fields, not `caller_key_*`). Never blindly retry `402` or unknown post-dispatch/streaming outcomes.

---

## Served model identity (INFER-343)

The canonical model identity is the roster ID: the `id` advertised by authenticated `GET /v1/models`
(the llama-swap model key). llama-server fills a response's `model` with its own `--alias`, or with
the model file path/name when no alias is set, so the two can differ. The direct relay
(`POST /v1/chat/completions`, streaming and non-streaming) and MCP `ask` apply one rule to the
backend-reported `model`, against the requested roster ID:

| Backend `model` | Result |
|---|---|
| equals the requested roster ID | forwarded unchanged |
| listed as an alias **of that same roster ID** in `HOMESERVER_SERVED_MODEL_ALIASES` | rewritten to the roster ID in the non-streaming body and in **every** SSE frame that carries `model` |
| absent / `null` (provenance unavailable) | forwarded unchanged; the gateway never injects a model it did not observe |
| anything else (other string, empty, non-string, an alias declared for a different roster ID) | **mismatch**: handled per mode below |

`HOMESERVER_SERVED_MODEL_IDENTITY` selects the mismatch handling (invalid value aborts startup without echoing it):

| Mode | Match / declared alias | Mismatch |
|---|---|---|
| `shadow` (default) | verified; a declared alias is rewritten to the roster ID | passed through **unchanged** (never relabelled), not rejected, billed as normal; counted in `homeserver_served_model_mismatch_shadow_total{model}` (canonical requested model only, no served identity) |
| `enforce` | as above | fail closed: `502 upstream_model_mismatch`, billed `0`, request-log outcome `upstream_model_mismatch` |
| `off` | no inspection or rewrite at all | forwarded as before |

**Rollout:** deploy in `shadow`; watch `homeserver_served_model_mismatch_shadow_total` for the models that
need attention; start those backends with `--alias <roster-id>` or declare the pair in
`HOMESERVER_SERVED_MODEL_ALIASES`; when the counter stays flat, switch to `enforce`. Enforcing before
that turns every unaliased roster entry's `200` into a `502` (non-streaming) or a terminal
`upstream_model_mismatch` error frame (streaming).

In the default `shadow` mode an unaliased backend still returns its own model name, which may be a file
path, to every caller, guests included. That is pre-existing behaviour and persists until aliases are
set or `enforce` is on.

**What "the requested roster ID" means.** The check runs against the *canonical* request model, the same
value used for request-log and metric labels (`canonicalizeModelTrusted`): it is the requested string
only when that string is exactly a roster ID (key allow-list entry, or an entry of the trusted catalogue
built from `/v1/models`); anything else (different case, whitespace, a llama-swap alias spelling, or a
catalogue that is still cold or stale) canonicalizes to `unknown`. The identity check, the alias lookup
(keyed by roster ID) and the shadow metric label use that one canonical value, on the HTTP and MCP
paths alike. When it cannot be resolved the modes differ on purpose:

| Mode | Roster ID unresolved (cold/stale catalogue, unrecognised spelling) |
|---|---|
| `enforce` | **never forwards an unverified identity.** The check runs against the requested string exactly as sent: an exact match passes; an alias declared for that exact string passes and is rewritten to it; any other reported `model` fails closed like a mismatch (502 / terminal SSE frame / MCP `ok:false`, billed `0`); an absent `model` passes. With no usable requested string at all (e.g. `model:""` or an MCP call without one) nothing can be verified, so any present `model` fails closed and only an absent/null one passes (a request that omits `model` or sends a non-string never gets here: the gateway substitutes a server-chosen roster model first, or returns 403 for keys with an allow-list). Consequence: a request spelled differently from the roster ID is rejected unless the backend echoes that exact spelling. |
| `shadow` | check skipped and **not counted**, so unresolved requests never add false positives to the rollout signal. The response is forwarded unchanged. |
| `off` | not inspected. |

The gateway neither echoes the requested ID blindly nor accepts arbitrary returned IDs; only an explicit
`roster-id=served-identity` pair from configuration bridges the gap. Declare it with
`HOMESERVER_SERVED_MODEL_ALIASES="qwen3-30b-instruct=<name llama-server reports>"`: comma-separated pairs
split on the first `=`; repeat a roster ID for several served names; **served names containing a comma
cannot be declared** (start the backend with `--alias <roster-id>` instead, which is preferred and needs
no mapping). Malformed pairs abort startup without printing the value. After the catalogue first loads, the
gateway logs a warning naming each alias-map roster ID that is not in the roster (roster ID only; the
served value is never logged).

Behaviour by path (mismatch handling per mode above):

- **Non-streaming:** enforce returns `502 upstream_model_mismatch` (billed `0`; request-log outcome
  `upstream_model_mismatch`). A non-JSON-object 2xx body carries no identity claim and is unchanged.
- **Streaming:** the `200` and SSE headers are committed before the first frame, so enforce **stays `200`**
  and ends the stream with a terminal `data: {"error":{…,"code":"upstream_model_mismatch","param":"model"}}`
  frame (the same envelope as the non-streaming error) plus `data: [DONE]`. The offending event is never
  forwarded and the upstream is aborted (a recurrent model is poison-cleared like other gateway aborts);
  content from earlier events may already have been delivered when the mismatch appears on a later frame.
  The request log records status `200`, outcome `upstream_model_mismatch`, billed `0`.

  Events are assembled per the SSE spec (`data:` with or without a following space, any whitespace, CRLF,
  multi-line `data` joined with `\n`, event/id lines preserved). In enforce, a JSON-looking event that
  mentions `model` but cannot be parsed, or one whose pending size exceeds 1 MiB, is **unverifiable** and fails
  closed like a mismatch; in shadow it passes through and is counted once. Events with no `model` key,
  comments and `[DONE]` pass through byte-for-byte.
- **MCP `ask`:** applies the same rule to the backend response. A mismatch returns `isError:true`,
  `_meta.m5_code:"upstream_error"`, billed `0`; an absent `model` succeeds. `structuredContent.model` is
  the model string the caller requested, never the backend-reported value.
- **Discovery:** `/v1/models` lists the roster IDs (llama-swap model keys); this change does not alter it.
  Those IDs are the values a verified response carries.
- **Breaker / readiness:** `upstream_model_mismatch` does **not** count toward the per-key/model failure
  breaker (`model_temporarily_unavailable`, which counts only connection failures, timeouts and
  upstream 5xx). It does count as a `failed` gateway-readiness outcome. Shadow mismatches are only counted
  in the metric and leave readiness and the breaker untouched.
- **Diagnostics:** the error, request log, traces and metrics carry only the closed outcome/error-class
  names and the canonical requested roster ID, never the served identity, backend command, path,
  credentials or content.
- Out of scope: other relays (`/v1/systemone`, embeddings, `/delegate`, the Orin adapter, which sets its own model).

**`X-Served-Model` response header (INFER-648).** Successful `2xx` responses from
`POST /v1/chat/completions` carry `X-Served-Model`: on M5 it is the canonical trusted roster ID
(`rosterIdentityOf(lctx.model)`); on Orin (out of scope for INFER-343 identity) it is the configured
`cfg.orin.model` directly (trimmed, not routed through M5's `rosterIdentityOf`), emitted only when
non-empty and not `"unknown"` or `"none"`. It never echoes an untrusted client-supplied `model`
string, never emits `"unknown"` or `"none"`, and is omitted on errors, when the identity is
unknown/unresolved (e.g. cold catalogue or unrecognised spelling), when
`HOMESERVER_SERVED_MODEL_IDENTITY=off`, or on a non-streaming `shadow` mismatch. On streaming
responses the header is written before the first SSE byte, so a streaming `shadow` mismatch keeps
the header (it is the gateway's routed roster identity) and if a later frame triggers an `enforce`
mismatch, the terminal `upstream_model_mismatch` error frame controls. Unlike the JSON body's
`model` field, this header communicates the gateway's trusted roster identity up front rather than
mirroring backend omission.

**Per-request timing metadata (INFER-648).** `request_log` records nullable metadata-only timing
columns for `POST /v1/chat/completions` (streaming and non-streaming): `queue_wait_ms` (admission
queue wait when >5 ms), `prefill_ms` (`timings.prompt_ms`), `decode_ms` (`timings.predicted_ms`),
`prefill_tokens` (`timings.prompt_n`, newly evaluated prompt tokens — which may be smaller than
`prompt_tokens` on a prefix-cache hit), and `decode_tokens` (`timings.predicted_n`). For streaming
responses, `timings` are extracted best-effort from the final SSE frames. Invalid, negative,
non-finite, unsafe-integer (for token counts), or absent values are stored as `NULL`; `-0` is
normalized to `0`. No content is logged.

## Caller reliability observations

MCP `model_status` accepts exactly `{model:string}` for one granted ordinary model. It performs
read-only catalogue/running observations and returns `checked_at`, source,
`residency: resident | not_resident | unknown | unavailable`, `inference:not_checked`,
`loadable_now:unknown`, `protected:unknown`, `swap_cost_ms:null`, caller-only configured limits,
and current key/model backoff or null. Loading/unloading does not establish non-residency.
`activity` (INFER-376) answers the separate question whether the model is working:
`{state: active | idle | unknown, reason, coverage, active_count, observed_at}`, with the same
meaning as `activity` on `GET /models/residency` below. It is `null` for guest-tier callers (like
`occupancy.model_in_flight`) and for a model that is not loaded and has no admitted request.
`inference:not_checked` still says only that this tool ran no inference.
Limits expose scope (`key` or `shared_static_tier`), 60s RPM/TPM and UTC-day token budget,
`max_parallel`, `default_max_output_tokens` (effective completion cap when `max_tokens` is omitted),
and `max_output_tokens` (maximum completion cap for this caller and model, reflecting per-model
ceilings and unbudgeted owner uplift). Zero RPM or max parallel blocks; zero TPM/daily means
unlimited. Quota-accepted backend failures count toward RPM; quota refusals do not; token usage is
reconciled. No other caller usage, alias or key hash is returned. `list_models` retains its
existing output schema.

When MCP `ask` receives an upstream HTTP `503` or `429`, it returns `isError: true` with
`_meta.m5_code: "server_busy"`, `retryable: true`, `busy_reason: "upstream_busy"`, and
`retry_after_seconds` (matching HTTP `/v1/chat/completions`), drops the upstream body unread,
charges zero credits, and does not trip key/model failure backoff.

Validated MCP `ask` inference attempts include their correlation UUID in `_meta.request_id`, including failures.
Optional `require_resident: true` (boolean; advertised in `ask.inputSchema.properties`) re-checks the
backend running snapshot after admission (holding the slot) immediately before forwarding to
`/chat/completions`: if the model is not `ready`, it fails closed unbilled with
`isError: true`, `_meta.m5_code: "not_resident"`, `retryable: false`, and no backend chat request
(a failed running-snapshot observation fails closed unbilled with `_meta.m5_code: "upstream_error"`
and `reason: "upstream_connection_failed"`). When `hostMemoryAdmission` is active, residency is
checked before memory admission as well so a cold model never allocates a start lease. Omission
preserves existing behaviour.
A temporary refusal adds `m5_code:model_temporarily_unavailable`, `retryable:true`,
`retry_after_seconds:1..30`, and `backoff {scope:key_model, retry_after_seconds, unavailable_until}`.
The UUID identifies the distinct `/mcp/ask` request-log row, not the outer `/mcp` transport row.
Disabled/missing logging leaves correlation unresolvable; a UUID alone does not prove retention.

Client 1.5.5's default doctor never submits inference. An explicitly selected public/private
`doctor --probe-inference MODEL` makes one synthetic ask for at most 16 output tokens with a
30s inference bound. Only a completed, nontruncated ask is a successful probe. Its sanitized
result describes that route and attempt only; the other route remains unchecked. Existing owner
logging, authorization, quota, admission and billing apply. See [reliability diagnostics](reliability-diagnostics.md).

## Endpoints

| Method | Path | Tier | Purpose |
|--------|------|------|---------|
| GET | `/healthz` | none | Liveness for routers/uptime checks |
| GET | `/models` | any | Capability discovery (what's on disk + loaded) |
| POST | `/mcp` | any | MCP Streamable-HTTP tools. `ask` accepts optional `response_format` (`text`, `json_object`, or `json_schema` with `name`, object `schema`, and optional boolean `strict`). The format envelope is validated before admission and sanitized before forwarding; omission preserves default decoding. Native reasoning stays separate from final text, and no automatic retry is added. `ask` returns text plus `structuredContent {model,text,finish_reason,truncated,metered,usage}`; token-limit truncation returns `isError:true`, preserves the paid partial text in `content`, and keeps the same structured payload so callers can retry explicitly. A failed `ask` (busy, rate limit, credits, model not allowed, host memory, upstream error) returns `isError:true` with the human sentence in `content` and the machine-readable cause in `_meta {m5_code, reason?, layer?, retryable?, retry_after_seconds?}`. Classified backend connection failures and timeouts retain `m5_code:"upstream_error"` and add only the sanitized `reason` (`upstream_connection_failed` or `upstream_timeout`), `layer:"model_backend"`, `retryable:true`, and the configured retry delay. Quota rejections identify the RPM, TPM, or daily reason in plain language, explain that the limit applies to the caller's key or a shared static-tier bucket, and say when to retry or when the UTC-day budget resets. They also carry `_meta.quota {reason, scope, window, limit, requested, counted:false, retry_after_seconds}`. Isolated minted-key buckets have `scope:"key"` and `used_before`; legacy static tokens and any minted alias colliding with a reserved `static:` bucket have `scope:"shared_static_tier"` and omit `used_before` to avoid disclosing another consumer's usage. No key identity is included. `requested` is 1 for RPM and the pre-admission estimated tokens for TPM/daily; `window` is `60s` for RPM/TPM and `utc_day` for daily. `retryable` is omitted when the gateway cannot tell, and `structuredContent` is not used for pre-completion failures because it is reserved for the declared completion shape (it is preserved for metered `finish_reason="length"` truncation and `m5_code:"empty_completion_output"` when a model produces completion tokens but empty/whitespace-only final content, `isError:true`, `retryable:false`). The truncated or empty-output call is already metered, and any retry is a new billable call. Optional `reasoning_effort` (`"none"|"low"|"medium"|"high"`) forwards upstream `reasoning_effort` and overrides `output_profile`'s `gpt-oss`, `muse-glimmer-1.5`, and `nemochonk-nano` default. Optional `output_profile: "complete-within-budget"` prioritizes structural completion inside `max_tokens`, tells bounded reviews to stop after the requested verdict, and requests low reasoning effort only for `gpt-oss`, `muse-glimmer-1.5`, and `nemochonk-nano`; it never masks or retries truncation, so `finish_reason="length"` remains `isError:true` with the paid partial content. |
| GET | `/models/residency` | admin or monitor | Read-only, content-blind residency diagnostic |
| GET | `/ops/incidents?from=EPOCH_MS&to=EPOCH_MS&limit=N` | minted owner-admin only | Read-only retained request metadata, maximum 24h/500 rows, default 100; private no-store. Closed projection excludes content/key hashes/backend messages. Labels `coverage:retained_rows_only`, `causality:not_established`, truncation and logging/schema gaps. Agent/guest/monitor/static/implicit callers denied; invalid windows 400. |
| GET | `/ops/host` | minted owner, scope agent or admin | Host overview data for the page `GET /host` (INFER-601): memory, swap, GPU, alerts, listeners, processes outside supervised units and 48 h of history from the M5 observer, plus `models` (INFER-376): each loaded model's `model`, `state`, `activity` (`active`\|`idle`\|`unknown`) and `active_count`, observed live by the gateway, or `null` when it could not be. 403 for all other keys; 503 `{status:"unavailable"\|"busy"}`; private no-store |
| GET | `/ops/queue` | admin or monitor | Running and waiting work on the M5 (INFER-753, `schema: "m5-queue/v1"`): eval plans, heavy jobs, async `ask`/`delegate`/image jobs and code loops, `modelCalls` (all admitted model calls, those of the listed jobs included), what holds work back (`blocks`) and planned eval-queue switches. Names, states, counts and times only. `client` on an owner's async job is the project named in `X-M5-Client` or the MCP `project` argument, else the calling program (INFER-805); it is null for guests, unlabelled callers and work outside the gateway. No job id or key alias, and a held key is shown without its alias. A source that cannot be read is listed in `unknown`, never as empty. 503 `busy` with `Retry-After` when the observer snapshot is being read by others. |
| GET | `/ops/summary` | admin or monitor | Durable, content-blind M5 activity summary for Heimdall; includes `filterEpoch: "m5-admitted-compute-v2"` so pre-epoch route-only history is a documented historical break. `last24HoursBySurface` and `last7DaysBySurface` (INFER-761) split requests and request time into `directApi`, `mcp`, `delegate` and `harness`; the rules and the other fields are described under `GET /ops/summary` in [`src/homeserver/README.md`](../src/homeserver/README.md) |
| GET | `/v1/capabilities/learning-task` | owner or guest | LearningTaskContract v1 preflight for Hugin's stamped task handoff |
| POST | `/v1/roster-proposals` | minted `service:hugin` owner | Validate and persist one content-blind roster proposal; no actuator |
| GET | `/v1/roster-proposals/:proposalId` | authenticated owner | Read only that principal's durable proposal |
| GET | `/v1/capabilities/review-lane` | owner or guest | Review-lane preflight (#74) — which task types are local-eligible (`review-bounded`) vs frontier-only (`code-review`), whether local output has been promoted past advisory-only, and whether reviewer-usefulness recording is available |
| GET | `/ledger` | admin or monitor | Capability KB — per-(task_type,model) verdicts + recent delegations |
| GET | `/ledger/{id}` | admin or monitor | Single evidence row for a `ledgerId` (join target, #227) |
| PUT | `/ledger/{id}/reviewer-usefulness` | minted owner-admin | Record reviewer usefulness for one validated `review-bounded` ledger row by exact `ledgerId`; requires a non-empty authenticated logical alias, exact retries are idempotent, differing overwrites 409 |
| PUT | `/execution-feedback/{handle}` | same minted owner-agent/admin key that ran the task | Exact organic execution usefulness (`pass`, `partial`, `redo`, `wrong`); 201 first write, 200 identical retry, 409 conflicting/ineligible write, 404 unknown/other-key handle. Separate from the reviewer overlay and routing; see [contract](execution-feedback.md). |
| POST | `/v1/chat/completions` | any | Raw OpenAI-compatible inference (micro-routed to LM Studio/llama.cpp). The gateway forces ordinary exact-prefix prompt caching and strips client-directed `id_slot`/`n_cache_reuse`; slot/cache lifecycle remains server-owned. |
| POST | `/v1/systemone` | owner key or guest key explicitly granted the model | Typed decision API for explicitly enabled llama-swap models. Credits, quota, GPU queue, and host-memory admission match chat; an empty guest model allow-list does not grant decision models. 256 KiB UTF-8 JSON body limit (262,144 bytes including state, questions and formatting), text/JSON-object state, 1–16 schema-valid `noul`/`choice`/`score` questions, no images or streaming. Nimble checks every complete prompt against its input bound before scoring. The default bound is 8,192 tokens: one shared reservation for Clef and one per question for Nimble/Decider; Nimble alone accepts optional `input_token_limit` from 1–8,192. Successful native usage is billed according to the adapter contract; failures bill zero. See [customer contract](systemone-customer-access.md). |
| POST | `/v1/embeddings` | owner or guest key with exact model access | OpenAI-shaped vectors for enabled `embeddinggemma-2`. Text: one string or 1–16 strings, 32 KiB body cap. With `HOMESERVER_EMBEDDING_MEDIA_ENABLED=true` and verified projector: bounded wrapped text/image/audio/video inputs, 8 MiB body cap (details below). Optional `dimensions` 128/256/512/768, `encoding_format:"float"` or `"base64"`, and `user`. Uses ordinary admission, quota and credits; bills successful upstream `usage.prompt_tokens`, failures zero. An owner with an empty ordinary allow-list has access by default; an owner with a restricted list needs the exact model ID or explicit embedding grant. An empty ordinary guest model list does not grant embedding access. No streaming, chat or MCP `ask`. |
| POST | `/delegate` | owner-admin | Ledger-gated one-shot delegation (record; verify only if a verifier is configured) |
| POST, GET | `/delegate/jobs`, `/delegate/jobs/{id}` | owner-admin | Durable receipt for stamped `/delegate` work before any queue wait, then its state, timing and outcome (INFER-63) |
| GET | `/admin/admission` | admin scope | Read-only, content-blind admission view (INFER-638): who holds the GPU slots, the owner queue, recent busy refusals by reason, and active async jobs. See below. |
| POST | `/admin/models/load` | admin scope | Load a model (modelKey **syntax** validated) |
| POST | `/admin/models/unload` | admin scope | Unload one/all models |
| POST | `/admin/models/download` | admin scope | Download a model (fire-and-forget; modelKey **syntax** validated) |
| POST | `/admin/keys/credits/topup` | admin scope | Manual additive credit renewal with `{alias,amount,requestId}`; positive safe-integer amount, durable idempotent receipt, active capped target outside staged rotation, and `409 credit_topup_conflict` for conflicting request IDs. |
| POST | `/admin/keys/embedding-grants` | admin scope | Atomically grant `embeddinggemma-2` to exact active guest/inference aliases without rotating keys or changing chat access, credits or quotas. |

### System One and portal account contract

`POST /v1/systemone` accepts a 256 KiB UTF-8 JSON body with 1–16 schema-valid questions.
The 16-question schema cap is separate from each key's RPM/TPM/daily quota and lifetime credit
cap. Nimble checks every complete prompt against its bound before scoring. The default bound is
8,192 tokens: Clef reserves one shared prompt, while Nimble and Decider reserve one bound per
question. Nimble alone accepts optional `input_token_limit`, a positive safe integer from 1
through 8,192 (default 8,192). Thus eight default Nimble questions reserve 65,536 tokens and
may receive `400 request_exceeds_quota` under a 60,000-token TPM limit; a smaller bound
such as 2,048 can fit when every complete prompt fits it.

The native Nimble adapter reports exact `usage.input_tokens` as the sum of question prompts.
Its optional `shared_prefix_tokens` is the longest common token prefix across those prompts,
and `billable_input_tokens` must equal `input_tokens - (question_count - 1) *
shared_prefix_tokens`. TPM/daily resource-quota admission reserves the conservative maximum, then reconciles to exact compute usage;
the shared-prefix value changes lifetime credit accounting only. It is not a compute-savings claim.
Legacy adapters omitting the metadata bill raw input, and Decider remains raw-input billing.
Rejected or failed calls charge zero credits. Native context rejection, and Clef's llama.cpp
rejection of a prompt above its 8,192-token batch, are normalized to
`400 context_length_exceeded`; temporary backend busy is `503 server_busy` with
`Retry-After`; timeout is `504 upstream_timeout`. Bounded-jitter retries are
permitted for retryable failures, but clients must not retry `402 credits_exhausted` or
automatically replay a request with an unknown response outcome.
The pre-admission maximum-reservation refusal is `400 request_exceeds_quota`; a later
temporary TPM/daily quota hit is `429 rate_limit_exceeded` with the normal retry/reset
guidance.

Chat completions (streaming and not) and embeddings carry `usage.emissions` when the request's energy was
measured from start to end; clients must accept its absence. `GET /v1/api-keys/{id}/usage` sums it per key:
a key reads only itself, an admin key reads any alias and the host total. Fields, method and limits:
[energy-methodology.md](energy-methodology.md) (INFER-747).

`GET /portal/me` returns top-level alias, tier and scope plus the content-blind balance projection
`credits:{remaining,status,percentUsed,resets:false,includesReservations:true}`. Its quota
projection is advisory: isolated keys return `scope:"key"` with
`snapshot`, `dailyResetsAt`, `advisory:true` and
`includesReservations:true`; shared static-tier callers return
`scope:"shared_static_tier",snapshot:null,advisory:true,includesReservations:true` to
preserve other consumers' privacy. `systemOne.models` includes the models both enabled
and allowed for the key and their configured contracts (including `contextScope`,
`inputTokenLimitSupported` and `billingPolicy`); source qualification is explicitly
`configured_not_measured`. Source code, an enabled setting, or a public spec does not
prove actual production availability; use authenticated `/v1/models` and release evidence.

Credit renewal is manual and admin-only through `POST /admin/keys/credits/topup`:
`{alias,amount,requestId}`. `amount` must be a positive safe integer; the target
must be active, capped, and outside staged rotation. The durable receipt contains no plaintext
key. Exact idempotent reuse returns the same receipt; conflicting terms return `409
credit_topup_conflict`. The operation only increases the lifetime cap and preserves used
counters, quotas, expiry and scope; there is no automatic reset or payment flow.

### POST `/v1/embeddings`

The first EmbeddingGemma 2 contract accepts text or code as a JSON string or an array of up to
16 strings, each at most 16,384 Unicode characters. The request body is capped at 32 KiB; the
runtime context is 8,192 tokens, so very dense inputs can still be rejected upstream. `dimensions`
may be 128, 256, 512 or 768
(default 768); `encoding_format` may be `float` (default) or `base64` (little-endian Float32). An
optional non-empty `user` string of at most 256 characters is accepted for SDK compatibility and
is not forwarded to the model runtime. The gateway validates the upstream
768-dimensional vectors, truncates to the requested size, and L2-normalizes each result. The
response has OpenAI's `object:"list"`, ordered `data[{object:"embedding",index,embedding}]`,
`model`, and `usage{prompt_tokens,total_tokens}` fields. Successful input tokens consume the
key's ordinary credits. A malformed upstream response returns 502 and consumes no credits.

```json
{"model":"embeddinggemma-2","input":"title: none | text: A short document","dimensions":256}
```

Google's retrieval prefixes distinguish a query (`task: search result | query: `) from a document
(`title: none | text: `). Keep output dimensions consistent within an index. Media is disabled by
default. Once the BF16 projector and `HOMESERVER_EMBEDDING_MEDIA_ENABLED=true` are activated,
the gateway permits an 8 MiB JSON body; wrapped input is forwarded only while the sidecar
reports image, audio and video support. With the flag off, text requests retain the 32 KiB cap.
`input` may contain 1–4 objects, each with `content` of 1–4 typed parts. Each object yields one
vector; only one video may appear in a request. Accepted parts are text, inline PNG/JPEG image
data URI (at most 2 MiB and 2048×2048), base64 PCM WAV audio with `format:"wav"` (at most 3 MiB
and 30 seconds), and base64 MP4 video with `format:"mp4"` (at most 4 MiB, 10 seconds and 64
frames). Mixed text/media parts share one vector. URLs, file paths, unknown fields, malformed
files and unsupported formats are rejected before forwarding. For example:

```json
{"model":"embeddinggemma-2","input":[{"content":[{"type":"text","text":"A red square"},{"type":"image_url","image_url":{"url":"data:image/png;base64,<PNG_BASE64>"}}]}],"dimensions":256}
```

For audio use `{ "type":"input_audio", "input_audio":{ "data":"<WAV_BASE64>", "format":"wav" } }`;
for video use `{ "type":"input_video", "input_video":{ "data":"<MP4_BASE64>", "format":"mp4" } }`.
The `format` field is checked by the gateway and omitted upstream. Wrapped requests reserve the model's
8192-token context per vector against ordinary quotas and credits, then reconcile to successful
upstream `usage.prompt_tokens`; failed requests consume zero credits. Authenticated `/v1/models`
advertises media only when the gateway flag and sidecar modality metadata both confirm it. The model appears only after the
dedicated CPU sidecar and gateway setting are active, its health check passes, and the caller has
access. Customer keys need an explicit embedding grant or the exact ID in a restricted allow-list;
owner keys with an empty ordinary model allow-list have access by default. A grant can be added to an existing open or restricted customer
key through `/admin/keys/embedding-grants`. Calls share the gateway's ordinary inflight slots and
credit policy; the sidecar is not a second GPU model in llama-swap.

### GET `/healthz`

Unauthenticated minimal liveness. **Response 200:** `{ "ok": true }`. (Access logging for this route is off by default; toggle with `accessLogHealthz`.)

### GET `/models`

**Response 200:** `{ "models": ModelInfo[] }`, listing every model on disk annotated with load state.

```ts
interface ModelInfo {
  key: string;              // canonical model key (use as `model` in chat/completions)
  type: "llm" | "embedding" | string;
  displayName: string;
  architecture?: string;
  quantization?: string;    // e.g. "Q4_K_M"
  bitsPerWeight?: number;
  sizeBytes?: number;
  paramsString?: string | null;  // e.g. "7B"
  maxContextLength?: number;
  vision?: boolean;
  toolUse?: boolean;        // trained_for_tool_use
  loaded: boolean;          // currently resident
  loadedContext?: number | null;  // context length of the loaded instance
}
```

```json
{ "models": [ { "key": "qwen3-coder", "type": "llm", "displayName": "Qwen3-Coder 7B",
  "quantization": "Q4_K_M", "bitsPerWeight": 4.5, "sizeBytes": 4831838208, "paramsString": "7B",
  "maxContextLength": 131072, "vision": false, "toolUse": true, "loaded": true, "loadedContext": 32768 } ] }
```

### GET `/models/residency`

Read-only, content-blind operator diagnostics. Requires an admin key or a read-only monitor
key. A monitor response omits `lastUse.alias`; an admin response may include that safe alias
field. The endpoint returns model identity and state, the observed TTL, a coarse residency
classification, safe last-use metadata, a best-effort host-memory snapshot, and resource evidence. Host memory
includes total RAM, `MemAvailable`, free CMA, and (when DRM exposes both counters) GTT used/total
bytes. GTT accounting is explicitly `unattributed`: these device-wide counters do not identify
which model or process owns the memory, including when models are resident. Missing DRM counters
are `null` with `gttAccounting: "unknown"`; an unreadable host-memory snapshot returns null values
and `status: "unknown"`. The endpoint never returns prompts, responses, tokens, keys, key hashes,
raw backend commands, backend addresses/IPs, or other content-bearing or credential-bearing fields.

**Response 200:** `{ "models": ResidencyModel[], "hostMemory": HostMemory, "gpuAttribution": GpuAttribution, "resourceEvidence": ResourceEvidence, "activityEvidence": ActivityEvidence }` when the model
snapshot is available. `gpuAttribution` (INFER-355) reports GTT memory not attributable to resident
models, bracketed by declared peak budgets and GTT lower bounds; see `docs/observability.md`. `state: "ready"` means resident and able to accept work, **not** actively
generating. Activity is reported separately per model and is never inferred: `idle` requires a fresh
zero from a sample that covers all backend traffic, and anything weaker is `unknown` with a reason.
For each `ready` entry with an unambiguous local loopback port, the gateway issues a bounded
read-only direct loopback `GET http://127.0.0.1:<port>/slots` probe (1 s timeout, `redirect: "error"`,
512 KiB max, never calling llama-swap `/upstream/<model>/...` so no cold model is ever loaded).
`activityEvidence.backend` summarizes probe provenance (`status`: `"probed" | "partial" | "unavailable" | "not_probed"`,
`coverage`: `"all_backend_traffic" | null`, `observedAt`: ISO timestamp or `null`).
Aggregate gateway admission counters appear in `activityEvidence.gateway` alongside per-model
gateway-admitted samples (`perModel: true`), so a gateway request in flight keeps a model `active`
even if the backend probe reports zero. A gateway zero alone still yields `unknown`/`partial_coverage`
when the backend probe is unavailable.
None of these fields authorizes an experiment, unload, or admission change. See
`src/homeserver/README.md` for the read-only "is it actually working?" check. An unknown host-memory observation is returned inside `hostMemory` with
null values, without making model residency unavailable. The additive `resourceEvidence` object
reports the configured host-memory admission mode and a best-effort host-wide cumulative
`/proc/vmstat` `oom_kill` counter. `oomKillCount` is a cumulative count observed at `observedAt`,
not a recent delta and not an inference-readiness or model-quality signal. Missing, malformed, or
unreadable OOM evidence is returned as `status: "unknown"`, `oomKillCount: null`, and
`observedAt: null`. `admissionMode: "shadow"` observes and reports the mode but does not enforce
admission decisions.

**Response 503:** `{ "status": "unavailable", "resourceEvidence": ResourceEvidence }` when the backend snapshot cannot be obtained. Local OOM evidence is read independently and remains available during a backend outage; it does not establish the outage's cause.
The unavailable response deliberately has no `models` array, so callers cannot interpret an empty
array as evidence that no models are resident.

```ts
interface GpuAttribution {
  status: "nothing_resident" | "attributed" | "unknown";
  reason: "gtt_unavailable" | "residency_unknown" | "residency_transition" | "estimate_missing" | "estimate_inconsistent" | "gtt_device_unbound" | null;
  unattributedGpuBytes: number | null;    // upper bound (GTT used − declared GTT lower bounds)
  unattributedGpuBytesMin: number | null; // lower bound (GTT used − declared peaks)
  residentGttMinBytes: number | null;     // sum of declared GTT lower bounds (0 when undeclared)
  residentPeakBytes: number | null;       // sum of declared peak budgets
  residentWithoutEstimate: number | null; // resident models without a peak; count only
  baselineBytes: number;                  // HOMESERVER_GPU_UNATTRIBUTED_BASELINE_GIB
  inUseWhileNothingResident: boolean | null;
  exceedsBaseline: boolean | null;        // lower bound above baseline: certain
  mayExceedBaseline: boolean | null;      // upper bound above baseline: possible
  estimateBasis: "declared_peak_and_gtt_min";
  residencyCheck: "model_ids_only";
}

interface ResidencyModel {
  model: string;
  state: string;
  ttl: number | null;
  classification: "serving" | "ttl_retained" | "unexpected" | "unknown";
  activity: {
    state: "active" | "idle" | "unknown";
    // Null unless state is unknown.
    reason: "not_probed" | "stale" | "future" | "invalid" | "partial_coverage" | null;
    coverage: "all_backend_traffic" | "gateway_admitted_only" | null;
    activeCount: number | null;
    observedAtMs: number | null;
  };
  lastUse: {
    ts: number;
    route: string;
    outcome: string;
    // Admin only; omitted for monitor responses.
    alias?: string | null;
  } | null;
}

interface HostMemory {
  status: "available" | "unknown";
  memTotalBytes: number | null;
  memAvailableBytes: number | null;
  cmaFreeBytes: number | null;
  gttUsedBytes: number | null;
  gttTotalBytes: number | null;
  gttAccounting: "unattributed" | "unknown";
}

interface ResourceEvidence {
  admissionMode: "off" | "shadow" | "enforce";
  oom: {
    status: "available" | "unknown";
    oomKillCount: number | null;
    observedAt: string | null;
  };
}

interface ActivityEvidence {
  gateway: {
    coverage: "gateway_admitted_only";
    perModel: true;
    inflight: number;
    ownerQueued: number;
    maintenance: "off" | "guest" | "exclusive";
    observedAt: string;
  };
  backend: {
    status: "probed" | "partial" | "unavailable" | "not_probed";
    coverage: "all_backend_traffic" | null;
    observedAt: string | null;
  };
}

// Successful response: { models: ResidencyModel[], hostMemory: HostMemory, resourceEvidence: ResourceEvidence, activityEvidence: ActivityEvidence }
```

### GET `/v1/capabilities/learning-task`

Authenticated, content-blind preflight for the accepted Grimnir LearningTaskContract v1. The
closed response advertises contract version `grimnir.learning-task/v1`, schema revision `1`, the
four required features, the fixed service identity `service:gille-inference`, and exact
`advertised_at` / `expires_at` observation clocks. Responses are private-cacheable for at most
15 minutes.

`advertisement_id` is an opaque HMAC binding over the exact response and the running gateway's
private capability epoch. A restart rotates that epoch, so a response cached from an older
process/configuration is rejected even if its wall-clock expiry has not elapsed. The gateway
accepts a **new** stamped task only when the response is from the current epoch, remains fresh,
and its version, schema, and feature set match exactly. An exact authenticated recovery of an
already-durable admission is the deliberate exception: it returns the original echo without
creating or executing new work.

```json
{
  "advertisement_id": "opaque:<uuid-v4>",
  "endpoint": "/v1/capabilities/learning-task",
  "protocol_version": "learning-task-preflight/v1",
  "advertised_at": "<RFC3339 UTC>",
  "expires_at": "<RFC3339 UTC, no more than 15 minutes later>",
  "authenticated_principal_id": "service:gille-inference",
  "authentication": "service-auth",
  "capabilities": {
    "contract_version": "grimnir.learning-task/v1",
    "schema_revision": 1,
    "features": [
      "hugin-request-stamp-v1",
      "gateway-echo-v1",
      "three-stage-prompt-provenance-v1",
      "reproducible-serving-digests-v1"
    ]
  }
}
```

Hugin sends the exact preflight pair in either `code_loop_start.learning_task_stamp` or the actual
one-shot inference lane, `POST /delegate`'s `learningTaskStamp`. Code-loop starts additionally bind
`idempotency_key` to `client_run_id`; stamped `/delegate` requires an explicit `taskType`. Both bind
the stamped task type to the effective gateway task type and `expected_transport_principal_id` to
the authenticated minted-key alias. Stale advertisements, partial/unknown features, caller
mismatches, malformed identity/config references, and replay under a changed durable request fail
closed before model execution. After the surface's GPU admission, the
start response contains `learning_task_gateway_echo`: the exact stamp, actual principal and
authentication, admission/request IDs and clock, current capabilities, and the normative JCS
principal-binding digest. That echo is durable and is returned unchanged on an exact idempotent
recovery, including after restart. The recovered start co-returns the terminal `result.execution`
when available, binding the same durable `work_id` to the effective model, harness, caps, and
capabilities; unstamped legacy starts remain unchanged. The HTTP response spells the same field
`learningTaskGatewayEcho` to match `/delegate`'s existing camel-case JSON API.

Every stamped surface also claims one shared SQLite admission identity before model execution.
The durable uniqueness boundaries are `(authenticated principal, idempotency_key)`,
`(authenticated principal, task_instance_id, attempt_id)`, and `(authenticated principal,
request_id)`. The natural attempt/request keys deliberately omit caller-supplied `client_id`, so
changing that string cannot evade replay protection; `client_id` is nevertheless retained and must
match on an exact identity. The table stores only the closed stamp/echo and request digest, never
raw or rendered prompt content. An exact `/delegate` retry returns `200` with the stored echo,
`outcome:"error"`, and `learningTaskAdmission:{recovered:true,outcomeAvailable:false}` without
another model call: Hugin can preserve the admission join, but v1 does not pretend the unavailable
original delegation result was recovered. (An identity admitted through `POST /delegate/jobs` keeps
its outcome for 24 hours; see that section.) The durable claim is the conservative "execution may
have begun" boundary: once it exists, a later delegate/ledger exception never deletes it, because
that exception can occur after inference. A mutated identity returns `409 learning_task_conflict`.
`code_loop_start` normally recovers an exact previous durable result/echo before the shared guard.
If a crash left the shared admission but not the work record, it instead returns the distinct
`admission-recovery` refusal with the stored echo; changed identities remain `conflict`. This
authenticated, fingerprint-exact lookup runs before current epoch/freshness validation and before
current mutable code-loop cap policy, credit, quota, busy, cage, or GPU gates. Durable-run recovery
also requires the persisted echo's complete request stamp to equal the incoming stamp. Only an
identity absent from the durable guard proceeds as a new claim through current validation and
transient gates.

Clock validation deliberately allows **zero skew** in v1: request, advertisement, stamp, admission,
and expiry timestamps must be monotonically ordered, and an advertisement is stale at its exact
`expires_at`. Hugin and the gateway therefore require synchronized host clocks and should fetch a
fresh preflight/retry after any clock-order refusal. No tolerance is applied because accepting
future or expired stamps would weaken the durable evidence boundary.

Admission records are currently retained durably without a local TTL so replay protection cannot
silently expire. Delivery accounting, outcome retention, and the eventual explicit lifecycle /
compaction policy belong to gille-inference #3; this contract does not pre-empt that policy.

The actual `code_loop_start.instruction` is bound alongside the full stamp in the durable request
fingerprint. It is not compared to `raw_fingerprint`: the contract intentionally defines that hash
over Hugin's pre-orchestration logical input, while the transmitted instruction may be Hugin's
post-context/system envelope. Hugin remains authoritative for resolving and validating those typed
source documents; the gateway must not collapse the two prompt stages.

The checked-in compatibility fixtures are emitted by Hugin #240's real `/delegate` serializer.
The producer metadata fixture is byte-pinned by SHA-256 and the exact serialized request is parsed
and exercised by gille-inference, so origin identities, the wrapper/raw distinction, and the
accepted Grimnir schema fail tests on cross-repository drift.

### GET `/v1/capabilities/review-lane` (#74)

Content-blind, no-I/O preflight — an orchestrator can ask which lane a review **task type** will
get *before* sending a `/delegate` prompt, and never waits on a local review result for a task type
that always escalates. Always returns both known review lanes; an explicit `?taskType=` is echoed
too (any unrecognized value falls back to the generic "no local-eligible lane" reason). The
requested value is resolved the way ingress resolves it — **trimmed, not case-folded** (#80) — and
the response is keyed by that value: `?taskType=review-bounded%20` reports the real `review-bounded`
lane instead of the generic fallback, while a case variant such as `?taskType=Review-Bounded` is
reported as frontier-only, because routing and the evidence ledger really do treat it as a separate
bucket.

```
GET /v1/capabilities/review-lane
GET /v1/capabilities/review-lane?taskType=review-bounded
```

```json
{
  "endpoint": "/v1/capabilities/review-lane",
  "contract_version": "gille-inference.review-bounded/v1",
  "generated_at": "<RFC3339 UTC>",
  "reviewerUsefulnessRecording": {
    "available": true,
    "method": "PUT",
    "endpoint": "/ledger/{id}/reviewer-usefulness",
    "taskTypes": ["review-bounded"],
    "closedValues": ["pass", "partial", "redo", "wrong"],
    "reviewerIdentity": "authenticated logical alias",
    "authorization": "minted-owner-admin",
    "availabilityReason": "allowed"
  },
  "lanes": {
    "code-review": {
      "taskType": "code-review",
      "eligible": "frontier-only",
      "advisoryOnly": false,
      "promoted": false,
      "reason": "open-ended / whole-patch PR review remains frontier-only, unchanged by #74"
    },
    "review-bounded": {
      "taskType": "review-bounded",
      "eligible": "local-advisory",
      "advisoryOnly": true,
      "promoted": false,
      "subtaskKinds": ["classify-findings", "detect-anti-pattern", "verify-output-shape"],
      "contractVersion": "gille-inference.review-bounded/v1",
      "reason": "bounded review subtasks ... may route locally; output is advisory evidence only until promoted (#74)"
    }
  }
}
```

`code-review` (open-ended, whole-patch PR review) is unaffected by this ticket and always reports
`frontier-only`. `review-bounded` (the three bounded subtasks — see `docs/review-bounded-lane.md`)
reports `advisoryOnly:true` until an operator sets `HOMESERVER_DELEGATE_POLICY_PROMOTED_ADVISORY_TASK_TYPES`
(comma-separated task types) after a measured pass rate; `decideDelegatePolicy` (`delegate-policy.ts`)
enforces this identically regardless of what this endpoint reports — the endpoint is advisory
discovery, not the enforcement point. `reviewerUsefulnessRecording` is also advisory: it tells a
caller whether reviewer-usefulness recording is available for the CURRENT authenticated principal,
what closed values the route accepts, and that the mutation requires a minted owner-tier admin key.
Guest, owner-agent, and identity-less static admin callers all report
`available:false` with a stable `availabilityReason` enum:
`requires_owner_admin`, `requires_minted_owner_admin`, or `missing_reviewer_identity`.
Monitor-scope keys do not reach this endpoint at all: the global read-only monitor fence returns
`403 route_not_allowed` before review-lane dispatch. This endpoint does not claim any model output
is ground truth.

### GET `/ledger`

The capability knowledge base. **Response 200:** `{ "report": LedgerReportRow[], "recent": RecentDelegation[] }` (`recent` capped at 20, newest first).

```ts
interface LedgerReportRow {
  taskType: string;
  modelId: string;
  verdict: "unknown" | "viable" | "marginal" | "not_viable";
  attempts: number; passes: number; partials: number; fails: number; errors: number;
  successRate: number;     // 0..1
  frozen: boolean;         // freeze-on-failure latch
  mechanicalFormatAttempts: number; // #233: of `attempts`, how many passed/partialled on a mechanical-format verifier
  recommendation: "delegate-local" | "explore" | "escalate-frontier";
  avgLatencyMs: number | null;
  avgTokPerSec: number | null;
  unverifiedShare: number;  // #233: unverified rows / ALL rows for this cell, 0..1
  formatOnlyShare: number;  // #233: mechanicalFormatAttempts / attempts, 0..1 (0 when attempts is 0)
}
interface RecentDelegation {
  id: string;               // primary key — the same value recordDelegation() returns as ledgerId
  ts: string;              // ISO8601
  taskType: string; modelId: string;
  outcome: string;         // pass | partial | fail | error | unverified
  score: number | null;
  latencyMs: number | null;
  verifier: string | null;
  verifierKind: "mechanical-format" | "truth-oriented" | "ungraded"; // #233: derived from `verifier`
  source: string | null;
  keyAlias: string | null; // authenticated gateway/MCP alias; never a token or key hash
}

interface DelegationById extends RecentDelegation {
  evidenceIdentityHash: string | null;
  learningTaskBinding: "bound" | "legacy" | "invalid";
  learningTaskAdmissionId: string | null;
  taskInstanceId: string | null;
  attemptId: string | null;
  reviewerUsefulness: "pass" | "partial" | "redo" | "wrong" | null;
  reviewerUsefulnessHidden: boolean;
  reviewerUsefulnessNotes: string | null; // forced null for monitor readers
  reviewerUsefulnessNotesPresent: boolean;
  reviewerUsefulnessNoteChars: number;
  reviewerUsefulnessBy: string | null;
  reviewerUsefulnessTs: string | null;
}
```

**#233 — format-verified vs truth-verified evidence.** `verifier-classification.ts`'s
`classifyVerifierKind()` labels each verifier `mechanical-format` (shape/pattern/fixed-value checks:
`jsonValid`, `nonEmpty`, `matches`, `containsAll`, `containsNone`, `exact`, `answerIs`, `numeric`,
`maxLength`) or `truth-oriented` (execution-based ground truth or model-judge checks: `tsGate`,
`sqlExec`, `llm-judge:<model>`, and any unrecognised verifier by conservative default) or `ungraded`
(no verifier ran). Base-name matching is case-insensitive for this kind/admissibility decision, so
mixed-case known verifiers still classify into the same kind, while a fully ungraded combination
such as `none+NONE(ungraded)` collapses to `ungraded` rather than manufacturing evidence. A high
`formatOnlyShare` on a judgment-flavored task type (classify, qa-factual,
triage, claim-verify) means the headline pass rate is weaker evidence than it looks — the row only
proved the output had the right SHAPE, not that it was correct. `PolicyConfig.discountFormatOnlyEvidence`
(env `HOMESERVER_DISCOUNT_FORMAT_ONLY_EVIDENCE=on`, default off) discounts format-only passes/partials
by `formatOnlyDiscountWeight` (default 0.5) when computing `successRate` for the configured task types
(`formatOnlyDiscountTaskTypes`, default classify/qa-factual/triage/claim-verify) — in both `getVerdict()`
and `getLaneEvidence()` (the production-routing evidence path).

**Recommendation derivation** (so the macro-router can mirror it): `viable` → `delegate-local`; `frozen` and (`not_viable` | `marginal`) → `escalate-frontier`; otherwise → `explore`.

For tenant onboarding, mint named keys and use the alias as the audit identity. Guest-tier
keys are the standard default for ordinary inference/MCP surfaces; owner-only surfaces such
as `POST /delegate` require a named admin-scope owner key if a tenant validation run must
exercise that route. `recent[].keyAlias` is nullable for CLI/probe/imported evidence and for legacy
rows created before the alias column existed.

### GET `/ledger/{id}` (#227)

Resolves a single `ledgerId` — `recordDelegation()`'s return value, echoed by `POST /delegate` as
`costTrace.delegationId` — back to its exact evidence row, so a caller holding a `ledgerId` never
has to fall back to timestamp matching against `recent[]`. Same auth gate as `GET /ledger`
(admin or monitor).

**Response 200:** a single `DelegationById` (see above), including `id`. For a stamped
`POST /delegate` row, `learningTaskBinding:"bound"` means the ledger write resolved the exact
server-generated admission id inside the same SQLite transaction, verified the authenticated
principal and complete admitted stamp, and copied the authoritative `taskInstanceId` / `attemptId`
pair into the row. `evidenceIdentityHash` is the exact non-null evidence identity for that row.
Consumers must compare all four identities (`taskInstanceId`, `attemptId`, `modelId`, `taskType`)
plus `evidenceIdentityHash` before treating the result as eligible joined evidence.

Unstamped and pre-migration rows return `learningTaskBinding:"legacy"` with all three binding
fields explicitly `null`; they cannot be mistaken for eligible stamped evidence. A mechanically
inconsistent partially-populated historical/corrupt row returns `learningTaskBinding:"invalid"`
and must also fail closed. New bound writes reject an unknown admission id, a non-delegate
admission, a different authenticated principal, a cross-task/cross-attempt stamp, a missing
evidence identity, or evidence fields inconsistent with the admitted stamp before inserting any
ledger row. Reviewer-usefulness note bytes follow the same content-blind rule: admin reads may
include the raw `reviewerUsefulnessNotes` string, while monitor reads force
`reviewerUsefulnessNotes:null` but still expose `reviewerUsefulnessNotesPresent` and
`reviewerUsefulnessNoteChars`. If legacy/ineligible reviewer-usefulness columns are populated but no
longer eligible to surface as the current verdict, the row reports `reviewerUsefulnessHidden:true`
while keeping the verdict/identity/note fields themselves null and preserving only the bounded
presence/count summaries. Unknown ids return the same bare `404 not_found` without reflecting the
supplied `ledgerId`.

**Errors:** unknown `id` → bare `404 not_found` (no enumeration oracle); non-admin/non-monitor key
→ `403 route_not_allowed`; malformed percent-encoding in `{id}` (e.g. a bare `%`) →
`400 invalid_request_error` rather than a 500 (#229).

### PUT `/ledger/{id}/reviewer-usefulness` (#112)

Minted owner-admin, exact-ledger-id writer for verified `review-bounded` delegations only.
`recordReviewerUsefulness()` owns the row-level narrowing and atomic write-once decision
(`review-bounded`, verifier present, exact retry vs conflict). The route adds auth, content-type /
JSON validation, reviewer-identity binding from the authenticated logical alias, bounded
content-blind `notes`, and the HTTP error envelope. Static env admin keys, owner-monitor keys, and
the implicit no-key loopback admin path are deliberately excluded; the caller must present a
minted owner-tier admin credential with a non-empty logical alias.

```
PUT /ledger/4fd2d8f1-.../reviewer-usefulness
```

```json
{
  "usefulness": "pass",
  "notes": "ref:gille-inference#112 check:manual"
}
```

`usefulness` is required and closed to `pass`, `partial`, `redo`, `wrong`. `notes` is optional; if
present it must be 1–6 ASCII `key:value` tokens separated by single spaces, trimmed, and at most
160 characters. Unknown fields are rejected, so a caller cannot smuggle a free-text transcript or
override the reviewer identity. The request must use `Content-Type: application/json`; oversized
bodies fail with `413 payload_too_large`.

**Response 201 / 200:**

```json
{
  "ledgerId": "4fd2d8f1-...",
  "taskType": "review-bounded",
  "reviewerUsefulness": "pass",
  "reviewerIdentity": "reviewer-admin",
  "reviewerUsefulnessTs": "<RFC3339 UTC>",
  "notesPresent": true,
  "noteChars": 36,
  "writeState": "recorded"
}
```

A first write returns `201 recorded`. An exact authenticated retry returns `200 unchanged` and
preserves the original timestamp. A different write against the same row returns
`409 reviewer_usefulness_conflict`, with a content-blind machine-readable conflict body:

```json
{
  "error": {
    "type": "invalid_request_error",
    "code": "reviewer_usefulness_conflict",
    "param": "ledgerId",
    "message": "Reviewer usefulness is already recorded differently (existing usefulness='pass', reviewer='reviewer-admin', ts='<RFC3339 UTC>', notesPresent=true, noteChars=36); attempted usefulness='redo', reviewer='reviewer-admin', notesPresent=false, noteChars=0. Exact retries are idempotent; differing overwrites are rejected."
  },
  "conflict": {
    "kind": "already_recorded",
    "existing": {
      "reviewerUsefulness": "pass",
      "reviewerIdentity": "reviewer-admin",
      "reviewerUsefulnessTs": "<RFC3339 UTC>",
      "notesPresent": true,
      "noteChars": 36
    },
    "attempted": {
      "reviewerUsefulness": "redo",
      "reviewerIdentity": "reviewer-admin",
      "reviewerUsefulnessTs": null,
      "notesPresent": false,
      "noteChars": 0
    },
    "mismatchFields": ["reviewerUsefulness", "notes"]
  }
}
```

`kind` is one of `wrong_task_type`, `shadow`, `superseded`, `missing_verifier`, or `already_recorded`. Unknown `ledgerId`
lookups return a bare `404 not_found` without reflecting the requested id. The actual atomic
boundary is the ledger row mutation itself: `recordReviewerUsefulness()` runs the
read/validate/conditional-update sequence inside one SQLite immediate transaction, so a race cannot
partially overwrite or double-record the reviewer-usefulness columns. The content-blind
`request_log` row is written afterward, best-effort, in a separate durability path.

**Errors:** unknown `id` → `404 not_found`; guest / monitor / owner-agent / static admin →
`403 route_not_allowed`; no bearer → `401 invalid_api_key`; bad content type, JSON, enum, notes, or extra field →
`400 invalid_request_error`; oversized body → `413 payload_too_large`; wrong task type, shadow,
superseded, missing verifier, or differing overwrite → `409 reviewer_usefulness_conflict`.

### POST `/v1/chat/completions`

OpenAI-compatible passthrough to LM Studio (micro-routed). `model` must be in the key's allow-list. Supports `stream: true` (SSE; the terminal frame carries `usage`).

Sampling controls (`temperature`, `top_p`, plus llama.cpp extensions `top_k` and `min_p`) pass through. `max_tokens` is clamped to the fleet-wide ceiling, except exact models configured in `HOMESERVER_MODEL_MAX_TOKENS` may explicitly request their higher ceiling, and owner-tier keys with no credit cap or daily budget may explicitly request up to `HOMESERVER_OWNER_MAX_TOKENS` (default 262,144; the model's context window still bounds generation); omitting `max_tokens` always keeps the conservative fleet default. `max_completion_tokens` (OpenAI's newer name, and what pi sends by default) is accepted as an alias under the same rules; `max_tokens` wins when both are sent, and neither the alias nor llama.cpp's native `n_predict` is forwarded beside the clamped value (`INFER-678`).

**Response 200 (non-streaming):** standard OpenAI chat-completion body (`id`, `object`, `created`, `model`, `choices[].message`, `usage{prompt_tokens, completion_tokens, total_tokens}`).

**Errors:** unknown model → `400 model_not_found` (`param: "model"`); `max_tokens <= 0` → `400 invalid_request_error` (`param: "max_tokens"`); an invalid `X-Content-Capture` value → `400 invalid_request_error` (`param: "x-content-capture"`).

`X-Content-Capture: none` stores metadata only for this call and is echoed as `X-Content-Capture: suppressed`; see *Per-call content-capture opt-out*.

### POST `/v1/audio/speech`

Swedish text to speech (INFER-706), in the shape of OpenAI's route. Needs a key of scope `tts` (or
`admin`); any other key gets `403 route_not_allowed`. Off unless `HOMESERVER_TTS_SOCKET` is set
(then `404`). Setup: `deploy/tts/README.md`.

| Field | Required | Value |
|---|---|---|
| `model` | yes | `piper-sv` |
| `input` | yes | The text, at most 2,000 characters |
| `voice` | no | `nst`, the only voice |
| `response_format` | no | `wav`, the only format |
| `speed` | no | 0.5 to 2, default 1 |

Any other field or value gives `400 invalid_request_error`; a body over 32 KiB gives `413`. The
answer is the whole file, `audio/wav` (mono, 16-bit, 22.05 kHz), with `Cache-Control: no-store`.

One character counts as one token against the key's rpm, tpm, daily and credit limits; a failed call
costs nothing, except that a call the client abandons while it is spoken, or a text that gives more than
5 minutes of audio (`400`), is charged. Speech runs on the CPU in two slots of its own, so it never takes the GPU slot, but it
is refused during a maintenance window like other inference. When the sidecar is busy the answer is
`503 server_busy`, when it is down `502`, and after 60 seconds `504`. Text and audio are never
logged or stored, also for owner keys. The model is not listed in `/v1/models`.

### POST `/v1/images/generations`

OpenAI-compatible text→image. **Inert** unless the box sets `HOMESERVER_IMAGE_URL` (else `404 not_found`). Three advertised models, each a tier: `image-fast` (synchronous), `image-balanced` and `image-high` (asynchronous jobs). `model` must be in the key's allow-list (empty = all).

**Request:** `{ "prompt": string, "model": "image-fast"|"image-balanced"|"image-high", "n"?: number, "size"?: string, "response_format"?: "b64_json" }`.
- `prompt` required (≤ `HOMESERVER_IMAGE_PROMPT_MAX_CHARS`) → else `400` (`param: "prompt"`).
- unknown `model` → `400` (`param: "model"`); not in allow-list → `403 model_not_allowed`.
- `n` clamped to `[1, HOMESERVER_IMAGE_MAX_N]`; non-int/≤0 → `400` (`param: "n"`).
- `size` must be in `HOMESERVER_IMAGE_SIZES` → else `400` (`param: "size"`).
- `response_format: "url"` is not supported → `400` (`param: "response_format"`); only `b64_json`.

**Metering:** worst-case `n × per-image credits` reserved up-front (402 on overdraft, BEFORE any work); `n` image-units charged against the per-key quota (429 on exceed); both reconciled to the **delivered** count; full refund on failure/timeout/cancel.

**Response — fast tier (synchronous) 200:** `{ "created": number, "data": [{ "b64_json": string }, ...] }`.

**Response — balanced/high tier (asynchronous) 202:** `{ "id": "imgjob_…", "status": "queued", "model": string, "n": number, "created": number, "expires_at": number }`. Errors: `502 upstream_unavailable` / `504 upstream_timeout` on a sidecar fault; `503 server_busy` if the single diffusion slot can't be acquired.

### GET `/v1/images/generations/jobs/{id}`

Poll an async job. **Scoped to the creator** — a non-owner or unknown id returns a bare `404` (no enumeration oracle). Body: `{ id, status: "queued"|"running"|"succeeded"|"failed"|"cancelled"|"expired", model, n, created, expires_at, error?: { code }, data?: [{ b64_json }] }` (`data` present only while `succeeded` and un-expired). Malformed percent-encoding in `{id}` → `400 invalid_request_error` rather than a 500 (#229).

### DELETE `/v1/images/generations/jobs/{id}`

Cancel + refund a job, **idempotent**. Scoped to the creator (`404` otherwise). Body: `{ id, status }`. Malformed percent-encoding in `{id}` → `400 invalid_request_error` rather than a 500 (#229).

### POST `/delegate` (owner-admin only)

Ledger-gated one-shot delegation: classify task type → consult ledger → run a local model → record a ledger row. The handler accepts `modelId` (pin the local model), `frontierModelId` (run a frontier-fallback arm via OpenRouter), and a `verifier` **spec** that attaches a deterministic pass/fail grader — so a delegated run produces a real ledger verdict (`pass`/`fail`) instead of `unverified`, which is what lets the ledger actually *learn* from nightly traffic (#14, ADR-004).

**Request:** `{ "prompt": string, "taskType"?: string, "systemPrompt"?: string, "maxTokens"?: number, "modelId"?: string, "temperature"?: number, "topP"?: number, "topK"?: number, "minP"?: number, "seed"?: number, "frontierModelId"?: string, "delegatorModelId"?: string, "premiumBaselineModelId"?: string, "verifier"?: VerifierSpec, "responseFormat"?: ResponseFormat, "learningTaskStamp"?: HuginRequestStamp }`. Sampling ranges are `temperature ∈ [0,2]`, `topP/minP ∈ [0,1]`, integer `topK ≥ 0` (`0` disables llama.cpp's top-k cutoff), and integer `seed ≥ 0`. On the M5 path a requested `temperature` of 0 is sent as 0.6 (the anti-degeneration floor); the ledger row's `effective_sampling_json` records the temperature and seed actually sent, with `temperatureFloorApplied`. With no `seed`, none is sent; with a `seed`, the single #164 format retry uses `seed + 1`. See `docs/sampling-reproducibility.md`.
- On the M5 `/delegate` path, the established reasoning-model safety floor maps an accepted
  `temperature: 0` to `0.6`; raw OpenAI chat and MCP `ask` forward an explicit zero unchanged.
- `prompt` required → else `400 invalid_request_error` (`param: "prompt"`).
- `modelId` / `frontierModelId` / `delegatorModelId` / `premiumBaselineModelId` must be strings
  when supplied → else `400` (`param` names the bad field).
- `verifier` is an allow-list of parameterised verifiers (never arbitrary code; see `verifier-registry.ts`); a malformed spec → `400` (`param: "verifier"`):

  | `type` | params | passes when |
  |--------|--------|-------------|
  | `nonEmpty` | `minLen?` (default 1) | output length ≥ `minLen` |
  | `answerIs` | `expected` (string), `ci?` (default true) | output contains `expected` |
  | `exact` | `expected` (string), `ci?` | normalized output equals `expected` |
  | `containsAll` | `subs` (string[]), `ci?` | every substring present (partial score otherwise) |
  | `matches` | `pattern` (string), `flags?` | regex matches output |
  | `numeric` | `expected` (number), `tol?` | last number in output within `tol` |
  | `maxLength` | `max` (number), `min?` | output length in `[min, max]` |
  | `jsonValid` | — | output parses as JSON |

  Example: `{ "prompt": "What is 6*7?", "delegatorModelId": "claude-sonnet-5", "verifier": { "type": "numeric", "expected": 42 } }`.

**Response 200 — `DelegationOutcome`:**
```ts
interface DelegationOutcome {
  delegated: boolean; escalate: boolean;
  taskType: string; modelId: string; decisionReason: string;
  outcome?: "pass" | "partial" | "fail" | "error" | "unverified";
  score?: number | null;
  output?: string;
  metrics?: { latencyMs: number; ttftMs: number; promptTokens: number; completionTokens: number; tokPerSec: number };
  verifierNotes?: string; ledgerId?: string;
  finishReason?: string | null;
  truncated?: boolean;
  frontierOutput?: string; frontierModelId?: string; frontierError?: string;
  costTrace?: {
    costStatus: "verified" | "unverified" | "failed" | "escalated" | "not_applicable";
    delegatorModel: string | null;
    premiumBaselineModel: string;
    actualBaselineCostUsd: number | null;
    premiumBaselineCostUsd: number | null;
    m5MarginalCostUsd: number;
    m5AmortizedCostUsd: number;
    verifiedSavingsActualUsd: number;
    verifiedSavingsPremiumUsd: number;
    potentialSavingsActualUsd: number;
    potentialSavingsPremiumUsd: number;
    notes: string[];
  };
  learningTaskGatewayEcho?: LearningTaskGatewayEcho;
}
```

When the local backend terminates with `finish_reason: "length"`, `/delegate` fails closed:
`outcome` is `error`, `truncated` is `true`, `finishReason` is `"length"`, and no partial output is
passed to the verifier or returned as `output`. The ledger row records
`error_class = "truncated"` plus best-effort token/timing diagnostics, and normal frontier
escalation remains available. A clean backend finish may expose its terminal reason with
`truncated: false`; backends without a terminal-reason signal omit both fields.

A cloud answer from `frontierModelId` that is cut at its token limit is not returned either:
`frontierOutput` is absent and `frontierError` says why. The limit is the one
the local call got: the request's `maxTokens` within the gateway's ceiling, or
`HOMESERVER_PER_REQUEST_MAX_TOKENS` when the request has none.

Supplying `learningTaskStamp` opts this real Hugin inference path into LearningTaskContract v1 and
requires an explicit matching `taskType`. The gateway validates the fresh preflight and actual
authenticated principal before admission, then claims the shared durable replay guard and returns
the exact principal-bound `learningTaskGatewayEcho`. Once a stamped `/delegate` admission is
durably claimed, it survives every downstream exception because inference may already have begun.
An exact retry returns the retained echo and an explicit unavailable-outcome error without starting
another model run. Omitting the stamp preserves the legacy API and response shape, but that call is
explicitly ineligible for joined learning-task evidence.

`costTrace.verifiedSavings*` is zero unless the local verifier returns `pass`; see
`docs/delegation-cost-accounting.md` for the accounting rules and env knobs.

### POST `/delegate/jobs` and GET `/delegate/jobs/{id}` (owner-admin only, INFER-63)

Admit-then-queue for **stamped** `/delegate` work. The caller gets a durable receipt before any
queue wait, model load or inference, so a short admission timeout can be kept apart from a longer
execution budget. The request body, the validation, the orchestration and the outcome body are those
of `POST /delegate`; `learningTaskStamp` is required (`400`, `param:"learningTaskStamp"`). The
synchronous route is unchanged.

| Answer to POST | Meaning |
|---|---|
| `202` | Admitted. The LearningTask admission and the job were committed together before this answer. |
| `200`, `replayed:true` | Exact retry: the job this identity already has, in its current state. Nothing new runs, even after a restart. |
| `200`, `learningTaskAdmission.recovered:true` | The identity was first used on `POST /delegate`; same recovery answer as there. |
| `409 learning_task_conflict` | The identity is bound to a different request. |
| `402`, `429` | Credit or quota limit. |
| `502 upstream_unavailable` | The model backend did not answer a bounded (1.5 s) status read. |
| `503 server_busy` | `busy_reason` is `maintenance`, `model_hold`, `key_parallel_cap`, `job_key_limit` (16 active jobs per key) or `job_gateway_limit` (32 in all). |

A `4xx`/`5xx` answer never claims the identity: the same request can be sent again. If the caller
loses the connection and does not know the answer, it repeats the exact request.

`GET /delegate/jobs/{id}` returns the job to the key alias that submitted it. For every other key an
existing job and an unknown one give the same `404`. All answers are `Cache-Control: no-store`.

```ts
interface DelegateJob {
  jobId: string;
  state: "queued" | "running" | "completed" | "failed";
  statusPath: string;                 // "/delegate/jobs/<jobId>"
  replayed?: boolean;                 // POST only
  inferenceMayHaveStarted: boolean;   // false = no model call was made for this job
  timing: {
    acceptedAt: string; startedAt: string | null; finishedAt: string | null;
    queueWaitMs: number | null;       // receipt → GPU slot (or → end, if it never got one)
    executionMs: number | null;       // GPU slot → end: memory admission, inference, verification, fallback
    inferenceMs: number | null;       // the outcome's local model call; null when it reported none
    modelLoadMs: null;                // not observable apart from the model call
    modelLoadIncludedIn: "inferenceMs";
    totalMs: number | null;           // receipt → end
  };
  error: { code: "queue_timeout" | "credential_not_authorized" | "interrupted"
               | "memory_refused" | "internal_error"; message: string } | null;
  result: DelegationOutcome | null;   // the body POST /delegate would have returned
  resultExpiresAt: string | null; resultExpired: boolean;
  learningTaskGatewayEcho: LearningTaskGatewayEcho;
}
```

- `completed` means that the gateway produced a `DelegationOutcome`. Read `result.outcome` and
  `result.escalate` for the verdict, exactly as with the synchronous route.
- `failed` is final for that identity. A new run needs a new attempt with a new stamp. It is safe
  from double inference when `inferenceMayHaveStarted` is `false`.
- A job waits for the ordinary owner slot. One job per key competes at a time, in the order they
  were accepted. It fails with `queue_timeout` after `HOMESERVER_DELEGATE_JOB_QUEUE_MAX_MS`
  (default 15 minutes). An exclusive maintenance window or a model hold makes it wait.
- The submitting key is checked again when the job's turn comes. A revoked, expired or narrowed key
  gives `credential_not_authorized`. Credits and quota are reserved at the receipt, settled to real
  usage, and refunded for a job that did not run.
- The caller's connection does not matter after the receipt. The prompt is never stored, so a
  gateway stop ends unfinished jobs as `interrupted`; they are not run again by themselves.
- The outcome is owner content. It is kept for 24 hours and then removed from the job row. After
  that `resultExpired` is `true`, and the ledger row remains the evidence.
- An exact retry on the synchronous `POST /delegate` returns the stored outcome when the job has one,
  else its recovery answer with `learningTaskAdmission.jobId`.
- There is no cancel. `HOMESERVER_DELEGATE_JOBS=off` refuses new jobs with `404`; reads keep working.

### GET `/admin/admission` (admin scope only, INFER-638 / INFER-663)

Answers "why is the gateway busy?" and "is it my own traffic or a guest?" without exposing content.
Admin scope only; every other key gets
the same `403 route_not_allowed` as `/admin/maintenance`. No inference, backend call, model load,
maintenance change or admission-state mutation.

```ts
interface AdmissionView {
  observedAt: string;               // ISO 8601
  coverage: "gateway_admitted_only"; // direct backend/loopback traffic is NOT represented
  maxInflight: number;
  inflight: number;
  maintenance: "off" | "guest" | "exclusive";
  modelHold: ModelHold | null;      // INFER-700, see POST /admin/maintenance/model-hold
  activity: {                       // owner-vs-guest summary across GPU + linked lanes (INFER-663)
    ownerActive: boolean;           // totalOwnerInflight > 0 or any queued owner waiter (incl. linked lanes)
    guestActive: boolean;           // totalGuestInflight > 0 or any queued guest waiter (incl. linked lanes)
    ownerInflight: number;          // GPU lane (attributed by submitting caller via activityLane)
    guestInflight: number;          // GPU lane (includes guest async image jobs scheduled by image-worker)
    backgroundInflight: number;     // preemptible measurement lease
    ownerQueued: number;            // GPU lane queue depth
    guestQueued: number;            // GPU lane queue depth (0 for direct HTTP; non-zero only for queued guest async image jobs)
    totalOwnerInflight: number;     // GPU + linked lanes combined
    totalGuestInflight: number;     // GPU + linked lanes combined
  };
  slots: Array<{
    id: number;                     // opaque, process-local
    kind: "request" | "background"; // background = preemptible measurement lease
    lane: "owner" | "guest" | null;
    key: string | null;             // key alias (never the key or its hash); an image job shows its submitter
    client: string | null;          // owner-only bounded label (MCP `project`, X-M5-Client or first User-Agent token); always null for guests/background (INFER-663)
    model: string | null;           // server-owned ids only (cached catalogue, never refreshed by this read, or configured models); else "unknown"
    route: string | null;           // chat | systemone | embedding | delegate | ask | tokenize | prompt_<utility> | audio | image | admin_load | background
    admittedAt: string;
    ageMs: number;
    queued: boolean;                // waited in the owner queue before admission
  }>;
  queued: Array<{
    id: number; position: number; lane: "owner" | "guest"; key: string | null;
    client: string | null;          // owner-only bounded label; always null for guests
    model: string | null; route: string | null; enqueuedAt: string; waitMs: number;
    keyCapped: boolean;             // held back by its own key's parallel cap, not a global slot
  }>;                               // the oldest 50 waiters
  queuedTotal: number;              // full owner-queue depth
  lanes: Array<{                    // linked lanes with their own slots: the CPU eval lane ("eval_cpu"), the resident decision model ("resident", GPU)
    lane: string; maxInflight: number; inflight: number;
    slots: AdmissionView["slots"]; queued: AdmissionView["queued"]; queuedTotal: number;
  }>;
  rejections: {
    windowSeconds: 300;             // rolling window, 10 s buckets
    total: number;
    byReason: Record<"maintenance" | "model_hold" | "key_parallel_cap" | "at_capacity" | "owner_queue_timeout" | "memory_admission" | "lane_busy" | "upstream_busy" | "gpu_lease" | "job_key_limit" | "job_gateway_limit", number>;
  };
  asyncJobs: {                      // `client`: the same owner-only label as in slots (INFER-805)
    ask: { enabled: boolean; jobs: Array<{ id: string; state: "queued" | "running"; tasks: number; done: number; failed: number; queuePosition: number | null; createdAt: string; startedAt: string | null; client: string | null }> };
    image: { enabled: boolean; total: number; jobs: Array<{ id: string; key: string | null; model: string; state: string; n: number; createdAt: string; client: string | null }> }; // oldest 50 of `total`
    delegate: { enabled: boolean; jobs: Array<{ id: string; state: "queued" | "running"; createdAt: string; startedAt: string | null; client: string | null }> };
    notCovered: Array<{ store: string; reason: string }>; // currently code_loop and render
  };
}
```

Reason classes: `maintenance` (fence engaged), `model_hold` (a model hold is active and the request
is from a guest or not for the held model), `key_parallel_cap` (guest hit its `max_parallel`,
an owner key has `max_parallel <= 0`, an owner at cap lacks a non-empty `keyId`, or live cap
lookup failed), `at_capacity` (guest with every
slot taken), `owner_queue_timeout` (owner waited the full queue bound on a global slot or its
per-key `max_parallel` cap), `memory_admission` (host-memory admission refused a model start; answered as
`m5_memory_busy`; counted for HTTP, MCP `ask`, tokenize and prompt-utility refusals), `lane_busy`
(single-flight audio-upload or embedding lane occupied), `upstream_busy` (an admitted chat or
SystemOne request whose backend answered 503, or 429 on chat, returned as `server_busy`), `gpu_lease` (a code_loop start could
not take the GPU lease; code_loop `maintenance`, `model_hold`, `busy` and memory refusals map to the reasons above),
`job_key_limit` / `job_gateway_limit` (an async ask-job submission hit a per-credential or gateway-wide
active or retained cap; MCP answers `job_limit`). Counts cover refusals of inference work (HTTP, MCP
`ask`/tokenize/`submit_batch`, prompt utilities, code_loop starts)
on the GPU controller and its linked lanes, over a monotonic clock; conflicts on the admin maintenance
endpoints are operator-command answers and are not counted; retries inside async ask jobs and
the async image worker are excluded (their outcome is reported in the job). Like every
authenticated route, a call updates the key's usage counters and the request log; it changes no
admission, model or service state. Ask jobs
omit their owner because the owner binding is a credential hash; each running task appears in
`slots` under its key alias with route `ask`. Code-loop turns appear as `chat` slots.

### GET/POST `/admin/maintenance/model-hold` (admin scope only, INFER-700, INFER-751)

Reserves the GPU lane for one model, or for one owner key with any model, until a deadline, so that a
long owner run is not disturbed by model swaps. Off by default, held in memory, ends by itself.

- **POST** `{ on: true, model: string, ttlSeconds: number }` sets it. `model` is one exact id from the
  current catalogue; `ttlSeconds` is required, at most 172800 (48 h). With `key` instead of `model`, the
  exact alias of an active minted owner key that may call models, the hold serves that key and its models
  (INFER-751); the key must not expire before the hold ends.
  Repeating the call for the same model or key moves the deadline and keeps `id`; another one is `400`
  until the hold is lifted,
  and `502` means that the catalogue could not be read and nothing changed.
  `{ on: false }` lifts it. While an exclusive fence is active, setting a hold is `503`.
- **GET** and a successful **POST** answer `{ active: boolean, hold: ModelHold | null }`:

```ts
interface ModelHold {
  id: string;            // changes when a new hold starts
  model: string | null;  // in GET /admin/admission: "unknown" if no longer in the catalogue
  key: string | null;    // exactly one of model and key is set
  startedAt: string; expiresAt: string;
  otherInflight: number; // admitted earlier but outside the hold, or an unload being sent
  ready: boolean;        // otherInflight === 0
}
```

While it is active: guests get `503 server_busy` with `busy_reason: "model_hold"`, even for the held
model, because they would take a slot. Owners are served for the held model and refused for any
other, and for requests whose model is not known at admission (`/delegate`, images). A hold for a key
instead serves that key for any model and refuses every other key, also for a model that is loaded.
Images, `/delegate/jobs` and `code_loop` are refused for the held key too. Revoking or rotating that key does not
lift the hold, which then serves nobody until it is lifted or ends. `GET /admin/maintenance/window` leaves `key` out.
Owners queued outside the hold are refused at once, queued image jobs wait, background measurements and `code_loop`
do not start (`code_loop_start` answers `refusal: "model_hold"` with `retry_after_seconds`), and `POST /admin/models/unload`, an exclusive window and the gateway deploy are
refused. The CPU eval lane is unaffected. Neither maintenance fence lifts the hold.

Not covered: admitted requests are not aborted (wait for `ready`); a model start whose client left
may still be pending in llama-swap (INFER-698); llama-swap's own idle unload; an automatic
poison-clear unload; a gateway restart, which drops the hold;
a hold set after a running deploy made its check, so agree on deploys before a long run; traffic outside the gateway.

### POST `/admin/models/{load,unload,download}` (admin scope only)

- **load** — body `{ modelKey: string, contextLength?, parallel?, gpu?: "max"|"off"|"0".."1", ttlSeconds? }` → `LoadResult { ok, modelKey, identifier, contextLength?, durationMs, message }` (200 ok / 500 fail; missing `modelKey` → `400 invalid_request_error`, `param: "modelKey"`).
- **unload** — body `{ modelKey?: string }` (omit → unload all) → `{ ok, message }`.
- **download** — body `{ modelKey: string, wait?: boolean }` → `{ ok, started, message }` (fire-and-forget unless `wait:true`). `modelKey` is **syntax**-validated (charset; no leading `-`/`/`; no `..`; ≤200 chars) to block flag/path injection — this is **not** per-key model-allow-list enforcement: an owner key may load/download any syntactically valid key.

> **Model-swap ownership (ADR-004 / PR #10):** the gateway does **not** own model swapping at inference time — `llama-swap` does. `/admin/models/*` is explicit operator control, not the per-request hot-swap path.

---

## How Hugin's macro-router uses this

1. **Liveness:** `GET /healthz` before routing to the M5 node.
2. **Capability check:** `GET /ledger` (verdict per task_type) + `GET /models` (loaded/vision/tool-use) decide *whether* the M5 can take a sub-task. `delegate-local` → send it; `escalate-frontier` → keep it on a frontier model; `explore` → send a probe.
3. **Dispatch:**
   - **Ledger-gated sub-tasks** (nightly local work, verifiable one-shots) → stamped `POST /delegate` (admin-scope owner key). Attach the current preflight and stamp plus a `verifier` spec (and optionally `modelId`/`frontierModelId`) so the run is joinable and records a real `pass`/`fail` verdict; pass `delegatorModelId` so savings are estimated against the actual cloud brain. An unstamped call remains a legacy compatibility path and is not eligible for joined learning-task evidence. When the queue may outlast the caller's timeout, send the same body to `POST /delegate/jobs` and poll the job instead. Omit the verifier and the run records `unverified`; a later trusted grade becomes capability evidence only through the gateway/repo's defined evidence-import path. Hugin may retain its operational outcome, but must not create a competing capability ledger. Verified savings stays zero until trusted evidence lands.
   - **Raw inference** (chat, streaming, agent inner loops) → `POST /v1/chat/completions`.
4. **Backpressure:** honor `429` (quota) and `503` + `Retry-After` (owner preemption) — surface as a route-elsewhere or retry signal, never a hard error to the user.

Interactive L1/client access does not require Hugin. Authorized clients may use the raw OpenAI or
MCP surfaces directly when they already own the surrounding lifecycle. Hugin is the path for
durable, macro-routed tasks, not a mandatory inference proxy.

### Gateway release advertisement

For a minted owner key with `agent` or `admin` scope, or any key with an explicit
`embeddinggemma-2` grant (embedding grant or exact chat allow-list entry), authenticated
`GET /portal/me` includes `gateway.revision`, `gateway.client_version`
and `gateway.result_contract`. These contain only a full source SHA (or `null`), the
bundled client version (or `null`), and the code-loop result contract identifier.
The SHA is substituted by `git archive` at the accepted immutable release, then
held by the running process; an ordinary checkout reports `null`. It is source
identity, not proof that deployment probes passed. The mutable `.deployed-commit`
remains the deployment acceptance marker. Embedding clients pin this revision before each
call. Other guests and inference-scoped keys (including owner inference keys whose access is only
the implicit empty-allow-list grant), and legacy static admins receive no
`gateway` field. `inferenceObservation` stays limited to owner agent/admin keys. `Cache-Control: no-store` applies; no inference or administrative log access is needed.
