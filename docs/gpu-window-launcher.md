# GPU jobs in an exclusive window (`maintenance:gpu`)

`npm run maintenance:gpu` runs one owner-approved GPU job on the M5 (INFER-599). Login accounts have
no GPU access after the host guard (INFER-595), so the job runs as a transient **system** unit. This
is a tool, not a permission: every run still needs an owner-approved envelope (`AGENTS.md`).

For a new model release, use the release canary instead (`docs/release-canary-runbook.md`).

> **Status:** covered by tests, not yet tried live. Make the first run a harmless one, for example
> `--ttl-seconds 300 --memory-max-gib 1 -- /usr/bin/sleep 20`, and check the result before any model
> job. It still closes the gateway to all traffic while it runs, so it needs the owner's yes too.

## Use

Run it on the M5, as the owner, from a verified checkout. The account needs passwordless `sudo`; a
cached password does not count. The admin key comes only from `M5_MAINTENANCE_KEY`.

```bash
npm run maintenance:gpu -- --base-url http://<gateway-listener>:8080 \
  --ttl-seconds 3600 --memory-max-gib 40 --name my-test --unload-residents model-a,model-b \
  --evidence data/maintenance/my-test.json -- /absolute/path/to/driver.sh arg
```

Add `--dry-run` to print the unit it would start. A dry run needs no key and sends no request.

| Flag | Meaning |
|---|---|
| `--memory-max-gib` | Required. The unit's hard cap. Count GPU memory too: it is not charged to the unit, and the start check uses this number |
| `--memory-high-gib` | Optional soft cap |
| `--ttl-seconds` | Window length, default 3600, at least 300. The job gets this minus 150 s, or minus 750 s with `--unload-residents` |
| `--unload-residents MODEL,...` | Unload every llama-swap model first and load the same ones again before the window is released. List the models the owner approved (`-` for none): if any other model is loaded, nothing is unloaded and nothing starts |
| `--name`, `--working-directory`, `--evidence`, `--drain-timeout-seconds` | Unit name part, directory, result file, gateway drain limit |

There is no flag for a deadline or for other systemd settings. Put a driver script in the unit when a
job needs a server plus a client, or several steps. Everything it starts shares the unit and ends
with it. Pass settings with `/usr/bin/env NAME=value` before the command, never secrets.

## What it guarantees

- **The unit ends before the window does.** The runtime limit comes from the expiry the gateway
  granted: latest start (30 s) + runtime + longest stop (2 x 30 s) + margin (60 s) fits inside it. A
  start that is delayed longer refuses to run the command.
- **The window is released only when the unit is proven gone**, by systemd and by an empty cgroup,
  twice in a row, without a queued systemd job.
- **It is also released only to a healthy host in its opening state.** No OOM event from before the
  unload to after the restoration, at least 8 GiB of usable memory once the job is gone, and llama-swap holding exactly
  the models it held before (without `--unload-residents`: no others).
- **A killed launcher is safe while the gateway keeps running.** Nothing closes the window, and
  systemd stops the unit in time. The fence lives in the gateway process, though: a gateway restart
  opens for traffic again, and models unloaded with `--unload-residents` stay unloaded until
  someone loads them. Check `systemctl list-units 'gille-gpu-*'` before you restart it.
- **It stops the job early** on `SIGINT`, `SIGTERM` or `SIGHUP`, when the gateway no longer reports
  this window, after three failed window checks in a row (about 15 to 30 s), when usable host memory
  falls below 8 GiB, or when the host's OOM counter changes. Use Ctrl-C, or `kill` with the launcher
  PID it prints at the start. A signal sent to `npm` instead may not reach it. `systemctl stop` on the
  unit works too, and the run is then reported as failed.
- **It starts nothing** without free memory for the whole cap plus 8 GiB, or when the window is too
  short.
- **The command stays out of the journal**, sudo's log and the unit definition. It is still visible
  in the process list while it runs, like any command.
- The unit runs as the owner, with loopback networking only and no swap. `sudo` does not work inside
  it and the owner's own service manager is out of reach. This guards against mistakes, not against a
  hostile job: it runs under the same account as the launcher and could read the admin key from it.
  Run only drivers the owner trusts.

The result file is written on failure too, with the reason in `error`.

## When the window is kept

If any of the release conditions fails, the launcher exits with an error that says which one, and the
gateway stays closed to traffic until the window expires. After a memory or OOM stop it does not
load any model either; a job that exceeds its own cap also counts as an OOM event. Check the host
(`systemctl status <unit>`, `free -g`, llama-swap `/running`) before production returns, and choose
`--ttl-seconds` with this wait in mind. If the launcher fails before it unloads or starts anything,
it releases the window at once.

## What it does not do

It does not check checksums, grade output or watch protected services. Those checks belong to the
envelope or its driver. It does not stop jobs that reach llama-swap over loopback from bypassing the
gateway; the envelope rules in `docs/model-evaluation-runbook.md` cover that.

## `maintenance:run`

`npm run maintenance:run` runs a driver with the caller's own rights. It now also refuses to release
the window while a transient system unit with the `render` or `video` group is left from inside the
window, even when the driver crashed. That includes a queued or timer-triggered start and a stopped
unit with a process left. Name other units with `--guard-unit NAME.service`. It waits and
reports; it never stops a unit. A root unit without those groups is not detected, so name it.
An account that is listed in one of the groups counts as having it.
