# Release canary runbook (`npm run op -- canary`)

- **Tickets:** `INFER-592` (this procedure), `INFER-583` (first use: LFM3-1.7B)
- **Procedure:** [ADR-011](./adr-011-guided-operator-procedures.md); code in
  `src/homeserver/op/procedures/canary.ts`, runner `scripts/release-canary.ts`, pure logic
  `src/homeserver/release-canary.ts`
- **Config:** `deploy/canary/current.json` (reviewed in a PR; one model at a time)

## What it does

Measures a new model on the production llama.cpp runtime before any promotion. The owner runs one
command on the M5, as `magnus`, from a clean checkout of merged `main`:

```bash
cd ~/repos/gille-inference && git checkout main && git pull --ff-only && npm ci
npm run op -- canary run
```

**Agent start (INFER-655, default since 2026-12-20).** The owner does not have to run it. This
project's agent asks the owner in the thread for one run, and the ask is the evaluation envelope
(AGENTS.md "Controlled-evaluation envelope"). It states:

- the goal and the model; the arms (labels) and what the config measures;
- host M5; the llama.cpp runtime (config `runtimeBin` release) and the live gateway commit
  (`.deployed-commit`); the GGUF (and draft) paths with their pinned sha256 prefixes;
- what the run changes, and nothing else: units `canary-<run>-dryrun` and `canary-<run>`
  (transient, as the owner, GPU groups only on the live unit); a short-lived maintenance key
  `op-canary-<run>-k<n>` minted, held in `/run/m5-op/<run>/` and revoked at `finish`/`abort`; the
  exclusive maintenance window opened and released by the runner; a transient loopback
  llama-server on the config's port; files under `~/m5-op/` (run state, launch records, staged
  copy; the staged copies of earlier runs whose state says finished or aborted are removed),
  `~/canary/` (three gateway settings, no secrets) and `~/eval-runs/canary/<run>/` (results);
- the ceilings: the config's start floor (usable memory), 30 GB free disk, the runtime limit and
  window below, one run;
- what it never changes: the llama-swap roster or residency, the gateway code or configuration,
  production keys, other projects' units;
- the five `--expect` facts: model, first 12 hex of the config's sha256, tool_choice none mode
  (`gateway` or `raw`), runner commit (12 hex), live gateway commit (`gateway=`, first 12 hex of
  `.deployed-commit`, re-read right before start, right after the window opens, and before every
  arm's model start — revalidating the exclusive window and re-checking `.deployed-commit`
  synchronously right before spawning `llama-server`; a redeploy or a missing file (a deploy
  removes it first) refuses the start or stops the run before the next canary server; a deploy
  after a server starts restarts the gateway, which drops the window, and the runner's window
  check stops the run; `scripts/deploy-gateway.sh deploy` also refuses to start while an
  exclusive maintenance window or `canary-*.service`/`gate-b-*.service`/`roster-*.service` unit is
  active/activating/deactivating/reloading unless `DEPLOY_ALLOW_DURING_MAINTENANCE=1` is set for
  explicit incident containment — which also downgrades maintenance probe failures to warnings for
  crash-loop rollback (INFER-657); this is a one-time check before the deploy starts, not a lock,
  so do not start a canary/gate-b/roster run while a deploy is in progress until host-side
  deploy-lock serialization lands);
- the time window and longest runtime (config `windowSeconds`, unit `RuntimeMaxSec`), and that the
  gateway is exclusive (other projects get "not available") for that long;
- the models loaded in llama-swap just before the ask (host snapshot): the approved resident set,
  passed as `--residents <m1,m2>` (`-` = none). After the drain the runner compares the window's
  resident list with it: fewer is fine (a model may have unloaded by its TTL), but any model
  outside the set stops the run before a canary server starts and the window is released; then
  the agent asks again. The canary never loads or unloads a model in llama-swap and `finish`
  requires that nothing new was loaded; it does not reload a model that unloaded by its TTL;
- the absolute end time the yes covers (`--not-after`, UTC); the run is refused if its window
  would end later, and an unused yes expires then;
- the stopping conditions (preflight problems, OOM, protected-service change, start floor, window
  end) and that `finish` verifies restoration, revokes the key and nothing is promoted;
- the write lock from the project coordinator.

Keep the ask short and in plain Swedish, but leave none of these out: a yes to a narrower ask does
not authorize the procedure. Only a yes from the owner to that ask counts; its message id is `<message-id>`. Then the agent
runs, from the owner's Mac Remote Control session:

```bash
ssh m5 'cd ~/repos/gille-inference && git checkout -q main && git pull -q --ff-only && npm ci --silent && \
  npm run op -- canary run --approved-by-chat <message-id> --not-after <YYYY-MM-DDTHH:MMZ> --residents <m1,m2|-> --expect runner=<sha12> \
  --expect model=<model> --expect config=<sha12> --expect toolChoiceNone=<gateway|raw> \
  --expect gateway=<sha12> --no-wait'
```

and `npm run op -- canary finish` once the unit has exited. Any fact that differs from what the
dry run finds stops the run with `APPROVAL_MISMATCH` before anything starts; then the agent asks
again with the new facts. Each yes starts one run: reusing the same message id is refused with
`APPROVAL_USED`; a yes whose end time has passed, or would pass before the window ends, with
`APPROVAL_EXPIRED` (checked before sudo, before the key and at start). The dry run and the unit run
from a read-only copy of the verified commit (`~/m5-op/stage/<run-id>/`, INFER-656), so later
changes to the M5 checkout do not reach the run; `op` also re-checks the checkout right before
start (`CHECKOUT_CHANGED`) and writes each exact launch (dry run and start) to a content-addressed
`launch[-dryrun]-<sha12>.json` first. Sudo needs no password on the M5 (`sudo -n` first, ADR-011).

