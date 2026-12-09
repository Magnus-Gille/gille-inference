# Gate B calibration runbook (INFER-558)

Gate B measures the real peak memory and reclaim of model starts on the M5 so that the ADR-008
host-memory budgets rest on live evidence instead of estimates. It runs only inside an
owner-approved envelope (the INFER-558 envelope document: host, window, unit prefix `gate-b-`,
paths, limits and stop rules). The runner changes no configuration: budgets, reserve, admission
mode, llama-swap config, units and keys stay as they are. Budget changes are a separate owner
decision on INFER-352.

## What the runner does

`scripts/gate-b-calibration.ts`:

1. Reads the llama-swap roster (`/etc/gille-inference/llama-swap/config.yaml`), the declared budgets
   and GPU PCI address (`/etc/gille-inference/gateway/gateway.env`), the live release
   (`.deployed-commit`) and the protected units (`home-gateway`, `llama-swap`, `cloudflared` by
   default) with `systemctl show`.
2. Plans: every roster model without a budget once, five cycles of each big model
   (qwen3-coder-next-80b, gpt-oss-120b, qwen35-122b-a10b), then up to six pairwise swaps (three
   by default). The plan fails closed above 40 loads or outside the roster.
3. Opens the exclusive maintenance window in-process (`runMaintenanceWindowCommand`): GPU lease,
   owner and guest inference fenced, drain, stable residency snapshot. The TTL ends two minutes
   before `--window-end` and never exceeds three hours; the last 15 minutes are reserved for
   cleanup and restoration. It refuses to start with less than 30 minutes of work time left, or
   when more than one model was ready before the window (ambiguous restoration).
4. For each step: unload everything and prove `/running` empty, 10 s baseline, one-token completion
   of "." to load the model (15 min ceiling), 10 s hold, unload, 10 s hold, protected-unit check.
   A sampler reads `/proc/meminfo`, PSI, `oom_kill` and GPU GTT every 100 ms.
5. Stops on: `oom_kill` increase or unreadable, usable memory below 8 GiB, a protected unit changing
   PID, restart count or memory limits, a load over 15 minutes, a resident the step did not load,
   the window deadline, or a signal. Every exit unloads everything and re-checks the protected
   units and `oom_kill`.
6. Restores the model that was ready before the window, then closes the window.

Content-blind: the only prompt is ".", with `max_tokens: 1`. Output stays under
`~/gate-b/<UTC date>/` (mode 0700/0600): `plan.json`, `samples.jsonl`, `receipt.json`,
`window.json` and `summary.md`. Only the `summary.md` aggregate table goes to INFER-352.

Deviation from the envelope text: the sampler runs inside the `gate-b-` unit instead of a
separate `gate-b-sampler-<date>` unit. It reads the same files at the same rate.

## Before the window (owner, on m5)

```bash
cd ~/repos/gille-inference
git fetch origin && git checkout --detach <merged-sha> && npm ci
# The maintenance key comes from the approved private operator credential source; never argv.
install -m 600 /dev/null ~/.gille-gate-b.env   # then add: M5_MAINTENANCE_KEY=...
npx tsx scripts/gate-b-calibration.ts --dry-run  # no backend request; check plan, units, usable GiB
```

The dry run must show `"backendRequests": 0`, the expected roster, at most 40 loads, every
protected unit loaded and active, and the live release. If a protected unit name differs on the
box, pass `--protected <unit>` for each unit (same flags in the scheduled command).

## Schedule (owner, on m5)

```bash
sudo systemd-run --unit=gate-b-20261210 --uid=magnus --gid=magnus \
  --on-calendar='2026-12-10 03:00:00 Europe/Stockholm' --timer-property=AccuracySec=1s \
  -p RuntimeMaxSec=3h -p TimeoutStopSec=5min -p NoNewPrivileges=yes \
  -p EnvironmentFile=/home/magnus/.gille-gate-b.env \
  -p WorkingDirectory=/home/magnus/repos/gille-inference \
  -p Environment=PATH="$(dirname "$(command -v node)"):/usr/local/bin:/usr/bin:/bin" \
  -p Environment=HOME=/home/magnus \
  npx tsx scripts/gate-b-calibration.ts --window-end 2026-12-10T05:00:00Z
systemctl list-timers 'gate-b-*'
```

`RuntimeMaxSec=3h` is the outer backstop; the runner's own TTL closes the window at 04:58Z
(05:58 Swedish time). Follow with `journalctl -u gate-b-20261210 -f`.

To cancel before it starts: `sudo systemctl stop gate-b-20261210.timer`. To stop a running
calibration: `sudo systemctl stop gate-b-20261210.service` (SIGTERM; the runner unloads, restores
and closes the window; the server TTL is the backstop).

## After

`journalctl -u gate-b-20261210`, `~/gate-b/2026-12-10/summary.md` and `receipt.json`. A run that
aborted on a stop rule needs a new owner confirmation before any retry. Check that
`GET /admin/maintenance/window` reports inactive and that the pre-window resident is back.
