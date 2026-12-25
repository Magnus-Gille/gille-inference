# Brokkr Observation Contract on the M5 (`INFER-676`)

This runbook defines the ADR-010-compliant least-privilege observation path for Brokkr OS,
journal, guarded-reboot, and firmware reporting on the M5 (`INFER-676`, closing the M5 side of
`BROKKR-135`). Live host maintenance state and schedules live in `INFER-676` and the private
operations repository (`grimnir-ops`), never in this public repository.

## Threat model and design

Brokkr's scheduled OS report runs on `<control-node>` and needs daily read-only status from the M5
(pending updates, `reboot-required` / kernel drift, journal retention, guarded-reboot audit
projection, and `fwupd` pending firmware). Granting `<control-node>` shell access as `magnus` or
adding a remote account to `sudo`, `adm`, or `systemd-journal` would violate least privilege and
expose owner content and host administration.

Instead, `deploy/brokkr-observe/` provisions a locked SSH identity (`brokkr-observe`) constrained
at four layers:

1. **Tailscale SSH disabled (`RunSSH: false`):** Tailscale SSH bypasses `sshd` and therefore
   `ForceCommand`, and the account has a real shell (`/bin/sh` or `/bin/dash`), so a broad tailnet
   SSH rule would hand out an unrestricted shell. Confirm `RunSSH: false` (for example via
   `tailscale debug prefs`) before running `preflight`. Preflight, install, and verify fail closed
   if Tailscale SSH is enabled, unreadable, or if `tailscaled.service` is active without the
   `tailscale` CLI.
2. **Account isolation:** locked password, primary group `brokkr-observe` only (no `sudo`, `adm`,
   `systemd-journal`, `docker`, `render`, or `video`), no crontab, no lingering user manager
   (enforced by polkit rule `/etc/polkit-1/rules.d/49-brokkr-observe-no-linger.rules`), no
   subordinate UIDs/GIDs, home `/nonexistent`, shell `/bin/sh` or `/bin/dash`. Key-based login to a
   locked (`!`) account requires `UsePAM yes` (Ubuntu's default).
3. **OpenSSH isolation (`/etc/ssh/sshd_config.d/75-brokkr-observe.conf`):**
   - `/etc/brokkr-observe` must be `0755 root:root` or `0750 root:brokkr-observe`, and
     `/etc/brokkr-observe/authorized_keys` must be `0644 root:root` or `0640 root:brokkr-observe`,
     so `sshd` can read keys as `brokkr-observe`.
   - `authorized_keys` is validated to contain only Ed25519 keys carrying `restrict` and no
     `command=`, `environment=`, `permitopen=`, `permitlisten=`, `tunnel=`, `pty`,
     `port-forwarding`, `user-rc`, `agent-forwarding`, `x11-forwarding`, or `cert-authority`.
   - Publickey auth only, no password/keyboard-interactive/hostbased auth, no PTY, no user rc, no
     TCP/stream-local/agent/X11 forwarding, no tunnel, no gateway ports,
   - `ForceCommand /usr/local/libexec/m5-brokkr-observe --ssh-force-command`.
4. **Closed command allowlist (`/usr/local/libexec/m5-brokkr-observe`):**
   Pure Python 3 stdlib running under `python3 -I`, dispatching strictly on exact
   `SSH_ORIGINAL_COMMAND` with no shell invocation and a hardcoded `PATH`:

| `SSH_ORIGINAL_COMMAND` | Output |
|---|---|
| `true` or `ping` | exit `0`, empty stdout (reachability probe) |
| `os-probe` | sanitized `KEY=value` lines matching `brokkr/scripts/maintenance-report.sh` 1.3.0 |
| `reboot-pkgs` | comma-separated first 3 sanitized package names from `/var/run/reboot-required.pkgs` |
| anything else | stderr `unsupported command`, exit `2` |

In `--ssh-force-command` mode all extra CLI flags are rejected. Every emitted value strips C0/C1
control characters and Unicode line breaks so output cannot forge `KEY=value` lines. `audit.jsonl`
is opened with `O_NOFOLLOW`, bounded to the tail, and parsed with the same anchored prefix checks
as `brokkr/scripts/maintenance-report.sh` so free text inside `detail` cannot forge a counted
action. Firmware JSON parsing requires a `"Devices"` list and rejects `"Error"` responses, falling
back to text (and failing loud as `update-available` if unrecognized).

`JOURNAL_ACCESS` is expected to be `partial` because `brokkr-observe` intentionally has no `adm`
or `systemd-journal` membership.

## Owner provisioning on the M5 (ADR-010)

Run from a checkout of the exact reviewed release SHA on the M5 (record that SHA in the ticket):

1. Confirm Tailscale SSH is disabled (`tailscale debug prefs` reports `"RunSSH": false`), then
   create the locked account (no home, no extra groups, shell `/bin/sh`):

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
   pass; on validation failure, restores the previous `75-brokkr-observe.conf` drop-in and does
   not reload `ssh.service`, leaving the probe binary, polkit rule, and deny entries in place):

   ```sh
   sudo bash deploy/brokkr-observe/install.sh preflight
   sudo bash deploy/brokkr-observe/install.sh install
   sudo bash deploy/brokkr-observe/install.sh verify
   ```

   `M5_BROKKR_OBSERVE_PREFIX` is strictly for hermetic unit tests and requires
   `M5_BROKKR_OBSERVE_SKIP_ROOT_CHECK=1`.

4. **Rollback:**

   ```sh
   sudo bash deploy/brokkr-observe/install.sh remove
   ```

   `remove` deletes the `75-brokkr-observe.conf` drop-in (after checking `sshd -t`), the probe
   binary, the polkit rule, and the `brokkr-observe` lines from `cron.deny`/`at.deny` (preserving
   file mode/ownership). It preserves `/etc/brokkr-observe/authorized_keys` and the
   `brokkr-observe` account for explicit manual cleanup (`sudo userdel brokkr-observe` and
   `sudo rm -rf /etc/brokkr-observe`).

## Consumer contract for Brokkr (`BROKKR-190`)

On `<control-node>`, configure `brokkr-maintenance-os` to connect to the M5 as:

- User: `brokkr-observe`
- Target: `<m5-tailnet-target>`
- Commands: `true` (or `ping`), `os-probe`, `reboot-pkgs`
