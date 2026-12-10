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
  broadcast ranges. Of the rest, only packets that the kernel sends out through the device of a
  default route recorded at install, to that route's gateway (`oifname` plus `rt ip nexthop`),
  are accepted; everything else is refused. A directly connected, point-to-point or VPN network
  is therefore refused at the packet level whatever its prefix, including one that appears while
  a session runs. A more specific route through the same gateway and device changes nothing: the
  router receives exactly the packets it would receive through the default route, and what it
  forwards is the internet path the boundary allows. If the default route changes, `krutrok`
  loses the internet until the owner re-runs the install (fail closed).
- **IPv6:** only DNS to IPv6 resolvers; everything else is refused, so a LAN with a global IPv6
  prefix is not reachable either.

The policy is kept true over time, not only at install:

- `krutrok-egress.service` (root oneshot, enabled at boot) loads the rules, written with the
  numeric UID so the host-wide `nftables.conf` loads even if the name cannot be resolved, as one
  atomic nft transaction, early in boot (before `network-pre.target`, cron, at and SSH). Where `/etc/nftables.conf` exists, install adds one line,
  `include "/etc/krutrok-egress/egress.nft"`, after checking that the result parses, so an
  nftables reload replaces this table inside the same transaction as its `flush ruleset`: there
  is no moment without the rule. Stopping or restarting `nftables.service` (whose stop flushes the
  ruleset) stops this unit first, and stopping it kills every process running as `krutrok`.
  Stopping it never deletes the table. A stop closes admission (re-run the install afterwards),
  except at system shutdown, where admission survives the reboot and the launcher re-checks
  everything before the next session.
- Unix-socket proxies are part of the boundary too: `tailscaled`'s LocalAPI socket lets any local
  user have the root daemon open TCP connections (`tailscale nc`), outside the UID rules and the
  scope filter. Install therefore denies `krutrok` the directory `/run/tailscale` with an ACL
  (`setfacl -m u:krutrok:---`, re-applied by a `tailscaled.service` drop-in as `ExecStartPre`, before the socket exists; a failure there never stops tailscaled, the gate closes `krutrok` admission instead), and
  the gate fails if that ACL entry is missing. Docker's socket is already closed by the
  group check. Install also puts `krutrok` in `/etc/cron.deny` (and `/etc/at.deny` where `at` is
  installed, or refuses if an allow file lists it), installs a polkit rule so `krutrok` cannot
  enable linger for itself, and the watchdog removes any crontab and linger when it closes
  admission.
- Install and the launcher require `dev.tty.legacy_tiocsti=0`, so a session cannot inject
  keystrokes into the owner's terminal, which it shares.
- `krutrok` must have no crontab, no lingering user manager and no subordinate UIDs or GIDs in
  `/etc/subuid` or `/etc/subgid` (otherwise a user namespace could open sockets under UIDs the
  rules do not match). Remove them with `sudo usermod --del-subuids <range> --del-subgids <range>
  krutrok` (the ranges are in those files).
- `/etc/krutrok-egress/verified` is the admission marker. Install removes it first and writes it
  last, after the policy, the units and the timer are all verified; `remove` removes it first.
- `/etc/krutrok-egress/lock` (root only, `0600`, so no other account can hold it) serialises
  sessions with maintenance. The launcher holds it shared for the whole session without passing
  it to the session; install, verify and remove (run as root) take it exclusively and refuse
  while a session is starting or running.
- `/usr/local/sbin/krutrok-egress-check` is the gate. It passes only if the admission marker is
  present, `krutrok` still has the UID the rules were verified for, the live table is exactly the
  listing recorded right after the install (rules, order, user, DNS exceptions), the resolvers
  and default gateways are still the ones the rules were generated for, the `nftables.conf`
  include is the last statement of that file, every IPv4 route other than the default lies inside a refused range, and
  `krutrok` is in no group besides `krutrok` and `users` and has no sudo rule, crontab or linger.
- `krutrok-egress-check.timer` runs `/usr/local/sbin/krutrok-egress-watchdog` every 2 minutes.
  If the gate fails, it closes admission (removes the marker), stops every session scope in
  `krutrok.slice` and kills every process of the verified UID while that UID still belongs to
  `krutrok`: work as `krutrok` stops until the
  owner re-runs the install, even if the condition goes away by itself. While the gate passes it
  kills any `krutrok` process whose cgroup is not exactly a launcher session scope, so cron, SSH or anything else that did not
  come through the launcher does not keep running. It skips a tick while install, verify or
  remove holds the lock exclusively; install also stops the timer for its duration and starts it
  again if it fails.
