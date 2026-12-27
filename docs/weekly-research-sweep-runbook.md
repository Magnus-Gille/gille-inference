# Weekly research sweep — runbook (Job B)

Each week the M5 researches *how to run smarter models faster on itself*: English and Chinese sources
on Strix Halo, llama.cpp Vulkan, quantization, speculative decoding, MoE and long context. It uses its
own models only, turns the findings into a "stuff we should try" list, and publishes that to Heimdall.

The owner paused it on 2026-12-09, because it called the model backend directly
([ADR-010](./adr-010-m5-host-security-ownership.md)). Since INFER-566 the code goes through the
gateway. **The job stays off until the owner has done the restart steps below.**

## Pieces (in this repo)

| File | Role |
|---|---|
| `scripts/weekly-research-sweep.ts` | per-query research, then one synthesis → `proposals.json` and markdown |
| `src/homeserver/deep-research-cli.ts` | the research pipeline, run inside the sweep's own process |
| `src/homeserver/gateway-job-client.ts` | the gateway rules shared with the nightly replay |
| `scripts/post-research-sweep-panel.ts` | pushes the `research-proposals` panel to Heimdall |
| `deploy/research-sweep-weekly.sh` | wrapper: old-job check, sweep |
| `deploy/systemd/gille-research-sweep.{service,timer}` | the unit; Sundays 06:00 UTC |
| `deploy/systemd/gille-research-panel.service` | started when the sweep has ended; publishes the panel |

The query set is bilingual and rotates by ISO week (`RESEARCH_SWEEP_MAX_QUERIES` per run, 6 by
default), so all themes are covered over a few weeks.

## How it reaches the models

It follows the same rules as the nightly replay; `docs/nightly-offloadability-runbook.md`, "How it
reaches the model", explains them. In short:

- Ordinary authenticated requests to the gateway, one at a time, so admission, memory checks and
  maintenance windows apply. It takes no GPU lease.
- Every call sends `X-Content-Capture: none`. If the gateway does not confirm it, the sweep stops
  after that call. Otherwise the nightly replay would sample the sweep as real owner traffic.
- Before any prompt it checks that the target is this machine's gateway, that the gateway supports the
  opt-out, and that the key is an owner key with scope `inference` for exactly the sweep's models.
- A 429, a 503 or a refused connection is retried three times, waiting as long as `Retry-After` asks.
  After three calls in a row that stay busy the sweep stops, and Heimdall shows that it failed.

Two things differ from the replay. The sweep does not check `X-Served-Model`, because it does not
measure a model. And it writes nothing to the capability ledger, because it has no access to the
database.

The sweep uses two models by default, `qwen3-coder-next-80b` (plan and synthesis) and `mellum`
(per-page extraction), and alternates between them. If that causes too many model loads, set all
three `RESEARCH_*_MODEL` variables to one model and limit the key to it.

## The unit

The sweep reads text from the open web. It therefore runs as a temporary account of its own
(`DynamicUser`), not as `gille-gateway`: it cannot read the live database or any other key. Loopback is
closed to it except for the DNS stub, so it cannot reach the model backend on `127.0.0.1`. For the same
reason `RESEARCH_GATEWAY_URL` must be the gateway's Tailscale address.

The journal gets stages, counts and error classes, not the model's search queries or page addresses.
The search helper is a separate process and gets no key or token.

The Heimdall token is not in the sweep unit at all. A second unit, `gille-research-panel.service`, has it
and starts when every process of the sweep is gone, also after a failed sweep. The two units conflict, so
they never run at the same time. systemd tells the panel unit how the sweep ended: a failed sweep is
always shown as failed, and smoke runs and skipped runs publish nothing. The sweep refuses to start if the
token is in its own settings.

If the push fails, the panel unit fails and the next weekly run publishes again; the list itself is still
in `proposals/`. The panel unit cannot be started by hand, because it would not know how the sweep ended.
A smoke run that is stopped or times out is also shown as a failed sweep.

Search queries go to the search engines behind `ddgs`, and page addresses go to `r.jina.ai`, as before.

Results stay in `/var/lib/gille-research-sweep/`: `proposals/` has the lists, `reports/` the full
reports. The old wrapper also tried to copy the list to Heimdall's `/read` page with the owner's ssh
key. The unit has no such key, so that copy is gone; the panel remains.

## Restarting the job (owner)

Each step on the M5 needs the ticket and the owner's yes. The unit has not yet run on the M5.

1. Deploy a gateway release that contains INFER-566. The content-capture opt-out must be on; step 1 of
   the nightly runbook says how to check it.
2. Delete the paused `#PAUSED-INFER-563` crontab line of this job and the old wrapper
   `weekly-research-sweep.sh` in the owner's home directory. Then confirm that nothing from it is left:

   ```bash
   sudo bash /home/magnus/home-server-eval/scripts/check-paused-jobs.sh
   ```

   It must exit 0, or exit 1 without a `RUNNING` line for the sweep, for deep-research or for `gpu run`.
3. Install the search helper where the unit can read it:

   ```bash
   sudo python3 -m venv /opt/gille-research-sweep/venv
   sudo /opt/gille-research-sweep/venv/bin/pip install --require-hashes --only-binary :all: \
     -r /home/magnus/home-server-eval/deploy/research-sweep/requirements.txt
   ```

   The file locks every package by hash, and only prebuilt packages are accepted, so no downloaded code
   runs during the install.

4. Mint an owner key of its own with scope `inference`, limited to the sweep's models, with an expiry.
   Put the settings in `/etc/gille-inference/research-sweep.env`, `root:root`, mode 0600. systemd reads
   the file; the job itself cannot. Never pass the key in argv.

   | Variable | Value |
   | --- | --- |
   | `RESEARCH_GATEWAY_URL` | The gateway's Tailscale listener, ending in `/v1`. |
   | `RESEARCH_API_KEY` | The key above. |
   | `HOMESERVER_PORT` | Only if the gateway does not listen on 8080. |

   To publish the panel, put `HEIMDALL_PANELS_URL` and `HEIMDALL_FLEET_TOKEN` in a file of their own,
   `/etc/gille-inference/research-panel.env`, also `root:root` 0600, with the same values as the other
   panel jobs use. The address must not be on loopback. Without that file nothing is pushed.

5. Install the units and the timer, without enabling the timer:

   ```bash
   cd /home/magnus/home-server-eval/deploy/systemd
   sudo install -o root -g root -m 0644 gille-research-sweep.service gille-research-panel.service gille-research-sweep.timer /etc/systemd/system/
   sudo systemctl daemon-reload
   ```

6. Add `RESEARCH_SWEEP_SMOKE=1` to the settings and run it once. It researches one query at quick depth,
   writes to directories ending in `-smoke`, and pushes nothing. Then remove the line again:

   ```bash
   sudo systemctl start gille-research-sweep.service
   sudo journalctl -u gille-research-sweep.service -u gille-research-panel.service -n 60
   ```

   With Heimdall settings in place, the panel unit must have started afterwards and logged "nothing to
   push". That proves that systemd links the two units as intended, which has not been tried yet.

7. `sudo systemctl enable --now gille-research-sweep.timer` starts the weekly runs.

To pause it again: `sudo systemctl disable --now gille-research-sweep.timer`, stop a running service,
and repeat the check in step 2.

## Checks without model calls

```bash
npx tsx scripts/weekly-research-sweep.ts --dry-run        # prints the query set
npx tsx scripts/post-research-sweep-panel.ts --dry-run --in <proposals.json>
```
