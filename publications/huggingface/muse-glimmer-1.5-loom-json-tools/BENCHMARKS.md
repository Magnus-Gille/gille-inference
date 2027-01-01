# Measurements

One machine: Ryzen AI Max+ 395 (gfx1151), 128 GB, Linux. Measured 2027-01-01 in two runs that each had the machine to itself: one with ordinary Glimmer 1.5, one with Thinkingless. Only the weight file differed.

## Setup

- **Package:** the stock package at `f9c2605d` with this patch, byte for byte what `apply.py` makes.
- **Ordinary weights:** Unsloth's `Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf`, the file that the install steps fetch. SHA256 `638bff03d01a73b9a6efb869f8044e629f42664e947d1fc41956cdc192d584fa`.
- **Thinkingless weights:** Muse Glimmer 1.5 30B Thinkingless, quantized to Q4_K with the same tensor types. SHA256 `70b64b2e0ddd08511c980a7effb2a62bae18c9915ecf175ec56b39ccc5e9f3bc`. The file is not published, and we have no record of the exact command that made it.
- **Drafter:** Unsloth's `dflash-Muse-Glimmer-1.5-30B-Q4_K_M.gguf`, depth 7.
- **Server:** `loom-serve` 0.3.0 with the commits `b9fb1cf5c`, `470725d68` and `4abd15388`, at most 44 GiB of GPU memory.
- **Settings:** preset `chat-64k` with the context raised to 131,072 tokens, four rows, prompt cache on.
- The tables were compiled in advance and sent straight to `loom-serve`.

## Validity

Both runs gave the same result in every row.

| JSON | Valid | | Forced calls | Valid |
|---|---|---|---|---|
| Any object | 4 of 4 | | Two tools, a fitting question | 4 of 4 |
| Person with an enum and a nullable field | 4 of 4 | | Two tools, no reason to call | 4 of 4 |
| Invoice, 20 fields and a list | 4 of 4 | | A named tool | 4 of 4 |
| Recursive tree | 4 of 4 | | Strict nested arguments | 4 of 4 |
| Union | 4 of 4 | | Several calls | 4 of 4 |
| List of objects | 4 of 4 | | One call only | 4 of 4 |
| Four at the same time | 4 of 4 | | HTML as an argument | 4 of 4 |
| The speed test | 2 of 2 | | 32 tools | 4 of 4 |
| | | | Four at the same time | 4 of 4 |
| | | | Streamed | 2 of 2 |
| | | | The speed test | 2 of 2 |
| **Total, in each run** | **30 of 30** | | **Total, in each run** | **40 of 40** |

In each group of four by format or request, two answers used `reasoning_effort: "low"` and two `"high"`. One of each pair was greedy and one sampled.

Tool use without a constraint was tested too: 18 cases, each twice, including tasks in several steps and a long context. 16 cases passed both times. Two failed both times, as expected. Both runs gave this result:

- **`tool_choice: "required"` without a table.** The package cannot know the rule without one, so the model answered in text. Always use the compiler.
- **`tool_choice: "none"` while tools are listed.** The model called a tool anyway. Leave `tools` out instead; that passed.

## Speed

Medians of two runs at temperature 0, measured by the client: tokens after the first, divided by the time from the first to the last chunk. This can favour a server that drafts slightly, because its first chunk may hold several tokens. No prompt came from the cache, except in the row about a second question.

### Ordinary Glimmer 1.5

| | With the patch |
|---|---|
| Code, tok/s, 3,400 / 16,000 tokens | 51.7 / 59.3 |
| Prose, tok/s, 3,400 / 16,000 tokens | 25.7 / 24.3 |
| 2 / 4 parallel requests, total tok/s | 38.5 / 51.3 |
| First / second question on a history of about 20,500 tokens | 36.6 s / 1.05 s |
| Peak GPU memory | 22.9 GiB |
| JSON, decode, constrained / free | 34.5 / 47.8 tok/s |
| Forced tool call, constrained / free | 58.8 / 60.3 tok/s |

We did not run the package without the patch beside it.

### Thinkingless

| | With the patch | Without it, the day before |
|---|---|---|
| Code, tok/s, 3,400 / 16,000 tokens | 55.6 / 58.1 | 55.6 / 57.9 |
| Prose, tok/s, 3,400 / 16,000 tokens | 23.2 / 22.3 | 23.1 / 22.4 |
| First token, prose, s | 6.0 / 27.9 | 6.0 / 27.9 |
| 2 / 4 parallel requests, total tok/s | 36.3 / 50.2 | 36.7 / 49.4 |
| First token of a second question on a 20,500-token history | 1.1 s | 1.0 s |
| Peak GPU memory | 22.8 GiB | 22.8 GiB |

Same weights, server and settings. These are two separate runs, not pairs, so a small difference in either direction would not show. None of these requests had a constraint.

| With a constraint | Constrained | Free |
|---|---|---|
| JSON, decode | 41.3 tok/s | 44.5 tok/s |
| Forced tool call, whole request | 55.8 tok/s (49.7 and 61.9) | 53.5 tok/s |

### What a constraint costs

JSON was 28 % slower with the ordinary weights and 7 % with Thinkingless. Each figure rests on two answers per mode, and the answers differ in length and content, which matters a lot when a drafter guesses ahead. The true cost is therefore uncertain. Single forced calls differed more from each other than the constrained ones did from the free ones, so they show no clear cost.

## Tests without a GPU

These use the released `loom-serve` 0.3.0 on a CPU, the package's own host, automaton and draft acceptance code, and a made-up model instead of Glimmer. They test the logic, not the GPU kernel that masks the tokens.

| Test | Result |
|---|---|
| 80 constrained requests, without drafting and at depth 7 | 160 of 160 valid |
| The same requests plus 20 free ones: same output with and without drafting | 100 of 100 |
| A model that always tries to write a channel marker in its reasoning | 80 of 80 valid. Without the rule: 0 of 80 |
