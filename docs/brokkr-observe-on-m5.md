# Brokkr Observation & Maintenance on the M5 (`INFER-676`)

This runbook defines the ADR-010-compliant least-privilege observation path for Brokkr OS,
journal, guarded-reboot, and firmware reporting on the M5 (`INFER-676` item 4, closing the M5 side
of `BROKKR-135`), plus the owner maintenance checklist for the remaining `INFER-676` items.

## 1. Least-privilege observation path (`brokkr-observe`)

### Threat model and design

Brokkr's scheduled OS report runs on `<control-node>` and needs daily read-only status from the M5
(pending updates, `reboot-required` / kernel drift, journal retention, guarded-reboot audit
projection, and `fwupd` pending firmware). Granting `<control-node>` shell access as `magnus` or
adding a remote account to `sudo`, `adm`, or `systemd-journal` would violate least privilege and
expose owner content and host administration.

Instead, `deploy/brokkr-observe/` provisions a locked, shell-less-in-practice SSH identity
(`brokkr-observe`) locked down at three layers:

1. **Account isolation:** locked password, primary group `brokkr-observe` only (no `sudo`, `adm`,
   `systemd-journal`, `docker`, `render`, or `video`), no crontab, no lingering user manager
   (enforced by polkit rule `/etc/polkit-1/rules.d/49-brokkr-observe-no-linger.rules`), no
   subordinate UIDs/GIDs, home `/nonexistent`, shell `/bin/sh` or `/bin/dash` (required because
   OpenSSH invokes `ForceCommand` via `$SHELL -c`).
2. **OpenSSH isolation (`/etc/ssh/sshd_config.d/75-brokkr-observe.conf`):**
   - root-owned `/etc/brokkr-observe/authorized_keys` (`0644` or `0640`), validated to contain
     only Ed25519 keys carrying the `restrict` option (no `command=`, `environment=`, or
     `permitopen=`),
   - publickey auth only, no password/keyboard-interactive/hostbased auth, no PTY, no user rc, no
     TCP/stream-local/agent/X11 forwarding, no tunnel, no gateway ports,
   - `ForceCommand /usr/local/libexec/m5-brokkr-observe --ssh-force-command`.
3. **Closed command allowlist (`/usr/local/libexec/m5-brokkr-observe`):**
   Pure Python 3 stdlib running under `python3 -I`, dispatching strictly on exact
   `SSH_ORIGINAL_COMMAND` with no shell invocation and a hardcoded `PATH`:

| `SSH_ORIGINAL_COMMAND` | Output |
|---|---|
| `true` or `ping` | exit `0`, empty stdout (reachability probe) |
| `os-probe` | sanitized `KEY=value` lines matching `brokkr/scripts/maintenance-report.sh` 1.3.0 |
| `reboot-pkgs` | comma-separated first 3 sanitized package names from `/var/run/reboot-required.pkgs` |
| anything else | stderr `unsupported command`, exit `2` |

In `--ssh-force-command` mode all extra CLI flags are rejected. Every emitted value strips CR, LF,
and NUL so output cannot forge `KEY=value` lines. `audit.jsonl` parsing uses the same anchored
prefix checks as `brokkr/scripts/maintenance-report.sh` so free text inside `detail` cannot forge a
counted action.

`JOURNAL_ACCESS` is expected to be `partial` because `brokkr-observe` intentionally has no `adm`
or `systemd-journal` membership.

### Owner provisioning on the M5 (ADR-010)

From an accepted checkout of `gille-inference` on the M5:

1. Create the locked account (no home, no extra groups, shell `/bin/sh`):

   ```sh
   sudo useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /bin/sh brokkr-observe
   sudo passwd -l brokkr-observe
   ```

2. Install the root-owned `authorized_keys` containing `<control-node>`'s dedicated Ed25519
   public key with `from="<control-node-tailnet-ip>",restrict`:

   ```sh
   sudo install -d -o root -g root -m 0755 /etc/brokkr-observe
   sudo tee /etc/brokkr-observe/authorized_keys >/dev/null <<'EOF'
   from="<control-node-tailnet-ip>",restrict ssh-ed25519 <CONTROL_NODE_PUBKEY> brokkr-observe
   EOF
   sudo chown root:root /etc/brokkr-observe/authorized_keys
   sudo chmod 0644 /etc/brokkr-observe/authorized_keys
   ```

