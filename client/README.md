# gille-inference clients

This package contains two deliberately separate zero-dependency clients:

- `hs` is the friend-facing invite, streaming chat, and usage client described below.
- `m5` is the profile-based owner-agent client and stdio MCP bridge, using macOS Keychain or
  protected Linux profile credentials.

The box-local operator CLI remains `src/homeserver/cli.ts`; neither packaged client replaces it.
The optional `m5 build` command is a separate SSH-based, offline-first remote build bridge, not a
gateway inference route; see the [remote build guide](../docs/m5-remote-build.md). All
`example.com` URLs below are reserved documentation examples; replace them with your deployment URL.

Requires Node 18+ (uses built-in `fetch`). The dependency-free package gate and runtime fixtures
run on Linux with Node 18 and 22 in CI. Windows support is not asserted here; see #266.

### Managed Linux agent credentials

On Linux, `m5` reads the selected profile from
`~/.config/m5/credentials/gateway-agent-<profile>` (lowercase profile name, no extension).
An operator must provision a dedicated minted `owner` / `agent` credential there through an
approved secret-safe channel. The client only reads the file; it does not mint, copy, repair,
chmod or rotate credentials. Do not use `hs login --key`, a bearer environment variable, or a
bearer in the profile configuration for this setup.

The file must be a regular, single-link, non-symlink file owned by the agent UID with mode
`0600`, at most 4096 bytes, containing one credential with an optional final newline. The
`credentials` directory must be owned by that UID with mode `0700`. The home, `.config` and
`m5` directories must also be owned by that UID and not writable by group or others; symlinked
homes or credential paths are refused. This protects against other UIDs, not other processes
running as the same agent UID. Protect the operating system's home-directory ancestry as usual.

The existing URL-only profile selects the authenticated gateway. BROKKR-165 supplies the
separate exact-destination network allowance; neither the file reader nor an allowance grants
admin/residency access. `m5 --profile codex doctor` checks credentials, gateway capabilities, and
one minimal synthetic `ask` on an already-resident model (never triggering a cold load or swap; pass
`--no-inference` to skip it). `m5 --profile codex mcp` uses the same reader for the stdio bridge.
Do not add `--probe-inference` without a valid evaluation mandate. The `provision` command remains
macOS-only.
Host provisioning, network application and a real bounded MCP classification are still required
for operational acceptance under INFER-450; source tests are not that evidence.

### Owner-client 1.5.x / 1.6.x compatibility

The 1.5.x and 1.6.x `m5` clients requires the gateway's v9 schema-grounding contract for `code_loop`.
Its doctor reports MCP catalogue reachability without calling metered inference and checks the
installed client against the gateway's advertised result contract; bridge errors
also repeat safe diagnostic codes in the visible message for MCP hosts that hide error data.
For minted owner agent/admin keys, `inference_observation` reports the last successful admitted
M5 inference recorded in the gateway's content-blind request log. It is global historical evidence,
not a public/private route probe: `inference` stays `not_checked` even when a timestamp exists.
Older gateways report `not_supported`; an unavailable or disabled log cannot establish that no
inference succeeded.
Coordinate the client and gateway upgrade: v8/v9 terminal results are deliberately not
interchangeable. Restart/reconnect long-lived MCP bridge processes after installing the
accepted package. The `hs` friend-facing API is unchanged. Publication, installation, and
gateway deployment are separate operations; source documentation does not prove any occurred.

`m5 doctor` keeps older gateways with missing compatibility metadata in the existing reachability
status, while a known contract or version mismatch reports `status: "degraded"` and exits nonzero.
It also checks the public, content-free `/healthz` code-loop transport field without a bearer.
`unavailable` reports degraded; a missing or invalid field reports `unknown`. This socket check
does not prove that the caged code loop or inference can complete.
It includes only validated gateway revision, client version, and result contract fields. Use
`m5 --profile <name> doctor --check-latest` only when an explicit registry check is needed; this
uses the fixed public npm endpoint and does not send credentials. An upgrade recommendation names
the exact gateway client pin and the installed rollback pin, but has no executable install command
until the registry check confirms that the gateway pin is published.

### Content-capture opt-out (1.6.0)

