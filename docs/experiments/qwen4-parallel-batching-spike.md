# Qwen4-35B-A3B Parallel GPU Batching (`-np`) & Context Dimensioning Spike

Status: **completed; Arm C (`-np 2 -c 262144`) adopted** (`INFER-645`). The rest of this document
is the pre-run plan, kept as written; "today" and "current" below mean before the 2026-12-22 change
(except `cache_ram_mib`, which was already 16384 per `INFER-648`; all arms used that value).

## Outcome

Run `canary-20261221t215932z` (2026-12-21) measured Arms A, B and C. Arm D did not run (too little
window left) and Arm E was deferred, so four parallel slots remain unmeasured. The table shows the
four short and medium fixtures reported individually at N=2, out of seven.

| N=2, Arm C vs Arm A | Aggregate tok/s | p95 TTFT |
|---|---|---|
| `code-slugify-ts` | 74.6 vs 48.2 (+55%) | 565 vs 11,138 ms |
| `json-config-schema` | 66.2 vs 43.7 (+51%) | 549 vs 2,695 ms |
| `tool-read-file` | 55.4 vs 35.1 (+58%) | 620 vs 1,971 ms |
| `reasoning-arithmetic-exact` | 47.0 vs 36.0 (+31%) | 539 vs 1,369 ms |

- **Single stream:** no regression at N=1 (49.4–50.5 vs 49.1–50.0 tok/s).
- **Memory:** Arm C peaked at 26.4 GiB GTT and 27.2 GiB RSS with at least 63.5 GiB usable, measured
  text-only (no `mmproj`) and with explicit checkpoint and idle-slot flags that the serving spec
  leaves at defaults.
- **Baseline caveat:** Arms A and B ran with an idle copy of the model still resident (~22 GiB GTT),
  and Arm A swapped; Arm C ran without it. The comparison is therefore not fully controlled.
- **Limits:** across the whole suite, N=2 throughput rose only from 19.0 to 21.4 tok/s (about
  +13%). The 1.5x criterion was met on three of the four fixtures shown, not on
  `reasoning-arithmetic-exact` and not suite-wide. Concurrent 16K prompts split decode speed (17.7 vs 44.1 tok/s per
  stream at N=2).
- **Verdict label:** the canary printed `NO-GO` because `code-slugify-ts` and
  `prose-summary-concise` failed their oracles at similar rates in every arm, including the
  baseline. Arm C was adopted on the comparison above.

The serving spec changed in PR #691, and roster change `roster-20261222t150735z` returned GO on
2026-12-22, with the gateway-wide in-flight limit unchanged at 2.

## Why this spike exists

Live agentic workloads (e.g. `mariefred-lidar` in `INFER-640`) run multiple parallel subagents
against `qwen4-35b-a3b`. Today:

- `llama-server` serves every model with `-np 1` (`--parallel 1`).
- The gateway sets `HOMESERVER_MAX_INFLIGHT=2` and `HOMESERVER_OWNER_QUEUE_MAX_MS=5000` (and
  per-key `maxParallel` defaults to `1`), so >2 concurrent callers time out or reject with
  `503 server_busy`.

Continuous batching (`--parallel` / `-np > 1`) was previously measured at **~2x aggregate
throughput** on Strix Halo (`docs/m5-serving-optimization-2026-06-20.md`), but `llama-server`
splits `-c` across `-np` slots (`per_slot_ctx = c / np`). This spike dimensions `-np` and `-c`
specifically for `qwen4-35b-a3b` before any production roster or gateway change.

## Baseline (`deploy/specs/qwen4-35b-a3b.yaml`)

- **Model:** `Qwen4-35B-A3B-Q4_K_M.gguf` (36.0 GB on disk, ~22 GiB resident; 20B lazy n-gram
  table) + `mmproj-Qwen4-35B-A3B-BF16.gguf` (902 MB).
- **Runtime:** `llama.cpp` `74e7f44650e264c311e777cd894e24f9847dc050` (Vulkan, `fa: on`,
  `ctk: q8_0`, `ctv: q8_0`, `ubatch: 512`, `cache_ram_mib: 2048`, no MTP).
- **Current production serving:** `-c 131072 -np 1` (131K/slot). Measured release canary peak:
  **~43 GiB host memory in use**, **~25 GiB peak GTT** (on 128 GiB unified RAM / 100 GiB dynamic
  TTM).

