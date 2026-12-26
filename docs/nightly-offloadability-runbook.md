# Nightly offloadability gate — runbook (Job C)

A nightly job on the M5, alongside the weekly research sweep. It ran from 2026-06-26 until the owner
paused it on 2026-12-09, because it called the model backend directly
([ADR-010](./adr-010-m5-host-security-ownership.md)). Since INFER-565 the code goes through the
gateway. **The job stays off until the owner has done the restart steps below.**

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
  the log, not the job's exit status.

## Box prerequisites (one-time)

- Settings in `/etc/gille-inference/gateway/replay.env` (`root:gille-gateway`, mode 0640). Never put
  them in a `.env` in the deploy directory: the isolation check refuses that file.

  | Variable | Value |
  | --- | --- |
  | `REPLAY_GATEWAY_URL` | The gateway listener, ending in `/v1`. The live listener is the tailnet address, not `127.0.0.1` (see `deploy/README.md`). |
  | `REPLAY_API_KEY_FILE` | `/etc/gille-inference/gateway/replay.key`: owned by `gille-gateway`, mode 0600, holding the key below. Never pass the key in argv. |
  | `HOMESERVER_DISAGREEMENT_GATE_MODEL` | The secondary model. The code default is `qwen3-coder-next-80b`; set `qwen3-30b-instruct` to continue the earlier trend. New trend rows record the model as `secondaryModel`. |
  | `HEIMDALL_PANELS_URL`, `HEIMDALL_FLEET_TOKEN` | Same values as the other panel jobs use. Optional; without them nothing is pushed. |

- **Model identity.** The gateway must be able to verify the secondary model, or no answer counts. That
  takes `HOMESERVER_SERVED_MODEL_IDENTITY` in `shadow` (default) or `enforce`, and a backend that
  reports the roster ID: started with `--alias <roster-id>`, or listed in
  `HOMESERVER_SERVED_MODEL_ALIASES`. The tracked `deploy/llama-swap-config.yaml` sets no alias for
  `qwen3-30b-instruct`; check the live entry. If the smoke log says `X-Served-Model: missing`, this is
  the cause. Adding the alias is a roster change with its own ticket.
- An owner key of its own with scope `inference`, limited to the secondary model, with an expiry.
  An `ask` key does not work, because it cannot call `/v1/chat/completions`.

## How it reaches the model

The replay sends ordinary authenticated requests to the gateway, one at a time. Admission, memory
checks and maintenance windows therefore apply to it. It takes no GPU lease.

- **No self-sampling.** Each call sends `X-Content-Capture: none`. If the gateway does not confirm
  with `suppressed`, the run aborts after that call. Otherwise the next night would sample the
  replay's own requests as real traffic.
- **Wrong address.** `REPLAY_GATEWAY_URL` is read only from the settings and must be one of
  the M5's own addresses (loopback or Tailscale) with the gateway's port (`HOMESERVER_PORT`, 8080 by
  default), so the key never leaves the machine. Before it sends the key, the run asks for the model list without one and
  continues only on a 401. A redirect is never followed.
- **Before the first prompt** it also checks that `GET /portal/me` advertises
  `contentCaptureOptOut`, so a gateway rolled back to an older release gets no prompt. The key
  must be an owner key with scope `inference` and only the secondary model.
- **Busy gateway.** A 429, a 503 or a connection that was never made is retried three times, waiting as long as
  `Retry-After` asks (at most two minutes). After three requests in a row that stay busy, the run
  stops and exits 1, and a trend row from it says `stoppedEarly`. If no request could be scored, the run writes no trend row and exits 1. The
  wrapper then pushes nothing to Heimdall, so the panel goes stale instead of repeating an old value.
- **Wrong model.** An answer counts only when `X-Served-Model` names the secondary model.
  Three unverified answers in a row stop the run.
- **Broken connection.** If the connection breaks after the request was sent, the row counts as failed
  and is not repeated, because the gateway may already be running it.
- **Rejected key.** A 401 or 403 stops the run at once.

## Wrapper and unit

On the isolated M5 only `gille-gateway` can read the live database, and the owner account cannot write
the job's output directory. The job therefore runs as
`deploy/systemd/gille-gate-chat-replay.service`, under that account and with the mounts of the
isolated autonomy tick, and no longer from the owner's crontab. It cannot read `gateway.env`. The unit
starts `deploy/gate-chat-replay-nightly.sh` from the deployed release.

The old untracked wrapper used `gpu run` and must not be started again: its lease waiter could start
right after a maintenance window closed.

The wrapper skips the night if a replay, or a lease waiter from the old wrapper, is still running.
It also holds a lock that its child processes inherit, so two runs cannot overlap.

## Restarting the job (owner)

Each step on the M5 needs the ticket and the owner's yes. The unit has not yet run on the M5.

1. Deploy a gateway release that contains INFER-565. The gateway also needs
   `HOMESERVER_EXPOSURE_FINGERPRINT_KEY` (see `deploy/README.md`, "Content-capture opt-out key").
   Without it every request from the job is refused. Confirm with an owner key that
   `GET /portal/me` contains `contentCaptureOptOut`.
2. Create the key and the settings above.
3. Delete the paused `#PAUSED-INFER-563` crontab line of this job and the old wrapper
   `/home/magnus/gate-chat-replay-nightly.sh`, and confirm that nothing from it is left. It must
   exit 0, or exit 1 without a `RUNNING` line for the nightly replay or for `gpu run`. Exit 2 means
   that it could not read the process list, which proves nothing; run it with `sudo` then:

   ```bash
   bash /home/magnus/home-server-eval/scripts/check-paused-jobs.sh
   ```

4. Install the unit and the timer, without enabling the timer:

   ```bash
   cd /home/magnus/home-server-eval/deploy/systemd
   sudo install -o root -g root -m 0644 gille-gate-chat-replay.service gille-gate-chat-replay.timer /etc/systemd/system/
   sudo systemctl daemon-reload
   ```

5. Run it once with `REPLAY_SMOKE=1` in `replay.env`, and read the result. It sends two requests, and
   adds nothing to the trend or to Heimdall. Then remove `REPLAY_SMOKE`:

   ```bash
   sudo systemctl start gille-gate-chat-replay.service
   sudo tail -n 40 /var/lib/gille-inference/gateway/data/gate-chat-replay-trend.log
   ```

   If the log says that no requests were eligible, the run proved nothing about the gateway; repeat it
   on a day with traffic.
6. `sudo systemctl enable --now gille-gate-chat-replay.timer` starts the nightly runs at 03:00 UTC.

To pause it again: `sudo systemctl disable --now gille-gate-chat-replay.timer`, stop a running service,
and repeat the check in step 3.

## Checks without model calls

```bash
# With EVAL_DB_PATH pointing at an approved read-only copy; no gateway or backend request:
npx tsx scripts/gate-chat-replay.ts --n 10 --recent 24h --count-only
# Prints the Heimdall envelope without posting it:
npx tsx scripts/post-offloadability-panel.ts --trend-jsonl <trend-file> --dry-run
```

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