Version 1.6.0 adds the per-call "do not log content" opt-out (#487) for Restricted material.
Pass `--content-capture none` to `ask` or `code run`, or put `"content_capture": "none"` in the
input JSON (a conflicting value is rejected):

```bash
printf '%s' '{"model":"<model>","prompt":"<restricted task>"}' | m5 --profile codex --content-capture none ask
```

Before any content is sent, the client reads the live `tools/list` schema and refuses with
`content_capture_unsupported` unless the gateway advertises `content_capture` for that tool. An
older gateway would silently ignore the field and log the content. After the call, the client
requires the gateway's confirmation (`_meta.content_capture` for `ask`, `content_capture` on the
`code_loop_start` response). If the confirmation is missing, the client fails with
`content_capture_unconfirmed` instead of returning the result as suppressed. A confirmed `ask`
result carries `"content_capture": "suppressed"`. The stdio MCP bridge applies the same preflight
and confirmation to `ask` and `code_loop_start` calls that carry the argument. Calls without the
option are unchanged.

When honoured, the gateway keeps metadata only (model, timings, token counts, outcome). A
suppressed `code run` result is held only in gateway memory: after a gateway restart,
`code result` reports it as unavailable. Gateway routes that cannot honour the option refuse
it. See the gateway contract's *Per-call content-capture opt-out* section for exactly what is
and is not recorded. Use 1.6.0 against a gateway that advertises `content-capture-none-v1` in
`GET /portal/me`. A gateway advertises it only when its exposure fingerprint key is provisioned.
Against an older or unprovisioned gateway, only calls that request the opt-out are refused.

### Reliability diagnostics (1.5.5)