- `/usr/local/sbin/krutrok-session` is the way to start an interactive session. It refuses unless
  the rule service and the timer are active, the gate passes, there are no
  `/etc/claude-code/managed-settings.d` drop-ins, and `/etc/claude-code/managed-settings.json`
  still holds the full INFER-540 policy exactly as `deploy/claude-op/harden.sh` requires
  (managed-only rules and hooks, default mode, bypass and auto mode disabled, no allow or ask
  rules, all 17 deny rules; a test keeps the two lists equal), with the file and its parent
  directories owned by root, not group- or world-writable, and the file readable by `krutrok`.
  It then runs Claude in a transient scope `krutrok.slice/krutrok-session-<pid>.scope` that
  requires and is bound to `krutrok-egress.service` and the watchdog timer: the scope cannot start
  unless both are active, and stopping either (also when `nftables.service` stops) stops the whole
  scope, before the ruleset is flushed. The scope also carries a cgroup BPF address filter
  (`IPAddressDeny=` loopback, link-local, multicast, private and CGNAT ranges and all IPv6;
  `IPAddressAllow=` the resolvers, which must be the systemd-resolved stub, `127.0.0.53` or
  `127.0.0.54`; install refuses any other resolver) that does not depend on nftables, so even a ruleset flushed
  behind systemd's back leaves the backend, the gateway and the LAN unreachable from a session.
  Claude starts through `setpriv --reset-env` (no PAM session that could move it out of the scope,
  no login shell, a fresh environment) in `krutrok`'s home, never in the caller's directory. When
  Claude exits, or the terminal closes, the launcher stops the scope, so background work it
  started ends too; if the launcher is killed outright, the watchdog stops any session scope whose
  launcher (the pid in the scope's name) is gone. Install
  proves both properties on the host: a probe that demonstrably runs inside a filtered scope is
  refused the backend as root (an EPERM or a dropped connection that times out) while the same
  probe in an unfiltered scope connects, and a process
  started the launcher's way stays in its scope.

Remaining risk, accepted: only root can flush the ruleset outside systemd. If that happens, the
nft rules are gone until the next watchdog tick (at most about 2 minutes), which then closes
admission and stops all `krutrok` work. In that window a session keeps its scope filter, which
refuses the backend (bound to `127.0.0.1`), the gateway (tailnet address) and private ranges, but
cannot restrict ports, so services listening on all addresses are reachable through the resolver
stub address. Every process of `krutrok`, however it was started (for example over SSH, if the
account had a key), is subject to the nft rules; the watchdog kills processes outside a session
scope at its next tick, so launcher-only admission is enforced by that periodic cleanup, not
before such a process starts. If the UID of `krutrok` is reassigned, the watchdog stops only the session scopes,
never another account's processes. The router's own public address and any port forwards it
hairpins count as internet to the rules.

What the boundary is, and what it is not: the security boundary is the `krutrok` UID itself (no
extra group, no sudo, no crontab or linger) plus the kernel rules above, which hold whatever runs
as `krutrok`. The managed settings and per-command approval govern what the Claude client asks
before it acts; they are not a boundary against the account, because `krutrok` owns its home
(including the Claude binary) and any approved command runs with the account's full rights. That
is why the network boundary, not the client policy, is what makes `krutrok` safe next to the
gateway and the model backend.

### Install (owner)

From a checkout of an accepted commit on the M5, with no process running as `krutrok`:

```sh
sudo bash deploy/krutrok-egress/install.sh preflight
sudo bash deploy/krutrok-egress/install.sh install
```

`preflight` checks the account, scheduler allow files and active deny-file destinations, Tailscale
ACL tooling, and host routes. It validates the generated rules alone and in the prospective host
nftables configuration. It reads the live inputs and leaves the current policy
and admission marker in place. `install` runs these checks before its first write and repeats
them under the launcher lock. The installer applies the LocalAPI ACL before it writes firewall or
scheduler files. The admission marker opens after the live checks pass.

It refuses to run while processes run as `krutrok`, or if `krutrok` has an extra group, a sudo
rule, a crontab or linger. It checks the generated rules with `nft -c` before loading them, records the live listing,
and verifies: the gate passes, the recorded rules contain the local, private-range and IPv6
rejects, the gateway-only accept and the final reject for `krutrok` (in the form nft lists
them: numeric UID, implied ICMP types), the model backend
(`127.0.0.1:8091`) and the gateway (tailnet address, port 8080) are refused as `krutrok` while root
reaches both, and `https://api.github.com` is reachable. Only then does it start the timer, check
that the units are enabled and active, and open admission.
Set `GATEWAY_HOST` if `tailscale ip -4` does not give the gateway address, and
`LAN_PROBE=host:port` (for example the router's web port) to also prove a LAN peer is refused.
`install.sh verify` closes admission, re-runs every check and opens admission again only if all
pass; after a failure, re-run the install. `tests/krutrok-egress.test.ts` runs the install, gate
and remove flows against stubbed root commands.

Re-run `install.sh install` after a change of DNS resolvers, default gateway or routes; the gate
stops `krutrok` work until then.

`remove` takes out `krutrok`'s lines from `cron.deny` and `at.deny`, the polkit rule, the
`tailscaled` drop-in and the ACL, whether or not they predated the install. The first watchdog
tick after boot runs after `network-online.target` and at least 2 minutes after boot, so a slow
DHCP does not close admission.

**Rollback:** `sudo bash deploy/krutrok-egress/install.sh remove` takes the lock, closes admission,
requires that no process runs as `krutrok`, stops and disables the units (and stops if any is
still active), removes the include line from `/etc/nftables.conf`, deletes the table (and confirms
with a successful listing that it is gone), and removes the gate, the launcher and the files;
nothing else on the host was changed. Do not start `krutrok` sessions without the rule.

## Starting and stopping a krutrok session

Interactive sessions as `krutrok` are started by the owner with `sudo krutrok-session` (never with
`sudo -i -u krutrok` directly). Ending Claude ends the session and everything it started. To stop
sessions from outside: `sudo systemctl stop 'krutrok-session-*.scope'`, and
`sudo pkill -KILL -u krutrok` for anything left. A persistent Remote Control server as
`krutrok`, so the krutrok project can open sessions itself, belongs with the runner follow-up: it
must re-check the managed settings and the egress rule on every start, like `claude-rc.service`
does for `claude-op` (`docs/m5-onbox-remote-control.md`).
