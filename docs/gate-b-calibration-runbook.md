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
   (qwen3-coder-next-80b, gpt-oss-120b, qwen35-122b-a10b), then up to six pairwise swaps (three
   by default). The plan fails closed above 39 loads; the 40th is reserved for restoration.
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
   with a one-token completion of "." (15 min ceiling, the whole answer must arrive), prove the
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

Content-blind: the only prompt is ".", with `max_tokens: 1`. Output stays under
a fresh `~/gate-b/runs/<start time>/` per attempt (mode 0700/0600): `plan.json`, `samples.jsonl`,
`receipt.json`, `window.json` and `summary.md`. Only the `summary.md` aggregate tables go to INFER-352.

Deviation from the envelope text: the watch runs inside the `gate-b-` unit instead of a separate
`gate-b-sampler-<date>` unit. It reads the same files at the same rate.

## Guided run (owner, on m5) — the normal path (INFER-577)

From a clean checkout of a merged commit (the tool verifies this and never changes it):

```bash
cd ~/repos/gille-inference
git fetch origin && git checkout --detach origin/main && npm ci
npm run op -- gate-b plan                      # read-only: every step and sudo command, with times
npm run op -- gate-b run                       # start now, 3 h window
npm run op -- gate-b run --start 2026-12-12T02:00:00Z --hours 3   # or schedule (UTC)
```

`run` checks the checkout and dependencies, the systemd version and the protected units, then asks
for sudo once. It writes the sanitized snapshot to `~/gate-b/`, checks that the gateway and
llama-swap ports belong to their units, mints a short-lived owner/admin key (`op-gate-b-<run>`)
inside the gateway's mount namespace straight into `/run/m5-op/<run>/` (root only, never shown),
runs the dry run with `--check-key` in the exact unit environment and stops on any problem, then
asks you to type `gate-b`. Only then does it start (or schedule) the unit `gate-b-<run>`, which gets
the key through `LoadCredential=`. Any failure prints a code, what it means and what to do; a
failure before the start revokes the key.

Afterwards:

```bash
npm run op -- gate-b status    # unit state and the last journal lines; warns when finish is due
npm run op -- gate-b stop      # graceful stop: the runner restores and closes the window
npm run op -- gate-b finish    # proves the window is released, revokes the key, prints summary.md
npm run op -- gate-b abort     # safe from any state: stop, report the window, revoke, clean up
```

Raw output stays in `~/m5-op/gate-b/<run>/` (state, journal, runner receipt and samples). Only the
`summary.md` tables that `finish` prints go to INFER-352. `~/.gille-gate-b.env` is no longer used;
the tool warns if it exists.

The manual sections below are kept as the reference for what the tool does. Use them only if the
tool itself is broken, and file an INFER ticket when you do.

## Before the window (manual reference)

The scheduled identity is `magnus`; the live llama-swap config and gateway env are readable only
by their service groups, and the gateway env holds secrets. Give the runner a sanitized snapshot
instead of access to those files:

```bash
cd ~/repos/gille-inference
git fetch origin && git checkout --detach <merged-sha> && npm ci
install -d -m 700 ~/gate-b
sudo grep -E '^  "[^"]+":[[:space:]]*$' /etc/gille-inference/llama-swap/config.yaml > ~/gate-b/roster.yaml
sudo grep -E '^(HOMESERVER_HOST_MEMORY_MODEL_BUDGETS_GIB|HOMESERVER_GPU_SERVING_PCI_ADDRESS|HOMESERVER_HOST|HOMESERVER_PORT)=' \
  /etc/gille-inference/gateway/gateway.env > ~/gate-b/gateway-inputs.env
sudo sha256sum /etc/gille-inference/llama-swap/config.yaml > ~/gate-b/roster.sha256
chmod 600 ~/gate-b/roster.yaml ~/gate-b/gateway-inputs.env ~/gate-b/roster.sha256
# The gateway listener the runner will use must be the gateway's own (expect home-gateway's node):
sudo ss -ltnp | grep -E ':(8080|8091)\b'
# The maintenance key comes from the approved private operator credential source; never argv.
# It must have admin scope (an owner key with only the default agent scope cannot open the window).
install -m 600 /dev/null ~/.gille-gate-b.env   # then add: M5_MAINTENANCE_KEY=...
```

Dry run under the exact scheduled identity and environment (no backend request):

```bash
sudo systemd-run --uid=magnus --gid=magnus --pipe --wait --collect \
  -p WorkingDirectory=/home/magnus/repos/gille-inference \
  -p Environment=PATH="$(dirname "$(command -v node)"):/usr/local/bin:/usr/bin:/bin" \
  -p Environment=HOME=/home/magnus \
  -p Environment=LLAMASWAP_CONFIG=/home/magnus/gate-b/roster.yaml \
  -p Environment=GATE_B_GATEWAY_ENV=/home/magnus/gate-b/gateway-inputs.env \
  "$(command -v node)" --import tsx scripts/gate-b-calibration.ts --dry-run
```

It must show `"backendRequests": 0`, `"ready": true`, the `gatewayOrigin` that `ss` showed
for the gateway, the expected roster, at most 39 loads, every
protected unit active, and the live release. If a protected unit name differs on the box, pass
`--protected <unit>` for each unit (same flags in the scheduled command).

## Schedule (manual reference)

```bash
sudo systemd-run --unit=gate-b-20261210 --uid=magnus --gid=magnus \
  --on-calendar='2026-12-10 03:00:00 Europe/Stockholm' --timer-property=AccuracySec=1s \
  -p RuntimeMaxSec=3h -p TimeoutStopSec=16min -p KillMode=mixed -p NoNewPrivileges=yes \
  -p EnvironmentFile=/home/magnus/.gille-gate-b.env \
  -p WorkingDirectory=/home/magnus/repos/gille-inference \
  -p Environment=PATH="$(dirname "$(command -v node)"):/usr/local/bin:/usr/bin:/bin" \
  -p Environment=HOME=/home/magnus \
  -p Environment=LLAMASWAP_CONFIG=/home/magnus/gate-b/roster.yaml \
  -p Environment=GATE_B_GATEWAY_ENV=/home/magnus/gate-b/gateway-inputs.env \
  "$(command -v node)" --import tsx scripts/gate-b-calibration.ts --window-end 2026-12-10T05:00:00Z
systemctl list-timers 'gate-b-*'
```

Timeline: start 03:00; work stops by about 05:43, recovery finishes by about 05:57 and the window
expires at 05:58 at the latest (Swedish time). `RuntimeMaxSec=3h` is only a backstop; by then the
recovery deadline has passed, so the runner exits promptly. `TimeoutStopSec=16min` covers the
bounded recovery (unload 5 min + restore 8 min + checks) after a manual stop. Node is the unit's
main process, so SIGTERM reaches the runner's handler directly. Follow with
`journalctl -u gate-b-20261210 -f`.

To cancel before it starts: `sudo systemctl stop gate-b-20261210.timer`. To stop a running
calibration: `sudo systemctl stop gate-b-20261210.service` (SIGTERM; the runner unloads, restores
and closes the window within the stop grace; the server TTL is the backstop).

## After

`journalctl -u gate-b-20261210`, then `summary.md` and `receipt.json` in the newest
`~/gate-b/runs/` directory. A run that
stopped on a safety rule needs a new owner confirmation before any retry. Check that
`GET /admin/maintenance/window` reports inactive (or wait for the TTL if the window was held) and
that the pre-window resident is back.
