# Secret-safe `m5` agent client

`m5` is the owner-agent client for the M5 gateway. It is distinct from both existing command
surfaces:

- `hs` remains the self-contained friend-facing invite/chat/usage client.
- `src/homeserver/cli.ts` remains the box-local operator and administration CLI.
- `m5` is the secret-safe client substrate for Claude, Codex, and shell automation.

MCP remains the discoverable agent protocol. `m5 mcp` is a stdio-to-HTTP bridge, not another MCP
server implementation: gateway-backed MCP calls are forwarded to the fixed gateway `/mcp` route.
The optional `build_run` tool is the exception: it is a local client bridge tool, enabled only by
`~/.config/m5/build.json`, and runs the isolated offline-first worker without gateway routing or
inference. See the [remote build guide](m5-remote-build.md) for its contract and limits.

## Installation and versioning contract

The `m5` executable ships in the same npm package as `hs`. The npm registry's latest published
version was `1.3.7` when checked on 2026-09-23. Version `1.3.8` exists in repository source but
is not published to npm. Install the reviewed `1.5.3` package only after publication:

```bash
npm install --global gille-inference@1.5.3
m5 --version
```

`gille-inference@1.0.0` is the existing public `hs`-only package. The initial M5 client was
prepared as `1.1.0` but was never published; `1.2.0` added the required content-free adoption
reporting contract as the first public M5-capable version. `1.2.1` kept that surface and added
the structured `list_models` blind-context discovery contract. Version `1.3.0` adds guided
owner-agent profile provisioning. Version `1.3.2` adds one bounded, idempotent transport retry for
terminal `code_loop_result` retrieval. Version `1.3.3` requires the gateway's bounded
`writable-v1` result contract and rejects older unscoped terminal results. Version `1.3.4`
requires bounded global turn accounting, explicit completion state, and check skip reasons.
Version `1.3.5` adds a bounded `--timeout-ms` option for direct `m5 ask` calls.
Version `1.3.6` introduced the v9 organic schema-grounding result contract and redacted
discovery-failure diagnostics for the historical v9 rollout. Version `1.3.8` is a source release:
it retains those contracts and preserves an optional execution feedback
handle in successful structured results, with a direct command for submitting the reviewer's
exact usefulness judgment. Its `code_loop` client rejects v8 results; v8 clients likewise reject
v9 results. Version `1.4.1` narrows doctor success to MCP catalogue reachability and makes
connector diagnostic codes visible even in MCP hosts that hide JSON-RPC error data. `1.4.1`
also returns process exit code 0 when `doctor` reports `mcp_reachable`; the source-only `1.4.0`
client incorrectly returned 1 despite a successful catalogue check. Coordinate the
installed client and gateway switch while code-loop callers are idle.
Version `1.5.0` adds the credential-independent offline `m5 build` SSH client and optional local
`build_run` MCP tool. Remote builds require local Python 3, Git and OpenSSH; inference commands
remain Node-only. New Python dirfd filesystem checks refuse links, forbidden/ignored files and
unsafe artifact destinations; builds never send workspace bytes to the inference gateway.
Version `1.5.1` names the gateway's host-memory refusals and local build refusals (#357); see
"Memory refusals and build_run errors" below. Existing MCP bridge processes
must reconnect/restart to load the new client code; changing the executable on disk does
not update a running process. A package version check alone is not a harness smoke test.
Version `1.5.3` adds read-only `m5 build status`/MCP `build_status` and consumes low-space
diagnostics. The separately approved worker rollout enables those status/refusal records and
seven-day idle target eviction, while preserving older clients' healthy build protocol.
Version `1.5.2` adds doctor compatibility diagnostics for the gateway's result contract and
bundled client version. A known mismatch reports `status: "degraded"` and a nonzero doctor exit;
missing metadata remains an older-gateway `unknown` compatibility result. Doctor never recommends
downgrading a newer installed client. An upgrade pin is advisory until `--check-latest` confirms
that exact version is published; only then does the output include an executable install command.
Rollback is a paired return to the prior accepted gateway revision and client `1.3.6`, with
gateway verification and harness rechecks. Readers predating this measurement repair do not
consume the evidence bundle v2 overflow table, so reader coverage for affected rollback windows
is unknown; follow the [measurement repair guidance](m5-agent-adoption-measurement.md) and mark
that coverage explicitly. A rollback does not require changing package publication state.

