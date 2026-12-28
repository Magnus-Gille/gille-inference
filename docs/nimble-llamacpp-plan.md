# Plan: Nimble on llama.cpp

Status 2026-12-28: code and conversion are prepared and checked in the cloud. Nothing has been
installed, loaded or measured on the M5. Ticket: INFER-731.

## Why

The live adapter runs Nimble in PyTorch, one question at a time without a cache, so it reads the
state again for every question. Three questions took 1.3-1.4 s warm in a small smoke test on
2026-10-11, against about 0.4 s for `clef-flash`. llama.cpp reads the shared part once for up to
four questions. **How much faster that is on the M5 is not measured.**

It does not remove the model swap: Nimble still takes the GPU slot from the chat model.

## Weights and licence

| Part | Identity | Licence |
|---|---|---|
| Adapter | `bespokelabs/Bespoke-Nimble-9B` at `bd792f44ec8e265be861bfcdf4e05967ffe0e858`, `adapter_model.safetensors` SHA256 `29ef39b072dee97287947455337879c1e916705c2f727287922a2d81f5e2f20a` | Apache-2.0 |
| Base | `Qwen/Qwen3.5-9B` at `c202236235762e1c871ad0ccb60c8ee5ba337b9a` | Apache-2.0 |
| Runtime | llama.cpp v1.2.0, `7b923e60af99239b876f33c192b736623ab573cf` | MIT |

Do not use `ggml-org/Bespoke-Nimble-9B-v3-GGUF`. It comes from another adapter (rank 64, ours is 16)
under CC BY-NC 4.0, which does not allow commercial use.

## How it works

`scripts/systemone-nimble-llama.py` replaces only the engine. It starts `llama-server` on a private
UNIX socket and keeps what customers see today:

- `input_token_limit` is enforced before inference. llama-server ignores that field.
- `shared_prefix_tokens` and `billable_input_tokens` are still reported. Without them the customer
  would pay for the state once per question.
- The checkpoint's own pinned helpers prepare each prompt, and a request fails if llama-server
  counted another number of tokens. At start the adapter tests this before it takes traffic.
- The same start checks as today cover the prompt helpers, context limit and temperature. They cannot
  tell two sets of weights apart, so **checking the GGUF hash by hand is mandatory**.
- llama-server is stopped before the adapter exits, so the next model does not load on top of it.

One rare case stays unsupported: a line break or tab followed directly by a combining accent. The
token counts then differ and the request fails with 503.

Two differences in how llama.cpp splits text had to be handled, and the adapter does both:

- The checkpoint's tokenizer composes characters (NFC); llama.cpp does not for this model. Swedish
  text from macOS can hold `a` + ring instead of `å`.
- Conversion takes the base model's text splitting. The checkpoint was trained with the older
  `qwen2` splitting, which differs for Thai and Hindi among others.

## Checked in the cloud

- **Same answers as the reference code**, on a small random model with the real vocabulary, prompt helpers
  and a LoRA adapter: 82 requests (the whole Swedish test set plus emoji, control characters, special
  tokens, 26/27/255 options, 16 questions, JSON state). Token counts and shared prefix were identical;
  the largest probability difference was 0.00004. This proves the conversion path and the prompts, not
  the quality of the full model.
- 600 short random Unicode texts and 12 languages: identical token counts.
- A prompt of exactly 8,192 tokens is answered; 8,193 gives `context_length_exceeded`.
- The full Q8_0 file on a CPU, through the adapter: 188 of 210 right (89.5 %) on the Swedish test set,
  whose key no human has checked. Six areas scored 90-100 %. Checking an application against three
  numeric rules scored 18 of 30, sometimes with high confidence in a wrong answer, so do not use the
  model alone for limits, dates and counts. There is no result for the PyTorch version to compare with.

Not checked: the full PyTorch model against the full GGUF (it needs a GPU), and anything about speed
on the M5.

## Steps on the M5

Each step needs the M5 write lock. Steps 3 and 5 also need the owner's typed line.

1. **Check the installed package.** The adapter file must have the SHA256 above.
2. **Convert** on the CPU, with the converter from the llama.cpp commit above and `--outtype q8_0`.
   Name the package directory `Bespoke-Nimble-9B`, because its name is stored in the file. Needs about
   30 GB of free memory (the merged LoRA tensors alone are 28 GB), 10 GB of disk for the result and the
   base weights (19 GB, already there for today's adapter). The result should have SHA256
   `cd71a80a8a5edba9d756b32ac298bfa21fdae266cf93c90820e1e8f164685068`.
   That reference was made in the cloud with PyTorch 2.16.0 on CPU and a wrapper that computes each LoRA
   product when it is written, to fit in 15 GB. On a small model the wrapper gave the same bytes as the
   unmodified converter; the full model was not compared. If the hash differs, compare the tensors
   before going on.
3. **Measure** in an owner-approved GPU window (`docs/gpu-window-launcher.md`), old adapter first and
   then the new one, with the same requests:
   - 1, 3, 4, 8 and 16 questions with about 200, 2,000 and 7,500 tokens of state, 20 warm calls each
   - the first call after load, and peak memory
   - all 210 questions in `benchmarks/decision-sv`, and the difference in probability per answer
4. **Decide.** Proposed limits, to be confirmed before the measurement: at least twice as fast for
   three questions, no slower for one; the same top answer in at least 207 of 210 questions, median
   probability difference at most 0.02; no more memory than today; no OOM or GPU fault.
5. **Switch** the roster entry to `deploy/specs/bespoke-nimble-9b-llama.yaml` with resolved paths. The
   key, grants and prices stay the same. **Blocked today:** `op roster` accepts chat models only, so
   a live System One change has no approved path yet (`deploy/README.md`).

**Rollback:** put back the previous roster entry. The PyTorch adapter, its runtime and its weights stay
installed until the new one has run without faults for two weeks.

If four slots are too few for customers who ask more questions per call, measure
`--parallel 8` in step 3 as well. Each slot costs memory for 8,448 tokens of context.
