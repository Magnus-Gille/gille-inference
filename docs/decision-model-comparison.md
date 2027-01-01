# Nemotron, Clef 2 and Decider against Nimble

Status 2027-01-01, INFER-823. Answers compared on a cloud CPU. Speed and memory on the M5 are not measured, and
nothing is changed in production.

## Answers on the Swedish set

`benchmarks/decision-sv`: 210 questions, 30 of them in the area with rules about dates, counts and limits. The
set is synthetic and no human has checked the answer key yet, so a difference of a few questions means nothing.

| Model | How it ran | Right | Rules with numbers |
|---|---|---|---|
| Bespoke Nimble 9B (in production) | llama.cpp 1.2.0, Q8_0 | 188 | 18 of 30 |
| Nemotron 3.5 Decision 8B | llama.cpp 1.2.0, Q8_0, one reading per question | 205 | 30 of 30 |
| Nemotron 3.5 Decision 8B | PyTorch, bf16, one reading per question | 205 | 30 of 30 |
| Nemotron 3.5 Decision 8B | PyTorch, bf16, shared reading | 207 | 30 of 30 |
| Decider v1.3 27B | PyTorch, bf16, one reading per question | 208 | 28 of 30 |
| Clef 2 57B | llama.cpp 1.2.0, Q4_K_M, joint reading | 201 | 25 of 30 |

The PyTorch rows come from the publishers' prompt code and the layers in Transformers, one layer at a time because
the cloud machine has 15 GB of memory. They are not runs of the publishers' complete servers.

## Files, licences and formats

| Model | Revision | File | SHA256 | Licence |
|---|---|---|---|---|
| Nemotron | `ggml-org/NVIDIA-Nemotron-3.5-Decision-8B-GGUF` at `be8a762f` | Q8_0, 9.0 GB | `610d8cde5ddcd3f9440e69b332f6312fc96ae50e1d1b03da2874979a6b8b99d2` | OpenMDW 1.1 |
| Clef 2 | `ggml-org/Clef-2-GGUF` at `0f829642` | Q4_K_M, 33.0 GB | `3ec0af46ba4bec685f87e26980a3a3e76504f415673ad13d8318d78de63ea66b` | Apache-2.0 |
| Decider v1.3 | `perplexity-ai/pplx-decider-v1.3` at `735b9015` | 11 safetensors, about 52 GB | in the package's manifest | Apache-2.0 |

All three licences allow commercial use. The GGUF repository tags Nemotron as Apache-2.0, but NVIDIA's own `LICENSE` is
OpenMDW 1.1, and that is the one to follow. Keep Nemotron's `LICENSE` and `NOTICE` with every copy.

- **Nemotron** reads the text in both directions, so a whole prompt must fit in one batch (`--ubatch-size`). In the
  default mode the text is read again for each question. In the shared mode (`state_sees_no_questions`) the text
  never looks at the questions, so it can be read once and reused. llama.cpp 1.2.0 has only the default mode.
  `experiments/loom-nemotron` has a Loom package for the shared mode. It has not run on a GPU yet.
- **Clef 2** answers all questions of a request in one joint prompt.
- **Decider v1.3 must not be converted with llama.cpp 1.2.0**, or with its main branch as of 2027-01-01. They know only the
  v1 format: text read forwards and the answer taken from the last token. v1.3 reads in both directions and answers
  at a marker token, so such a file gives wrong answers without an error. `scripts/systemone-decider-v13.py` serves it with
  the package's own PyTorch code, for measurements.

## Measure on the M5

Needs the owner's typed line, the write lock and an exclusive window (`docs/gpu-window-launcher.md`, `npm run
maintenance:gpu`). `scripts/nimble-bench.py` measures each of them as an extra arm next to Nimble on Loom. llama-server
answers `/health` and `/v1/systemone` itself and needs no adapter for this. `--arm-model` labels the results.

```bash
--extra-arm 'nemotron=<llama-server> -m <gguf> --alias nemotron-3.5-decision-8b --ctx-size 12288 --batch-size 12288 --ubatch-size 12288 --parallel 1 -ngl 999 --host 127.0.0.1 --port {port}' --arm-model nemotron=nemotron-3.5-decision-8b
--extra-arm 'clef2=<llama-server> -m <gguf> --alias clef-2 --ctx-size 12288 --batch-size 12288 --ubatch-size 12288 --parallel 1 -ngl 999 --host 127.0.0.1 --port {port}' --arm-model clef2=clef-2
--extra-arm 'decider=<python> <repo>/scripts/systemone-decider-v13.py --checkpoint <dir> --port {port}' --arm-model decider=pplx-decider-v1.3-27b
```

A prompt must fit in one batch for both Nemotron and Clef 2. GPU memory counts in `--memory-max-gib` of the window, and
the usual 40 is too little for the larger two. Estimates until measured: weights 9 GiB for Nemotron, 31 for Clef 2
and 49 for Decider, plus working memory. Reserve 24, 48 and 64.

Before a production switch to llama.cpp: llama-server does not report shared tokens, answers a Nemotron request with
`input_token_limit` with an error and ignores that field for Clef. It would need an adapter like the one for Nimble
(`docs/nimble-llamacpp-plan.md`).
