# Reliability diagnostics

This guide describes the owner-facing diagnostics for the M5 gateway. They help distinguish
catalogue reachability, past activity, backend state, and a deliberately requested inference
check. None of these signals alone establishes that a model is generally ready or suitable for a
task.

## Owner client checks

`m5` client 1.6.1 is distributed as a local tarball; it is not an npm release. By default,
`m5 --profile codex [--public|--private] doctor` checks the configured route's MCP catalogue,
transport, and content-blind historical evidence, then (when the gateway advertises boolean
`ask.inputSchema.properties.require_resident`) calls `model_status` on the selected route
(default `public`) and sends one bounded synthetic `ask` (16-token cap, 10-second timeout, single
attempt, no retries, `require_resident: true`) against the first already-`resident` model not in
active backoff. The gateway re-checks residency after admission before forwarding, so it never
triggers a cold load or swap; a `not_resident` refusal maps to `not_checked` with
`reason: "no_resident_model"`. If no model is resident, `require_resident` or `model_status` is not
advertised, residency cannot be observed, the scan hits its 16-model cap, the selected route is
unconfigured, or `--no-inference` is passed, `ask` is skipped, `health_scope` stays
`mcp_catalogue_only`, `inference.<route>` stays `not_checked`, and `inference_probe.reason` names
`no_resident_model`, `probe_unsupported_by_gateway`, `model_status_not_advertised`,
`residency_unavailable`, `residency_scan_truncated`, `route_not_configured`, or `opted_out`.
`residency_unavailable` and `route_not_configured` set `status: "degraded"` (exit 1);
`no_resident_model`, `opted_out`, `probe_unsupported_by_gateway`, `model_status_not_advertised`
and `residency_scan_truncated` remain `mcp_reachable` (exit 0). When the probe runs,
`health_scope` widens to `mcp_catalogue_and_inference_probe`; failures set `status: "degraded"`,
top-level `diagnostic_code: "inference_probe_failed"`, and an allowlisted `diagnostic_code` (plus
`http_status` when present) inside `inference_probe`. The auto-selected model ID, prompt, and
answer text are never echoed. Its global `inference_observation` timestamp still means only that
some owner inference succeeded at that time; it is not current or route-specific readiness.

To target a specific model explicitly (up to a 30-second bound), select a route and a model:

```sh
m5 --profile codex --public doctor --probe-inference MODEL
```

Use `--private` instead of `--public` to select the private route. The probe uses only that route;
the other route is reported as `not_checked`. It sends one fixed synthetic prompt, requests at
most 16 output tokens, and has a 30-second bound. The client returns only sanitized probe
metadata, never the answer text. The gateway's existing authenticated-owner logging policy applies.
This is a real `ask`: normal authorization, admission, rate limits, and credits apply. A probe
failure describes that attempt and does not establish a general or lasting model failure. A
truncated answer reports `token_limit_reached`; legacy or unknown completion metadata reports
`completion_unconfirmed`. Neither is upgraded to a successful completed probe.

The default doctor and explicit probe answer different questions:

| Signal | What it establishes | What it does not establish |
| --- | --- | --- |
| Catalogue/transport | The selected route's advertised MCP catalogue and transport checks responded | That inference can complete |
| Historical timestamp | An owner inference success was recorded globally at that time | Current readiness or success on either specific route |
| Explicit inference probe | One bounded synthetic `ask` completed or failed on the selected route | General task quality, future availability, or readiness on the other route |

## Model status through MCP

The additive `model_status` tool accepts one `model` identifier. It reports the backend's
read-only running snapshot for that granted model, its residency as `resident`, `not_resident`,
`unavailable`, or `unknown`, a live content-blind GPU `occupancy` summary (`slot_free`,
`slots_max`, `slots_in_use`, `queued`, `maintenance`, `model_in_flight`, and for minted keys
direct `caller_key_in_flight`, `caller_key_queued`, `caller_key_holds_slot`,
`caller_key_oldest_inflight_ms`), and only the limits configured for the caller. It does not load,
swap, or infer with a model. The result does not contain caller aliases, key hashes, client
labels, or ungranted model ids. Guest callers receive `null` for `slots_max`, `slots_in_use`,
`queued`, and `model_in_flight`, and only `"off" | "active"` for `maintenance`, so they cannot
observe owner activity or queue depth. `caller_key_*` covers direct admitted requests only (async
image jobs scheduled under the shared internal worker are excluded). For shared static keys,
`caller_key_*` fields stay zero, `false`, and `null`. Fields such as `loadable_now` and `protected`
remain `unknown` when the snapshot cannot establish them; `swap_cost_ms` is `null`. `list_models`
keeps its existing schema; use `model_status` for this runtime observation.

