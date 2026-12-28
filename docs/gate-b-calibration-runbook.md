# Gate B calibration runbook (INFER-558)

Gate B measures the real peak memory and reclaim of model starts on the M5 so that the ADR-008
host-memory budgets rest on live evidence instead of estimates. It runs only inside an
owner-approved envelope (the INFER-558 envelope document: host, window, unit prefix `gate-b-`,
paths, limits and stop rules). The runner changes no configuration: budgets, reserve, admission
mode, llama-swap config, units and keys stay as they are. Budget changes are a separate owner
decision on INFER-352.

## What the runner does

`scripts/gate-b-calibration.ts`:

1. Reads a sanitized owner snapshot of the roster ids and of the two gateway settings it needs
   (budgets and serving GPU PCI address), the live release (`.deployed-commit`) and the protected
   units (`home-gateway`, `llama-swap`, `cloudflared` by default) with `systemctl show`.
2. Plans: every roster model without a budget once, five cycles of each big model
   (qwen3-coder-next-80b, gpt-oss-120b, qwen35-122b-a10b), then up to six pairwise swaps chosen
   with `--pair a:b` (none by default while a pair counts both budgets; see "Memory headroom"). The plan fails closed above 39 loads; the 40th is reserved for restoration.
3. Talks only to the gateway's own configured listener (`HOMESERVER_HOST`/`HOMESERVER_PORT` from
   the snapshot, loopback or a Tailscale address only; default `127.0.0.1:8080`) and llama-swap at
   `http://127.0.0.1:8091`, and refuses redirects; URL overrides are rejected. Errors are logged
   as class and code only, never with a response excerpt or header value. Opens the exclusive maintenance window
   in-process. The TTL expires two minutes before `--window-end` and the drain counts against the
   3 hour cap. The last 15 minutes of TTL are reserved for recovery, which must finish one minute
   before expiry. It refuses to start unless the opening residency is empty or exactly one ready
   model, every protected unit is active, `oom_kill` is readable and usable memory is at least
   8 GiB. The TTL is computed immediately before opening, and recovery is capped to end before
   `--window-end` whatever the server reports. A refused start touches nothing, but the window is
   then held until its TTL rather than released on an unproven state.
4. Every backend mutation (load or unload) first scans the protected units and then, as the last
   step before dispatch, proves that the window opened for this run is still the gateway's active
   window. An unreadable window counts as lost. The readings taken before opening stay the safety
   baseline, so an OOM kill or restart while the window opened stops the run before any mutation. A watch reads
   `/proc/meminfo`, PSI, `oom_kill` and GPU GTT every 100 ms, the window every 2 s and the
   protected units every 10 s.
5. Per step: prove the expected residency, unload and prove `/running` empty, 10 s baseline, load
   with one fixed inference (a one-token completion of ".", or the typed System One request for a
   decision model; 15 min ceiling, the whole answer must arrive), prove the
   model ready and alone, 10 s settled hold, unload, 10 s hold after `/running` is proven empty.
   Peak = baseline to the lowest sample during start; reclaim = settled hold to after-unload hold.
   Pair steps are reported separately and never feed a budget.
6. Stop rules: `oom_kill` increase or unreadable, usable memory below 8 GiB, a protected unit
   changing state, PID, restart count or memory limits, a lost or unprovable window, a resident
   the step did not expect, a failed or over-long load, the deadline, or a signal.
7. Recovery, with the watch still running and one absolute deadline: read `/running`; if it holds
   anything the run cannot explain, touch nothing; if it already equals the opening residency,
   keep it. Otherwise unload, then reload the opening
   resident unless a host-safety rule fired. Final checks, in order: host sample (all stop rules),
   protected units, `oom_kill`, and `/running` last, with the watch still running. The window is
   released only when all hold within the deadline. Once the window cannot be proved, no further
   backend request is sent. Otherwise it stays
   held until the server TTL (05:58 Swedish time at the latest) and the run exits non-zero for an owner
   check.

Memory headroom (2026-12-14): the dry run refuses unless usable memory, plus the largest declared
reclaim of any model, covers the plan's largest budgeted load plus the
8 GiB floor. A pair counts both budgets: a config file is only a snapshot and does not prove that
the running llama-swap evicts before it loads, so the larger-of-two rule stays off until eviction is
verified against the running backend (INFER-624). The dry run prints the rule as `pairBudgetRule`
and whether the file itself shows no `groups:` as `configFileShowsNoGroups` (always true for the
snapshot `npm run op -- gate-b` writes, which keeps only `models:` and the model headers, so it
proves nothing there); `--pair a:b` /
`--no-pairs` choose the pairs. While the rule is the sum, a run without `--pair` measures no pairs
(2026-12-19): every default pair joins two big models whose summed budgets exceed the host, so the
headroom check refused every default plan ("needs 176 GiB") and gate B could not start. The default
pairs return once eviction is verified (INFER-624). Inside the window,
after the opening residency and window are proven, the run takes a fresh host sample and checks
the same need, raised to the opening resident's own peak plus the floor (its restoration is part of
the run), against usable memory plus that resident's declared reclaim. If it falls short the run
stops before its first step. Each step is also checked again right before its load, against the
lower of the hold's median after the previous unload and a fresh reading taken after the
protected-unit scan (the window proof stays the last step before dispatch), and a pair's partner is
checked again after the first model loaded, so a dip later in the run stops it before a load that
no longer fits. Recovery reloads the opening resident only if a fresh reading fits its budget (or, for
an unbudgeted resident, the largest drop this run measured for it) plus the floor; otherwise it leaves it unloaded and the window is held for the owner (INFER-624). A
failed headroom reading, a new OOM kill or the floor at that reading is a safety stop. On a refusal before the first step the untouched residency and the usual final checks (residency, window,
oom_kill, watch) then decide whether the window is released at once or held to its TTL. Why: the 2026-12-12 run started with 38.9 GiB usable
(unsupervised processes outside llama-swap, INFER-614), measured three small models and then hit
the floor on the 59 GiB model with the window held to its TTL. Why not a static "≥ 100 GiB" rule: the
need follows the declared budgets and the planned pairs.