**tool_choice "none" (INFER-608).** The runner reads the serving gateway's
`GET /admin/maintenance/window` (the key check it already makes; gateway-local, no backend request).
Only when it advertises `toolChoiceNone: "strip-tools-v1"` (the gateway removes tools for
`tool_choice: "none"`) does the tool-call gate run with `--gateway-tool-choice-none`, so the raw
request is informational and the gateway-forwarded one blocks. Otherwise the raw request blocks.
The dry run shows the mode before the owner types `canary`, and `op canary` passes the confirmed
mode to the unit (`CANARY_TOOL_CHOICE_NONE`); if the live mode differs at start, the run stops in
preflight with a receipt and a revoked key, before any window. `plan.json`, `receipt.json`
(`gatewayToolChoiceNone`) and `summary.md` record it. So deploy a gateway with the strip before a
canary whose model leaks call markup under raw `tool_choice: "none"`, and promote such a model only
behind such a gateway. Not covered by the gateway mode: histories with `tool_reference` parts
(deferred tools), which the gateway forwards with tools unchanged; a model that needs that path
gets its own blocking case first.

The tool checks the checkout and the box, asks for the sudo password, mints a short-lived maintenance
key `op-canary-<run>-k<n>` (2.5 h) that nobody sees, dry-runs the runner in the unit's exact
identity, and asks the owner to type `canary`. It then starts the transient system unit and waits
in the same terminal. When the unit has exited it verifies the receipt, asks for sudo once more,
revokes the key and prints the result block for the ticket. Closing the terminal does not stop
the run; `npm run op -- canary finish` picks it up later. The wait holds no lock, so
`npm run op -- canary stop` or `abort` work from a second terminal meanwhile.

Inside the unit the runner:

1. Opens the exclusive maintenance window (at most 90 minutes, TTL ends 2 minutes before the
   approved end, the last 15 minutes reserved for cleanup).
2. For each arm in the config: starts a transient `llama-server` on `127.0.0.1:<port>` with
   `--alias <model>`, waits for `/health`, runs `scripts/release-canary-suite.py` and (when
   `toolcallTrials > 0`) `scripts/toolcall-agentic-gate.py run` plus `summarize`, then stops the
   server (SIGTERM, SIGKILL after 30 s) and proves the port closed. Optional arms only start when
   enough window time is left.
3. Samples every 2 s and stops on: usable memory < 8 GiB, any new OOM kill, a protected unit
   (home-gateway, llama-swap, cloudflared, and claude-rc if loaded) changing state, main PID or
   restart count, or < 30 GB free disk.
4. Reads llama-swap `GET /running` and requires that nothing new became resident (models may only
   have left through their TTL).
5. Releases the window only when every server it started is proven stopped, llama-swap residency
   was read and gained nothing, and no host anomaly fired (a new OOM kill or a protected unit
   change, or a host that can no longer be read). Anomalies are tracked apart from the first stop
   reason, so an earlier memory stop never hides them. Otherwise the gateway keeps the fence until its TTL, `finish` reports NOT verified and
   keeps the key, and the owner looks at the box before `abort` (envelope rule in `AGENTS.md`).
   A memory or disk floor stop ends the arms but still releases the window: the verdict is NO-GO.
6. Asks the gateway at the end whether any window is still active, whatever happened before
   (an open that timed out after the gateway committed it shows up here).
7. Revokes its own key once the end state is verified, and writes `receipt.json`, `summary.md`,
   `samples.jsonl` and per-arm logs under `~/eval-runs/canary/<run>/<timestamp>/` (0700/0600).

It never loads or unloads a model in llama-swap, and never changes the roster, the gateway
configuration, firewall or any key other than its own. Promotion is a separate step with its own
owner confirmation (INFER-563).

## GPU access after the host guard (INFER-595, INFER-637)

The INFER-595 host guard removed human accounts from `render`/`video` and narrowed `/dev/kfd` and
`/dev/dri/renderD*` to group `render`. The canary unit runs as the owner in the system slice, so it
sets `SupplementaryGroups=render video` itself; the plan shows this in the start step. The dry-run
unit does not get the groups: it starts no server.

**Prerequisite for this launcher (owner decision 2026-12-19, INFER-637):** this procedure may run
after the host guard without INFER-599, because the one unit that holds the GPU groups is also the
unit that opens the verified exclusive window, is gone before the gateway fence ends
(`RuntimeMaxSec` = window − 300 s stop grace − 310 s; the runner refuses to start more than 60 s
late, starts no server unless the fence the gateway granted covers the unit's latest end plus 60 s,
and re-checks the window before every server launch),
starts servers only inside it on loopback, and releases it only after every server is proven
stopped; if the runner dies, the gateway keeps the fence until its TTL. Every **other** GPU
envelope starts through `npm run maintenance:gpu` (`docs/gpu-window-launcher.md`); `systemd-run
--user` children stay blocked.

## Start floor

`minStartUsableGiB` (optional, integer 8–120, default 8; an explicit `null` is refused) is checked
read-only by `op canary` before sudo or a key, in the runner's preflight, and again before **every**
server launch. Below it a required arm stops the run (NO-GO) and an optional arm is skipped; a
failed memory read stops the run but still goes through the final host and residency checks. The
8 GiB floor during the arms is unchanged.

## Verdict

`GO` only when every required arm ran, its server became healthy and stopped cleanly, the suite
exited 0, the tool-call gate (if configured) is `QUALIFIED`, no stop rule fired, the window was
released and llama-swap residency is unchanged. Only the summary table goes to the ticket; raw
answers stay on the box.

## Current config

