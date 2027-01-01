# Deploying the BosGame M5 home-inference gateway

Operator runbook for exposing the home-inference box to a handful of trusted
external users (best-effort), while keeping your own overnight work first-class.

Hardware anchor: **BosGame M5 — AMD Ryzen AI Max+ 395 "Strix Halo", 128 GB
unified LPDDR5X** (single serial compute stream; ~215–256 GB/s; MoE-first).

## Topology

```
friend ──HTTPS──▶ Cloudflare edge ──Tunnel (outbound-only)──▶ <gateway host>:8080
                  (TLS, DDoS, WAF)        cloudflared            gateway.ts
                                                                  │ auth (per-key bearer)
                                                                  │ admission (owner ≻ guest → 503)
                                                                  │ quota (RPM/TPM/daily → 429)
                                                                  ▼
                                                          127.0.0.1:8091  llama-swap / llama-server
                                                          (one iGPU, serial)
```

**Access-control posture (corrected 2026-07-20, issue #23 — read this before assuming the old
"loopback only" claim below it in git history):** the gateway does **not** bind loopback-only in
production. `HOMESERVER_HOST` (`src/homeserver/config.ts`) is configured to the box's Tailscale
interface, so the process is reachable at both `127.0.0.1:8080` **and** `http://<tailnet-ip>:8080`
— both were verified live on 2026-07-19/20. This document previously asserted a strict
loopback-only invariant; that claim was wrong for the live box and is retracted here. What is
actually true:

- Every route that returns more than a coarse content-blind aggregate still requires
  `Authorization: Bearer <key>` — see the Gateway API table in
  [`../src/homeserver/README.md`](../src/homeserver/README.md). Reaching the tailnet listener does
  not let a caller mint keys, read `/ledger`, or call `/v1/chat/completions` without one.
- A small, deliberately unauthenticated set of routes is reachable on the tailnet listener exactly
  as it already was on loopback: `GET /healthz`, `GET /` / `GET /portal`, `POST /portal/redeem`
  (the one-time invite code is itself the credential), `GET /portal/stats`, and
  `GET /portal/model-evals.json`. These were already unauthenticated on the loopback+Tunnel path;
  the tailnet bind does not add a new unauthenticated surface, it changes who can reach the
  existing one.
- The startup safety net still holds: `startGateway()` refuses to bind any non-loopback host
  (tailnet included) unless at least one API key is configured (env or minted) — see
  `src/homeserver/gateway.ts`. An accidentally keyless box cannot silently expose the LAN/tailnet.
- This document makes **no claim** about Tailscale ACL configuration on the box — that was not
  verified as part of issue #23. Do not publish the box's tailnet address in docs, tickets, issues,
  or commits; treat it as private operator infrastructure and reference it as `<tailnet-ip>` or via
  the `m5` ssh alias instead.
- The Cloudflare Tunnel path in the diagram above (for external friend access) is a separate,
  additional inbound path and is unaffected by this correction; it was not re-verified as part of
  issue #23 either, and this document makes no new claim about its current state.

## Build vs configure

For bounded CPU installation preflight and watchdog tooling, see
[`docs/controlled-install.md`](../docs/controlled-install.md). Its activity/resource predicate
requires an explicitly approved host adapter; it does not change the live deployment gates below.

| Layer | How | Notes |
|---|---|---|
| Transport / TLS / DDoS | **configure** Cloudflare Tunnel | `cloudflared`, see `cloudflared/config.example.yml` |
| Edge rate-limit | **configure** Cloudflare WAF rules on `/v1/*` **and** `/portal/redeem` | free tier; blunt per-IP volumetric cap. `/portal/redeem` is the unauthenticated invite surface — see step 6 |
| Identity + quota + admission | **built** — `src/homeserver/gateway.ts` | per-key bearer, owner≻guest, 429/503 |
| Model serving / hot-swap | **deployed** llama-swap → llama-server | binds loopback; gateway is the stable serving seam |

## Order of operations

1. **Configure the gateway** via env — see `env.example`. Copy to `.env`, `chmod 600`.
2. **Mint the first owner/admin key locally** before starting a non-loopback gateway or using
   protected HTTP administration:
   ```bash
   tsx src/homeserver/cli.ts keys mint --alias laptop --tier owner --scope admin
   ```
   The plaintext key is shown **once**; only its SHA-256 hash is stored. Owner keys default to
   `agent` scope, which cannot call `/admin/*`; use `--scope admin` explicitly when operator routes
   are required. A keyless loopback listener can start for setup, but every protected HTTP route
   still requires a bearer key. The CLI mints directly into the local keystore and is the bootstrap
   path; no anonymous HTTP admin/bootstrap route exists.
3. **Run the gateway** (configured listener): `tsx src/homeserver/cli.ts serve`.
4. **Mint a guest key per friend** (see `ONBOARDING.md`).
5. **Stand up the Tunnel**: `cloudflared tunnel create llm`, route DNS
   `inference.example.com`, point ingress at `http://127.0.0.1:8080`, run as a service.
6. **Add the WAF rate-limit rules** (REQUIRED) + enable Bot Fight Mode in the
   Cloudflare dashboard. Add **two** rules:
   - `/v1/*` — blunt per-IP volumetric cap on the inference surface.
   - `/portal/redeem` — e.g. **>10 requests / 10 min per IP → block**. This is the
     unauthenticated invite-redemption endpoint; without it an attacker can brute-force
     invite codes. The gateway also enforces an in-app per-IP throttle
     (`HOMESERVER_REDEEM_RPM`, default 10 / 10 min) as defence-in-depth, but the WAF rule
     is the primary control and is **not optional**. See `cloudflared/config.example.yml`.
6. **Smoke-test** end-to-end with `stream=true` (see `ONBOARDING.md`).
7. **Hand a friend** their key + `https://inference.example.com/v1` + `ONBOARDING.md`.

### HTTPS edge policy (required before inviting users)

Cloudflare Tunnel intentionally connects to `gateway.ts` over **HTTP**. Enforce HTTPS at the
Cloudflare edge, not in the gateway: an origin redirect based on `X-Forwarded-Proto` or the
origin connection would redirect every externally HTTPS request back through the Tunnel and loop.

For the public hostname, configure one Cloudflare **Redirect Rule** with the expression
`http.host eq "inference.example.com" and http.request.scheme eq "http"`. Use a **301 or 308**
dynamic redirect to `concat("https://", http.host, http.request.uri.path)` and preserve the query
string. This single rule must cover every method and path; do not add path-specific application
redirects. Then enable HSTS in Cloudflare's Edge Certificates settings with a non-zero `max-age`.
Do this only after the HTTPS certificate is active and the verifier below passes. Do not enable
preload or include subdomains without a separate owner decision.

`gateway.ts` supplies the portal's clickjacking, referrer, and permissions headers. The public
edge must retain those origin headers and add HSTS to the HTTPS response.

From the release operator's network, verify the real public edge before certifying a deploy:

```bash
scripts/verify-public-edge.sh "$DEPLOY_PUBLIC_HTTP_URL" "$DEPLOY_PUBLIC_HTTPS_URL"
```

The verifier checks permanent redirects for `/`, `/hs`, `POST /portal/redeem`, an API path with a
query string, and an unknown path; it then checks the HTTPS portal for HSTS and the portal security
headers. `scripts/deploy-gateway.sh deploy <full-sha>` runs the same check before it writes the
deployment marker, and `verify` runs it read-only. The check is credential-free and never sends an
invite or bearer key.

**Rollback:** retain the Cloudflare HTTPS rule and HSTS when rolling back gateway code; they are
transport protections, not application-release state. If the edge rule itself is misconfigured,
disable or correct that single Redirect Rule in Cloudflare, then re-run the verifier. Do not roll
back by adding a redirect to `gateway.ts`, changing the Tunnel service to HTTPS, or trusting a
tailnet probe as public-edge evidence. HSTS is cached by browsers, so an HSTS rollback cannot make
previously visited clients use plaintext; fix the certificate/edge path instead.

## Live deployment (authoritative)

This is the single authoritative description of how the M5 gateway is actually deployed and kept
up to date. Every other document (`AGENTS.md`'s "Deploying the M5 gateway" section, runbooks under
`docs/`) points here instead of repeating these facts — if you find a stale copy elsewhere, fix it
to point here rather than re-describing the topology.

