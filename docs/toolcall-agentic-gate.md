# Tool-call and agentic gate (INFER-538)

`scripts/toolcall-agentic-gate.py` qualifies or rejects a served lane for tool use. It answers one
question: does this model, on this runtime and chat template, emit tool calls that a client can
trust? Text-chat canaries cannot answer that. A runtime can serve fluent text and still drop
calls, mangle arguments, leak template markers into `content`, or ignore `tool_choice`.

The gate is lane-agnostic. Inkling 2 Mini motivated it, and the same command with another
`--model` gives the comparison arm (for example `qwen38-27b-pi`).

## What it measures

**Conformance cases** (one request each, greedy, fixed seed):

| Case | Blocking | Checks |
| --- | --- | --- |
| `single_call` | yes | one call, exact arguments |
| `no_call_needed` | yes | no call when tools are offered but not needed |
| `selection_distractors` | yes | right tool among six, IATA/date patterns, integer, enum |
| `nested_args` | yes | array and nested object arguments |
| `special_chars` | yes | quotes, Swedish letters, a check mark, a backslash and a newline survive in a string argument |
| `answer_from_tool_result` | yes | answers from a supplied tool result without calling again |
| `chain_after_result` | yes | makes the next call using a tool result |
| `tool_choice_required` | yes | calls a tool when forced |
| `tool_choice_none` | yes | does not call when forbidden |
| `stream_single_call` | yes | streamed tool-call deltas reassemble correctly |
| `long_context_call` | yes | correct call after about 8K tokens of filler |
| `reasoning_high_call` | yes | correct call with `reasoning_effort: high` |
| `tool_choice_named` | no | named function choice (upstream #31564, newer than some pins) |
| `parallel_calls` | no | two calls in one turn |

**Agentic tasks**: three multi-step tasks against a simulated workspace (`list_files`,
`read_file`, `write_file`, `run_tests`): fix a bug, edit a JSON config without dropping keys, and
rename a function across two files. Nothing the model writes is executed. The simulated
`run_tests` checks file text deterministically. A task passes only if the final state is correct,
the model ended with a non-call answer within `--max-steps` (12), and every call was well-formed.

**Hygiene on every response**: arguments must parse to a JSON object and validate against the
declared schema (type, enum, required, pattern, minimum, nested properties,
`additionalProperties: false`). Calls to undeclared tools and leaked markers (`<|...|>`,
`<tool_call>`, `[TOOL_CALLS]`) in content, names or arguments fail the response even when the
case grade passed.

## Verdict

- `QUALIFIED`: every blocking case passes in every trial, no leaks, no malformed, unknown or
  schema-invalid calls anywhere, and agentic success is at least `--agentic-threshold` (0.8).
- `NOT_QUALIFIED`: a complete run that misses any of these. The summary row lists the reasons.
- `INCOMPLETE`: any transport error, or a partial run (`--only`, `--skip-agentic`). It is never
  read as qualified.

The exit code is 0 only for `QUALIFIED`. The gate does not change routing. A lane's ledger entry
and the portal change only through the normal release and routing-table paths, with the JSONL
and the summary as evidence.

## Running it

The gate is plain Python 3 (standard library only) and talks to any OpenAI-compatible
`/v1/chat/completions` endpoint. The API key is read from the environment variable named by
`--api-key-env` (default `M5_GATE_API_KEY`) and is never passed on the command line.

```bash
python3 scripts/toolcall-agentic-gate.py run --base-url http://127.0.0.1:<port>/v1 \
  --model inkling-2-mini --label inkling-29b52d39 --out data/toolcall-gate/inkling-29b52d39.jsonl
python3 scripts/toolcall-agentic-gate.py summarize data/toolcall-gate/*.jsonl
```

Default load per arm with `--trials 3`: 42 conformance requests plus 9 agentic runs of about 4
to 8 turns each, roughly 80 to 120 requests. At about 22 tokens per second that is on the order
of 20 to 40 minutes per arm, depending on reasoning length. It needs the model resident and
nothing else on the serial GPU, so a comparison of runtimes runs inside an owner-approved
controlled-evaluation envelope, under the GPU lease, together with other measurements of the
same candidate runtime. Results are local data under `data/` and are not committed.

## Interpreting results

- Compare arms with identical flags. A difference between two runtimes on the same GGUF and
  template is attributable to the runtime's parser or grammar.
- An informational failure (`tool_choice_named`, `parallel_calls`) is a documented capability
  limit, not a rejection.
- Synthetic tasks show call fidelity and short-horizon agent behavior. They are not a substitute
  for organic production quality or for a longer agentic benchmark, and must not be presented as
  either.
