---
license: mit
base_model:
- meta-models/Muse-Glimmer-1.5-30B
tags:
- loom
- loom-serve
- strix-halo
- gfx1151
- structured-output
- json-schema
- tool-calling
- muse-glimmer
---

# Guaranteed JSON and forced tool calls for Muse Glimmer 1.5 on AMD Loom

**Experimental. For Loom 0.3.0 on Strix Halo (gfx1151) only. This repository contains no model weights.**

The stock Loom package for Muse Glimmer 1.5 does not enforce `response_format` or `tool_choice: "required"`. This patch makes the package enforce both on the GPU, while speculative decoding stays on.

It changes one package at one revision: [loom-fun/Muse-Glimmer-1.5-30B-UD-Q4_K_XL-loom](https://huggingface.co/loom-fun/Muse-Glimmer-1.5-30B-UD-Q4_K_XL-loom) at `f9c2605dc4ebf74df66d73342575b9e2718769b8`. It is the sister of our [patch for Qwen 4](https://huggingface.co/magnusgille/qwen4-loom-json-tools).

## Read this first

**Our measurement used another server than the install steps below.** We ran `loom-serve` 0.3.0 plus three later fixes from AMD. The short wait in long chats needs them, see [Long chats](#long-chats). The JSON and tool call rules do not depend on them as far as we know: on a CPU they also worked with the released 0.3.0. That combination has not run on a GPU.

## Results

Measured 2027-01-01 on one machine: Ryzen AI Max+ 395 (Strix Halo), 128 GB, Linux, preset `chat-64k` with the context raised to 131,072 tokens. We ran the same test twice: with Unsloth's ordinary Glimmer 1.5, which the steps below install, and with [Thinkingless](https://huggingface.co/Ash-Eriga/Muse-Glimmer-1.5-30B-Thinkingless), a variant that reasons less.

| Check | Ordinary | Thinkingless |
|---|---|---|
| JSON answers, six formats | 30 of 30 valid | 30 of 30 valid |
| Forced tool calls, eight kinds of request | 40 of 40 valid | 40 of 40 valid |
| Decode, code, after 3,400 / 16,000 tokens | 51.7 / 59.3 tok/s | 55.6 / 58.1 tok/s |
| Decode, prose, after 3,400 / 16,000 tokens | 25.7 / 24.3 tok/s | 23.2 / 22.3 tok/s |
| Decode under a JSON format / free text | 34.5 / 47.8 tok/s | 41.3 / 44.5 tok/s |
| 2 / 4 parallel requests, total | 38.5 / 51.3 tok/s | 36.3 / 50.2 tok/s |
| Peak GPU memory | 22.9 GiB | 22.8 GiB |

**A JSON format costs speed.** It was 28 % slower in one run and 7 % in the other. Each figure comes from two answers of different lengths, so we do not know the true cost.

"Valid" means that the answer finished and satisfied its schema, or called only offered tools with arguments that satisfy theirs. About half of the answers were greedy and half sampled, with `reasoning_effort` `low` and `high`. These are small samples, and each speed is the median of two requests. [BENCHMARKS.md](BENCHMARKS.md) has the details.

## Install

You need Python 3.12 or later, git, Node.js 20 or later, and about 18 GB for the weights, which `loom-fetch` downloads from Unsloth's repository.

Run these commands from a copy of this repository.

```bash
pip install "hrx-loom[hf]==0.3.0"

# 1. The stock package at the exact revision (programs only, no weights)
hf download loom-fun/Muse-Glimmer-1.5-30B-UD-Q4_K_XL-loom \
  --revision f9c2605dc4ebf74df66d73342575b9e2718769b8 --local-dir ../glimmer-constrained

# 2. Apply the change
python3 apply.py ../glimmer-constrained

# 3. Fetch the weights and install
loom-fetch ../glimmer-constrained/model.json --preset chat-64k --output ../glimmer-installed

# 4. Serve
loom-serve --model=../glimmer-installed '--device=amdgpu://?completion_spin_ns=4294967295' --memory_bytes=44gib
```

`apply.py` checks every file against the stock revision before it changes anything, and checks the result against the package that was measured.

**Other weight files:** our Thinkingless file is not published. The package reads only files with the same tensor types as Unsloth's `UD-Q4_K_XL`: 418 tensors in Q4_K and 313 in F32. The ready-made `Q4_K_M` file of Thinkingless has other types. With it the server started, but the output was useless.

`loom-serve` has no authentication, and its HTTP port also accepts model administration. Keep it on localhost or behind a proxy.

## Send a request

The package does not read a JSON schema. It reads a compiled table in the extra request field `constraint`, so a client or proxy must compile the schema first. The compiler is in [`compiler/`](compiler/) and has no dependencies. **Use the one in this repository.** Tables from the Qwen 4 patch do not fit, because Glimmer writes tool calls in another way.

```bash
cat > request.json <<'JSON'
{
  "model": "meta-models/Muse-Glimmer-1.5-30B",
  "messages": [{"role": "user", "content": "Name a city in Norway. Answer as JSON with the fields city and population."}],
  "reasoning_effort": "low",
  "response_format": {"type": "json_schema", "json_schema": {"name": "city", "schema": {
    "type": "object",
    "properties": {"city": {"type": "string"}, "population": {"type": "integer"}},
    "required": ["city", "population"], "additionalProperties": false}}}
}
JSON
node compiler/prepare-request.mjs request.json > prepared.json
curl http://127.0.0.1:8080/v1/chat/completions -H 'Content-Type: application/json' -d @prepared.json
```

`tool_choice: "required"` and a named function work the same way. From JavaScript, import `prepareRequest` from `compiler/dist/prepare.js`.

**Describe the fields in your prompt.** The model does not see the schema. Without a description you can get a valid but useless answer.

## How it works

- The compiler turns the schema into a small automaton over bytes, with a stack for nesting. The GPU follows it and removes every token that would break the format.
- The automaton also follows the drafted tokens. A draft that breaks the format is rejected like any other wrong draft, so speculative decoding stays on.
- The rules start after the reasoning, with one exception: in the reasoning before a constrained answer, the model cannot write `<|`. The server finds the end of the reasoning in the text. Without this rule, a model that quoted such a marker could get unchecked text published as the answer.
- For the same reason, `<|` inside a JSON string is always written with an escape. It reads the same after parsing.

We tested the reasoning rule on a CPU, with the package's own host code and a made-up model that always tries to write the marker. Without the rule, unchecked text came out in 80 of 80 answers. With it, all 80 were valid.

## Long chats

With our server, the second question on a history of about 20,500 tokens waited 1.1 seconds for its first token. The first question waited 36.6. Both models gave the same picture.

**The released `loom-serve` 0.3.0 does not do this.** When its prompt cache is full, it saves only the start of a new prompt. In an earlier run with the stock package it reused 512 of about 20,500 tokens, and the second question waited 38.4 seconds.

Three commits on the main branch of [ROCm/hrx-system](https://github.com/ROCm/hrx-system) fix it. On 1 January 2027 there was no release with them. To build the server yourself (Ubuntu 24.04, clang 20):

```bash
git clone https://github.com/ROCm/hrx-system && cd hrx-system
git checkout -b backport v0.3.0
git cherry-pick b9fb1cf5c 470725d68 4abd15388
python3 dev.py cmake setup
python3 dev.py cmake configure -DCMAKE_C_COMPILER=clang-20 -DCMAKE_CXX_COMPILER=clang++-20 \
  -DLOOM_IMPORT_CXX=ON "-DCMAKE_EXE_LINKER_FLAGS=-static-libstdc++ -static-libgcc"
python3 dev.py cmake build loom-serve
```

## Limits

- **An answer that reaches `max_tokens` is cut off** and is then not valid JSON. Glimmer always reasons first, and that counts too. Check `finish_reason`.
- **Valid is not the same as right.** One answer gave the name of a person as "A 41-year-old maths teacher in Umeå". When a call was forced where none was needed, the model invented the arguments.
- **Not supported in schemas:** `pattern`, `format`, `minimum` and other number ranges, `oneOf`, `uniqueItems`, `patternProperties`, and `allOf` with several branches. The compiler refuses such a schema instead of ignoring the keyword.
- Properties always come in the order in which the schema declares them.
- **Tools without `strict: true`:** a call to an offered tool is always enforced. Arguments that cannot be enforced, or do not fit in the table, are left to the model. With `strict: true` the compiler refuses instead.
- A forced argument that is plain text cannot contain `</parameter>` or `</atem:parameter>`, or end in a lone carriage return. The server's parser would misread them.
- No tool can be named `self`, `user`, `commentary` or `developer`. Glimmer uses those names itself.
- A table can be at most 256 KiB. A JSON format and tools cannot be combined in one request.
- Text only. The stock package has no image input.
- Not tested: other GPUs, other presets, four long chats at once, and long runs under constraints.
- AMD is [rewriting the interfaces between the server and its model programs for 0.4.0](https://github.com/ROCm/hrx-system/issues/3927). Expect this patch to need porting.

## Alternatives

[Halogen](https://github.com/peonist-ai/halogen-flash-server/blob/main/docs/loom.md) is another server for Loom packages and can enforce JSON schemas on many of them. We have not tried it with Glimmer 1.5. This patch keeps AMD's own `loom-serve` and puts the rules in the package.

## Files

| Path | Content |
|---|---|
| `package.patch` | Changes to five files of the stock package |
| `overlay/` | Four new Loom programs: the automaton, the GPU kernels and the request handling |
| `constraint_vocabulary.py` | Generates the token table from the package's own tokenizer |
| `apply.py`, `checksums.json` | Applies the change and verifies it |
| `compiler/` | The schema and tool call compiler, as TypeScript and built JavaScript |
| `cases/` | The prompts, schemas and tables of the measurement. `node compiler/check-cases.mjs` compiles them again and compares |

## License and credits

The new files are under the MIT License. The patch changes files from Loom Fun's package, whose model page states MIT. The notices are in [LICENSE](LICENSE). The weights are not included; Muse Glimmer 1.5, Unsloth's GGUF files and Thinkingless are under Apache 2.0 according to their model pages.

This is not an official AMD, Loom Fun, Meta, Unsloth or Thinkingless project. The code was written with the help of AI coding agents.
