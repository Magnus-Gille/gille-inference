# Loom 0.3.0 and llama.cpp on Strix Halo

Three models on one machine: Ryzen AI Max+ 395 (gfx1151), 128 GB, Linux. Measured 2026-12-26 and 2026-12-27. The speed runs had the machine to themselves.

## Read this first

These runs compare two complete setups, not two engines.

- **llama.cpp ran without speculative decoding. Loom ran with it.** This favours Loom. The first Qwen 4 table also shows Loom without drafting. Loom Fun's [page for the Qwen 4 package](https://huggingface.co/loom-fun/Qwen4-35B-A3B-UD-Q4_K_XL-loom) compares both engines with drafting on.
- llama.cpp used its Vulkan backend.
- **The weights differ**, except in the first Qwen 4 table.
- **The number of parallel slots differs.** Loom had four. llama.cpp had two for Qwen 4 and one for the others, so extra requests waited in a queue.
- Few repetitions: medians of 3, but 2 for llama.cpp on NemoChonk and Glimmer. One machine. The power limit was not recorded.
- Speed is measured by the client at temperature 0: tokens after the first, divided by the time from the first to the last chunk. This can favour Loom by about 3 %, because its first chunk may hold several tokens.
- Prompts are about 100, 4,000 and 16,000 tokens. No prompt was served from a cache, except in the rows about a second question.

## Qwen 4 35B A3B, same weights

Q4_K_M in both engines, one request at a time. Loom package `loom-fun/Qwen-Qwen4-35B-A3B-loom` at `b3db17de`, llama.cpp `74e7f446`.

| | llama.cpp | Loom, MTP drafting | Loom, no drafting |
|---|---|---|---|
| Decode, tok/s, 100 / 4K / 16K | 49.1 / 47.9 / 46.2 | 88.7 / 79.9 / 71.8 | 69.1 / 64.2 / 61.7 |
| First token, s, 100 / 4K / 16K | 0.49 / 3.86 / 15.86 | 0.12 / 1.28 / 5.62 | 0.11 / 1.26 / 5.54 |
| Peak GPU memory | 26.3 GiB | 45.6 GiB | 41.0 GiB |

The context limit was 262,144 tokens for llama.cpp and 131,072 for Loom.

## Qwen 4 35B A3B, newer Loom package

Loom: UD-Q4_K_XL, `loom-fun/Qwen4-35B-A3B-UD-Q4_K_XL-loom` at `da364845`, unpatched. llama.cpp: Q4_K_M, `74e7f446`.

| | Loom | llama.cpp |
|---|---|---|
| Decode, tok/s, 100 / 4K / 16K | 69.0 / 74.4 / 81.9 | 49.7 / 48.5 / 46.4 |
| First token, s, 100 / 4K / 16K | 0.13 / 1.20 / 4.19 | 0.50 / 3.90 / 16.01 |
| 2 / 4 parallel requests, total tok/s | 112 / 166 | 58 / 59 |
| First token of a second question on a 20K history | 0.08 s | 0.25 s |
| Peak GPU memory | 59.7 GiB | 27.4 GiB |
| Tool call cases | 14 of 15 | 13 of 15 |
| `tool_choice: "required"` | 0 of 2 | 0 of 2 |

- **Quality:** both setups passed all 108 tasks of a private agent test with the same sampling, Loom in 31.7 minutes and llama.cpp in 55. Every task passed on both, so the test rules out a large difference but not a small one.
- **Stability:** 65 minutes of mixed text requests (49 requests, 396,000 tokens) gave no errors or restarts. GPU memory grew 0.4 GiB after the first 15 minutes. No images, tools or long prompts were included.

## NemoChonk Nano 95B A7B

Loom: UD-Q4_K_XL, `loom-fun/NemoChonk-Nano-95B-A7B-Preview-loom` at `511734af`. llama.cpp: MXFP4, `87a9305f`.

| | Loom | llama.cpp |
|---|---|---|
| Decode, tok/s, 100 / 4K / 16K | 78.3 / 71.5 / 70.4 | 20.4 / 20.1 / 19.8 |
| First token, s, 100 / 4K / 16K | 0.18 / 1.67 / 6.54 | 0.84 / 10.6 / 42.4 |
| 2 parallel requests, total tok/s | 104 | 19 |
| First token of a second question on a 20K history | 6.1 s | 0.5 s |
| Peak GPU memory | 59.2 GiB | 57.6 GiB |
| `tool_choice: "required"` | 0 of 2 | 2 of 2 |

**What did not work**

- **Forced tool calls:** Loom answered with text.
- **Prompt cache:** Loom reused 5,632 of about 20,400 tokens. In a long chat the first token therefore takes longer than with llama.cpp. We calculate that Loom still finishes first when the answer is longer than about 155 tokens.
- **Parallel requests:** 8 of 18 answers lacked the code they were asked to include. All eight stopped at the test's limit of 1,024 tokens, so the limit is a likely cause, but we have not proved it.

## Muse Glimmer 1.5 30B

Loom: UD-Q4_K_XL, `loom-fun/Muse-Glimmer-1.5-30B-UD-Q4_K_XL-loom` at `f9c2605d`, preset `chat-64k` with the context raised to 131,072. llama.cpp: INT4, `055a5ff6`, without the image projector.

| | Loom | llama.cpp |
|---|---|---|
| Decode, tok/s, 4K / 16K | 25.0 / 23.4 | 14.2 / 14.0 |
| First token, s, 4K / 16K | 6.4 / 29.6 | 10.4 / 48.4 |
| 2 parallel requests, total tok/s | 36 | 13 |
| First token of a second question on a 20K history | 38.4 s | 1.7 s |
| Peak GPU memory | 23.3 GiB | 18.6 GiB |
| `tool_choice: "required"` | 0 of 2 | 2 of 2 |

In an earlier run with DFlash drafting, llama.cpp reached 15.6 and 13.7 tok/s at 4K and 16K, so drafting would not have changed this comparison much.

**What did not work**

- **Forced tool calls:** Loom answered with text.
- **Prompt cache:** Loom reused 512 of about 20,500 tokens. We calculate that Loom finishes first only when the answer is longer than about 1,280 tokens.
- **Images:** the Loom package does not support them.
- **100-token prompts:** no result for either engine, because the model's chat template alone is longer than that.

These packages change often. Measure again before you rely on these numbers.