Version 1.5.5 lets the content-free code-loop transport check wait up to 3.5 seconds
(within the caller's timeout), accommodating `/healthz`'s bounded peer check. It remains separate
from inference readiness. `code run` accepts optional `caps.total_wall_s` (90–900 seconds) only
when the live gateway schema advertises that budget; otherwise it refuses before sending the
seed files. The shared budget reserves 75 seconds for cleanup. A 180-second request therefore
allows up to 105 seconds of admission, coding and verification. Its terminal result reports
`execution.whole_job`; its `observed_before_persistence_ms` excludes final synchronous
persistence. External dispatch-to-terminal timing and proved cleanup are required for acceptance.
Omitting the field preserves the separate engine/check limits.

### Tailscale-first failover (`--endpoint auto` / `--auto`, INFER-776)

Pass `--endpoint auto` (or `--auto`) to `m5 mcp`, `m5 models`, `m5 ask`, `m5 code`, `m5 feedback`,
`m5 adoption`, or `m5 review` to prefer `privateGatewayUrl` over Tailscale when configured and fail
over cleanly to the HTTPS `publicGatewayUrl` on pre-response transport errors (off-Tailnet). Any
HTTP response (including `401`/`403`/`429`/`5xx`) stays fail-closed without failover; single-URL
profiles route directly to `publicGatewayUrl`, and `--public` / `--endpoint public` or `--private` /
`--endpoint private` pin a single route explicitly.

### Default doctor inference probe (1.6.1)

The default `m5 --profile <name> [--public|--private] doctor` runs one minimal synthetic `ask`
(16-token cap, 10-second bound, single attempt, no retries) with `require_resident: true` on the
selected route (default `public`) only when the gateway advertises `require_resident` in the `ask`
input schema and `model_status` confirms a non-backed-off model is already `resident`, so the
gateway re-checks residency after admission and never triggers a cold load or swap on the serial
GPU. A server `not_resident` refusal maps to `not_checked` with `reason: "no_resident_model"`. On
success, `health_scope` widens to `mcp_catalogue_and_inference_probe` and `inference.<route>` is
`succeeded`; on failure, top-level `status` is `degraded` with
`diagnostic_code: "inference_probe_failed"`, `inference.<route>` is `failed`, and
`inference_probe.diagnostic_code` (plus `http_status` when present) records the safe cause. The
auto-selected model ID, prompt, and answer text are never echoed. If no model is resident, the
gateway does not advertise `require_resident`, `model_status` is not advertised, residency cannot
be observed, the catalogue scan hits its 16-model cap, the selected route is unconfigured, or
`--no-inference` is passed, `health_scope` stays `mcp_catalogue_only`, `inference.<route>` stays
`not_checked`, and `inference_probe.reason` reports `no_resident_model`,
`probe_unsupported_by_gateway`, `model_status_not_advertised`, `residency_unavailable`,
`residency_scan_truncated`, `route_not_configured`, or `opted_out`. `residency_unavailable` and
`route_not_configured` set `status: "degraded"` (exit 1); `no_resident_model`, `opted_out`,
`probe_unsupported_by_gateway`, `model_status_not_advertised` and `residency_scan_truncated` stay
`mcp_reachable` (exit 0) because inference was not verified either way. Its historical inference timestamp remains global past
activity, not current route readiness. To target a specific model explicitly, choose `--public` or
`--private` and pass `--probe-inference MODEL`; this makes one fixed 16-token `ask` on that route
with a 30-second bound. Normal admission, quotas, and credits apply, and answer text is not
returned. The client is distributed as a local tarball, not an npm release. See the
[reliability diagnostics guide](../docs/reliability-diagnostics.md) for probe semantics,
`model_status`, temporary backoff, incident-window access, and evaluation guidance.

## Install

```bash
npm install -g gille-inference
```

Or zero-install with npx:

```bash
npx --package gille-inference hs ask "What is the capital of France?"
```

Alternatively, download directly from the gateway:

```bash
curl -fsSL https://inference.example.com/hs -o ~/bin/hs && chmod +x ~/bin/hs
```

## Quickstart

```bash
# 1. Redeem your invite code — saves credentials to ~/.config/hs/config.json
hs redeem inv_xxxxxxxxxxxxxxxx

# 2. List the models your key may use
hs models

# 3. Ask a question (streams tokens as they arrive)
hs ask "What is the capital of France?"
hs ask -m qwen3.5-35b-a3b --system "You are a code reviewer." "Review this: ..."

# 4. Check your tier, allowed models, and credit usage
hs usage

# 5. Show stored credentials
hs whoami
```

## How it works

`hs ask` calls `POST /v1/chat/completions` with `stream: true`. `hs models` calls `GET /v1/models`. `hs usage` calls `GET /portal/me`. The gateway is plain OpenAI-compatible — you can swap `hs` for any OpenAI SDK at any time by pointing it at `https://inference.example.com/v1`.

## More

Your deployment's root URL serves the portal, invite flow, and client documentation.

## Owner-agent `m5` client

`m5` requires a named profile and resolves its credential internally from macOS Keychain. It has
no bearer-token environment variable, config field, or argv flag. Public profiles require HTTPS;
HTTP is accepted only for an explicitly selected private endpoint, and redirects fail closed.

```bash
m5 --profile codex doctor
m5 --profile codex models
printf '%s' '{"model":"mellum","prompt":"Summarize this."}' | m5 --profile codex ask
m5 --profile codex mcp
```

`m5 ask` prints structured JSON including `finish_reason`, explicit `truncated`, and content-blind
`usage`. A token-limit finish returns `truncated:true` so scripts can retry with a higher
`max_tokens` instead of mistaking an empty or partial answer for a clean completion.
A direct ask applies a 30,000 ms single-request timeout by default; `--timeout-ms <integer>`
selects a bounded 1,000–600,000 ms alternative for that call only:

```bash
printf '%s' '{"model":"mellum","prompt":"Summarize this."}' \
  | m5 --profile codex --timeout-ms 90000 ask
```

A longer client bound does not raise server caps or guarantee completion.

With a gateway and client containing #441, owner callers may add `"include_reasoning":true` to
an `ask` input. The JSON result then preserves separate `reasoning_content` and
`reasoning_truncated` fields; missing native data is `null`, and the gateway caps the text at
16 KiB of UTF-8. Defaults omit both fields. The generic MCP bridge passes the same input and
structured output without changing the final-answer text. See the
[synthetic MCP example](../docs/m5-agent-client.md#native-reasoning-through-mcp); no credential
export is needed and reasoning-token usage must never be inferred from the text.

For a real owner execution, set `traffic_purpose` to `organic` in the `ask` or code request.
The structured `ask` or `code_loop_result` output may then include a `feedback_handle`. After
reviewing the real result, submit one exact usefulness judgment with the same profile that ran it:

```bash
printf '%s' '{"feedback_handle":"01234567-89ab-cdef-0123-456789abcdef","usefulness":"pass"}' \
  | m5 --profile codex feedback submit
```

The command sends only the selected usefulness value and returns `recorded` or `unchanged`.
Usefulness is supplied by the reviewer after execution; the client never infers it from
structural verification or other automatic signals.

The MCP bridge returns stable, redacted transport diagnostics (`failure_layer`,
`diagnostic_code`, `retryable`, and fixed remediation) for DNS, routing, connection, TLS, timeout,
gateway-health, and authentication failures. Three local layers name failures before any
network access: `public_route_unconfigured` / `private_route_unconfigured` (the profile has no route — configure it, never
substitute loopback), `local_tailnet_unavailable` (private path with the tailnet down —
start Tailscale, then rerun doctor), and the already-emitted `connector_transport`. A missing
profile routes to the secret-safe provision flow. Adoption reports return a scoped acknowledgement:
`retention: "retained"` means the row was stored, `retention: "aggregated"` means the bounded
telemetry cap was reached but the observation was folded into a safe aggregate, and
`retention: "dropped"` identifies a telemetry-only refusal. A telemetry cap is never an M5
inference limit: `inference_availability: "unaffected"`, and only the report should wait until
the next UTC day. A connector/transport failure spools the content-free report locally under
`~/.config/m5/adoption-spool/` (redacted, `0600`, newest 100 retained) and reports
`evidence_recovery: {"status":"spooled","spool_id":…,"action":"retry_same_tool_call"}`; if the
spool write itself fails the status is `spool_failed` with the same retry action, and with no
spool configured the legacy `not_recorded` shape is kept. Recovery is deterministic: retry the
same report tool call after the gateway recovers — the spool file is the backstop, not a queue.

On the public path, a Cloudflare HTTP 530 page containing 1033 reports
`cloudflare_tunnel_unavailable` and directs the operator to `cloudflared` and tunnel connections.
Another Cloudflare 530 reports `cloudflare_origin_unresolved`; inspect its 1xxx code before
attributing a more precise cause. HTTP 502 reports the upstream route failure while explicitly
leaving its specific cause unknown. The client never copies an error-page body into its output.
No report payload is echoed, and no locator or credential ever enters diagnostics.

`code_loop_result` is safe to repeat for the same durable work id. The bridge automatically retries
that one read-only tool call once after a retryable transport or gateway-health failure, using the
same JSON-RPC request and work id. If both attempts fail, `result_recovery` reports
`retry_exhausted`; it tells the caller to retry the same work id only when the final error remains
retryable, otherwise to follow that error's remediation. Structured `unknown work_id` and
`terminal result unavailable after restart` responses are returned unchanged and are never
treated as transport failures.

### Owner diff review (`m5 review`, INFER-249)

`m5 --profile <name> review --base <rev> --head <rev> [--model <id>]` sends a read-only review of an
owner repository's diff to the M5. It is off until `~/.config/m5/review.json` exists and lists the
local checkouts that may be reviewed, each with the GitHub repository its `origin` must name:

```json
{
  "version": 1,
  "repositories": { "/Users/me/repos/gille-inference": "Magnus-Gille/gille-inference" },
  "model": "qwen3-coder-next-80b"
}
```

Checkout paths are absolute and canonicalized with `realpath`; a listed path that does not exist is
ignored. Optional `maxDiffBytes` (1 KiB to 2 MiB, default 256 KiB). The file is a feature opt-in,
not an authorization: whether an L1 may use the path at all comes from the owner's L1 instructions.

Before any credential or network access the helper checks that the repository root is a listed
checkout, the range (`--base` and `--head` accept full or short SHAs, simple refs starting with an
alphanumeric character and up to 200 chars without `@`, `:`, `{`, or whitespace, and up to 16 bounded
ancestry suffixes such as `HEAD~1`, `HEAD^`, or `origin/main~2`, each count 0–9999, resolved safely
to full commit SHAs via `rev-parse --verify --end-of-options <expr>^{commit}`), that `origin` has
exactly one raw URL naming the listed repository (and no
`insteadOf` rewrite), that the base is contained in a local `refs/remotes/origin/*` ref (this trusts
the checkout's own tracking refs and does not verify where they were fetched from), the secret path
denylist on every changed path
(both sides of a rename), a token and private-key scan on every hunk, also after up to two percent-decoding passes as in the gateway (gateway keys, OAuth tokens and invite codes included), a private-key marker search over each changed file's whole base and head blob (read by object id, binary blobs included; a filename that is not valid UTF-8 is refused), and size (at most 200 files).
Git is run by absolute path from fixed system directories (`/opt/homebrew/bin`, `/usr/local/bin`,
`/usr/bin`, `/bin`), never via `PATH`, with system/global config ignored, every transport blocked
(an empty `GIT_ALLOW_PROTOCOL` plus `protocol.allow=never`), Git 2.30 or newer, a 30 s deadline
per call, `HOME` isolated, diff order files and inter-hunk context settings ignored, lazy fetch,
credential helpers, prompts, pagers, fsmonitor, external diff and textconv disabled, and always
diffs the whole repository from its root (`--no-relative`, submodules shown as commit ids). A
failure prints `{"status":"denied","terminal":true,"denials":[{"code":"review_secret_path",
"ref":"file#2"}, ...]}` and exits 3. The codes are `review_feature_disabled`,
`review_range_invalid`, `review_checkout_not_allowed`, `review_remote_unknown`,
`review_repo_not_allowed`, `review_base_untrusted`, `review_secret_path`, `review_secret_content`,
`review_size_exceeded`, `review_git_failed` and `review_encoding_invalid` (the patch is not valid UTF-8, so a lossy decode could hide an edit); git's own error output is never shown. A denial is
final for that content. A successful run sends one `ask` with `content_capture:"none"` and returns
`{"status":"reviewed","verdict":{...},"untrusted_output":true}`; the verdict is validated against
the full schema (including length limits, counted in code points) and is model output to be
treated as data. A token-limited answer returns `{"status":"truncated"}` without a verdict and
exits 1; so does an answer whose completion the gateway did not confirm (`truncated` not `false`),
as `{"status":"completion_unconfirmed"}`. A completed answer that fails the schema returns
`{"status":"malformed_verdict","malformed_reason":"<code>"}` and exits 1. The code is closed and
content-free: `empty`, `fenced`, `think_block`, `not_json`, `not_object`, `unknown_key`,
`missing_required`, `verdict_enum`, `summary_invalid`, `findings_invalid`, `finding_invalid`,
`finding_unknown_key`, `finding_missing_required`, `finding_severity_enum` or
`finding_line_invalid`. The prompt also spells the schema out, because a backend may ignore
`response_format` (INFER-580); validation stays strict either way. See ADR-009 in
`docs/DECISIONS.md`.

### Memory refusals and `build_run` errors (1.5.1)

`m5 ask` reports the gateway's host-memory refusals with stable codes in its error object:
`insufficient_memory` (`retryable: true`, plus `retry_after_seconds` when the gateway named one)
and `memory_admission_unavailable` (`retryable: false`; the operator must fix it, retrying will
not help). Gateway admission saturation is `server_busy` (`retryable: true`, with
`retry_after_seconds` and the gateway's `request_id`), read from `_meta` only. The client reads the cause from the gateway's `_meta` when present and falls back to
the gateway's fixed sentences for older gateways. The MCP bridge adds the same fields as `_meta` on the unchanged `ask` result, and `hs`
labels the direct-HTTP 503 by its code. Over MCP, `build_run` refusals arrive with the build
client's own message and `data.m5_code` (`build_macos_only`, `build_invalid_request`,
`build_timeout`, `build_worker_failure`, `build_protocol_error`). Any other local failure arrives
as `build_failed` with a fixed message, because its real text can contain a local path; run the
same command with `m5 build` in a terminal to see it. Remote worker text is never forwarded. A
retry delay above one day is treated as not given.

### Provisioning a new owner-agent profile

`m5 provision` is an owner-attended macOS operator ceremony. It creates the
non-secret profile, invokes the fixed live-gateway mint path over SSH, stores
the one-time bearer through the macOS Keychain prompt path, and finishes with a
redacted `doctor` result:

```bash
m5 --profile pi \
  --public-gateway-url https://inference.example.com \
  --m5-host magnus@m5 \
  provision
```

The command requires a non-interactive, owner-authorized SSH path to the M5
host. It rejects an existing profile URL mismatch or Keychain item rather than
silently replacing either; reconcile an existing credential through the normal
rotation procedure first. It never accepts or prints bearer data.

See the
[`m5` agent client guide](https://github.com/Magnus-Gille/gille-inference/blob/main/docs/m5-agent-client.md)
for the profile schema, Keychain account mapping, structured code commands, `claude-config`
installation/versioning contract, and security boundary. The server-side cage and diff-only result
are authoritative; the client never applies a returned diff. See the [remote build guide](../docs/m5-remote-build.md)
for the optional local MCP `build_run` tool and dedicated-worker contract.
`m5 build --fixture <id>` (MCP `fixtures`) mounts an owner-imported, pinned read-only input set
at `/fixtures/<id>`; the worker reports its verified digests (`--receipt <file>` in the CLI) ([guide](../docs/saga-m5-benchmark.md)).

`m5 build status` and the optional local MCP `build_status` expose content-free filesystem
capacity without a worktree snapshot or gateway credential. Inspect free bytes against the
reported warning threshold before a large build. New builds below the reported minimum fail
with `build_capacity_low`; idle target directories are reclaimable after seven days, while
whole idle worktrees retain the fourteen-day policy. See the [build guide](https://github.com/Magnus-Gille/gille-inference/blob/main/docs/m5-remote-build.md).

## m5-keyvault (operator, macOS, repository checkout only)

`client/m5-keyvault.mjs` mints, rotates, imports and copies gateway keys through the Mac's login
Keychain without showing them (INFER-588). It is not part of the published package. See the
[credential runbook](https://github.com/Magnus-Gille/gille-inference/blob/main/docs/credential-lifecycle-runbook.md).
