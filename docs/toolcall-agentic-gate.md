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
| `tool_choice_none` | yes (no with `--gateway-tool-choice-none`) | does not call when forbidden |
| `tool_choice_none_gateway` | yes, only with `--gateway-tool-choice-none` | the same question without tools, as the M5 gateway forwards `tool_choice: "none"` (INFER-608) |
| `stream_single_call` | yes | streamed tool-call deltas reassemble correctly |
| `long_context_call` | yes | correct call after about 8K tokens of filler |
| `reasoning_high_call` | yes | correct call with `reasoning_effort: high` |
| `tool_choice_named` | no | named function choice (upstream #31564, newer than some pins) |
| `parallel_calls` | no | two calls in one turn |

`--gateway-tool-choice-none` is for the release canary only. There the target is a bare loopback
runtime that would serve behind the gateway, and the gateway removes `tools` and `tool_choice` for
`"none"` because llama.cpp still renders the tools into the template with its parser off. In that
mode a marker leak, malformed call or bad finish on the raw `tool_choice_none` row fails only that
row (transport errors still block). The mode does not cover histories with `tool_reference` parts,
which the gateway forwards with tools unchanged. The flag is recorded in the
run's settings, and `summarize` recomputes each run with its own mode, so evidence from before the
flag reads as it did. A run against the gateway itself leaves the flag off, so the unmodified
request stays blocking and proves the strip.

**Agentic tasks**: three multi-step tasks against a simulated workspace (`list_files`,
`read_file`, `write_file`, `run_tests`): fix a bug, edit a JSON config without dropping keys, and
rename a function across two files. Nothing the model writes is executed. The simulated
`run_tests` parses Python with `ast` and compares the whole module structure (ignoring comments,
formatting and docstrings) with the accepted fixes, so commented-out code, a later rebinding such
as `add = None`, a changed helper call or broken syntax fails. The rename accepts both
`from loader import load_data` and `import loader` with `loader.load_data(...)`. JSON is checked
with `json`. Paths must be flat file names.
A task passes only if the final state is correct, `run_tests` passed after the last write, the
model ended with a non-blank answer and no call within `--max-steps` (12), and every response was
clean. The loop echoes the model's own call ids and argument strings back; nothing is synthesized.

**Hygiene on every response, on the wire form, with nothing repaired**: exactly one choice; the
message has role `assistant` and carries content or calls; no legacy `function_call`;
`finish_reason: tool_calls` only with calls. Each call has
`type: "function"`, a nonempty id unique within the turn, and `arguments` as a nonblank JSON
string that decodes to an object and validates against the declared schema (type, enum, required,
pattern, minimum, nested properties, `additionalProperties: false`). Calls to undeclared tools
fail. Template markers (`<|...|>` in any case, `<tool_call>`, `<function_call>`, `[TOOL_CALLS]`)
fail wherever they appear: content, names, raw argument text, and decoded argument strings (a
JSON escape such as `\u003c` does not hide one). `finish_reason` must be `stop` or `tool_calls`:
truncation, filtering or a missing reason fails the response. Single-call cases require exactly
one call in total, because an extra call is an action a client would execute.

## Verdict

- `QUALIFIED`: every expected (case, trial) pair was measured, every blocking case passes in every
  trial, no response anywhere fails hygiene, and agentic success is at least
  `--agentic-threshold` (0.8, inclusive).
- `NOT_QUALIFIED`: a complete run that misses any of these. The summary row lists the reasons.
- `INCOMPLETE`: any transport or protocol error (HTTP error or redirect, short read, an error
  object or error event, a malformed envelope, a stream with conflicting choices or unindexed
  deltas, a stream without `finish_reason` and a blank-line-terminated `[DONE]`, a stream not served as
  `text/event-stream`), a missing, duplicate or unexpected
  measurement, a response reporting a model id other than `--model` or a `--model-alias`, or a
  partial run (`--only`, `--skip-agentic`). It is never read as qualified. An informational case
  that the endpoint rejects as unsupported is recorded as a failed capability measurement instead,
  so an older pin without named `tool_choice` can still be measured. That needs HTTP 400, 422 or
  501 and a complete error body naming the feature; a truncated body, or a context, token, auth,
  rate or quota rejection anywhere in the error's values, stays `INCOMPLETE`.

Redirects are never followed, because urllib would replay the POST and its `Authorization` header
to the new origin.

`run` exits 0 only for `QUALIFIED`. Threshold, counts and timeouts are validated before any request
(the threshold must be a finite number in [0, 1]). Every row carries a `runId`; the `start` row
records the effective settings, the expected measurement manifest and the start time, and the
summary repeats the settings. Records are written ASCII-escaped, one per physical line.

`summarize` picks the latest run per label by its start time and recomputes the verdict from that
run's own rows. A run is `INCOMPLETE` unless it has exactly one start row, exactly one summary
after all its measurements, and a recorded verdict equal to the recomputed one; ambiguous
ordering is `INCOMPLETE` too. An interrupted newer run therefore hides an older qualification.
`summarize` exits 0 only when every label's latest run is `QUALIFIED` and no line is corrupt, and
non-zero on empty input.

The gate does not change routing. A lane's ledger entry and the portal change only through the
normal release and routing-table paths, with the JSONL and the summary as evidence.

## Threat model

The endpoint and the model are untrusted: every byte of a response is validated, nothing is
repaired, model-written code is never executed, and parse depth is bounded. A protocol violation
(error objects or `event: error`, more than one choice or a choice other than index 0, deltas
after the terminal `finish_reason` other than one usage trailer, non-contiguous tool-call indices,
a non-integer choice index, invalid UTF-8, `NaN` or `Infinity`, mistyped usage or model fields, a
body shorter than its `Content-Length`) makes the run `INCOMPLETE`. SSE is parsed as events:
`data:` lines accumulate and an event is dispatched only at a blank line. Tool arguments with a
duplicate object member are malformed. A call id is scanned for
markers like every other field. The simulated workspace also fails a task when a file the task is
not about (such as `test_calc.py`) changes, and parses the bytes a Python loader would read, so an
encoding declaration applies.

The API key is checked before any request (printable ASCII, no whitespace, at least 8 characters,
so that redacting it cannot corrupt ordinary text), because Python's HTTP
client would otherwise put the whole header value into an exception message. Error text is also
redacted from every string in every record (including model output that echoes it) before it is
written or printed. The gate's own record member names are never rewritten.

The evidence file is operator-held data. `summarize` checks that it is internally consistent: the
expected measurements are rebuilt from the gate's own definitions and the recorded settings, each
row's `passed` flag must agree with its components (finish reason, test runs, reported model),
every row must name the same gate version, model and endpoint as its start record, the summary's
settings must equal the start's, and the verdict and aggregate rates are recomputed. That catches
interrupted, merged or hand-edited files, and a reordering that moves a row across its start or
summary; a reordering of measurements within a run is not detected. It is not tamper-proofing against someone who
rewrites the whole file consistently.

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

- Compare arms with identical settings (check the `settings` in each summary). A difference
  between two runtimes on the same GGUF and template is attributable to the runtime as a whole;
  it points at the parser or grammar only if that change was isolated.
- An informational failure (`tool_choice_named`, `parallel_calls`) is a documented capability
  limit, not a rejection.
- Synthetic tasks show call fidelity and short-horizon agent behavior. They are not a substitute
  for organic production quality or for a longer agentic benchmark, and must not be presented as
  either.