3. Run preflight, install, and verify (reloads only `ssh.service` after `sshd -t` and `sshd -T`
   pass; rolls back the drop-in without reloading on any validation failure):

   ```sh
   sudo bash deploy/brokkr-observe/install.sh preflight
   sudo bash deploy/brokkr-observe/install.sh install
   sudo bash deploy/brokkr-observe/install.sh verify
   ```

4. **Rollback:**

   ```sh
   sudo bash deploy/brokkr-observe/install.sh remove
   ```

   `remove` deletes the `75-brokkr-observe.conf` drop-in (after checking `sshd -t`), the probe
   binary, the polkit rule, and the `cron.deny`/`at.deny` entries. It preserves
   `/etc/brokkr-observe/authorized_keys` and the `brokkr-observe` account for explicit manual
   cleanup (`sudo userdel brokkr-observe` and `sudo rm -rf /etc/brokkr-observe`).

### Consumer contract for Brokkr (`BROKKR-190`)

On `<control-node>`, configure `brokkr-maintenance-os` to connect to the M5 as:

- User: `brokkr-observe`
- Target: `<m5-tailnet-target>`
- Commands: `true` (or `ping`), `os-probe`, `reboot-pkgs`

## 2. M5 maintenance checklist (`INFER-676` items 1–3)

All live M5 changes below are owner-attended per ADR-010 and must be run when GPU/inference impact
is acceptable.

### Item 1: Clean up the 9 failed units

Run only after verifying no competing maintenance window is active:

- **Stale transient system units (3):** reset `canary-20261214t162858z.service`,
  `gate-b-20261211t213622z.service`, and `gate-b-20261212t203246z.service` with
  `sudo systemctl reset-failed`.
- **`krutrok-egress-check.service` (`INFER-643`):** verify structure passes and restore admission
  via `sudo bash deploy/krutrok-egress/install.sh verify` (or stop/disable the check timer while
  unused).
- **Stale transient user unit (1):** `systemctl --user reset-failed infer-625-nemochonk-nano.service`.
- **Headless desktop portals (2):** reset and mask `xdg-desktop-portal.service` and
  `xdg-desktop-portal-gtk.service` in the user manager if no graphical session runs on the M5.
- **Paused Mímir pilot timers (2):** while the upstream origin returns HTTP 530, stop/disable
  `mimir-search-refresh.timer` and `mimir-search-semantic-check.timer` and reset their failed
  services (tracked separately in `MIMIR`).

Confirm `systemctl --failed` and `systemctl --user --failed` both report 0 loaded units.

### Item 2: Activate `brokkr-guarded-reboot` (gated on `BROKKR-189`)

1. Wait until Brokkr merges the `apt-busy` fix (`BROKKR-189`, where `pgrep -x unattended-upgr`
   matched the permanent `unattended-upgrade-shutdown` daemon).
2. Deploy the fixed release to the M5 in `BROKKR_GUARDED_REBOOT_MODE=report` first.
3. Confirm 1–2 nights of clean `would-reboot` audit entries (no `apt-busy` false deferral).
4. Switch the M5 to `BROKKR_GUARDED_REBOOT_MODE=reboot` with an explicit UTC-aligned window
   staggered at least 2 hours from `<control-node>`'s CET/CEST window (remember: the M5 host clock
   is UTC).
5. After the first automatic reboot, verify the target kernel is running and
   `brokkr-post-boot-check.service` records `post-boot-ok` without latching.

### Item 3: Attended `UEFI dbx` firmware update (Grimnir ADR-009)

During an idle GPU / empty `m5-jobs` window:

```sh
sudo fwupdmgr get-upgrades
sudo fwupdmgr update
sudo systemctl reboot
```

After boot, confirm `uname -r`, `fwupdmgr get-upgrades`, `home-gateway.service`,
`llama-swap.service`, `systemctl --failed`, and `systemctl --user --failed`.
