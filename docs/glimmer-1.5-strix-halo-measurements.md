# Muse Glimmer 1.5 30B on AMD Strix Halo (gfx1151): measurements

- **Ticket:** `INFER-647`. Earlier serving: `INFER-642`.
- **Status:** measured on the M5 and live since 2026-12-25 as `muse-glimmer-1.5-30b` (INT4-Q4_K).
- **Maturity:** these are controlled canary measurements on one box, using the release-canary suite
  (`docs/release-canary-runbook.md`). They are not organic production telemetry. Each figure is the
  median of the suite's speed prompts, single request (`-np 1`).
- **Earlier data:** as of 2026-12-19, nobody had published Glimmer **1.5** numbers for Strix Halo.

## Hardware and software

- **Box:** BosGame M5, AMD Ryzen AI Max+ 395 (Strix Halo), Radeon 8060S iGPU (gfx1151), 128 GB
  LPDDR5X unified memory (~256 GB/s peak).
- **Runtime:** llama.cpp (Vulkan).
  - `87a9305f` for canary 1 (2026-12-20).
  - `055a5ff6` for canary 2 and for serving. This build includes #35153 (the 1.5 projector) and
    `draft-dflash`.
- **Weights:** Meta's official QAD build, `meta-models/Muse-Glimmer-1.5-30B-GGUF` at revision
  `916bf4e6737f6e99751310a7d4c569f21da516aa`.
  - `Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf` (15.7 GB, sha256 `ded20b3b…eb91`)
  - `dflash-Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf` (DFlash-2 drafter, 1.9 GB, sha256 `f60ab6de…61d2`)
  - `mmproj-Muse-Glimmer-1.5-30B-Q8_0.gguf` (sha256 `c4710bf6…eb48`)
- **Baseline:** ggml-org `Muse-Glimmer-1.5-30B-Q8_0.gguf` (29.6 GB), as served under `INFER-642`.

## Results

### Decode and prefill, single request

| Build | Prompt (tokens) | Decode tok/s | Prefill tok/s | TTFT s | Peak memory |
| --- | --- | --- | --- | --- | --- |
| Q8_0 (smoke test, `87a9305f`) | short | ~7.6 | ~120 | – | ~30 GiB weights |
| INT4-Q4_K (canary 2, `055a5ff6`, vision on) | 255 | **14.24** | 252.9 | 1.27 | 50.1 GiB GTT at 128K ctx |
| INT4-Q4_K (canary 2) | 3,409 | **14.08** | 340.8 | 10.24 | |
| INT4-Q4_K (canary 2) | 15,968 | **13.91** | 335.0 | 47.93 | |
| INT4-Q4_K (canary 1, `87a9305f`, 32K ctx, `-ub 2048 -b 8192`) | ~4K / ~16K | 14.0 / 14.0 | ~347 | – | 18.0 GiB |
| INT4 + DFlash-2, n-max 15 (canary 1) | ~4K / ~16K | 15.6 / 13.7 | – | – | 22.9 GiB |
| INT4 + DFlash-2, n-max 8 (canary 1, optional arm) | ~4K | 12.6 | – | – | – |

Canary 2 (`canary-20261222t204206z`) passed 8/8 checks: text 3/3, image 2/2, model identity 17/17
and speed 3/3. The model loaded in 10.0 s.

### What the numbers say

1. **INT4 nearly doubles decode** compared with Q8_0, from ~7.6 to ~14 tok/s, and roughly triples
   prefill, from ~120 to ~340 tok/s.
   - At ~14 tok/s × 15.7 GB ≈ 220 GB/s, decode sits at the box's practical memory-bandwidth ceiling.
   - Q8_0 was already there too (7.6 × 29.6 GB ≈ 225 GB/s). Only fewer bytes per token, or more
     tokens per weight pass, can make it faster.
2. **Decode is flat with context depth** from 256 to 16K tokens (14.2 → 13.9 tok/s). The sliding
   window attention (39 of 52 layers are SWA-2048) keeps the cost per token almost constant.
3. **The DFlash-2 drafter is not worth it here today.**
   - It gave +11 % at ~4K context and nothing, or slightly negative, at ~16K, for about 5 GiB more
     memory.
   - This matches the 1.0 pattern on Strix Halo: draft acceptance falls with depth, and the big
     DFlash gains reported elsewhere come from short contexts and code.
   - We serve without a drafter.
4. **The template reasons at length by default.** A one-word answer cost about 200 completion
   tokens. Clients should pass `reasoning_effort: "low"` for short answers.

## Comparison with published 1.0 numbers on the same chip

Muse Glimmer 1.0 has the same architecture and size, so its numbers are a fair reference.

| Setup | Decode tok/s | Source |
| --- | --- | --- |
| 1.0 Q4_K, no speculation, ROCm / Vulkan | 12.4 / 13.0 | soothill.io (2026-08-11) |
| 1.0 Q4_K + DFlash, Vulkan, 4K ctx | 17.3 | llmkube.com |
| 1.0 Q4_K + DFlash, Vulkan, 8K ctx | 6.96 (slower than without) | soothill.io |
| **1.5 INT4-Q4_K, Vulkan, 256–16K (this page)** | **13.9–14.2** | this repo |

## Method and caveats

- **Measurement:** the release canary runs a transient loopback `llama-server` in an exclusive
  maintenance window on the M5, with nothing else on the GPU. The suite sends fixed speed prompts
  and reads llama.cpp's own timings. Raw data stays on the box under `~/eval-runs/canary/<run>/`.
- **One run each:** these are single runs per arm, without interleaving or temperature logging.
- **Canary 1 test failures:** canary 1's text-check failures came from the harness, not the model.
  The speed-100 prompt came out at 168 tokens, and answers were capped while the model reasoned.
  Both were fixed in PR #692 before canary 2.
- **ROCm:** not measured. These runs are Vulkan only.
- **Concurrency:** `-np` 2/4 not measured. DFlash acceptance is known to collapse under concurrency on
  gfx1151 (llama.cpp #27117).

## Not yet done

The following are still open from the `INFER-647` plan:
- a ROCm arm
- DFlash n-max 1/4 and depth 64K
- a prose versus code split
- the upstream items: depth-adaptive drafting, #29982, a g256 INT4 type, and the hybrid KV test from
  #35154