**Live facts** (topology verified 2026-07-19/20, issue #23; deployment receipt last updated 2026-11-18):

- systemd unit: `home-gateway.service`
- `WorkingDirectory`: `/home/magnus/home-server-eval`
- `ExecStart`: `<WorkingDirectory>/node_modules/.bin/tsx src/homeserver/cli.ts serve`
- The live tree at that path is a **plain rsync'd copy, not a git checkout** —
  `git -C /home/magnus/home-server-eval rev-parse` fails with "not a git repository". There is no
  local history to diff against on the box; `.deployed-commit` (below) is the only record of
  deployed identity.
- Deployed commit: **`09f963eb5aef9cdb487e3cb09af934ea09552e39`** (INFER-597, CPU eval lane, with
  the INFER-621 project-unit fix), accepted 2026-12-18 after the gateway restart at about 07:51 UTC.
  The deploy passed tailnet health, the authenticated capability probe, the public-edge check and
  the autonomy timer. `HOMESERVER_EVAL_CPU_MODELS=josev-2b,laya` was added to the private
  environment file first, and the eval lane passed its acceptance checks with a temporary scoped
  key. The previously deployed commit, and the rollback target, is
  `27a1de8c7cbfd88b1f5c46d20da0bb83b2bbd8c3`. This line is a convenience and goes stale;
  `scripts/deploy-gateway.sh verify` reads the live marker and is the source of truth.
- Paired client: **`1.5.3`**, unchanged in this gateway rollout. Its installation from a verified
  local tarball and the npm publication blocker were recorded on 2026-10-04; registry publication
  was not rechecked for this release. The historical bounded (60-second) offline dispatch smoke
  (`true`) with this client and retained `1.5.1` does not establish compiler or model readiness.
- The separately installed worker remains at `df898714d2dc376f48d15a5ae4f1cd45914ca057`.
  Its live source was read back on 2026-10-21 and matched that repository blob (SHA-256
  `d9f196b403b19cd03da99323ee19e6627a8fd1fa106cf59e2fa7e5ae949c56db`); it supplies
  capacity/status records and idle
  cleanup: 7 days for `target` directories, 14 days for whole idle worktrees. See [`docs/m5-remote-build.md`](../docs/m5-remote-build.md).
- `/srv/gille-inference` — previously documented in `AGENTS.md` as the live path — **does not
  exist** on the box and is not this unit's `WorkingDirectory`. That claim was wrong; this section
  is now the source of truth. (`CONTRIBUTING.md` also uses `/srv/gille-inference` as a *reserved
  placeholder path* for docs/tests, the same way it uses `example.com` — that usage is intentional
  and unrelated to this correction.)

### MCP tool-path monitor

`scripts/monitor-mcp.mjs` submits an authenticated, content-free
`tools/call(list_models)` request to both configured public and private `/mcp` routes. It
checks the JSON-RPC result and exits nonzero if either path fails, distinguishing HTTP status,
transport failure, and MCP tool error without logging a key, route locator, model list, or response
body. This tests the tool path that `/healthz` cannot cover; it deliberately does not establish
model inference readiness or load a model. The operator can run it from a network with access to
both routes using `M5_PROBE_PUBLIC_URL`, `M5_PROBE_PRIVATE_URL`, and `M5_PROBE_KEY` in the process
environment. The public URL must be an HTTPS origin; the private URL may use HTTP on the trusted private network. Neither URL may contain a path or userinfo. Use an existing least-privilege
key permitted to call `list_models`; keep the key in a private secret store, never in Git or a
command argument.

The installable `deploy/systemd/m5-mcp-monitor.service` and `.timer` run the check every five
minutes on M5. Install the reviewed script bytes from the accepted release at
`/usr/local/libexec/gille-inference/monitor-mcp.mjs` with root ownership and mode `0644`, and
verify their hash against the release before enabling the timer. The unit reads
`/etc/gille-inference/mcp-monitor.env` (root-owned, mode `0600`); its `ProtectHome=true` isolation does not expose the live
checkout or any home directory. Installing/enabling the units and provisioning the private env
file are separate owner-attended production changes; a gateway source deploy does not perform them.
A timer on M5 cannot detect loss of the entire host and its private check does not prove that a remote tailnet caller can connect. Run the same probe off-host for those failure modes and connect the timer or off-host runner to an operator alert path. Compare the two route statuses on failure; verify a real synthetic inference request only inside an approved resource window. Journal output contains only the route labels and closed status codes.

### Deploying llama-swap roster changes

The model roster is separate mutable production state and is not an input to
`deploy-gateway.sh`; merging these files does not apply them to a live host. Public changes record
the reusable serving contract with placeholders; exact live paths, backups, config bytes, service
state, canary commands, and rollback execution belong in the private Grimnir operations tracker.
The public
[`llama-swap-large-models.example.yaml`](./llama-swap-large-models.example.yaml) is a reviewable
settings example, not a live-config mirror or directly deployable file.

For a reviewed roster release where the model entry is hand-picked (no registry winner),
apply it with the transactional promoter instead of editing by hand — it renders the reviewed
`deploy/specs/<key>.yaml` contract, then performs the backup → apply → verify-bytes → restart →
health-check sequence with automatic restore + restart on any failure:

```bash
tsx scripts/promote-manual.ts --key <model-key> --spec deploy/specs/<model-key>.yaml --dry-run
```

`--replace` (INFER-545) swaps the serving contract of one entry that is already served, under the
same transaction; rolling back is the same command with the previous spec. Only that entry's block
changes.

**Live roster changes only through `npm run op -- roster` (INFER-607, INFER-563):** a direct live
(non-`--dry-run`) `promote-manual.ts` run, including `--replace` and `--recover`, would restart
llama-swap without a verified drain and admission fence, so the script refuses it
([ADR-010](../docs/adr-010-m5-host-security-ownership.md), `AGENTS.md`). The op procedure runs the
same transaction inside an exclusive maintenance window held until the previous residency is
restored; see [the roster change runbook](../docs/roster-change-runbook.md). Dry runs remain
allowed.

**Gufo runtime (INFER-545).** The llama-swap unit cannot run rootless containers (NoNewPrivileges,
no subuid/subgid, `ProtectHome=tmpfs`, no `AF_NETLINK`), and the isolation drop-in must not be
weakened for one engine. Gufo instead runs natively from its digest-pinned Nix closure:
`scripts/stage-gufo-runtime.sh prepare <image@sha256:…> <new-staging-dir>` (image owner, no root)
exports `/nix/store`, writes a pinned `gufo-runtime.env`, and prints the sha256 of a canonical
inventory (type, mode, size, content hash, link target) of both. The owner approves that hash and the
launcher's sha256; then
`sudo scripts/stage-gufo-runtime.sh install <staging-dir> <manifest-sha256> deploy/gufo-server.sh <launcher-sha256> /opt/gille-inference/gufo/<version>-<digest12>/bin`
snapshots the staging tree into a root-only directory, verifies the snapshot (not the
user-writable staging tree), and publishes each missing store path by atomic rename into a
root-owned, read-only `/nix/store`. An existing path must be identical, root-owned and unwritable.
The release directory must be new and every existing ancestor root-owned and not group/other
writable; it is published with one rename. Run the root step from a root-owned copy of the reviewed
script. `/nix` is readable under `ProtectSystem=strict`; the unit's
existing `/dev/kfd` and render-node allow-list suffices; Gufo state lives under the unit's
`ReadWritePaths`. Model files must sit under `<model-root>`, which the unit binds read-only. There is
no Nix database on the host, so never run Nix garbage collection there. The entry itself is then changed
with `npm run op -- roster run` ([Gufo entries](../docs/roster-change-runbook.md#gufo-entries-infer-545)).

**Loom runtime (INFER-537).** AMD Loom serves a model from its own package (engine, model programs
and weights), pinned file by file in a manifest under `deploy/canary/loom/`. The unit does not see
`/home/magnus/loom`, and it must not run model programs that a user account can change, so the package
is copied to a root-owned release under `/opt`, which the unit can already read; no isolation setting
changes. After `scripts/stage-loom-canary.py` has staged the package and the owner has approved the two
hashes:
`sudo /usr/bin/python3 -I scripts/install-loom-runtime.py install <staged-root> <manifest> <manifest-sha256> deploy/loom-server.py <launcher-sha256> /opt/gille-inference/loom/<name>-<manifest12>`.
Add an earlier release directory as the last argument to hard-link the files that did not change (an update that keeps
the weights then needs almost no disk); every linked file is hashed first, and either release can be removed later.
It hashes the bytes it copies, keeps 60 GB of disk free, publishes with one rename and is a verified
no-op when the release exists; `verify` re-checks it without root. `loom-serve` has unauthenticated
model administration on its listener, so [`loom-server.py`](loom-server.py) gives it only a UNIX
socket and relays `GET /health`, `GET /slots` (its own count, no content) and
`POST /v1/chat/completions` on loopback. Exact token counting (`apply-template`, `tokenize`) and
`timings` are not available for a Loom entry. The entry itself is then changed with
`npm run op -- roster run` ([Loom entries](../docs/roster-change-runbook.md#loom-entries-infer-537)).

For a reviewed roster release:

1. Review model identity, context, cache, KV, slot, reasoning, and runtime requirements in the
   public example and decision record.
2. In the private deployment ticket, resolve `<runtime-root>` and `<model-root>` to stable,
   non-`scratch` operator paths. For a runtime introduced by the release, build the complete bundle
   from the audited commit with an origin-relative runpath; copying only the small `llama-server`
   launcher or a build tree with an absolute `scratch` runpath is invalid. Verify shard totals,
   the launcher checksum,
   `readelf -d <stable-bin>/llama-server`, and `ldd <stable-bin>/llama-server`; reject any
   dependency or runpath that still resolves through `scratch`.
3. Back up the live config and service drop-in, render the reviewed settings into the private live
   configuration, and verify the applied bytes without copying them into the public ticket.
4. Install the [`systemd/llama-swap-memory.conf`](./systemd/llama-swap-memory.conf) limits, reload
   systemd, and verify the effective `MemoryMax`, `MemorySwapMax`, and `OOMPolicy`.
   `MemoryMax` caps only the service cgroup; it does not contain GPU memory on this unified-memory
   host. The template no longer sets `MemoryMin`; see "Memory drop-in review (INFER-354)" below.
   Native ROCm System One models also require `/dev/kfd` in the private unit's closed device
   policy. Install the additive, reviewed
   [`systemd/llama-swap-rocm-device.conf`](./systemd/llama-swap-rocm-device.conf) at
   `/etc/systemd/system/llama-swap.service.d/60-systemone-rocm.conf` as a separate
   owner-approved service change; preserve the existing render-node allow-list and verify the
   effective `DevicePolicy=closed` and `DeviceAllow` entries before starting a model. A successful
   import under the service user does not prove GPU device access. Qualify one typed System One
   request in an exclusive maintenance window before changing the customer roster or grants.
   The transactional promoter restarts `llama-swap.service`. If the gateway's base unit has
   `Requires=llama-swap.service`, systemd also restarts the gateway and destroys its process-local
   exclusive-window token. A drop-in cannot remove a `Requires=` dependency. In a separately
   approved service change, back up the full `/etc/systemd/system/home-gateway.service` unit and
   use [`soften-gateway-backend-unit.py`](../scripts/soften-gateway-backend-unit.py) with the exact
   approved baseline SHA-256 to stage a private replacement. Review that the only changed line is
   `Requires=llama-swap.service` to `Wants=llama-swap.service`, without printing any private unit
   contents. Install the replacement as root:root mode 0644, run `systemctl daemon-reload`, and
   verify the effective dependencies: no hard llama-swap requirement, a soft llama-swap want, and
   unchanged `After=llama-swap.service` plus the isolated `user@<gateway-uid>.service` requirement.
   Verify gateway service isolation again. In the private rollout, first prove that one bounded
   llama-swap restart leaves the gateway and exclusive window alive; restore prior model residency
   after the restart. On rollback, restore the exact backed-up unit and dependency set before
   resuming normal service.
5. Make the roster change with `npm run op -- roster run`
   ([runbook](../docs/roster-change-runbook.md)), then issue one explicit owner-only completion
   against the new model through the gateway. Never restart llama-swap by hand: that has no drain or
   fence, and while the gateway unit hard-requires llama-swap (step 4) it also restarts the gateway.
   A roster addition is not an automatic route change.
6. Apply only the non-secret shadow/canary routing settings from the accepted release, restart the
   gateway, and verify private-network health plus the authenticated model list.
7. Roll back through the private ticket's recorded backups and re-run the same health checks.

`npm run op -- roster` accepts chat models and Nimble
([Nimble on Loom, and back](../docs/roster-change-runbook.md#nimble-on-loom-and-back-infer-731)). Other
System One models have no permitted path yet; dry runs of their specs work. The transaction itself supports them:
For a System One decision model, use a spec with `api: systemone` so the transactional
promoter warms `/v1/systemone` and verifies a typed probability rather than sending a chat
completion. The [customer System One contract](../docs/systemone-customer-access.md) records
the public artifact identities and runtime requirements. Public specs have placeholder paths and
cannot be applied unchanged. Since the current roster already has
13 entries (twelve text models plus Clef-flash), the historical Clef transaction used
`PROMOTE_MAX_SERVED=13`. The two proposed native follow-on specs,
[`bespoke-nimble-9b.yaml`](./specs/bespoke-nimble-9b.yaml) and
[`pplx-decider-v1-27b.yaml`](./specs/pplx-decider-v1-27b.yaml), are reviewable placeholders and
remain pending isolated M5 runtime, memory, quality, and rollback checks. If approved, apply them
as separate transactions: Nimble at `PROMOTE_MAX_SERVED=14`, then Decider at
`PROMOTE_MAX_SERVED=15`. Verify the resulting roster and the existing-model rollback path after
each transaction. Append each exact reviewed ID to the gateway's `HOMESERVER_SYSTEMONE_MODELS`
setting while retaining Clef and any previously promoted decision models before its roster transaction;
otherwise a model can appear in `/v1/models` before its
decision endpoint is enabled. Existing customer keys receive access only through an explicit
System One grant and continue using their ordinary credits and quotas.

**Retired (INFER-750, owner decision 2026-12-28):** `qwen35-122b-a10b` is no longer part of the
roster. Its 2026-07-28 release used a pinned llama.cpp `9a3bf2b84` runtime, 32K
context, reasoning off, F16 KV, a 2 GiB prompt cache, one slot, and the service-level 96 GiB/no-swap
ceiling. `gpt-oss-120b` remains the standard large
model and preferred 64K tier. The measured rationale and authority boundary are in
[`docs/gpt-oss-qwen35-production-decision-2026-07-28.md`](../docs/gpt-oss-qwen35-production-decision-2026-07-28.md).
The origin-relative production rebuild's `llama-server` SHA-256 is
`7e1fa95bf414d8491166d9976a028555b2ebf12c481868a5582d63256865ee22`; its runtime
dependencies must all resolve inside the rendered
`<runtime-root>/releases/9a3bf2b84/bin`.

**Retired (INFER-773, owner decision 2026-12-31):** `qwen36-a3b`, `ornith-1.5-35b`, `muse-glimmer-30b` and
`nemotron-3.5-lightning-30b-a3b` left the roster on 2027-01-01.

`qwen38-27b` is retired too (INFER-773). Its 2026-08-14 release candidate used official model revision
`1d4bf0f2ff6012fd82039f2fa52739d0dd7c60c0` and pinned llama.cpp
`9b05354ec6fb58b4e665e9a39ebc40285c015638`. Its reviewed serving contract is 64K context,
Q4_K_M weights plus the BF16 multimodal projector, Q8 KV, one slot, a 2 GiB prompt cache,
Flash Attention, native MTP depth 2, and per-request thinking control. The release measurements,
artifact identities, and limitations are in
[`docs/qwen38-27b-release-decision-2026-08-14.md`](../docs/qwen38-27b-release-decision-2026-08-14.md).
This candidate supersedes the stale public roster claim for `qwen35-122b-a10b`; it does not erase
the historical Qwen3.5 comparison or create an automatic Qwen route.

### Content-capture opt-out key (#487)

The per-call "do not log content" opt-out (`X-Content-Capture: none`) is **unavailable until the
operator provisions `HOMESERVER_EXPOSURE_FINGERPRINT_KEY`** in the gateway's private environment
file (≥ 32 bytes of random secret, e.g. 32 random bytes base64-encoded; never in Git, the release
payload, the database or logs). Without it the gateway starts normally, logs only that the key is
unset, does not advertise `content-capture-none-v1`, and refuses every opt-out request. Provision
it before (or with) the restart that ships #487, then verify with an owner key that
`GET /portal/me` contains `contentCaptureOptOut`. Rotating the key makes previously keyed exposure
rows incomparable; the exposure lookup reports that as incomplete coverage rather than "fresh".
Removing the key disables the opt-out again (rollback-safe: no schema or data change depends on it).

### OAuth for cloud Claude sessions (INFER-518)

Off by default; enabling it adds a new **public, unauthenticated** route family
(`/.well-known/oauth-*`, `/oauth/*`) behind the existing Tunnel. Enabling it, minting the backing
key and consent code, and registering the claude.ai connector all change live exposure and
credentials, so each needs the owner's explicit go-ahead. To enable, add to the gateway's private
environment file:

```bash
HOMESERVER_OAUTH=on
HOMESERVER_OAUTH_ISSUER=https://<public host>     # bare https origin of the Tunnel hostname
# optional: HOMESERVER_OAUTH_REDIRECT_URIS (default: claude.ai + claude.com connector callbacks)
# optional: HOMESERVER_OAUTH_ACCESS_TTL_SECONDS=3600, HOMESERVER_OAUTH_REFRESH_TTL_SECONDS=2592000
# optional: HOMESERVER_OAUTH_RPM=120
```

The gateway refuses to start if `HOMESERVER_OAUTH=on` has a missing or non-https issuer. After the
restart, verify through the public hostname (not loopback) that
`GET /.well-known/oauth-protected-resource/mcp` returns `200` with `resource` equal to
`<issuer>/mcp`, and that an unauthenticated `POST /mcp` returns `401` with a
`WWW-Authenticate: Bearer resource_metadata=…` header. Keep the Cloudflare HTTPS redirect, HSTS
and WAF rules unchanged; check that Browser Integrity Check and bot rules admit the connector's
requests to `/oauth/*`, `/.well-known/*` and `/mcp`. Then follow the operator flow in
[`../src/homeserver/README.md`](../src/homeserver/README.md#oauth-for-remote-mcp-clients-infer-518).

**Rollback:** set `HOMESERVER_OAUTH=off` (or remove it) and restart. All OAuth routes return
`404` and every `hs_oat_` token is refused; bearer keys are unaffected. The `oauth_*` tables are
additive and can stay. To cut a connector without a restart, `oauth revoke --key <alias>` or
revoke the backing key.

### Deploying

From the owner's Mac, use the guided form (INFER-578). It needs no exported variables and no
`npm ci`, and it works from any checkout of this repository:

```bash
npm run deploy:gateway -- plan <accepted-full-sha>                  # changes nothing
npm run deploy:gateway -- run <accepted-full-sha> --live <sha12>    # the line plan prints
npm run deploy:gateway -- verify                                    # also: status, abort
```

`scripts/deploy-guide.mjs` wraps the deploy script described below; it does not replace any of it.

- It accepts only a full SHA on `origin/main`, creates a temporary worktree at exactly that commit,
  and starts that release's own `scripts/deploy-gateway.sh` from its root, so the source-identity
  gate and the immutable payload apply as usual.
- `plan` and `run` list the merged pull requests by title and say what is going on at the M5: running
  canary, gate B or roster units, a maintenance fence, a model hold, and calls that a restart may end.
  This is read over ssh (`sudo -n cat` of the gateway's activity file), without the key, and shown as
  `okänt` when it cannot be read. It is only information and can be 15 seconds old; the deploy script
  makes the binding check itself.
- `--live` names the release that `plan` showed as running (`none` when the marker is missing). `run`
  refuses if another release is live, and checks again right before it starts.
- It reads the owner key from Keychain through `m5-auth` and puts it only in the environment of the
  one `deploy` child. The dry run and `verify` never get it, and it is removed from any output.
  `DEPLOY_*` variables from the calling shell are ignored; `--force-restart` and
  `--allow-during-maintenance` are the explicit forms of the two overrides.
- `run` asks for a typed word. An agent on the Mac passes `--approved-by-chat <message-id>` instead,
  naming the owner's own message that approves this release after seeing the plan. One message
  starts at most one deploy. As in ADR-011, the tool trusts the caller that the message says yes.
- Each run is recorded in `~/.config/m5/deploy/runs/` (commit ids and times only). `status` shows the
  last run, what is live, and the rollback command if a deploy did not finish. `abort` cleans up on
  the Mac after a run that was killed; it never changes the M5 and refuses while the run or the
  deploy script it started is still active.
- When no accepted release is live (`none`), `run` always restarts the gateway: the files may already
  be in place while the old process still runs. The same state is seen while someone else deploys, so
  check that first. If the broken gateway cannot accept the key check, roll back with
  `--allow-during-maintenance`, which accepts that with a warning.

The script underneath, for incidents and for hosts other than the owner's Mac:

```bash
# from a clean checkout of canonical/main (or a worktree of the exact commit you intend to ship)
scripts/deploy-gateway.sh deploy <accepted-full-sha>
```

The script (issue #23) is the repo-owned replacement for manual rsync + restart + hand-checked
hashes. It fails closed: the caller must supply the immutable full commit SHA selected by the
accepted release decision, and before any remote check or mutation the script requires its own
physical repository root, the caller's physical current directory, Git's resolved worktree root,
and actual `HEAD` to match that source identity. It reports the expected/actual paths and revisions
without printing remote credentials or private transport URLs. The expected SHA must not be
derived from `git rev-parse HEAD` in whichever checkout happens to be current at deploy time. Once
those gates pass, the script creates a temporary `git archive` snapshot of the accepted SHA and
rsyncs that immutable payload—not the mutable worktree—so ignored/untracked files and concurrent
worktree edits cannot enter the deployed bytes. The temporary snapshot is removed on every exit.

The source-binding check is an additional outer gate. All existing checks remain: the script
refuses a dirty or non-addressable source tree, refuses when the live unit's `WorkingDirectory`
doesn't match what it's about to sync into, seeds `docs/m5-routing.json` copy-if-absent without ever
overwriting a live/adopted table (issue #44), prepares only the historical manual-evaluation
registry and its immediate parent for the unprivileged operator identity (`0600`/`0700`, never a
recursive `data/` permission change), verifies appendability under that effective identity without
loading a model or touching the roster (issue #263), preflights the ExecStart interpreter before
restarting (issue #30 — see below), restarts the unit only when the payload actually changed,
probes local health (best-effort) and tailnet health plus an authenticated capability endpoint,
and writes `.deployed-commit` with the exact 40-char SHA **only** after every check passes — any
failure leaves the marker absent rather than certifying an ambiguous state.

After a successful deploy the script (or the guide, for a release from before the script did) prints a
`NEXT:` line and the command that records the deployment (commit and UTC time) in `research/code-health-402/gateway-releases.json`. Run it in a checkout
of `main` and merge the change through a normal PR; whoever deployed owns that step. A deployment that is
missing there makes the release regression count wrong (INFER-718).

A real deploy needs three env vars with no safe default (the script refuses to "certify" a
deployment it did not actually probe):

| Var | Purpose |
|---|---|
| `DEPLOY_HEALTH_TAILNET_URL` | `http://<tailnet-ip>:8080/healthz` — export it locally; never commit the literal address |
| `DEPLOY_CAPABILITY_URL` | `http://<tailnet-ip>:8080/v1/capabilities/learning-task` — cheap authenticated smoke test, no model call |
| `DEPLOY_PUBLIC_HTTP_URL` / `DEPLOY_PUBLIC_HTTPS_URL` | Required credential-free public-edge verification origins. Export the private live hostname locally; public examples use `inference.example.com`. |
| `HOMESERVER_OWNER_KEY` (or the var named by `DEPLOY_CAPABILITY_KEY_ENV`) | An owner-tier, **admin-scoped** bearer key (required for `GET /admin/maintenance/window`; keys with neither `admin` nor `maintenance` scope get HTTP 403). Read from the environment; never printed, logged, or passed on the command line. |
| `DEPLOY_MAINTENANCE_WINDOW_URL` | Optional `http(s)` override for `GET /admin/maintenance/window` (otherwise derived from `DEPLOY_CAPABILITY_URL`'s origin). |
| `DEPLOY_ALLOW_DURING_MAINTENANCE` | Set to `1` only for explicit incident containment (including rollback when a crashed gateway cannot answer `/admin/maintenance/window`). Downgrades active canary/gate-b/roster unit matches, active window state, an active model hold (INFER-700), and maintenance probe failures to warnings (INFER-657). The check runs once, before the sync: do not start a long run or set a hold while a deploy is running. |

`DEPLOY_HEALTH_LOCAL_URL` has **no default** (issue #30 — the gateway binds only the tailnet
interface, so a default loopback probe could never legitimately answer); set it explicitly only if
something in your environment actually listens on loopback. `DEPLOY_HEALTH_TAILNET_URL` above is
the mandatory probe of the box's real listener. The public-edge verification is
also mandatory, but runs from the release operator rather than the box so it validates Cloudflare,
not merely the Tunnel origin.

During `deploy`, tailnet listener readiness requires HTTP **200** within
`DEPLOY_HEALTH_READY_TIMEOUT_S` (default **30** seconds; integer **1–60**, validated before any
remote mutation, including when explicitly empty). The script retries only connection refusal
(curl 7), timeout (curl 28), and HTTP 503, with one-second spacing and each request capped at
three seconds or the remaining budget, whichever is smaller. Bash's elapsed-second clock has
one-second granularity; this budget covers readiness polling, not the complete deployment.
Redirects and other HTTP/transport errors fail immediately; a late success cannot certify a
missed deadline. Readiness diagnostics omit response bodies and private URLs. This replaces the
fixed post-restart sleep, not the separate authenticated capability, public-edge, interpreter,
source-identity or marker gates. On failure, no new marker is written and the later autonomy
installation steps are not run. No model inference or load is part of readiness polling.

`DEPLOY_REMOTE_HOST` defaults to the `m5` ssh alias and `DEPLOY_REMOTE_DIR` defaults to
`/home/magnus/home-server-eval`; override either if the live topology ever changes. Run
`scripts/deploy-gateway.sh --help`, or read the script's own header comment, for the full env var
list, the exact rsync exclude list (and why each entry is there — native `node_modules` are never
shipped from the operator's laptop; they're installed fresh on the box), and the fail-closed
marker-invalidate/write ordering.

### Mutable state and cache classification

The deployment payload is the reviewed source tree, minus the small explicit allowlist in
`scripts/deploy-gateway.sh`. Excluded paths are preserved on the box and are not copied from the
operator checkout, inspected, or printed by the deploy tool. That means `.env`, `data/`, databases,
logs, `node_modules`, and the adopted routing table are live state; they are not evidence that the
deployed commit contains matching bytes.

`.aider.tags.cache.v4/` is also explicitly preserved (issue #65), but has a different
classification: it is a **disposable Aider agent-cache residue**, not gateway runtime state. It may
be regenerated by its owning agent tooling and is not needed for gateway correctness. It remains
outside the deployment payload so an active tool does not leave an rsync deletion warning, and it
must never be committed or have its contents copied into logs, tickets, or documentation.

The allowlist is deliberately exact and versioned. An unexpected mutable directory is not hidden by
the deployment rule: `rsync --delete` must remove it. If it cannot (for example, due to permissions
or an active writer), the deploy stops before install/restart and leaves `.deployed-commit` absent.
That fail-closed boundary prevents a marker from claiming an unambiguous reviewed payload when a
non-approved residue remains beside it.

**Routing-table adoption survives deploys (issue #44).** `docs/m5-routing.json` is excluded from
the main rsync and only ever seeded with `rsync --ignore-existing` afterward: a fresh box with no
table gets the committed copy; a box with any existing table — including one written by the #7
routing-lifecycle CLI's `adopt` — is never touched. Before this fix, every deploy silently reverted
an adopted table back to whatever happened to be committed (see "Adopting a routing-table change"
below).

**ExecStart interpreter preflight (issue #30).** The unit's `ExecStart` runs `tsx`
(`node_modules/.bin/tsx`), which is production runtime, not a dev-only tool — `npm ci --omit=dev`
used to strip it, so a restart crash-looped with `203/EXEC` until a manual full `npm ci`. `tsx` now
lives in `package.json`'s `dependencies` (not `devDependencies`), so the default install keeps it;
belt-and-braces, the script also refuses to restart the unit at all if the live `ExecStart`
interpreter is missing or not executable right before every restart, leaving the box on its
last-good build instead of crash-looping.

**Autonomy-tick timer (gi#49).** `deploy/systemd/gille-autonomy-tick.{service,timer}` are
repo-managed IaC — committed unit files, not hand-authored on the box — mirroring hugin's
convention of keeping unit definitions in-repo. The `deploy <accepted-full-sha>` mode renders and
enables them on every deploy. The same final IaC phase also installs the autonomy notification hook
described below. It runs only as the very LAST phase, strictly after restart-if-needed and every
health/capability probe below have already passed (a review finding: a `Persistent=true` catch-up
tick armed any earlier could fire against a gateway that is still mid-restart):

1. **Render, not copy verbatim.** The committed `.service` file is a *template* —
   `WorkingDirectory`/`ExecStart` hold the placeholder `@@REMOTE_DIR@@`, never a real path (a
   hardcoded path would bypass this very script's own `verify_path_match` guard the moment the
   live path ever changes). The main rsync ships the template to
   `$REMOTE_DIR/deploy/systemd/*.{service,timer}` like any other tracked file; this step
   `sed`-substitutes the actual, just-verified remote dir into the installed copy at
   `$HOME/.config/systemd/user/gille-autonomy-tick.service` (the `.timer` has no path to
   substitute and is copied as-is), then runs `systemctl --user daemon-reload`.
2. **Interpreter existence check**, reusing the exact issue #30 preflight idiom above against
   `$REMOTE_DIR/node_modules/.bin/tsx` — the same absolute binary `home-gateway.service` itself
   runs. `ExecStart` deliberately does **not** go through `/usr/bin/env npx`: `npx`'s resolution
   depends on the invoking shell's `PATH` (nvm/asdf/login-shell shims), which the `systemd --user`
   manager does not necessarily share.
3. **Lingering check.** `systemctl --user enable --now` succeeding over the deploy's own SSH
   session proves nothing once that session ends — without lingering enabled for the account, the
   user manager (and every unit in it) is torn down at logout, and the timer would silently never
   fire unattended even though the deploy already stamped success. This step attempts the (usually
   unprivileged) `loginctl enable-linger $(id -un)` first; if the account still isn't lingering
   afterward, it fails the whole deploy closed with the exact remediation command instead of
   certifying a timer that will never actually run.
4. **Enable + start**, only once 1–3 have all succeeded: `systemctl --user enable --now
   gille-autonomy-tick.timer` — idempotent, so it runs unconditionally on every deploy, not just
   the first.

**Fail-closed:** a failure at any of steps 1–4 is a hard deploy `ERROR` (nonzero exit,
`.deployed-commit` left unwritten), never a silent skip — an un-rendered, un-enabled, or
non-lingering timer means the autonomy controller silently stops ticking.

**ADR-008 constitutional units are not part of this deploy.** The system-scope
`gille-constitutional-*` templates require three dedicated UIDs, capability-separated sockets,
root-owned authority inputs, and explicitly provisioned state groups. `deploy-gateway.sh` neither
installs nor enables them. The legacy user timer above remains shadow-only; merely deploying a
revision cannot arm W1. See [`../docs/constitutional-micro-routing.md`](../docs/constitutional-micro-routing.md)
for the intentionally separate owner/root ceremony and closed config schemas. Its authoritative
SQLite route database and `-wal`/`-shm` siblings are under `/var/lib/gille-inference/routing`,
outside the rsync payload; the deploy's database/WAL excludes are an additional guard against
shipping or deleting such live state if a copy ever appears inside the payload tree.

**Autonomy notification hook (gi#58).** `deploy/autonomy-notify.sh` is the repo-managed template
for the already-live `AUTONOMY_NOTIFY_CMD` behavior. During the final IaC phase, the bound
`deploy <accepted-full-sha>` mode renders its `@@REMOTE_DIR@@` placeholder against the same
verified WorkingDirectory used by the timer, then atomically installs/updates it at
`$HOME/bin/autonomy-notify.sh` with mode `0755`. The template contains no credentials and deploy
never reads credential values; the installed hook reads them from `GILLE_AUTONOMY_ENV_FILE`
(set to `/etc/gille-inference/gateway/gateway.env` by isolated units), or when unset prefers
`@@REMOTE_DIR@@/.env` and falls back to `/etc/gille-inference/gateway/gateway.env` (INFER-618), only
when a notification actually fires. It preserves the live behavior: read at most 3000 bytes of
content-blind summary JSON from stdin, prefix it with `AUTONOMY[gille]:`, and POST the owner message
to Ratatoskr's authenticated tailnet-only `/api/send` endpoint via the resolvable `huginmunin`
hostname. The bearer key reaches curl as a `-H @<fd>` header file from a bash builtin, never on a
process command line (INFER-543). A rejected send (for example `401` after a key rotation) makes the
hook exit non-zero, and the tick logs `AUTONOMY_NOTIFY_CMD failed` (INFER-618).

The box-local gateway env file (`/etc/gille-inference/gateway/gateway.env` on the isolated system
service, or `.env` on legacy installs) must set `AUTONOMY_NOTIFY_CMD` to the installed
`$HOME/bin/autonomy-notify.sh` path so the tick invokes the managed hook. It must also contain the
following two Ratatoskr settings. Values remain box-local and must never be placed in this
repository, deploy output, issues, or PRs:

| Var | Purpose |
|---|---|
| `RATATOSKR_SEND_API_KEY` | Bearer credential accepted by Ratatoskr's owner-only send endpoint. |
| `RATATOSKR_OWNER_CHAT_ID` | Numeric owner chat identifier used as the `chat_id` in the send request. |

- **Cadence:** `OnCalendar=*-*-* 05:30:00` (daily, 05:30 local time on the box), `Persistent=true`
  (a missed run, e.g. the box was off, fires once at the next boot/wake instead of being dropped).
- **What it runs:** `$REMOTE_DIR/node_modules/.bin/tsx scripts/autonomy-tick-cli.ts` (the Phase 4
  autonomy controller's one idempotent cron entrypoint — issue #49) as a `Type=oneshot` unit with
  `WorkingDirectory=$REMOTE_DIR` (currently `/home/magnus/home-server-eval`; isolated units load
  `/etc/gille-inference/gateway/gateway.env` via `EnvironmentFile` and `GILLE_AUTONOMY_ENV_FILE`),
  rendered at install time — see step 1 above.
- **Pause, not stop:** set `AUTONOMY_KILL_SWITCH=on` in that env file. The tick still runs, still
  evaluates and records everything (demotions still apply), but performs no adopt/promote — the
  same semantics `routing-lifecycle-cli.ts watch` and the adoption watchdog already use. This is
  the reversible pause lever; no systemd changes needed, and no restart of `home-gateway.service`
  either (the tick is a separate process, not the gateway).
- **Full stop:** `systemctl --user disable --now gille-autonomy-tick.timer` on the box. This
  unschedules future ticks entirely (unlike the kill switch, it also stops the evaluate/record
  side); a later bound deploy re-enables it, so a full stop that should
  survive the next deploy needs to stay disabled deliberately (e.g. re-run the disable command
  again after any deploy, or gate the timer install by other means if a longer-lived stop is ever
  needed).
- **Lingering:** `loginctl show-user $(id -un) --property=Linger` should report `Linger=yes` — the
  deploy script now enforces this itself (step 3 above), attempting
  `loginctl enable-linger $(id -un)` automatically; only a persistently-refused linger request
  (e.g. missing polkit authorization) requires manual intervention.

Preview any deploy first:

```bash
scripts/deploy-gateway.sh dry-run <accepted-full-sha>
```

`dry-run` prints the exact plan (including the literal rsync command) and still performs the
read-only `WorkingDirectory` check, so a path mismatch is caught before a real deploy would hit it.
Add `DEPLOY_DRY_RUN_OFFLINE=1` for a fully offline plan (no network at all).

### Least-privilege service-account migration (issue #151)

This is a separate, **owner-attended host migration**, not part of `deploy-gateway.sh` and not
triggered by merging a source release. It moves the three network/compute services away from the
interactive `magnus` account while preserving their distinct connections: gateway → llama-swap on
loopback, cloudflared → the configured gateway listener plus outbound Tunnel transport, and llama-swap → the
specific GPU render/card devices and read-only model/runtime trees.

The executable contract is [`../scripts/service-isolation.sh`](../scripts/service-isolation.sh).
It accepts exactly one of `gateway`, `cloudflared`, or `llama-swap` on every invocation—there is
no `all` mode. It refuses unfamiliar unit identity/path state, non-empty target state, missing GPU
devices/groups, or an unavailable user manager rather than guessing. It never prints application
data, environment contents, bearer keys, or tunnel credentials.

Gateway apply migrates the legacy owner `gille-autonomy-tick` user timer in the same transaction:
it disables that timer before moving `.env`/`data`, installs an equivalent hardened system timer
under `gille-gateway`, preserves the 05:30 persistent cadence, gives it the migrated state/env and
a service-visible notification hook, then verifies the replacement. A later source deploy detects
the isolated timer and refreshes its hook/unit instead of recreating the owner user timer. Rollback
removes the isolated timer and re-enables the legacy user timer only after restoring its original
state/config. Do not work around this contract by sharing the gateway service group with the owner
user or by leaving a second `.env` in the owner home.

Run the services in this order, stopping if any preflight or verification fails:

```bash
sudo scripts/service-isolation.sh preflight --service gateway
sudo scripts/service-isolation.sh apply --service gateway --ack-service-restart
sudo scripts/service-isolation.sh preflight --service cloudflared
sudo scripts/service-isolation.sh apply --service cloudflared --ack-service-restart
sudo scripts/service-isolation.sh preflight --service llama-swap
sudo scripts/service-isolation.sh apply --service llama-swap --ack-service-restart
```

The gateway state and environment move to service-restricted roots, but the reviewed application
tree is made visible only as an exact read-only mount; the rest of the owner home is masked. Its
code-loop path gets a distinct `gille-gateway` user manager with lingering enabled, a dedicated
pinned Pi runtime, and just `models.json`. The migration rejects `auth.json` in that runtime and
does not copy the owner's Pi configuration or home directory. The workroot is service-owned.

Cloudflared's configuration and credentials become `root:gille-cloudflared` (directory `0750`,
files `0640`): the network-facing process may read but not replace them. Llama-swap receives no
general Linux capabilities; its only deliberate sandbox exception is direct access to the specific
render/card devices and membership in `render`/`video`, needed for hardware inference. It remains
loopback-only. The source/model/runtime mounts are exact read-only paths, not a broad owner-home
mount.

Each attempted apply creates a sanitized unit/plan backup record before moving state, so it is
available even if the restart or verification fails. Record in the private operations tracker:

- service name, UTC start/end, resulting `systemctl show` identity/sandbox summary, and health
  status—not environment/configuration contents;
- the backup record path printed by the script, deployed commit marker before/after, and whether a
  restart interrupted MCP traffic; and
- a result of `verify` plus the public-edge verifier for a gateway change.

If an already-isolated gateway predates the reviewed user-manager ordering (issue #197), deploy
the accepted source revision first, then refresh only its isolation drop-in:

```bash
sudo scripts/service-isolation.sh refresh-isolation --service gateway --ack-service-restart
sudo scripts/service-isolation.sh verify --service gateway
```

When only `package-lock.json` changes on an already-isolated gateway (INFER-587), you do **not**
need `refresh-isolation --ack-service-restart` (which restarts `user@UID.service` and
`home-gateway.service` under an exclusive maintenance fence). `scripts/deploy-gateway.sh deploy <sha>`
automatically runs `scripts/service-isolation.sh refresh-codeloop-toolchain --service gateway` in
isolated mode after health, capability, and public-edge probes pass, atomically updating the
`/var/lib/gille-inference/gateway/node_modules` pointer while leaving prior immutable version
directories intact for already-running jobs. To repair drift from an earlier deploy on the host
directly without a restart:

```bash
sudo /home/magnus/home-server-eval/scripts/service-isolation.sh refresh-codeloop-toolchain --service gateway
sudo /home/magnus/home-server-eval/scripts/service-isolation.sh verify --service gateway
```

Note: toolchain version directories are verified *before* flipping the live pointer, and are
serialized with other `service-isolation.sh` mutations via `/run/gille-service-isolation.lock`.
They are keyed solely by the `package-lock.json` SHA-256: if an existing version directory has
drifted, remove it before re-running; after a Node.js major/ABI upgrade, remove the version
directory for the current lockfile so native addons (for example `better-sqlite3`) are copied
anew from the freshly rebuilt live tree.

The refresh requires the dedicated lingered user manager to be healthy before mutation, backs up
the exact prior drop-in, orders `home-gateway.service` after the resolved
`user@<gille-gateway-uid>.service`, then restarts both units and verifies that a user-manager
transport is visible inside the gateway's mount namespace. It binds the dedicated manager's
runtime directory read-only, so replacement socket paths resolve after the manager restarts;
`systemd-run --pipe` needs the ordinary session bus to pass stdio file descriptors. The
dedicated user manager spawns each transient code-loop service, so `pasta` can
construct its namespace without granting `AF_NETLINK`, TUN, or weaker
`NoNewPrivileges`/device policy to `home-gateway.service`; the model-driven bwrap cage still
receives no host `/run` mounts or session-bus access. Isolation-only runtime variables also take
precedence over legacy owner-home Pi paths retained in the migrated secret file, so rollback does
not require rewriting that file and the cage binds only the dedicated service-account runtime.
The refresh also copies the deployed check toolchain into a root-owned, lockfile-addressed mirror
under `/var/lib/gille-inference/gateway`; the cage binds its stable `node_modules` pointer read-only
directly above the dedicated workroot, preserving normal Node/npx parent lookup without requiring
any traversal of the owner home. It also replaces the dedicated Pi provider file with the reviewed
committed template, verifies it byte-for-byte, and transactionally restores the prior file if the
refresh fails. This prevents a legacy literal `HS_API_KEY` value or missing `authHeader:true` from
bypassing the ephemeral per-run relay capability. Existing toolchain versions remain immutable for
already-running jobs. If restart or
verification fails, it restores the prior drop-in and verifies the recovered gateway before
returning failure. This fixes the boot race
without weakening the code-loop cage or treating a host-visible bus as proof that the service
namespace can reach it. Complete recovery with one harmless owner-agent `ask` and one harmless
seed-file `code_loop` smoke from a supported client; the latter must still prove every cage marker
before inference begins.

The initial gateway migration and recovery refresh install a reviewed drop-in for that exact
dedicated `user@UID.service`: `Restart=on-failure` and `OOMScoreAdjust=-500`.
A release that restarts the gateway and then changes its manager requires an exclusive fence
that survives gateway restarts. Open the canonical exclusive maintenance window and let work
drain first. Before the first gateway restart, install a temporary root-owned systemd runtime
override setting `HOMESERVER_STARTUP_EXCLUSIVE_UNTIL` to the approved window's **same fixed**
canonical UTC ISO timestamp (at most 30 minutes ahead). The accepted gateway must support this
setting before any manager refresh. It overrides both inference lanes across process restarts;
closing a process-local window or posting `{on:false}` does not clear it. It does not acquire a
GPU lease, so it supplements the canonical window rather than replacing the initial drain.

Read back `/admin/maintenance` as `maintenance:true,mode:"exclusive"` after each gateway restart
and before any manager mutation or recovery. Confirm sufficient remaining window time and bound
the complete refresh command, including restoration, to finish before that deadline. A timed-out
`systemctl` client does not cancel an accepted manager job: reconcile the operation's exact
systemd jobs and prove they have settled before releasing the fence. An expired
fence or lease-loss/restore anomaly stops further mutation; do not silently extend the window.
Refresh verifies the loaded soft dependency graph, restarts the manager with its new OOM score,
checks that the current gateway PID stayed unchanged, then restarts the gateway last. Its
post-restart verification and any automatic unit restoration must still run under the startup
fence. On failure, restore units/manager while that accepted gateway is fenced; restore an older
gateway without startup-fence support only **after** all manager changes are complete. In that
recovery branch, remove the temporary override and reload systemd while the current process is
still fenced, then redeploy the older code as the actual final gateway restart.

When the release and any recovery are verified, remove only the temporary runtime override,
reload systemd and restart the gateway as the last mutation to restore normal admission. Read
back normal admission and the absent startup override. The fixed fence also expires automatically
at its original deadline; a stale override never extends it after restart. A later manager recovery should
leave the gateway process running while its directory mount sees replacement bus sockets.
An intentional gateway stop does not trigger a restart. The refresh backs up and restores both
unit drop-ins together on failure; it rejects an existing manager drop-in whose contents differ
from the reviewed template. Gateway migration rollback removes the owned manager drop-in.
Before owner-attended rollout, verify the resolved systemd dependencies, exercise an unexpected
manager failure on a non-production unit, and check ordinary inference plus a caged code-loop
smoke. `/healthz.codeLoopTransport` and `m5 doctor` report only the content-free socket-listener
observation, not end-to-end code-loop readiness.

Rollback is likewise one service at a time and explicit:

```bash
sudo scripts/service-isolation.sh rollback --service gateway --ack-rollback
```

It stops the selected service, restores only its moved source paths, removes the isolation
drop-in and its exact owned manager recovery drop-in (leaving other pre-existing drop-ins intact),
reloads systemd, and demands a recovered
legacy `magnus` unit. It refuses any merge with a non-empty original state directory. The
dedicated inactive account/runtime is retained, mode-restricted, for forensic recovery; delete it
only in a separate owner-approved cleanup.

### Verifying what's actually deployed

```bash
scripts/deploy-gateway.sh verify
```

Read-only — never syncs, restarts, or writes anything. Reports the `.deployed-commit` marker plus a
content spot-check (sha256 of `src/homeserver/learning-task-contract.ts` and
`src/homeserver/gateway.ts` against that commit in your local checkout), so a stale marker or a
hand-edited file on the box shows up as an explicit `MISMATCH` instead of a false green.

File identity does not prove which code the running process has loaded. When a release changes
gateway behavior, also confirm that the gateway restarted after the payload update and verify
the changed behavior through its client surface. For MCP tool changes, reconnect and inspect
`tools/list` before making bounded functional calls. Missing new tools or fields fails acceptance
even when the marker and file hashes match.

### Rollback

**Run every key command below against the live keystore.** On the isolated gateway the live DB is
`/var/lib/gille-inference/gateway/data/eval.db`; the unit bind-mounts it over `./data` only
inside its own namespace, so `./data/eval.db` or a stale `EVAL_DB_PATH` in an ordinary shell is a
different database and would report "no active keys" while the live ones stay valid. Run them as
the gateway user with the path set explicitly. `/home/magnus` is 0750, so `sudo -u gille-gateway`
cannot reach the live tree; run it the way the unit does, with the tree bound into a private
`/home` (INFER-613 found this):

```bash
gwcli() { sudo systemd-run --wait --pipe --collect --quiet --uid=gille-gateway --gid=gille-gateway \
  -p ProtectHome=tmpfs -p BindReadOnlyPaths=/home/magnus/home-server-eval \
  -p WorkingDirectory=/home/magnus/home-server-eval -p NoNewPrivileges=yes -p PrivateTmp=yes \
  -p BindPaths=/var/lib/gille-inference/gateway/data:/home/magnus/home-server-eval/data \
  -p EnvironmentFile=-/etc/gille-inference/gateway/gateway.env -p UMask=0077 -p PrivateNetwork=yes \
  -p PrivateDevices=yes -p CapabilityBoundingSet= -p RestrictSUIDSGID=yes \
  /usr/bin/env EVAL_DB_PATH=/var/lib/gille-inference/gateway/data/eval.db HOME=/tmp \
  /home/magnus/home-server-eval/node_modules/.bin/tsx src/homeserver/cli.ts "$@"; }
gwcli keys inventory --scope render
```

For standalone operator calls outside `gwcli()` (matching `LIVE_KEY_COMMAND` in
`client/m5-provision.mjs`, kept in sync with `GATEWAY_KEYS_COMMAND` in
`src/homeserver/op/root-script.ts`, INFER-598):

```bash
sudo -n sh -c 'set -eu
pid=$(systemctl show home-gateway.service -p MainPID --value)
test "$pid" -gt 0
exec nsenter -t "$pid" -m -- sh -c "set -a; . /etc/gille-inference/gateway/gateway.env; set +a; cd /home/magnus/home-server-eval; exec /usr/sbin/runuser -u gille-gateway -- /home/magnus/home-server-eval/node_modules/.bin/tsx src/homeserver/cli.ts keys \"\$@\"" sh "$@"' sh list --all
```

**Note for `M5_GATEWAY_CLI_WRAPPER` (Hugin's `scripts/rotate-m5-gateway-key.sh`):** that script
requires a **single-line** value, splits it on whitespace (ignoring quotes), and **appends
`keys <action> ...` itself**. Do **not** paste the multi-line `sh -c '...'` block above into
`M5_GATEWAY_CLI_WRAPPER` (it would be rejected or split into broken tokens and pass `keys keys`).
Instead, point `M5_GATEWAY_CLI_WRAPPER` at a whitespace-free wrapper command such as
`sudo -n /usr/local/sbin/gille-gateway-cli` where that root-owned helper runs the same
`nsenter`/`runuser` sequence and forwards `src/homeserver/cli.ts "$@"` (without hardcoding `keys`).

Before revoking, the dry-run must list the keys you know exist (for example `krutrok-render`); if
it lists none, stop: you are on the wrong database. Run each command below through `gwcli` the same way.

**Mandatory before rolling back below the `ask`-scope version (INFER-450).** A gateway build
without the `ask` scope reads a stored owner `ask` row as owner `inference`, silently re-enabling
`ask.files` and ordinary `/v1` inference for that key. Revoke every `ask` key first and verify:

```bash
gwcli keys revoke --scope ask             # dry-run: lists aliases and count
gwcli keys revoke --scope ask --confirm   # one transaction, soft-revoke
gwcli keys inventory --scope ask          # must show no active keys
```

**Also mandatory before rolling back below the `render`-scope version (INFER-562).** An older
build reads a stored `render` row as guest `inference`, giving that key ordinary inference access.
Revoke every `render` key first and verify, the same way. Then run
`sudo bash deploy/krutrok-render/install.sh gateway-lane off` before deploying the older build (a
source redeploy does not remove that systemd drop-in), and after its restart check that
`service-isolation.sh verify --service gateway` passes:

```bash
gwcli keys revoke --scope render             # dry-run
gwcli keys revoke --scope render --confirm
gwcli keys inventory --scope render          # must show no active keys
```

**And before rolling back below the `maintenance`-scope version (INFER-341).** An older build reads a
stored `maintenance` row as owner `inference`. Revoke every `maintenance` key the same way:

```bash
gwcli keys revoke --scope maintenance             # dry-run
gwcli keys revoke --scope maintenance --confirm
gwcli keys inventory --scope maintenance          # must show no active keys
```

**And before rolling back below the `tts`-scope version (INFER-706).** An older build reads a stored
`tts` row as `inference`:

```bash
gwcli keys revoke --scope tts             # dry-run
gwcli keys revoke --scope tts --confirm
gwcli keys inventory --scope tts          # must show no active keys
```

An older build also ignores the YubiKey requirement for admin keys.

Rollback floor: the first release containing the `ask` scope (the merge of the INFER-450 PR).
Rolling back to any earlier revision requires this step. Revoked aliases stay reserved (see the
alias note in `src/homeserver/README.md`), so after rolling forward again mint the replacement
under a NEW alias. `keys revoke --scope` accepts only `ask`, `render`, `tts` and `maintenance`; revoke other keys by alias.

The unit is not a git checkout, so "rollback" means **redeploy a known-good commit**, not
`git revert` on the box:

```bash
(
umask 022  # archived public source must remain readable by the isolated service account
git worktree add /tmp/gille-rollback <known-good-sha>   # the previous accepted commit, see below
cd /tmp/gille-rollback
npm ci
scripts/deploy-gateway.sh deploy <known-good-full-sha>
scripts/deploy-gateway.sh verify
)  # preserve the caller's umask for private operator files
# Only if the selected rollback requires a different client version, restore its retained package:
npm install --global --ignore-scripts <approved-paired-client.tgz>
m5 --profile codex doctor
m5 --profile claude doctor
```

The rollback target is the **previous accepted gateway commit**, currently
**`7659fe7d02d87f76508e40758d7cdb103d6b1677`**, paired with the existing client **`1.5.3`**.
Redeploying this gateway revision preserves the database and live configuration. The separately
installed build worker remains unchanged; worker recovery uses its own exact installer backup and
acceptance procedure in [`docs/m5-remote-build.md`](../docs/m5-remote-build.md).

The older fallback **`bb6afa8946ba2d5fd94c3b0f66fd864e9951dbeb`** with client **`1.5.1`** was
exercised and verified on 2026-10-04. Its runtime matches the previously deployed
`b80b617c6898187e5d552f24ae3bbc7defc9ca3a`, with a safe stdin-header deploy probe added. Earlier
deploy tooling put the bearer in argv; use these reviewed deploy-tool revisions for recovery.
Keep private operator logs separately permission-restricted; `umask 077` during archive
materialization makes the public source unreadable to the isolated service account.

Update the accepted and rollback gateway revisions, paired client, publication status and separate
worker receipt whenever a new deploy is accepted (i.e. whenever
`.deployed-commit` changes on the box), so a future rollback always has a concrete target without
needing to reconstruct one — the box itself keeps no deploy history. If these lines and
`scripts/deploy-gateway.sh verify` disagree about the gateway, the script is right and this file is
stale; verify client and worker identity separately.

### MCP-restart caveat

The gateway process also serves `/mcp` (`src/homeserver/mcp.ts`). A restart drops every live MCP
transport — Claude Code / Codex sessions reconnect on their next call, but anything mid-flight over
that specific connection is interrupted. **Async `code_loop` jobs are not affected**: they persist
in the durable SQLite store (`src/homeserver/code-loop.ts`) and survive the restart; only the live
transport, not the job, is dropped. The bound deploy mode restarts only when rsync
actually transferred a content change (or `DEPLOY_FORCE_RESTART=1`), specifically to avoid
unnecessary MCP churn on a no-op deploy.

For a separately reviewed backend executable replacement, use the
[`llama-swap backend upgrade runbook`](../docs/llama-swap-upgrade.md). It is a distinct operation
from `deploy-gateway.sh`: replacing llama-swap can restart or cycle the gateway, its MCP transport,
and other transitive dependents through effective `Requires`, `PartOf`, `BindsTo`, and start/stop
propagation edges. Inspect the full dependency impact inventory, derive and approve the precise
propagation stop/restart set with baseline states, and preserve ordering-only or unrelated units
before any backend stop or file replacement; the MCP interruption may therefore be broader than the
gateway deploy caveat above. The gateway's process-local `ActiveWindow` does not by itself authorize
or survive this restart-spanning operation. Do not treat the public roster example as live
configuration or copy it over the live config as part of an executable upgrade.

### Memory drop-in review (INFER-354)

Status: the template change below is in the public repository only; it is **not applied to the
live host**. The live drop-in still carries `MemoryMin=20G` until an owner-attended change.

Decision: remove `MemoryMin=20G`. `memory.min` is a hard reclaim exemption (unlike best-effort
`memory.low`). The anonymous working set is about 1 GiB and needs no floor; the only large
resident class is file-backed page cache of the model weights. Every tracked llama-server roster
entry offloads fully to the GPU and none uses `--mlock`, so after the start that cache is not
needed for inference apart from small CPU-resident tensors (for example the token embedding
table); retaining it only speeds a later reload. At the 2026-10-01 OOM about 18.5 GiB of it was
pinned while the same weights were already in GPU memory, removing reclaimable memory the host
needed. Risk if removed: the cache is evicted sooner, so a reload may re-read weights from disk
(slower cold start, no correctness effect). `MemoryLow` is rejected because it is unnecessary and
would still tilt reclaim toward other services.

Owner apply (private operator change; back up the live drop-in first):

0. Precondition, before any edit: confirm the live roster (larger than the tracked example) has no
   entry for which page cache matters after load. Any of these means stop and reassess:
   `-ngl` below the model's layer count; `-ot` / `--override-tensor` (for example `exps=CPU`);
   `--n-cpu-moe` / `--cpu-moe`; `--no-mmap` or `--mlock`; any non-llama.cpp runtime, such as
   native System One.
1. Edit the live `memory.conf` drop-in of `llama-swap.service` (installed from
   [`systemd/llama-swap-memory.conf`](./systemd/llama-swap-memory.conf)) and delete only the
   `MemoryMin=20G` line. Do not touch the other settings.
2. `systemctl daemon-reload`. This applies cgroup resource-control properties to the running unit
   and does not restart it, so a resident model, the gateway (`Requires=llama-swap.service` unless
   already softened) and the MCP transport are not interrupted. Do not `systemctl restart`.
3. Verify. `systemctl show` prints bytes: expect `MemoryMin=0`, `MemoryMax=103079215104` (96 GiB)
   and `OOMPolicy=continue` from `systemctl show llama-swap.service -p MemoryMin -p MemoryMax -p OOMPolicy`.
   Also read the unit cgroup's `memory.min` (expect `0`) and `memory.max` (expect `103079215104`),
   and `memory.min` of the parent slice (normally `system.slice`), which must be `0`. "Unchanged" is
   not enough: with cgroup2 mounted `memory_recursiveprot` (check the cgroup2 mount options), a
   slice's `memory.min` is shared among children without their own floor in proportion to usage,
   so the model service would still inherit most of it. On the M5 this protection came from a
   persistent control drop-in, `/etc/systemd/system.control/system.slice.d/50-MemoryMin.conf`.
   Removing it is a separate owner decision: back it up, run
   `systemctl set-property system.slice MemoryMin=0` (no restart) and verify that the slice's
   `memory.min` reads `0`. Roll back by restoring the backup and running `systemctl daemon-reload`.
   If the cgroup still reads the old value, apply it to the running unit with
   `systemctl set-property --runtime llama-swap.service MemoryMin=0` (no restart) and re-verify.
   Record whether this fallback was used by listing
   `/run/systemd/system.control/llama-swap.service.d/`; that runtime control drop-in outranks `/etc`.
4. Observe over the next model swaps: gateway memory-admission shadow records, no new increase in
   the host-wide OOM counter, and cold-start latency of a model swapped back in.
5. Rollback: restore the backed-up drop-in and `systemctl daemon-reload`. If the step 3 fallback was
   used, also run `systemctl set-property --runtime llama-swap.service MemoryMin=20G` (or remove
   that specific file from `/run/systemd/system.control/llama-swap.service.d/`) and
   `daemon-reload`. Do NOT use `systemctl revert`: it also deletes the reviewed `/etc` drop-ins.
   Repeat step 3 expecting `MemoryMin=21474836480` (20 GiB).

### Hermes Agent for gille-voice (INFER-613)

`deploy/hermes-voice/install.sh` (owner-run root) provisions the locked `hermes-voice` account and
`hermes-voice.service`: Hermes's API server only, on `<tailnet-ip>:8642` for listed client addresses,
egress only to the gateway, a guest key limited to `qwen4-35b-a3b` and `whisper-1`, a 2 GiB state
image and Piper with a Swedish voice. A phone page (INFER-617) is served by `tailscale serve` on
tailnet HTTPS port 8446 (owner's tailnet login only) and needs no host-guard port; direct API clients (`CLIENT_IPS`) need
`ALLOW_TCP="22 8080 8642"` in the host guard below.
Runbook, threat model and owner steps: [`deploy/hermes-voice/README.md`](hermes-voice/README.md).

### Text to speech (INFER-706)

`deploy/tts/install.sh` (owner-run root) installs `gille-tts.service`: a Swedish Piper voice on the CPU,
without network, on a UNIX socket that only root and the gateway's group can reach. The gateway serves it as
`POST /v1/audio/speech` to `tts`-scoped keys once `HOMESERVER_TTS_SOCKET` is set. It copies Python, Piper and the
voice from the Hermes release above. Owner steps: [`deploy/tts/README.md`](tts/README.md).

### Eval replays and model tests (INFER-677, INFER-748)

`deploy/evals-runner/install.sh` (owner-run root) provisions the locked `gille-evals` account and a
timer-started unit that works through a queue of eval replays and model tests. The unit has no network except a proxy
to the gateway. Runbook and design: [`deploy/evals-runner/README.md`](evals-runner/README.md).

### Host guard: no model servers outside supervised units (INFER-595)

`deploy/host-guard/install.sh` is the owner-run root step that keeps login sessions from taking
memory, GPU or tailnet ports away from production. It caps every human login account's
`user-UID.slice` (MemoryHigh 12G, MemoryMax 16G, no swap), removes human accounts from the
`render`/`video` groups (GPU memory is charged to no cgroup), and loads an nftables table that
drops new inbound tailnet traffic except ssh and the gateway (8080), including Docker-published
ports; an `nftables.service` drop-in re-loads the table in the same job that flushed the ruleset,
and a 2-minute timer re-loads it if anything else flushed it. A
`/dev/kfd`/`renderD*` node with any "other" permission bit is narrowed to mode `0660`, group `render`,
only when llama-swap has the render group; display nodes (`card*`) are only reported. Supervised units (llama-swap, gateway, `claude-rc*`, krutrok render, op tool, envelope
units) are not in user slices and are unaffected; llama-swap's `OOMScoreAdjust=900` is unchanged.

```bash
# from the Mac checkout. SHA = the approved full merge commit on main; the bytes come from it,
# never from the working tree, and nothing runs unless the SHA checks out. Use plan first, then apply.
f=$(mktemp) && git fetch origin && [[ $SHA =~ ^[0-9a-f]{40}$ ]] \
  && git merge-base --is-ancestor "$SHA" origin/main && git show "$SHA:deploy/host-guard/install.sh" >"$f" \
  && ssh m5 't=$(mktemp) && cat >"$t" && sudo bash "$t" plan; rc=$?; rm -f "$t"; exit $rc' <"$f"; rc=$?; rm -f "$f"; (exit $rc)
sudo m5-host-guard lift 120                     # maintenance window: memory cap off, self-restores; holds the M5 job queue (INFER-604)
sudo m5-host-guard rollback                     # remove everything
```

GPU evaluation envelopes that launch their model with `systemd-run --user` (for example
`scripts/achilles-glm52-m5.sh`) lose the GPU groups and sit under the 16G login cap after apply.
Use `npm run maintenance:gpu` instead (INFER-599, `docs/gpu-window-launcher.md`): it opens the
exclusive window, runs the job as a bounded system unit with `SupplementaryGroups=render video`,
and releases the window only when the unit is proven gone. The release canary
(`npm run op -- canary`, `docs/release-canary-runbook.md`) holds its own window and is unchanged.
`maintenance:run` also checks before it releases: a transient system unit with the GPU groups that
appeared inside the window, or a unit named with `--guard-unit`, keeps the fence until it is gone
or the window expires.
Apply refuses while a login session holds the GPU. Verify exits 3 ("GPU barrier INCOMPLETE")
while login processes still carry the render group (log out / restart tmux) or a device stays
world-accessible.

Another tailnet port needs a merged INFER change first (ADR-010); only then
`sudo ALLOW_TCP="22 8080 <port>" m5-host-guard apply`. Residual risk: an account with passwordless sudo can still
escape; other projects' agents must not log in as the owner (INFER-596). Detection: INFER-594.

### Credential-safe authenticated capability smoke test

Before credential preflight, a repository checkout with Node.js 20+ can inspect local
route prerequisites without reading Keychain or contacting the gateway:

```bash
node bin/m5-network-doctor.mjs
```

This separate command emits one redacted JSON object (`schema_version: 1`). It
checks the `m5-auth` public-base environment variables and reads only the local
Tailscale backend state via `tailscale status --json` (three-second timeout,
bounded output). Both observations are reported even when one fails: for example,
`public_route: "unconfigured"` and `tailscale: "stopped"` can appear together.
It never invokes `m5-auth`, `security`, `curl`, login, or service start/stop commands.
It does not load named-profile configuration, credentials, or connector settings.

Public configuration is `configured`, `unconfigured`, or `invalid_configuration`;
explicit empty bases and inconsistent first-class pairs are invalid, matching
`m5-auth`. Tailscale is `running`, `stopped`, `needs_login`, `needs_machine_auth`,
`starting`, `unknown`, `unavailable`, or `timeout`. Only the allowlisted
`BackendState` field determines a state; failed commands do not prove Tailscale is
stopped. Raw status JSON, peer data, authentication URLs, locators, and stderr are
never emitted or persisted by the diagnostic. Backend state values follow
[Tailscale's status definition](https://github.com/tailscale/tailscale/blob/main/ipn/ipnstate/ipnstate.go).

Exit `0` means the diagnostic completed, **not** that a route is usable; inspect
both fields and the fixed `remediation` messages. Invalid arguments exit `2`.
`gateway_reachability` and `credential` remain `not_checked`, and
`connector_session` remains `not_inspected`. In particular, a `running` backend
does not establish peer reachability, authentication, or inference readiness.
This is a repository-local command, not a newly installed npm or global command.

The bound deploy mode's capability probe calls
`GET /v1/capabilities/learning-task` with `Authorization: Bearer $HOMESERVER_OWNER_KEY` (the env
var name is configurable via `DEPLOY_CAPABILITY_KEY_ENV`) and checks only the HTTP status code. The
key is read from the environment, never placed on the command line, and never appears in the
script's stdout/stderr (covered by a regression test in `tests/deploy-gateway.test.ts`). From a
provisioned macOS owner workstation, use the canonical Keychain-backed check instead of composing
a bearer-bearing `curl` command. For the public check, first configure the intended
`M5_GATEWAY_URL` (gateway root), `M5_OPENAI_BASE_URL`, or legacy `M5_BASE_URL`
(OpenAI bases ending in `/v1`) in the caller's environment. Without one, public mode
exits `2` before Keychain or network access; it does not default to loopback.
The explicit `--tailnet` check selects its own private base:

```bash
m5-auth --check
m5-auth --check --tailnet
```

The helper passes the bearer to `curl` over stdin, discards the response body, suppresses
locator-bearing transport diagnostics, and emits neither the credential nor the endpoint.

### Credential preflight and owner-key rotation (issues #98, #110, #152)

Planned service/harness migrations use the overlap, gateway-observed preflight, atomic commit, and
abort workflow in [`docs/credential-lifecycle-runbook.md`](../docs/credential-lifecycle-runbook.md).
The immediate `keys rotate` ceremony below is retained only for the already-reviewed #98 dedicated
owner-key recovery path; it is not the default for migrating a live consumer because it has no
overlap window.
The planned renewal of the dedicated `gateway-owner` key before it expires is the guided
`m5 … rotate-owner` overlap ceremony described under "Dedicated `gateway-owner` migration" in that
runbook (INFER-602).

The live gateway's active keystore (plus any explicitly configured gateway environment keys) is
the authentication source of truth. The macOS Keychain item used by `m5-auth` is a client-side copy,
not another authority. By default it is service `gille-inference`, account `gateway-owner`; change
those selectors only through `GILLE_KEYCHAIN_SERVICE` / `GILLE_KEYCHAIN_ACCOUNT`.

`m5-auth` is the only approved laptop-side source of this dedicated owner credential. Do not copy a
key from the M5 `.env`, a harness configuration, terminal history, a ticket, or a scratch file. Do
not reuse a routing-lifecycle key, a guest key, or a different service's key. Perform this
owner-only ceremony from a private terminal with history/transcript capture disabled; record only
sanitized aliases, timestamps, HTTP status, and deployed revision in the private operations record.

Run the explicitly configured public and tailnet path checks separately. Their messages and exit codes are
deliberately content-free:

| Exit | State | Operator action |
|---:|---|---|
| `0` | credential accepted | Continue. |
| `1` | Keychain credential missing | Restore the intended item selectors or provision the item through the prompt-only step below. |
| `2` | Invalid arguments or missing/invalid public base configuration | Configure the intended public base or explicitly select `--tailnet`; no credential check occurred. |
| `3` | gateway unreachable | Check transport, DNS/Tailscale, and service health; authentication was not evaluated. |
| `4` | credential present but rejected (`401`) | Reconcile the gateway target first, then rotate if the authoritative active key is actually stale/revoked. |
| `5` | gateway reachable but preflight inconclusive | Inspect gateway service logs; do not infer that the credential is valid or invalid. |

If the configured public check succeeds while the tailnet check returns `4` (or vice versa), do **not** rotate
blindly. Production is intended to expose one gateway process on both paths, backed by one
keystore. Verify that the Cloudflare Tunnel origin and the resolved tailnet target reach the same
running service, deployment revision, working directory, and configured keystore. A path routed to
an old gateway/configuration is source-of-truth drift; rotating the still-valid key would only
revoke a working credential without correcting that routing/configuration fault.

For #98 owner-key recovery only, when both paths reach the authoritative gateway and the stored
credential is genuinely stale:

1. In a private interactive terminal on the live M5, inspect the logical rotation family with
   `gwcli keys list --all`. Identify the intended logical owner alias and
   confirm it is a dedicated owner-tier **admin-scope** key with its intended quota and parallelism
   limits. Do not paste that output into a public ticket if local aliases are sensitive.
2. Rotate that logical family atomically with
   `gwcli keys rotate --alias <logical-alias>`. Do not use a
   revoke-then-mint sequence; rotation preserves the tier/scope/limits and avoids the occupied-alias
   failure described in the CLI documentation. Never target a `-rN` child alias. A failed mint
   rolls the transaction back, but a successful rotation intentionally makes the retired bearer
   permanently invalid.
3. On the macOS workstation, update only the canonical Keychain item with a prompt, keeping the
   plaintext out of argv and shell history:

   ```bash
   security add-generic-password -U -a gateway-owner -s gille-inference -w
   ```

   Enter the one-time value at the password prompt. Do not put it in an environment file, harness
   config, issue, chat, clipboard manager, or command argument. If custom selectors are in use,
   substitute those selector names, not the credential value.
4. Re-run both `m5-auth --check` commands. Acceptance requires `0` on each intended path. If one
   still returns `4`, stop and reconcile path/deployment parity rather than rotating again.
5. In the same private ceremony, use an approved secret-safe operator path to send the retired key
   only to the content-free capability endpoint and verify `401 invalid_api_key`. Record only that
   sanitized status. If it is accepted, stop: do not deploy and investigate the selected logical
   family before retrying.
6. Export the replacement only through `m5-auth --env --tailnet` and run
   `scripts/deploy-gateway.sh deploy <accepted-full-sha>`. Its authenticated capability probe is
   the deploy-side verification; no alternate credential transport is permitted.

If the replacement cannot be stored or authenticate, rotate another replacement in the same logical
family, update the Keychain item, and repeat the two non-emitting checks. Leave the gateway running
on its last known-good deployment; do not weaken authentication or substitute an unrelated credential.

### Adopting a routing-table change (routing-lifecycle-cli.ts)

`scripts/routing-lifecycle-cli.ts` (issue #7) is the reviewed GENERATE → VALIDATE → REVIEW →
DEPLOY/RELOAD → CANARY → ROLLBACK lifecycle for `docs/m5-routing.json`. `review` never mutates
anything; `adopt` is the only mutating command and requires a recorded human approval
(`--approved-by`/`--reason`/`--decision-ref`) — there is no flag that skips it.

**First live adoption (2026-07-20, grimnir#88) found two operability gaps, both caught safely by the
fail-closed rollback with zero production impact** — issues #37 and #38 fixed both:

1. **The live #6 calibration gate is now wired in.** `review` (and `adopt`'s re-validation) evaluate
   the current calibration gate from ledger evidence instead of defaulting to `null`. A `null` or
   `HOLD` gate is most restrictive and REFUSES any route change explained only by organic-judge
   evidence — this was already true of the underlying `validateCandidate` logic; #37 was that the
   CLI never sourced a live gate to check it against. Pass `--calibration-gate <path>` to use a
   specific, previously human-reviewed decision (e.g. one with a recorded `enabling`) instead of the
   live computation.
2. **`adopt` now resolves the gateway URL and admin key without manual flags**, so a cron/no-flag
   adoption on the box works once the environment below is set:
   - **Gateway URL** — `--gateway-url` (explicit) > `GATEWAY_URL` env (explicit) > the gateway's OWN
     configured listener (`HOMESERVER_HOST`/`HOMESERVER_PORT`, the exact host/port `gateway.ts`
     binds — see `resolveGatewayUrl` in the script). In the live deployment `HOMESERVER_HOST` is
     already set to the box's tailnet interface (issue #23), so this now resolves the REAL listener
     automatically instead of defaulting to `http://127.0.0.1:8080` while the gateway binds only the
     tailnet address.
   - **Admin key** — `ROUTING_LIFECYCLE_ADMIN_KEY` is checked first; `HOMESERVER_OWNER_KEY` can be
     the fallback only when it contains an owner-tier key with `admin` scope. Owner-tier keys default
     to `agent` scope, which cannot call `/admin/*`.
     **Neither is guaranteed to be present in the deployed gateway `.env` today** — confirm on the
     box and add whichever is missing:
     ```bash
     tsx src/homeserver/cli.ts keys mint --alias routing-lifecycle-cli --tier owner --scope admin
     # add the printed key to /etc/gille-inference/gateway/gateway.env as ROUTING_LIFECYCLE_ADMIN_KEY=<key>
     # (legacy non-isolated installs used /home/magnus/home-server-eval/.env)
     # (or reuse an existing HOMESERVER_OWNER_KEY value already exported for deploy-gateway.sh)
     ```
     A missing key produces an actionable `reload-failed` error naming both env vars — never a
     hardcoded/fabricated key, and never a silent skip of authentication.

**What the deployed `.env` must contain for a zero-flag/cron `adopt`:** `ROUTING_LIFECYCLE_ADMIN_KEY`
(or `HOMESERVER_OWNER_KEY`) set to an owner-tier `admin`-scope bearer key, and `HOMESERVER_HOST` set to the box's
tailnet interface (already true per the "Access-control posture" note above this file). Nothing else
is required — `--gateway-url` and `--calibration-gate` remain available as explicit overrides for a
one-off or non-standard run.

```bash
# review (dry-run, safe to run any time — never mutates anything)
tsx scripts/routing-lifecycle-cli.ts review --out /tmp/routing-review.json

# adopt (the ONLY mutating command — requires a human-recorded approval)
tsx scripts/routing-lifecycle-cli.ts adopt --artifact /tmp/routing-review.json \
  --approved-by <name> --reason "<why>" --decision-ref <issue/PR>
```

## Configuration

All knobs are environment variables — see [`env.example`](./env.example).
The ones that shape best-effort behaviour:

| Var | Default | Meaning |
|---|---|---|
| `HOMESERVER_PORT` | `8080` | gateway configured listen port |
| `HOMESERVER_MAX_INFLIGHT` | `2` | global GPU slots; guests get `503` past this |
| `HOMESERVER_DEFAULT_MODEL_MAX_INFLIGHT` | unset | optional default per-model concurrent slot cap for unlisted or model-agnostic requests (integer `1–64`, fail-closed, clamped to `HOMESERVER_MAX_INFLIGHT`; unset inherits `HOMESERVER_MAX_INFLIGHT`); live `.env` activation is a separate owner-attended change under ADR-010 / INFER-792 |
| `HOMESERVER_MODEL_MAX_INFLIGHT` | empty | optional comma-separated `model=cap` per-model concurrent slot overrides (integer `1–64`, fail-closed, clamped to `HOMESERVER_MAX_INFLIGHT`), e.g. `qwen4-35b-a3b-loom=4,muse-glimmer-1.5-30b-thinkingless-loom=4,nemochonk-nano-95b-a7b-gufo=4`; live `.env` activation is a separate owner-attended change under ADR-010 / INFER-792 |
| `HOMESERVER_OWNER_QUEUE_MAX_MS` | `5000` | how long an owner request may queue before `503` |
| `HOMESERVER_SSE_KEEPALIVE_AFTER_MS` | `80000` | silence after which a streaming chat call that came through Cloudflare (peer in `HOMESERVER_TRUSTED_PROXIES`) is answered `200` and kept alive with SSE comments; must stay below Cloudflare's ~100 s limit; `0` turns it off |
| `HOMESERVER_SSE_KEEPALIVE_INTERVAL_MS` | `15000` | silence between those comments; `0` or less means the default |
| `HOMESERVER_RESIDENT_SETS` / `HOMESERVER_RESIDENT_LANE_MODEL` | empty | models that stay loaded together, and the decision model with its own slot; must match the `matrix` in the live llama-swap config, see [`src/homeserver/README.md`](../src/homeserver/README.md#resident-decision-model-infer-746) |
| `HOMESERVER_DELEGATE_JOBS` | `on` | `off` refuses new `POST /delegate/jobs`; accepted jobs can still be read |
| `HOMESERVER_DELEGATE_JOB_QUEUE_MAX_MS` | `900000` | how long an accepted delegate job may wait for a slot before it fails with `queue_timeout`; at most `2147483647` (about 24 days) |
| `HOMESERVER_BUSY_RETRY_AFTER_S` | `2` | `Retry-After` seconds on `503` |
| `HOMESERVER_PER_REQUEST_MAX_TOKENS` | `12288` | fleet default and ordinary-model hard `max_tokens` cap |
| `HOMESERVER_MODEL_MAX_TOKENS` | `vibethinker-3b=32768` | comma-separated exact-model explicit-request ceilings; omitted requests still use the fleet default |
| `HOMESERVER_OWNER_MAX_TOKENS` | `262144` | explicit-request `max_tokens` ceiling for owner-tier keys with no credit cap or daily budget, on chat completions and MCP `ask` (never below a model ceiling); guests keep the fleet/model caps and omitted requests the fleet default |
| `HOMESERVER_KEY_DEFAULT_{RPM,TPM,DAILY_TOKENS,MAX_PARALLEL}` | `60 / 60000 / 0 / 1` | quota defaults for newly-minted keys |
| `HOMESERVER_OAUTH` / `HOMESERVER_OAUTH_ISSUER` | `off` / unset | OAuth 2.1 on `POST /mcp` for claude.ai connectors (INFER-518); issuer must be the bare public https origin |

> **Note on `DAILY_TOKENS=0`** — `0` means *unlimited*. For guest keys you
> almost always want an explicit non-zero `--daily` at mint time, so a leaked
> key is damage-capped (see `SLA.md` §6). The mint command takes per-key
> overrides; the env defaults are just the fallback.

## Post-deployment evolution

The M5, Qwen3-Coder-Next-80B, llama-swap backend, production gateway, and load/soak gates are live.
Current work concerns evidence quality, routing policy, model-roster evolution, and trust-aware
fallback rather than arrival provisioning. See [`../docs/ROADMAP.md`](../docs/ROADMAP.md) and the
repository's open issues.

## See also

- [`ONBOARDING.md`](./ONBOARDING.md) — what you send a friend.
- [`SLA.md`](./SLA.md) — the published best-effort service level.
- [`../src/homeserver/README.md`](../src/homeserver/README.md) — component internals + full gateway API table.
- [`../docs/m5-restart-guard.md`](../docs/m5-restart-guard.md) — planned restarts after package updates
  (`deploy/restart-guard/`, INFER-681).
- [`../docs/m5-observe.md`](../docs/m5-observe.md) — read-only host observer (`deploy/m5-observe/`,
  INFER-594): what runs where, listeners, memory/GPU, OOM kills; installed by the owner as root.