`deploy/canary/current.json` is INFER-637 NemoChonk Nano canary 2 (own MXFP4+MTP GGUF, runtime
llama.cpp `87a9305`, start floor 72 GiB): required `bf16-mxfp4` (text, long 32K/64K/120K with a
2048-token needle budget because the template always thinks, speed, tool-call gate), then optional
`mtp2` and its matched control `nomtp`, which differ only by `--spec-type draft-mtp
--spec-draft-n-max 2`. Run it only after the INFER-608 gateway is live, so the dry run shows the
gateway tool_choice none mode. The model is retired (INFER-773) and its GGUF may be deleted: choose a new
config before the next run. Earlier configs are kept as test fixtures: INFER-647 Glimmer 1.5
(`tests/fixtures/canary-glimmer15.json`), NemoChonk canary 1 from 2026-12-19
(`tests/fixtures/canary-nemochonk.json`) and INFER-583 LFM3 (`tests/fixtures/canary-lfm3.json`).

**Named configs (`--config <name>`, INFER-645).** Additional reviewed configs live alongside
`current.json` under `deploy/canary/<name>.json` and are selected with
`npm run op -- canary plan|run --config <name>` (strict allow-list `[a-z0-9][a-z0-9-]{0,63}`;
`current.json` remains the default and `--expect config=<sha12>` pins the exact selected file).
For example, `deploy/canary/infer-645-qwen4-parallel.json` holds the 4-arm `qwen4-35b-a3b`
parallel GPU batching spike (Arms A–D: `-np 1/2/4`, `-c 128K/256K`; optional Arm E stays out of the
automatic run until Arm C measures ≥ 20 GiB headroom under load). An arm may set an optional
`benchmark` object (running `scripts/strix-server-benchmark.ts` against the loopback server with
generated, schema-validated `provenance.json`, explicit `cachePrompt: false` for cold timing, the
runtime bundle `bin/` directory re-verified before every launch, and `--metrics-url .../metrics`
when `--metrics` is in `serverArgs`), with or without `suiteArgs`. Runs containing benchmark arms
report `EVIDENCE_ONLY` rather than `GO`, so spike throughput and headroom thresholds are never
conflated with a qualification verdict. For same-model benchmark spikes, a model already present in
the approved prior resident set may stay resident unchanged; if it was absent before the window it
still fails closed. Up to 6 arms are allowed.

Benchmark configs require a **sixth** `--expect` fact in agent-start approvals:
`--expect runtime=<sha12>` (first 12 hex of `runtimeBundleSha256` — the SHA-256 over the sorted
file hashes and symlink targets of the runtime `bin/` directory, shown by `--dry-run`). Pass it
alongside the other five facts:

```bash
npm run op -- canary run --config infer-645-qwen4-parallel --approved-by-chat <message-id> \
  --not-after <YYYY-MM-DDTHH:MMZ> --residents <m1,m2|-> --expect runner=<sha12> \
  --expect model=qwen4-35b-a3b --expect config=<sha12> --expect toolChoiceNone=gateway \
  --expect gateway=<sha12> --expect runtime=<sha12> --no-wait
```

**AMD Loom arms (INFER-537).** An arm with a `loom` object (`contextCapacity`, `draftDepth`) runs on
`loom-serve` instead of llama-server; its `serverArgs` must be empty. The config's `loom` block names a
manifest under `deploy/canary/loom/`, the manifest's sha256, the staged tree and the memory budget.
`minStartUsableGiB` must cover the budget plus 8 GiB.

- **Pinning.** `python3 -I scripts/pin-loom-package.py --package loom-fun/<repo> --revision <commit>
  --preset <preset> --sdk-from <existing manifest> --out deploy/canary/loom/<name>.json` writes the
  manifest of a published package. It reads only Hugging Face, and its output is reviewed like any pin.
- **Staging.** `python3 -I scripts/stage-loom-canary.py deploy/canary/infer-537-loom-qwen4.json` builds
  the tree. It hard-links local weights that match the pinned sha256, downloads the rest from pinned
  URLs, verifies every file and refuses to leave less than 60 GB free. `--dry-run` writes nothing.
  It starts no server and needs no GPU window, but it writes to the M5 and so needs the usual ticket.
- **Verification.** The runner refuses the run unless the tree holds exactly the pinned files. It hashes
  them in preflight and again before every Loom arm, and a mismatch stops the whole run.
- **Network.** loom-serve's HTTP listener includes unauthenticated model administration. It therefore
  listens only on a UNIX socket in the arm's 0700 directory, and the runner relays `GET /health` and
  `POST /v1/chat/completions` to the canary port.
- **Fair numbers.** loom-serve 0.3.0 sends token counts but no `timings`, so every arm uses
  `--decode-clock client`: tokens after the first divided by the time from first to last chunk. The
  llama.cpp arm also keeps its own figure (`decode_tps_server_median`), which shows how far the client
  clock is off. Compare that decode rate and TTFT. Server-side prefill tok/s and MTP draft acceptance
  are not available for Loom. Its prefix, session and checkpoint caches are off, because the suite
  repeats one prompt; `cached_prompt_tokens` must be 0 for every speed run on both engines. "Load s"
  stops at `/health` 200 and may not cover the same work on both engines.
- **Sampling.** The first config sets `--temperature 0` on every request, because the Q4_K_M
  package it tests decodes greedily by default and its publisher marks sampled decoding on Strix Halo as
  failing. The later UD-Q4_K_XL package samples; its config tests that
  in the `sampling` group.
- **Approval.** The owner's ask must name loom-serve, the staged tree and the manifest sha256, not only
  llama-server. The llama.cpp build is identified by its release path; its bundle hash is recorded
  only for `benchmark` arms.
- **Verdict.** `EVIDENCE_ONLY`: such a run informs a decision and never qualifies a release.

- **Another target.** `loom.targetSha256` names the Loom arms' own weights when they deliberately differ
  from the config's `gguf`: such a run compares a candidate with production, engine and quantization
  together. Without it both engines must load the same file.
- **Production-like arm.** `rows` (1–4) sets how many requests decode together. `promptCache: true`
  leaves the package's caches on and requires `--unique-prompts`, so speed prompts are never cached.
  `prefillCapacity` and `prefixCacheCapacity` override the package's prefill step and the number of saved
  prefixes. `--cache-clients N` lets N conversations take turns and reports `cache-<k>k-x<N>`. `--cache-variants`
  adds a repeated question and a reasoned answer sent back with and without its reasoning.