A loading or unloading model has unknown residency; only a ready model is reported resident.

`resident` does not mean busy. `activity` says whether the model is working: `active`, `idle` (a
fresh zero from the backend's own slots, which also see callers that bypass the gateway) or `unknown`
with a reason. Treat `unknown` as unknown, never as free. `activity` is `null` for guests and for a
model that is not loaded and has no admitted request. An idle model is still not permission to start an experiment: the GPU
lease, maintenance and memory admission decide that.

## Completions without text

An agent harness can show a finished turn with no text as "completed". The gateway separates the
cases without storing content (INFER-640). The access log of a finished chat completion carries
`completionShape` (`content`, `tool_calls`, `reasoning_only` or `empty`) and `finishReason`
(`stop`, `length`, `tool_calls`, `content_filter`, `other` or `none`), and
`homeserver_empty_completions_total{model,shape,finish_reason}` counts the last two shapes.
`reasoning_only` with `length` means the output-token limit was spent on reasoning. A stream that
ended without any finish reason is `stream_failed`, not an empty completion. If the harness reports
an empty turn and none of these is recorded for the request, the response was dropped on the
client side.

## Temporary model backoff

Three eligible backend failures for the same minted authenticated key and known model within 60 seconds
open a fixed 30-second temporary refusal. During that interval the gateway does not call the
backend or reserve quota or credits for that request. The response uses
`model_temporarily_unavailable`, includes `Retry-After` and an `unavailable_until` timestamp,
and identifies its scope as `key_model`. A different key or model has independent state. Static
and implicit legacy identities do not participate in this per-key guard because their identity
is shared.

This protection does not change ordinary quota rules. RPM counts quota-accepted attempts,
including backend failures; an actual quota refusal is not counted. Token estimates are
reconciled with reported usage. A configured zero RPM blocks requests; zero TPM or daily budget
means unlimited for that dimension.

## Bounded incident window

`GET /ops/incidents?from=EPOCH_MS&to=EPOCH_MS&limit=N` returns retained, content-blind request
metadata for a requested window of at most 24 hours and at most 500 rows. Access requires a real
minted owner-admin key. Agent, guest, monitor, static-admin, and implicit legacy admin access are
denied. The endpoint is read-only and uses a closed projection of existing request metadata; it
does not return key hashes, prompt or answer content, or raw backend errors.

Responses label coverage as `retained_rows_only` and causality as `not_established`. A bounded
result may be marked `truncated`. Disabled logging, a missing table, or an unsupported legacy
schema is reported explicitly. Correlation uses a request UUID and pseudonymous operator aliases;
these fields help compare retained rows but do not establish a cause. Attribute an incident only
when independent evidence proves the cause. Pending host verification is not evidence for a
specific incident cause. Keep raw operator reports private; never copy them into public material.

## Evaluation runbook

For an evaluation batch, make one inference call at a time and prefer an authorized model already
resident on the backend. Check the caller's limits and `model_status` first, respect any
`Retry-After`, and stop after three consecutive failures. Do not create a fake admission queue or
bypass current policy to keep a batch moving. If the caller or batch needs repair, make that
change in its owning repository and resume only after it is corrected. These diagnostics and
synthetic probes do not qualify a model for inference tasks or establish an evaluation result.


## Whole-job code smoke bound

Client 1.5.5 requires the live `code_loop_start` schema to advertise an explicitly supplied
`caps.total_wall_s` before sending seed content. This is a shared server budget (90–900 seconds),
including admission, coding, verification and reserved cleanup time. Engine `caps.wall_s` and a
client wait timeout are separate bounds. The server reserves 75 seconds for process/unit stop,
lease release and evidence finalization; expired runs withhold output, and unproved cleanup is
an error retained for recovery. Record external dispatch, terminal and cleanup times alongside
`execution.whole_job`; its `observed_before_persistence_ms` is a pre-persistence observation,
not proof of terminal publication time. Cleanup failure or a measured whole-job overrun fails acceptance.

The content-free doctor health probe allows up to 3.5 seconds within the caller's timeout.
`/healthz` also waits for its bounded peer observation, so its response can legitimately take
more than 1.5 seconds even while the local code-loop user-manager transport is available.
