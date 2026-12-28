---
license: mit
tags:
- loom
- loom-serve
- strix-halo
- gfx1151
- structured-output
- json-schema
- tool-calling
- qwen4
---

# Guaranteed JSON and forced tool calls for Qwen 4 on AMD Loom

**Experimental. For Loom 0.3.0 only. This repository contains no model weights.**

`loom-serve` leaves `response_format` and `tool_choice: "required"` to the model package, and the stock Qwen 4 package does not enforce them: you get ordinary text with status 200. This patch makes the package enforce both on the GPU, while speculative decoding stays on.

It changes one package at one revision: [loom-fun/Qwen4-35B-A3B-UD-Q4_K_XL-loom](https://huggingface.co/loom-fun/Qwen4-35B-A3B-UD-Q4_K_XL-loom) at `da3648458a5fd85b7e354a98f38bb69aec30bc90`. The server and the weights are unchanged.

## Results

Measured 2026-12-28 on one machine: Ryzen AI Max+ 395 (Strix Halo, gfx1151), 128 GB, Linux, `hrx-loom` 0.3.0, preset `vision-mtp-256k`.

| Check | Result |
|---|---|
| JSON answers, six formats, with and without thinking | 24 of 24 valid |
| Forced tool calls, eight kinds of request, with and without thinking | 32 of 32 valid |
| Ordinary requests, decode speed against the stock package | -0.21 % on average (95 % interval -0.57 to +0.11, 45 paired runs) |
| Four ordinary requests in parallel, total | 164 tok/s, stock 166 |
| Decode under a JSON format | 109 tok/s, free text 121 |
| Decode under a forced tool call | 113 tok/s, free text 117 |
| Peak GPU memory | 59.0 GiB, stock 57.8 |

"Valid" means that the answer finished and satisfied its schema, or called only offered tools with arguments that satisfy theirs. Half of the answers were greedy and half sampled (temperature 1.0, top_p 0.95, top_k 20). These are small samples. The larger tests ran on a CPU with invented model output.

[BENCHMARKS.md](BENCHMARKS.md) compares Loom with llama.cpp on Qwen 4, NemoChonk Nano and Muse Glimmer 1.5, including what did not work.

## Install

You need Python 3.12 or later, git, Node.js 20 or later, and about 40 GB for the weights, which `loom-fetch` downloads from their original repositories.

Run these commands from a copy of this repository.

```bash
pip install "hrx-loom[hf]==0.3.0"

# 1. The stock package at the exact revision (programs only, no weights)
hf download loom-fun/Qwen4-35B-A3B-UD-Q4_K_XL-loom \
  --revision da3648458a5fd85b7e354a98f38bb69aec30bc90 --local-dir ../qwen4-constrained

# 2. Apply the change
python3 apply.py ../qwen4-constrained

# 3. Fetch the weights and install
loom-fetch ../qwen4-constrained/model.json --preset vision-mtp-256k --output ../qwen4-installed

# 4. Serve
loom-serve --model=../qwen4-installed '--device=amdgpu://?completion_spin_ns=4294967295' --memory_bytes=60gib
```

`apply.py` checks every file against the stock revision before it changes anything, and checks the result against the package that was measured.

`loom-serve` has no authentication, and its HTTP port also accepts model administration. Keep it on localhost or behind a proxy.

## Send a request

The package does not read a JSON schema. It reads a compiled table in the extra request field `constraint`, so a client or proxy must compile the schema first. The compiler is in [`compiler/`](compiler/) and has no dependencies.

```bash
cat > request.json <<'JSON'
{
  "model": "loom-fun-Qwen4-35B-A3B-UD-Q4_K_XL-loom",
  "messages": [{"role": "user", "content": "Name a city in Norway. Answer as JSON with the fields city and population."}],
  "chat_template_kwargs": {"enable_thinking": false},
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

- The compiler turns the schema into a small automaton over bytes, with a stack for nesting. The table does not depend on the tokenizer.
- At each position, the GPU runs the vocabulary through the automaton and removes the tokens that would break the format.
- The automaton also follows the drafted tokens. A draft that breaks the format is rejected like any other wrong draft, so speculative decoding stays on.
- The rules start after the reasoning, so thinking stays free.
- Every step reserves the nesting that the document still needs, so an answer cannot get stuck.

For forced calls, the table describes Qwen 4's own tool call format. `<tool_call>` and `</tool_call>` are single tokens and become selectable only where the table allows them.

## Limits

- **An answer that reaches `max_tokens` is cut off** and is then not valid JSON. Check `finish_reason`.
- **Valid is not the same as right.** When a call was forced where none was needed, the model invented the arguments. When asked for the weather in two cities, two of four answers called the tool for only one.
- **Not supported in schemas:** `pattern`, `format`, `minimum` and other number ranges, `oneOf`, `uniqueItems`, `patternProperties`, and `allOf` with several branches. The compiler refuses such a schema instead of ignoring the keyword.
- Properties always come in the order in which the schema declares them.
- **Tools without `strict: true`:** a call to an offered tool is always enforced. Arguments that cannot be enforced, or do not fit in the table, are left to the model. With `strict: true` the compiler refuses instead.
- A table can be at most 256 KiB. An object with 60 required text fields fits; one with 80 does not.
- A JSON format and tools cannot be combined in one request.
- Rows with a constraint do not use Loom's queued second epoch.
- Not tested: other GPUs, other presets, images together with a constraint, and long runs under constraints.
- AMD is [rewriting the interfaces between the server and its model programs for 0.4.0](https://github.com/ROCm/hrx-system/issues/3927). Expect this patch to need porting.

## Files

| Path | Content |
|---|---|
| `package.patch` | Changes to nine files of the stock package |
| `overlay/` | Five new Loom programs: the automaton, the GPU kernels and the request handling |
| `constraint_vocabulary.py` | Generates the token table from the package's own tokenizer |
| `apply.py`, `checksums.json` | Applies the change and verifies it |
| `compiler/` | The schema and tool call compiler, as TypeScript and built JavaScript |
| `cases/` | The prompts, schemas and tables of the measurement. `node compiler/check-cases.mjs` compiles them again and compares |

## License and credits

The new files are under the MIT License. The patch changes files from Loom Fun's package, whose model page states MIT and which credits AMD's `hrx-loom-library`, also MIT. Their notices are in [LICENSE](LICENSE). The weights are not included; Qwen 4 and Unsloth's GGUF files are under Apache 2.0.

This is not an official AMD, Loom Fun, Qwen or Unsloth project. The code was written with the help of AI coding agents.
