# Nightly offloadability gate — runbook (Job C)

A box-side cron job, alongside the weekly research sweep. It ran from 2026-06-26 until the owner
paused it on 2026-12-09, because it called the model backend directly
([ADR-010](./adr-010-m5-host-security-ownership.md)). Since INFER-565 the code goes through the
gateway. **The cron line stays paused until the owner has done the restart steps below.**

Every night, replays a sample of real owner chat/ask traffic through the disagreement gate's
secondary model (OFFLINE, read-only on the DB — no ledger writes, no live routing change) to
measure how often the gate WOULD have fired, i.e. how much of real usage looks safely
offloadable. Pushes the trend to Heimdall.

## Pieces (in this repo)

- `scripts/gate-chat-replay.ts` — the replay itself. Samples rows from `owner_request_log`,
  re-runs each prompt through the configured secondary model (`qwen3-30b-instruct` until
  the pause), scores disagreement vs. the response that was ACTUALLY served, and reports a
  fire-rate. `--n 60 --recent 24h` (production flags) scopes to the last day's traffic;
  `--trend-jsonl <path>` appends one structured record per run to a trend spine instead of just
  printing a one-off summary.
- `scripts/post-offloadability-panel.ts` — reads the trend spine and POSTs a Heimdall
  timeseries + by-model detail-table panel (`POST /api/panels`, Bearer `HEIMDALL_FLEET_TOKEN`,
  best-effort — a failure here never blocks or invalidates the replay itself). After the POST it
  does an authenticated **read-back** (`GET /api/panels?service=m5-inference`) to confirm the panel
  is actually stored/visible — a POST 200 alone only means "accepted" (heimdall#102: panels landed
  in an invisible drawer while every POST returned 200). A lost/stale panel logs `READ-BACK FAILED`
  and exits the poster non-zero; the wrapper still swallows that (best-effort), so the signal is in
  the log, not the cron exit status.

## Box prerequisites (one-time)

- `~/.heimdall-push.env` (mode 600) exporting `HEIMDALL_PANELS_URL` + `HEIMDALL_FLEET_TOKEN`
  (same file Job A/B use).
- Settings, in the job's environment or in `.env` in the live deploy directory:

  | Variable | Value |
  | --- | --- |
  | `REPLAY_GATEWAY_URL` | The gateway listener, ending in `/v1`. The live listener is the tailnet address, not `127.0.0.1` (see `deploy/README.md`). |
  | `REPLAY_API_KEY_FILE` | A mode-0600 file, owned by the user running the job, holding the key below. Never pass the key in argv. |
  | `HOMESERVER_DISAGREEMENT_GATE_MODEL` | The secondary model. The code default is `qwen3-coder-next-80b`; set `qwen3-30b-instruct` to continue the earlier trend. New trend rows record the model as `secondaryModel`. |

- An owner key of its own with scope `inference`, limited to the secondary model, with an expiry.
  An `ask` key does not work, because it cannot call `/v1/chat/completions`.

## How it reaches the model

The replay sends ordinary authenticated requests to the gateway, one at a time. Admission, memory
checks and maintenance windows therefore apply to it. It takes no GPU lease.

- **No self-sampling.** Each call sends `X-Content-Capture: none`. If the gateway does not confirm
  with `suppressed`, the run aborts after that call. Otherwise the next night would sample the
  replay's own requests as real traffic.
- **Busy gateway.** A 429, a 503 or a failed connection is retried three times, waiting as long as
  `Retry-After` asks (at most two minutes). After three requests in a row that stay busy, the run
  stops and exits 1. If no request could be scored, the run writes no trend row and exits 1. The
  wrapper then pushes nothing to Heimdall, so the panel goes stale instead of repeating an old value.
- **Rejected key.** A 401 or 403 stops the run at once.

## Wrapper: `deploy/gate-chat-replay-nightly.sh`

The tracked wrapper is the source of truth. The owner copies it to
`/home/magnus/gate-chat-replay-nightly.sh`, like the harvest wrapper. The old untracked wrapper used
`gpu run` and must not be started again: its lease waiter could start right after a maintenance
window closed.

The wrapper skips the night if a replay, or a lease waiter from the old wrapper, is still running.
It also holds a lock that its child processes inherit, so two runs cannot overlap.

## Restarting the job (owner)

1. Deploy a gateway release that contains INFER-565. The gateway also needs
   `HOMESERVER_EXPOSURE_FINGERPRINT_KEY` (see `deploy/README.md`, "Content-capture opt-out key").
   Without it every request from the job is refused. Confirm with an owner key that
   `GET /portal/me` contains `contentCaptureOptOut`; the smoke test below does not show this when no
   rows are eligible.
2. Create the key and the settings above, and copy the new wrapper over the old one.
3. Confirm that nothing from the old job is left. Both commands must print nothing:

   ```bash
   pgrep -af 'gate-chat-replay\.ts'
   pgrep -af 'gpu run.*gate-chat-replay'
   ```

4. Run the count-only smoke test below, then one small admitted run with `--n 2 --recent 24h`.
5. Remove `#PAUSED-INFER-563` from the cron line:

   ```cron
   # Nightly offloadability trend, every night at 03:00 UTC
   0 3 * * * /home/magnus/gate-chat-replay-nightly.sh
   ```

To pause it again, comment out the line and repeat step 3. Commenting out a cron line stops only
future starts.

## First-run / smoke test

```bash
# From the live deploy dir (see deploy/README.md "Live deployment"), with EVAL_DB_PATH pointing at
# the approved read-only database — no gateway or backend request, no Heimdall push:
npx tsx scripts/gate-chat-replay.ts --n 10 --recent 24h --count-only
# Panels dry-run (prints the Heimdall envelope without POSTing):
npx tsx scripts/post-offloadability-panel.ts --trend-jsonl data/gate-chat-replay-trend.jsonl --dry-run
```

Track results without re-running anything: `grep -E "=====|fire-rate" data/gate-chat-replay-trend.log`.

## Safety notes

- **Read-only, no ledger writes, no routing change.** This replays SAVED responses from
  `owner_request_log` through a second model purely for scoring — it never re-serves the
  original prompt live, never touches `delegations`, and cannot affect what any real request
  gets served.
- **Admitted traffic only.** The backend port and the configured backend origin are refused as
  targets.
- **Heimdall push is best-effort.** It is plain HTTP after the replay. A failure is logged and never
  invalidates the replay's own log entry.
- **`--recent 24h` windowing** means each night's run only samples the last day of traffic —
  the trend accumulates a real day-over-day fire-rate series, not an all-time blend that would
  dilute a recent regression or improvement.
