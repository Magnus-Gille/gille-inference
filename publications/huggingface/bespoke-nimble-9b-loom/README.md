---
license: apache-2.0
base_model: bespokelabs/Bespoke-Nimble-9B
base_model_relation: quantized
pipeline_tag: text-classification
tags:
- loom
- hrx-loom
- loom-serve
- strix-halo
- gfx1151
- decision
- systemone
- qwen3.5
---

# Bespoke-Nimble-9B on AMD Loom

**Experimental. For Loom 0.3.0 on Strix Halo (gfx1151) only. This repository contains no model weights; a script makes the weight file.**

[Nimble](https://huggingface.co/bespokelabs/Bespoke-Nimble-9B) is a decision model from Bespoke Labs. You give it a text and up to 16 questions with fixed answer options, and it returns a probability for each option. It writes no text. This package runs it on AMD's [Loom](https://github.com/ROCm/hrx-system), with a small server for the `/v1/systemone` format.

All questions in a request are about the same text. This package reads that text once and continues every question from there, so extra questions cost little.

## Results

Measured 2026-12-28 on one machine: Ryzen AI Max+ 395 (Strix Halo), 128 GB, Linux. **One request at a time.** Median seconds per request:

| Tokens per question | Questions | PyTorch, bf16 | llama.cpp, Q8_0 | Loom, Q8_0 |
|---:|---:|---:|---:|---:|
| 460 | 1 | 0.51 | 0.41 | **0.29** |
| 490 | 4 | 2.03 | 0.52 | **0.43** |
| 1,900 | 4 | 8.19 | 1.63 | **1.16** |
| 1,930 | 16 | 34.2 | 6.79 | **1.30** |
| 7,580 | 1 | 9.34 | 6.04 | **4.39** |
| 7,490 | 16 | 188 | 24.6 | **4.69** |

Read the table with this in mind:

- **The large differences come from how the shared text is read.** Our PyTorch setup runs Nimble's own reference code, which reads the text again for every question. Our llama.cpp setup read it once for up to four questions. With a single question, Loom was 1.4 times as fast as llama.cpp.
- **PyTorch could be faster.** It ran without the optional kernels `causal_conv1d` and `flash-linear-attention`.
- PyTorch ran in bf16. llama.cpp (v1.2.0, Vulkan) and Loom used the same Q8_0 file.
- The slowest cases were run only once. [BENCHMARKS.md](BENCHMARKS.md) has all 15 cases, the number of runs and the settings.

| | PyTorch | llama.cpp | Loom |
|---|---:|---:|---:|
| Same top answer as PyTorch, 210 questions | – | 210 | 210 |
| Difference in probability, median / largest | – | 0.0016 / 0.095 | 0.0012 / 0.152 |
| Peak GPU memory, GiB | 22.0 | 10.8 | 10.5 |

The 210 questions are about short, invented texts in Swedish. They show that the engines agree, not that the answers are right.

## Install

You need Linux with glibc 2.39 or later (such as Ubuntu 24.04), Python 3.11 or later, git, 7 GB of free memory for the conversion and about 30 GB of disk. 10 GB of that is the result.

Run these commands from a copy of this repository.

```bash
pip install "hrx-loom[hf]==0.3.0" transformers
pip install torch==2.16.0 --index-url https://download.pytorch.org/whl/cpu   # for the conversion only

# 1. Nimble, its base model and the converter, at exact revisions
hf download bespokelabs/Bespoke-Nimble-9B --revision bd792f44ec8e265be861bfcdf4e05967ffe0e858 --local-dir ../Bespoke-Nimble-9B
hf download Qwen/Qwen3.5-9B --revision c202236235762e1c871ad0ccb60c8ee5ba337b9a --local-dir ../Qwen3.5-9B
git clone --filter=blob:none https://github.com/ggml-org/llama.cpp ../llama.cpp
git -C ../llama.cpp checkout 7b923e60af99239b876f33c192b736623ab573cf

# 2. Make the weight file (a few minutes on the CPU)
python3 convert.py --llama-cpp ../llama.cpp --adapter ../Bespoke-Nimble-9B --base ../Qwen3.5-9B \
  --out parameter/Bespoke-Nimble-9B-Q8_0.gguf

# 3. Serve
python3 nimble_server.py --nimble ../Bespoke-Nimble-9B --port 8080
```

`convert.py` checks its inputs and the result against fixed SHA256 values. When it is done, you can delete `../Qwen3.5-9B` and `../llama.cpp`.

Loom compiles the GPU code at every start. In our tests the server was ready after about 4 seconds, with the weights already in the disk cache.

The server listens on localhost only and has no authentication.

## Ask questions

```bash
curl http://127.0.0.1:8080/v1/systemone -H 'Content-Type: application/json' -d @example.json
```

[`example.json`](example.json) asks three questions about a customer message, one of each type:

| Type | `criteria` | Answer |
|---|---|---|
| `choice` | The options, each with a description or `null` | `choice`, and `probabilities` for every option |
| `noul` (yes or no) | Optional descriptions of `true` and `false` | `noul`, the probability of yes |
| `score` | A list of levels, lowest first | `score`, the weighted average level counted from 0, and `probabilities` |

For the example, the answers were `billing` (probability 0.978), 0.998 for the refund question and 1.98 of 2 for urgency.

`choice` and `score` also have `confidence`, from 0 to 1. `state` is the text, or a JSON object. Set `input_token_limit` to refuse prompts above a limit of your own.

`usage.input_tokens` counts the shared text once per question. `usage.shared_prefix_tokens` is the length of the part that was read only once.

## How it works

- **Prompts:** the server builds the prompts with Nimble's own prompt code and tokenizer, and sends token IDs to Loom. No second template has to agree with the original.
- **Shared text:** it is read in steps of at most 2,048 tokens. Then the package saves the recurrent state, the last inputs of the convolution, and the keys and values.
- **Questions:** each question starts from that saved state. Many questions are packed into one step, and none of them sees another.
- **Answers:** Nimble has no separate answer head. The package compares the ordinary output logits of the option letters after each question.

## Limits

- At most 8,192 tokens per question including the text, 16 questions, and 255 options per question.
- One request at a time. Others wait in line. Parallel requests were not measured.
- Not tested: other GPUs, long continuous use, and what happens when the GPU hangs. The server gives up after 120 seconds and exits, so run it under something that restarts it.
- Made for one release of Nimble, `bd792f44`. Other releases have other weights, and some have another licence.
- Loom is changing its package format. Expect this package to need porting for the next version.

**What was tested in this repository:** the results above were measured with the same GPU programs, apart from two comment lines, and with an earlier version of the server split over three files. On 2027-01-01 `nimble_server.py` ran against that version on the same machine, with the same requests. All 210 answers had identical probabilities, and the total time over the 15 speed cases differed by less than 1 %. Refused requests, a clean stop and a crash of `loom-serve` were also tested. `convert.py` was run on a CPU in the cloud and gave one of the two known files.

## Files

| Path | Content |
|---|---|
| `model.json`, `program/` | The Loom package |
| `nimble_server.py` | The server |
| `convert.py` | Makes the weight file |
| `example.json` | An example request |
| `build/` | How the GPU programs were made from the Clef-flash package |

To build the GPU programs again, download `program/clef_gpu.loom` from [the Clef-flash package](https://huggingface.co/aegisofpaean/Cloudflare_clef-flash-GGUF-loom) at revision `bf1ecfce91dda5f6bfa67edfeee90e7f1e1cf9c8` and run `python3 build/build-package.py --clef clef_gpu.loom --out ../rebuilt`.

## License and credits

Apache 2.0. Most of the backbone kernels come from [aegisofpaean's Clef-flash package](https://huggingface.co/aegisofpaean/Cloudflare_clef-flash-GGUF-loom) (Apache 2.0), which runs another decision model on the same Qwen3.5 9B backbone. The attention kernel follows the one in [Loom Fun's Qwen3.5 9B package](https://huggingface.co/loom-fun/unsloth-Qwen3.5-9B-loom) (MIT). [NOTICE](NOTICE) has the details. Nimble and Qwen3.5 9B are under Apache 2.0 and are not included.

This is not an official AMD, Bespoke Labs, Cloudflare, Loom Fun or Qwen project. The code was written with the help of AI coding agents.