The opt-in suite groups `sampling`, `parallel` and `cache` (see the suite's header) run only when `--only`
names them. `sampling-spread` and `cache-*` report numbers to compare between arms; they are not
quality verdicts.

`deploy/canary/infer-537-loom-qwen4-xl.json` compares production llama.cpp (Q4_K_M, two slots, image
projector) with the newer `loom-fun/Qwen4-35B-A3B-UD-Q4_K_XL-loom` package: text, images, speed with
unique prompts, sampling, 2 and 4 parallel streams, a cached second turn and the tool-call gate.
Staging it downloads about 40 GB. Only the Loom arm is required, and it runs first, so the run's
verdict speaks about the candidate. The production arm is the reference: it is NOT_QUALIFIED on the
tool-call gate today (see `deploy/specs/qwen4-35b-a3b.yaml`), so compare the failed cases, not only the
verdicts. It runs without production's `image_min_tokens`. Client-clock decode rates can favour Loom
by about 3 %, because its first chunk may hold several speculative tokens.

`deploy/canary/infer-537-loom-qwen4.json` compares the production llama.cpp
text settings for `qwen4-35b-a3b` (without the image projector) with Loom on the same target weights, with and without Loom's MTP head. It measures
one stream at a time and does not test images or tool calls.

### Gufo arms (INFER-730)

An arm with a `gufo` object (`context`, `sessions`, `speculative`, `cacheRamGiB`) runs on Gufo; its `serverArgs`
must be empty. The config's `gufo` block names a root-installed release and pins its launcher, its env file and
every weight file, all shards included. The runner checks them in preflight and again before the arm, and a
mismatch stops the whole run. Gufo starts through the production launcher, which binds loopback, with its state
in the arm's own directory. The runner waits for `/ready`, because `/health` only says that the process lives.
Gufo always keeps earlier prompts, so the arm needs `--unique-prompts`. The verdict is `EVIDENCE_ONLY` at best and
`NO-GO` when any check of a required arm fails, so judge the run by its failed checks.

`deploy/canary/infer-730-gufo-nemochonk.json` measures NemoChonk on Gufo 0.45.0 with MTP: text, images, 32K and
100K prompts, speed on prose and code, 2 and 4 parallel streams, four conversations taking turns, JSON schemas,
forced tool calls and the tool-call gate. (The llama.cpp entry is retired, INFER-773; this config and
`infer-537-loom-nemochonk-xl.json` need its GGUF, so check that it still exists before a rerun.) Its llama.cpp settings follow as an optional reference, for speed
only, at 4K and 16K. NemoChonk always reasons, so the Gufo arm asks for `effort-low`; the reference keeps its
template's default effort, so compare its rates and waits, not its answers.

Gufo refuses two of the suite's JSON cases with 400, and the config leaves them out with `--json-cases`: a schema
whose root is an array (`list`), and a `strict` schema with an optional property (`person`). A client that sends
either today would need a change before a switch.

Before the first run, from a checkout of the approved commit and each on the owner's explicit approval:

1. Download the weights (about 60 GB) to `/home/magnus/models/nemochonk-nano-95b-a7b-ud-q4-k-xl/`. Gufo refuses
   production's own GGUF, whose dense layers are BF16. As `magnus`:

   ```bash
   base=https://huggingface.co/unsloth/NemoChonk-Nano-95B-A7B-Preview-GGUF/resolve/25d0e9572ce7fec24a70273d1b1e745f5f052290
   dir=/home/magnus/models/nemochonk-nano-95b-a7b-ud-q4-k-xl
   node -e 'const g=JSON.parse(require("fs").readFileSync("deploy/canary/infer-730-gufo-nemochonk.json")).gufo;
     for (const f of [...g.weights,g.mtp,g.mmproj]) console.log(f.sha256+"  "+f.path)' > /tmp/infer-730.sha256
   while read -r _ path; do
     mkdir -p "$(dirname "$path")"
     curl -fL --retry 5 -C - -o "$path" "$base/${path#"$dir"/}"
   done < /tmp/infer-730.sha256
   sha256sum -c /tmp/infer-730.sha256
   ```

2. Pull the image by digest with `podman pull` (3.2 GB), then prepare and install the runtime with
   `scripts/stage-gufo-runtime.sh` ([deploy/README.md](../deploy/README.md)) from
   `ghcr.io/gufo-org/toolboxes/gufo-runtime@sha256:1a01863b63d4342e5c0f2ca0fc2be33e152421cee1f3f1ffc2b1a37603d25946`
   into `/opt/gille-inference/gufo/0.45.0-1a01863b63d4/bin`. It stands beside 0.38.1, which Inkling keeps:
   Gufo 0.40 removed Inkling's DSpark drafter. Compare the env file's sha256 with the config before installing.

Measured 2026-12-28 (`canary-20261228t153206z`). Every check passed: 34 on Gufo, 5 on the reference.

| | Gufo 0.45.0, UD-Q4_K_XL, MTP | llama.cpp `87a9305f`, MXFP4 |
| --- | --- | --- |
| Decode, prose 4K / 16K | 91.5 / 86.7 tok/s | 20.1 / 19.8 tok/s |
| Decode, code 4K / 16K | 86.8 / 92.3 tok/s | 20.1 / 19.8 tok/s |
| First token, prose 4K / 16K | 1.8 / 7.0 s | 10.6 / 42.1 s |
| Peak GPU memory | 66.1 GiB | 57.5 GiB |
| Load | 24 s | 28 s |

- Medians of three requests on Gufo (single requests ranged from 75 to 95 tok/s); one request each on llama.cpp.
  The arms differ in weights and reasoning effort, and llama.cpp ran without MTP, so the gap is not the engine's alone.
- Two and four streams with prompts of about 870 tokens gave 118 and 159 tok/s, counted over the whole round,
  prefill included.
- The second turn of a 20K conversation waited 0.3 s instead of 9.0 s, also with four conversations taking turns.
- A JSON format cost 9 % (94.8 to 86.5 tok/s). Lowest usable host memory was 41.6 GiB, from about 113 before the load. The tool-call gate is QUALIFIED.

### Loom results per model (INFER-537)

Measured on the M5 with the 0.3.0 packages, each against a llama.cpp reference in the same window. Weights and
slot counts differ between the arms, so the numbers compare whole configurations, not engines alone. The Glimmer
reference is text-only: production also loads the image projector, so its memory figure is not production's.
Decode is tok/s for one stream with 16K tokens in; `turn 2` is the time to first token of a second chat turn on a
20K history.

| Model | Run | Decode | First token, 16K | Turn 2 | Peak GPU memory | Verdict |
| --- | --- | --- | --- | --- | --- | --- |
| `qwen4-35b-a3b` | `canary-20261226t153632z` | 82 against 46 | 4.2 against 16.0 s | 0.08 against 0.25 s | 59.7 against 27.4 GiB | NO-GO |
| `nemochonk-nano-95b-a7b` | `canary-20261226t223751z` | 70.4 against 19.8 | 6.5 against 42.4 s | 6.1 against 0.5 s | 59.2 against 57.6 GiB | NO-GO |
| `muse-glimmer-1.5-30b` | `canary-20261226t231417z` | 23.4 against 14.0 | 29.6 against 48.4 s | 38.4 against 1.7 s | 23.3 against 18.6 GiB | NO-GO |

- **Verdict and rollout.** All three are NO-GO: each failed `tool_choice_required`, and NemoChonk also `parallel-*`. On the owner's confirmation the Qwen 4
  package was still added beside production as `qwen4-35b-a3b-loom`; being served does not make it qualified.
- **Demanded tool calls.** No package honours `tool_choice: required` (0 of 2). For Qwen 4 llama.cpp fails it
  too; for the other two it is a loss against production.
- **Prompt cache.** The NemoChonk and Glimmer packages reused 5,632 and 512 of about 20,400 cached tokens. A long
  chat that resends its history therefore waits longer for its first token. Calculated from this table, not
  measured: Loom still finishes first when the answer exceeds about 155 tokens on NemoChonk and 1,280 on Glimmer.
- **Images.** The Glimmer package reads none; production does.
- **Open.** In NemoChonk's `parallel-*` checks 8 of 18 answers lacked their code, and all 8 stopped at the 1,024
  token cap. A cap that the reasoning used up is likely but unproven. Glimmer's `speed-100` failed on both
  engines because its chat template alone exceeds the target size.

After the rollout, `qwen4-35b-a3b-loom` and `qwen4-35b-a3b` were compared on 108 tasks with equal sampling
(2026-12-26). Both passed 108, Loom in 31.7 min and llama.cpp in 55 min. The test hit its ceiling, so it rules out a
large quality loss, not a small one. A 65-minute mixed text load through the gateway (2026-12-27, 49 requests, no
tools, images or long inputs) gave no engine error or restart, and GPU memory grew 0.4 GiB after the first 15 minutes.

Measure again when a package version changes one of these points.

### JSON formats on a changed package (INFER-693)

`deploy/canary/infer-693-loom-qwen4-json.json` compares a changed Qwen 4 package, which enforces
`response_format` on the GPU, with the stock package and with production llama.cpp in one window. The changed
programs are in `deploy/canary/loom/qwen4-json-package/`; weights and engine are the stock files.

- **Two trees.** `loomBaseline` pins a second tree and `loom.baseline: true` runs an arm on it. Both trees must
  pin the same weight files. Stage the stock tree first with `scripts/stage-loom-canary.py --baseline` (about
  40 GB when it is not on the host), then the changed one without the flag: it hard-links unchanged files from
  the stock tree, copies the changed ones from the repository and generates the token table from the package's
  tokenizer. It refuses to download a file that the stock tree should hold.
- **`json` group.** Every answer must finish and satisfy its schema. The suite talks to loom-serve without the
  gateway, so `--json-constraint` sends the table that the gateway would send. After a change to
  `src/homeserver/json-constraint.ts`, run `npx tsx scripts/build-loom-json-cases.ts`. Glimmer 1.5
  needs its own tables (`--json-tables json-cases-atem15.json`): its output parser takes `<|eom|>` or `<|start|>`
  inside a string for a channel marker, so its JSON always escapes `<|`.
- **What to read.** Validity in `json-*`. The cost of a format in `json-speed` (`decode_tps_constrained` against
  `decode_tps_free`). The cost for ordinary requests in `speed-*` and `parallel-4`, `loom-json` against
  `loom-stock`.

**First run** (`canary-20261228t083616z`, 2026-12-28). All 31 answers under a format were valid: 24 in the six
`json-*` checks, 2 in `json-mixed` and 5 in `json-speed`. Ordinary requests, changed against stock package,
median decode of five: 80.4 / 77.7 tok/s at 100 tokens in, 71.3 / 79.7 at 4,000, 77.8 / 81.4 at 16,000; four
parallel streams 159 / 161. The limit set beforehand, at most 3 % slower, is exceeded at two of three lengths,
but single runs overlap, so this run left the cost unsettled; the INFER-701 run below settled it. The verdict was NO-GO for `tool_choice_required` alone.
The llama.cpp arm was skipped for half a GiB of memory, read before the stopped server's memory had
returned. A later arm now waits up to 30 s for it.

### Forced tool calls (INFER-701)

`deploy/canary/infer-701-loom-qwen4-tools.json` measures the package in `deploy/canary/loom/qwen4-tools-package/`,
which adds demanded tool calls to the JSON support. Arms, baseline and staging are as above.

- **`forced` group.** Only offered tools may be called, as often as the request allows and with arguments that
  satisfy their schema. `forced-several` does not demand two calls; read `calls_per_answer`. `forced-reluctant` asks for a call where the model would rather chat. The tables come
  from the gateway's own request code: after a change to it, run `npx tsx scripts/build-loom-tool-cases.ts`.
- **`tool_choice_required` still fails** in the tool-call gate. That gate sends no table, because only the
  gateway makes one, so read `forced-*` instead. The run's verdict is
  therefore NO-GO even when every forced call is right.
- **Speed.** Fifteen repetitions per length on both Loom arms, to settle the question the JSON run left open.
  Speculative decoding makes the rate depend on the text, so random prompts vary by up to 23 % within one arm.
  `--paired-prompts` therefore gives both Loom arms the same prompts: compare run by run where `filler_chars`
  agree, not only the medians. `parallel-4` and an engine with another chat template are not paired.

**Glimmer 1.5 (INFER-790).** `deploy/canary/infer-790-loom-glimmer-tools.json` measures
`deploy/canary/loom/glimmer-tools-package/` in one arm. Read it the same way: `json-*` and `forced-*` decide, with
Glimmer's own tables. The tool-call gate stays in the arm because it is the only check of `tool_choice: "auto"` over
several steps. Its `tool_choice_required` case sends no table, so it is expected to fail and the run then says NO-GO, as
above. Any other failed case counts. The run has no arm with the unmodified package, so it does not measure what the
constraint kernels cost ordinary requests.

**INFER-790 run** (`canary-20270101t130900z`, 2027-01-01, gateway `fb372947ae17`, code `7aa5b474c555`). All 30 suite
checks passed. The verdict is NO-GO for one blocking case, the expected `tool_choice_required`.

- **Validity.** 30 of 30 JSON answers and 40 of 40 forced calls. The suite sent the tables itself, so the way through
  the gateway is not covered.
- **Ordinary requests.** Code 55.6 / 58.1 and prose 23.2 / 22.3 tok/s at 4K / 16K, medians of two. The package without
  our change gave 55.6 / 57.9 and 23.1 / 22.3 the day before (`canary-20261231t161810z`). Those are two separate runs,
  not pairs, so a small cost would not show.
- **With a constraint.** JSON 41.3 against 44.5 tok/s, 7 % slower. Forced calls 55.8 against 53.5, but the two forced
  runs were 49.7 and 61.9, so that shows no difference.
- **Parallel.** 36.3 tok/s over two streams and 50.2 over four.
- **Second turn.** 1.1 s on a 20K conversation, against 36.5 s for the first.
- **Memory.** Peak 22.8 GiB on the GPU, with short parallel requests. Four long conversations were not tried; the
  server may use up to 44 GiB.
- **Tool gate.** 16 of 18 cases passed both tries. Besides `tool_choice_required`, the raw `tool_choice: "none"` case
  failed; it does not count, and passes the way the gateway sends it.

**INFER-701 run** (`canary-20261228t095529z`, 2026-12-28). All 28 checks passed on the changed package, 8 of 8 on the stock
one and 25 of 27 on production llama.cpp, which made no call in `forced-reluctant` and the wrong one in `forced-named`.

- **Validity.** 32 of 32 forced calls and 24 of 24 JSON answers.
- **Ordinary requests.** 45 pairs with equal token counts: mean difference -0.21 % decode against stock (95 %
  interval -0.57 to +0.11), within the 3 % limit. Four parallel streams 164 / 166 tok/s.
- **With a constraint.** JSON 109 against 121 tok/s, forced calls 113 against 117.
- **Memory.** Peak 59.0 GiB on the GPU, 57.8 for stock.
- **Content is not guaranteed.** `forced-reluctant` got a valid call with an invented city, and two of four
  `forced-several` answers called the tool for one city of two.

**Qwen 4 with closed reasoning (INFER-812).** `deploy/canary/infer-812-loom-qwen4-reasoning.json` repeats
the then-live arm of INFER-745's second run with one changed program (`deploy/canary/loom/qwen4-reasoning-package/`). Compare
it with that run's `loom-dense`. `json-*` and `forced-*` must pass. The mask now also reads each token's text while a
constrained row reasons, and `speed-*`, `json-speed` and `forced-speed` all run with thinking off, so they do not show
that cost. Compare completion tokens per `wall_s` in the runs of `json-*` and `forced-*` with thinking on instead. The
verdict is NO-GO on `tool_choice_required` alone, as above. The run does not provoke the fault itself.

**INFER-812 run** (`canary-20270101t134043z`, 2027-01-01). All 37 checks passed; only `tool_choice_required` failed in the
tool gate, 2 of 2, as in the earlier run. Every repetition of the single JSON and forced cases gave the same number of tokens as
in `canary-20261228t160858z`, so they compare directly; the two speed cases do not, see below. Completion tokens per second of wall time, before and after:

| | JSON | Forced calls |
| --- | --- | --- |
| Thinking on | 103.8 / 104.0 | 88.7 / 89.0 |
| Thinking off | 106.6 / 107.1 | 74.6 / 74.2 |

Decode at 4K / 16K / 100K was 80.5 / 84.2 / 83.2 tok/s (81.7 / 86.2 / 83.7 before), four parallel requests 168.1 (168.3),
peak GPU memory 48.4 GiB (48.5). `forced-speed` fell from 136 to 114 tok/s. Its prompts begin with a random line and its
answers differed in length, so its three repetitions do not compare between runs; `forced-code`, the same question
without that line, ran at 110 to 116 tok/s in both.

`deploy/canary/infer-744-glimmer-draft-and-loom.json` (INFER-744) compares three ways to serve
Glimmer 1.5: Loom with a repaired prefix cache, production llama.cpp as it is, and production llama.cpp with
Meta's drafter.

- **The repaired server.** loom-serve 0.3.0 stops saving useful prefixes once its cache is full, so a follow-up
  question rereads almost the whole conversation. `deploy/canary/loom/loom-serve-prefix/README.md` has the cause, the
  three upstream commits and the build steps. Model programs and weights are those of the stock Loom package.
- **Different weights.** Loom runs UD-Q4_K_XL and its own drafter, llama.cpp Meta's INT4-Q4_K. That gap covers engine,
  quantization and drafter together. Only `llama-draft6` against `llama-prod` isolates one change.
- **Staging.** Put the pinned build at `/home/magnus/loom/build/loom-serve-0.3.0-prefix-r2` (mode 0555) first; the
  stager links it. The package download is about 18 GB.
- **`--speed-tasks story,code`.** A drafter guesses code better than prose, and INFER-647 measured prose only.
  `speed-code-*` holds the code answers.
- **What to read.** `cache-20k`: cached tokens and time to first token of the second turn, after the speed prompts
  have filled the cache. The stock server reused 512 of about 20,500 tokens and took 38.4 s; llama.cpp took 1.7 s.
  Compare `prompt_tokens` before any time to first token: sizes are accepted within 15 %, so engines can differ.
- **Not covered.** Images and forced tool calls, which the Glimmer package lacks.

**Run `canary-20261229t111228z` (2026-12-29).** The repaired cache works with the real Glimmer weights: Loom reused
20,480 of 20,786 tokens on the second turn. All three arms passed 9 of 9 checks. Verdict EVIDENCE_ONLY, nothing deployed.

| | `loom-prefix` | `llama-prod` | `llama-draft6` |
| --- | --- | --- | --- |
| Code, tok/s at 4K / 16K | 50.6 / 58.1 | 14.1 / 13.9 | 45.1 / 48.2 |
| Prose, tok/s at 4K / 16K | 25.2 / 23.9 | 14.2 / 14.0 | 27.8 / 21.2 |
| First token, s at 4K / 16K (prose) | 6.2 / 29.0 | 10.4 / 48.0 | 10.6 / 49.1 |
| Second turn at 20K, s to first token | 1.05 | 1.59 | 1.84 |
| Peak GPU memory, GiB | 23.9 | 18.4 | 20.7 |

- Speeds are medians of two requests at temperature 0, on the client clock; the second turn is one measurement per arm.
  Sampled requests were not measured. That clock can favour a drafter slightly, because a first chunk may hold
  several tokens.
- No llama.cpp arm loaded the image projector, so 18.4 GiB is less than production uses.
- With a drafter the speed depends on the text. The two prose requests at 4K gave 24.6 and 31.0 tok/s in `llama-draft6`,
  so the prose gap between it and `loom-prefix` is not settled.
- Before the drafter is served: check images, forced tool calls and sampled requests together with it.

`deploy/canary/infer-745-loom-qwen4-cache.json` (INFER-745) looks for the settings that stop Qwen 4
on Loom from rereading long conversations. Same package and weights in every Loom arm:

| Arm | Server | Saved prefixes | Prefill step |
| --- | --- | --- | --- |
| `loom-live` | 0.3.0, as in production | the server's choice (at most 2) | 16,384 |
| `loom-dense` | repaired | 16 | 4,096 |
| `llama-prod` | production llama.cpp | 16 GiB in RAM | its own |
| `loom-fixed` | repaired | 16 | 16,384 |

- **Staging.** This config pins the first, broken build, `/home/magnus/loom/build/loom-serve-0.3.0-prefix`. Do not run
  it again; use the second run's config below. Everything else links from the staged INFER-701 tree, so nothing is downloaded.
- **What to read.** Second-turn cached tokens and time to first token at 12K and 40K: `cache-*` (history sent back
  unchanged, thinking off), `cache-*-x5` (five conversations take turns), `-repeat`, `-reasoning-kept` and
  `-reasoning-dropped`. INFER-745 is met when no follow-up waits over 2 s longer than on llama.cpp; for `-x5`, compare
  `ttft_s_max`, because the median hides one slow conversation.
- **The price.** `speed-16000` and `speed-100000` show what the smaller step costs a first read. The arm's memory peak
  may only follow Loom's 60 GiB budget, and in `loom-dense` it includes the JSON cases, so equal peaks do not show that
  the saved prefixes are free. llama.cpp reads one 16K prompt and skips 100K, which takes it about 95 s.
- **Guard.** `loom-dense` also runs the JSON and forced tool call cases of INFER-701, with the same token limits.
- **Order.** The arms that answer the question come first, and their deadlines leave `llama-prod` room to start even when
  both use all of theirs. `loom-fixed` runs only if time remains. In `loom-dense` the JSON and forced cases run last, so
  a slow run loses those and keeps the cache results; the guard has then not passed.

**First run, `canary-20261228t142330z` (2026-12-28).** The bug is confirmed and the repair is unmeasured: the pinned
server build could not load the package (`input format 'cxx' is not linked into this tool`), so `loom-dense` and
`loom-fixed` never served. Seconds to the first token of the next question, at 12K / 40K tokens:

| Case | Loom 0.3.0 | llama.cpp |
| --- | --- | --- |
| History sent back unchanged, with or without thinking | 0.08 / 0.08 | 0.24 / 0.27 |
| Reasoning left out | 3.36 / 6.75 | 0.61 / 0.72 |
| Five conversations take turns (median) | 3.35 / 11.07 | 0.31 / 0.47 |
| Five conversations take turns (longest) | 3.37 / 11.09 | 0.32 / 0.54 |
| Same question again | 3.27 / 6.76 | 0.07 / 0.09 |

All but the five conversations are single follow-ups. Loom reads a new prompt faster: 4.2 s against 16.0 s at 16K, and
27.1 s at 100K. Peak GPU memory was 60.4 against 27.4 GiB.

**Second run, `infer-745-loom-qwen4-cache-r2.json`, `canary-20261228t160858z` (2026-12-28).** Only the two repaired arms,
with a new server build in a new tree. The repair works. Seconds to the first token of the next question, at 12K / 40K:

| Case | `loom-dense` | `loom-fixed` |
| --- | --- | --- |
| History sent back unchanged | 0.08 / 0.08 | 0.15 / 0.08 |
| Reasoning kept | 0.08 / 0.08 | 0.09 / 0.16 |
| Reasoning left out | 1.32 / 2.47 | 3.40 / 2.35 |
| Five conversations take turns (longest) | 1.33 / 2.48 | 3.43 / 2.36 |
| Same question again | 1.16 / 2.32 | 3.36 / 2.29 |

`loom-dense` is within 2 s of llama.cpp except for the same question at 40K (2.23 s longer, one measurement). First read
and decode speed match the first run's Loom. All its JSON and forced cases passed. The verdict was NO-GO: the tool-call
gate's `tool_choice_required` sends no table past the gateway, which is expected here. Peak GPU memory was 48.5 GiB.

`loom-fixed` peaked at 61.6 GiB, at its budget, and from the first JSON case answered every request with 503 at once while
its process lived on. The run kept no answer text, so the cause is unknown. A related fault is reproduced on a CPU, also
with AMD's released 0.3.0: with the budget spent, a fifth concurrent request makes the server double its rows, that
growth never finishes, and every request hangs. The launcher and the canary's relay therefore let at most `rows` requests
into the engine and hold the rest. A request whose client left counts until the engine's own status shows it is gone.
On the CPU, at budgets of 2,150-2,300 KiB with half the clients leaving early, 0 of 18 runs hung. Freeing the place as
soon as the client left was not enough: at 2,150-2,240 KiB, 14 of 18 runs had timeouts.
That run never had more than four requests at once, so this does not explain it. The launcher therefore also
exits, so that llama-swap can start the model again, when a ready model has not been ready for 120 s, or refuses
even a one-token request after a row of refusals. Both rules are tested against a stand-in server only, not against the real fault.

Do not use Loom's own `max_sessions` for this. It also sets how many spans the kernels are compiled for. With 4, the
Qwen 4 package's `head_q6_k_wmma_m32` does not compile (`TARGET/034`), so the first full-memory run,
`canary-20261228t175703z`, loaded neither arm. Check a changed setting with
[`compile-check.c`](../deploy/canary/loom/loom-serve-prefix/compile-check.c) before a window: it compiles for the M5's
GPU without one. For that failure:

```bash
compile-check linked.loom flash_next_verify_stream flash_next.span_capacity=4 flash_next.verification_width=8 \
  flash_next.token_count=4096 flash_next.dflash_enabled=2 flash_next.dot_packet=0 flash_next.head_screen=0 \
  runner.qwen38.mixed_inputs=0 flash_next.context_capacity=262144 flash_next.pool_capacity=262144 \
  qwen38.packet_capacity=4096 flash_next.epoch_capacity=4096 flash_next.draft_depth=3 flash_next.wide_stage=0
```

1 of 120 kernels fails; with `flash_next.span_capacity=4096` none does.

**Full-memory run, `infer-745-loom-qwen4-full-memory.json` (to be repeated).** The same arms with a budget of 40 GiB,
well below what `loom-dense` used, 100K prompts and a round of six streams, two more than `rows`. The suite now keeps the
text and time of HTTP errors, and `loom-status.jsonl` holds the engine's own status every 5 s.

- **Valid only if memory ran out:** the peak must reach about 40 GiB. Otherwise the run says nothing.
- **Pass:** every suite check of `loom-dense` passes, and its tool-call gate fails nothing but `tool_choice_required`.
  The overall verdict is then still NO-GO, for that one reason. Speed and waits may be worse than at 60 GiB.
- **Read as well:** whether `/v1/status` answers in time during a 100K read, and what it says when `loom-fixed` stops.

## Adding the next model

Change `deploy/canary/current.json` in a PR: model id, GGUF path and sha256, runtime binary, port
(5920–5929), window (≤ 5400 s), optional start floor (`minStartUsableGiB`) and arms. The parser refuses flags the runner sets itself
(`--host`, `--port`, `--alias`, `-m`, API keys, …) by allowing only a fixed list of server and
suite flags (so an argparse abbreviation such as `--base` cannot slip through), shell
metacharacters, paths outside `/home/magnus` and windows shorter than 40 minutes.

Speculation: `--spec-type draft-mtp` uses the GGUF's built-in MTP head. A separate block drafter
(DFlash/DFlash2) is allowed only through the pinned `draftGguf` + `draftGgufSha256` pair; the
runner verifies its sha256 in preflight and adds `-md <draftGguf>` only to arms whose
`--spec-type` is `draft-dflash` or `draft-dflash2` (with optional `-ngld 0–999`), so control arms
never load it. The draft path must be canonical, and the runner re-checks that it is a regular file
(the leaf is not a symlink or FIFO; parent directories are trusted) with the pinned sha256 right
before every arm that loads it. A draft path in argv,
n-gram speculation, a repeated speculative flag and a pinned draft that no arm uses are refused.
`draft-dflash` runs whatever head the draft carries (DFlash2 included) on llama.cpp `87a9305`;
`draft-dflash2` requires the DFlash2 candidate selector and silently skips speculation on a
mismatch, so prefer `draft-dflash` and read the per-arm `draft_acceptance` and `draft_coverage` in each arm's
`suite/results.json` (summary.md does not carry them, and REPORT.md truncates the details). A draft that fails the
re-check stops the whole run (NO-GO), even on an optional arm. The check opens the file with
`O_NOFOLLOW` and hashes that descriptor; llama-server then reopens the path by name, a residual
gap that needs write access to the owner's model directory (keep staged files `0444`). Keep the
speed arms matched: same context, suite flags and output budget, differing only by the
speculative flags.

## Host guard (INFER-595)

See "GPU access after the host guard" above: this procedure grants itself the GPU groups inside its
window-holding unit (owner decision 2026-12-19). Other GPU jobs use `docs/gpu-window-launcher.md`.
