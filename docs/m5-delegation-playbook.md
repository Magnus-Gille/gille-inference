# M5 Delegation Playbook

**Status:** operational playbook (dogfooding-validated; evidence-bounded)

**Last updated:** 2026-12-31

## Purpose

This playbook codifies the practical workflow for delegating bounded engineering work from an L1
Conductor (Claude Code, Codex, or Antigravity) to local models served behind the M5 gateway. It
complements the authority and lifecycle rules in
[`docs/task-delegation-contract.md`](./task-delegation-contract.md) and the hybrid steady-state
decision in [`docs/adr-005-hybrid-steady-state.md`](./adr-005-hybrid-steady-state.md).

All observations below are labeled honestly as **dogfooding measurements** from bounded runs on
2026-12-30 and 2026-12-31, not general guarantees across future weights, runtimes, or hardware.

---

## 1. Choose the right delegation surface

| Work shape | Surface | Notes |
|---|---|---|
| Bounded multi-file edit + test loop (1–3 small/medium files, clear spec & unit tests) | `scripts/vibe-dogfood.ts` (`vibe --trust --agent auto-approve`) | Runs on the **operator workstation (or isolated code sandbox) only — never on the M5 host** (`AGENTS.md` / [`docs/adr-010-m5-host-security-ownership.md`](./adr-010-m5-host-security-ownership.md)). Isolates changes in a dedicated git worktree, links/unlinks `node_modules`, supports `--model auto`, `--thinking off\|on`, `--stream-progress`, and bounded retry-with-`--resume` on transient gateway `503`/`429` (`INFER-781`), leaving commits/PRs to L1. |
| Single-shot classify, extract, distill, summarize, or isolated function drafting | MCP `ask` (`m5 --profile <name> ask`) or `POST /v1/chat/completions` | Fastest path with lowest prompt overhead. Pass explicit `reasoning_effort` (`INFER-782`) and bounded `max_tokens`. |
| Long unattended batch (10–100 independent items) | MCP `submit_batch` / `job_status` / `job_result` | Runs asynchronously FIFO inside the gateway with bounded retries and proper `job_cancel` abort (`INFER-779`). |
| Architecture, ambiguous requirements, cross-file PR review, gateway restarts/deploys | **Keep on L1** | Frontier judgment remains authoritative; never delegate final PR approval or live host/gateway mutations. |

**From a cloud session with only the MCP connector** (`INFER-809`): everything sent and everything
answered passes through the session's own context, so delegate work whose answer is much shorter than
what you would otherwise reason through. Good: classify, extract or summarize text you already have,
compare models on the same inputs, get a second opinion on a snippet. Poor: small edits to large files,
or generated files that you must write out again. For those, edit directly, or run
`scripts/vibe-dogfood.ts` from the operator workstation.

**Name your project on every call** (`INFER-805`), so the owner can see in Heimdall whose work runs or
waits: MCP `project: "<repository name>"` on `ask`, `ask_batch` and `submit_batch`, or the
`X-M5-Client` header over HTTP. The `m5` CLI and `scripts/vibe-dogfood.ts` send it by themselves.

---

## 2. Model selection, thinking control & co-residency discipline

The serial M5 GPU is a shared scarce resource. **Batch work in waves per warm model** to preserve
KV/prefix cache (measured 89.5%–97.2% prefix-cache hit rates across real dogfooding runs) and avoid
unnecessary cold swaps (measured ~13.7 s between 30B siblings).

Use `--model auto` in `scripts/vibe-dogfood.ts` (`INFER-775`) with `--gateway-url <url>` (or
`M5_GATEWAY_URL` set in the environment) to query `GET /models` and attach automatically to
whichever qualified model in `QUALIFIED_AUTO_MODELS` (`muse-glimmer-1.5-30b-thinkingless`,
`qwen4-35b-a3b-loom`, in preference order) is already resident. If neither URL source is set or
the GPU is idle, it falls back safely to `muse-glimmer-1.5-30b-thinkingless` (`nemochonk-nano-95b-a7b-gufo`
and `muse-glimmer-1.5-30b-thinkingless-loom` are not auto-selected; invoke the latter
explicitly via `--model muse-glimmer-1.5-30b-thinkingless-loom` until longer runs qualify it).

### Observed model roles (2026-12-30 – 2026-12-31 dogfooding runs)

