# Nemotron 3.5 Decision 8B on AMD Loom (INFER-823)

A Loom package for `nvidia/NVIDIA-Nemotron-3.5-Decision-8B` on Strix Halo (gfx1151), and the adapter
`scripts/systemone-nemotron-loom.py` that answers the same `/v1/systemone` questions as for Nimble.
**It has never run on a real GPU.** Its speed is unknown and it is not live.

## What it does

The model reads a text in both directions. llama.cpp 1.2.0 has only the layout where the text also looks at the
question, so it reads the text again for every question. This package uses the model's other layout,
`state_sees_no_questions`: the text looks only at itself, is read once, and every question is answered from that
one reading. On our Swedish set that layout was no worse (207 right of 210 against 205, see
`docs/decision-model-comparison.md`).

| File | Contents |
|---|---|
| `kernels.loom` | GPU kernels of our own: rotary embedding, saved keys and values, answers |
| `control.loom` | CPU side: checks a request, divides it into epochs, collects the probabilities |
| `build-package.py` | Joins these with the pinned Clef kernels, writes the attention kernel, the command programs and the model card |
| `SHA256SUMS` | The files that the script must produce |

It follows `experiments/loom-nimble`, with these differences:

- Attention without a causal mask, 32 query heads of 128 and 8 key and value heads, YaRN rotary embedding, a
  feed-forward width of 14,336 and another vocabulary. No recurrent layers.
- The whole text must be in one epoch, because every token of it sees all the others. The first epoch therefore
  takes up to 8,192 tokens, in twelve compiled sizes. Questions that do not fit follow in epochs of up to 2,048.
- Saved keys and values take 1.4 GB, the weights 9.0 GB and the largest epoch about 1.2 GB of working memory.

Limits of the package: 8,191 tokens of text, 16 questions, 255 options per question. A question may have 2,048 tokens,
or, when it is sent alone, fill up 8,192 together with the text. The adapter sends a longer one alone. The adapter's own
limit is that of the other decision models: the text, its fixed wrapper and one question at most 8,192 tokens.

## Build

```bash
# Needs no GPU. The script refuses another clef_gpu.loom than the pinned one.
curl -fL -o clef_gpu.loom https://huggingface.co/aegisofpaean/Cloudflare_clef-flash-GGUF-loom/resolve/bf1ecfce91dda5f6bfa67edfeee90e7f1e1cf9c8/program/clef_gpu.loom
python3 experiments/loom-nemotron/build-package.py --clef clef_gpu.loom --out <package>
(cd <package> && sha256sum -c) < experiments/loom-nemotron/SHA256SUMS
ln <gguf> <package>/parameter/NVIDIA-Nemotron-3.5-Decision-8B-Q8_0.gguf

python3 scripts/systemone-nemotron-loom.py --checkpoint <dir> --package <package> \
  --loom-serve <hrx-loom 0.3.0>/bin/loom-serve --port <port>
```

- Weights: the Q8_0 file of `ggml-org/NVIDIA-Nemotron-3.5-Decision-8B-GGUF` at `be8a762f`, unchanged, SHA256
  `610d8cde5ddcd3f9440e69b332f6312fc96ae50e1d1b03da2874979a6b8b99d2`.
- `<dir>` needs only `tokenizer.json`, `decision.json` and `decision_template.jinja` of
  `nvidia/NVIDIA-Nemotron-3.5-Decision-8B-BF16` at `cb83b363`. The adapter checks their hashes.
- Python needs `tokenizers` below 1.0 (tested with 0.23.3). Version 1.0 has another interface.

## What was checked, without a GPU

The scripts for these checks need the weights and a tinygrad checkout and are not in this repository.

- **Prompts.** The adapter's token IDs equal those of the checkpoint's own `decision_utils.py` for the 70 texts of
  `benchmarks/decision-sv` and for 3,000 random requests full of control tokens, line breaks and odd characters.
- **Control program.** 200 random requests through the real `loom-serve` 0.3.0, with a CPU stand-in for the GPU library,
  were divided as an independent Python model says and gave the right token counts.
- **GPU code.** Every kernel compiles for gfx1151 and Loom accepts the command programs, also in the largest size. The
  compiled rotary and attention kernels ran in tinygrad's emulator of that chip and agreed with NumPy, with
  3,031 tokens in one epoch and with 2,048 tokens after 8,191 saved ones. So did the matrix kernels at the new widths, on part
  of their columns.
- **Answers.** The whole model ran in the emulator with the real Q8_0 weights on 24 questions of `benchmarks/decision-sv` (8 texts, two of
  them from the area with numeric rules). To save time NumPy did the matrix products; the other steps were the compiled
  GPU code. The original in PyTorch (CPU, bf16, same layout) chose the same answer every time. The largest probability
  difference per question was 0.0007 on average and 0.0076 at most. For one text, questions answered from saved state in
  later epochs differed from the single epoch by at most 0.00002.

Not checked anywhere: speed, memory on the GPU, long continuous use, and a start with all twelve sizes on a real GPU.

## Measure on the M5

Needs the owner's typed line, the write lock and an exclusive window. `scripts/nimble-bench.py` takes it as an extra arm:
`--extra-arm 'nemotron-loom=<the start command above, absolute paths> --port {port}' --arm-model nemotron-loom=nemotron-3.5-decision-8b`.

## Sources and licences

- `nvidia/NVIDIA-Nemotron-3.5-Decision-8B-BF16`, OpenMDW-1.1: the weights and the prompt format. Its `LICENSE` and
  `NOTICE` must follow every copy of the package that contains or downloads the weights.
- Clef-flash package, `aegisofpaean/Cloudflare_clef-flash-GGUF-loom`, Apache-2.0: matrix, norm and embedding kernels,
  taken from a pinned file that is not copied into this repository.
- `loom-fun/unsloth-Qwen3.5-9B-loom`, MIT: the model for the attention kernel.