Deploy note: a gateway that serves structured `list_models` discovery must preserve the published
`m5 1.2.0` wire contract by omitting `structuredContent` for the `m5-cli/1.2.0` user-agent.
`m5 1.2.1+` and other MCP callers may receive the structured object.

`m5 --version` emits structured JSON. `claude-config` integrations must:

1. Pin an exact accepted `gille-inference` client version rather than `latest`.
2. Verify the emitted `m5` version before changing an MCP registration.
3. Register only the executable and non-secret profile/path selector arguments.
4. Put no bearer, `Authorization` header, credential environment variable, or private locator in
   the harness configuration.
5. Upgrade the pinned version only after this repository's client tests and the target harness
   smoke test pass.

A public-path Claude registration has this data shape:

```json
{
  "command": "m5",
  "args": ["--profile", "claude", "mcp"]
}
```

For a private-network-only registration, append `--private` (or `--endpoint private`). For
Tailscale-first routing with automatic pre-response failover to the public HTTPS tunnel when
off-Tailnet (INFER-769 / INFER-776), append `--endpoint auto` (or `--auto`):

```json
{
  "command": "m5",
  "args": ["--profile", "claude", "--endpoint", "auto", "mcp"]
}
```

The private locator still comes from the local `m5` profile file; it is not copied into harness
configuration or diagnostic output. Without a route flag (or with `--public` / `--endpoint public`),
MCP and OpenAI commands use the profile's public HTTPS origin only. With `--private` /
`--endpoint private`, they use only the configured private origin (failing closed if unconfigured,
with no silent public fallback). With `--auto` / `--endpoint auto`, dual-URL profiles try
`privateGatewayUrl` first and fail over to the HTTPS `publicGatewayUrl` only on pre-response
transport errors (every HTTP response — including 401/403/429/5xx — remains fail-closed, and
single-URL profiles use `publicGatewayUrl` directly). `m5-auth --env` is a separate on-machine
helper: its non-tailnet URL may be a direct IP origin and must not be interpreted as the profile's
Cloudflare route. `m5-auth --env --tailnet` emits its explicit tailnet origin.

The npm package is the versioned distribution authority. The gateway's unauthenticated `/hs`
download remains the single-file `hs` client and does not serve or version `m5`.

## Profile configuration

The non-secret configuration lives at `~/.config/m5/config.json`:

```json
{
  "version": 1,
  "profiles": {
    "claude": {
      "publicGatewayUrl": "https://inference.example.com",
      "privateGatewayUrl": "http://inference-node:8080"
    },
    "codex": {
      "publicGatewayUrl": "https://inference.example.com",
      "privateGatewayUrl": "http://inference-node:8080"
    }
  }
}
```

The URLs above are examples. `publicGatewayUrl` must use HTTPS. HTTP is accepted only for the
explicit `privateGatewayUrl` path selected with `--private`; HTTPS also works there. These are the
only two allowed profile fields: credential-like and unknown fields are rejected rather than
ignored. Keep private locator files local and out of Git.

On macOS, the credential lives in Keychain under service `gille-inference`. Accounts are
derived mechanically from the selected profile:

| Profile | Keychain account |
|---|---|
| `claude` | `gateway-agent-claude` |
| `codex` | `gateway-agent-codex` |

This makes the two least-privilege credentials independently revocable. Provisioning and rotation
remain owner-attended operator actions. This client's guided provisioning command mints a fresh
`owner` / `agent` credential only through the fixed live gateway path described below; the
repository and client configuration never contain bearer values.