Model availability is always conditional on live `GET /v1/models` readback. Under `INFER-760`,
`qwen4-35b-a3b-loom` is routed for `classify` and `extract` (non-thinking); `muse-glimmer-1.5-30b-thinkingless`
and `nemochonk-nano-95b-a7b-gufo` are explicit caller choices, not enforced `/delegate` routes.

| Model | Engine & slots | Best suited for | Required settings & observed caveats |
|---|---|---|---|
| `qwen4-35b-a3b-loom` | AMD Loom (`sessions: 4`) | Fast `classify`, `extract`, `RESEARCH_DISTILL_MODEL` (`INFER-760`), parallel bounded bug fixes, unit-test drafting & small/medium single-file refactors | **Thinking is ON by default.** Pass `reasoning_effort: "none"` on MCP `ask` (`INFER-782`) or `POST /v1/chat/completions` (`chat_template_kwargs.enable_thinking=false` is also accepted on raw `/v1/chat/completions` only) — measured ~125 tok/s (999 completion tokens in 8 s) and <1 s on 2-token `classify`. In `vibe`, pass `--thinking off` (exposed in `scripts/vibe-dogfood.ts --thinking off`, `INFER-781`): cuts verbosity ~3× (285 vs 848 tok/step) and completed 7/7 bounded bug/refactor tracks one-shot in 1–5 min with 95.2%–97.4% prefix-cache hit across 2–3 parallel worktrees. **Caveat:** on very large extractions (~450+ lines from a >2,000-line file, as `gateway.ts` was then), Loom can loop reading without emitting edits; prefer `muse-glimmer-1.5-30b-thinkingless` for large multi-file TS refactors. Tight `max_tokens` with thinking enabled can exhaust output inside reasoning: MCP `ask` then returns `isError: true` + `m5_code: "empty_completion_output"`, `retryable: false` (`INFER-782`), whereas raw `/v1/chat/completions` still returns empty `content`. Default `vibe-dogfood.ts` budget: `60` turns. Give exact line numbers to prevent excessive tiny reads/greps. |
| `muse-glimmer-1.5-30b-thinkingless` | llama.cpp + DFlash draft6 (`np: 1`, 16 GiB RAM cache) | Larger clean multi-file TypeScript refactors (`INFER-712` stage 15: 476 extracted lines with 0 char diffs) & bounded multi-file edit/test loops inside `vibe` | Produces clean, idiomatic code in `vibe` (measured 92.9%–95.7% cache hit, 26–29 tok/s decode, 35–41% DFlash acceptance). Under `np: 1`, concurrent calls serialize cleanly FIFO and reuse prefix cache (97.2% hit on queued call B; 5.7× faster prefill: 389 ms vs 2,219 ms) — run one heavy `vibe` track at a time on Glimmer. **Caveat (`INFER-783`):** "Thinkingless" is a reduced-thinking checkpoint (not zero-thinking); llama.cpp ignores `reasoning_effort: "none"` / `enable_thinking: false` and rejects `chat_template_kwargs: { reasoning_effort: "none" }` (surfaced as HTTP 502 by the gateway). Pass top-level `reasoning_effort: "low"` (or MCP `output_profile: "complete-within-budget"`, which defaults to `reasoning_effort: "low"` on `gpt-oss`, `muse-glimmer-1.5`, and `nemochonk-nano`): measured 4.8× faster latency (64.1 s → 13.4 s) and 5.2× fewer completion tokens (1,579 → 304) on a 3-bug code prompt at `max_tokens: 2048`. Default `vibe-dogfood.ts` budget: `45` turns. |
| `muse-glimmer-1.5-30b-thinkingless-loom` *(live since 2027-01-01; one short `vibe` run so far)* | AMD Loom (`sessions: 4`, `ctx: 131072`, `draft_depth: 7`, `memory_gib: 44`, text-only) | Candidate for the same work as `muse-glimmer-1.5-30b-thinkingless`, several tracks at a time, and for JSON and forced tool calls (`INFER-790`, `INFER-791`) | **Canary `canary-20270101t130900z`:** code 55.6–58.1 tok/s, prose 22.3–23.2, 50.2 tok/s over four streams, 1.1 s to the second turn of a 20K conversation, 22.8 GiB peak GPU memory, 4 s load. 30/30 JSON answers and 40/40 forced calls valid; a JSON format costs about 7 % speed. **Caveats:** text-only (keep `muse-glimmer-1.5-30b-thinkingless` for images); `stop` returns HTTP 400; `response_format` and a forced `tool_choice` are enforced only while the package from `INFER-790` is attested, otherwise HTTP 400; describe the JSON fields in the prompt too; JSON can hold `<\|` only escaped as `\u003c\|`, and the model may write `< \|` instead; reduced-thinking checkpoint (pass `reasoning_effort: "low"` or MCP `output_profile: "complete-within-budget"`); default `vibe-dogfood.ts` budget: `45` turns; not routed for `INFER-760` `classify`/`extract` (`qwen4-35b-a3b-loom` remains the sole Loom route). |
| `nemochonk-nano-95b-a7b-gufo` | Gufo + MTP (`sessions: 4`) | Isolated high-complexity reasoning, tricky bug-finding on bounded code snippets, parallel small/medium bursts | Fast decode: measured 83.8–91.4 tok/s single-stream and 119.5–123.3 aggregate tok/s across 2 concurrent slots (90.4% prefix-cache hit). Caught 7/8 real subtle bugs on an isolated async-retry snippet. **Always thinks** (cannot disable): on `/v1/chat/completions` Gufo accepts `low`/`high`/`max` (mapping `"none"` to `"low"`); on MCP `ask` (`INFER-782`), valid values are `none`/`low`/`medium`/`high` (`"max"` is rejected). Always set `max_tokens >= 4096` (6,000–8,192 for diff analysis) even at `reasoning_effort: "low"` or thinking exhausts the budget before emitting `content`. **Not a substitute for L1 PR review:** diff-only runs miss cross-file invariants and can hallucinate control-flow issues on partial hunks. |

