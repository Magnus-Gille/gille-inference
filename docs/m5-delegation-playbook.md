# M5 Delegation Playbook

**Status:** operational playbook (dogfooding-validated; evidence-bounded)

**Last updated:** 2026-12-30

## Purpose

This playbook codifies the practical workflow for delegating bounded engineering work from an L1
Conductor (Claude Code, Codex, or Antigravity) to local models served behind the M5 gateway. It
complements the authority and lifecycle rules in
[`docs/task-delegation-contract.md`](./task-delegation-contract.md) and the hybrid steady-state
decision in [`docs/adr-005-hybrid-steady-state.md`](./adr-005-hybrid-steady-state.md).

All observations below are labeled honestly as **dogfooding measurements** from bounded runs on
2026-12-30, not general guarantees across future weights, runtimes, or hardware.

---

## 1. Choose the right delegation surface

| Work shape | Surface | Notes |
|---|---|---|
| Bounded multi-file edit + test loop (1–3 small/medium files, clear spec & unit tests) | `scripts/vibe-dogfood.ts` (`vibe --trust --agent auto-approve`) | Runs on the **operator workstation (or isolated code sandbox) only — never on the M5 host** (`AGENTS.md` / [`docs/adr-010-m5-host-security-ownership.md`](./adr-010-m5-host-security-ownership.md)). Isolates changes in a dedicated git worktree, links/unlinks `node_modules`, supports `--model auto` and `--stream-progress`, and leaves commits/PRs to L1. |
| Single-shot classify, extract, distill, summarize, or isolated function drafting | MCP `ask` (`m5 --profile <name> ask`) or `POST /v1/chat/completions` | Fastest path with lowest prompt overhead. Pass explicit `reasoning_effort` (`INFER-782`) and bounded `max_tokens`. |
| Long unattended batch (10–100 independent items) | MCP `submit_batch` / `job_status` / `job_result` | Runs asynchronously FIFO inside the gateway with bounded retries and proper `job_cancel` abort (`INFER-779`). |
| Architecture, ambiguous requirements, cross-file PR review, gateway restarts/deploys | **Keep on L1** | Frontier judgment remains authoritative; never delegate final PR approval or live host/gateway mutations. |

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
and the staged `muse-glimmer-1.5-30b-thinkingless-loom` are not auto-selected; invoke the latter
explicitly via `--model muse-glimmer-1.5-30b-thinkingless-loom` for smoke testing until qualified).

### Observed model roles (2026-12-30 dogfooding runs)

Model availability is always conditional on live `GET /v1/models` readback. Under `INFER-760`,
`qwen4-35b-a3b-loom` is routed for `classify` and `extract` (non-thinking); `muse-glimmer-1.5-30b-thinkingless`
and `nemochonk-nano-95b-a7b-gufo` are explicit caller choices, not enforced `/delegate` routes.

