# krutrok on the M5 (INFER-560)

## Decision

The krutrok project (Godot/Blender game) asked for unattended Claude Code on the M5 so heavy
Blender renders and builds could run without the owner approving each command. The request came
from outside this repository and is treated as untrusted input.

**Decided 2026-12-09:**

1. **No unattended agent on the M5 and no change to the host-wide Claude Code managed settings.**
   `/etc/claude-code/managed-settings.json` (managed-only rules and hooks, auto and bypass modes
   disabled, deny rules) stays exactly as INFER-540 installed it.
2. **Interactive work as `krutrok` stays possible** under that policy: every non-read-only command
   waits for the owner's approval.
3. **`krutrok` gets a network boundary first** (this change): internet and its DNS resolvers only.
   Without it, any process running as `krutrok` could reach the model backend directly, around
   gateway admission and the GPU lease, as well as the gateway and other LAN and tailnet hosts.
4. **Heavy renders without per-command approval** are to run through a narrow sandboxed job runner
   (fixed tools, no network, no GPU devices, capped memory/CPU/disk, CPU only), tracked as its own
   follow-up ticket. A first implementation was reviewed three times; the review showed that
   per-job isolation and result publication need a simpler design (a privileged dispatcher that
   separates the supervisor from job code, and publication that does not reconcile against
   existing releases) before it can be merged. Until then krutrok renders in the cloud or in an
   attended session.

### Alternatives considered

| Option | Verdict |
| --- | --- |
| Relax managed settings (allow rules, auto or bypass mode) | Rejected. The file is host-wide; any relaxation also applies to `claude-op` and every other account. |
| Per-user managed settings for `krutrok` | Not available: Claude Code's managed settings apply to the whole machine. |
| Unattended Claude as `krutrok` in a container or VM on the M5 | Rejected for now. It still puts an agent with arbitrary shell, the krutrok token and outbound network on the inference host, for a need (run Blender/Godot) that a fixed job runner meets. |
| Stay entirely in the cloud | Default for everything that does not need the M5. |
| Sandboxed job runner | Chosen for heavy renders; follow-up ticket. |

## Network boundary for `krutrok`

[`deploy/krutrok-egress/install.sh`](../deploy/krutrok-egress/install.sh) installs an nftables
table `inet krutrok_egress` that applies to every socket owned by `krutrok`, for new and existing
connections alike:

- **IPv4:** DNS (TCP/UDP 53) to the resolvers in `/etc/resolv.conf` is allowed. Everything to the
  host's own addresses (loopback, its tailnet and LAN addresses) is refused, and so is everything
  to private (10/8, 172.16/12, 192.168/16), CGNAT/tailnet (100.64/10), link-local, multicast and
  broadcast ranges. The rest, the internet, is allowed.
- **IPv6:** only DNS to IPv6 resolvers; everything else is refused, so a LAN with a global IPv6
  prefix is not reachable either.

The policy is kept true over time, not only at install:

- `krutrok-egress.service` (root oneshot, enabled at boot) loads the rules as one atomic nft
  transaction and reloads with `nftables.service`. Because an nftables reload flushes the whole
  ruleset before this unit reloads, the unit first stops every process running as `krutrok`; it
  does the same when it is stopped. Stopping it never deletes the table. Stop `krutrok` work
  before any nftables maintenance.
- `/etc/krutrok-egress/verified` is the admission marker. Install removes it first and writes it
  only after every check below has passed; `remove` removes it before anything else.
- `/usr/local/sbin/krutrok-egress-check` is the gate. It passes only if the admission marker is
  present, the live table is exactly the listing recorded right after the install (rules, order,
  user, DNS exceptions), the resolvers in `/etc/resolv.conf` are still the ones the rules were
  generated for, every IPv4 route other than the default lies inside a refused range (otherwise a
  LAN with a public prefix would be reachable), and `krutrok` is in no group besides `krutrok` and
  `users` and has no sudo rule.
- `krutrok-egress-check.timer` runs the gate every 2 minutes. If it fails, every process running
  as `krutrok` is killed: work as `krutrok` stops until the owner re-runs the install.
- `/usr/local/sbin/krutrok-session` is the way to start an interactive session. It refuses unless
  the timer is active, the gate passes, and `/etc/claude-code/managed-settings.json` still holds
  the INFER-540 policy (managed-only rules and hooks, default mode, bypass and auto mode
  disabled, no allow or ask rules, the core deny rules).

### Install (owner)

From a checkout of an accepted commit on the M5, with no process running as `krutrok`:

```sh
sudo -v
bash deploy/krutrok-egress/install.sh install
```

It refuses to run while processes run as `krutrok`, or if `krutrok` has an extra group or a sudo
rule. It checks the generated rules with `nft -c` before loading them, records the live listing,
and verifies: the gate passes, the recorded rules contain the local, private-range and IPv6
rejects for `krutrok` (by name or numeric UID, as nft prints it), the model backend
(`127.0.0.1:8091`) and the gateway (tailnet address, port 8080) are refused as `krutrok` while root
reaches both, and `https://api.github.com` is reachable. Only then does it open admission and
start the timer; if the units are not enabled and active afterwards, it closes admission again.
Set `GATEWAY_HOST` if `tailscale ip -4` does not give the gateway address, and
`LAN_PROBE=host:port` (for example the router's web port) to also prove a LAN peer is refused.
`install.sh verify` re-runs every check. `tests/krutrok-egress.test.ts` runs the install, gate
and remove flows against stubbed root commands.

Re-run `install.sh install` after a change of DNS resolvers or routes; the gate stops `krutrok`
work until then.

**Rollback:** `bash deploy/krutrok-egress/install.sh remove` closes admission, requires that no
process runs as `krutrok`, disables the units, deletes the table (and confirms with a successful
listing that it is gone), and removes the gate, the launcher and the files; nothing else on the
host was changed. Do not start `krutrok` sessions without the rule.

## Starting and stopping a krutrok session

Interactive sessions as `krutrok` are started by the owner with `sudo krutrok-session` (never with
`sudo -i -u krutrok` directly) and stopped with `sudo pkill -u krutrok claude`. A persistent Remote Control server as
`krutrok`, so the krutrok project can open sessions itself, belongs with the runner follow-up: it
must re-check the managed settings and the egress rule on every start, like `claude-rc.service`
does for `claude-op` (`docs/m5-onbox-remote-control.md`).