### Images

MCP `ask`, `ask_batch` and `submit_batch` take text only. For an image task (`INFER-814`):

- **Model:** pick one that `list_models` marks as accepting images. Text-only siblings such as
  `muse-glimmer-1.5-30b-thinkingless-loom` are not marked.
- **Route:** `POST /v1/chat/completions` with an `image_url` part (a base64 `data:image/png;base64,…`
  URL works), or a harness that sends images the same way. An ask-only key cannot use this route. `pi --provider inference-gille --model
  qwen38-27b` was used for this on 2026-12-31; that model is retired (INFER-773). Each image part reserves 4,096 tokens before admission.
- **Time:** not measured properly. In that run (`qwen38-27b`, 1600×350 PNG, about 100 words of JSON per
  answer, two requests at a time) five of six cards answered; the sixth gave nothing within 150 s, and
  nothing within 110 s when sent alone. The cause is unknown, so set a longer client limit.
- **Review:** check each answer against the image. One of the five contradicted its picture.

### Concurrency & TPM budget discipline

- **Share one house model** across concurrent projects when possible so parallel callers hit the
  same warm weights and prefix cache instead of thrashing GPU residency.
- **Parallelism matches engine slots and key TPM (`GRIM-284`, `INFER-784`):**
  - On high-TPM owner keys (e.g. 1M TPM; `INFER-784`, live since 2026-12-31, also discounts
    backend-confirmed prefix-cached prompt tokens from owner 60s TPM accounting), **2–3 concurrent
    `vibe --thinking off` worktrees on warm `qwen4-35b-a3b-loom` (`sessions: 4`)** run cleanly
    with zero 429s and 95%–97% prefix-cache hit.
  - On `muse-glimmer-1.5-30b-thinkingless` (`np: 1`), run **1 heavy `vibe` track at a time** (a
    second call queues FIFO cleanly but does not add parallel decode throughput).
  - On constrained keys (e.g. 60,000 TPM without cache discount), keep `vibe` to 1 active session
    and 1–3 small/medium files, and use `scripts/vibe-dogfood.ts` (`INFER-781`, bounded automatic
    retry-with-`--resume` on transient `503`/`429`). A single turn above the key's TPM limit does not
    recover by waiting or retrying: split the work instead.
  - Parallel bursts of small direct calls (e.g. 2–4 requests of ~1,000–2,000 tokens each) run
    cleanly within key concurrency limits (`max_parallel`) and scale aggregate throughput.
