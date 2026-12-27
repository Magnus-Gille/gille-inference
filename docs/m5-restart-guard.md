# Planned restarts on the M5 (INFER-681)

Security updates install by themselves on the M5 (`apt-daily-upgrade`). Two things then restarted
services in the middle of work:

- **needrestart** restarts every service that still maps a replaced library, right after the upgrade.
- **Brokkr's guarded reboot** (ADR-009, `brokkr-guarded-reboot.timer` in the owner's user manager)
  reboots at night when a package asked for it. Its own guards look at package activity, load,
  terminals, the peer host and disk unlock, not at inference.

Now the inference services are left alone after an upgrade, and the reboot waits until the M5 is idle.
The reboot is what gives every service the new libraries, so there is one planned restart, not two.

## How it works

| Part | Role |
| --- | --- |
| [`deploy/needrestart/90-inference.conf`](../deploy/needrestart/90-inference.conf) | needrestart leaves the gateway, llama-swap, the evaluation runner, CPU model servers, renders and the transient units of windows and GPU jobs running. All other services restart as before. |
| `/run/home-gateway/activity.json` | Written by the gateway every 15 s: counts of open, queued and async work, whether a model hold or maintenance fence is on, and when inference last ran. No model, key or content. |
| `m5-restart-guard.timer` | Every minute, as root: publishes `/run/m5-restart-guard/state.json` and `brokkr.env`. Asks needrestart once an hour which services run on old libraries. |
| `50-m5-restart-guard.conf` | Drop-in for `brokkr-guarded-reboot.service`. Reads `brokkr.env`. |
| `m5-observe` | Shows what waits, since when and what holds it back, and warns when it takes too long. |

`m5-restart-guard` never restarts or stops anything itself.

**Busy** is any of: a request open or queued; inference in the last 15 minutes; an unfinished `ask`,
image or `code_loop` job; a model hold; a guest or exclusive maintenance fence; an active `gille-evals@*`,
`gille-evals-fetch`, `canary-*`, `gate-b-*`, `roster-*`, `gille-gpu-*`, `m5job-*`, `krutrok-render-*` or
`krutrok-gpufence-*` unit; gateway or unit state that cannot be read.

**What happens at night:**

| State | Brokkr's job |
| --- | --- |
| Idle | As before: reboots if something asked for it and its own guards agree. |
| Busy | Runs in its own `report` mode: checks, records its baseline and reports, but does not reboot. Next chance is the next night. |
| No state for 3 minutes | Skipped. |

**Limits.** An excluded service keeps the old library, with any hole the update closed, until it restarts.

- After **3 days** on old libraries, `m5-restart-guard` sets `/run/reboot-required`, as Ubuntu's own
  packages do, and names itself in `/run/reboot-required.pkgs`. Many updates (libc, the kernel) set it at once.
  It takes its own request back if the services have been restarted in another way, such as a deploy.
- After **7 days**, for a service or a pending reboot, `m5-observe` raises the warning `restart_overdue`,
  which is pushed to the owner. Work is never interrupted by force; a person decides.
- Agent sessions (`claude-rc*`, `agy-rc-*`) are listed and warned about in the same way, but never ask
  for a reboot, since it ends their conversations. A reboot that something else asked for does restart them.

**A long run must be visible.** Set a model hold ("Model hold" in `src/homeserver/README.md`) for a run
from outside the M5 that can pause for more than 15 minutes between requests. The M5 otherwise counts as
idle in the pause. The check is made when Brokkr's job starts; work that starts in the seconds between it
and the reboot is still interrupted.

## Check

```bash
/usr/local/libexec/m5-restart-guard status   # any account
```

The same is in `m5-observe`'s report: `waiting for a planned restart: …`.

## Install (owner step, root)

It restarts no service. Order matters:

1. Deploy a gateway that writes the activity file. Check: `sudo cat /run/home-gateway/activity.json`. If
   `/run/home-gateway` does not exist, the unit lacks its `RuntimeDirectory`; run
   `sudo scripts/service-isolation.sh refresh-isolation --service gateway --ack-service-restart` as in `docs/m5-jobs.md`.
2. Install:

   ```bash
   cd <checkout> && git checkout --detach <sha>
   git --no-replace-objects cat-file blob <sha>:deploy/restart-guard/install.sh | sudo tee /root/restart-guard-install.sh >/dev/null
   sudo bash /root/restart-guard-install.sh install <sha> "$PWD"
   ```

   It ends with `verify OK`. `verify` can be repeated and changes nothing. If it says that a service
   "restarts together with" another one, needrestart can still take that service down through the other;
   add the named unit to `90-inference.conf`.
3. Install `m5-observe` from the same commit (`docs/m5-observe.md`) for the warnings.

**The exclusion alone is not enough.** It moves the interruption to the next night's reboot, so the
installer puts both in place.

**Remove:** `sudo bash /root/restart-guard-install.sh remove`. Both restarts then work as they did before.

CI installs all of it on Ubuntu 26.04 and replaces a library under a running service
(`tests/restart-guard/run.sh`).
