# Plan: Nimble on llama.cpp or Loom

Status 2026-12-28: measured on the M5. Both new engines meet the limits in step 4, and Loom was fastest in
every case, so the switch goes to Loom. Nothing is switched in production yet. Ticket: INFER-731.

## Result (2026-12-28)

One owner-approved window with `scripts/nimble-bench.py` at `cb30582e`, llama.cpp `7b923e60` and hrx-loom 0.3.0. One
request at a time, median seconds per call. A star marks a case with one call only.

| Tokens per question | Questions | PyTorch (live) | llama.cpp | Loom |
|---|---|---|---|---|
| 460 | 1 | 0.51 | 0.41 | 0.29 |
| 480 | 3 | 1.52 | 0.53 | 0.31 |
| 490 | 4 | 2.03 | 0.52 | 0.43 |
| 690 | 8 | 5.50 | 1.32 | 0.58 |
| 1,290 | 16 | 22.0* | 4.70 | 0.90 |
| 1,930 | 1 | 2.14 | 1.54 | 1.14 |
| 1,900 | 4 | 8.19 | 1.63 | 1.16 |
| 1,930 | 16 | 34.2* | 6.79 | 1.30 |
| 7,580 | 1 | 9.34 | 6.04 | 4.39 |
| 7,600 | 4 | 38.1* | 6.20 | 4.47 |
| 7,490 | 16 | 188* | 24.6* | 4.69 |

- Same top answer as PyTorch on 210 of 210 questions for both. Median difference in probability 0.0016 (llama.cpp)
  and 0.0012 (Loom), largest 0.095 and 0.152. Each engine had 186 of 210 right by an answer key that no human
  has checked yet.
- Peak GPU memory 22.0, 10.8 and 10.5 GiB. Load time 15.2, 6.0 and 3.8 s; the disk cache helped the last two.
- PyTorch ran without its optional fast kernels (`causal_conv1d`, `flash-linear-attention`), so these are numbers
  for the live setup, not for the best PyTorch can do. Parallel calls were not measured.

## Why

The live adapter runs Nimble in PyTorch, one question at a time without a cache, so it reads the
state again for every question. Three questions took 1.3-1.4 s warm in a small smoke test on
2026-10-11, against about 0.4 s for `clef-flash`. llama.cpp reads the shared part once for up to
four questions. The result above shows what that gives on the M5.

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
2. **Convert** on the CPU, before the window, with `scripts/nimble-convert-gguf.py` and an unchanged
   checkout of the llama.cpp commit above. It checks every input and keeps the result only when it has
   SHA256 `cd71a80a8a5edba9d756b32ac298bfa21fdae266cf93c90820e1e8f164685068`. It needs about 7 GB of
   memory, the base weights with their tokenizer files, and 10 GB of disk. The reference file was made in
   the cloud with PyTorch 2.16.0. The script multiplies the LoRA tensors later than the stock converter;
   that gave the same bytes on a small model and was not compared on the full one. Another PyTorch or
   processor can give a few other bytes. The file is then kept as `.unverified`; compare its tensors with
   the reference before anyone uses it. The M5 conversion (PyTorch 2.11.0, SHA256
   `581570422601c2b1d7e4ca215bde8b24c9b6925307f6cf08c616e1999b1ae17a`) was compared like that: only 27 of the 768 numbers
   in the `ssm_a` tensors differ, by at most 1.2e-7 of their value. It is the file that was measured.
3. **Measure** in an owner-approved GPU window (`docs/gpu-window-launcher.md`) with
   `scripts/nimble-bench.py`: old adapter first and then the new one, with the same requests:
   - all 210 questions in `benchmarks/decision-sv`, and the difference in probability per answer
   - 1, 3, 4, 8 and 16 questions with prompts of about 500, 2,000 and 7,500 tokens (more when the
     questions alone are longer), up to 20 warm calls or about 15 s per combination
   - the time to load, the first call after load, and peak memory

   The old adapter looks up its base model in the Hugging Face cache, so set `HF_HOME` for the driver to
   one that holds the pinned revision. Check the driver first, without a window and without a model:

   ```bash
   /usr/bin/env HF_HOME=<cache> /usr/bin/python3 <checkout>/scripts/nimble-bench.py --check \
     --runtime-python <python> --checkpoint <package> --gguf <gguf> --gguf-sha256 <sha256> \
     --llama-server <llama-server> --out <new directory>
   ```

   Then run it in the window: the same command without `--check`, after the launcher's `--`. This
   unloads the listed models and closes the gateway until it is done.

   ```bash
   npm run maintenance:gpu -- --base-url http://<gateway-listener>:8080 --name nimble \
     --ttl-seconds 3600 --memory-max-gib 40 --unload-residents <approved models> \
     --evidence data/maintenance/nimble.json -- <the command above without --check>
   ```
   A third engine can join later: `--extra-arm loom='<launcher> --port {port}'`. With
   `--arms llama.cpp,loom` only those two run, and they fit in the same window. All three need a TTL of 4,800 s, or
   `--arm-seconds 400`.
4. **Decide.** Proposed limits, to be confirmed before the measurement: at least twice as fast for
   three questions, no slower for one; the same top answer in at least 207 of 210 questions, median
   probability difference at most 0.02; no more memory than today; no OOM or GPU fault.
5. **Switch** the roster entry to `deploy/specs/bespoke-nimble-9b-loom.yaml` with the
   [roster procedure](roster-change-runbook.md#nimble-on-loom-and-back-infer-731). The key, grants and prices stay the
   same. It needs the owner's yes.

**Rollback:** the same procedure with `deploy/roster/nimble-pytorch.json`. The PyTorch adapter, its runtime and its weights stay
installed until the new one has run without faults for two weeks.

If four slots are too few for customers who ask more questions per call, measure
`--parallel 8` in step 3 as well. Each slot costs memory for 8,448 tokens of context.