On Linux, the same profile resolves a protected file at
`~/.config/m5/credentials/gateway-agent-<lowercase-profile>`. The operator provisions a dedicated
credential through an approved channel; no token input or provisioning command is
added here. An on-box agent account that should only delegate small leaves gets an `owner` /
`ask` credential (`keys mint --tier owner --scope ask`, INFER-450): MCP `ask`, `list_models`,
`model_status` and `tokenize` only, with no `code_loop`, `/delegate`, `ask.files`, ordinary `/v1`
inference, or admin/residency route; use an `agent` credential only where `code_loop` is intended. Always mint `ask` keys with `--models` and `--credits`/quota limits: they are owner tier, so their prompts enter owner content logs and get owner-priority admission. Before rolling the gateway back below this version, run `keys revoke --scope ask --confirm` (older builds would read the row as owner `inference`). The [Linux credential contract](../client/README.md#managed-linux-agent-credentials)
defines ownership, modes, size, symlink and hardlink checks. Missing and unsafe files fail closed
before gateway access, with locator-free diagnostics and no fallback to another profile or store.
The explicit `doctor --check-latest` option can still query the public package registry without credentials.
`doctor`, direct commands and the stdio MCP bridge use the same platform-selected store.
Local credential failures report `auth_layer: "profile_file"` on Linux; macOS keeps
`profile_keychain`. Unsupported platforms report `profile_credential` and fail closed.
File rotation requires reconnecting long-lived clients, which cache a successfully resolved
credential in memory. The macOS guided `provision` flow below is not a Linux installer.

### Guided provisioning

Client version 1.3.0 adds a macOS owner-attended provisioning command for a new
profile:

```bash
m5 --profile pi \
  --public-gateway-url https://inference.example.com \
  --m5-host magnus@m5 \
  provision
```

It validates and writes only the profile's public HTTPS URL, checks that the
profile-specific Keychain item is absent, and then calls the fixed SSH operator
path that enters the live `home-gateway.service` mount namespace before minting
an `owner` / `agent` credential. The bearer travels only from that process's
stdout to the local Keychain prompt over stdin; it is neither returned by the
CLI nor accepted in command arguments, environment variables, or config.

The command refuses an existing Keychain item or a public-URL mismatch; it does
not guess whether the corresponding remote credential should be rotated or
revoked. If Keychain persistence fails after a mint, it makes a bounded attempt
to revoke that exact new alias and emits a redacted failure result. A completed
command emits only the structured `m5 doctor` outcome.

`--profile` is mandatory. There is no implicit shared/default account, bearer environment
variable, bearer argv flag, or credential field in client config.

### Deployment environment

For an owner-attended gateway deployment, load the deploy script's environment into the current
shell with this exact invocation:

```bash
eval "$(m5 --profile codex deploy-env --auth-helper "$HOME/.local/bin/m5-auth")"
```

`deploy-env` emits shell source specifically for that outer `eval`; do not run it merely to print
the source. The required `--auth-helper` must be an absolute path; the source shell-quotes it and
does not inspect, execute, or attest that file until the outer shell evaluates the output. The
source first evaluates the selected helper with `--env --tailnet`, copies its `M5_API_KEY` into the
deploy script's `HOMESERVER_OWNER_KEY`, and immediately unsets `M5_API_KEY`. It derives
`DEPLOY_HEALTH_TAILNET_URL` and `DEPLOY_CAPABILITY_URL` from the authenticated helper's
`M5_GATEWAY_URL`. It also exports `DEPLOY_PUBLIC_HTTP_URL` and `DEPLOY_PUBLIC_HTTPS_URL` from the
selected profile's validated `publicGatewayUrl`, so neither a live public hostname nor a private
tailnet locator needs to be committed or hardcoded in the client.

The command reads and validates the selected non-secret profile but does not resolve its Keychain
credential and never emits a bearer. `--private` is rejected: the tailnet endpoint and credential
belong to `m5-auth --env --tailnet`, while the profile supplies only the public verification
origin. `--auth-helper` is valid only with `deploy-env`; relative paths are rejected. Generated
literal origins are shell-quoted before emission. The source clears prior values for every variable
it owns and stops before exporting a partial environment when the helper cannot produce a non-empty
credential. Treat the output as executable shell source: never print or save it, and do not enable
shell tracing while evaluating it. Any path integrity attestation remains the launcher's
responsibility.

## Commands

Except for the `deploy-env` shell-source command above, every automation command writes one JSON
value to stdout. Errors are JSON on stderr. Prompts and inline seed files are supplied as bounded
JSON on stdin so they do not require shell quoting.

```bash
m5 --profile codex doctor
m5 --profile codex models

printf '%s' '{"model":"mellum","prompt":"Classify this bounded input."}' \
  | m5 --profile codex ask

printf '%s' '{"model":"mellum","prompt":"Classify this bounded input."}' \
  | m5 --profile codex --timeout-ms 90000 ask

printf '%s' '{"harness":"codex_cli","execution_mode":"code_loop","traffic_purpose":"organic","result":"not_attempted","deterministic_check":"not_run","reviewer_usefulness":"not_reported","fallback_reason":"m5_auth_unavailable","eligible_opportunities":1}' \
  | m5 --profile codex adoption report

printf '%s' '{"feedback_handle":"01234567-89ab-cdef-0123-456789abcdef","usefulness":"pass"}' \
  | m5 --profile codex feedback submit

printf '%s' '{
  "instruction": "Update the supplied seed file and run its focused check.",
  "files": [{"path":"src/example.ts","content":"export const value = 1;\n"}],
  "check_cmd": "npm test",
  "writable": ["src/**"],
  "protected": ["package-lock.json"]
}' | m5 --profile codex code run

m5 --profile codex code status cl-example
m5 --profile codex code result cl-example
```

For `unit-test-gen`, the v9 gateway requires `schema_checks`: an array of 1–8 named,
owner-authored behavioral commands, such as
`[{"name":"usage-schema.reference","command":"python3 -m unittest suite.py"}]`.
Seed the trusted reference implementation, protect it, and permit edits only to the generated
test file. Also check that the suite rejects deliberately incorrect implementations; running
`py_compile` alone or accepting an empty test suite is not meaningful schema verification.
The gateway cannot infer oracle quality from a command string. Each oracle must return zero
only when its intended behavior was verified, including treating infrastructure failures as
failures rather than successful mutant rejection.

`schema_grounding.state` is separate from `check` and run completion. Failed or skipped
grounding withholds the diff and assistant summary, while named diagnostics remain available.
The paired client rejects terminal results missing the v9 grounding structure, including
failed/skipped results carrying a diff. This source change requires a coordinated client/gateway
rollout; it does not establish that the installed client or production gateway has been updated.

`m5 ask` returns structured JSON:

```json
{
  "model": "mellum",
  "text": "answer text",
  "finish_reason": "stop",
  "truncated": false,
  "metered": true,
  "usage": {
    "prompt_tokens": 12,
    "completion_tokens": 34,
    "total_tokens": 46,
    "reasoning_tokens": null,
    "cache_creation_input_tokens": null,
    "cache_read_input_tokens": null
  }
}
```

If the backend ends with `finish_reason:"length"`, `m5 ask` still returns the same JSON shape,
but with `truncated:true` and `metered:true`, so automation can retry with a higher `max_tokens`
instead of treating an empty or partial answer as a normal completion. The CLI preserves its
current exit semantics: truncation still exits `0` with structured JSON, while ordinary tool
errors still exit `1` with a redacted stderr JSON envelope. Truncation is already billable on the
first call, and any retry is a new metered request. Usage fields remain content-blind; the client
accepts `null` usage, derives `total_tokens` only when prompt+completion counts are both valid,
and nulls malformed negative or fractional counters instead of trusting them.

Direct `m5 ask` applies a 30,000 ms single-request timeout by default, covering response-body
consumption. `--timeout-ms <integer>` selects a bounded alternative from 1,000 through
600,000 ms for that one call; missing, duplicate, fractional, non-numeric, and out-of-range
values are rejected before config or credential access, and the flag is rejected with every
other command. The library boundary (`createM5Client({ timeoutMs })`) enforces the same range.
A longer client bound does not raise server caps or guarantee completion — an exceeded bound
still returns the structured `timeout` error — and the value never enters MCP arguments,
profile config, environment, logs, or telemetry.

`code run` starts the server-side async job, polls it, and returns the terminal structured result,
including the unified diff and verification evidence. It can use `"wait": false` to return the
start response for later `status`/`result` calls. It never applies the diff, writes into a live
checkout, or treats client defaults as sandbox enforcement. The gateway's OS cage, input
validation, enforceable writable scope (seeded-only when omitted), protected paths, caps, and
diff-only result remain authoritative. Scope-rejected paths are returned as `scope_violations` and
never contribute bytes to the delivered diff. `completion_state` distinguishes a clean finish from
an unfinished terminal result; `telemetry.failure_kind` identifies the cap and `check.skip_reason`
explains a skipped owner check. A scope-clean cap-exceeded patch still receives the separately
budgeted owner check.

`adoption report` returns a content-free telemetry acknowledgement. `retention: "retained"` means
the observation was stored; `retention: "aggregated"` means the daily telemetry cap was reached
but the observation was preserved in a bounded aggregate; and `retention: "dropped"` means the
telemetry write was refused. A cap acknowledgement uses `reason: "telemetry_daily_cap"`,
`retry_telemetry: "next_utc_day"`, and `inference_availability: "unaffected"`: do not retry that
telemetry write during the day, but continue eligible `ask` and `code` work. The client maps the
legacy `daily_capacity_reached` response to this scoped dropped form during rolling upgrades.

When an organic `ask` or `code` execution returns an optional `feedback_handle`, a reviewer can
submit one exact `pass`, `partial`, `redo`, or `wrong` judgment with `feedback submit` after
inspecting that real result. The first submission returns `{"kind":"recorded"}` and an identical
repeat returns `{"kind":"unchanged"}`. This is an exact execution-feedback overlay: it is
separate from the coarse `adoption report` acknowledgement and from reviewer-usefulness fields
in adoption evidence, and it does not mutate either record. The client never infers usefulness
from structural verification, output presence, or any other automatic signal; use the same named
profile that ran the execution.

## Doctor states

`m5 doctor` checks, in order:

1. profile-specific credential availability (Keychain on macOS; protected file on Linux);
2. gateway reachability and authenticated identity;
3. `owner` plus `agent|admin|ask` route scope;
4. visibility of `list_models`, `ask`, all three `code_loop_*` tools, and `record_adoption_evidence`
   (for an `ask`-scope key: only `list_models`, `ask`, `model_status`, and `tokenize`);
5. a content-free `list_models` call for **model discovery only**;
6. identity, tool, and discovery parity between configured public and private paths; and
7. unless `--no-inference` is passed, one bounded synthetic `ask` (16-token cap, 10-second timeout,
   single attempt, no retries, `require_resident: true`) on the selected route (default `public`,
   or `private` with `--private`) when the gateway advertises `ask.inputSchema.properties.require_resident`
   and `model_status` confirms a non-backed-off model is already `resident`.

Scope and required-tool validation are reported independently of model discovery. For example, a
route with the wrong scope or an incomplete tool surface remains `wrong_scope` or `missing_tools`
even when its `list_models` call is unavailable; `model_discovery` still records that catalogue
failure.

The default inference probe never loads or swaps a model: it requires the gateway to advertise
`require_resident` (boolean) on `ask`, sends `require_resident: true` so the gateway re-checks
residency after admission, never selects a model in active backoff, and skips both `model_status`
and `ask` when `--no-inference` is passed. A server `not_resident` refusal maps to `not_checked`
with `reason: "no_resident_model"`. It uses the normal authenticated `/mcp` `ask` path with
`traffic_purpose: "synthetic"`; normal authorization, admission, quotas, and credits apply.
Prompt, answer text, credentials, and the auto-selected model ID are never printed.

When the probe executes:

```json
{
  "status": "mcp_reachable",
  "client_version": "1.6.1",
  "health_scope": "mcp_catalogue_and_inference_probe",
  "model_discovery": { "public": "available", "private": "available" },
  "inference": { "public": "succeeded", "private": "not_checked" },
  "inference_probe": { "status": "succeeded", "route": "public", "checked_at": "...", "elapsed_ms": 120 },
  "endpoints": { "public": "healthy", "private": "healthy" }
}
```

When the probe fails, `status` is `degraded`, top-level `diagnostic_code` is
`inference_probe_failed` (when no earlier diagnostic code is set), `health_scope` is
`mcp_catalogue_and_inference_probe`, `inference.<route>` is `failed`, and `inference_probe` carries
an allowlisted `diagnostic_code` (and numeric `http_status` when available, e.g. 502/503). When the
probe does not run, `health_scope` stays `mcp_catalogue_only`, `inference.<route>` stays
`not_checked`, and `inference_probe.reason` is `no_resident_model`,
`probe_unsupported_by_gateway`, `model_status_not_advertised`, `residency_unavailable`,
`residency_scan_truncated`, `route_not_configured`, or `opted_out`. `residency_unavailable` and
`route_not_configured` set `status: "degraded"` (with matching `diagnostic_code` when unset) and
exit `1`; `no_resident_model`, `opted_out`, `probe_unsupported_by_gateway`,
`model_status_not_advertised` and `residency_scan_truncated` remain `mcp_reachable` and exit `0`
(inference was not verified either way).

`model_discovery` is `available`, `unavailable`, `not_advertised`, or `not_checked`; it describes
only the catalogue route. Public/private parity compares a SHA-256 digest of each route's sorted
allowed model IDs internally; the IDs and digest are not returned by doctor. A
`model_discovery_unavailable` status identifies a failed catalogue check and must not be read as a
failed or successful inference result.

When `list_models` fails, the profile doctor keeps top-level `status` and
`diagnostic_code` as `model_discovery_unavailable`. An additive `discovery_failure`
object identifies the failing `endpoint` (`public` or `private`) and retains an
allowlisted `diagnostic_code`, plus `failure_layer`, `retryable`, and numeric
`http_status` when available. Unknown metadata falls back to the generic discovery
code; raw errors and upstream remediation are never forwarded. Known transport
diagnostics include the client's fixed recovery guidance. Gateway discovery does
not confirm inference readiness, and the standalone profile doctor still cannot
inspect the interactive host connector session.

Doctor also returns sanitized per-route `gateway` metadata and a `compatibility` enum. Each route
is `ok`, `client_outdated`, `gateway_outdated`, `incompatible`, or `unknown`; a known mismatch
changes the overall status to `degraded` and the CLI exits nonzero. Missing metadata remains
`unknown` for older gateways. An upgrade pin is advisory until `--check-latest` confirms the exact
version is published; only then is an executable install command included. A newer installed
client never receives a downgrade command for an older gateway.

### Memory refusals and build_run errors (1.5.1)

The gateway refuses an `ask` that would start a model the host cannot afford with two 503-class
causes. A gateway that includes the failure cause in the result's `_meta`
(`{ m5_code, retryable?, retry_after_seconds? }`) is read directly. An older gateway sends only
`isError:true` and fixed text, so there the client recognises the gateway's own sentences. Anything
else stays a plain `tool_error`:

| Client `code` | Meaning | `retryable` | Delay |
| --- | --- | --- | --- |
| `insufficient_memory` | Not enough host memory to start the model right now | `true` | `retry_after_seconds` when the message names one |
| `memory_admission_unavailable` | The host cannot approve the start; the operator must fix it | `false` | none (retrying will not help) |
| `server_busy` | Gateway admission is saturated; nothing ran and nothing was billed | `true` | `retry_after_seconds` from `_meta` |

`server_busy` is read only from `_meta` (INFER-242), and its `request_id` is kept. It is a gateway
answer, so it is distinct from a connector or gateway transport failure on an earlier attempt. A
transport failure before any gateway response carries no `request_id`: the client does not invent
one, so an initial transport timeout and its retry cannot share a correlation id.

`m5 ask` prints these in its normal error object. The MCP bridge forwards the `ask` result
unchanged and adds `_meta: { m5_code, retryable, retry_after_seconds? }` when the gateway did not
send it itself. The `hs` CLI labels the
direct-HTTP `503` by its error code instead of always "Server busy".

`build_run` over MCP returns the build client's own refusal as a JSON-RPC error whose
`data.m5_code` is `build_macos_only`, `build_invalid_request`, `build_timeout`,
`build_worker_failure` or `build_protocol_error`, plus `invalid_args` as before. Those messages are
fixed sentences written by the build client. Any other local failure is reported as `build_failed`
with one fixed message: its real text (for example a filesystem-helper diagnostic) can contain a
local path, so it is shown only by the `m5 build` CLI in the user's own terminal. Remote worker
text is never forwarded.

Retryability for the two memory codes is fixed by the code, not taken from the peer, and a retry
delay above one day is treated as not given, on every surface.

For example, a refused private connection is reported with
`discovery_failure: { endpoint: "private", diagnostic_code: "connection_refused",
failure_layer: "gateway_transport", retryable: true, remediation: "..." }`, while
the public discovery result remains `available` and inference remains `not_checked`.
The stdio bridge labels its own transport failures `connector_transport`; this
does not make the standalone profile probe connector-aware. Successful discovery
and credential-recovery results do not acquire a `discovery_failure` field.

Its top-level `status` also distinguishes:

- `missing_credential`
- `credential_timeout`
- `credential_unavailable`
- `rejected_credential`
- `network_failure` (the backwards-compatible status for transport failures)
- `unavailable`
- `timeout`
- `busy`
- `backend_failure`
- `model_discovery_unavailable`
- `wrong_scope`
- `missing_tools`
- `unexpected_tools` (an owner `ask` key whose catalogue advertises any tool outside the ask set)
- `path_parity_failed`
- `mcp_reachable`

`diagnostic_code` and `http_status`, when present, are content-free transport/catalogue details.
No token or endpoint locator is included in the result. For `missing_credential` and
`rejected_credential`, `remediation` is always replaced with the canonical, redacted
owner-attended Keychain recovery action before either CLI JSON or bridge JSON-RPC serialization;
arbitrary upstream remediation text is never forwarded.

`m5 1.2.0` added the direct, content-free `adoption report` command and requires the reporting tool
for a healthy doctor result. A generic `1.1.0` stdio bridge can still pass an MCP tool call through
when a compatible server exposes it, but it does not provide the direct report command or this
doctor parity check. `m5 1.2.1` keeps that requirement and additionally expects the structured
`list_models` discovery contract when the gateway identifies it as a `1.2.1+` client;
`1.2.1` is therefore the minimum client version for integrations that use adoption measurement or
blind-context discovery. Guided provisioning requires at least `1.3.0`; new exact pins should use
the current accepted version shown above.

## Transport and redaction behavior

The bridge accepts one newline-delimited JSON-RPC message at a time. It preserves the MCP session
identifier returned by `initialize`, accepts notification `202`/empty responses without emitting
stdout, rejects malformed input and upstream envelopes locally, bounds each HTTP request through
response-body consumption, and continues serving later messages after a failed request. A stale
HTTP MCP session (`404`/`410`) is retried once without the session identifier.

Connector failures are returned as redacted JSON-RPC error data. The visible error message also
contains a closed, locator-free `diagnostic_code`, `failure_layer`, and `retryable` summary for
MCP hosts that do not display JSON-RPC error data:

- `failure_layer` distinguishes `connector_transport`, `gateway_health`, and `authentication`.
- `diagnostic_code` distinguishes `dns_failure`, `connection_refused`, `route_unreachable`,
  `connection_reset`, `connect_timeout`, `tls_failure`, the residual `network_failure`, and
  `gateway_http_error`. A public Cloudflare HTTP 530 page with error 1033 becomes
  `cloudflare_tunnel_unavailable`: Cloudflare could not find a healthy `cloudflared`
  connector. Other Cloudflare 530 pages become `cloudflare_origin_unresolved`, without
  guessing the 1xxx cause. HTTP 502 states that an upstream route failed and the specific
  cause remains unknown. The response body is never echoed.
- An `ask` or `ask_batch` that reaches the client's own timeout is followed by one `model_status` call and one `ping` on
  the same route (at most 3 s). If the gateway itself answers it, the error is not a transport failure:
  `diagnostic_code` is `gateway_busy` (no free slot for the call, calls queued, or exclusive maintenance) with
  `retry_after_seconds`, or `response_timeout` when there is room, for example while a model loads. The
  layer is `gateway_health`, and the message gives slots and queue. `m5_code` stays `timeout`, because the
  call may still run: check `caller_key_in_flight` and `caller_key_queued` first
  (always 0 for a shared static key). Such an `ask` is not
  sent again to the fallback route. If neither gets an answer, the rules below apply (INFER-806).
- A timeout before HTTP headers identifies the selected public or private route and states that
  its exact cause is unknown. A timeout after headers warns that the operation may have been
  accepted, so callers should check status before retrying. If the private tailnet probe is
  definitively down, the bridge preserves `local_tailnet_unavailable` and Tailscale recovery.
- `retryable` and a fixed locator-free `remediation` tell the caller whether to retry the same
  operation and then run the selected profile's `m5 doctor` check.

For `code_loop_result` only, the stdio bridge consumes the first retryable transport or
gateway-health failure and repeats the identical read-only JSON-RPC call once with the same durable
work id. No other tool call receives this automatic retry. If the bounded retry also fails,
`result_recovery` reports `status:"retry_exhausted"` and `automatic_retries:1`. Its action is
`retry_same_work_id` when the final error remains retryable, otherwise
`follow_error_remediation`; the final error category and remediation remain authoritative. This
distinguishes a failed automatic recovery from the gateway's structured `unknown work_id` and
`terminal result unavailable after restart` tool results. Those two durable-state outcomes pass
through without a transport retry.

The standalone doctor exercises the configured public/private profile paths; it cannot inspect an
interactive host connector session and continues to report that boundary explicitly as
`connector.status=unsupported`. Connector error data therefore names the connector layer while the
doctor independently distinguishes profile credential, gateway health, tool-surface, and path
parity failures. Neither surface returns an endpoint locator or transport exception text.

If `record_adoption_evidence` itself fails at the connector/transport layer, its error includes
`evidence_recovery: {status:"not_recorded", action:"retry_same_tool_call"}`. The bridge does not
echo or silently spool the report payload; the caller retains its already content-free request and
can replay that exact tool call after recovery. This makes the lost observation explicit and
recoverable without creating a new local identity/timestamp store.

The profile credential is captured inside the client process and used only to construct the outbound
HTTP `Authorization` header. It is never exported, passed to a subprocess, accepted from client
config/argv, printed, logged, or persisted as an artifact. Error paths discard upstream bodies and
redact bearer/token-shaped values, including Keychain subprocess failures and malformed upstream
JSON-RPC errors. Keychain lookup is itself bounded and distinguishes a missing item from timeout or
service failure. Authenticated HTTP requests use `redirect: error`, so the bearer is never
automatically forwarded to a redirect target.

`hs` remains a single-file, zero-dependency download served at `/hs`; importing the multi-file
agent library into it would break that installation contract. The narrower `m5-client.mjs` library
is shared by all `m5` commands and the stdio bridge so their route, timeout, session, tool-result,
and redaction semantics do not fork.

## Native reasoning through MCP

After an approved gateway rollout of #441, refresh the existing owner MCP connection and inspect
`tools/list`: `ask` should advertise `include_reasoning`. The generic stdio bridge already forwards
these arguments and structured results; no credential needs to be extracted from its configuration.
A direct `m5 ask` call needs client code containing the #441 result-normalization update; an older
client may discard the optional reasoning fields even when the server sends them.

For the same-call prompt, native reasoning, final answer and token evidence, make **one synthetic,
metered** `tools/call` through the working owner MCP connector, using these parameters:

```json
{
  "name": "ask",
  "arguments": {
    "model": "gpt-oss-120b",
    "prompt": "Du är en biljettkalkylator. En biljett kostar 149 kr. Tre biljetter får 15 procent rabatt på totalsumman. Vad blir slutpriset? Svara med exakt en kort mening på svenska, utan uträkning.",
    "max_tokens": 512,
    "traffic_purpose": "synthetic",
    "include_reasoning": true
  }
}
```

Use a reasoning model your existing key permits. Inspect `result.structuredContent` from this
single response: `reasoning_content` is the backend's raw reasoning text (or `null`), `text` is
the final answer, `usage` contains the backend token fields, and `reasoning_truncated` reports
the 16 KiB UTF-8 cap. Keep these alongside the exact synthetic prompt when demonstrating the
result. Do not label a later request for public calculation steps as the first call's trace.
A null reasoning field or token count is evidence of unavailable data, not a zero or an estimate.
A token-limit refusal retains the same paid partial result and is not silently retried.

For live verification, confirm the deployed revision separately with the deployment runbook, then
check that the final answer and native reasoning are separate. A second synthetic call with the
flag omitted must omit both reasoning fields. If the backend supplies no reasoning text, record
that limit rather than declaring live reasoning support proven. Do not copy a key from connector
configuration, change authentication, or rotate credentials for this example; a working MCP
connector is sufficient. No real M5 call is part of the source-only test suite.