Content-blind: a chat model is loaded with the prompt "." and `max_tokens: 1`. A System One decision
model (`clef-flash`, `bespoke-nimble-9b`, `pplx-decider-v1-27b`; the classifier in
`src/homeserver/systemone-request.ts`) is loaded with one fixed `/v1/systemone` request (state ".",
one `noul` question), because it answers a chat completion with an error; that stopped the
2026-12-11 run at step 1. Either way one real inference runs inside the sampled window, so decode
and prompt-cache memory are part of the peak. A tokenize-only load was rejected for that reason. A
decision model missing from the classifier gets a chat completion and aborts the run safely. Output stays under
a fresh `~/gate-b/runs/<start time>/` per attempt (mode 0700/0600): `plan.json`, `samples.jsonl`,
`receipt.json`, `window.json` and `summary.md`. Only the `summary.md` aggregate tables go to INFER-352.

Deviation from the envelope text: the watch runs inside the `gate-b-` unit instead of a separate
`gate-b-sampler-<date>` unit. It reads the same files at the same rate.

## Run it (owner, on m5)

Gate B runs through the guided operator tool ([ADR-011](./adr-011-guided-operator-procedures.md),
INFER-577). It verifies the checkout, checks the host, writes the sanitized snapshot to `~/gate-b/`
itself, mints a short-lived maintenance key that is never shown (root writes it to `/run/m5-op/`, systemd
hands it to the unit with `LoadCredential=`), dry-runs the runner in the unit's exact environment
with `--check-key`, and starts the unit after you type `gate-b`. Run everything as `magnus` in
`~/repos/gille-inference`:

```bash
npm run op -- gate-b plan      # what will happen, every sudo command and why; changes nothing
npm run op -- gate-b run       # checks, sudo once, dry run, type gate-b, start
npm run op -- gate-b status    # unit state and the runner's own journal lines, no pager
npm run op -- gate-b finish    # waits for exit, verifies window and resident, revokes the key,
                               # prints the summary table for INFER-352; it rests on the
                               # runner's receipt, and the live residency is informational
                               # (traffic may swap models after the window, 2026-12-25)
npm run op -- gate-b abort     # from any state: graceful stop, report, revoke, clean /run
```

To replace an estimated budget with a measured one, name the models (INFER-690). The run then does
five cycles of exactly those and nothing else, and each must already have a declared budget. It refuses
before unloading anything if the model that is loaded has no budget and is not in the list:

```bash
npm run op -- gate-b run --models qwen4-35b-a3b-loom,nemochonk-nano-95b-a7b,qwen4-35b-a3b
```

An agent start then also needs `--expect models=<the same list>`. The load is one short request, so
a model that grows with use (Loom allocates sessions on demand) can need more than its row shows;
compare with the peak from a load test before lowering a budget.

If the checkout is not a clean, merged commit with matching `node_modules`, `run` refuses and
prints the two commands to fix it. Every failure prints a code, what it means and what to do next.
A run that stopped on a safety rule still needs a new owner confirmation before any retry.

Timeline from the moment you confirm: the window ends at most 3 hours later (the runner's TTL
expires 2 minutes before that), `RuntimeMaxSec` is 2 h 57 min, `TimeoutStopSec=16min` covers the
recovery after a stop, and the key is valid for at least 3 h 28 min more, so it outlives the window
and every recovery path. The dry run shows the exact Swedish times.

### Agent start after the owner's yes in chat (INFER-655)

After the owner approves one Gate B run in chat (seeing the live config hash, planned load count,
runner commit, live gateway commit, approved resident set and absolute end time), the agent can
start it from the Mac over `ssh m5` without typing `gate-b`:

```bash
npm run op -- gate-b run --approved-by-chat <msg-ref> --not-after <UTC> --residents <models|-> \
  --expect runner=<sha12> --expect config=<sha12> --expect loads=<n> --expect gateway=<sha12>
```

Every fact must match what the dry run and live `.deployed-commit` report, or nothing starts
(`APPROVAL_MISMATCH`). Before launch, `op` re-hashes the root-owned live llama-swap config, and the
unit receives `GATE_B_APPROVED_RUNNER`, `GATE_B_APPROVED_CONFIG_SHA12`,
`GATE_B_APPROVED_ROSTER_SHA12`, `GATE_B_APPROVED_INPUTS_SHA12`, `GATE_B_APPROVED_LOADS`,
`GATE_B_APPROVED_RESIDENTS` and `GATE_B_APPROVED_GATEWAY`. Before opening the window the runner
re-verifies the checkout, live config digest, sanitized snapshot digests and recomputed load count.
Immediately after opening the window (before any model operation), it re-checks the resident set
and live `.deployed-commit`; on drift it refuses with zero model mutations and closes and verifies
the unused window.

## Manual fallback

The runner still accepts `M5_MAINTENANCE_KEY` in its environment and can be started by hand with
`systemd-run` as before (see the git history of this file before INFER-577). Use that only when
the tool itself is broken, and file an INFER ticket first. The tool's unit properties and
environment are listed by `npm run op -- gate-b plan`.

## After

`npm run op -- gate-b finish` prints `summary.md`; raw data stays under
`~/gate-b/runs/<run-id>/<start time>/` (`receipt.json`, `samples.jsonl`, `plan.json`,
`window.json`). The tool's own receipt for an agent is `~/m5-op/runs/<run-id>/receipt.md`.
