# Qwen 4 package file that keeps the reasoning closed (INFER-812)

One file. It replaces the file of the same name in `../qwen4-tools-package`; everything else of that package is
used as it is. The earlier package keeps its own copy, so that its manifest still matches.

The package's output parser ends the reasoning at the text `</think>`, whichever tokens spelled it. The constraint on
the GPU ended it only at the control token 248069. A model that wrote the marker with ordinary tokens therefore had the
rest of its reasoning published as the answer, unchecked, before the constrained JSON. Now no ordinary token may
complete that text while a constrained row reasons. Requests without a constraint are not changed: there the text still
ends the reasoning.

One case is left, as in the earlier package: when the request's last message is from the assistant and ends in `<think>`,
the constraint waits for the reasoning to end while the output parser already publishes text as the answer.

Tested on a CPU with the package's own host code and an invented model that spells the marker in three or five tokens,
at draft depth 0 and 7. Before: 28 and 35 of 48 constrained answers were finished with invalid content. After: none, and
all answers that finished were valid. Forced tool calls had the same fault: text outside the call in 30 of 42 answers
before, in none after; most of those then reached the token limit still reasoning.

Measured on the M5 in `canary-20270101t134043z` (2027-01-01): all 37 checks passed, with no slowdown in the JSON and forced
cases that compare directly; see
[release-canary-runbook.md](../../../../docs/release-canary-runbook.md). That run does not provoke the fault, so how
often the real model spelled the marker with ordinary tokens is not known.

`../qwen4-35b-a3b-ud-q4-k-xl-tools-prefix-r3-sdk-0.3.0.json` pins every file and
`../../infer-812-loom-qwen4-reasoning.json` measures the package. Its manifest is approved in `LOOM_CONSTRAINT_MANIFESTS`
(`src/homeserver/loom-request-guard.ts`).
