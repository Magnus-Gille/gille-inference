# Nightly harvest — runbook

Every night a local judge model grades recent answers from real owner traffic, and the verdicts land in
the capability ledger. In shadow mode, the default, they are recorded as `unverified` and do not affect
routing. A status panel on Heimdall shows whether the evidence is good enough to change that.

The owner paused the job on 2026-12-09, because it called the model backend directly
([ADR-010](./adr-010-m5-host-security-ownership.md)). Since INFER-567 the code goes through the
gateway. **The job stays off until the owner has done the restart steps below.**

## Pieces (in this repo)

| File | Role |
|---|---|
| `scripts/harvest-verdicts.ts` | samples `owner_request_log`, calls the judge, writes the verdicts |
| `src/homeserver/gateway-job-client.ts` | the gateway rules shared with the replay and the research sweep |
| `scripts/post-harvest-decision-panel.ts` | pushes the `harvest-decision` panel to Heimdall |
| `deploy/harvest-nightly.sh` | wrapper: lock, old-job check, harvest, panel |
| `deploy/systemd/gille-harvest.{service,timer}` | the unit; 04:30 UTC, after the replay |

The judge and its calibration are described in
[harvest-judge-calibration-2026-07-06.md](./harvest-judge-calibration-2026-07-06.md).

## How it reaches the judge

It follows the rules of the nightly replay; [its runbook](./nightly-offloadability-runbook.md), "How it
reaches the model", explains them: own address only, a check of target and key before the first prompt,
no content capture, bounded retries, and no GPU lease. What differs:

- Each verdict is written as soon as it is made. A run that stops early, hits its time limit or is
  stopped by hand keeps what it has, and those rows are not graded again.
- After three rows in a row where the gateway stays busy, the run stops and exits 1. If it was busy for
  every row, nothing is pushed to Heimdall. The run also exits 1 when no judge call succeeded.
- A verdict counts only when the gateway confirms that the judge model answered, because the ledger
  stores that model as the verifier. Three unconfirmed answers in a row stop the run.
- Only a busy gateway is asked again, and a judge that ran out of tokens gets one call with a larger
  budget at a time, up to a limit. After any other error the row is skipped, because the judge may
  already have run.
- A rejected key or a missing capture confirmation stops the run at once.

## The unit

Only `gille-gateway` can read the live database, and the owner account cannot write next to it. The job
therefore runs as `gille-harvest.service` under that account, and no longer from the owner's crontab. It
writes verdicts to the live database, as the old job did.

The unit waits for a replay that is still running. The old untracked wrapper used `gpu run` and must not
be started again.

## Restarting the job (owner)

Each step on the M5 needs the ticket and the owner's yes. The unit has not yet run on the M5.

1. Deploy a gateway release that contains this runbook. The content-capture opt-out must be on; step 1 of
   the replay's runbook says how to check it.
2. Make sure that the gateway can verify the judge model; see "Model identity" in the replay's runbook.
   The tracked `deploy/llama-swap-config.yaml` sets no alias for `gpt-oss-120b`; check the live entry.
3. Mint an owner key of its own with scope `inference`, limited to `gpt-oss-120b`, with an expiry. Put it
   in `/etc/gille-inference/gateway/harvest.key`, owned by `gille-gateway`, mode 0600. Never pass it in
   argv.
4. Put the settings in `/etc/gille-inference/gateway/harvest.env`, `root:gille-gateway`, mode 0640. Never
   use a `.env` in the deploy directory: the isolation check refuses that file.

   | Variable | Value |
   | --- | --- |
   | `HARVEST_GATEWAY_URL` | The gateway listener, ending in `/v1`. The live listener is the Tailscale address. |
   | `HARVEST_API_KEY_FILE` | `/etc/gille-inference/gateway/harvest.key` |
   | `HOMESERVER_PORT` | Only if the gateway does not listen on 8080. |
   | `HOMESERVER_HARVEST_EXCLUDED_TASK_TYPES` | Only if the gateway has a value of its own; keep them equal. |
   | `HEIMDALL_PANELS_URL`, `HEIMDALL_FLEET_TOKEN` | Same values as the other panel jobs use. Optional; without them nothing is pushed. |

5. Delete the paused `#PAUSED-INFER-563` crontab line of this job and the old wrapper
   `/home/magnus/harvest-nightly.sh`. Then confirm that nothing from it is left:

   ```bash
   sudo bash /home/magnus/home-server-eval/scripts/check-paused-jobs.sh
   ```

   It must exit 0, or exit 1 without a `RUNNING` line for the nightly harvest or for `gpu run`.
6. Install the unit and the timer, without enabling the timer:

   ```bash
   cd /home/magnus/home-server-eval/deploy/systemd
   sudo install -o root -g root -m 0644 gille-harvest.service gille-harvest.timer /etc/systemd/system/
   sudo systemctl daemon-reload
   ```

7. Run it once with `HARVEST_SMOKE=1` in the settings. It judges two rows, writes nothing to the ledger
   and pushes nothing. Then remove the line again:

   ```bash
   sudo systemctl start gille-harvest.service
   sudo tail -n 40 /var/lib/gille-inference/gateway/data/harvest-trend.log
   ```

   The test is good only if the last `sampled / graded` line shows at least 1 graded. Otherwise it
   proved nothing about the judge; repeat it on a day with traffic.
8. `sudo systemctl enable --now gille-harvest.timer` starts the nightly runs.

`HARVEST_MODE=on` is a separate owner decision.

To pause it again: `sudo systemctl disable --now gille-harvest.timer`, stop a running service, and repeat
the check in step 5.

After a change of `HARVEST_JUDGE_POLICY`, old verdicts from the last 24 hours are regraded by one run with
`HARVEST_REJUDGE=1` in the settings; then remove the line again. One run takes at most `HARVEST_N` rows
(default 40), so raise it for that run if more are waiting. Do not start
`scripts/harvest-verdicts.ts` directly: only the wrapper holds the lock, and two runs at the same time can
give one request two verdicts.