## Test matrix

Run with `scripts/strix-server-benchmark.ts` at concurrency `N = 1, 2, 4` against a transient
isolated `llama-server` unit inside an owner-approved controlled-evaluation envelope:

| Arm | `-np` | `-c` (total) | Context / slot | Expected KV delta vs baseline | Question answered |
|---|---|---|---|---|---|
| **A (baseline)** | `1` | `131072` | 131,072 | `1x` (~43 GiB RSS, ~25 GiB GTT) | Single-slot TTFT, PP, TG baseline |
| **B** | `2` | `131072` | 65,536 | `~1x` (same total KV pool) | Free 2x concurrency? Per-slot speed at N=2 vs N=1 |
| **C** | `2` | `262144` | 131,072 | `~2x` KV pool | Does 2x128K fit safely in RAM/GTT without swap/OOM? |
| **D** | `4` | `131072` | 32,768 | `~1x` (same total KV pool) | 4-slot aggregate gain vs 32K coherence/degeneration |
| **E (optional)** | `4` | `262144` | 65,536 | `~2x` KV pool | Only if Arm C fits with >=20 GiB memory headroom |

### Measurements per arm

1. **Memory & thermal headroom:** peak RSS, peak GTT, swap activity, and any OOM/protected-service
   impact (compare against the 128 GiB host / 100 GiB TTM ceiling and co-resident services).
2. **Throughput & latency (`scripts/strix-server-benchmark.ts`):**
   - Single-request (`N=1`) PP (`tok/s`), TG (`tok/s`), and TTFT (at ~100, 4K, 16K prompt tokens).
   - Concurrent (`N=2`, `N=4`) per-slot TG (`tok/s`), aggregate TG (`tok/s`), and p50/p95 TTFT.
   - Example invocation against the transient loopback server (after capturing provenance with
     `scripts/capture-strix-provenance.ts`):
     ```bash
     npx tsx scripts/strix-server-benchmark.ts \
       --base-url http://127.0.0.1:<port>/v1 \
       --metrics-url http://127.0.0.1:<port>/metrics \
       --model qwen4-35b-a3b \
       --fixtures docs/experiments/qwen4-parallel-batching-fixtures.json \
       --provenance <arm-provenance.json> \
       --out <arm-out-prefix> \
       --concurrency 1,2,4 \
       --repetitions 3
     ```
3. **Agentic coherence at slot context cap (`scripts/release-canary-suite.py`):**
   - Verify 32K-slot arms (Arm D) vs 64K-slot arms (Arms B/E) near the slot ceiling so we do not
     re-introduce the 32K degeneration seen on `qwen3-coder-next-80b`
     (`docs/m5-serving-optimization-2026-06-20.md`):
     ```bash
     python3 scripts/release-canary-suite.py \
       --base-url http://127.0.0.1:<port>/v1 \
       --model qwen4-35b-a3b \
       --only long --long-k 24,48 \
       --out-dir <arm-canary-dir>
     ```

## Decision criteria (GO / HOLD)

- **Minimum viable:** Arm B (`-np 2 -c 131072`, 64K/slot) or Arm C (`-np 2 -c 262144`, 128K/slot)
  achieves >= 1.5x aggregate throughput at `N=2`, single-user TG >= 85% of baseline at `N=1`,
  and >= 20 GiB host memory headroom.
- **Stretch (4-worker OpenCode):** Arm D (`-np 4 -c 131072`, 32K/slot) or Arm E (`-np 4 -c 262144`,
  64K/slot) achieves >= 1.8x aggregate throughput at `N=4`, passes near-ceiling coherence checks,
  and leaves >= 20 GiB host memory headroom.
- **Paired gateway change (only after spike GO):**
  - Update `m5:/etc/llama-swap/config.yaml` (mirror to `deploy/llama-swap-config.yaml`) via
    `INFER-607` / exclusive maintenance window.
  - Raise `HOMESERVER_MAX_INFLIGHT` to match the validated `-np`, raise `HOMESERVER_OWNER_QUEUE_MAX_MS`
    (e.g. `30000`–`60000`) so bursts above `-np` queue instead of failing at 5s, and set the
    agent key's `maxParallel` via `keys limits` (`INFER-641`).