| Model | Engine & slots | Best suited for | Required settings & observed caveats |
|---|---|---|---|
| `qwen4-35b-a3b-loom` | AMD Loom (`sessions: 4`) | Fast `classify`, `extract`, `RESEARCH_DISTILL_MODEL` (`INFER-760`), single-file helper generation & refactors | **Thinking is ON by default.** Pass `reasoning_effort: "none"` on MCP `ask` (`INFER-782`) or `POST /v1/chat/completions` (`chat_template_kwargs.enable_thinking=false` is also accepted on raw `/v1/chat/completions` only) — measured ~125 tok/s (999 completion tokens in 8 s) and <1 s on 2-token `classify`. Without it, direct `vibe` is ~3× more verbose (848 vs 285 tok/step with direct `vibe --thinking off`, which is not yet exposed in `scripts/vibe-dogfood.ts`), and tight `max_tokens` can exhaust output inside reasoning (guarded on MCP `ask` by `INFER-782` via `isError: true` + `m5_code: "empty_completion_output"`, `retryable: false`, whereas raw `/v1/chat/completions` still returns empty `content`). Default `vibe-dogfood.ts` budget: `60` turns. Give exact line numbers to prevent excessive tiny reads/greps. |
| `muse-glimmer-1.5-30b-thinkingless` | llama.cpp + DFlash draft6 (`np: 1`, 16 GiB RAM cache) | Bounded multi-file TypeScript edits & test loops inside `vibe` | Produces clean, idiomatic code in `vibe` (measured 92.9% cache hit, 26–29 tok/s decode, 35–41% DFlash acceptance). Under `np: 1`, concurrent calls serialize cleanly FIFO and reuse prefix cache (97.2% hit on queued call B; 5.7× faster prefill: 389 ms vs 2,219 ms). **Caveat (`INFER-783`):** "Thinkingless" is a reduced-thinking checkpoint (not zero-thinking); llama.cpp ignores `reasoning_effort: "none"` / `enable_thinking: false` and rejects `chat_template_kwargs: { reasoning_effort: "none" }` (surfaced as HTTP 502 by the gateway). Pass top-level `reasoning_effort: "low"` (or MCP `output_profile: "complete-within-budget"`, which defaults to `reasoning_effort: "low"` on `gpt-oss`, `muse-glimmer-1.5`, and `nemochonk-nano`): measured 4.8× faster latency (64.1 s → 13.4 s) and 5.2× fewer completion tokens (1,579 → 304) on a 3-bug code prompt at `max_tokens: 2048`. Default `vibe-dogfood.ts` budget: `45` turns. |
| `muse-glimmer-1.5-30b-thinkingless-loom` *(staged / Stage 1 canary only — `canary-20261231t161810z`, NOT yet live or `vibe`-dogfooded)* | AMD Loom (`sessions: 4`, `ctx: 131072`, `draft_depth: 7`, `memory_gib: 44`, text-only) | Staged Loom sibling of `muse-glimmer-1.5-30b-thinkingless` (`INFER-791`; pending rollout and `vibe` smoke test) | **Stage 1 canary measurements (`INFER-789`):** 4 s load, 22.8 GiB peak GTT, 55.6–57.9 tok/s code decode, 49.4 tok/s N=4 aggregate, 20,480/20,784 prefix-cached tokens (TTFT 36.44 s → 0.987 s), 9/9 agentic `tool_choice: "auto"`. **Caveats:** text-only (`image: false` — keep `muse-glimmer-1.5-30b-thinkingless` for images); `response_format`, `stop`, and `tool_choice: "required"`/named return HTTP 400 (`loom-request-guard.ts`) until `INFER-790` Part 2 lands; reduced-thinking checkpoint (pass `reasoning_effort: "low"` or MCP `output_profile: "complete-within-budget"`); default `vibe-dogfood.ts` budget: `45` turns; not routed for `INFER-760` `classify`/`extract` (`qwen4-35b-a3b-loom` remains the sole Loom route). |
| `nemochonk-nano-95b-a7b-gufo` | Gufo + MTP (`sessions: 4`) | Isolated high-complexity reasoning, tricky bug-finding on bounded code snippets, parallel small/medium bursts | Fast decode: measured 83.8–91.4 tok/s single-stream and 119.5–123.3 aggregate tok/s across 2 concurrent slots (90.4% prefix-cache hit). Caught 7/8 real subtle bugs on an isolated async-retry snippet. **Always thinks** (cannot disable): on `/v1/chat/completions` Gufo accepts `low`/`high`/`max` (mapping `"none"` to `"low"`); on MCP `ask` (`INFER-782`), valid values are `none`/`low`/`medium`/`high` (`"max"` is rejected). Always set `max_tokens >= 4096` (6,000–8,192 for diff analysis) even at `reasoning_effort: "low"` or thinking exhausts the budget before emitting `content`. **Not a substitute for L1 PR review:** diff-only runs miss cross-file invariants and can hallucinate control-flow issues on partial hunks. |

### Concurrency & TPM budget discipline

- **Share one house model** across concurrent projects when possible so parallel callers hit the
  same warm weights and prefix cache instead of thrashing GPU residency.
- **Watch the per-key TPM ceiling (`GRIM-284`):** gateway TPM accounting counts the full estimated
  request (`prompt_tokens + max_tokens`), including prefix-cached tokens. On a 60,000-TPM key:
  - Do **not** launch two heavy multi-file `vibe` sessions concurrently (they collide with HTTP 429,
    and `vibe` aborts without retrying).
  - Keep `vibe` file scope tight (1–3 small/medium files); reading several large files in one
    session can push a single turn above 60,000 estimated tokens, at which point even waiting does
    not recover the session.
  - Parallel bursts of small direct calls (e.g. 2–4 requests of ~1,000–2,000 tokens each) run
    cleanly within key concurrency limits (`max_parallel`) and scale aggregate throughput.
- **Per-model gateway concurrency (`INFER-792` Alternative B):** the gateway supports per-model
  slot caps (`HOMESERVER_MODEL_MAX_INFLIGHT`, `HOMESERVER_DEFAULT_MODEL_MAX_INFLIGHT`) beneath
  `HOMESERVER_MAX_INFLIGHT`. When enabled on the M5 host (a separate owner-attended `.env` change
  under ADR-010, distinct from merging gateway support), `qwen4-35b-a3b-loom` and
  `nemochonk-nano-95b-a7b-gufo` (and `muse-glimmer-1.5-30b-thinkingless-loom=4` as a 4-slot
  candidate once rolled out) accept up to 4 parallel gateway slots (bounded by key
  `max_parallel` and TPM limits), while `np: 1` models stay serialized at 1 slot with
  owner-preemption and queue control. Check live gateway config/occupancy before assuming 4-slot
  parallelism is already active on M5.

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
