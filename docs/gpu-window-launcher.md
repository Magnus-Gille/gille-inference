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
  --ttl-seconds 3600 --memory-max-gib 40 --name my-test --unload-residents \
  --evidence data/maintenance/my-test.json -- /absolute/path/to/driver.sh arg
```

Add `--dry-run` to print the unit it would start. A dry run needs no key and sends no request.

| Flag | Meaning |
|---|---|
| `--memory-max-gib` | Required. The unit's hard cap. Count GPU memory too: it is not charged to the unit, and the start check uses this number |
| `--memory-high-gib` | Optional soft cap |
| `--ttl-seconds` | Window length, default 3600, at least 300. The job gets this minus 150 s, or minus 750 s with `--unload-residents` |
| `--unload-residents` | Unload every llama-swap model first and load the same ones again before the window is released |
| `--name`, `--working-directory`, `--evidence`, `--drain-timeout-seconds` | Unit name part, directory, result file, gateway drain limit |

There is no flag for a deadline or for other systemd settings. Put a driver script in the unit when a
job needs a server plus a client, or several steps. Everything it starts shares the unit and ends
with it. Pass settings with `/usr/bin/env NAME=value` before the command, never secrets.

## What it guarantees

- **The unit ends before the window does.** The runtime limit comes from the expiry the gateway
  granted: latest start (30 s) + runtime + longest stop (2 x 30 s) + margin (60 s) fits inside it. A
  start that is delayed longer refuses to run the command.
- **The window is released only when the unit is proven gone**, by systemd and by an empty cgroup,
  twice in a row. Otherwise the gateway keeps the fence until its own expiry and the launcher exits
  with an error that names the unit.
- **A killed launcher is safe while the gateway keeps running.** Nothing closes the window, and
  systemd stops the unit in time. The fence lives in the gateway process, though: a gateway restart
  opens for traffic again. Check `systemctl list-units 'gille-gpu-*'` before you restart it.
- **It stops the job early** on `SIGINT`, `SIGTERM` or `SIGHUP`, when the gateway no longer reports
  this window, after three failed window checks in a row (about 15 to 30 s), when usable host memory
  falls below 8 GiB, or when the host's OOM counter changes. Use Ctrl-C, or `kill` with the launcher
  PID it prints at the start. A signal sent to `npm` instead may not reach it. `systemctl stop` on the
  unit works too, and the run is then reported as failed.
- **It starts nothing** without free memory for the whole cap plus 8 GiB, or when the window is too
  short.
- **The command stays out of the journal**, sudo's log and the unit definition. It is still visible
  in the process list while it runs, like any command.
- The unit runs as the owner without a way to gain root, with loopback networking only and no swap.

The result file is written on failure too, with the reason in `error`.

A failed restoration of the resident models gives a non-zero exit code, but the window is released:
the GPU is free, and llama-swap loads a model again on the next request.

## What it does not do

It does not check checksums, grade output or watch protected services. Those checks belong to the
envelope or its driver. It does not stop jobs that reach llama-swap over loopback from bypassing the
gateway; the envelope rules in `docs/model-evaluation-runbook.md` cover that.

## `maintenance:run`

`npm run maintenance:run` runs a driver with the caller's own rights. It now also refuses to release
the window while a transient system unit with the `render` or `video` group is left from inside the
window, even when the driver crashed. Name other units with `--guard-unit NAME.service`. It waits and
reports; it never stops a unit. A root unit without those groups is not detected, so name it.
