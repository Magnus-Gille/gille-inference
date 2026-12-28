# Nimble on AMD Loom (INFER-749)

A Loom package for `bespokelabs/Bespoke-Nimble-9B` on Strix Halo (gfx1151), and the adapter
`scripts/systemone-nimble-loom.py` that keeps the customer contract. It is not live.

Measured on the M5 on 28 December 2026 with `scripts/nimble-bench.py` (INFER-731), one request at a
time, seconds per call:

| Tokens | Questions | PyTorch | llama.cpp | Loom |
|---|---|---|---|---|
| 500 | 1 | 0.51 | 0.41 | 0.29 |
| 1,900 | 4 | 8.2 | 1.6 | 1.2 |
| 7,500 | 16 | 188 | 24.6 | 4.7 |

Loom chose the same answer as PyTorch on all 210 questions of `benchmarks/decision-sv`. The median
difference in probability was 0.0012 and the largest 0.152. GPU memory was 10.5 GiB at most.

## Why a package of our own

Loom has a service for decision models (`POST /v1/systemone`) and a published package for Clef-flash,
which has the same Qwen3.5 9B backbone. No package for Nimble was found. Three things differ:

- **Answers.** Clef has a separate answer head. Nimble compares the ordinary output logits of the
  option letters at the last token of each question.
- **Shared text.** All questions of a request begin with the same text. This package reads it once and
  continues every question from the saved state. The Clef package has no such reuse.
- **Prompts.** The adapter makes the token IDs with the checkpoint's own pinned helpers. The package
  takes token IDs only, so no second tokenizer or template has to agree with the reference.

## Files

| File | Contents |
|---|---|
| `kernels.loom` | GPU kernels of our own: continuing from saved state, the merged tensors of our GGUF, the answers |
| `control.loom` | CPU side: checks a request, divides it into epochs, collects the probabilities |
| `SHA256SUMS` | The files that the script must produce |
| `build-package.py` | Joins these with the pinned Clef kernels, writes the attention kernel, the command programs and the model card |

## How a request is read

A request is read in epochs of at most 2,048 tokens. The shared text goes first, in as many epochs as
it needs. The questions' own endings are packed behind its last part, and each one starts from the
state after the shared text: the recurrent state, the last three inputs of the convolution, and the
keys and values. An ending never sees another ending. Limits: 8,191 shared tokens, 2,048 tokens per
ending, 16 questions, 255 options per question. The adapter sends a question with a longer ending alone.

Loom 0.4.0 changes the package format. The kernels and the control program do not depend on the model
card, which is written in one function, `card()`.

## Build

```bash
# Needs no GPU. The script refuses another clef_gpu.loom than the pinned one.
curl -fL -o clef_gpu.loom https://huggingface.co/aegisofpaean/Cloudflare_clef-flash-GGUF-loom/resolve/bf1ecfce91dda5f6bfa67edfeee90e7f1e1cf9c8/program/clef_gpu.loom
python3 experiments/loom-nimble/build-package.py --clef clef_gpu.loom --out <package>
(cd <package> && sha256sum -c) < experiments/loom-nimble/SHA256SUMS
python3 scripts/nimble-convert-gguf.py …   # as in docs/nimble-llamacpp-plan.md
ln <gguf> <package>/parameter/Bespoke-Nimble-9B-Q8_0.gguf

python3 scripts/systemone-nimble-loom.py --model bespoke-nimble-9b --checkpoint <Bespoke-Nimble-9B> \
  --package <package> --loom-serve <hrx-loom 0.3.0>/bin/loom-serve --port <port>
```

The weights are the same Q8_0 file as for llama.cpp (SHA256 `cd71a80a…5068`). Do not use
`ggml-org/Bespoke-Nimble-9B-v3-GGUF`: other weights, and a licence that excludes commercial use.

Loom 0.3.0 keeps no compiled code on disk, so every start compiles the eight sizes again. `/health` answers
only after a first question has been answered.

## Measure on the M5

Needs the owner's typed line and the M5 write lock. `scripts/nimble-bench.py` compares this adapter with
the other two on the same requests, see step 3 in `docs/nimble-llamacpp-plan.md`:
`--extra-arm loom='<the start command above, absolute paths> --port {port}'`.

The reviewed Qwen 4 release under `/opt/gille-inference/loom/` pins a `loom-serve` with the bytes tested
here (SHA256 `1db8c4d0…`), and its installer makes the file readable for every account.

## What was checked before that, without a GPU

The scripts for these checks need the weights and a tinygrad checkout and are not in this repository, so
they cannot be repeated from it alone. The repository's own tests cover the adapter only.

- **GPU code.** Every kernel compiles for gfx1151 in the eight sizes, and Loom's compiler accepts the
  command programs. The compiled code ran in tinygrad's emulator of that chip. Convolution, recurrence,
  attention and matrix kernels agreed with NumPy, also when a question continues from saved state.
- **Control program.** 200 random requests through the real `loom-serve`, with a CPU stand-in for the GPU
  library, were divided as an independent Python model says and gave the right token counts.
- **Answers.** The whole model ran in the emulator with the real weights on 12 questions of
  `benchmarks/decision-sv` (4 texts, 3 questions each, answered together). To save time NumPy did the matrix products; the other steps
  were the compiled GPU code. The original in PyTorch (CPU, bf16) chose the same answer every time. Its
  probabilities differed by 0.005 on average and 0.035 at most. The llama.cpp variant differs from the
  original by 0.005 and 0.027 on the same questions.
- **Weights.** All 379 tensors that the program asks for are in the GGUF, and it uses every tensor.

Not checked anywhere: how it behaves under long continuous use, or when the GPU hangs.

## Sources and licences

- Clef-flash package, `aegisofpaean/Cloudflare_clef-flash-GGUF-loom`, Apache-2.0: the backbone kernels,
  taken from a pinned file that is not copied into this repository.
- `loom-fun/unsloth-Qwen3.5-9B-loom`, MIT: the model for the attention kernel.
- `bespokelabs/Bespoke-Nimble-9B` and `Qwen/Qwen3.5-9B`, Apache-2.0: the weights.