- **A model swap can outlast the MCP client (`INFER-801`):** an MCP client may give up on `ask` after
  60 s, for example a Claude cloud session, and the answer is then lost although the M5 may still
  produce it. Call `model_status` first. If the model is not resident, or the answer will be long, use
  `submit_batch` (one task is fine; needs an owner minted key or OAuth grant, and jobs run one at a
  time across the gateway) and fetch it with `job_result`. After a timeout, do not repeat the `ask`
  until `caller_key_in_flight` and `caller_key_queued` in `model_status` are both 0. Other sessions on
  the same key count too, and a shared static key always shows 0. A gateway that lists `wait_seconds`
  on `ask` returns `answer_pending` with a `job_id` instead (after 45 s for OAuth connectors): fetch
  the answer with `job_result` and do not send the `ask` again.
- **Many inputs, one or more models (`INFER-807`):** use `submit_batch` with
  `template: {models, inputs, prompt?, …}` so that shared text and inputs are written once, and check
  `job_slots_free` in `list_jobs` first. Needs a gateway that advertises `template` in `tools/list`.
- **Per-model gateway concurrency (`INFER-792` Alternative B):** the gateway supports per-model
  slot caps (`HOMESERVER_MODEL_MAX_INFLIGHT`, `HOMESERVER_DEFAULT_MODEL_MAX_INFLIGHT`) beneath
  `HOMESERVER_MAX_INFLIGHT`. When enabled on the M5 host (a separate owner-attended `.env` change
  under ADR-010, distinct from merging gateway support), `qwen4-35b-a3b-loom` and
  `nemochonk-nano-95b-a7b-gufo` (and `muse-glimmer-1.5-30b-thinkingless-loom=4` as a 4-slot
  candidate once rolled out) accept up to 4 parallel gateway slots (bounded by key
  `max_parallel` and TPM limits), while `np: 1` models stay serialized at 1 slot with
  owner-preemption and queue control. Check live gateway config/occupancy before assuming 4-slot
  parallelism is already active on M5.

### Autonomous code-factory orchestration (3-layer effort & context discipline)

When running multi-PR autonomous waves from an L1 Conductor (e.g. Antigravity, Claude Code, or
Codex), split effort and context across three layers so frontier quota is spent where it matters:

1. **L1 Coordinator — Medium effort:** Orchestration turns (reading tickets, locating exact line
   numbers, writing tight M5 briefs, rebasing, watching CI, merging, updating Plane/Munin) gain
   little from High/Extra thinking. Medium keeps turn latency and per-turn context replay low.
2. **Independent Adversarial PR Reviewer (isolated read-only subagent) — High / Pro effort:**
   Spawn a fresh, short-context read-only reviewer per PR/diff. Because it starts with an empty
   history (the diff plus read-only access to the repository), High effort is cheap per PR while catching real
   P0/P1 edge cases (CI contract regressions, signal traps, flag injection, regex corner cases)
   that local models routinely miss.
3. **L3 Local Workers (M5) — Thinking off / low:** Execute bounded implementation and test loops
   locally via `vibe --thinking off` (Loom) or Glimmer 1.5 in isolated git worktrees.
4. **Keep coordinator context short automatically:** Instead of one 10-hour thread whose history
   re-sends on every tool call, either (a) use the harness's workflow tool if it has one (for example
   `run_workflow` with `phase()` + `parallel()`), so each ticket worker and each reviewer runs in an ephemeral isolated context returning only a
   compact structured summary, or (b) run **short, fresh wave sessions** (3–6 PRs per session)
   persisting state to Git, Plane, and Munin Memory between waves.

---

## 3. L1 specification & worktree hygiene

Before invoking a local harness, L1 writes a self-contained brief that prevents thrashing:

1. **One PR = one scoped change.** Split large refactors into stages (e.g. one extraction per PR
   with `cycle_count: 0`).
2. **Name exact target files and line ranges.** Telling the harness which files and line ranges to
   edit eliminates 5–10 exploratory `rg`/`sed` turns and keeps context well below TPM limits.
3. **Forbid git mutations inside the harness.** Explicitly state: `Do NOT run git commit or git push.`
   L1 inspects the diff, runs validation, performs review, and owns commits and PRs.
4. **Include exact validation commands** in the prompt:
   - `npm run typecheck`
   - targeted Vitest suites (`npx vitest run tests/<affected>.test.ts`)
   - `npx vitest run tests/public-host-identifiers.test.ts`
   - `git diff --check`
