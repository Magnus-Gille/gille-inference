# M5 home-inference gateway and capability engine

The production serving, micro-routing, verification, and evidence spine for the **BosGame M5 /
Strix Halo 128GB** box. It serves local models behind authenticated OpenAI and MCP surfaces, protects
one serial GPU, and records admissible delegation evidence so the system learns what each
node/model can and cannot do.

The production backend is llama-swap/llama-server. LM Studio support is deprecated compatibility
code. Canonical system purpose and the L1/Hugin/M5 boundary are in
[`../../docs/architecture.md`](../../docs/architecture.md).

## The idea in one paragraph

The L1 Conductor normally runs outside this subsystem and may call it directly or through Hugin.
For a verified delegated task, the micro-broker classifies it, consults the **capability ledger** to decide
whether the local model is worth trying, calls the local model if so, **verifies the
output deterministically** (no cloud judge needed), records the graded outcome, and
tells the caller whether to **escalate** to a frontier model. Over time the ledger
accumulates a verdict per `(node, task_type, model)` — `viable` / `marginal` / `not_viable` /
`unknown` — which is exactly the data RQ5–RQ7 need.

## Components

| File | Role |
|---|---|
| `config.ts` | Env-driven config: upstream URL, gateway host/port, API keys, routing policy. |
| `model-admin.ts` / `llamaswap-admin.ts` | Model administration through llama-swap: catalogue, running observations, warm-up load, unload, and explicit unsupported download result. Shared types, validators and observation errors live in `model-admin-contract.ts`. |
| `ledger.ts` | The capability ledger. Records delegations; computes verdicts; `shouldDelegate()` policy. |
| `taxonomy.ts` | Task-type list + heuristic classifier. |
| `verifier.ts` | Deterministic verifiers (exact / contains / regex / numeric / JSON / maxlen / predicate) + a TypeScript compile-and-run gate. |
| `delegate-jobs.ts` | **Durable `/delegate/jobs` receipts** (INFER-63): the `delegate_jobs` table (content-blind except the outcome, which expires after 24 h), restart recovery, and the per-key FIFO queue that waits for an ordinary owner slot. |
| `verifier-registry.ts` | `buildVerifier(spec)` — construct a deterministic verifier from an untrusted JSON spec (allow-list, never arbitrary code). Lets `/delegate` HTTP callers attach a grader so the ledger learns (#14). |
| `orchestrator.ts` | `delegate()` — classify → policy → local call → verify → (disagreement-gate) → record → escalate. |
| `disagreement-gate.ts` | Cross-model disagreement as an instance-level escalation gate. On the UNVERIFIED path, a second cheap local model's answer is compared to the primary's; disagreement → escalate. The signal that beats self-confidence on real sub-tasks (AUROC 0.986 vs 0.807; `docs/cascade-gate-experiment-design.md`). Default-off; `shadow` mode records the signal without changing routing. |
| `gateway.ts` | Authenticated HTTP endpoint (LAN-bindable). Proxy + orchestrate + admin + ledger + MCP. |
| `mcp.ts` | MCP Streamable-HTTP transport (`POST /mcp`): `list_models` + `ask` tools, sharing the metered chat path (`runChatCompletion`) and the key's allow-list. `ask` enforces OWNER-TIER on its optional `files` param (blind-context delegation, issue #128) before expanding it via `blind-context.ts`. |
| `blind-context.ts` | Blind-context delegation (issue #128) — pure, DI-friendly path-safety module: expands an allow-listed `files` list into delimited context blocks. realpath-before-prefix-check (symlink + `..` traversal safe), per-file/total byte caps, null-byte binary heuristic. No principal/tier awareness by design (enforced by the caller, `mcp.ts`). |
| `cli.ts` + `probes.ts` | Driver + the verifier-backed experiment battery. |
| ~~`improve-loop.ts` + `improve-proposer.ts` + `vcs.ts`~~ | **RETIRED (#146)** — the overnight propose→apply→score→keep/revert loop and its `improve` CLI command. Zero production runs ever; `code-loop.ts` (see below) is the shipped, accepted self-improvement mechanism. |
| `gpu-lease.ts` | **GPU lease** (issue #88): concurrent heavy batch jobs SEQUENCE against the serial GPU instead of thrashing it with model swaps. Mutual exclusion is enforced by an OS-atomic `mkdir` lock (`.holder/`); per-waiter ticket files provide near-FIFO fairness + a queryable "who holds / who's waiting + ETA" view (pure `selectHolder()`). Crash-safe (heartbeat + stale-reclaim; a stolen lease fires `onLeaseLost`). `acquireGpuLease`/`release`/`gpuLeaseStatus`, driven by the `gpu` CLI command. |
| `maintenance-window.ts` + `maintenance-window-client.ts` | **Exclusive maintenance window** (issue #196): the isolated gateway identity acquires the canonical GPU lease, fences owner and guest admission, drains admitted/queued work, verifies stable llama-swap residency, and lends a bounded token to a same-authority operator command. Client failure/signals, lease loss, gateway shutdown, and TTL all restore fail-closed; credentials/tokens are excluded from child env and evidence. |
| `deep-research-*.ts` | **Deep-research harness** (`docs/deep-research-harness-design.md`): a bounded `plan→search→read→distill→verify→gap→synth→cite` pipeline of single model calls with deterministic glue. `deep-research-types.ts` (DI ports), `deep-research-config.ts` (env), `citation-verifier.ts` (deterministic trust anchor: claim→span **and** report-sentence→cited-source verification), `search-provider.ts` (SearXNG/Brave + breaker), `reader.ts` (Trafilatura/Jina + SSRF blocklist), `deep-research.ts` (pipeline), `deep-research-cli.ts` (`run` entry). Local-first, pluggable hybrid brain. |

## The learning / back-off policy

Per `(task_type, model)` the ledger tallies pass / partial / fail / error and derives a
verdict (thresholds are configurable in `config.ts`):

- **`unknown`** — fewer than `minSamples` (default 3) attempts. Keep delegating to learn.
- **`viable`** — success rate ≥ `viableThreshold` (0.7). Keep delegating.
- **`marginal`** — between `marginalThreshold` (0.4) and viable. Keep sampling up to the cap.
- **`not_viable`** — either `maxFails` (3) failures with zero passes (fast strike-out), or
  a low rate after enough samples. **Once frozen, stop delegating and escalate** — except
  an occasional `explorationRate` (10%) re-probe to catch a model that has since improved.

Infra errors (connection refused / 5xx) are **excluded** from the verdict — they say
nothing about the model. Empty/truncated/timeout outputs **do** count (they reflect the
budget-ceiling and self-verification-spiral failure modes from the project's findings).

This is the "don't re-delegate a failing task type more than needed to learn" rule:
clear failures strike out in 3 attempts; ambiguous ones are bounded by `maxSamples` (8).

## Production delegate policy

The optional `delegate-policy.ts` gate is stricter than the learning policy above. The
learning policy may delegate `unknown` lanes to gather evidence; production delegation should
only auto-call local inference for certified lanes: exact `(task_type, model, verifier)` evidence
with enough verified samples, high pass/partial rate, low capability-error rate, and bounded p90
latency. `HOMESERVER_DELEGATE_POLICY=shadow` computes and logs `allow|shadow|deny` without changing
routing; `enforce` escalates before local inference unless the lane is `allow`. Learning sources
such as probes/harvest/backfills bypass this production gate so evidence collection still works.

## Usage

```bash
# Fix/raise the active model's context (the admin path; safe to re-run)
tsx src/homeserver/cli.ts ensure-ctx --ctx 32768

# List models on disk + which is loaded
tsx src/homeserver/cli.ts models

# Run the experiment battery through the orchestrator (slow — exercises the local model)
tsx src/homeserver/cli.ts probe --all
tsx src/homeserver/cli.ts probe --type code-implement   # just one type
tsx src/homeserver/cli.ts probe --id code-slugify        # one probe

# See what the system has learned
tsx src/homeserver/cli.ts ledger

# One-off delegation
tsx src/homeserver/cli.ts delegate --type extract --prompt "Return only the year in: released in 1998"

# Mint / list / revoke per-key credentials (the plaintext is shown ONCE)
tsx src/homeserver/cli.ts keys mint --alias laptop --tier owner
tsx src/homeserver/cli.ts keys mint --alias gateway-admin --tier owner --scope admin
tsx src/homeserver/cli.ts keys mint --alias claude-agent --tier owner --scope agent
tsx src/homeserver/cli.ts keys mint --alias guest1 --tier guest --models qwen3-coder --rpm 30 --daily 200000
tsx src/homeserver/cli.ts keys list
tsx src/homeserver/cli.ts keys revoke --alias guest1
tsx src/homeserver/cli.ts keys touch-status                     # is a YubiKey touch required for admin keys, and which keys are enrolled (INFER-341)
tsx src/homeserver/cli.ts keys revoke --scope ask [--confirm]   # bulk, `ask`, `render`, `tts` or `maintenance` ONLY (rollback guard); dry-run unless --confirm. Mandatory before rolling back below the ask-scope version (and `--scope render` below the render-scope version)
tsx src/homeserver/cli.ts keys inventory --scope ask

# Legacy credential cleanup (INFER-152): counts-only static-key view, per-key worksheet, and
# in-place narrowing (scope may only go down; expiry may only be set or shortened).
tsx src/homeserver/cli.ts keys inventory --static
tsx src/homeserver/cli.ts keys inventory --plan [--json]
tsx src/homeserver/cli.ts keys restrict --alias harness --scope agent --expires-in 2592000 --dry-run
tsx src/homeserver/cli.ts keys limits --alias laptop --parallel 32 --rpm 1200 --tpm 5000000

# Rotate a leaked/refreshed key in ONE step (#99): revokes the active key for the name and mints a
# fresh one, inheriting its tier + scope + limits. Do NOT `revoke A` then `mint A` — `alias` is the PRIMARY
# KEY, so the revoked row keeps owning the name and the re-mint fails (a naive pipeline then clobbers
# the stored token with an empty value). --tier is only needed for a brand-new name.
tsx src/homeserver/cli.ts keys rotate --alias laptop

# Self-service invite (one-time code → friend self-issues their own key via the portal)
# --credits is a LIFETIME, non-resetting token cap (0 = unlimited); the code is shown ONCE.
tsx src/homeserver/cli.ts keys invite --credits 500000 --tier guest --model qwen3-coder --alias-prefix alice

# Easy owner shortcut (from anywhere on the box):
bin/invite alice              # 10M token lifetime cap, all models
bin/invite alice 1000000      # 1M token cap
bin/invite alice 1000000 qwen3-coder-next-80b   # restrict to one model

# Start the authenticated gateway
tsx src/homeserver/cli.ts serve
```

### Minting invites (owner-only, CLI-only)

**Invite minting is a local CLI operation only. There is no network/HTTP endpoint that
mints invites — friends can only redeem codes, never create them. This is the security
model: only someone with shell access to this box can mint a code.**

The short command (from the repo root, or any CWD — the script resolves its own path):

```bash
bin/invite <friend-name> [credits] [model]
```

| Argument | Default | Notes |
|---|---|---|
| `friend-name` | (required) | Used as the invite alias-prefix, e.g. `alice` |
| `credits` | `10000000` | Lifetime, non-resetting token cap (0 = unlimited) |
| `model` | (none) | Restrict to one model ID; omit for all-models access |

**Examples:**

```bash
bin/invite alice                              # 10M tokens, all models
bin/invite bob 1000000                        # 1M tokens, all models
bin/invite carol 1000000 qwen3-coder-next-80b # 1M tokens, one model only
```

After the command prints the invite code (shown **once only**), it also prints a
ready-to-copy "Share with <name>:" block: the public URL, redemption instructions,
formatted credit amount, and a pointer to the portal docs. Send that block to your
friend — they visit `https://inference.example.com`, paste the code, and get their key
without you having to do anything else.

The underlying full command (for automation or unusual flags):

```bash
NODE_OPTIONS=--no-deprecation tsx src/homeserver/cli.ts \
  keys invite --credits N --tier guest --alias-prefix NAME [--model M]
```

### Gateway API

| Method + path | Auth | Purpose |
|---|---|---|
| `GET /healthz` | none | Liveness + loaded models (for the router/uptime checks), plus content-free `codeLoopTransport: "available" \| "unavailable" \| "disabled"`. This checks the dedicated user-bus socket listener only when code loops are enabled. Overall `ok` remains independent of this field because ordinary inference can work while code loops cannot. It does not prove that a caged job can run. Also `gpuLease: { flock: 3, dirId, flockId, writable }` (INFER-633): every lease holder of this build takes the krutrok GPU kernel lock (`/var/lib/krutrok-render-gpu/gpu.flock`, created only by the krutrok installer), the lease directory's and lock file's device:inode as this process resolves them (no path) and whether it can list, create and remove entries there; the krutrok render installer, dispatcher and guard check it. |
| `GET /` · `GET /portal` | none | Serves the self-service portal page (HTML; `nosniff` + restrictive CSP + `no-store`). Per-IP throttled. |
| `GET /voice` | none | Serves the Swedish voice-assistant page (INFER-610; static HTML, the portal's hardening plus a hash-pinned script CSP, and `permissions-policy: microphone=(self)`). Holds no credential: the caller pastes their own key, and the page calls only `/v1/audio/transcriptions` (`pianissimo-sv` or `whisper-1`, `language=sv`), `/v1/chat/completions` (streamed, default `qwen4-35b-a3b`, `enable_thinking=false`) and `/v1/models` on the same origin, so normal auth, admission, credits and content-capture rules apply. One 16 kHz WAV per detected utterance; speech output is the browser's own synthesis, preferring on-device Swedish voices (cloud voices are labelled because the text then leaves the device). The ASR picker uses `pianissimo-sv` when `/v1/models` lists it, otherwise `whisper-1`. The key is kept in `sessionStorage`, or in `localStorage` when the user ticks "Kom ihåg". The CSP pins the page's inline scripts and style block by SHA-256 (computed from the shipped file; no `unsafe-inline`) and adds `base-uri`/`object-src`/`form-action 'none'`. Per-IP throttled. Needs https for microphone access. |
| `GET /host` | none | Serves the owner's host overview page (INFER-601; Swedish, static HTML with the same hash-pinned CSP as `/voice`, no microphone). It holds no host data and no credential: the owner pastes a key, kept in `sessionStorage` (or `localStorage` with "Kom ihåg"), and the page reads `GET /ops/host` once a minute while visible. Per-IP throttled. |
| `POST /portal/redeem` | none (the **code** is the credential) | `{code}` → `200 {key, alias, model, models, creditLimit}` (`Cache-Control: no-store`). Trades a one-time invite code for a freshly minted key. Uniform `409 invite_invalid` for an unknown **or** already-used code (identical body — no enumeration oracle); `400` for a missing code. Per-IP throttled (`HOMESERVER_REDEEM_RPM`, default 10 / 10 min) → `429`. |
| `GET /portal/me` | user | The dashboard's data source → `{alias, tier, scope, models, creditLimit, creditsUsed, rpm, tpm}`, plus `credits: {remaining, status, percentUsed, resets:false, includesReservations:true}`. Its `quota` is advisory: key callers receive `{scope:"key", snapshot, dailyResetsAt, advisory:true, includesReservations:true}`; shared static-tier callers receive `{scope:"shared_static_tier", snapshot:null, advisory:true, includesReservations:true}` to preserve privacy. It also returns `gateway` release metadata for minted owner agent/admin keys and keys with an explicit `embeddinggemma-2` grant, and `inferenceObservation` only for minted owner agent/admin keys (`Cache-Control: no-store`). The latter is a global, content-blind request-log timestamp for the last observed successful admitted M5 inference, or `none`/`disabled`/`unavailable`; it does not establish current inference health or the health of either ingress route. |
| `GET /v1/api-keys/{id}/usage` | user (own key: `me` or its alias); admin for any alias | Requests, tokens and measured energy with CO2e for a period (`start_date`, `end_date`; at most 90 days), in total, per day and per model; admin keys also get the host total. Responses to chat and embeddings carry the same figures per request in `usage.emissions`. Method and limits: `docs/energy-methodology.md` (INFER-747). |
| `GET /portal/capture-policy` | user | Effective content-capture preflight for the calling principal (INFER-344): per route class (`chat`, `ask`, `code_loop`, `delegate`, `embeddings`) `available`, `capture` (`content`/`metadata_only`/`none`), `retention` (`horizon_days` is `"unknown"` whenever data is persisted) and `per_call_opt_out`, plus `observed_at` and `policy_id`. Content-free, `no-store`, derived from `shouldCaptureOwnerContent`; see `docs/gateway-api-contract.md`. |
| `GET /portal/stats` | none | **PUBLIC, content-blind grand aggregate** powering the portal's "Served so far" card → `200 {total_tokens, total_requests, since}` (`Cache-Control: public, max-age=30`). Summed from the **durable** `request_log` (survives restarts — the honest "served so far"), NOT the in-memory Prometheus counters. Exposes ONLY fleet-wide totals — never any per-user / per-key / per-alias / per-model / content dimension. Per-IP throttled (shares the redeem window). Deliberately distinct from authed `/metrics`. |
| `GET /portal/model-evals.json` | none | **PUBLIC, content-blind** feed powering the portal's "New model evaluations" card → `200 {generatedAt, count, models: [{id, quant, sizeGB, passRate, tokPerSec, verdict, served, evaluatedAt}]}` (`Cache-Control: public, max-age=300`). Reads the historical manual model-evaluation registry (`model-registry.ts`) — no prompts, no request content, just per-model benchmark verdicts. A read failure degrades to an empty `{count:0, models:[]}` rather than an error. Per-IP throttled (shares the redeem window). |
| `POST /v1/models/{model}/apply-template`, `POST /v1/models/{model}/tokenize` | user | **Exact prompt-token counting** (INFER-627). Native llama-server utilities on the same llama-swap upstream that serves the model's chat completions, so the template and tokenizer are that server's own. `apply-template` takes a chat-completions body (`messages`, `tools`, `tool_choice`, `chat_template_kwargs`, …; `model`, `node`, `stream`, `stream_options`, `id_slot` and `n_cache_reuse` are dropped as in a completion) and returns `{prompt}`. `tokenize` takes exactly `{content, add_special?, parse_special?, with_pieces?}` and returns `{tokens}`; to count what a chat completion will see, send the `prompt` from `apply-template` with `"add_special": true, "parse_special": true` (llama-server's own `/tokenize` defaults are `false`). A body `model` must equal the path model and `node`, if given, must be `m5`. Same model allow-list and grant-only rule as chat (`403 model_not_allowed`), key RPM and concurrency, GPU and host-memory admission (may cold-load the model; `HOMESERVER_CALL_TIMEOUT_MS`). One request against RPM each, no tokens or credits. llama-swap text models only. Replies are bounded to 16 MiB and must be the native shape; an unsupported model or malformed reply is an error, never an estimate. Nothing is content-logged. |
| `POST /v1/chat/completions` | user | OpenAI-compatible proxy to LM Studio/llama.cpp. `temperature`, `top_p`, and llama.cpp extensions `top_k`/`min_p` pass through. Prompt caching is server-owned and forced on for the ordinary exact-common-prefix path; client-supplied `id_slot` and `n_cache_reuse` are stripped so one principal cannot select a shared slot or alter the reviewed cache policy. `tool_choice: "none"` removes `tools` and `tool_choice` before forwarding (INFER-608): llama.cpp still renders tools into the template for `none` with its parser off, so a model could leak raw call markup into `content`; a history with `tool_reference` parts is forwarded unchanged. `apply-template` counts the same stripped body. A changed message/file prefix naturally diverges and its suffix is re-evaluated; the gateway stores no repository path or prompt cache. `max_tokens` uses the fleet cap unless an exact model has a higher configured ceiling. Before admission, TPM, daily budget and credits reserve a prompt estimate plus the capped completion allowance (`max_tokens`). The prompt estimate is raw body characters / 4, except that each `image_url` part counts a fixed 4,096 tokens and the raw length of its `data:image/*;base64,` field is not counted as text (INFER-548). The charge is reconciled to reported usage afterwards (for `owner`-tier keys on chat and MCP `ask` calls with reported usage, backend-confirmed prefix-cached prompt tokens are discounted from the 60s TPM sliding window while RPM, daily budgets, lifetime credits, metrics and guest TPM retain full tokens; `INFER-784`). Without a usage frame, a successful stream is billed the prompt estimate plus the capped completion allowance (the ordinary ceiling, never an owner's uplift), and a successful non-streaming response the prompt estimate alone. Refused with `402 credits_exhausted` when the key's lifetime credit budget is spent. Successful `2xx` responses carry `X-Served-Model` with the canonical trusted roster ID on M5 or configured `cfg.orin.model` on Orin (omitted when identity inspection is `off`, when empty/`"unknown"`/`"none"`/unresolved, or on a non-streaming `shadow` mismatch; never echoes a raw client model string; sent before the first SSE byte on streams, so a streaming `shadow` mismatch keeps it). For M5 chat completions, `request_log` records nullable `queue_wait_ms` (when admission waited >5 ms) plus llama.cpp `timings` metadata (`prefill_ms`, `decode_ms`, `prefill_tokens`, `decode_tokens`, best-effort from the final SSE frames when streaming) when present, and `NULL` otherwise. |
| `POST /v1/systemone` | user | Typed `noul`/`choice`/`score` decisions for explicitly configured llama-swap models (`HOMESERVER_SYSTEMONE_MODELS`); text or JSON-object state, 1–16 schema-valid questions, 256 KiB UTF-8 JSON body cap (262,144 bytes, including state, questions and formatting), no images/streaming/keep-alive. Nimble checks every complete prompt against its input bound before scoring. The default input bound is 8,192 tokens: Clef reserves one shared prompt, while Nimble and Decider reserve one bound per question. Nimble alone accepts optional `input_token_limit` from 1–8,192 (default 8,192). Eight default Nimble questions reserve 65,536 tokens and may receive `400 request_exceeds_quota` under a 60,000-token TPM limit; a smaller bound such as 2,048 can fit if prompts fit. Actual temporary TPM/daily quota hits return `429 rate_limit_exceeded`. Native context rejection is sanitized as `400 context_length_exceeded`; temporary backend busy is `503 server_busy` with `Retry-After`, and timeout is `504 upstream_timeout`. Native Nimble shared-prefix metadata changes billed input accounting only; legacy metadata omission and Decider use raw input billing. Failed calls charge zero. Do not automatically replay unknown outcomes or retry `402`. Decision models cannot be called through chat or MCP `ask`. See [customer contract](../../docs/systemone-customer-access.md). |
| `POST /v1/embeddings` | user | OpenAI-shaped EmbeddingGemma 2 vectors for explicitly enabled `embeddinggemma-2` (`HOMESERVER_EMBEDDING_MODELS`). Text accepts one string or 1–16 strings and at most 32 KiB JSON. When `HOMESERVER_EMBEDDING_MEDIA_ENABLED=true` is activated with a verified projector, bounded wrapped text/image/audio/video inputs are also accepted (8 MiB JSON cap; contract below). `encoding_format` is `float` or `base64`; optional `user` and `dimensions` 128/256/512/768. Vectors are validated and L2-normalized after truncation. Guest keys require an explicit embedding grant or exact ID in their restricted ordinary allow-list. Shares admission, quotas and ordinary credits with chat; successful `usage.prompt_tokens` is charged, failures zero. Embedding models are excluded from chat, MCP `ask`, and automatic delegation. |
| `GET /v1/capabilities/learning-task` | user | **LearningTaskContract v1 preflight.** Returns the closed four-feature capability advertisement, `service:gille-inference` identity, exact observation/expiry clocks, and an opaque advertisement ID bound to the current process/configuration epoch (`Cache-Control: private, max-age=900`). Hugin must carry this exact fresh response for every new stamped `/delegate` or `code_loop_start` claim; stale, downgraded, cross-principal, or cross-epoch new claims fail closed. Exact authenticated durable admission recovery remains available after expiry/restart without executing new work. |
| `POST /v1/roster-proposals` | minted logical `service:hugin` owner | Content-blind roster-proposal validation and durable admission only. This rotation-family credential is route-scoped before generic owner dispatch and receives `403` everywhere except proposal submit and exact own-read. No apply/re-arm/widen/model-admin operation. Production rejects until the atomic five-state roster observer, common provider fence/mutator lock, and all restore/template/canary registries are configured; see `docs/roster-proposal-contract.md`. |
| `GET /v1/roster-proposals/:proposalId` | owner | Principal-scoped durable proposal read; no list surface. |
| `GET /v1/capabilities/review-lane` | user | **Review-lane preflight (#74).** No-I/O, content-blind lookup of which lane a review task TYPE will get — `code-review` is always `frontier-only` (unchanged); `review-bounded` (the three bounded subtasks: classify-findings / detect-anti-pattern / verify-output-shape) is `local-advisory` and reports `advisoryOnly`/`promoted`. The response also advertises reviewer-usefulness recording truthfully for the CURRENT caller: only a minted owner-tier admin key with a non-empty logical alias reports `available:true`; guest, owner-agent, and identity-less static admin callers get `available:false` with the stable enums `requires_owner_admin`, `requires_minted_owner_admin`, or `missing_reviewer_identity` as applicable. Monitor-scope keys are outside this endpoint entirely and get `403 route_not_allowed` from the read-only monitor fence. Requests without a bearer key get `401 invalid_api_key`. Lets an orchestrator decide before spending a `/delegate` round trip, so it never waits on a local review result that will not come. See `docs/review-bounded-lane.md`. |
| `POST /v1/audio/transcriptions` | user | **OpenAI Whisper-compatible speech-to-text.** Multipart `file` (required) + `model` / `language` / `response_format` / `temperature` / `prompt`. Forwards the audio to whisper-server (`HOMESERVER_WHISPER_URL`, default `http://127.0.0.1:8092`) `POST /inference`; only the exact `model=pianissimo-sv` goes instead to the optional Klang Pianissimo CPU sidecar (`HOMESERVER_PIANISSIMO_URL`, unset = not offered → `400 model_not_found`; Swedish only, so another explicit `language` is `400`; the sidecar accepts clips up to 120 s by default, so longer files fail as `502` with no charge, and `whisper-1` remains the path for long recordings; INFER-610, `deploy/pianissimo/`), which is listed in `/v1/models` and allow-listed per key like `whisper-1`. Always requesting `verbose_json` so the backend's top-level `duration` is available. **Metered by audio-seconds with RESERVE→RECONCILE billing (mirrors the chat path):** before transcribing, the worst case `ceil(HOMESERVER_AUDIO_MAX_SECONDS) * HOMESERVER_AUDIO_CREDITS_PER_SECOND` is reserved **atomically** against the lifetime credit cap — insufficient budget ⇒ `402 credits_exhausted` and **no transcription** (closes the TOCTOU + overdraft). After the backend returns, a **valid** `duration` (finite, `0 < d ≤ audioMaxSeconds`) reconciles **down** to `ceil(duration) * rate`; a **missing / 0 / non-finite / over-cap** duration on a 2xx is a backend FAULT and is charged the **clamped worst case** (never 0). Enforces per-key **RPM/TPM/daily** quota → `429` + `Retry-After`; TPM/daily rejection messages state limits and estimates in audio-seconds. Upload hardened: a declared `Content-Length` over `HOMESERVER_AUDIO_MAX_BYTES` (default 32 MiB) is rejected **`413 payload_too_large`** before buffering; an idle/socket read timeout (`HOMESERVER_AUDIO_READ_IDLE_MS`, default 30 s) drops slow-loris clients. `400` for a missing file or an out-of-range `temperature` (must be in `[0,1]`); `502/504` on backend unavailable/timeout (full refund — charge 0). Returns the client's `response_format` (`json` → `{text}`, `verbose_json` → full object, `text` → plain body). Content-blind: the transcript is **never** in request_log / metrics; owner-logged **only** under the owner guard (`tier===owner && keyHash!==null`). |
| `POST /v1/audio/speech` | **tts** (or admin) | INFER-706 Swedish text to speech, OpenAI-shaped: `{model:"piper-sv", input, voice?, response_format?, speed?}` → `audio/wav`. At most 2,000 characters, counted as tokens. A Piper sidecar on the CPU with its own slots; content-blind. `404` unless `HOMESERVER_TTS_SOCKET` is set. Contract: `docs/gateway-api-contract.md`; setup: `deploy/tts/README.md`. |
| `POST /v1/images/generations` | user | **OpenAI-compatible text→image.** Three advertised models, each a tier: `image-fast` (synchronous → `200 {created, data:[{b64_json}]}`), `image-balanced` + `image-high` (asynchronous → `202 {id:"imgjob_…", status:"queued", …}`). **Inert** unless `HOMESERVER_IMAGE_URL` is set (else `404`). **Metered like the audio path:** worst-case `n × per-image credits` reserved up-front (`402` on overdraft, before any work), `n` image-units against the per-key quota (`429`), both reconciled to the **delivered** count; **full refund** on failure/timeout/cancel. TPM/daily rejection messages state limits and request counts in image units. A dedicated **single-slot diffusion worker** acquires the shared admission slot only around the sidecar dispatch (owner chat can still preempt; an honest guest at cap gets `503`). `403 model_not_allowed` off the allow-list; `502/504` on sidecar fault. Content-blind: the prompt + bytes are **never** in `image_jobs` / request_log / metrics; owner-logged **only** under the owner guard. Forwards to an sd-server-style sidecar (`HOMESERVER_IMAGE_URL`, e.g. `http://127.0.0.1:8093`) `POST /v1/images/generations`. |
| `GET /v1/images/generations/jobs/{id}` | user | Poll an async job (scoped to the creator; bare `404` otherwise). `succeeded` returns `data:[{b64_json}]` until the result TTL sweeps it (`expired`). |
| `DELETE /v1/images/generations/jobs/{id}` | user | Cancel + refund a job, **idempotent**; scoped to the creator. |
| `POST /mcp` | user | **MCP Streamable-HTTP transport** (JSON-RPC 2.0). Exposes the local models to an MCP client as tools — `list_models` + `ask` (all keys; an owner `scope=ask` key sees only `tokenize`, `list_models`, `model_status` and `ask` — plus `host_snapshot` for a granted connector sign-in, below — without the `files` input, and may call no other route) and, for a real minted owner-tier key with `scope=agent\|admin`, `code_loop_start` / `code_loop_status` / `code_loop_result` plus `record_adoption_evidence` (invisible + unknown-tool-shaped error otherwise, #116/#136). `host_snapshot` (INFER-594, read-only M5 host observer snapshot, see `docs/m5-observe.md`) is visible to a real minted owner key with `scope=agent\|admin`, and to an owner-consented connector sign-in whose OAuth grant id (`oauth list`) is listed in `HOMESERVER_HOST_SNAPSHOT_OAUTH_GRANTS` (never a bare ask key; narrowing the backing key never adds access); unknown-tool-shaped otherwise. The credential is re-checked before the read and before the answer (`credential_revoked`); files are opened without following symlinks; warnings are a `warnings` list inside the JSON. At most 2 calls are read and sent at once; a slot is held until the response is sent, the client leaves, 30 s pass without progress or 60 s in total (`host_snapshot_busy` otherwise). The adoption tool accepts only a closed, content-free evidence shape; its weekly dashboard is separate from evaluation/synthetic lab traffic and remains **SHADOW** for routing. Report calls suppress normal per-request correlation logs and are transiently telemetry-rate-limited. The first 25 valid reports per server day retain individual low-cardinality rows; later reports are coalesced into bounded content-free v2 aggregates preserving closed harness and execution-mode attribution. Legacy aggregates remain unchanged; windows with legacy or malformed attribution stay **INCOMPLETE**. Both overflow tables retain 90 days. Its structured acknowledgement distinguishes `retained`, `aggregated`, and `dropped`, uses telemetry-scoped limit reasons, and explicitly says inference availability is unaffected. Retry guidance applies only to `record_adoption_evidence`, never `ask`, `code_loop`, model access, credits, or owner inference. `ask` runs through the **same metered path** as `/v1/chat/completions` (credit reserve → quota → admission → reconcile) and the **same model allow-list**; it accepts optional `delegator_model_id` for savings accounting and an **OWNER-TIER** optional `files` array (blind-context delegation, issue #128). Its structured result exposes `finish_reason`, explicit `truncated`, content-blind `usage`, and `metered:true`; a token-limit finish returns `isError:true`, keeps the paid partial answer in the content block behind a loud warning, and means any retry is a new billable call. `GET /mcp` → `405`. See *MCP transport* + *code_loop* below. |
| `GET /.well-known/oauth-protected-resource[/mcp]`, `GET /.well-known/oauth-authorization-server` | public (only when `HOMESERVER_OAUTH=on`) | **INFER-518 OAuth discovery** (RFC 9728 / RFC 8414) for remote MCP clients such as claude.ai connectors. `404` while OAuth is off. With OAuth on, a `401` from `POST /mcp` carries `WWW-Authenticate: Bearer resource_metadata="…"`. |
| `POST /oauth/register`, `GET|POST /oauth/authorize`, `POST /oauth/token`, `POST /oauth/revoke` | public (only when `HOMESERVER_OAUTH=on`) | **INFER-518 OAuth 2.1** for `POST /mcp`: dynamic registration limited to an exact redirect allow-list, a consent page that requires a one-time operator consent code, PKCE S256, rotating refresh tokens. Access tokens (`hs_oat_…`) are accepted on `POST /mcp` only and carry exactly the authority of the `ask`/`inference` key the consent code was minted for. See *OAuth for remote MCP clients* below. |
| `POST /delegate` | **owner-admin** | Orchestrated evidence-writing path: `{prompt, taskType?, systemPrompt?, maxTokens?, modelId?, temperature?, topP?, topK?, minP?, seed?, frontierModelId?, delegatorModelId?, premiumBaselineModelId?, verifier?, responseFormat?, learningTaskStamp?}`. A stamp opts the real Hugin inference lane into v1, requires explicit matching `taskType`, and returns `learningTaskGatewayEcho`; unstamped traffic remains legacy/ineligible. Sampling controls (including an explicit `seed`) are validated and threaded to the local call; the sampling actually sent is stored on the ledger row. `modelId`/`frontierModelId` pin the local model + optional frontier fallback; `verifier` grades output so the ledger learns; `responseFormat` optionally grammar-constrains decode. Agent/guest → `403 route_not_allowed`. See `docs/gateway-api-contract.md`. |
| `POST /delegate/jobs`, `GET /delegate/jobs/{id}` | **owner-admin** | **Durable admit-then-queue for stamped `/delegate` work** (INFER-63). Same body; `202` with a `queued` receipt once the admission and the job are committed, before any queue wait, model load or inference. The job is read by its submitting key alias only: `queued`/`running`/`completed`/`failed`, separate queue, execution and inference times, and the outcome for 24 h. An exact retry returns the same job. The prompt is never stored; a gateway stop ends unfinished jobs as `interrupted`. `HOMESERVER_DELEGATE_JOBS=off` refuses new jobs. See `docs/gateway-api-contract.md`. |
| `POST /admin/task-exposures/lookup` | **minted owner-admin** | Content-blind batch freshness lookup for the automatic evaluation factory. Accepts 1–100 exact `trim-utf8-sha256-v1` task fingerprints and returns seen/unknown plus first/last time, lane/model/harness metadata, and an explicit coverage window. Never returns raw task text. Agent, guest, monitor, and identity-less static admins → `403`; `Cache-Control: no-store`. See `docs/task-exposure-contract.md`. |
| `GET /models` | user | Models on disk + loaded. Decision and embedding models appear only when enabled and explicitly granted to guest keys. |
| `GET /models/residency` | **admin or monitor** | Read-only, content-blind model-residency diagnostics. Admin output may include the safe `lastUse.alias`; monitor output omits `alias`. Snapshot failure returns HTTP `503 {status:"unavailable",resourceEvidence:{...}}` with no `models` array. Only safe model/state/TTL/classification/activity/last-use fields and aggregate gateway counters are returned — never content, tokens, keys, hashes, raw backend commands, or backend addresses/IPs. |
| `GET /ops/queue` | **admin or monitor** | Running and waiting work on the M5 for Heimdall (INFER-753): the eval and heavy-job queues from the observer snapshot (`HOMESERVER_HOST_SNAPSHOT_DIR`), the gateway's own async jobs, counts of model calls, holds and planned eval-queue switches. `client` names the owner's project behind each gateway job (INFER-805; null for guests). Content-blind; unreadable sources are listed in `unknown`. |
| `GET /ops/summary` | **admin or monitor** | Small, durable M5 activity summary for Heimdall: current in-flight count, last-use time, trailing-24-hour and seven-day request/time totals, plus seven UTC-calendar days newest-first. Counts only admitted M5 compute rows and excludes the outer `/mcp` transport row, so one MCP ask is never counted twice. Includes the content-blind `filterEpoch` (`m5-admitted-compute-v2`) so pre-epoch route-only history is treated as a historical break. Additively includes `liveActivity` and `last24HoursByClient` (INFER-780) for owner project attribution: `liveActivity` lists currently `active` (`{tier, client, model, route, elapsedMs}`) and `waiting` (`{tier, client, model, route, waitMs}`) requests across the GPU and linked lanes, populating bounded owner `client` labels (from `X-M5-Client` or first `User-Agent` token) only for `tier === "owner"` and forcing `client: null` for every guest request; `last24HoursByClient` lists owner-only trailing-24h compute usage (`{client, requests, totalTokens, activeMs}[]`, capped to the top 10 owner labels plus a trailing `"other"` rollup, safe on legacy DBs lacking `client`, never including guest traffic). Additively includes `last24HoursBySurface` and `last7DaysBySurface` (INFER-761), the latter over the same seven UTC days as `last7Days`: `{requests, requestTimeMs}` for each of `directApi`, `mcp` (`/mcp/ask`, including the `m5` CLI), `delegate` (`/delegate`) and `harness`. `harness` is a `/v1/chat/completions` call from an owner key whose `X-M5-Client` or `User-Agent` names a known coding harness (for example `opencode`, `pi` or `mistral-vibe`), or from a `gille-evals-*` (not `gille-evals-models-*`) or `code-loop-*` service key. Everything else, including a harness that sends no such label and chat rows older than the field, counts as `directApi`. `harness` is therefore approximate and usually an undercount; a direct caller whose label starts with a harness name is counted there too. Additively includes the content-blind `last7DaysGuestBreakdown` (INFER-771) for the same seven-day window: guest-only per-model aggregates (request counts, prompt/completion/total token sums, and p50/p95 total and queue-wait latencies) plus outcome/`errorClass` counts. Additively includes content-blind `last24HoursPerformance` and `last7DaysPerformance` (INFER-772) over admitted M5 compute rows: `okCount`/`errorCount`/`okRatePct` (1 decimal, `null` when empty), median and mean decode tokens/sec (preferring `decode_tokens`/`decode_ms`, falling back to `completion_tokens`/`total_ms`; `null` when no valid sample), and `prefixCacheHitRatePct` (aggregate `sum(cached)/sum(prompt_tokens)*100`, 1 decimal; derived from a cached-token column when present, otherwise from `prompt_tokens - prefill_tokens` only on rows that recorded `prefill_tokens`; `null` when unobserved — never fabricated). Additively includes content-blind `last24HoursFriction` (INFER-778) over M5 compute routes (including pre-admission rejections such as 503 busy / 429 rate-limited / 402 credits-exhausted so contention is never hidden) in the 24 fixed one-hour buckets ending at the current UTC hour (oldest to newest): `byTier` for `owner` and `guest` with `smoothOk` (`ok`, `queue_wait_ms` null or `< 2000`), `queuedOk` (`ok`, `queue_wait_ms >= 2000`), `rejectedBusy` (busy / `memory_refused` / `model_hold` outcomes or busy/memory/admission-rejection error classes), `rateLimited` (429 / `rate_limited`, including `credits_exhausted` quota exhaustion), `timedOutOrUpstream` (timeout / upstream failures and 5xx), `clientError` (400 / `bad_request` and other 4xx), and `p95QueueWaitMs` (p95 of finite `queue_wait_ms >= 0`, integer ms, `null` when none); plus `hourly` with exactly 24 buckets of `{hourUtc, owner: {smoothOk, queuedOk, pain}, guest: {smoothOk, queuedOk, pain}, modelSwitches}` where `pain = rejectedBusy + rateLimited + timedOutOrUpstream` and `modelSwitches` counts consecutive admitted requests whose non-null/`none`-excluded `model` changed from the previous admitted `model` (rejected calls never trigger model switches). Still no aliases, keys, principal IDs, IPs, or content. |
| `GET /ops/host` | **minted owner key, scope `agent` or `admin`** | The data behind `/host` (INFER-601): a closed projection of the M5 observer's files (`docs/m5-observe.md`), read from `HOMESERVER_HOST_SNAPSHOT_DIR`. `200 {status:"ok", generated_at, age_seconds, stale, gaps, memory, gpu, load, alerts, alerts_total, critical_total, transitions, history, unsupervised, listeners, oom_kills}`; `history.points` is one point per 10 min over 48 h (lowest free memory, highest swap and GTT); `gaps` names missing evidence, and `unsupervised` or `listeners` is `null` when the snapshot lacks that list. `models` is the exception: the gateway observes it live (loaded models with `state`, `activity` and `active_count`, INFER-376), and it is `null` when it could not. `503 {status:"unavailable", reason}` without a readable snapshot, `503 {status:"busy"}` when the two slots shared with MCP `host_snapshot` are taken. `403` for every other key, including static admin, monitor and guest keys. `private, no-store`. |
| `GET /ops/incidents?from=EPOCH_MS&to=EPOCH_MS&limit=N` | **minted owner-admin** | Read-only, content-blind retained request metadata for a window up to 24 hours and 500 rows. Other scopes, static-admin, and implicit legacy admin callers are denied. Responses explicitly report retained-row coverage and do not establish causality. See the [reliability diagnostics guide](../../docs/reliability-diagnostics.md). |
| `scripts/export-m5-adoption-evidence.ts` | local operator | Read-only JSON evidence bundle for an exact full-UTC-day `[from, throughExclusive)` window. Uses the shared `m5-admitted-compute-v2` predicate, UTC-day/tier/route/node/model and exclusion reconciliation, closed adoption dimensions, a bounded current M5 task×model×verifier×source×outcome matrix, exclusive delegation state counts, current/stale/missing judge-policy coverage, cost/attribution/calibration coverage, finite privacy buckets, evidence-only maturity labels, explicit threshold states, promotion readiness, and a deterministic next action. Refuses active WAL/live snapshots and missing schema; writes only to stdout. |
| `GET /ledger` | **admin or monitor** | The learning report + recent delegations (`recent[]` rows carry `id`, #227). Read-only monitors (e.g. Heimdall) via `HOMESERVER_MONITOR_API_KEYS`. |
| `GET /ledger/{id}` | **admin or monitor** | The single evidence row for a `ledgerId` (`recordDelegation`'s return value, echoed by `POST /delegate` as `costTrace.delegationId`) — the join target so a caller can retrieve its exact row without timestamp matching (#227). Stamped delegate rows add the exact non-null `evidenceIdentityHash`, `learningTaskBinding:"bound"`, server admission id, and immutable `taskInstanceId` / `attemptId`; legacy rows expose an explicit `legacy` + null binding (#61). Same auth as `GET /ledger`; unknown id → bare non-reflecting `404 not_found`. Admin reads include raw `reviewerUsefulnessNotes` plus `reviewerUsefulnessNotesPresent` / `reviewerUsefulnessNoteChars`; monitor projections stay content-blind by forcing `reviewerUsefulnessNotes:null` while preserving those presence/count summaries. Populated-but-hidden legacy/ineligible reviewer-usefulness state is surfaced only as bounded `reviewerUsefulnessHidden:true` plus those note presence/count summaries; the verdict, identity, timestamp, and note bytes remain null. |
| `PUT /ledger/{id}/reviewer-usefulness` | **minted owner-admin** | Owner-authenticated write for one **genuinely graded, current** `review-bounded` row by exact `ledgerId` (#112). `recordReviewerUsefulness()` itself enforces the row-level narrowing: `task_type='review-bounded'`; `shadow=0`; `superseded_at IS NULL`; and a **quality-bearing** verifier (for example `reviewBoundedVerifier`, `exact`, `predicate`) rather than an ungraded or structural sentinel such as `none` / `None` / `nonEmpty(0)`. Legacy malformed live reviewer-usefulness columns are quarantined additively and cleared before the first valid write, so they no longer surface as current evidence or permanently block a later real first write. The HTTP route adds auth, JSON/content-type validation, alias binding, and the error envelope. Requires a minted owner-tier admin key with a non-empty logical alias; static env admin keys and the implicit no-key loopback admin path are denied. Uses the authenticated logical alias as reviewer identity, accepts only closed `pass|partial|redo|wrong`, requires `Content-Type: application/json`, keeps notes as bounded structured `key:value` tokens, makes exact retries idempotent, and rejects differing overwrites with structured `409 reviewer_usefulness_conflict` details. |
| `GET /metrics` | any valid key | Prometheus text 0.0.4 — counts, latency, token usage. Aggregated by model/outcome/tier. Never records content or per-user identifiers. |
| `POST /admin/models/load` | **admin** | `{modelKey, contextLength?, parallel?, gpu?, ttlSeconds?}`. |
| `POST /admin/models/unload` | **admin** | `{modelKey?}` (omit to unload all). |
| `POST /admin/models/download` | **admin** | `{modelKey, wait?}`. |
| `POST /admin/keys` | **admin** | Mint a key (`scope`: `agent|ask|inference|monitor|render|tts|maintenance`; `ask` and `maintenance` are owner-only; `admin` is refused here and comes only from the `keys` CLI on the host, INFER-341): `{alias, tier, scope?, modelAllowList?, rpm?, tpm?, dailyTokenBudget?, maxParallel?, creditLimit?, ttlSeconds?}` → `201 {plaintextKey, record}` (plaintext returned **only here**). New keys are lifetime-bounded and least-scope by default: owner→`agent`, guest→`inference`. Guest keys may carry only `inference`, read-only `monitor`, `render` or `tts`. |
| `POST /v1/render/jobs` | **render** (or admin) | INFER-562 krutrok render lane. `{spec, patch?}` → `202 {id, state:"queued"}`. `spec.gpu` (`off` default, `prefer`, `require`; INFER-633) asks for the GPU: granted only inside the owner's art session window while production leaves the GPU free; otherwise `prefer` runs on the CPU and `require` ends `rejected`. A GPU job is stopped (`failed`, `stopped: production needs the GPU`) when a model starts loading. Writes the patch, then the spec, exclusively into the runner queue (`$HOMESERVER_RENDER_STATE_DIR/incoming`); the runner re-validates everything. The id carries a tag of the submitting key. `413` over the spec/patch caps, `429` when the queue is full, `503` when the lane is off or the runner is not installed. |
| `GET /v1/render/jobs/{id}` | **render** (own jobs) or admin | Status JSON written by the runner, or `{id, state:"queued"}`. Another key's job is `404`. A job takes a slot of the M5 heavy-job queue (INFER-604) before it runs: `waiting` with the queue's reason in `detail` until then, `rejected` after `LEASE_WAIT` (6 h) without one. |
| `GET /v1/render/jobs/{id}/log?offset=N` | **render** (own jobs) or admin | Up to 1 MiB of the job log from byte N as `text/plain`, next offset in `X-Log-Next-Offset`. Job output is untrusted. |
| `POST /v1/render/jobs/{id}/cancel` | **render** (own jobs) or admin | Creates the runner's cancel marker exclusively → `202`; `409` once the job has ended. |
| `GET /v1/render/jobs/{id}/result` | **render** (own jobs) or admin | The result tar (`application/x-tar`), only when the status is done/failed and names the tar's exact size. |
| `GET /admin/keys` | **admin** | List keys as `ApiKeyPublic` (no hashes). |
| `POST /admin/keys/limits` | **admin** | Update rate/concurrency limits on an active key in place without rotation (INFER-641): `{alias, rpm?, tpm?, dailyTokenBudget?, maxParallel?}` → `200 {key}`. `404` if no active key matches; `400` on invalid params or empty update. |
| `POST /admin/keys/systemone-grants` | **admin** | Atomically grant a reviewed System One model to an exact set of active minted keys: `{model:"<decision-model-id>",aliases:["..."]}` → `200 {model,changed,unchanged}`. Missing, expired, revoked, or duplicate aliases reject the entire batch. Existing plaintext, hashes, ordinary model access, quotas, credits, expiry, and counters stay intact. Legacy static environment keys have no keystore row and are outside this operation. |
| `POST /admin/keys/embedding-grants` | **admin** | Atomically grant `embeddinggemma-2` to an exact set of active minted guest/inference customer keys: `{model:"embeddinggemma-2",aliases:["..."]}` → `200 {model,changed,unchanged}`. Also works for open chat allow-lists without widening chat access. Missing, expired, revoked, duplicate, or non-customer aliases reject the entire batch; credentials, ordinary model access, quotas and credits remain intact. |
| `POST /admin/keys/chat-grants` | **admin** | Atomically grant the already-served `qwen3-30b-instruct` chat model to an exact set of active guest/inference keys: `{model:"qwen3-30b-instruct",aliases:["..."]}` → `200 {model,changed,unchanged}`. Restricted lists gain only that ID; empty lists already grant all ordinary chat models and stay empty. Missing, expired, revoked, duplicate, or non-customer aliases reject the batch. Credentials, credits, quotas, expiry, and counters stay intact. |
| `DELETE /admin/keys/:alias` | **admin** | Soft-revoke a key → `200 {revoked:true}` or `404`. Malformed percent-encoding in `:alias` → `400 invalid_request_error` rather than a 500; route metrics/logs are always labelled the templated `/admin/keys/:alias`, never the raw request path (incl. the non-admin `403` case) (#229). |
| `GET /admin/maintenance` | **admin** | Current bench/maintenance state → `{maintenance, mode, inflight, ownerQueued, maxInflight}`. `mode` is `off`, `guest`, or `exclusive`. |
| `GET /admin/admission` | **admin** | Read-only, content-blind admission view (INFER-638 / INFER-663): top-level `activity` owner-vs-guest summary (`ownerActive`, `guestActive`, inflight/queued counts across GPU and linked lanes), each held GPU slot (alias, lane, owner-only `client` from `X-M5-Client` or first `User-Agent` token — always `null` for guests, model, route, age), the owner queue, `server_busy`/`m5_memory_busy` refusals by reason over the last 5 minutes, and active ask/image jobs across keys. `coverage:"gateway_admitted_only"`; schema in `docs/gateway-api-contract.md`. |
| `POST /admin/maintenance` | **admin** | Toggle bench/maintenance mode: `{on: true\|false, mode?: "guest"\|"exclusive", ttlSeconds?: number}` → same status body. Default `guest` mode refuses guests while owners remain unaffected. Explicit `exclusive` mode refuses both lanes and requires `ttlSeconds`. The TTL auto-expires either mode if nobody calls `{on:false}` (#105, #196). This admission fence does not itself acquire the filesystem GPU lease or prove llama-swap idle; it is one component of the reviewed maintenance-window workflow. |
| `GET`/`POST /admin/maintenance/model-hold` | **admin** | Model hold for a long owner run (INFER-700): `{on:true,model,ttlSeconds}` (deadline required, at most 48 h; `key`, an owner key's alias, instead of `model` serves that key with any model, INFER-751) or `{on:false}` → `{active,hold}`. Guests and every request outside the hold get `503 server_busy`, `busy_reason:"model_hold"`. Schema and limits in `docs/gateway-api-contract.md`, use in "Model hold" below. |
| `GET /admin/maintenance/window` | **admin or maintenance** | Content-blind status for the server-owned exclusive window. Returns `{active,evidence,modelHold}` and never returns its opaque release token. |
| `POST /admin/maintenance/window` | **admin or maintenance** | `{action:"open",ttlSeconds,drainTimeoutSeconds?}` makes the isolated gateway identity acquire the canonical GPU lease, fences both lanes, drains admitted/queued work, and verifies that llama-swap shows the same residency, with no model starting or stopping, for two seconds before returning `{token,evidence}`. `evidence.holdModel` is always `"single"` and `evidence.jobHoldExpiresAt` is the expiry of the one confirmed job-queue hold covering the window (null when the queue is not installed); a window that one hold cannot cover is refused (INFER-604). `{action:"close",token}` releases the lease and restores admission. TTL and disconnect cleanup are independent recovery paths (#196). Its fence is separate from the one set with `POST /admin/maintenance`, which keeps its own mode and deadline when the window ends or fails to open (INFER-606). `drainTimeoutSeconds` must be more than 2: llama-swap finishes a swap whose client has left, and shows only the evicted model as `stopping` until the new one starts, so the window waits until residency has been quiet for two seconds (INFER-698). |

For `choice`, supply `criteria` as an object with 2–255 named options for Clef, Nimble, and Decider,
for example
`{"billing":"Payment issue","support":"Technical issue"}`. Read the selected key from
`answers.<question-id>.choice`; `probabilities` uses the same keys. The portal and
[customer contract](../../docs/systemone-customer-access.md) include a complete request,
illustrative response and troubleshooting for invalid criteria and upstream failures.
The 255-option ceiling is source-enforced upstream for these three pinned decision models and
exposed through the configured per-model API contract. This does not qualify runtime availability,
context, or decision quality; unknown model IDs retain the legacy 26-option API maximum.


`GET /models/residency` returns `200 {models:[...],hostMemory:{...},resourceEvidence:{...},activityEvidence:{...}}` when the backend snapshot is
available. Each model row contains only `model`, `state`, `ttl`, `classification` (`serving`,
`ttl_retained`, `unexpected`, or `unknown`), `activity` (see below), and `lastUse` (`ts`, `route`, `outcome`, or `null`).
Admin output may also contain `lastUse.alias`; monitor output deliberately omits it. The content-blind
`hostMemory` object reports total RAM, `MemAvailable`, free CMA, and best-effort DRM GTT used/total
bytes. GTT counters are device-wide and always marked `unattributed` when present; they cannot say
which model or process owns the allocation, even with resident models. Missing DRM counters are
explicit `null` values and `gttAccounting:"unknown"`. A separate `gpuAttribution` object (INFER-355)
brackets GTT memory not attributable to settled resident models between declared peak budgets
(`unattributedGpuBytesMin`) and declared GTT lower bounds (`unattributedGpuBytes`), with `inUseWhileNothingResident`,
`exceedsBaseline` (certain) and `mayExceedBaseline` (possible) flags, or `status:"unknown"` with a fixed
reason when GTT, residency, or a peak budget is missing or a model is in transition. Attribution
reads GTT only from the GPU at `HOMESERVER_GPU_SERVING_PCI_ADDRESS`, never from the `hostMemory`
pair; see `docs/observability.md`. If `/proc/meminfo` cannot be read, `hostMemory` reports
`status:"unknown"` and null values; `gpuAttribution` is independent of it. If the model snapshot is unavailable, the
safe response remains `503 {status:"unavailable",resourceEvidence:{...}}` with no `models` array. This endpoint is
read-only and content-blind: it does not expose prompts, responses, token counts, keys, key hashes,
raw backend commands, backend addresses/IPs, or other unsafe fields. `resourceEvidence` reports the
configured host-memory `admissionMode` and a best-effort host-wide cumulative `/proc/vmstat`
`oom_kill` count with its observation timestamp. The count is cumulative, not a recent delta or an
inference-readiness signal. Missing, malformed, or unreadable OOM evidence is explicit
`status:"unknown"` with null count and timestamp. During a model-snapshot outage, the 503 response still includes `resourceEvidence` but no `models` array; the counter does not identify the outage's cause. `shadow` mode reports observations but does not
enforce admission decisions.

**Resident is not active (INFER-376).** Four questions are kept apart, and each has its own
evidence:

1. **Resident / loaded**: `state` (for example `ready`) and `ttl` from the backend's running
   snapshot. `ready` means the model occupies memory and can accept work. It does **not** mean
   anything is generating.
2. **Active inference**: each row's `activity` is `active`, `idle`, or `unknown` with a `reason`
   (`not_probed`, `stale`, `future`, `invalid`, `partial_coverage`), plus the `coverage`,
   `activeCount` and `observedAtMs` of the sample it rests on. `idle` requires a fresh (≤5 s) zero
   from a sample covering **all backend traffic**, including direct loopback consumers that bypass
   the gateway. Any fresh positive sample is `active`. Everything else is `unknown`, never a
   guessed idle or busy.
3. **Backend activity probe**: for each `ready` entry with an unambiguous local loopback port,
   the gateway probes `GET http://127.0.0.1:<port>/slots` directly (1 s timeout, no redirects,
   512 KiB cap, never calling llama-swap `/upstream/<model>/...` so cold models are never loaded).
   `activityEvidence.backend` reports `status` (`probed` | `partial` | `unavailable` | `not_probed`),
   `coverage` (`all_backend_traffic` | `null`), and `observedAt`. The top-level
   `activityEvidence.gateway` shows aggregate `inflight`, `ownerQueued`, and maintenance state with
   `coverage:"gateway_admitted_only"` and `perModel:true` (per-model gateway samples feed each row's
   `activity`). A non-zero gateway count marks the row `active` even if `/slots` reports zero. A
   gateway zero alone does **not** show that a model or the backend is idle when `/slots` probing is
   unavailable or fails closed (`unknown`/`partial_coverage`).
4. **Experiment readiness**: prior residency, the GPU lease, maintenance and host-memory admission
   can still refuse an experiment while nothing is active. Residency and activity never authorize
   starting work, unloading, or relaxing those safeguards.

A TTL-retained model (`classification:"ttl_retained"`) stays loaded until its TTL elapses after
the last use. That is retention, not work in progress.

Minimal "is it actually working?" check, all read-only (no inference, warmup, unload or
maintenance change):

1. `GET /models/residency`: `state` says what is loaded, and `activity` says whether it is
   observed working. Treat `unknown` as unknown.
2. `GET /admin/maintenance` (admin): `inflight` and `ownerQueued` cover gateway-admitted work only.
   `GET /admin/admission` (admin) shows the owner-vs-guest `activity` summary plus which alias,
   owner-only `client`, model and route hold those slots, who is queued, and why recent requests
   were refused busy; same `gateway_admitted_only` coverage.
3. The same verdict is on the other surfaces: MCP `model_status` (`activity`, owner keys, one
   model), the host CLI `residency` (columns `ACTIVITY`, `ACTIVITY_COVERAGE`,
   `ACTIVITY_OBSERVED_AT`) and the page `/host` ("Laddade modeller"). The CLI has no gateway
   counts, so it rests on the backend's slots alone.
4. Only when `activity` is `unknown` does an operator on the host need to read the backend's own slot
   state (for example llama-server `/slots` `is_processing`) and record the observation time. Do not
   probe through a route that can load a model.

**Credits vs. daily budget.** `creditLimit` is a **lifetime, non-resetting** total-token cap
(0 = unlimited) — when `creditsUsed >= creditLimit` the key is refused with `402
credits_exhausted`. This is distinct from `dailyTokenBudget`, which resets at UTC midnight.
Invites bake in a `creditLimit` and carry it onto the key at redemption. Invite codes are
stored as **sha256 hashes only** (plaintext shown once), redemption is **strictly one-time**,
and the redeem path uses a uniform error so it cannot be used to probe which codes exist.

**Tier and scope are separate.** `tier` controls privacy classification and the owner/guest
admission lane. `scope` controls route authority: `admin` includes operator routes, `agent`
adds `code_loop` without operator authority, `monitor` is the closed read-only observer surface,
`ask` (owner tier only) allows MCP `ask` plus `tokenize`, `list_models`, `model_status`, `GET /portal/me`, `GET /v1/models` and `GET /healthz` and nothing else (closed route allow-list, no `code_loop`, no `ask.files`; INFER-450), and `inference` is ordinary inference. New owner keys default to `agent`; only pre-scope legacy
owner rows retain admin compatibility. Interactive Claude/Codex credentials should use `--tier
owner --scope agent` so owner-content learning and owner-priority admission remain intact while
`/delegate`, every `/admin/*` route, and `/ledger` stay forbidden. External
exposure-receipt producers are a distinct service role and currently still require admin scope.

New keys expire automatically: admin at no more than 30 days, agent and ask at 90 days, and inference or
monitor at 365 days. Inventory and staged migration commands are documented in
[`docs/credential-lifecycle-runbook.md`](../../docs/credential-lifecycle-runbook.md).

Static env keys never expire. Set `HOMESERVER_DISABLE_STATIC_KEYS=on` (or a subset such as
`admin`; default off) once consumers use minted keys: every static bearer then gets the same
`401 invalid_api_key` as an unknown token. An invalid value aborts startup without being
echoed, and startup logs one line with the switch state and per-list counts (never values).

Auth is `Authorization: Bearer <key>`. **Safety default:** the gateway refuses to bind a
non-loopback host when no API keys are configured (no legacy keys **and** no minted keys) —
you cannot accidentally expose the gateway to the LAN without keys. A keyless loopback listener
is allowed for local setup, but every protected route still returns `401` until a valid bearer key
is supplied. Mint the first owner key through the local CLI; owner keys default to `agent` scope,
so pass `--scope admin` explicitly when HTTP administration is needed:

```bash
tsx src/homeserver/cli.ts keys mint --alias gateway-admin --tier owner --scope admin
```

For non-owner tenants that should use ordinary gateway/MCP inference surfaces, mint a
named guest-tier key and treat the alias as the tenant identity. Example:

```bash
tsx src/homeserver/cli.ts keys mint --alias codex-cli --tier guest --models qwen3-coder --rpm 30 --daily 200000
```

Exact organic usefulness is recorded separately through `PUT /execution-feedback/{handle}`
using the same minted owner-agent/admin key that received the result. Declare purpose before
execution: `trafficPurpose` on `/delegate`, `traffic_purpose` on MCP `ask` / `code_loop_start`.
Eligible results expose `feedbackHandle` on `/delegate` and `feedback_handle` on MCP results;
omission remains unknown, never retrospectively organic. This adds no `/delegate` or `/ledger`
permission to agent keys. See [the exact feedback contract](../../docs/execution-feedback.md)
for retries, durable recovery, exclusions and the read-only report exporter.

`POST /delegate` is owner-admin only; tenant validation runs that need that route should
use a named admin-scope owner key rather than the shared static owner key. `GET /ledger` exposes
the alias as `recent[].keyAlias` for gateway/MCP delegation rows, so auditors can verify
which tenant key produced a routing verdict without exposing the bearer token or key hash.
Legacy static keys appear as `static:*`; probe, CLI, and imported evidence rows keep
`keyAlias: null`.

**Privacy guarantee for `/metrics`:** the endpoint exposes only aggregate counts, durations,
and coarse labels (`model`, `outcome`, `tier`, `direction`, `lane`, `surface`). It never
records request/response content, key aliases or hashes, IP addresses, or any other PII.
Any key (owner or guest) may read the metrics; they reveal operational health, not per-user data.

### System One account, quota and operator contract

The typed `POST /v1/systemone` surface accepts at most 16 schema-valid questions and a
256 KiB UTF-8 JSON body. Nimble checks every complete prompt against its input bound before scoring. The default input
bound is 8,192 tokens: Clef reserves one shared prompt, while Nimble and Decider reserve one
bound per question. Nimble alone accepts optional `input_token_limit`, a positive safe integer
from 1 through 8,192 (default 8,192). Eight default Nimble questions reserve 65,536 tokens and
can receive `400 request_exceeds_quota` under a 60,000-token TPM limit; a smaller bound such as
2,048 can fit when every complete prompt fits it. The 16-question schema cap is separate from
per-key TPM, daily and lifetime-credit limits.

Nimble native billing reports exact `usage.input_tokens` as the sum of question prompts. When
provided, `shared_prefix_tokens` is the longest common token prefix and
`billable_input_tokens = input_tokens - (question_count - 1) * shared_prefix_tokens`. TPM/daily
resource-quota admission uses the conservative reservation; this changes lifetime credit billing
only and is not a compute-savings claim. Legacy adapters without
the metadata bill raw input; Decider remains raw-input billing. Failed calls charge zero credits.
Native context rejection, and Clef's llama.cpp rejection of a prompt above its 8,192-token batch,
are sanitized to `400 context_length_exceeded`; temporary backend busy
is `503 server_busy` with `Retry-After`; timeout is `504 upstream_timeout`.
Use bounded jitter for retryable failures, never retry `402 credits_exhausted`, and never
automatically replay an unknown response outcome. A pre-admission maximum-reservation refusal is
`400 request_exceeds_quota` before inference; an actual temporary TPM/daily quota hit
returns `429 rate_limit_exceeded` with its retry/reset guidance. A conservative credit
reservation may still return `402 credits_exhausted` even while the displayed balance is positive.

`GET /portal/me` returns top-level alias, tier and scope plus `credits: {remaining, status, percentUsed, resets:false,
includesReservations:true}`. Its `quota` is advisory: isolated keys return
`{scope:"key", snapshot, dailyResetsAt, advisory:true, includesReservations:true}`;
shared static-tier callers return `{scope:"shared_static_tier", snapshot:null, advisory:true,
includesReservations:true}` to preserve privacy. `systemOne.models` contains only models
both enabled and allowed for this key, with configured contracts marked
`qualification:"configured_not_measured"`. Source configuration and a public model spec
are not proof of production availability; require the authenticated `/v1/models` check and
release evidence.

Credit renewal is manual only. Admins use `POST /admin/keys/credits/topup` with
`{alias,amount,requestId}`, where `amount` is a positive safe integer. Only active,
capped keys outside staged rotation qualify. The durable receipt is idempotent for the same terms;
conflicting reuse returns `409 credit_topup_conflict`. The operation preserves the key,
used counter, quotas, expiry and scope; it does not reset credits or process payments. Live
changes require separate operator approval.

### Context-overflow contract probe (INFER-510)

A reusable guard for the INFER-501 / INFER-509 defect class: a request over a model's effective
context must return a closed `400 context_length_exceeded` with zero charge, never an opaque
5xx. It lives in `src/homeserver/overflow-contract-probe.ts` with the CLI
`scripts/check-overflow-contract.ts`. It is a separate script rather than a `homeserver probe`
extension because `probe` runs the model-capability battery through the in-process orchestrator
and ledger; this probe is an authenticated black-box client of the HTTP contract.

```bash
# Offline plan (default): no network, no credentials.
npx tsx scripts/check-overflow-contract.ts --targets targets.json
# Live (separately approved envelope only):
OVERFLOW_PROBE_API_KEY=... npx tsx scripts/check-overflow-contract.ts --targets targets.json \
  --live --envelope-ref <approved-envelope-id> --base-url https://<gateway>
```

`targets.json` is an array of `{model, endpoint: "systemone"|"chat", effectiveLimitTokens,
tokensPerFillerUnit?, underFraction?, overFraction?}`. The probe **consumes** certified effective
limits (INFER-125); it neither defines nor measures them, so supply the certified value (and a
calibrated `tokensPerFillerUnit` if the tokenizer is not about one token per filler word). Per
target it sends one request at `underFraction` (default 0.95) and one at `overFraction` (default
1.05) of the limit, with synthetic filler only, and reads `creditsUsed` from `GET /portal/me`
before and after each call. Bodies are never logged or reported; the output holds statuses, a
validated error code, filler-unit counts and integer charge deltas.

| Label | Meaning |
| --- | --- |
| `fixed_verified` | under call 200 **and charged (> 0, proving the meter is live)**, over call closed `400 context_length_exceeded`, charge exactly 0, balance continuous between the calls |
| `fixed_unbracketed` | over call closed with charge 0, but the under call was not 200 |
| `fix_not_effective` | over call returned 5xx, or 400/422 with a missing or unexpected code, with a healthy under call and charge 0 |
| `inconclusive` | anything else; `reasons` says why, e.g. `charge_meter_not_live`, `balance_moved_between_calls`, `balance_decreased`, `over_call_charged`, `charge_evidence_missing`, `over_call_admission_rejected` (401/402/403/408/413/429 or codes such as `server_busy`, `rate_limit_exceeded`) |

After each call the probe polls `GET /portal/me` until two consecutive reads, one settle interval
apart, agree (bounded retries and deadline), so a charge reconciled after the response is seen. A
concurrent same-key request or a reservation release landing inside the over call's own window
cannot be told apart from a real charge, so run it on a quiet key. Reported balances are raw
integers only.

Exit code 0 only if every target is `fixed_verified`; 1 for any other label; 2 for usage errors
(including a flag without a value). `--base-url` must be `https:` (loopback may use `http:`) with
no credentials, query, fragment or path prefix; a path prefix is unsupported.

**Never run by default.** Nothing in `scripts/deploy-gateway.sh` invokes it. A live run sends two
real inference calls per target (a near-limit call occupies the serial GPU), so it needs a
separately approved envelope, the durable GPU lease, normal admission, owner preemption and a key
with enough credit/TPM headroom. `--envelope-ref` is only recorded in the output, not verified,
and the probe neither checks nor takes the GPU lease: the operator must arrange it. Do not run it
concurrently with benchmarks or other traffic on the same key, since concurrent charges would
confound the zero-charge evidence.

### OAuth for remote MCP clients (INFER-518)

Cloud Claude sessions (claude.ai/code, Claude Projects, routines) cannot hold an M5 bearer, and
their containers cannot reach the gateway host directly. A **claude.ai custom connector** can:
connector calls go through Anthropic's servers, so no secret enters the cloud container and the
cloud environment's network allow-list needs no change. Custom connectors authenticate with OAuth,
so the gateway exposes a small OAuth 2.1 authorization server in front of `POST /mcp`. It is
**off by default** (`HOMESERVER_OAUTH=on` plus `HOMESERVER_OAUTH_ISSUER=https://<public host>`).

Authority model (`oauth.ts`):

- Every grant is bound to **one operator-minted backing key**. The OAuth access token is only a
  handle: tier, scope, model allow-lists, RPM/TPM/daily budgets, credits and ledger alias are the
  backing key's. Revoking or expiring that key ends every token bound to it.
- Only **`ask` or `inference`** keys can back a grant. `admin`, `agent` (code_loop, owner
  execution authority) and `monitor` keys are refused, so `code_loop_*` and blind-context
  `files` are never reachable this way. Use a dedicated alias (for example `cloud-claude`) so
  cloud traffic is distinguishable in the ledger, admission and adoption evidence.
- OAuth access tokens are accepted on **`POST /mcp` only**; every other route returns `403`.
- Consent requires a **one-time consent code** minted on the box. Dynamic client registration
  alone grants nothing, and redirect URIs must exactly match `HOMESERVER_OAUTH_REDIRECT_URIS`
  (default: the claude.ai and claude.com connector callbacks). Unused registrations are pruned
  after 24 hours, and active clients are capped.
- Enter a consent code only on a consent page reached from a connector setup **you** started in
  your own claude.ai account. The code binds the grant to whichever account initiated that
  authorization request, so someone who sends you an authorize link is asking for your key's
  authority. The page names the client and the callback host; codes expire (default 15 minutes).
- PKCE S256 is mandatory. Authorization codes live 120 s and are single-use; refresh tokens rotate
  on every use. A replayed code or spent refresh token **revokes the whole grant**. Only sha256
  hashes of codes and tokens are stored.
- The OAuth routes have their own per-IP throttle (`HOMESERVER_OAUTH_RPM`, default 120 per
  `HOMESERVER_PUBLIC_WINDOW_MS`), separate from `/portal/redeem`, because connector traffic arrives
  from a few shared provider egress addresses.
- Owner-tier backing keys are owner traffic for content capture, exactly as the same key would be
  over a bearer. Back the grant with a guest `inference` key when the cloud path must be
  content-blind.

Operator flow:

```bash
# 1. Mint the backing key (ask scope: list_models, model_status, tokenize, ask; nothing else).
tsx src/homeserver/cli.ts keys mint --alias cloud-claude --tier owner --scope ask \
  --models qwen38-27b,mellum --credits 2000000 --ttl 2592000
#    The plaintext key it prints is not needed for OAuth; do not store it anywhere.
# 2. Mint a one-time consent code (default 15 minutes).
tsx src/homeserver/cli.ts oauth consent-code --key cloud-claude
# 3. In claude.ai: Settings → Connectors → Add custom connector → https://<public host>/mcp.
#    The consent page asks for the code from step 2.
# 4. Inventory and revoke.
tsx src/homeserver/cli.ts oauth list [--all] [--json]
tsx src/homeserver/cli.ts oauth revoke --grant hsg_... | --client hsc_... | --key cloud-claude
```

### MCP transport (offload sub-tasks from Claude Code)

`POST /mcp` speaks the **MCP Streamable-HTTP** transport (hand-rolled JSON-RPC 2.0, one
message per POST — no SDK dependency; the surface is tiny). A friend on Claude Code adds the
box in **one command**:

```bash
claude mcp add --transport http local-llm https://inference.example.com/mcp \
  --header "Authorization: Bearer hs_..."
```

Claude can then offload self-contained sub-tasks (code gen / refactor, drafting,
classification, summarization, short reasoning) to the local models **as tools** — keeping the
data on the box and saving frontier tokens. It **reuses the same bearer key** as the rest of
the gateway, so the same **credit metering** (`reserveCredits`/`reconcileCredits`) and
**model allow-list** apply: the `ask` tool runs through the shared `runChatCompletion` helper
(`mcp.ts`) — the identical reserve → quota → admission → upstream → reconcile spine as
`/v1/chat/completions`, no self-HTTP-call, no duplicated billing logic.

| JSON-RPC method | Result |
|---|---|
| `initialize` | `{protocolVersion:"2025-06-18", capabilities:{tools:{}}, serverInfo:{name:"m5-local-models", version:"1.0.0"}}` + an `Mcp-Session-Id` response header (we are stateless — never required back). |
| `notifications/initialized` | `202 Accepted`, empty body. |
| `ping` | `{}`. |
| `tools/list` | the tool defs below, including content-blind blind-context discovery on `ask._meta["gille-inference/ask_capabilities"]` (`files_enabled`, stable `files_reason`, `resolved_root_count` with guest-safe `null`). |
| `tools/call` | `{content:[{type:"text", text}], isError, structuredContent?}`. |
| unknown / malformed | JSON-RPC `-32601` / `-32700` / `-32600` error (HTTP 200). |

**Tools** (model operations respect the key's allow-list):

- `model_status` — accepts one granted model and reports its content-blind residency from the
  backend's running snapshot, live GPU slot/queue `occupancy` (`slot_free`, `slots_max`,
  `slots_in_use`, `queued`, `maintenance`, `model_in_flight`, and for minted keys direct
  `caller_key_in_flight`, `caller_key_queued`, `caller_key_holds_slot`,
  `caller_key_oldest_inflight_ms` — async image worker jobs excluded; guests receive `null` for
  aggregate/queue/per-model fields and only `"off" | "active"` for `maintenance`; never other
  callers' aliases, hashes, client labels, or ungranted models), `activity` (whether the loaded model
  is working: `state` `active`, `idle` or `unknown` with `reason`, `coverage`, `active_count`,
  `observed_at`; `null` for guests and for a model that is not loaded and has no admitted request), plus the caller's configured
  limits. `resident` never means busy. This is read-only: it does not load or infer with the model. Unknown snapshot facts stay
  `unknown`; see the [reliability diagnostics guide](../../docs/reliability-diagnostics.md).

- `ask` optional `require_resident` (`boolean`) — when `true`, re-checks the backend running
  snapshot after admission (holding the slot) immediately before forwarding to `/chat/completions`,
  failing closed unbilled with `_meta.m5_code: "not_resident"` (`retryable: false`) and no backend
  chat call unless the model is currently `ready`. If the running snapshot cannot be observed, it
  fails closed unbilled with `_meta.m5_code: "upstream_error"`. Omission preserves existing
  behaviour.

- `list_models` — lists the model ids THIS key may use, each with a one-line strength hint. For
  structured-capable callers it returns `structuredContent.ask_capabilities`, the **live
  call-time** blind-context discovery state for `ask.files`, mirrored in backward-compatible text
  and described by an exact `outputSchema`: `files_enabled`, stable `files_reason`, and
  `resolved_root_count` (guest-safe `null`). The published `m5-cli/1.2.0` user-agent keeps its
  text-only wire contract; `m5-cli/1.2.1+` and non-`m5` callers may receive the structured object.
- `ask_batch` (INFER-525) — `{tasks: [<ask arguments>, …], content_capture?, project?}` runs 1–16
  independent `ask` tasks in one call. Every task is dispatched through the `ask` handler itself,
  so authorization, model allow-list, `files` grants, credits, quotas, admission, logging and
  metering are exactly those of a single ask; the batch adds no authority and is advertised to
  every key that sees `ask` (including `ask` scope). At most `min(key max_parallel, 4)` tasks run
  concurrently. One task's failure never aborts the others. `structuredContent` is
  `{results: [{index, ok, model, text, finish_reason, truncated, usage, error}], succeeded,
  failed}` in input order (`error` = `{message, m5_code, retryable, retry_after_seconds}`), the
  text content is a delimited rendering, and `isError` is true only when every task failed. A
  top-level `content_capture: "none"` applies to every task that has none of its own, is refused
  up front when the gateway cannot honour it, and is echoed as `_meta.content_capture:
  "suppressed"` on every accepted batch, whatever its tasks' outcomes. A whole-batch refusal
  returned before any task ran carries `_meta.m5_code: "invalid_request"` (or
  `"content_capture_unavailable"`); the bundled client hands such an unconfirmed refusal (or a
  parse, invalid-request or method-not-found JSON-RPC error) on with a fixed message built from
  its code, never the gateway's own text, and reports anything else unconfirmed as
  `content_capture_unconfirmed`. Each result entry keeps the `feedback_handle` a single `ask`
  would return. An entry that ran with suppressed capture also carries `content_capture:
  "suppressed"`; other entries omit it, so a mixed-capture batch identifies which items were
  suppressed. Before each task the gateway re-checks that the key (and OAuth grant) is still
  active: the exact presented credential (minted key or OAuth access token, including expiry and
  refresh) is re-resolved read-only, and a scope change in place stops later tasks. The same check
  (plus the key's file grant) runs again after admission, immediately before dispatch; a change
  rolls the task back unbilled and leaves no task-exposure row (the exposure fingerprint is
  recorded only once dispatch has started). A standalone `ask` with key-granted attachments gets
  the same final grant check. It stops starting tasks
  once the client has disconnected, and a task that waited in the admission queue is rolled back
  unbilled if the client left meanwhile (`client_closed`).
  `system` must be a string and `max_tokens` a positive number per task. Owner
  `include_reasoning` fields are passed through per result.
- Asynchronous ask jobs (INFER-573): `submit_batch`, `job_status`, `job_result`, `job_cancel`,
  `list_jobs`. For work that outlasts an MCP client's timeout (an evaluation over many cases, a
  cold model load). `submit_batch {tasks: [<ask arguments>, …], content_capture?, project?}` takes 1–200
  tasks, validates every item up front (a malformed item refuses the whole job, nothing queued) and
  returns at once with `{job_id, state, task_count, queue_position, …, replayed}`. An optional
  `idempotency_key` (1–128 of `[A-Za-z0-9_.:-]`) makes a retried submission (after a lost
  response) return the original job while it is held; it is scoped to the submitting credential
  and the job's content-capture mode. The item schema omits `files`. Each task then runs in
  the gateway process through the `ask` handler itself, exactly like an `ask_batch` item, so the
  job adds no authority. One job runs at a time across the gateway (FIFO); inside a job at most
  `min(key max_parallel - 1, HOMESERVER_MAX_INFLIGHT - 1, batch_model_cap, 4)` tasks run at once (at least 1), where
  `batch_model_cap` is the minimum `effectiveModelCap` across the job's tasks (so mixed batches containing an `np: 1` task serialize conservatively), so
  a key and the gateway with several slots keep one for interactive calls while `np: 1` batches stay serialized; with `max_parallel: 1` the job holds the key's only slot while a task
  runs, and the key's interactive calls get `server_busy` meanwhile. A task refused before dispatch as `server_busy`,
  `model_temporarily_unavailable`, `rate_limited` or `insufficient_memory` is retried up to three
  times (waiting `retry_after_seconds`, else 15/30/45 s, clamped to 1–120 s); any other failure,
  including an upstream timeout that may have used the GPU, is reported and not repeated. No retry
  starts after `job_cancel`, the run-time limit or gateway shutdown; these take any waiting
  task out of the admission queue and abort any in-flight backend request immediately (INFER-779). A refusal whose
  `retry_after_seconds` exceeds 120 s (such as a daily quota) is reported at once, not retried.
  Server-side `files` attachments are refused in job tasks (use `ask`/`ask_batch`): a stored
  answer outlives its dispatch, so a file grant removed later could not be enforced on it.
  `job_status {job_id}` reports `state` (`queued`, `running`, `completed`, `cancelled`, `stopped`
  with `stop_reason` `cancelled`/`credential_revoked`/`credential_check_failed`/`time_limit`/`gateway_shutdown`/`internal_error`) and counts, and for a queued job `waiting_for: {models, tasks_left, running_seconds}`, what the running job still has to do (INFER-810; no id or owner);
  `job_result {job_id, offset?, limit?}` pages finished entries (the `ask_batch` entry shape,
  default 25, max 100; a page stops at the first unfinished task and `next_offset` points at it,
  so polling a running job never skips a task; `next_offset` is null once every task is read); `job_cancel` starts no further task;
  `list_jobs` lists the caller's jobs and `job_slots_free`, how many more it could submit now.
  A single `ask` can also turn into a job (INFER-801): `wait_seconds` (1–50; 45 by default for OAuth
  grants, because hosted MCP connectors give up at 60 s; no limit by default for keys) says how long
  the caller waits. After that, `ask` returns `isError: true` with `_meta.m5_code: "answer_pending"`
  and `_meta.job_id`, and the same call goes on without being sent again; read the answer with
  `job_result`. Such a job runs beside the FIFO queue, since it already holds its own admission
  place, and counts against the caps below; when a new job needs room, kept asks are dropped before finished batches. If no job can be kept (caps reached, or `files`
  attached), `ask` waits as before. `job_cancel` stops it; a caller that leaves before the job exists still aborts it.
  Instead of `tasks`, `template: {models, inputs, prompt?, …ask arguments}` runs every input on every
  model without repeating shared text (INFER-807): `prompt` contains `{{input}}` (default: the input
  alone), and the other fields apply to all tasks. The gateway expands it to ordinary tasks, all
  inputs on the first model and then on the next, so result index = model position × number of
  inputs + input position. At most 8 models, 200 tasks and 8 million prompt characters after expansion.
  Security properties: jobs are advertised and served only to **owner-tier minted keys and OAuth
  grants** (not guests, not static keys). A job is bound to the exact OAuth grant, or the exact
  minted key, that submitted it (an OAuth job stops once its grant holds no live access or
  refresh token, and any job stops if the key's `max_parallel` becomes 0); any other credential gets the same `unknown_job` answer as a
  non-existent id (128-bit random ids). The job never keeps the presented token: before every
  task it re-checks the grant and the key by identity in the keystore, stops (`invalid_api_key`
  entries) if either is revoked or expired or the key's scope or tier changed, and refreshes the
  model allow-list, limits and concurrency from the key's current record. A job whose credential
  no longer authenticates is dropped (a lookup that merely fails stops a running job but deletes
  nothing). The same check runs again after admission, immediately before dispatch. A job keeps
  running across OAuth access-token expiry and refresh as long as the grant itself is active and
  the backing key unchanged: that is deliberate, since a job must outlive a short token lifetime;
  revoking the grant or the key stops it. Content capture follows `ask`: a job-level
  `content_capture: "none"` (or the transport header) applies to every task and is echoed as
  `_meta.content_capture: "suppressed"` on acceptance; a per-item opt-out is refused.
  Limits (hard): 200 tasks per job, 4 queued/running and 10 kept jobs per credential (at the cap a
  new job evicts that credential's own oldest finished job, never another's), 8
  queued/running and 32 kept per gateway, 6 h run time per job, 4 MiB stored results per job
  (an answer past the cap becomes a `result_too_large` entry; it was still metered).
  The **job store lives in memory only** (it never writes prompts or answers to disk). Each task
  is still an ordinary `ask`, so the owner content log and ledger capture it as for any owner
  `ask` unless the job sets `content_capture: "none"`. Results are dropped 24 h after the job
  finishes, and a gateway restart or deploy drops every job (callers then get `unknown_job` and
  resubmit). `HOMESERVER_ASK_JOBS=off` hides and refuses all five tools. `tools/list` omits the
  five tools for an ask-scope key presenting an `m5-cli/` user-agent, because installed `m5`
  clients (1.6.0 and older) treat any extra tool on an ask key as unhealthy; the tools stay
  callable. The job pump runs outside the submitting request's trace context, and a timer sweeps
  expired results every 10 minutes; each gateway instance gets its own store.
- `tokenize` — `{model, text}` returns exact raw-text `{model, count, tokens, pieces,
  add_special:false, parse_special:false}` in both `structuredContent` and JSON text. This is a
  tool, not a separate model in `list_models`. It calls the selected llama.cpp runtime's native
  tokenizer through llama-swap; it never asks a generative model to guess or substitutes a
  tiktoken encoding. Pieces remain strings or raw byte arrays when a token splits a UTF-8
  character. It does not add a chat template, BOS/EOS or interpret special-token spellings, so
  these are raw-text counts rather than a complete chat request's usage. Maximum input: 16,384
  UTF-8 bytes. Empty text is allowed. Backend replies are bounded to 1 MiB, 32,768 tokens and
  128 KiB of pieces; malformed/unsupported replies return an error, never a partial estimate.
  Calls share key RPM, concurrency, maintenance and host-memory admission, and may load a model
  through llama-swap. Cold starts can take several minutes; the native request, including model
  loading and response-body consumption, uses `HOMESERVER_CALL_TIMEOUT_MS` (code default 600,000 ms),
  just like the configured upstream call deadline. Set the caller's MCP timeout to accommodate
  that wait; smaller configured gateway deadlines still abort and release admission normally.
  The stock `m5 ... mcp` stdio bridge still has a 30-second upstream deadline and does not accept
  `--timeout-ms`; increasing only the outer MCP host timeout will not extend it. For a cold model,
  use a direct MCP client with a sufficient timeout, or wait until the permitted model is loaded
  before calling through that bridge.
  They add no inference token usage or credit charge. LM Studio, System One
  and embedding backends are unsupported by this tool. Nothing is written to owner content logs
  or delegation evidence. For full chat prompts (template plus special tokens) use the REST
  `POST /v1/models/{model}/apply-template` and `/tokenize` endpoints above (INFER-627).

  Example MCP `tools/call` parameters (choose a model granted by your `list_models`):
  `{"name":"tokenize","arguments":{"model":"mellum","text":"Hej världen!"}}`.
  Compare with a second call using the same model and English text. Treat byte-array pieces as
  bytes; decoding each separately can introduce replacement characters. The generic `m5` bridge
  forwards this tool without a client upgrade. After gateway rollout, refresh/reconnect the MCP
  session if the agent cached an older `tools/list` response.
- `ask` — `{model, prompt, system?, max_tokens?, response_format?, output_profile?, reasoning_effort?, temperature?, top_p?, top_k?, min_p?, delegator_model_id?, files?, include_reasoning?}` → runs a completion on the chosen
  local model. Successful calls keep the text in the content block and also attach
  `structuredContent {model,text,finish_reason,truncated,metered,usage}`. `metered` is always
  content-blind `true` for this tool; `usage` is content-blind prompt/input, completion/output,
  total, reasoning, and cache counters. Valid integer counters are surfaced directly; when the
  backend omits `total_tokens` but reports prompt+completion, the gateway derives the total used
  for metering. Invalid, negative, fractional, or missing counters stay `null`. A model outside
  the key's allow-list, an exhausted credit budget, a quota hit, or a busy box all map to
  `isError:true` with a clear message (never a thrown JSON-RPC fault). A token-limit finish
  (`finish_reason="length"`) also returns `isError:true`, keeps the paid partial answer in the
  content block behind a loud warning, preserves the same structured payload, and means any retry
  is a new billable call. `max_tokens` uses the same fleet/per-model ceiling as raw chat.
  `response_format` optionally requests backend grammar-constrained output using the same shapes
  as `/delegate`'s `responseFormat`: `{type:"text"}`, `{type:"json_object"}`, or
  `{type:"json_schema",json_schema:{name,schema,strict?}}`. The gateway validates the format
  before credits, quota, admission, or inference and forwards only its recognized fields. Omission
  preserves the default backend request. Use a JSON format explicitly for JSON-shaped tasks;
  it does not mix native reasoning into the final answer or change truncation and metering.
  The existing `m5 ask` JSON-stdin client and generic MCP bridge forward it without an upgrade.
  `output_profile: "complete-within-budget"` is an opt-in profile for bounded multi-section work:
  it adds a hard structural-completion instruction and requests low reasoning effort from
  `gpt-oss`, `muse-glimmer-1.5`, and `nemochonk-nano` (unless `reasoning_effort` is explicitly
  supplied) so required sections retain output budget.
  Other models receive only the completion instruction, appended after any caller-supplied system text.
  The profile never hides `finish_reason="length"`: truncation still returns `isError:true` with the
  paid partial content, and it never retries a metered call. For bounded reviews it also requires
  the model to emit the requested verdict and stop, rather than repeatedly reopening a candidate it
  already resolved.
  `reasoning_effort` (`"none"`, `"low"`, `"medium"`, or `"high"`) is forwarded upstream as
  `reasoning_effort` (for example, `"none"` disables thinking on `qwen4-35b-a3b-loom`, and `"low"`
  reduces thinking depth on always-thinking models); omission leaves the backend default untouched.
  `qwen4-35b-a3b` does not accept `"medium"` (INFER-815): the call is refused before the queue with the levels
  that work, and `list_models` names them. On `gpt-oss-120b`, `muse-glimmer-1.5-30b`,
  `nemochonk-nano-95b-a7b-gufo` and `inkling-2-mini`, `"none"` is accepted but the model still reasons.
  If the backend produces completion tokens (`completion_tokens > 0`) on a non-length finish but
  returns empty or whitespace-only final content (typically because reasoning consumed the output),
  `ask` returns `isError:true` with `_meta.m5_code: "empty_completion_output"`, `retryable: false`,
  and an actionable warning while preserving `structuredContent` (metered, no feedback handle minted).
  `delegator_model_id` is optional telemetry:
  owner/cloud-agent callers should set it to the cloud brain that delegated the task so the
  content-blind savings ledger can estimate actual cloud spend avoided. It is not forwarded to the
  local model.

#### Native reasoning (`include_reasoning`, issue #441) — OWNER-TIER ONLY

An owner-tier caller can opt in with `include_reasoning:true`. Only this authenticated tier sees
that parameter and the optional reasoning fields in the `ask` schemas. Guest opt-in is rejected
before credits, quota, admission or upstream work. Omitted or `false` preserves the existing
response: no reasoning fields. Non-boolean values are rejected.

The opt-in adds two fields to `structuredContent`, alongside the unchanged final-answer `text`,
`finish_reason`, `truncated`, and `usage`:

- `reasoning_content`: the backend's actual `choices[0].message.reasoning_content` string, or
  `null` when absent/non-string. Empty strings remain empty. No generated explanation substitutes
  for missing native data.
- `reasoning_truncated`: `true` if that field exceeded **16,384 UTF-8 bytes** and was clipped at a
  whole Unicode code point, `false` when fully returned, or `null` when unavailable. This cap
  applies to the additional returned field; existing final-answer and generation limits remain.
  A `finish_reason:"length"` still indicates the generation stopped at its token limit, even if
  `reasoning_truncated:false` because the returned reasoning field itself fit the byte cap.

The content block still contains only the final answer (or its existing token-limit warning).
The flag is not forwarded to the model and does not change reasoning effort, generation or
metering. `usage.reasoning_tokens` comes only from backend usage metadata; it stays `null` when
missing and is never computed from visible text or token differences. Reasoning is not added to
owner content logs, request logs, metrics, task exposure or delegation evidence. Existing owner
prompt/final-answer logging remains in effect. Malformed JSON/chat envelopes fail with a
content-free upstream error; raw backend bytes are never used as a fallback final answer.

See the [credential-safe live verification example](../../docs/m5-agent-client.md#native-reasoning-through-mcp)
for a synthetic owner call. Source tests use fixtures; a successful approved deployment and a
real backend response are required before claiming the current serving stack emits reasoning.

#### Blind-context delegation (`files`, issue #128) — OWNER-TIER ONLY

**Per-key grant for `ask` scope (INFER-524).** An `ask`-scope key reads no files by default
(INFER-450: the gateway's service account does the reading, so an on-box agent account must not get
a confused deputy). The operator can grant ONE exact `ask`-scope credential a list of existing
directories with `keys files --alias A --roots /abs/a:/abs/b` (canonical paths only — no symlink
or `..` — on a stable tree, both checked before anything is stored) (`--clear` removes it; no flag shows
it; other scopes are refused because they already use the server roots). Each root is stored as its
canonical path plus directory identity (dev, ino); a root whose path or identity changes later (a
retargeted symlink, a replaced directory) is dropped, never followed. The grant is stored by
credential hash, so `keys rotate` drops it; re-grant after rotating. An OAuth grant resolves to
its backing key's hash, so every OAuth client bound to that key shares its file grant; `keys files`
prints how many active OAuth grants that is. At request time
the key's effective roots are its granted roots that realpath-resolve to a directory **inside** a
resolved `HOMESERVER_BLIND_CONTEXT_ROOTS` entry — a grant can only narrow the server allowlist,
never widen it, and a granted root inside a denylisted subtree of any containing server root
(for example `<mirror>/.git`) is ignored. **Stable-tree requirement:** an ask key reads only where
every directory from `/` down to the file's directory is a real directory (no symlink) owned by
root or the gateway's own account and not group- or world-writable — sticky shared directories
such as `/tmp` are refused too. The chain is validated before the granted root's identity is
compared. No other local account can then rename, replace or recreate a directory on the path,
which closes directory-swap and inode-recycling races without `openat2`. **Trust model:** root
and the gateway account are trusted writers (both can already read everything the gateway reads):
swaps, inode reuse or mirror rebuilds by them, and mount changes (root only), are accepted, and a
mirror rebuilt by the gateway account at the same path may keep its grant. Group-writable shared
trees fail closed by design. A grant on a parent directory covers every repo below it. Keep mirrors owned
by the gateway account (for example under `/var/lib/gille-inference/blind-context/`). An ask key
also needs Linux descriptor attestation (`/proc/self/fd`); elsewhere discovery reports
`no_resolved_roots` and reads fail closed. `keys files` prints whether the stored grant is
effective now. Every per-path refusal before the read (missing, unreadable, outside
the roots) gets one message for an ask key, so the key cannot probe for paths outside its roots.
Discovery reports `files_reason: "enabled"` with the key's own effective root count,
`no_resolved_roots` when no granted root survives narrowing, and keeps the stable
`owner_tier_required` (count `null`) for an ungranted ask key so deployed clients keep parsing.
The `files` input is advertised to an ask key only while its grant is effective. Agent/admin/inference owner keys keep
the server roots unchanged.

**Secret denylist (every caller, INFER-524).** Independent of tier, a path is refused
(`sensitive_path`) when a directory below its root is `.git`, `.hg`, `.svn`, `.ssh`, `.gnupg`,
`.aws`, `.azure`, `.gcloud`, `.kube`, `.docker`, `.config`, `.password-store`, `.terraform`,
`data`, `secrets` or `node_modules`, or when the file name looks like a secret, key, keystore or
database (`.env*`, `*.env`, `.envrc`, `*.pem`/`*.key`/`*.p12`/`*.pfx`/`*.jks`/`*.keystore`/`*.kdbx`
and similar, `id_rsa*`/`id_ed25519*`, `authorized_keys`, `.npmrc`/`.pypirc`/`.netrc`/`.pgpass`/
`.git-credentials`, `credentials*`/`*-credentials*`, `secrets*` (plain prefixes, so a few benign names such as `secretariat.md` are also refused), `*.tfstate`/`*.tfvars`,
`kubeconfig*`, `service-account*.json`, `STATUS.md`, `*.sqlite`/`*.db` and WAL/SHM
siblings). An ask key must name the canonical path: any symlink hop or `..` segment in the
requested path is refused. A path whose name is itself credential-shaped is refused, and each block
is labelled with its verified target path. For other owner callers the denylist applies to both the requested path and its resolved target. Directory components are checked from the server root, not from the key's narrower root. A file
with more than one hard link is refused (the other name may be a denylisted one). Content with a
PEM `PRIVATE KEY` block or a common bearer-token shape (`hs_owner_`/`hs_guest_`, the gateway's OAuth `hs_oat_`/`hs_ort_`/`hs_oac_`/`hs_ocn_` tokens, GitHub, OpenAI,
Anthropic, OpenRouter, Slack, AWS access key ids, Google API keys, redeemable `inv_` invite codes) is
refused (`sensitive_content`); the text and up to two percent-decoded copies are scanned. The name and
content filters are defence in depth, not a guarantee: a granted root must still be a clean mirror
with no secrets in it. After the open, the descriptor's kernel path (`/proc/self/fd/N`) is
re-checked against the roots and the denylist as defence in depth (the stable-tree requirement is
what excludes directory swaps by other accounts); an ask key fails closed where the platform
cannot attest that path, and global-mode owner reads fall back to requiring a stable tree on
platforms without `/proc/self/fd` (failing closed if any ancestor is group/world-writable or owned
by another user). Reads are bounded to the
remaining cap plus one byte. The
denylist is a backstop: roots should still be clean repo mirrors, never the live gateway tree
(which holds `.env`, `data/` and keystores).

`ask` accepts an optional `files: string[]` of **absolute paths on the box**. When present, the
gateway expands each file **server-side** into a clearly-delimited context block and prepends it
to the user message — so a cloud caller (Claude Code) can orchestrate over local data **it never
ingests**: only the box reads the file, the local model sees its content, and the frontier caller
sees only the model's answer text.

- **Owner-tier only, enforced in `mcp.ts`** — the earliest point in the request that has both the
  resolved principal tier and the tool-specific `files` argument. A **guest** key supplying
  `files` gets an explicit `isError:true` result (never silently ignored, never a no-op).
- **Disabled by default.** `HOMESERVER_BLIND_CONTEXT_ROOTS` (colon-separated absolute directories)
  is empty unless configured — with no roots, ANY `files` request errors with an actionable
  message. There is no way for an unset env var to silently widen into "everything is allowed."
- **Truthful discovery before `ask`.** `tools/list` advertises the current `ask` blind-context
  capability in content-blind `ask._meta["gille-inference/ask_capabilities"]`, and
  `list_models` mirrors the same **live call-time** fields in text plus, for structured-capable
  callers, `structuredContent.ask_capabilities`: `files_enabled`, stable `files_reason`
  (`enabled`, `owner_tier_required`, `unconfigured`, `no_resolved_roots`), and
  `resolved_root_count`. Discovery never leaks actual root paths; guest keys receive
  `resolved_root_count: null`.
- **Path safety** (`blind-context.ts`, the pure/unit-tested trust anchor): every input path (and
  every configured root) is resolved via `realpath` — which fully resolves symlinks AND collapses
  `..` segments — **before** the allow-list containment check runs. This closes both classic `../`
  traversal and a symlink planted inside an allowed root that points outside it. The read itself
  is TOCTOU-hardened: the canonical path is opened `O_NOFOLLOW|O_NONBLOCK`, verified + size-checked
  via `fstat` **on the open descriptor**, and read through that same descriptor — a final path
  component swapped to a symlink after the `realpath` check is rejected, and stat/read always
  describe the same inode. Relative entries in `HOMESERVER_BLIND_CONTEXT_ROOTS` are **dropped** (a
  CWD-dependent allowlist is a misconfiguration; fail-safe toward disabled). Non-files
  (directories, sockets), unreadable, and missing paths are each rejected with a distinct message.
- **Caps:** `HOMESERVER_BLIND_CONTEXT_MAX_FILE_BYTES` (default 256 KiB) per file,
  `HOMESERVER_BLIND_CONTEXT_MAX_TOTAL_BYTES` (default 1 MiB) across all files in one call — both
  re-checked against the **actual bytes read** (a file that grows mid-request cannot slip past the
  pre-read `fstat` check) — plus a hard cap of **64 files per request** (`MAX_FILES_PER_REQUEST`;
  the byte caps meter raw content only, so the count cap bounds the un-metered delimiter/path
  header overhead). A file that fails a null-byte binary heuristic (documented simplification, not
  full UTF-8 validation) is rejected rather than injected.
- **Injection format:** each file becomes `===== FILE: <path> =====\n<content>\n===== END FILE
  =====`, all blocks prepended to the prompt behind a one-line preamble noting they were attached
  server-side. **Prompt injection via attached content is an accepted, documented gap:** content is
  injected **verbatim** — a file that itself contains the delimiters (or adversarial instructions)
  can steer how the local model reads the blocks, and no in-band escaping is robust against a
  model. Treat attached files as untrusted model *input*, never trusted instructions; the guards
  above protect the *filesystem* boundary, not the model's interpretation of the content.
- **Content-blind logging is unaffected:** file paths and content NEVER reach the durable
  content-blind `request_log` (it has no such column by construction — see `request-log.ts`).
  They DO reach the owner-only full-content log (`owner-log.ts`) and the capability-ledger prompt
  excerpt (`ledger.ts`), exactly like the rest of an owner's own `ask` content already does — this
  is not a new exposure, since `files` is itself owner-tier-only.
- **Per-call opt-out (#487):** `content_capture: "none"` on `ask` (or `X-Content-Capture: none` on
  the `/mcp` POST or on `POST /v1/chat/completions`) keeps the owner-log and ledger rows
  metadata-only — no prompt, attached file, or completion text — and is echoed as
  `_meta.content_capture: "suppressed"`. Other content-bearing routes refuse the header. Full
  contract: `docs/gateway-api-contract.md` → *Per-call content-capture opt-out*.
**Owner-agent tools** (`code_loop_start` / `code_loop_status` / `code_loop_result`, issue #116)
appear in `tools/list` **only** for a real minted owner-tier key with `scope=agent|admin`
(`tier === "owner" && keyHash !== null` preserves the owner-content boundary, while the
scope check supplies route authority; legacy static keys are excluded).
A non-owner never sees them, and a direct `tools/call` on one returns the **byte-identical
unknown-tool error** a nonexistent tool would (invisible, not merely forbidden). See
*code_loop* below. The owner-visible `code_loop_start` description carries the stable pre-paid
advertisement `contract[harness=code-loop-pi-2026-09-05-v9;agent_checks=pi-bash-events-v3;result_scope=writable-v1;completion_accounting=bounded-turns-v1;schema=3;max_attempts=1000]`.

### code_loop — owner-agent sandboxed agentic coding (#116)

An **async** job that wraps a **pi** subprocess (`@mariozechner/pi-coding-agent`, native
tool-calling: read/edit/write/bash) driving the local coding model inside an **OS cage**,
pointed back at the gateway's own `/v1`. The caller seeds a throwaway sandbox with inline
files; the deliverable is a **git diff vs the seed commit** — the box never mutates a live
checkout. Every loop turn transits the gateway spine (admission, `owner_request_log`,
poison-clear, the degeneracy watchdog), so it is the Claude→local **agentic-delegation
dataset** (RQ6/RQ7) with zero new logging code. Off by default (`HOMESERVER_CODE_LOOP=off`).

- `code_loop_start` — `{client_run_id?, learning_task_stamp?, instruction, files:[{path,content}], check_cmd?, schema_checks?, writable?, protected?, task_type?, caps?, content_capture?}`
  → returns `{work_id, status, client_run_id, request_fingerprint, recovered, learning_task_gateway_echo?, content_capture?, capabilities}`
  immediately, or a structured refusal (`disabled` / `busy` / `maintenance` /
  `lease-unavailable` / `cage-unavailable` / `cage-transport-unavailable` /
  `invalid-request` / `conflict` /
  `admission-recovery` / `content-capture-unsupported`). `content_capture: "none"` (#487) makes the
  run metadata-only: the relay stamps every turn `X-Content-Capture: none`, the durable record never
  holds the result (memory only until TTL/restart), and the sandbox is deleted once cleanup is
  proved; its `request_fingerprint` is a keyed `hmac-sha256:` value; it cannot be combined with
  `learning_task_stamp`; without the confined relay or the exposure fingerprint key it is refused as
  `content-capture-unsupported`. Optional
  `client_run_id` activates `client-run-id-v1`: an exclusive durable binding to the canonical
  request digest is committed before execution; same id+request recovers the original
  state/result across response loss/restart, and same id+different request conflicts. Recovery is
  checked before the single-flight busy gate. A separate content-blind SQLite singleton serializes
  paid execution across overlapping gateway processes and transactionally reclaims dead owners.
  During PID-only schema migration, a dead owner is reclaimed, a live owner is upgraded to sampled
  boot/start identity, and an unavailable identity probe preserves the row as unknown/busy; rolling
  overlap can never delete a live legacy lease. Omission
  remains non-idempotent for submission, but receives a server-only durable identity so restart
  recovery and the 24 h source-retention deadline are trusted for every run.
  `files` required (≤64 / ≤2 MB, relative paths). `caps` clamped to `wall_s ≤ 900`,
  `turns ≤ 40`, `completion_tokens ≤ 120000` (defaults 480 / 24 / 60000). An optional
  `caps.edit_deadline_turn` must be a positive integer no greater than effective `turns`; when
  present, the versioned policy requires the first completed `edit`/`write` tool call by that
  overall agent turn and otherwise terminates as `cap-exceeded` / `failure_kind:edit-deadline`.
  A clean exit with no successful mutation is the same non-converging outcome, never a
  silent `completed` with an empty diff: the detail carries a stable `no relevant edit
  attempted` prefix plus content-blind discovery/turn counts (never paths, queries, prompts,
  or source text), while `failure_kind:edit-deadline` + `mutation_evidence:none` remains the
  machine-readable reason distinguishing it from a patch that failed verification.
  Enforcement fires when the deadline turn ends, so a stalled run cannot consume the wall
  cap; a successful first-attempt mutation satisfies the deadline globally and exempts the
  degeneracy retry. Omitting it preserves the edit-deadline behavior. `check_cmd` is owner-authored,
  run in the sandbox **inside the same cage** post-loop (120 s cap).
  An optional integer `caps.total_wall_s` (90–900 seconds) adds a shared deadline starting
  before asynchronous admission. It reserves 75 seconds for process/unit cleanup, lease release
  and bounded evidence finalization; a 180-second budget therefore permits at most 105 seconds
  of admission, Git, engine and verifier work combined. It aborts active commands/engine work,
  forbids later phases and tightens each transient unit's `RuntimeMaxSec` to the remaining work
  time. Admission expiry returns `deadline-exceeded`; admitted expiry withholds diff/summary and
  returns `cap-exceeded`, or `arm-error` when cleanup/release cannot be proved. Unresolved unit
  cleanup remains durable for recovery. Opted-in results include `execution.whole_job` with the
  budget, monotonic `observed_before_persistence_ms` and cleanup status. This observation precedes
  synchronous terminal persistence; it is not dispatch-to-terminal timing proof. A cleanup failure or elapsed time
  beyond the budget fails operational acceptance. Omission preserves the separate legacy caps.
  Reconnect and verify that the live `code_loop_start` input schema advertises `total_wall_s`
  before using it; older gateways do not enforce this optional field. Engine `usage.wall_ms`
  and a client wait timeout are not whole-job timing evidence.
  Harness v9 additionally requires `schema_checks` for the resolved `unit-test-gen` task type;
  compile-only requests are refused before admission. Supply 1–8 owner-authored
  `{name, command}` behavioral oracles, each expecting exit zero. Names are unique lowercase
  identifiers (1–80 characters); commands have an 8192-byte individual and 32768-byte total
  limit. These checks share a separate 120-second execution budget after `check_cmd`, including
  eligible capped runs. A timeout, launch error, or nonzero result is not a pass.
  `schema_grounding` records version 1, state (`not-requested`, `passed`, `failed`, `skipped`)
  and named check results. Failed/skipped grounding withholds `diff` and `summary`; diagnostic
  changed paths remain visible. Old durable results are not upgraded to v9 evidence.
  The owner must supply a meaningful behavioral oracle (accept the reference and reject
  contract-breaking mutants), not merely repeat compilation or search for field-name text.
  Keep reference/verifier files protected and outside writable scope. This is enforcement of
  owner-selected checks, not automatic understanding of arbitrary natural-language schemas or
  proof against adversarial generated test code. A passing schema check does not turn a capped
  run into completed work or override a failed `check_cmd`.
  The turn cap is global across a degeneracy retry, never reports the rejected over-cap start as
  usage, and injects a stable two-turn completion-pressure reminder. A scope-clean `cap-exceeded`
  diff still receives the separately budgeted owner check; `completion_state`,
  `telemetry.failure_kind`, and `check.skip_reason` distinguish unfinished work and any skipped
  verification without treating it as a completed/pass outcome.
  `writable` is an enforceable relative POSIX path/glob allowlist for returned changes; omission
  permits exact seeded files only. The host-owned Git harvest treats rename pairs as one logical
  change and requires every endpoint to pass scope and containment. Rejected paths appear in
  `scope_violations` and suppress `check_cmd`; generated cache/bytecode is silently omitted without
  suppressing verification. Harness metadata never enters the diff but remains observable to
  `protected`, which is still reporting-only.
  A `learning_task_stamp` opts into the accepted Grimnir LearningTaskContract v1. It requires the
  exact fresh response from authenticated `GET /v1/capabilities/learning-task`, a minted-key alias
  matching `expected_transport_principal_id`, `client_run_id === idempotency_key`, and a matching
  effective task type. The gateway validates the closed provenance/config/reference shape before
  admission and binds the full stamp plus observed (possibly wrapped) `instruction` in the durable
  request fingerprint; it does not mistake Hugin's logical raw-input hash for the transmitted
  Hugin-envelope bytes. It returns an exact, principal-bound `learning_task_gateway_echo` only
  after cage/GPU admission is durable. Exact retries recover the original echo unchanged; a crash
  between shared admission and work-record publication returns the distinct `admission-recovery`
  refusal plus that echo and never replays execution. The exact durable lookup precedes current
  epoch/freshness validation, mutable cap policy, and every transient execution gate; durable-run
  recovery also compares the complete persisted echo stamp with the incoming stamp. Only new
  claims require the current epoch/cap policy and proceed through transient gates. Altered,
  downgraded, or cross-caller requests still fail closed. Unstamped legacy starts keep both the
  existing behavior and
  their pre-feature durable request fingerprints. A shared SQLite guard also prevents a new
  idempotency key, request ID, client ID, or surface from re-admitting the same principal-bound task
  attempt. Clock validation deliberately has zero skew tolerance in v1; keep hosts synchronized and
  fetch a fresh preflight after a clock refusal. Guard records have no TTL until gille-inference #3
  defines delivery accounting and lifecycle/compaction. The actual Hugin one-shot lane is stamped
  `/delegate`; its #240 real serializer fixture is byte-pinned and consumed by this repo's tests.
- `code_loop_status` — `{work_id}` → `{status, usage}`.
- `code_loop_result` — `{work_id}` → the git diff (≤200 KB + `diff_truncated`), permitted
  `changed_files`, machine-readable `scope_violations`, `protected_violations`, pi's `summary`,
  `completion_state`, the `check` result (including `skip_reason`), named `schema_grounding`
  results, bounded `usage`, immutable effective
  `execution`, content-blind `telemetry`, and immutable agent-side `agent_checks`. The latter is
  derived only from real pi bash tool start/end events and exposes normalized check kind, command
  fingerprint, relative timing, order, status, and observed exit code—never command text, paths,
  stdout/stderr, prompt, source, or secrets. Pi-success events honestly carry `exit_code:null`;
  failed events use only pi's anchored process-generated exit suffix. State is `none` only when no
  check exists and event coverage is complete; unparseable NDJSON, refused check-shaped shell
  commands (including grouped/wrapped invocations), uncorrelated bash events, or absent engine telemetry produce `unobservable`/`partial`
  plus a content-blind coverage-loss count, regardless of model prose. Shell forms that can mask a
  failed check exit (`||`, pipelines, backgrounding, command tails, or multiple checks) are not
  promoted to check evidence. Attempts are capped at 1,000; dropped overflow increments coverage
  loss so the state becomes `partial`. It is distinct from the gateway-owned post-loop `check`.
  Telemetry reports first-edit turn/time only after a
  matching successful pi `tool_execution_end`; git changes without that event are `diff-only` and
  never receive invented timing. Inspect/edit/check phases are separate, with `phase_ms.check`
  covering the M5-side `check_cmd` only. Re-fetchable until the non-overlapping periodic 24 h TTL
  sweep reclaims the sandbox and compacts the source-bearing durable result from the trusted
  caller-or-server run record (never mutable sandbox metadata). A recordless/meta-less `cl-*`
  directory left before durable claim is reclaimed only after TTL from its non-symlink directory
  mtime. Cached results from an older/incompatible evidence contract fail closed as
  `terminal-unavailable` instead of being stamped with current capabilities.
  `status ∈ completed | cap-exceeded | degenerate |
  arm-error | orphaned` — there is deliberately **no** `pass` status. Ledger pass requires
  `completed`, a run `check` with `exit_code === 0`, and `schema_grounding.state` equal to
  `passed` or `not-requested`. Failed/skipped grounding withholds `diff` and `summary` and
  prevents pass; named check diagnostics remain visible. The resolved `unit-test-gen` type
  requires grounding checks at admission, so it cannot take the `not-requested` path.

**The OS cage (Phase-1 ship gate).** pi's `bash` and `check_cmd` (which imports model-edited
source — RCE by construction) run as the gateway uid, which owns `.env` + `data/eval.db`. Both
run inside a cage composed of THREE mechanisms, each **verified enforced on the box** (2026-07-02):

- `systemd-run --user --wait --pipe` — a transient **service** spawned by the dedicated user
  manager, so pasta does not inherit the outer gateway's `NoNewPrivileges` or private `/dev`
  namespace. `MemoryMax=8G`, `TasksMax=256`, `RuntimeMaxSec`, whole-cgroup kill semantics, and an
  explicit validated-unit stop bound the tree across caps, retries, timeouts, and restarts.
  **NOTE:** systemd `IPAddressDeny` remains a **no-op in this unprivileged user manager**, so egress
  is not attributed to systemd.
- `pasta -T <forwardPort>` (passt) — **network**: runs the child in a fresh user+net namespace
  with **no general outbound route** (all egress blocked) and forwards **only one loopback port**
  to the host loopback, where a per-run relay bridges to the real gateway. The caged pi's *only*
  reachable destination is the gateway callback. The relay is a **path-allowlisted HTTP forwarder**
  (not a raw byte-pipe): a fresh 256-bit per-run capability is required on authenticated routes,
  caller auth is stripped, and the real gateway bearer is injected only on the upstream hop. It
  forwards **only**
  `POST /v1/chat/completions`, `GET /v1/models`, and `GET /healthz` — every other path (incl.
  `/admin/*`) → `403 code_loop relay: path not allowed` without contacting the gateway
  (`homeserver_code_loop_relay_denied_total`), so a prompt-injected pi can't reach an admin route.
- `bwrap --share-net` — **filesystem/environment**: shares pasta's restricted netns (never
  `--unshare-net`), clears the inherited environment, overlays tmpfs on `$HOME` and
  `/etc/gille-inference` (hiding owner data and the migrated gateway env), exposes a read-only
  toolchain + `node_modules`, and read-write binds only the sandbox.

The design never *claims* confinement — it **tests** it: the cage self-test runs the confinement
probe inside the exact cage argv (with the relay up) at provisioning **and every job start**, and
first proves the exact host secret exists/readable, then asserts it is unreadable inside, a write
to the read-only toolchain is denied, external egress is blocked, the user-manager socket is
hidden, and the gateway is reachable (HTTP 200). With
`HOMESERVER_CODE_LOOP_CONFINEMENT=required` (default) a
failing probe refuses the job with `cage-unavailable`.

**Box provisioning runbook** (one-time; details in `docs/agentic-code-tool-design.md` §3):

1. Pin-install pi **outside the rsync root** (verify the current published package first — it
   is `@mariozechner/pi-coding-agent`, NOT `@mariozechner/pi`, which is an unrelated tool):
   `npm install -g @mariozechner/pi-coding-agent@0.70.2` (prefix `-g` = `~/.local` → binary
   `~/.local/bin/pi`). Set `HOMESERVER_CODE_LOOP_PI_BIN` to that path.
2. `PI_CODING_AGENT_DIR` (e.g. `~/.pi-code-loop`) containing only `models.json` — copy
   `deploy/pi-models.json.example`. `baseUrl` **MUST be the in-cage loopback forward**
   `http://127.0.0.1:<HOMESERVER_CODE_LOOP_FORWARD_PORT>/v1` (default `http://127.0.0.1:18080/v1`),
   NOT the tailnet IP (the cage blocks it) — pasta forwards that loopback port to the host relay
   that bridges to the real gateway. `apiKey:"$HS_API_KEY"` is an env-var reference — the leading
   `$` is load-bearing; pi resolves that token against its own process env at spawn, it is not a
   literal key value. The harness sets `HS_API_KEY` in pi's spawn env (`buildPiEnv` in
   `pi-engine.ts`) from `HOMESERVER_CODE_LOOP_API_KEY`. Never write the literal key value into
   `models.json`. Set `HOMESERVER_CODE_LOOP_PI_AGENT_DIR` to that dir.
3. Mint the service key with a **fresh timestamped alias**:
   `keys mint --alias code-loop-$(date +%Y%m%d-%H%M%S) --tier owner --scope agent` allow-listed to
   `qwen3-coder-next-80b` with TPM/daily quotas → `.env` as `HOMESERVER_CODE_LOOP_API_KEY`.
   The key must be a **real keystore owner key** (non-null `keyHash`) — that is what makes
   `owner_request_log` fire per turn. Never write the key value into `models.json`.
4. `apt install bubblewrap passt` (bwrap + pasta), then run the **cage self-test ship gate**.
   The gateway binds the tailnet IP, so target it explicitly:
   `HOMESERVER_HOST=<tailnet-ip> tsx src/homeserver/cli.ts code-loop cage-test`
   (or `... code-loop cage-test --gateway-url http://<tailnet-ip>:8080`) → must print
   `cage self-test: PASS`.
5. Set `HOMESERVER_CODE_LOOP=on` and restart the gateway.

### Per-key auth, quota & admission (the gateway spine)

Every inference request resolves to a **principal** — either a minted key (primary) or a
legacy static key (`HOMESERVER_API_KEYS` → guest, `HOMESERVER_ADMIN_API_KEYS` → owner).
Minted keys are stored as **sha256 hashes only** (plaintext is returned once at mint time
and never persisted); lookup is timing-safe. Each request then passes the spine:

1. **Model allow-list** — a key with a non-empty `modelAllowList` requesting any other
   ordinary model gets `403 model_not_allowed`. System One uses a separate, explicit
   `systemOneModelAllowList` grant so granting Clef to an open guest key does not narrow
   its chat access. Existing keys that explicitly list Clef in `modelAllowList` retain
   that System One grant for compatibility.
2. **`max_tokens` cap** — every request's `max_tokens` is clamped to
   `min(request, HOMESERVER_PER_REQUEST_MAX_TOKENS)` (or the model's
   `HOMESERVER_MODEL_MAX_TOKENS` ceiling) before proxying. `max_completion_tokens` is an alias for
   the same cap (`max_tokens` wins when both are sent; `INFER-678`). Owner-tier keys sending an explicit
   `max_tokens` on chat completions or MCP `ask` are clamped to `HOMESERVER_OWNER_MAX_TOKENS`
   instead (default 262,144, so in practice the model's context window), for long agentic and
   generation runs. Only owner keys with no lifetime credit cap and no daily token budget get this;
   budgeted owner keys and `/v1/delegate` keep the ordinary ceiling. Such a request reserves only the
   ordinary ceiling against TPM up front and is reconciled to actual usage afterwards; a stream
   without a usage frame is billed at the ordinary ceiling, not the uplifted allowance.
   `HOMESERVER_CALL_TIMEOUT_MS` (code default 600 s; the live value is host configuration and can differ, so
   read that one setting before proposing a change) still bounds every call, including one whose backend
   stays silent until it is done (`INFER-688`), so a long completion at
   ~30 tok/s needs a raised timeout or a streaming client that reaches it before the deadline. An omitted `max_tokens` uses the
   fleet default for every caller, which keeps credit reservations for ordinary calls small.
3. **Quota** — per-key sliding-window RPM/TPM (60s) + a persisted daily token budget.
   Over-budget → `429 rate_limit_exceeded` with a plain-language reason (requests per minute,
   tokens per minute, or tokens per UTC day), caller-key/shared-static scope, and retry or
   UTC-day reset guidance; token requests are estimated separately. Zero RPM requires the
   gateway operator to restore capacity. The body includes `error.quota` with the reason, scope, window,
   applicable limit, requested amount, `counted:false`, and relative `retry_after_seconds`;
   isolated keys also receive `used_before`, while shared static-tier buckets omit it. Headers
   use the rejected dimension's limit; `Retry-After` and `X-RateLimit-Reset` are relative seconds
   to the next rolling-window event expiry or daily reset, retaining the existing one-second
   retry delay for an empty zero-RPM bucket. `X-RateLimit-Remaining` is omitted for shared buckets to avoid
   disclosing other consumers' usage.
4. **Admission (two lanes)** — a single GPU-slot budget (`HOMESERVER_MAX_INFLIGHT`) is
   shared, with optional per-model caps (`HOMESERVER_MODEL_MAX_INFLIGHT` and
   `HOMESERVER_DEFAULT_MODEL_MAX_INFLIGHT`, INFER-792): a request for model `M` is admitted when
   `active < maxInflight && activeForModel(M) < effectiveModelCap(M)`, where
   `effectiveModelCap(M) = min(maxInflight, modelMaxInflight[M] ?? defaultModelMaxInflight ?? maxInflight)`
   (model-agnostic `requestedModel === null` requests share the `null` bucket capped at
   `min(maxInflight, defaultModelMaxInflight ?? maxInflight)`). When a waiter at the head of the
   queue is blocked by its per-model cap while global slots are free, queue wake-up skips ahead to
   admit eligible waiters for other models (no head-of-line blocking) while still waking waiting
   requests for that model first as soon as one of its slots releases. **Guest** requests get an immediate `503 server_busy` when global or per-model slots are full
   (`Retry-After: HOMESERVER_BUSY_RETRY_AFTER_S`) or their per-key `maxParallel` is hit
   (`Retry-After: 1`); both waits grow to 30 s while a minted key keeps being refused. **Owner** requests *queue* up to `HOMESERVER_OWNER_QUEUE_MAX_MS`
   (code default `5000` ms) when global or per-model slots are full or their own positive, tracked per-key
   `maxParallel` cap is reached (owner preempts guest under contention; other keys are not
   blocked while global slots are free; `maxParallel <= 0` rejects immediately as
   `key_parallel_cap`). A streaming chat call that came
   through Cloudflare is kept alive with SSE comments after 80 s of silence, so a long queue, model
   load or prefill does not end in HTTP 524; later errors then arrive as the stream's last event
   ([contract](../../docs/gateway-api-contract.md#keepalive-while-a-streaming-call-waits-infer-793)). Disconnecting while queued removes the waiter without consuming a
   slot or counting a refusal. If the queue deadline expires on either global capacity or
   per-key `maxParallel`, the gateway records `owner_queue_timeout` in `GET /admin/admission`
   and returns `503 server_busy` with `Retry-After: HOMESERVER_BUSY_RETRY_AFTER_S`, because a
   retry waits in the queue again. HTTP clients receive `error.code: "server_busy"`, `Cache-Control: no-store`, `Retry-After`,
   and a closed content-blind `error.busy_reason` (`"maintenance"`, `"model_hold"`, `"key_parallel_cap"`,
   `"at_capacity"`, `"owner_queue_timeout"`, `"lane_busy"`, or `"upstream_busy"`; MCP `ask` also
   sets `_meta.retryable: true`, `_meta.retry_after_seconds` and `_meta.busy_reason`). Retry with bounded attempts,
   `Retry-After` backoff with jitter, and a caller deadline; with `max_parallel: 1`, harnesses
   should serialize calls on that key rather than fanning out parallel subagents. Do not blindly
   retry `402` or unknown post-dispatch/streaming outcomes. See `docs/gateway-api-contract.md` for
   the full client contract.
5. **Bench / maintenance mode (#108, TTL safety net #105)** — `POST /admin/maintenance {on:true}`
   (or boot with `HOMESERVER_MAINTENANCE_MODE=on`) makes the gateway refuse **guest** admission
   with `503` + `Retry-After: HOMESERVER_MAINTENANCE_RETRY_AFTER_S` while a heavy batch /
   benchmarking job reserves the box; **owner** traffic is never blocked by it, and
   already-admitted requests run to completion. Toggle off with `{on:false}`. An owner key
   is admin-tier, so a heavy job can flip it itself:
   `curl -X POST http://<m5>:8080/admin/maintenance -H "Authorization: Bearer $(m5-auth)" -d '{"on":true}'`.
   Optionally pass `{"on":true,"ttlSeconds":7200}` — the mode then self-expires past the deadline
   even if the job dies uncleanly (crash/OOM/SIGKILL) before it can call `{on:false}`, so guests
   can never be locked out forever with no recovery path. Explicit model evaluations use this around
   their ephemeral candidate-evaluation window.
   **Model hold (INFER-700)** — for a long owner run that must keep one model loaded while the
   gateway stays open for that run. Guest maintenance keeps guests out but lets other owner keys swap
   the model, and any `{"on":false}` lifts it; the hold does neither. With the admin header in a
   mode-0600 file (never the key in argv):
   1. `curl -X POST "$GATEWAY/admin/maintenance/model-hold" -H @"$ADMIN_HEADER_FILE" -d '{"on":true,"model":"<id>","ttlSeconds":90000}'`.
      Choose a deadline a little past the expected end. Save `hold.id`.
   2. `GET` the same path until `hold.ready` is true, then send one request to load the model, check
      with `model_status` that it is the resident one, and start the run.
   3. During the run, `GET` now and then. No hold, or another `id`, means that it was lifted, expired
      or lost in a gateway restart: set it again and treat the interval since the last check as unprotected.
   4. `{"on":false}` when the run ends. Otherwise it ends at the deadline.

   A run that itself switches between models uses `"key":"<gateway alias>"` in place of `"model"`: only
   that key is served, whatever model it asks for. If the key is rotated or revoked, lift the hold; set it again for the new alias.

   The hold also keeps the M5 from its nightly planned reboot, once `m5-restart-guard` is installed
   (INFER-681, `docs/m5-restart-guard.md`).
6. **Exclusive maintenance window (#196)** — `npm run maintenance:run -- --base-url <actual-gateway-origin>
   --ttl-seconds 7200 --drain-timeout-seconds 60 --evidence data/maintenance/window.json -- <command…>`.
   The admin credential comes only from `M5_MAINTENANCE_KEY`; never place it in argv. The isolated
   gateway process acquires the canonical filesystem lease, blocks both owner and guest inference,
   waits for gateway drain and a stable llama-swap snapshot, and returns an opaque in-memory release
   token. The client runs the supplied command with the caller's unchanged authority, restores in a
   `finally` path, forwards `SIGINT`, `SIGTERM`, and `SIGHUP`, verifies the window is closed, and emits
   content-blind evidence. Server TTL remains the recovery backstop for `SIGKILL` or a lost client.
   On Linux it releases only when no transient system unit with the GPU groups is left from inside
   the window, nor any unit named with `--guard-unit` (INFER-599). To run a GPU job, use
   `npm run maintenance:gpu` (`docs/gpu-window-launcher.md`).

7. **Whole-host memory admission (#350, #353, default OFF)** — GPU memory on the unified-memory host is not
   charged to the model service's cgroup, so starting a large non-resident model can exhaust the whole
   host. Before a gateway model start, the gateway checks
   `GET /running`: a model that is `ready` or `starting` is forwarded untouched; any other state is
   checked like an absent model. Otherwise it needs a declared budget and a readable `/proc/meminfo`, and the request is
   allowed only if `usable available memory + eviction credit - in-flight debit >= budget + reserve`. Usable available
   memory is `MemAvailable` minus `CmaFree` (free CMA pages are counted in `MemAvailable` but ordinary
   allocations cannot use them). Eviction credit is the summed declared *reclaim estimates* of the
   other models that are `ready` (llama-swap would evict them), capped at the host memory currently in
   use (`MemTotal - MemAvailable`). A reclaim estimate is a conservative lower bound on what evicting
   that model releases; a peak start budget is not such a bound, so an unknown residency or a resident
   model without a declared reclaim estimate gives no credit. Concurrent starts (INFER-352): the full
   budget of every *other* model the snapshot shows `starting` is debited (`inFlightDebitBytes`).
   Starts this gateway admitted that `/running` does not show yet hold a per-request *start lease*
   whose model budget is debited too (`leaseDebitBytes`, part of `inFlightDebitBytes`; ADR-008;
   held leases not debited because their model shows `ready` are logged as `suppressedLeaseBytes`,
   and the residency recheck as `revalidation`). One
   decision mutex covers the observations, the decision and lease creation. A lease ends when the
   backend answers the request (or the request leaves before dispatch) or at the call timeout plus
   30 s; a call that fails after dispatch keeps it, since llama-swap may still finish the
   start, for at most twice `HOMESERVER_BACKEND_START_TIMEOUT_S` plus 30 s from then when that is set
   (INFER-691); a lease
   is not debited while `/running` shows its model `starting` or `ready`. Internal starters hold a lease too
   (INFER-556): the orchestrator's primary, shadow-lane and disagreement calls and the review cascade
   release it when the response headers arrive (one attempt, no SDK retries or redirects), and admin
   model load when its warm-up answers; the code loop takes the decision only, because each of its
   engine turns is a forwarded request with its own lease. In `enforce`, a concurrent start of a model without
   a declared budget refuses with `503 insufficient_memory` (`inflight_budget_unknown`) until it
   finishes. The wait for the decision mutex and the observations (residency, host memory, and a
   residency recheck before any eviction credit) share one 750 ms deadline, because the check runs
   while the request holds an admission slot; an expired observation is cancelled and counts as
   unavailable, and a request that cannot get the mutex in time is refused in `enforce` with
   `503 insufficient_memory` (`admission_busy`, retry later) or let through with a lease in `shadow`.
   Only residents still `ready` after the memory read earn eviction credit. Every forwarded request
   holds a lease, including one for a model already `ready`, so a reload after an eviction stays
   debited. A caller that
   disconnects during the observation is not forwarded. The shared log carries only the gateway's canonical
   model label (`unknown` for an id the trusted catalogue does not list), never the raw requested
   string. GTT counters are
   recorded in the decision log for calibration but do not affect the decision. The default is `off`
   (no `/running` fetch, no file read). `shadow` logs one content-free `host_memory_admission` JSON line
   for each request that would need a model start (a resident model adds a metric count but no log
   line and no host read) and never rejects. `enforce` rejects only a `refuse` decision: `503 insufficient_memory`
   with `Retry-After` when memory is short, or `503 memory_admission_unavailable` (no `Retry-After`;
   the model has no declared budget or host memory is unreadable) — a refused request never reaches the
   model backend and is not billed. Budgets are operator-declared; the [#352 measurements](https://github.com/Magnus-Gille/gille-inference/issues/352)
   do not yet qualify production budgets or the reserve. A request
   whose model alias the roster does not list under `/running` is treated as needing a start.
   `MemAvailable` also counts page cache that the model service's `MemoryMin` protects from reclaim,
   so the reserve must cover that as well.

   **Batch jobs (INFER-604).** With `HOMESERVER_HOST_MEMORY_JOB_ENFORCE=on` the decision also
   debits memory that running `m5-jobd` jobs may still claim: their reservation (from the ledger
   `/run/m5-jobs/public/ledger.json`, capped by `/m5jobs.slice` `memory.max`) minus what they already
   hold (anon+shmem). Before reading anything the gateway publishes its cold start in the start-fence
   file (`/run/home-gateway/start-leases.json`, owner-only) so `m5-jobd` never starts a job on top of
   it; a fence it cannot write refuses the start (`start_fence_unavailable`). A missing ledger (not
   installed) or a stale one (> 30 s, daemon stopped) falls back to the slice (`memory.max` while it
   is populated, else nothing); a ledger that exists but cannot be read or trusted, or an unreadable
   slice, is unknown. While a job runs or the state is unknown, every refusal is enforced even
   in `shadow` and returns `503 m5_memory_busy` with `Retry-After` (earliest job deadline, 5–600 s).
   Resident models keep serving. The log adds `jobsActive`, `jobLedger` (`ok|missing|stale|failed|off`)
   and `startFence`, never project names. The exclusive maintenance window also holds the job queue
   (`window_hold`) for its whole lifetime and is refused (`503 server_busy`) while a job runs.
   See `docs/m5-jobs.md`.

   Covered paths are chat (`/v1/chat/completions`, MCP `ask`), every M5 inference inside `/delegate`
   (primary, format retry, disagreement secondary and escalation shadow), its background review
   cascade, the owner admin load endpoint, and `code_loop` job launch. The caged agent's relay calls
   the gateway, so each inference rechecks admission if another job has evicted its model. An enforced
   launch refusal returns `insufficient_memory` or `memory_admission_unavailable` before creating the
   cage or launching the engine; its admission claim is released. An HTTP delegation refusal uses the
   same 503 error codes, without recording a model quality failure. Refused secondary and shadow starts
   are skipped without quality evidence or a task-exposure event. Delegation model-call timeouts start after
   admission observation. A stamped task refused before any
   inference may retry; once an inference may have started, the claim stays reserved against replay
   and a refused retry has no `Retry-After`. Its exact replay recovers admission without rerunning.
   Shadow mode observes these starts and allows execution. Internal admission callbacks cannot be
   supplied by request JSON.

   Gateway escalation shadows and review cascades share one idle background slot, skip during maintenance,
   and are preempted by foreground requests. The escalation shadow is scheduled first; the first lane ready
   to acquire the idle slot runs, and a competing lane skips without queuing. The shadow releases its slot
   after inference, before deterministic grading. Refused or preempted background attempts are skipped
   rather than counted as model failures; a cascade retains completed first-stage counts.
   These are observations per admission check: code-loop launch and relay can each observe the same
   cold start, so decision counts are not unique starts. Log labels use the trusted catalogue and
   finite server-configured model IDs, including declared budget IDs; other requested IDs stay `unknown`.

   Admin model loads also hold a gateway request slot, respect per-key `maxParallel` and exclusive
   maintenance exclusion, and remain unmetered. These admin controls apply even with memory admission
   `off`; standalone maintenance/benchmark scripts use direct backend controls and are unaffected. A context-changing LM Studio reload is checked before unloading, even when the model is
   already resident; the model cannot contribute its own eviction credit to that check.

   Deliberately **unchecked** paths are standalone operator load/ensure commands, CLI probes and
   experiment runners that call the backend directly, and other direct backend clients. These bypass
   the gateway and must be operated under their own resource controls. A probe sent through the gateway
   inherits the checks above; there is no separate gateway probe endpoint.

Every auth / inference error uses a uniform OpenAI-shaped envelope:
`{ error: { message, type, code, param } }` with the right status (401/403/400/429/503)
and `Retry-After` / `X-RateLimit-*` headers where applicable.

## CLI (`hs`) — friend-facing command-line client

`client/hs.mjs` is a self-contained Node ESM script (Node 18+, zero external deps) that
friends can drop on their `$PATH` to talk to the gateway without writing curl or an SDK.

**Install:** copy or `curl` the file and `chmod +x`.

**Main commands:**

| Command | What it does |
|---|---|
| `hs redeem <inv_code>` | Trade a one-time invite code for a key; stores `~/.config/hs/config.json`. |
| `hs models` | List model IDs your key may use (`GET /v1/models`). |
| `hs ask [-m <model>] <prompt...>` | Stream a chat completion to stdout (`POST /v1/chat/completions`). |
| `hs usage` | Show tier, models, and credit usage (`GET /portal/me`). |

Everything is the OpenAI API + portal under the hood; the `hs` wrapper just handles auth,
SSE stream parsing, and config persistence.

## Agent client (`m5`) — secret-safe MCP and automation surface

For default doctor semantics, an explicit metered inference probe, and the reliability evidence
surfaces, see the [reliability diagnostics guide](../../docs/reliability-diagnostics.md).

`client/m5.mjs` is the separate owner-agent client for Claude, Codex, and structured shell
automation. It resolves a mandatory named profile from macOS Keychain, bridges stdio JSON-RPC only
to `/mcp`, and exposes JSON `doctor`, `models`, `ask`, and `code run|status|result` commands.
Credentials are not accepted through environment variables, client config, argv, or HTTP header
configuration in the parent harness. Claude and Codex map to independently revocable Keychain
accounts.

The client never applies a code-loop diff and does not claim to enforce a local sandbox. The
gateway's principal scope, OS cage, caps, writable result scope, protected paths, and diff-only
result are authoritative.
See [`../../docs/m5-agent-client.md`](../../docs/m5-agent-client.md) for installation, versioning,
profile configuration, diagnostics, and transport behavior.

### Owner project attribution (`X-M5-Client`, INFER-780)

Owner-tier requests may send a bounded project/client slug in `X-M5-Client` (`[A-Za-z0-9._:@/-]{1,64}`,
e.g. `gille-inference`, `munin-memory`, `mariefred-lidar`). The gateway surfaces owner labels in
`GET /admin/admission`, `GET /ops/summary` (`liveActivity` and `last24HoursByClient`), and
`request_log.client`; guest traffic is strictly content-blind and always forces `client: null`.

- **`m5` CLI & MCP bridge (`client/m5-client.mjs`):** automatically sends `X-M5-Client` by reading
  `M5_CLIENT` if set, otherwise resolving the canonical repository slug from `git config --get remote.origin.url`
  (works inside sibling worktrees and container mounts like `/workspace`) and falling back to
  `git rev-parse --git-common-dir` (collapsing `<repo>-worktrees/<branch>` to `<repo>`).
- **`scripts/vibe-dogfood.ts`:** resolves the same canonical repository slug and exports `M5_CLIENT`
  to the child `vibe` process.
- **`mistral-vibe` (`~/.vibe/config.toml`):** configure the M5 provider with `env_http_headers` so
  every run automatically forwards `M5_CLIENT` (or pin `extra_headers` per project config):

  ```toml
  [[providers]]
  name = "m5"
  api_base = "https://inference.example.com/v1"
  api_key_env_var = "M5_API_KEY"
  env_http_headers = { "X-M5-Client" = "M5_CLIENT" }
  # Or pin a static project slug in a project-local .vibe/config.toml:
  # extra_headers = { "X-M5-Client" = "gille-inference" }
  ```

- **MCP callers that cannot set headers (the claude.ai connector, INFER-805):** pass `project` (same
  characters) to `ask`, `ask_batch` or `submit_batch`. It replaces the header's label for that call,
  stays with an asynchronous job, is stored in `request_log.client` like the header, and is never sent
  to a model. In a batch, set it on the batch; a task's own value wins in `ask_batch` and is refused
  in `submit_batch`. Owner keys only: guests are not offered it, and a
  guest's value is dropped unread.
- **`GET /ops/queue`:** each async `ask`, `delegate` and image job carries the label as `client`.
  Without a header or `project` it is the first `User-Agent` token, which names a program, not a project.
- **Other local harnesses (`opencode`, `pi`, `aider`, custom scripts):** pass
  `X-M5-Client: <project>` (matching `[A-Za-z0-9._:@/-]{1,64}`) in the provider's custom HTTP
  headers; when `User-Agent` still identifies the harness (e.g. `mistral-vibe/...`, `opencode/...`),
  the gateway preserves `workloadSurface = "harness"` while attributing the project in `client`.

### Public HTTPS edge client contract (`INFER-786`, `INFER-787`)

- **Explicit `User-Agent` (`INFER-786`):** The public HTTPS tunnel endpoint behind Cloudflare/edge
  WAF rejects Python stdlib `urllib`'s default `Python-urllib/*` `User-Agent` with `HTTP 403`.
  Python `urllib` clients targeting the public HTTPS gateway MUST send an explicit `User-Agent`
  header (e.g. `<client-name>/<version>`).
- **`HTTPS_PROXY` & no-redirect (`INFER-787`):** Python `urllib` clients that disable proxies
  (`ProxyHandler({})`) for local LAN or loopback `http://` endpoints should honor
  `https_proxy`/`HTTPS_PROXY` (lowercase `https_proxy` takes precedence, and an explicit empty
  `https_proxy=""` clears `HTTPS_PROXY`, matching `urllib`/`curl`) via an explicit
  `{"https": <proxy>}` proxy map only when targeting a non-loopback `https://` gateway URL from a
  proxied sandbox (keeping `ProxyHandler({})` for `http://` and loopback `https://`), while ALWAYS
  preserving a no-redirect handler so bearer tokens are never forwarded across redirects.
  **Stdlib limitation:** Python `urllib.request.ProxyHandler` only supports `http://` CONNECT
  proxies and silently downgrades `https://` or non-HTTP proxy URLs (such as `socks5://`) to
  plaintext TCP `CONNECT` (exposing any `Proxy-Authorization` header in cleartext); clients MUST
  fail closed unless the configured proxy URL scheme is `http://`.

### Production text roster

llama-swap serves one model at a time. The production roster, including `qwen4-35b-a3b` and `nemochonk-nano-95b-a7b` once authenticated `GET /v1/models`
readback confirms each entry (`qwen4-35b-a3b` approved 2026-12-04; `nemochonk-nano-95b-a7b` rollout pending `op roster`), has
the chat models below plus three separately gated System One entries. The chat roster IDs are `mellum`,
`qwen3-30b-instruct`, `gemma4`, `vibethinker-3b`,
`qwen3-coder-next-80b`, `gpt-oss-120b`, `muse-glimmer-1.5-30b`,
`qwen38-27b`, `qwen4-35b-a3b`, `qwen4-35b-a3b-loom` and `muse-glimmer-1.5-30b-thinkingless-loom` (neither live until readback confirms it), `nemochonk-nano-95b-a7b`
and `nemochonk-nano-95b-a7b-gufo` (not live until readback confirms it).
The additional ordinary chat entry `flint` uses the official
Recursive Flint 40B-A2.5B INT4/Q4_1 model at revision
`9c47151036bc2c34331142dda04488bceab2bc9f` with GGUF SHA-256
`43c07baccdba42eb7528a9630ee15699b1942c297291dc1b39a061f508ee1a4b`. Its configured context is
262,144 tokens for text, tool use and reasoning; speed is unmeasured. The separately pinned
launcher forwards the reviewed runtime arguments and then enforces `--cache-ram 0 --temp 1
--top-p 0.95 --top-k 20 --min-p 0`; the spec's `cache_ram_mib: 64` is promoter compatibility.
The serving contract uses batch 256, physical batch 128, one slot, Jinja and flash attention,
F16 KV, and a 1,800-second idle TTL. Activation remains conditional on live model discovery:
do not claim availability until the authenticated `GET /v1/models` response includes `flint`
after its runtime and roster are live.
No model-quality evaluation or performance measurement is claimed.

The `clef-flash`, `bespoke-nimble-9b`, and `pplx-decider-v1-27b` System One decision models
are separate, gated roster additions. Customer availability is conditional: the runtime, roster,
and `HOMESERVER_SYSTEMONE_MODELS` setting must be verified, and the customer's key must receive
an explicit grant. The requested ID must then appear in the authenticated `GET /v1/models`
response before calling `POST /v1/systemone`. For a `noul` question, a probability near `1`
means yes and near `0` means no. Unscoped guest keys cannot call or discover these models.
They return typed decisions, not chat text, and do not participate in chat, MCP `ask`, or
automatic delegation, even if the setting is lost.

Clef's reviewed template pins both logical and physical batch sizes to 8192. The runtime caps
the physical batch by the logical batch, so `-ub 8192` alone does not establish an 8192-token
capacity. Applying the template to an existing service requires a separately approved roster
change with long-input, memory and rollback verification; see the
[System One release gate](../../docs/systemone-customer-access.md#release-gate).

`qwen3-30b-instruct` is an existing ordinary chat model, not a native System One decider.
Its appearance in an authenticated customer's `/v1/models` response verifies chat access;
restricted customer keys can receive its exact ID through `/admin/keys/chat-grants` without
rotation or credit reset. A customer should call it through `/v1/chat/completions`, using the
same ordinary credits and quotas.

`embeddinggemma-2` is a separate embedding service, available only when its compatible CPU
sidecar, gateway release, and explicit customer key grant are verified. The initial serving
contract uses the BF16 GGUF for text/code only. A separate `HOMESERVER_EMBEDDING_MEDIA_ENABLED` flag defaults to
false; enable it only after an immutable projector installation and real image/audio/video probes.
The gateway accepts 128/256/512/768 output dimensions and normalizes
after truncation. Google's documented retrieval prefixes distinguish queries (`task: search result | query: `)
from documents (`title: none | text: `). The non-deployable service template is
`deploy/systemd/gille-embeddinggemma2.service` for text. The separate reviewed
`deploy/systemd/gille-embeddinggemma2-multimodal.service` template adds the projector only
during an approved media activation. Its runtime, model and projector placeholders must be resolved
to immutable, checksum-verified artifacts under root-owned `/opt` paths. It listens only on
loopback, uses CPU only, runs as a dedicated dynamic user without home or host-device access, and has
an 8 GiB memory cap. It does not request a llama-swap model change.
The pinned pooled embedding runtime must process each input in one physical batch, so the
template sets both batch sizes to the 8192-token context length. A 512-token physical batch
passed short probes but returned a server error for a longer synthetic input; the corrected
batch size requires a fresh bounded M5 memory and long-input check before activation.
Before enabling it, include up to 8 GiB of sidecar growth in the host-memory reserve for future
chat loads and verify real headroom. Embedding calls still use ordinary gateway admission and can
occupy an inflight slot. Only one embedding call per gateway instance may be in flight; concurrent
calls receive a retryable 503 without a credit charge. A public template does not prove deployment.
The pinned GGUF is `ggml-org/embeddinggemma-2-GGUF` revision
`bfcd298762cc34d0357ece5ebdd31791a3a374d8`, file `embeddinggemma-2-BF16.gguf`
(557,950,176 bytes, SHA-256 `68bae29d62fb8c7d23e98d21fd4662753ddd636e6b62b8a70dfe059a9844f216`).
The BF16 multimodal projector at that revision is 982,074,784 bytes,
SHA-256 `d2033b3cd0223cfb2e7a2b50dc80a664c78c816d375f5b017ec3ef80ee0bc766`.
The compatible installed M5 llama.cpp source revision is
`4f92965a7bfa9e8eb6519908ff962e23c2cb7b93`; the installed CPU launcher SHA-256 is
`cc8c82a86e130280e8ec1ffde47890d96c5bc4e6c98e975390d90942f3d6b6d3`.
Builds must use `-DLLAMA_BUILD_UI=OFF -DLLAMA_USE_PREBUILT_UI=OFF` to avoid fetching mutable
UI assets; verify the complete installed runtime bundle and record the exact launcher hash.
The text sidecar and customer gateway are active from release
`e6a86a45aa15fc4a25dd95d53746e7e944ef05a9`. A multimodal projector changes the sidecar
unit as well as the gateway contract; installation and activation require separate exact
production approval and real modality probes. Check memory cap and chat residency at activation.
The portal copy in this release describes access through authenticated model discovery; deploy
it only with the verified sidecar and gateway settings, then verify the rendered page.
The authenticated `GET /v1/models` response is the customer-facing availability check.

`gpt-oss-120b` remains the standard large reasoning model and a preferred 64K tier.
`qwen38-27b` is a 64K multimodal Q4_K_M model served with Q8 KV and native
MTP; thinking is on by default and can be disabled per request with
`chat_template_kwargs.enable_thinking=false`. `qwen4-35b-a3b` (Qwen4-35B-A3B, released 2026-12-04; spec
[`deploy/specs/qwen4-35b-a3b.yaml`](../../deploy/specs/qwen4-35b-a3b.yaml)) is a multimodal
Q4_K_M MoE on llama.cpp `74e7f446` with Q8 KV and no speculation (the vendor's MTP sidecar
reached only ~25 % draft acceptance and slowed decode); its serving spec targets
262,144 total context across 2 parallel slots (`-np 2`, 131,072 per slot, `INFER-645`). In the
`INFER-645` parallel-batching spike (`canary-20261221t215932z`, `arm-c-np2-256k`), N=1 showed no
regression vs `-np 1` while N=2 short/medium requests gained +51–58% aggregate tok/s and -61% to
-95% p95 TTFT (peak GTT 26.4 GiB, min usable 63.5 GiB standalone); long 16K prefill splits
per-stream decode under concurrency (17.7 vs 44.1 tok/s at N=2). Those canary numbers were
measured text-only (without the ~0.84 GiB BF16 `mmproj`) and with explicit
`--ctx-checkpoints 32 --checkpoint-min-step 8192 --cache-idle-slots --metrics`, whereas the
serving spec keeps `-mm`, `--image-min-tokens 1024`, and `--reasoning-format`/`--reasoning auto`
with llama.cpp default checkpoint/idle-slot settings; re-check memory headroom with `-mm` loaded
at activation. Thinking is on by default, and
`chat_template_kwargs.enable_thinking=false` requests a direct answer (observed to suppress
visible reasoning; llama.cpp reports no reasoning-token count to verify it). Release canary: ~52 tok/s decode and 0.44 s TTFT on short prompts,
~48 tok/s at 16K; text, image and 100K needle checks pass. Tool calls are not qualified on this
runtime (the INFER-538 gate fails on `tool_choice` handling, as for other llama.cpp lanes).

`qwen4-35b-a3b-loom` (`INFER-537`; spec
[`deploy/specs/qwen4-35b-a3b-loom.yaml`](../../deploy/specs/qwen4-35b-a3b-loom.yaml)) is the same model as
UD-Q4_K_XL on AMD Loom, served beside `qwen4-35b-a3b` for a quality comparison and conditional on
live `GET /v1/models` readback. It has 262,144 context per request and up to 4 parallel requests. In
the release canary it decoded 69–82 tok/s against 46–50 on llama.cpp, with 4.2 s against 16.0 s to the
first token at 16K, and used 59.7 against 27.4 GiB of GPU memory. Both engines fail
`tool_choice_required` in the tool-call gate. Loom reports no `timings` and serves no `tokenize` or
`apply-template`. Under `INFER-760`, it is routed for `classify` and `extract` (with
`reasoning_effort: "none"` in callers) and is the default `RESEARCH_DISTILL_MODEL`, while
`summarize` stays on `mellum` and requests that name no model are never given this id. Before the add, give it a host-memory budget in
`HOMESERVER_HOST_MEMORY_MODEL_BUDGETS_GIB` when admission is `enforce` or `HOMESERVER_HOST_MEMORY_JOB_ENFORCE`
is `on`; without one its starts are refused (`budget_unknown`), always under `enforce` and otherwise while a
batch job runs. Quality and load
results are in the [canary runbook](../../docs/release-canary-runbook.md#loom-results-per-model-infer-537). Request defaults differ between the two entries: Loom uses the model's own temperature 1.0,
`top_p` 0.95 and `top_k` 20, llama.cpp its built-in values unless the GGUF names others. A comparison must
send `temperature`, `top_p` and `top_k` explicitly to both, and `min_p: 0` to llama.cpp, because this
Loom package lists no `min_p`. The stock package
also ignores `response_format`, `stop`, `min_p`, repetition penalties and every `tool_choice` except `none` (read in
its pinned chat program). The spec serves our changed package instead, which adds JSON formats and forced tool calls
as described below and leaves the rest as it was. The gateway answers `400` with the field as `param` when a request
for this id relies on a field that would be ignored (`INFER-685`): a non-empty `stop`, the llama.cpp spellings
`grammar`, `json_schema` and `function_call`, and, while the stock package is served, a JSON `response_format` or a
`tool_choice` that demands a call. Use `qwen4-35b-a3b` for `stop`. A request that names no model is never given this id.

**When constraints are on (`INFER-701`).** The stock package ignores the compiled `constraint` without an error, so
the gateway sends one only while `/etc/gille-inference/attestations/<id>.json` names a manifest that
`LOOM_CONSTRAINT_MANIFESTS_BY_MODEL` lists for that id. The roster runner removes that file before it changes the entry and writes it after a
verified change, so the switch follows the served package in both directions, with no setting and no gateway
restart. An entry changed by hand, outside the runner, breaks that link. With
`HOMESERVER_MODEL_ATTESTATION_DIR` empty or the file unreadable, constraints are off and such requests get `400`.

JSON formats on Loom (`INFER-694`): the chat route, MCP `ask` and `/delegate` compile `response_format` and send the
table as `constraint`; a caller that sends `constraint` itself gets `400`. The compiler accepts `type`, `properties`,
`required`, `additionalProperties`, `items`, `minItems`, `maxItems`, `minLength`, `maxLength`, `enum`,
`const`, `anyOf`, one-branch `allOf` and local `$ref`. It refuses every other rule (`pattern`, `format`,
number ranges, `oneOf`) with `400`, and `anyOf` branches that it cannot tell apart. So does a schema whose table exceeds 256 KiB or a request that
also offers `tools`. `max_tokens` can still cut an answer short. The model does not see the schema: describe the
fields in the prompt, or it may fill them with valid but useless values. For `/delegate`, a task type that implies JSON
gets the constraint too, or no format when none can be enforced.

Forced tool calls on Loom (`INFER-701`): the chat route compiles
`tools` into the same kind of table when `tool_choice` is `required` or names a function.
Every finished answer is then a call to an offered tool. A named function
gives one call; `required` may give several unless `parallel_tool_calls` is `false`. With `strict: true` the
arguments satisfy the schema, or the request gets `400`. Without it, a rule that cannot be enforced is left
to the model, and a list of tools that is too large for the table loses first the rules for values and then
those for parameter names. A forced call cannot be combined with a JSON `response_format`. `max_tokens` can
cut the answer off before the call is complete. A call forced where none was needed gets invented arguments.

`muse-glimmer-1.5-30b-thinkingless-loom` (`INFER-791`; spec
[`deploy/specs/muse-glimmer-1.5-30b-thinkingless-loom.yaml`](../../deploy/specs/muse-glimmer-1.5-30b-thinkingless-loom.yaml))
is Glimmer 1.5 Thinkingless on the same engine, beside `muse-glimmer-1.5-30b-thinkingless` and conditional on live
`GET /v1/models` readback. It is text-only, with 131,072 context per request and up to 4 parallel requests. The rules
above for JSON formats, forced tool calls, `stop` and requests that name no model hold for it too, with its own
package manifest and its own tool-call syntax. An image gets `400` with `param: "messages"`. JSON can hold `<|`
only escaped as `\u003c|`, because the package would read the plain spelling as a control marker; in free text the
model may write `< |` instead. Measured 2027-01-01: 55.6–58.1 tok/s on code, 22.3–23.2 on prose and
22.8 GiB peak GPU memory ([canary runbook](../../docs/release-canary-runbook.md#forced-tool-calls-infer-701)). Before the
add it needs a `HOMESERVER_HOST_MEMORY_MODEL_BUDGETS_GIB` entry and `HOMESERVER_MODEL_MAX_INFLIGHT` `=4`.

**Turning thinking off from pi (`INFER-678`).** pi sends no thinking field unless the model entry has
`"compat": { "thinkingFormat": "qwen-chat-template" }`, so `--thinking off` alone changes nothing.
Set it for `qwen38-27b`, `qwen4-35b-a3b` and `gemma4`; the owner template is
`pi/m5-provider.json` in `claude-config`. Measured 2026-12-25 on scanned handwritten pages, one run
each: `qwen38-27b` with thinking on ran to a 420 s client timeout with no answer on two pages; with
`enable_thinking=false` the same pages finished in 58 s and 59 s, `finish_reason: "stop"`, no
reasoning content. To keep thinking on but bounded, send llama.cpp's `reasoning_budget_tokens`:
2,048 gave a complete answer in 146 s on one of those pages. The gateway passes that field through
and sets no default budget. Transcription accuracy was not assessed. `gemma4` returned no reasoning
either, but wrote until its 3,000-token limit on its page.

`muse-glimmer-1.5-30b` (spec
[`deploy/specs/muse-glimmer-1.5-30b.yaml`](../../deploy/specs/muse-glimmer-1.5-30b.yaml)) was
promoted with `op roster` on 2026-12-25 (`roster-20261225t013046z`, GO, window 22 s, attestation
spec SHA-256 `4c42636b577864e2a11630d858c0c43197e9f63a2bb3d442882732688f6d9f5c`; post-switch
gateway smoke test without `reasoning_effort`: correct one-word answer, `finish_reason: "stop"`, 201
completion tokens for a one-word reply, hence the portal's `reasoning_effort: "low"` advice) from
`ggml-org/Muse-Glimmer-1.5-30B-GGUF` `Q8_0` (`INFER-642`,
`Muse-Glimmer-1.5-30B-Q8_0.gguf` SHA-256
`96a42f913739867535d7d8ee2037ac74f7d2d8d858f08da9afb511af79459af5`, live since 2026-12-21 via
`roster-20261221t133709z`) to Meta's QAD `INT4-Q4_K` (`INFER-647`,
`meta-models/Muse-Glimmer-1.5-30B-GGUF`, `Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf` SHA-256
`ded20b3bb3e98b9872a53e6e4c59b4b2e4c77d793c9559ac5c534d415addeb91`, keeping
`mmproj-Muse-Glimmer-1.5-30B-Q8_0.gguf` SHA-256
`c4710bf65bd1434e801932207a8912944b0b00153c748949fd76b266f7e5eb48`, served on llama.cpp `055a5ff6`
at 131,072 context, one slot, F16 KV, Flash Attention, 2 GiB prompt cache). Canary
`canary-20261222t204206z` (`int4-vision`, 2026-12-22): **GO (8/8 passed)** — `text-arith`,
`text-swedish`, `text-json`, `image` (2/2), `model-identity` (17/17), `speed-256/4000/16000`;
load 10.0 s, wall 12m 05s, peak GTT 50.1 GiB, min usable RAM 63.6 GiB, OOM kill count unchanged
(8); full measurement write-up with the Q8_0 and DFlash-2 arms in
[`docs/glimmer-1.5-strix-halo-measurements.md`](../../docs/glimmer-1.5-strix-halo-measurements.md).
Speed medians: 256 tok `14.24 tok/s` decode / `252.9 tok/s` prefill / `1.27 s` TTFT; 4000 tok
`14.08 tok/s` / `340.8 tok/s` / `10.24 s`; 16000 tok `13.91 tok/s` / `335.0 tok/s` / `47.93 s`.
Prior `Q8_0` gateway image smoke test (2026-12-21, 32×32 solid red PNG with
`reasoning_effort: "low"`): HTTP 200, `"red"` in 8.3 s, `finish_reason: "stop"`, `oomKillCount`
unchanged; earlier text-only `Q8_0` smoke test (2026-12-19, `87a9305f`): ~7.6 tok/s decode, ~120
tok/s prefill.
`nemochonk-nano-95b-a7b` (Mistral x NVIDIA NemoChonk Nano 95B-A7B MXFP4, released 2026-12-17 under
the Mistral 5 Ecosystem Open-Weight License / MEOW — free for personal and general commercial use;
excludes commercial MaaS API resale and >$1B annual enterprise revenue without a separate agreement;
official torrent infohash `2300356313d680587c85537f8f58f04e8ef73f67` per `INFER-625`, converted to
`nemochonk-nano-95b-a7b-mxfp4-mtp.gguf` SHA-256
`53b0abb97ec5ca6525bcfe12ff88abf8aa6dee3ea8633bfe5a3e615c3260a514`, 55.8 GiB; spec
[`deploy/specs/nemochonk-nano-95b-a7b.yaml`](../../deploy/specs/nemochonk-nano-95b-a7b.yaml)) targets
llama.cpp `87a9305f` at 131,072 context, one slot, F16 KV, Flash Attention, 2 GiB prompt cache,
text-only (vision `mmproj` out of scope for `INFER-637`), and no MTP (`mtp2` A/B at 32K showed
17.59/17.49 vs `nomtp` 16.17/18.04 tok/s — no clear gain). Release Canary 2
(`canary-20261221t170211z`, **GO**): `bf16-mxfp4` passed 10/10 suite checks (text, Swedish, JSON,
32K/64K/120K needle retrieval at 379/355/321 tok/s prefill, `speed-100/4000/16000` at
20.31/20.04/19.76 tok/s decode and 0.71/10.60/42.40 s TTFT, `model-identity` 20/20), peak GTT
58.6 GiB, min usable 49.7 GiB, `oomKill` unchanged. The tool-call gate is **QUALIFIED**
(`blockingCasePassRate` 1.0, `informationalCasePassRate` 0.667, `agenticSuccessRate` 1.0 across 9
trials, median 5.0 steps, `parallel_calls` 3/3) behind the gateway's `strip-tools-v1` mode
(`INFER-608`; not valid for `tool_reference` histories). It is an explicit authenticated choice, not a
default or enforced route; availability is conditional on live `GET /v1/models` readback after
`npm run op -- roster run`. A model being present in this roster
does not make it a default or an enforced route.
`nemochonk-nano-95b-a7b-gufo` (`INFER-730`; spec
[`deploy/specs/nemochonk-nano-95b-a7b-gufo.yaml`](../../deploy/specs/nemochonk-nano-95b-a7b-gufo.yaml)) is the
same model as UD-Q4_K_XL on Gufo 0.45.0 with MTP, meant to stand beside `nemochonk-nano-95b-a7b` for a quality
comparison and conditional on live `GET /v1/models` readback. It has 131,072 context per request, up to 4
parallel requests, and reads images. In the measurement `canary-20261228t153206z` it decoded 87–92 tok/s against 20,
with 1.8 against 10.6 s to the first token at 4K and 7.0 against 42.1 s at 16K, and used 66.1 against 57.5 GiB
of GPU memory. JSON formats and forced tool calls were valid in every case and the tool-call gate is QUALIFIED.
The two entries use different weight files, so the speeds say nothing about answer quality. Thinking cannot be
turned off: `reasoning_effort` takes `low`, `high` (the default) or `max`, and asking for no thinking gives `low`.
Read in Gufo's source, not tested: a JSON schema whose root is an array, and a `strict` schema with an optional
property, are answered with `400`. It is not a route and not a default. Before the add, give it a host-memory budget as
for the Loom entry above; without one its starts are refused under `enforce` and while a batch job runs.
`inkling-2-mini` (Thinking Machines Inkling 2 Mini, 26B-A3.4B looped MoE, Unsloth UD-Q4_K_XL plus
BF16 projector; spec [`deploy/specs/inkling-2-mini.yaml`](../../deploy/specs/inkling-2-mini.yaml)) runs on the
Gufo engine (INFER-545), not llama.cpp: a digest-pinned, read-only Nix closure under `/nix/store`, started
natively by [`deploy/gufo-server.sh`](../../deploy/gufo-server.sh) on loopback with DSpark speculation,
64K context per session and 4 sessions. INFER-541 measured it against llama.cpp on the same weights:
~2,000 vs ~550 tok/s prefill and ~97 vs ~45 tok/s decode at 8K, quality within noise, and it passes the
tool-call gate that the llama.cpp runtime fails. Reasoning depth is set per request with
`reasoning_effort`. Rollback is the llama.cpp spec
[`deploy/specs/inkling-2-mini-llama.yaml`](../../deploy/specs/inkling-2-mini-llama.yaml) applied with
`npm run op -- roster run`. Never run Nix garbage collection on the M5: the store has no Nix database.
It is not a route.

## Coordinating heavy GPU jobs — `gpu` (issue #88)

The box serves **one model at a time** (serial GPU via llama-swap). Two concurrent heavy owner
jobs targeting *different* models thrash the GPU — every request cold-swaps the loaded model,
degrading both. The gateway's owner-preempts-guest admission can't help (both are owner tier) and
experiment scripts hit llama-swap `:8091` directly, bypassing the gateway. The `gpu` CLI is a
cooperative **FIFO lease** so heavy batch jobs *sequence* instead of colliding:

```bash
# Wrap any heavy run — acquire the GPU (waiting FIFO if busy), run, release on exit (even on crash):
tsx src/homeserver/cli.ts gpu run --model qwen3-coder-next-80b --eta 20m --purpose cascade \
  -- tsx scripts/cascade-gate-experiment.ts

# See who holds the GPU and who's queued (+ ETA):
tsx src/homeserver/cli.ts gpu status
```

- **FIFO + mutual exclusion:** one job holds the GPU; later jobs wait their turn and print their
  queue position + the holder's purpose/ETA. No starvation (order is by enqueue time).
- **Crash-safe / self-expiring:** the lease releases on exit *and* on `SIGINT`/`SIGTERM`; a job
  that dies hard stops heartbeating and its ticket is reclaimed after `HOMESERVER_GPU_LEASE_STALE_MS`.
- This **replaces** the box-local `run-cascade.sh` "polite wait-for-idle" stopgap. Wrap the heavy
  experiment runners (`cascade-gate-experiment.ts`, `m5-cartography.ts`, the `dr-*`/`frames-*`
  batteries, `gate-e-bench.ts`) in `gpu run` when another owner session may be live on the box.
- It is **advisory** — only jobs that opt in via `gpu run` are coordinated. A job that hits
  llama-swap directly without wrapping still bypasses it.

## Heimdall readiness journey (`gateway-model-readiness`, INFER-250)

`scripts/post-readiness-journey.ts` runs one content-free readiness attempt with a read-only
**monitor** key and delivers the closed `synthetic-journey-outcome` v1 document (owned by Heimdall,
HEIM-49) to `POST /api/synthetic-journeys`. Exactly two steps run in one attempt:
`gateway-readiness` (`GET /healthz` → `ok:true`) and `model-readiness` (`GET /models/residency` →
200 with a `models` array; `503 unavailable` is a failure). An idle backend is still ready: this
proves the backend snapshot is observable, not that a given model is loaded, and it never grades
model quality. Missing config or a rejected monitor key is a *runner* failure (`runner_outcome:"failed"`, outcome
`unknown`, `runner-config`/`runner-auth`), distinct from a dependency failure; the script then exits
non-zero so the broken runner is visible in systemd (Heimdall does not alert on `unknown`). Both
credential-bearing URLs must be https, or plain http to a loopback host (`127.0.0.1`, `localhost`,
`[::1]`), without userinfo. `GATEWAY_READINESS_URL` may also be plain http to a Tailscale address that
belongs to this machine, because the live gateway listens there. Any other plain-http gateway URL is a
`runner-config` failure before any request, so the monitor key never leaves the machine in cleartext.
`HEIMDALL_SYNTHETIC_JOURNEYS_URL` may be plain http to Heimdall's Tailscale IPv4 address
(`http://<address>:3033/api/synthetic-journeys`), because Heimdall serves plain http inside the tailnet,
which encrypts it while Tailscale is up. A host name over plain http is refused (`delivery-config`, nothing sent), so use the
address and not the MagicDNS name. The monitor key
is sent only to `/models/residency`; public `/healthz` is called without it. Response bodies are read
with a hard 64 KiB bound that stops the stream rather than buffering it. The
Heimdall URL must also use the exact ingest path. Nothing from a response (model names, aliases, bodies) and no
key is copied into the outcome. Delivery retries re-send the identical attempt (idempotent in
Heimdall); the script also exits non-zero when delivery fails.

Host-owned private env (`/etc/gille-inference/readiness-journey.env`, root:root 0600, read by systemd, never committed):
`GATEWAY_READINESS_URL`, `GATEWAY_READINESS_MONITOR_KEY`, `HEIMDALL_SYNTHETIC_JOURNEYS_URL`,
`HEIMDALL_GATEWAY_JOURNEY_TOKEN`. Units: `deploy/systemd/gille-gateway-readiness-journey.{service,timer}`
(five-minute cadence; the service has no `[Install]`, so it is inert until the owner installs it).
The unit runs as a temporary account (`DynamicUser`) that can read neither the live database nor any
other key, and loopback is closed to it, so on the M5 `GATEWAY_READINESS_URL` must be the gateway's
Tailscale address. It has not yet run on the M5.
Rollback: stop and disable the timer; the gateway is unchanged.

## Environment variables

The deprecated LM Studio model-admin adapter has been removed. Migrate installations using
`HOMESERVER_BACKEND=lmstudio` to llama-swap and unset that variable or set it to `llamaswap`.
The generic OpenAI-compatible client and its legacy `LMSTUDIO_BASE_URL` setting remain supported.
Historical roster-proposal backend identities remain valid protocol values; they do not enable
a removed serving adapter.

```
LMSTUDIO_BASE_URL=http://127.0.0.1:1234/v1   # legacy name for the OpenAI-compatible upstream base; llama-swap origin strips /v1
HOMESERVER_RENDER_JOBS=off                    # INFER-562 krutrok render lane: "on" serves /v1/render/jobs* to render-scoped keys. Needs the runner and `install.sh gateway-lane on` (docs/krutrok-on-m5.md).
HOMESERVER_RENDER_STATE_DIR=/var/lib/krutrok-render  # The runner's state directory (queue in incoming/, results in jobs/).
HOMESERVER_RENDER_MAX_QUEUE=20                # Queued specs accepted at once (the runner's MAX_QUEUE).
HOMESERVER_RENDER_SPEC_MAX_BYTES=262144       # Keep equal to the runner's SPEC_MAX.
HOMESERVER_RENDER_PATCH_MAX_BYTES=16777216    # At most the runner's PATCH_MAX.
HOMESERVER_BACKEND=llamaswap                  # Optional: llama-swap is the only model-admin backend; explicit lmstudio fails startup
LLAMASWAP_BASE_URL=                          # Optional model-admin origin override; otherwise derived from LMSTUDIO_BASE_URL
HOMESERVER_USE_ROUTING_TABLE=off              # "on" → orchestrator uses docs/m5-routing.json (routing-table.ts) to pick the model per task type + escalate gap types (sql) to frontier. Default "off" (loaded-model + ledger). Explicit task.modelId always wins. llama-swap hot-swaps the routed model in. Owner-tier /delegate path only.
HOMESERVER_SHADOW_LANE=off                    # "on" → after a no-local-attempt frontier escalation, run a lowest-priority M5 candidate in the background and store shadow-flagged candidate evidence. Never returned to the caller; excluded from normal ledger rollups.
HOMESERVER_SHADOW_LANE_MODEL=                  # Explicit local candidate model. Empty falls back to the currently loaded model.
HOMESERVER_SHADOW_LANE_TASK_TYPES=             # Optional comma-separated allow-list; empty shadows every escalated task type.
HOMESERVER_SHADOW_LANE_MAX_TOKENS=0            # 0 inherits the task budget; positive values cap it deliberately.
HOMESERVER_SHADOW_LANE_TIMEOUT_MS=120000       # Background call wall-clock ceiling. Large cold-swap candidates may require 600000.
HOMESERVER_SHADOW_LANE_AGREEMENT=0.7           # Pass threshold when grading against a returned frontier answer (candidate evidence only).
HOMESERVER_REVIEW_CASCADE=off                  # #132 owner-only, background GPT-OSS recall → Qwen adjudication; only "shadow" enables it. It never changes a response, route, issue, or tool action.
HOMESERVER_REVIEW_CASCADE_GPT_MODEL=           # Recall-model served id; both this and Qwen model must be explicitly set before the lane can run.
HOMESERVER_REVIEW_CASCADE_QWEN_MODEL=          # Precision-model served id; Qwen adjudicates every valid GPT candidate.
HOMESERVER_REVIEW_CASCADE_TASK_TYPES=code-review  # CSV allow-list. Source must be strict `line-id|source` records or the job is skipped before inference.
HOMESERVER_REVIEW_CASCADE_MAX_TOKENS=2048      # Per-stage cap. The lane runs only after the caller response and only when the gateway is idle; it takes a preemptible background admission lease and is aborted/drained before every normal request.
HOMESERVER_REVIEW_CASCADE_TIMEOUT_MS=120000    # Per-stage wall-clock ceiling. Aggregate terminal state/GPU time reach metrics; source/findings stay owner-only.
HOMESERVER_DELEGATE_POLICY=off                # Production lane gate: off (default, behaviour-preserving) | shadow (compute/log allow|shadow|deny, do not change routing) | enforce (only certified verifier-backed lanes call local inference; shadow/deny escalates).
HOMESERVER_DELEGATE_POLICY_MIN_SAMPLES=10     # exact task_type+model+verifier evidence floor before production allow
HOMESERVER_DELEGATE_POLICY_MIN_SUCCESS=0.95   # default pass/partial success threshold for production allow
HOMESERVER_DELEGATE_POLICY_LOW_RISK_SUCCESS=0.9  # lower threshold for low-risk draft lanes (rewrite/summarize/translate)
HOMESERVER_DELEGATE_POLICY_MAX_ERROR_RATE=0.05   # max capability-error rate (infra errors excluded)
HOMESERVER_DELEGATE_POLICY_MAX_P90_LATENCY_MS=30000  # max lane p90 latency for production allow
HOMESERVER_DISAGREEMENT_GATE=off              # Cross-model disagreement escalation gate (disagreement-gate.ts). "off" (default, behaviour-preserving) | "shadow" (run the 2nd model + RECORD the disagreement in the ledger, but do NOT change routing — the "validate in the live ledger before default" path) | "on" (run + escalate on disagreement). Only fires on the UNVERIFIED delegation path (a deterministic verifier verdict is trusted instead). NOTE: on a serial-GPU box this forces a primary→secondary model swap per gated task — validate the swap cost in "shadow" before "on".
HOMESERVER_DISAGREEMENT_GATE_MODEL=qwen3-coder-next-80b  # the 2nd local model the gate compares against the primary (must differ from the primary; a model can't disagree with itself)
HOMESERVER_DISAGREEMENT_GATE_THRESHOLD=0.3    # disagreementScore ≥ this → escalate. 0.3 reproduces the validated ~10.5% operating point (catch 100% of frontier-divergent cases)
HOMESERVER_GPU_LEASE_DIR=./data/gpu-leases    # FIFO GPU-lease directory (gpu-lease.ts, issue #88) — one ticket file per heavy batch job `gpu run` serializes. Gitignored.
HOMESERVER_GPU_LEASE_STALE_MS=30000           # heartbeat-staleness window: a job that stops heartbeating for longer is reclaimed (a dead job never holds the GPU forever). Must exceed the 5s heartbeat.
LLAMASWAP_BASE_URL=http://127.0.0.1:8080      # llama-swap origin (overrides the /v1 strip of LMSTUDIO_BASE_URL); only read when backend=llamaswap
HOMESERVER_HOST=127.0.0.1                     # set 0.0.0.0 to serve the LAN
HOMESERVER_PORT=8080
HOMESERVER_API_KEYS=key1,key2                 # bearer tokens for normal endpoints
HOMESERVER_ADMIN_API_KEYS=adminkey            # bearer tokens for /admin/* (model mgmt)
HOMESERVER_MONITOR_API_KEYS=monitorkey        # read-only monitor keys — GET /healthz,/ledger*,/metrics,/models*,/ops/summary,/ops/queue only
HOMESERVER_DISABLE_STATIC_KEYS=off            # off (default) | on | admin,user,monitor subset: static keys then resolve to 401 (minted keys unaffected)
HOMESERVER_MIN_CONTEXT=32768                  # context floor the orchestrator enforces
HOMESERVER_MAX_TOKENS=12288                   # default per-call token budget
HOMESERVER_CALL_TIMEOUT_MS=600000             # per-call wall-clock guard (spiral cap)
HOMESERVER_AUTO_JSON_RESPONSE_FORMAT=on       # JSON-shaped task types (taxonomy jsonOutput: triage, source-distill) delegate with response_format {type:json_object} → llama.cpp grammar-constrained decoding → prevents gpt-oss-120b's harmony/PEG 500 (#166). "off" disables (backend that ignores response_format). An explicit task/HTTP responseFormat always wins.
HOMESERVER_DELEGATION_COST_LOG=on             # content-blind delegation_costs writes for /delegate + owner MCP ask. Verified savings is zero unless outcome=pass.
HOMESERVER_DEFAULT_DELEGATOR_MODEL_ID=        # optional default actual cloud brain baseline; /delegate delegatorModelId overrides per call
HOMESERVER_PREMIUM_BASELINE_MODEL_ID=claude-fable-5  # fixed high-end baseline for premium savings
HOMESERVER_M5_MARGINAL_USD_PER_MTOK=0         # local marginal cost allocation per 1M local tokens; 0 until calibrated
HOMESERVER_M5_AMORTIZED_USD_PER_MTOK=0        # hardware amortization allocation per 1M local tokens; 0 until calibrated
HOMESERVER_USD_TO_SEK=10.5                    # dashboard conversion for savings panels
HOMESERVER_MAX_INFLIGHT=2                      # GPU slot budget (concurrent requests)
HOMESERVER_DEFAULT_MODEL_MAX_INFLIGHT=         # optional default per-model concurrent slot cap (1..64, fail-closed, clamped to HOMESERVER_MAX_INFLIGHT; unset inherits HOMESERVER_MAX_INFLIGHT)
HOMESERVER_MODEL_MAX_INFLIGHT=                 # optional CSV model=cap per-model concurrent slot overrides (1..64, fail-closed, clamped to HOMESERVER_MAX_INFLIGHT)
HOMESERVER_OWNER_QUEUE_MAX_MS=5000            # how long an owner may queue for a slot
HOMESERVER_SSE_KEEPALIVE_AFTER_MS=80000       # silence before a streaming chat call via Cloudflare (peer in HOMESERVER_TRUSTED_PROXIES) is answered 200 and kept alive (0 = off)
HOMESERVER_SSE_KEEPALIVE_INTERVAL_MS=15000    # silence between keepalive comments after that
HOMESERVER_BUSY_RETRY_AFTER_S=2               # first Retry-After on a guest 503 at capacity, and on an owner queue timeout
HOMESERVER_HOST_MEMORY_ADMISSION=off          # whole-host memory check before a model start (#350): off (default) | shadow (log only, never rejects) | enforce
HOMESERVER_HOST_MEMORY_MODEL_BUDGETS_GIB=     # comma-separated modelId=peakGiB[:reclaimGiB] (decimals ok): peak host memory a start may need, and optionally a conservative lower bound on what evicting the model releases (<= peak; absent = no eviction credit); invalid entries, and every entry for a model id listed twice, are dropped and counted (never named, so pasted secret text cannot reach shared logs) at startup; check the local env file to find them; uncalibrated
HOMESERVER_HOST_MEMORY_RESERVE_GIB=20         # host memory that must remain free after a start (INFER-604: = the job queue floor F; keep any override >= 20)
HOMESERVER_HOST_MEMORY_RESIDENCY_GENERATION=off  # INFER-557: off | procfs. procfs binds eviction credit to the upstream llama-server process identity (boot id + PID + start time, from the llama-swap.service cgroup and /proc); a resident whose identity changes or cannot be read earns no credit. Required before enforce (ADR-008). Needs read access to /sys/fs/cgroup/system.slice/llama-swap.service/cgroup.procs and /proc/<pid>/{cmdline,stat}.
HOMESERVER_GPU_UNATTRIBUTED_BASELINE_GIB=4    # INFER-355: GTT not attributed to resident models before /models/residency flags gpuAttribution.exceedsBaseline (diagnostic only; never affects admission)
HOMESERVER_GPU_MODEL_GTT_MIN_GIB=             # INFER-355: optional modelId=gttMinGiB lower bounds on GTT a settled resident model holds; tighten the gpuAttribution upper bound (diagnostic only; undeclared = 0 credit)
HOMESERVER_GPU_SERVING_PCI_ADDRESS=           # INFER-355: PCI address of the GPU that serves the models (e.g. 0000:c1:00.0; stable across reboots, unlike cardN). GPU attribution reads GTT only from /sys/bus/pci/devices/<address>/mem_info_gtt_used; unset = gpuAttribution stays unknown (gtt_device_unbound). First identify the DRM device llama-swap's runtime actually uses (e.g. the card/render node in its backend config or the /dev/dri node it holds open), then copy only the final PCI component of readlink -f /sys/class/drm/<that node>/device. On a single-GPU host every DRM node resolves to the same address.
HOMESERVER_HOST_MEMORY_RETRY_AFTER_SECONDS=30 # Retry-After on 503 insufficient_memory
HOMESERVER_BACKEND_START_TIMEOUT_S=           # INFER-691: the live llama-swap healthCheckTimeout in seconds; bounds the start lease of a call that ended without an answer. Unset = lease keeps the call timeout + 30 s
HOMESERVER_HOST_MEMORY_JOB_ENFORCE=off        # INFER-604: on = while m5-jobd jobs run (or their state is unknown) every refused model start is enforced as 503 m5_memory_busy, even in shadow; also debits job memory (anon+shmem of /m5jobs.slice, capped by the ledger) and publishes the start fence. Before on: every served model needs a budget, and refresh-isolation --service gateway must have rendered RuntimeDirectory=home-gateway
HOMESERVER_MAINTENANCE_MODE=off               # boot in bench/maintenance mode (guests refused) — #108
# HOMESERVER_STARTUP_EXCLUSIVE_UNTIL=<canonical UTC ISO timestamp, at most 30 minutes ahead>
# Optional operator restart fence: refuses BOTH lanes until that fixed absolute deadline.
# Reapplied at every startup; cannot be cleared through the process-local maintenance API.
HOMESERVER_MAINTENANCE_RETRY_AFTER_S=30       # Retry-After on a guest 503 caused by maintenance mode
HOMESERVER_PER_REQUEST_MAX_TOKENS=12288       # fleet default and ordinary-model cap
HOMESERVER_MODEL_MAX_TOKENS=vibethinker-3b=32768 # exact-model explicit-request ceilings; empty disables
HOMESERVER_OWNER_MAX_TOKENS=262144            # owner-tier explicit-request max_tokens ceiling; the model's context window still bounds generation
HOMESERVER_RECURRENT_MODEL_IDS=qwen3-coder-next-80b  # recurrent models that poison-clear (unload) on abrupt disconnect; "" disables. Default qwen3-coder-next-80b.
HOMESERVER_SERVED_MODEL_ALIASES=             # comma-separated roster-id=served-name pairs (INFER-343; split on the first "=", so served names cannot contain a comma; keys must be roster IDs, others are warned about at startup). A backend `model` that is neither the requested roster ID nor a declared alias of it is a mismatch, handled per HOMESERVER_SERVED_MODEL_IDENTITY. Prefer `--alias <roster-id>` on the backend; empty = no aliases. See docs/gateway-api-contract.md "Served model identity".
HOMESERVER_SERVED_MODEL_IDENTITY=shadow       # off | shadow (default) | enforce. shadow: declared aliases rewritten, mismatches pass through and are counted in homeserver_served_model_mismatch_shadow_total; enforce: mismatch fails closed (502 upstream_model_mismatch, billed 0); off: no inspection. Rollout: shadow -> audit counter -> add --alias or HOMESERVER_SERVED_MODEL_ALIASES -> enforce. Invalid value aborts startup.
HOMESERVER_HOST_SNAPSHOT_DIR=/var/lib/m5-observe   # INFER-594: where host_snapshot reads the observer's snapshot (docs/m5-observe.md)
HOMESERVER_HOST_SNAPSHOT_OAUTH_GRANTS=          # INFER-594: comma-separated OAuth grant ids (`oauth list`) that may call host_snapshot; empty = owner agent/admin keys only
HOMESERVER_SYSTEMONE_MODELS=                  # comma-separated enabled decision-model IDs; empty disables /v1/systemone, but known Clef remains excluded from chat/delegation. Stage before roster entry; issue explicit guest grants only after live checks.
HOMESERVER_RESIDENT_SETS=                     # INFER-746: models llama-swap keeps loaded together, e.g. "a+b,c+b" (a beside b, c beside b). Must match the `matrix` in the live llama-swap config: host-memory admission gives no eviction credit between members of a set. Empty (default) = one model at a time. Invalid value aborts startup.
HOMESERVER_RESIDENT_LANE_MODEL=               # INFER-746: one id from HOMESERVER_SYSTEMONE_MODELS, member of a resident set, that gets its own single slot instead of a shared one. Empty (default) = shared slots.
HOMESERVER_RESIDENT_LANE_QUEUE_MS=10000       # INFER-746: how long a guest may wait for that slot (1-60000)
HOMESERVER_EVAL_CPU_MODELS=                   # INFER-597: comma-separated ids of CPU eval-lane decision models, each served by its own gille-eval-cpu@<id> sidecar on <socket dir>/<id>/llama.sock (not llama-swap); allow-list grant only; never take the GPU slot. Must not repeat a decision, embedding or grant-only id.
HOMESERVER_EVAL_CPU_SOCKET_DIR=/run/gille-eval-cpu  # INFER-597: parent of the sidecars' socket directories
HOMESERVER_EVAL_CPU_KEY_DIR=/etc/gille-inference/eval-cpu/keys  # INFER-597: per-sidecar bearer keys <id>.key (root:gateway group 0640); missing key = 502, no dispatch
HOMESERVER_EVAL_CPU_MAX_INFLIGHT=4            # INFER-597: concurrent CPU eval-lane requests in total (1-16)
HOMESERVER_EVAL_CPU_MIN_AVAILABLE_GIB=8       # INFER-597: refuse eval-lane calls with 503 m5_memory_busy below this usable MemAvailable
HOMESERVER_GRANT_ONLY_MODELS=                 # INFER-574: comma-separated chat model IDs that only keys naming them in their own allow-list can list, auto-select, delegate to or call (others get 403 model_not_allowed). Set BEFORE the roster entry goes live.
HOMESERVER_MODEL_ATTESTATION_DIR=/etc/gille-inference/attestations  # INFER-574/607: root-owned <model>.json written by `npm run op -- roster`; GET /v1/models adds `attestation` {gguf_file, gguf_sha256, runtime_commit, spec_sha256, attested_at} to grant-only entries (no paths). "" disables.
HOMESERVER_EMBEDDING_MODELS=                  # comma-separated enabled embedding IDs; empty disables /v1/embeddings. Known embedding IDs stay excluded from chat/delegation even while disabled.
HOMESERVER_EMBEDDING_BASE_URL=                # required when embedding models are enabled; exact loopback http://127.0.0.1:<port>/v1 of the dedicated CPU sidecar
HOMESERVER_POISON_CLEAR_COOLDOWN_MS=60000     # ≤1 recurrent-model unload per window (recovery-latency dial; see docs/m5-qwen3next-recurrent-degeneration-2026-06-24.md)
HOMESERVER_DEGENERACY_RUN_THRESHOLD=400       # Fix #2 silent backstop: ≥N consecutive identical non-ws chars in a recurrent model's SSE stream → abort + poison-clear (the no-disconnect "?????" case). 0 disables.
HOMESERVER_KEY_DEFAULT_RPM=60                 # default requests/min for a new key
HOMESERVER_KEY_DEFAULT_TPM=60000             # default tokens/min for a new key
HOMESERVER_KEY_DEFAULT_DAILY_TOKENS=0        # default daily token budget (0 = unlimited)
HOMESERVER_KEY_DEFAULT_MAX_PARALLEL=1        # default per-key in-flight cap
HOMESERVER_WHISPER_URL=http://127.0.0.1:8092 # speech-to-text backend (POST /inference); for /v1/audio/transcriptions
HOMESERVER_TTS_SOCKET=                       # INFER-706: UNIX socket of the Piper sidecar (deploy/tts), e.g. /run/gille-tts/tts.sock; empty = POST /v1/audio/speech is off
HOMESERVER_PIANISSIMO_URL=                   # optional Pianissimo Swedish STT sidecar (e.g. http://127.0.0.1:8094); empty = model pianissimo-sv not offered
HOMESERVER_AUDIO_CREDITS_PER_SECOND=50       # credits per second of audio: cost = ceil(duration) * this
HOMESERVER_AUDIO_DEFAULT_LANGUAGE=auto       # language forwarded to whisper-server when client omits it
HOMESERVER_AUDIO_MAX_SECONDS=1800            # worst-case billable audio length; drives the up-front credit reservation + the over-cap duration clamp
HOMESERVER_AUDIO_MAX_BYTES=33554432          # max transcription upload size (bytes); over-cap Content-Length ⇒ 413 before buffering (default 32 MiB)
HOMESERVER_AUDIO_READ_IDLE_MS=30000          # idle/socket read timeout (ms) on the audio upload — drops slow-loris clients
HOMESERVER_IMAGE_URL=                         # text→image sidecar (POST /v1/images/generations). EMPTY = image surface INERT (404, no image-* advertised, no worker)
HOMESERVER_IMAGE_MAX_N=4                      # max images per request (n); clamped
HOMESERVER_IMAGE_PROMPT_MAX_CHARS=2000        # max prompt length for image generation
HOMESERVER_IMAGE_SIZES=512x512,768x768,1024x1024  # allowed sizes; HOMESERVER_IMAGE_DEFAULT_SIZE=1024x1024
HOMESERVER_IMAGE_GPU_SLOTS=1                  # concurrent diffusion jobs (only 1 supported today)
HOMESERVER_IMAGE_JOB_TIMEOUT_MS=300000        # per-job wall-clock ceiling (5 min)
HOMESERVER_IMAGE_RESULT_DIR=./data/image-results  # async result buffer (gitignored); HOMESERVER_IMAGE_RESULT_TTL_MS=3600000
HOMESERVER_IMAGE_CREDITS_PER_IMAGE_{FAST,BALANCED,HIGH}=5000,20000,60000  # per-image credit price by tier
HOMESERVER_IMAGE_MODEL_{FAST,BALANCED,HIGH}=sdxl-turbo,sd3.5-large-turbo,flux.1-schnell  # sidecar model id per tier
HOMESERVER_BLIND_CONTEXT_ROOTS=                # colon-separated absolute dirs the OWNER-ONLY MCP `ask` `files` param may read from. EMPTY (default) = feature DISABLED — any `files` request errors. See "Blind-context delegation" under MCP transport.
HOMESERVER_BLIND_CONTEXT_MAX_FILE_BYTES=262144     # per-file byte cap (default 256 KiB)
HOMESERVER_BLIND_CONTEXT_MAX_TOTAL_BYTES=1048576   # cumulative byte cap across all files in one `ask` call (default 1 MiB)
# policy knobs: HOMESERVER_POLICY_{MIN_SAMPLES,MAX_SAMPLES,MAX_FAILS,VIABLE,MARGINAL,EXPLORATION}
HOMESERVER_JUDGMENT_QUALITY_TASK_TYPES=code-review  # csv of JUDGMENT-QUALITY task types (#156): selects WHICH task types are graded under the verdict-hygiene whitelist below. Unset → default (code-review); set to empty to disable (those types then use ordinary verdict math).
HOMESERVER_TRUSTED_JUDGMENT_VERIFIERS=              # csv of verifiers TRUSTED to grade judgment-quality output (#168 WHITELIST, supersedes #156's blacklist). For a judgment-quality task type a ledger row counts toward the verdict ONLY IF its verifier base-name is in this set — so an opaque/non-adversarial pass (`predicate`, `matches`, `nonEmpty`) can never manufacture a false viable/not_viable. DEFAULT EMPTY (unset AND empty both → []): with no verifier trusted yet, code-review resolves to `unknown` → escalate-frontier (honest). Add #158's ground-truth code-review verifier here to give code-review a real local verdict.
HOMESERVER_DISCOUNT_FORMAT_ONLY_EVIDENCE=off   # #233: "on" discounts format-only-verified passes/partials (mechanical-format verifier: jsonValid, nonEmpty, containsAll, …) when computing successRate for judgment-flavored task types — see verifier-classification.ts's classifyVerifierKind. Default off = fully behaviour-preserving (a format-only pass counts as full evidence exactly as before).
HOMESERVER_FORMAT_DISCOUNT_TASK_TYPES=classify,qa-factual,triage,claim-verify  # csv of task types the discount above applies to when enabled. Unset → this default; set to empty to disable for every type (equivalent to leaving the discount off).
HOMESERVER_FORMAT_DISCOUNT_WEIGHT=0.5          # weight in [0,1] applied to a format-only-verified pass/partial's contribution to successRate when the discount is active. Clamped to [0,1] at load time.
# ── code_loop — owner-only sandboxed agentic coding tool (#116) ──
HOMESERVER_CODE_LOOP=off                       # master switch. off (default) → the MCP tools are visible to owners but code_loop_start returns `disabled`. on → runs.
HOMESERVER_CODE_LOOP_PI_BIN=                   # abs path to the pinned pi binary (vendor install OUTSIDE the rsync root, e.g. ~/.local/bin/pi)
HOMESERVER_EXPOSURE_FINGERPRINT_KEY=           # #487: ≥32-byte private HMAC key for keyed exposure fingerprints of content-suppressed calls. Unset → the content-capture opt-out is refused and not advertised. Private env only; never logged.
HOMESERVER_CODE_LOOP_API_KEY=                  # minted owner-tier, agent-scope service key pi calls back with (allow-listed to the 80b). Real key → owner_request_log fires; agent scope denies admin. Never in models.json.
HOMESERVER_CODE_LOOP_PI_AGENT_DIR=             # PI_CODING_AGENT_DIR — holds models.json (see deploy/pi-models.json.example; baseUrl = the loopback forward, NOT the tailnet IP) AND pi's own auth.json credential store; the cage binds ONLY <dir>/models.json (auth.json stays hidden in-cage)
HOMESERVER_CODE_LOOP_WORKROOT=./data/code-loop-work  # throwaway sandbox root (under ./data so rsync never touches it; under the deploy dir so check_cmd's `npx --no-install` walk-up resolves node_modules)
HOMESERVER_CODE_LOOP_MODEL=qwen3-coder-next-80b      # the single loop model (allow-listed on the service key)
HOMESERVER_CODE_LOOP_CONFINEMENT=required      # required (default) → a failing cage self-test refuses the job (cage-unavailable). off → NO cage (offline unit tests ONLY; never on the box). Needs bwrap + pasta (passt) installed.
HOMESERVER_CODE_LOOP_FORWARD_PORT=18080        # loopback port pasta forwards (in-cage) to the host relay → gateway; the caged pi's ONLY reachable destination. Must match the baseUrl port in models.json.
HOMESERVER_CODE_LOOP_WALL_S=480                # default wall-clock cap (s); HOMESERVER_CODE_LOOP_WALL_S_MAX=900 hard max
HOMESERVER_CODE_LOOP_TURNS=24                  # default turn cap; HOMESERVER_CODE_LOOP_TURNS_MAX=40 hard max
HOMESERVER_CODE_LOOP_TOKENS=60000             # default completion-token cap; HOMESERVER_CODE_LOOP_TOKENS_MAX=120000 hard max
EVAL_DB_PATH=./data/eval.db                   # ledger + api_keys live in the shared SQLite DB

# ── deep-research harness (deep-research-config.ts; full set also in the design doc) ──
SEARCH_PROVIDER=searxng                        # searxng | brave | tavily | ddgs (Docker-free, no key)
SEARCH_FALLBACK_PROVIDER=brave                 # provider used when the primary's breaker trips
DDGS_PYTHON=python3                            # interpreter that runs the ddgs helper
DDGS_SCRIPT=scripts/ddgs_search.py             # ddgs helper; a RELATIVE path resolves against the repo root (cwd-independent)
RESEARCH_CITATION_THRESHOLD=0.8                # distilled-claim → source span match threshold
RESEARCH_REPORT_SENTENCE_THRESHOLD=0.45        # report-sentence → cited-source support threshold (Phase-2; calibrated on the live dogfood)
# ── synthesis quality (2026-06-21 study; all default-off so behavior is preserved) ──
RESEARCH_SYNTH_STRATEGY=oneshot                # oneshot | reground (grounding-repair: synth→verify→re-ground unsupported sentences). reground is the VALIDATED citation win — recommend ON for research.
RESEARCH_SYNTH_REPAIR_ROUNDS=1                 # max reground repair passes (each = 1 synth call)
RESEARCH_SYNTH_ATOMIC=false                    # one-claim-per-sentence prompt. Maxes the grounding METRIC but the judge rates it worse (choppy/shallow) — a citation-vs-readability trade-off, default OFF
RESEARCH_PLANNER_TEMP=0  RESEARCH_DISTILL_TEMP=0  RESEARCH_SYNTH_TEMP=0          # per-role temperature (raise >0 for reasoning MoEs, which degenerate-loop at 0)
RESEARCH_PLANNER_MIN_TOKENS=0  RESEARCH_DISTILL_MIN_TOKENS=0  RESEARCH_SYNTH_MIN_TOKENS=0  # per-role max_tokens floor (raise to ~16-24k for a reasoning synth so it doesn't blank mid-reasoning)
```

## LM Studio settings that block the intended behaviour (FLAGGED)

1. **Context length is per-instance and split across `parallel` slots.** The box arrived
   loaded at `context_length: 4096` with `parallel: 4` → effectively **1024 tokens/slot**,
   far too small for agentic delegation (reasoning alone needs ≥12k). Fix:
   `ensure-ctx` reloads at `parallel: 1` and the full 32768 window. On the 128GB box this
   can go much higher.
2. **LM Studio's own server ignores its API key** — there is no real auth on `:1234`.
   That is why this scaffold puts an authenticated gateway in front of it; never expose
   `:1234` directly to the LAN.
3. **"Serve on Local Network" + JIT loading.** To reach LM Studio from the box's LAN you
   must enable *Serve on Local Network* in LM Studio (or run the gateway on the same host
   and bind it to `0.0.0.0`). Disable JIT/idle-evict, or set a generous TTL, so a model is
   not evicted mid-orchestration.
4. **Greedy `temperature: 0` triggers degenerate repetition** on MoE/reasoning models.
   The inference client already applies the sampler floor (`temp 0.6, top_p 0.95, top_k 20`).

## Deploying to the BosGame box (later)

This module is intentionally self-contained and reuses only `../db.ts` and `../env.ts`.
To run it on the box: install LM Studio (or `llama-server`), point `LMSTUDIO_BASE_URL`
at it, set `HOMESERVER_HOST=0.0.0.0` + API keys, and run `tsx src/homeserver/cli.ts serve`
under a process supervisor (launchd/systemd). A future v2 can split this into its own
package with a real `llama-server` backend (per the deep-research Tier-A recommendation).

`m5 doctor` reports client/gateway versions and result-contract compatibility from
an authenticated, content-free `GET /portal/me` using a minted owner agent/admin key.
It also reads the public, content-free `/healthz` transport field without sending a key. An
unavailable code-loop transport degrades doctor; missing or older fields remain `unknown`.
Doctor still does not execute a code loop or a metered inference request.
When the dedicated user bus is absent, a new `code_loop_start` refuses before model admission
with `cage-transport-unavailable`. An exact idempotent retry may still recover its earlier run.
Guests and inference keys receive no release metadata. Gateway source SHA is embedded by
`git archive`; development checkouts report unknown. Version compatibility does
not establish inference readiness. See [gateway release advertisement](../../docs/gateway-api-contract.md#gateway-release-advertisement).

### Resident decision model (INFER-746)

A small decision model can stay loaded beside the chat model and have its own slot, so that its
callers do not compete for the shared ones. Off by default. It needs all of these together:

1. llama-swap keeps the models loaded together. Put this before `models:` (tested with v227 and v262);
   a model in no set runs alone, and an eviction waits for the evicted model's running request:

   ```yaml
   routing:
     router:
       use: matrix
       settings:
         matrix:
           vars: {m1: chat-model, m2: decision-model, m3: other-chat-model}
           sets: {s1: "m1 & m2", s2: "m3 & m2"}
   ```

   `npm run op -- roster residents` writes this block and the `ttl` values, and proves that the first set
   stays loaded; see [`docs/roster-change-runbook.md`](../../docs/roster-change-runbook.md).

   Models that should never unload by themselves also need `ttl: 0`.
2. `HOMESERVER_RESIDENT_SETS=chat-model+decision-model,other-chat-model+decision-model` says the same to
   the gateway. The gateway does not read the matrix: change the matrix first and this setting after it,
   and in the other order when taking a set away.
3. `HOMESERVER_RESIDENT_LANE_MODEL=decision-model`, and a memory budget for every member.

- The lane runs one request at a time. Guests may wait `HOMESERVER_RESIDENT_LANE_QUEUE_MS` (at most 8 at
  once, and at most `max_parallel` per key), behind owners; after that they get `503 server_busy` with
  `at_capacity`, or `key_parallel_cap` when their own key was the reason. Owners wait
  `HOMESERVER_OWNER_QUEUE_MAX_MS`, at most 30 s.
- It waits while a shared slot runs a model that it would evict (one that shares no set with it).
  `/delegate` picks its model after admission, so the lane does not see it: a decision request then waits
  in llama-swap instead, within its own call timeout.
- `scripts/evaluate-model.ts` and Gate B restore one loaded model. With two loaded they refuse before
  unloading anything; unload the decision model first.
- It obeys model holds, maintenance and exclusive windows like the shared slots, and background
  measurement does not run beside it. A key's `max_parallel` counts both places together.
- Both models share one GPU, so each is slower while the other computes.

### CPU eval lane (INFER-597)

Small System One decision models that other projects evaluate in bulk run on the CPU in their own
loopback sidecar, one `gille-eval-cpu@<id>.service` per model (`-ngl 0`, no GPU devices,
`MemoryMax=6G`, `Nice=10`, `CPUWeight=20`), not in llama-swap. First users: drone-lab's
`josev-2b` (Josev-2B Q8_0) and `laya` (Laya Q8_0). Install and remove with
[`deploy/eval-cpu/`](../../deploy/eval-cpu/README.md); then list them in
`HOMESERVER_EVAL_CPU_MODELS` and redeploy.

- `POST /v1/systemone` with such an id goes to its sidecar's UNIX socket
  (`HOMESERVER_EVAL_CPU_SOCKET_DIR/<id>/llama.sock`, reachable only by root and the gateway's
  group). A guest key must name the id in its model allow-list (`--models`; the System One grant
  endpoint accepts only the reviewed GPU decision ids); open guest keys never reach it. Owner keys
  follow the decision-model rule: an empty allow-list may call it. Credits, quotas and the request log are the same as for GPU decision
  models.
- The lane never takes the serial GPU admission slot and never starts or evicts a GPU model. It has
  its own slots (`HOMESERVER_EVAL_CPU_MAX_INFLIGHT`, default 4). A key's `max_parallel` counts
  requests on both lanes together, queued grants included. The lane obeys the main maintenance
  fence: guest maintenance closes it for guests, an exclusive window closes it for everyone, the
  window's drain waits for running CPU work too, and lifting the fence resumes queued CPU requests.
- The gateway authenticates to each sidecar with that sidecar's bearer key from
  `HOMESERVER_EVAL_CPU_KEY_DIR`; other local processes get 401. A missing or malformed key file
  gives `502 upstream_unavailable` without dispatch, and so does a stopped sidecar (its socket is
  gone; sidecars never restart themselves and need `install.sh add` inside a window again).
- Below `HOMESERVER_EVAL_CPU_MIN_AVAILABLE_GIB` (default 8) of usable free memory, or when memory
  cannot be read, a call gets `503 m5_memory_busy` with `Retry-After` and reaches no sidecar.
- A successful response carries `x-gille-model: <id>` and, when the same valid root-owned
  attestation (written by `install.sh add`) stood before dispatch and after the answer,
  `x-gille-model-sha256` (GGUF) and `x-gille-runtime-commit`. During an upgrade they are left out.
  `GET /v1/models` lists the model only to keys granted it, with `lane: "eval-cpu"`, the same
  `attestation` object as grant-only models, and `available`: false while the sidecar is stopped. A
  call then gets `502 upstream_unavailable` with a message that retrying will not help, and does not
  start the model's failure cooldown (INFER-803).
- Decision models return probabilities, not sampled text, so there are no sampling parameters to
  pin; the same request against the same attested build gives the same answer.

### Grant-only models and attestations (INFER-574)

Some roster entries exist for one project only, for example a build pinned for a project's
experiments. Listing such an id in `HOMESERVER_GRANT_ONLY_MODELS` makes it unusable by every key
that does not name it in its own model allow-list:

- It is absent from `GET /v1/models` and `/models`.
- It is never picked when a request names no model.
- It is never chosen by delegation (`/delegate` naming it escalates; a granted caller calls chat
  or MCP `ask` directly).
- MCP `ask`, `tokenize` and `model_status` refuse it, and `list_models` omits it.
- An explicit chat request returns `403 model_not_allowed`.

Owner keys with an empty allow-list cannot use it either; mint a scoped key that names it.
Owner and monitor operations views (`/models/residency`, `host_snapshot`, `/ops/summary`,
metrics) still show it when it is resident, because they report the box, not a catalogue. The
id is not secret: a refused request tells an open key that it exists.

After a verified roster change, `npm run op -- roster` (INFER-607) writes a root-owned
attestation for the model. `GET /v1/models` publishes it only on grant-only entries, and so only
to keys granted that model: `attestation: {gguf_file, gguf_sha256, runtime_commit, spec_sha256,
attested_at}`, with no host paths. Other models publish no release metadata. The file and its
directory must be root-owned, not group- or world-writable, not a symlink, and at most 4 KiB.
Anything else means no `attestation` field. A caller that must run against one exact build can
compare these fields instead of probing the backend.
The gateway unit must be able to read `/etc/gille-inference/attestations` (no
`InaccessiblePaths=`/`ProtectSystem` rule hiding it); otherwise the field silently never appears.
Deploy this gateway, with the id in `HOMESERVER_GRANT_ONLY_MODELS`, before the roster run: the
roster runner refuses unless the maintenance- or admin-scope `GET /admin/models/grant-only` (the loaded list,
no backend read) names the id.