5. **Run in an isolated git worktree and clean up afterward.**
   ```bash
   npx tsx scripts/vibe-dogfood.ts \
     --branch feat/<ticket>-<slug> \
     --worktree /path/to/worktrees/<slug> \
     --gateway-url "$M5_GATEWAY_URL" \
     --model auto \
     --stream-progress \
     --prompt-file /path/to/prompt.md
   ```
   Add `--thinking off` when the run uses `qwen4-35b-a3b-loom`; the wrapper does not set it by itself.
   `scripts/vibe-dogfood.ts` automatically unlinks its `node_modules` symlink in `finally`. Before
   removing a worktree (or after a `SIGKILL` / manual symlink), defensively confirm no symlink
   remains (`rm -f <worktree>/node_modules && git worktree remove <worktree>`) and never commit a
   symlinked `node_modules` entry.
6. **Respect gateway self-modification and host-security boundaries.** Per `AGENTS.md`, while the
   M5 gateway is being edited in place, restarted, or deployed, keep that work on L1 and say so
   rather than delegating into the component being modified. Only isolated workstation worktree
   edits running against an unmodified live gateway may use M5 inference. Never run
   `deploy-gateway.sh` from a harness or sandbox, and every M5 host change requires an `INFER`
   ticket first per [`docs/adr-010-m5-host-security-ownership.md`](./adr-010-m5-host-security-ownership.md).

---

## 4. Mandatory L1 review checklist

Local-model output is **untrusted input**, even when targeted unit tests pass. Every delegated PR
must pass an independent read-only L1 adversarial review before merge, explicitly checking the
recurring local-model failure modes observed in dogfooding:

1. **Low-level ABI, protocol, and magic constants hidden by mocks.** Verify real wire schemas
   (e.g. `/models` `key`/`loaded` vs `/v1/models` `data`, NDJSON event shapes, exit codes, signal
   handling, UTF-8 chunk boundaries, filesystem `mtime` granularity, `lstatSync` vs `existsSync`).
2. **Security, privacy, and trust-boundary regressions.** Check:
   - zero credentials in argv, logs, stderr progress streams, or `--dry-run` paths;
   - `--dry-run` stays strictly offline and credential-free (no Keychain or network I/O);
   - URL validation (`http:`/`https:`, `/v1` normalization, query/fragment stripping);
   - flag-injection guards on CLI arguments passed to `git` (e.g. leading `-` on `--branch`);
   - guest vs owner isolation (reasoning never leaks to guests or logs; `content_capture: "none"`
     preserved on error paths);
   - public repository hygiene (`tests/public-host-identifiers.test.ts` passes; use
     `inference.example.com` or `.invalid`, never private domains or CGNAT IPs).
3. **Cross-file invariants and contract/doc parity.** Check invariants outside the edited hunk:
   - error paths do not accidentally mint `execution_feedback` handles or bill failed calls;
   - checked-in configs (e.g. `docs/m5-routing.json`) match generator rules
     (`src/homeserver/routing-table-generator.ts`);
   - `src/homeserver/README.md`, `docs/gateway-api-contract.md`, and `src/homeserver/portal.html`
     stay synchronized whenever served models, endpoints, MCP parameters, or billing dimensions
     change;
   - regexes and parsers handle CRLF, unclosed fences/tags, and ambiguous inputs fail-closed.

---

## 5. Measurement loop (net savings, not gross local tokens)

Gross local token volume is an activity metric, **not** proof of avoided cloud spend. A delegated
run that requires extensive L1 rework can cost more frontier tokens than doing the work directly on
L1.

Track net efficiency after dogfooding waves using the operator measurement loop (`TOKEN-317`,
`INFER-774`):

```bash
tokenatlas refresh && tokenatlas hybrid
```

Record and distinguish:
- **Gross local tokens & prefix-cache hit %** (from `vibe-dogfood.ts` session summary / `/ops/summary`);
- **L1 rework & review cost** (whether the local run completed cleanly or hit a turn/time/TPM cap
  and needed L1 completion);
- **Verification outcome** (bugs caught in L1 review vs CI pass rate).

Keep raw dogfooding observations, shadow telemetry, and production capability verdicts clearly
separated per [`docs/observability.md`](./observability.md) and
[`docs/delegation-cost-accounting.md`](./delegation-cost-accounting.md).

---

## Operator skill sync follow-up

Once updates to this playbook are merged to `main`, sync any local operator delegation skill
(such as `~/.agents/skills/m5-delegate/SKILL.md` outside this repository) so interactive L1
sessions inherit the same model defaults, thinking controls, and review checklist.
