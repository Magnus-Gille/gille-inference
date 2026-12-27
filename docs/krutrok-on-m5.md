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
4. **Heavy renders without per-command approval** run through a sandboxed job runner (INFER-562,
   see [Render runner](#render-runner-infer-562) below). The first implementation failed review
   (supervisor and job code shared a UID and cgroup); the runner here separates them with a root
   dispatcher that never runs job code. Step 1 is CPU only; submission from the krutrok project's
   cloud sessions is a reviewed gateway lane (step 2); GPU jobs (step 3, INFER-633, owner
   decision 2026-12-18: owner-opened "art session windows", see [GPU rendering](#gpu-rendering-infer-633))
   stay off until the owner's test window has passed the residue test.

### Alternatives considered

| Option | Verdict |
| --- | --- |
| Relax managed settings (allow rules, auto or bypass mode) | Rejected. The file is host-wide; any relaxation also applies to `claude-op` and every other account. |
| Per-user managed settings for `krutrok` | Not available: Claude Code's managed settings apply to the whole machine. |
| Unattended Claude as `krutrok` in a container or VM on the M5 | Rejected for now. It still puts an agent with arbitrary shell, the krutrok token and outbound network on the inference host, for a need (run Blender/Godot) that a fixed job runner meets. |
| Stay entirely in the cloud | Default for everything that does not need the M5. |
| Sandboxed job runner | Chosen for heavy renders (INFER-562). |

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
  enable linger for itself, adds `DenyUsers krutrok` as an sshd drop-in (checked in the configuration
  sshd really uses; Tailscale SSH, if it were turned on, does not read it), and the watchdog removes any crontab and linger when it closes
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
  `krutrok` is in no group besides `krutrok` and `users` and has no sudo rule, crontab or linger, and the sshd drop-in that denies it is present.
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
stub address. Every process of `krutrok`, however it was started (for example with `sudo -u
krutrok`), is subject to the nft rules; the watchdog kills processes outside a session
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
sudo bash deploy/krutrok-egress/install.sh install
```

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

`remove` takes out `krutrok`'s lines from `cron.deny` and `at.deny`, the sshd drop-in, the polkit rule, the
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

## Render runner (INFER-562)

Krutrök's requirements (TMRTS-17): any commit or branch plus an unpushed patch per job; free
arguments to Godot 4.7.2, Python 3.13 with `bpy` 5.3.1, numpy, scipy and Pillow, ffmpeg and the
repo's own scripts; several steps in one work tree; pick-up within seconds; status, log, exit code
and cancel; results fetched directly; warm caches. Krutrök's project code (GDScript, `bpy`
scripts) is arbitrary code, so the tool allowlist is a convenience and **the sandbox is the
boundary**. Code: `deploy/krutrok-render/`; tests: `tests/krutrok-render.test.ts`.

**Who runs what**

| Piece | Runs as | Can |
| --- | --- | --- |
| `krutrok-render-dispatch.path` + `.service` | root | Starts within a second of a spec in `/var/lib/krutrok-render/incoming`. Copies spec and patch without following links, validates the spec, starts every piece of work as a transient unit, writes status, log and the result tar. Never runs job code and never parses job output. |
| Mirror units | `krutrok-mirror` | Fetch the krutrok repo into a bare mirror and stream `git archive` of one commit. Internet over IPv4 only: the cgroup filter denies loopback (with no exception: it resolves names through public resolvers, `MIRROR_DNS`, default 1.1.1.1 and 9.9.9.9, from its own `resolv.conf`), private, CGNAT/tailnet, link-local, multicast and all IPv6. The route guard accepts denied ranges, defaults and plain DHCP host routes through the same IPv4 gateway and interface as a main-table default. `/run` and `/var` are private, and only IPv4 sockets are allowed. Optional read-only deploy key in `/etc/krutrok-render/mirror/`. |
| Job units | `krutrok-job` | Unpack, apply the patch (`git apply`), run each step (`step.py` execs the validated argv, never through a shell or systemd's parsing), package `out/`. No network (`PrivateNetwork`, `IPAddressDeny=any`, only `AF_UNIX` sockets in a private `/run` and `/tmp`), no devices (no GPU; its own 1 GiB `/dev/shm` and 2 GiB `/tmp`, both in RAM and counted in its memory limit), no home directories, `/var` and `/srv` (models), configuration such as `/etc/ssh`, `/etc/systemd` and `/etc/gille-inference` hidden, read-only system, only its own cache directory writable; no capabilities, `NoNewPrivileges`, `@system-service` syscalls; memory, swap, tasks and file size capped; lowest CPU and IO priority; first in line for the OOM killer. |
| `krutrok-render` group | (no members in step 1) | Submit jobs and read status, log and results. The gateway lane (step 2) is its only intended member. |

Every job goes through the M5 job queue (`m5-jobd`, INFER-604, `docs/m5-jobs.md`): before its
first unit the dispatcher asks for a slot with the `krrender` lease (`MEMORY_MAX` rounded up to
whole GiB, plus 4 GiB for the mirror unit next to it; 8 GiB with the M5's `MEMORY_MAX=4G`), holds
it across all of the job's units and gives it back when the job ends. m5-jobd binds the lease to
the dispatcher's run and frees it itself when that run ends and the slice is empty. So a render
never starts next to another queued heavy job (one slot), starts only when the queue's memory rule
lets it (`MemAvailable` minus the gateway's start leases minus a 20 GiB floor covers the lease),
and the gateway counts it while it runs. Every unit runs in `m5jobs-krrender.slice` below
`m5jobs.slice` (the queue's 40 GiB ceiling; CPU and IO weight 10, memory capped at the lease;
deliberately not under `krutrok.slice`, which the egress watchdog stops), where the observer
accepts `krutrok-render-*.service` while the ledger shows the granted lease. A job waits at most
`LEASE_WAIT` (6 h) for a slot and its status says why (`waiting`, `in the M5 job queue
(no_free_slot)`); a job the queue refuses is rejected. The disk must keep a 30 GiB reserve first.
A running job is stopped when free disk or the last-resort memory floor (16 GiB `MemAvailable`;
kept because the gateway accounts for job memory only with `HOMESERVER_HOST_MEMORY_JOB_ENFORCE=on`)
is crossed, its time limit passes, or it is cancelled (stopped units get
5 s, then SIGKILL). The installer's self-test has no lease and runs in its own `krselftest.slice`.
Install and verify refuse to run unless the queue is installed, `m5-jobd` answers and its policy
grants `krrender` to `krutrok-render-dispatch.service` with enough memory. The dispatcher stops leftover units and marks
interrupted jobs failed when it starts, at boot and after a failed run; its exit stops every unit
of the slice. Caches are dropped oldest first beyond 8 keys or 20 GiB together.

**Job spec** (`job.json`; unknown keys refused; see `deploy/krutrok-render/job.py`):

```json
{
  "commit": "main",
  "cache": "art",
  "persist": [".godot"],
  "timeout_s": 1800,
  "steps": [
    {"argv": ["python3", "proof_blender/anim_build.py"]},
    {"argv": ["godot", "--headless", "--path", ".", "--import"]},
    {"argv": ["xvfb-run", "-a", "godot", "--path", ".", "--resolution", "1280x800",
              "res://game/play/battle.tscn", "--", "--record=/run/krutrok/work/out/frames"],
     "timeout_s": 600},
    {"argv": ["ffmpeg", "-i", "/run/krutrok/work/out/frames/%04d.png",
              "/run/krutrok/work/out/battle.mp4"]}
  ]
}
```

Steps start in `/run/krutrok/work/src` (the commit plus the patch) with `HOME=/run/krutrok/home`
(per cache key, kept between jobs; Godot's export templates are linked there) and
`KRUTROK_OUT=/run/krutrok/work/out`; `out/` is returned as `result.tar`, also after a failed
step. Paths in `persist` are moved back into the cache after the job and restored before the next
job with the same cache key. Tools: `godot`, `python3` (with `bpy`), `ffmpeg`, `xvfb-run`
(Godot rendering on CPU through lavapipe), `bash`, `sh`, `git`.

**Client** (root, or a member of `krutrok-render`): `krutrok-render submit job.json [patch]`
prints the job id; then `status ID`, `log ID`, `cancel ID`, `result ID`.

### Install (owner)

Every step is a host change under INFER-562. On the M5, one line at a time, with `sudo -v` first:

1. `sudo apt install xvfb xauth ffmpeg mesa-vulkan-drivers git unzip curl`
2. `sudo bash deploy/krutrok-render/install.sh toolchain` downloads Godot 4.7.2 and its export
   templates, CPython 3.13 and the Python packages from the pinned URLs into
   `/opt/krutrok-render`, and aborts on any digest mismatch (`toolchain.lock`,
   `requirements.lock`).
3. `sudo KRUTROK_REPO_URL=git@github.com:OWNER/REPO.git bash deploy/krutrok-render/install.sh install`
   creates the accounts, the mirror and the units. For a private repo it stops at the self-test
   (`NET origin cannot be reached`): add a read-only deploy key to the krutrok repo, install its
   private half as `/etc/krutrok-render/mirror/deploy_key` (root:krutrok-mirror, 0640) and run the
   same command again.
4. Install (also a reinstall) and verify first close admission and wait for a running job, run
   the checks, and only then write the admission marker `/etc/krutrok-render/verified` and enable
   the path unit; without the marker the dispatcher runs nothing. The self-test runs a probe in
   the exact job sandbox (no IP, netlink or packet sockets; no GPU devices; no home directories; no visible sockets; the mirror, spool, queue and
   deploy key unreadable; the system read-only; Godot, `bpy`, ffmpeg and Xvfb start) and a probe
   in the mirror sandbox (the gateway, backend and SSH ports on loopback and on every host address
   and the LAN router refuse it, tested only where the host itself can connect, and at least one
   must; the repo is reachable). Every mirror run re-checks that no IPv4 route leaves the denied
   ranges. Any `LEAK`, `TOOL` or `NET` line fails it.
5. `sudo bash deploy/krutrok-render/install.sh verify` re-runs the checks at any time.

**Upgrade into the job queue (INFER-604 PR 3b).** Releases before it ran jobs in `krrender.slice`,
outside the queue. Prerequisite: m5-jobs installed **from the same release** and verified
(docs/m5-jobs.md); the installer refuses an older running `m5-jobd` (it lacks the
`lease-holder-kept` fix, without which a lease rolled back at the start fence stalls the queue).
Do not run this release's `verify` before `install`: it refuses an installation that predates the
queue and leaves admission closed. From a
plain checkout of the accepted commit, `sudo bash deploy/krutrok-render/install.sh install` (the
mirror and its URL are kept; `MEMORY_MAX` is kept from the installed `render.conf` unless set in
the environment). It closes admission, waits for a running job, removes `krrender.slice`, writes
`m5jobs-krrender.slice` and `krselftest.slice`, runs the self-test and opens admission again. A
job that waits for a slot while admission closes gets its slot back and returns to the queue
unchanged; it runs after admission opens again. The
gateway lane needs nothing new, but `gateway-lane on` compares the installed scripts with the
checkout, so run it from the same checkout if the drop-in is ever rewritten. Check with one small
job (status passes `waiting` → `running` → `done`) and, while it runs, `m5-job queue` (a granted
`krrender` lease). Rollback: install the previous release the same way (its installer does not
know `m5jobs-krrender.slice`: stop it and delete its unit file by hand first, with admission
closed).

**Rollback:** `sudo bash deploy/krutrok-render/install.sh remove` stops and removes the units, the
state (queue, results, caches, mirror), and the accounts and group it created (never same-named
ones it did not create). A deploy key is kept, made root-only first; the toolchain in
`/opt/krutrok-render` is kept for a later install. Toolchain changes close admission and retain the prior generation until install or verify passes again. A removal that cannot confirm the runner has stopped preserves its files with admission closed.

**Accepted residual risks (step 1):** the mirror's route check skips default routes, so a VPN or
policy-routing default could carry it to public addresses outside the denied ranges (none on the
M5; private, tailnet and local addresses stay denied at packet level); the mirror has no
size limit, but it is packed after a job when git finds it due (a full disk makes jobs wait and be rejected, never production); a cancel in the last
seconds of packaging may still deliver the result. Follow-ups in INFER-564. A route added between two mirror runs is
caught at the next run; a dispatcher killed outright leaves its units unmonitored until systemd
restarts it (5 s), when it stops them. Job code can change its own later jobs' results through the
cache of the same key (same principal, no privilege gain).

**Not in step 1:** GPU (step 3, [below](#gpu-rendering-infer-633)). The owner can always submit
with `sudo krutrok-render submit`.

### Gateway lane (INFER-562 step 2)

Krutrök submits from outside the box through the gateway with its own key of scope `render`. That
scope is a closed route allow-list: `POST /v1/render/jobs`, `GET /v1/render/jobs/{id}`,
`GET .../log?offset=N`, `POST .../cancel`, `GET .../result` and `GET /healthz`; no models, MCP,
portal or admin routes (API: `src/homeserver/README.md`). Each job id carries a tag derived from
the submitting key, and a key sees only its own jobs (admin keys see all). The gateway is only a
queue writer and reader: it writes the patch and then the spec exclusively into `incoming/`, never
through an existing name, and the dispatcher validates everything again. Results are served only
when the status is done/failed and names the tar's exact size; no file is followed through a link.

How the gateway reaches the queue: `krutrok-render` never gets members in `/etc/group`. Instead
`install.sh gateway-lane on` installs the reviewed drop-in
`/etc/systemd/system/home-gateway.service.d/70-krutrok-render.conf`
(`deploy/krutrok-render/gateway-lane.conf`): `SupplementaryGroups=krutrok-render` and the queue
directory as the only extra writable path. `scripts/service-isolation.sh verify` accepts the
gateway with that drop-in only when it is byte-identical, root-owned and loaded, the effective
supplementary groups are exactly `krutrok-render`, and the writable paths are exactly the gateway
data plus the queue. Without the drop-in it refuses the group. In both cases it requires the group
to have no members in `/etc/group`, and the running gateway process to hold the group exactly
when the drop-in is there (so a pending restart after `gateway-lane on|off` fails verify).

**Enable (owner, every step a host change under INFER-562; one line at a time, `sudo -v` first):**

1. Runner installed and verified (above).
2. `sudo bash deploy/krutrok-render/install.sh gateway-lane on` (refuses unless the runner is
   verified and the installed dispatcher is this checkout's; after an upgrade, run `install` from
   the accepted commit first; daemon-reload only, no restart).
3. Add `HOMESERVER_RENDER_JOBS=on` to the gateway environment file, then deploy the accepted
   commit with `scripts/deploy-gateway.sh deploy <sha>` (production deploy rules apply). If that
   SHA is already deployed the script does not restart the gateway: use
   `DEPLOY_FORCE_RESTART=1 scripts/deploy-gateway.sh deploy <sha>`.
4. `sudo scripts/service-isolation.sh verify --service gateway`.
5. Mint Krutrök's key against the live keystore with the `gwcli` helper from deploy/README.md
   "Rollback": `gwcli keys mint --alias krutrok-render --tier guest --scope render` (at most 90 days). Hand it over out of band; never through a ticket or chat.

**Before any gateway rollback below this version:** an older gateway reads a `render` key as
guest `inference` (ordinary inference access). Run `keys revoke --scope render --confirm` and check
`keys inventory --scope render` shows no active key first, against the live keystore as in
deploy/README.md "Rollback" (the dry-run must list `krutrok-render`, or you are on the wrong
database); turning the lane off does not revoke keys. `scripts/service-isolation.sh rollback
--service gateway` refuses while the lane's drop-in is installed.

**Disable:** revoke the key (`keys revoke --scope render --confirm`; this stops traffic at once),
set `HOMESERVER_RENDER_JOBS=off`, run `sudo bash deploy/krutrok-render/install.sh gateway-lane off`,
then restart the gateway with `DEPLOY_FORCE_RESTART=1 scripts/deploy-gateway.sh deploy <deployed
sha>` (an unchanged SHA does not restart otherwise) and run
`sudo scripts/service-isolation.sh verify --service gateway`, which fails while the running
gateway still holds the group. `install.sh remove` refuses while the drop-in exists or the running
gateway holds the group, because a gateway unit that names a deleted group cannot start.

**Limits on the lane:** 120 requests per minute per key, one submission upload at a time (a
full queue is refused before the body is read; the upload must finish within 2 minutes), the
patch at most 16 MiB by default, and two result downloads at a time per key.

**Accepted residual risks (step 2):**
- Processes the gateway starts directly inherit the group, including the delegate verifier that
  runs model-written test code. Such code can read every render job's log and result, cancel any
  job and queue jobs under any key's tag, so per-key isolation does not hold against it. That code
  already runs with the gateway's own, wider rights (its data directory, including the keystore),
  and with one render key there is no other key to isolate from. Revisit before a second render
  key is minted. Code-loop jobs are started by the gateway's user manager and do not inherit it.
- A submission holds its body several times over while it is parsed and written (up to roughly
  150 MB at the default 16 MiB patch cap), and the patch is written synchronously; one at a time.
  The upload cap is twice the decoded caps (JSON escaping); a patch full of control characters
  can get 413 below its decoded cap.
- Cache keys are namespaced per submitting key (`g<tag>-<name>`, name at most 18 characters), so
  gateway jobs never share a HOME or persisted files with another key or with local CLI jobs
  (unless the owner deliberately names a `g…` cache). The dispatcher's journal lines carry only
  the job id and final state; details stay in the job's status.
- Job ids are not secret, but guessing another key's id gives nothing (the owner tag is checked
  first).
- When the kernel kills a job process (OOM or the syscall filter), its log line in the shared
  journal names the process (`comm`, at most 15 characters), which job code can choose. Not
  closable from the dispatcher; accepted.
- The whole upload is parsed as JSON before the spec's own size limit is checked (one upload at a
  time, at most twice the caps); a deeply nested spec gets an error instead of 400.

### GPU rendering (INFER-633)

**Decision (owner, 2026-12-18): art session windows.** Sharing the GPU with the resident production
models is a security no: the M5's kernel cannot cap a cgroup's GPU memory (GTT is not charged to
memcg, and `dmem` covers only the 512 MiB VRAM carve-out), a GPU hang takes the models' contexts
with it, and amdgpu has had stale-memory bugs this year (CVE-2026-46229, CVE-2026-53374). The owner
instead opens a short daytime window for an art session; inside it Krutrök's jobs may use the GPU
whenever production leaves it free, and production always wins.

**How a job gets the GPU.** The spec field `gpu` is `off` (default), `prefer` or `require`. Right
before the job's first step the dispatcher gives the steps the GPU only when all of these hold:

1. `GPU=on` in `render.conf` (installed with `GPU=on`; `GPU=probe` allows only `install.sh gpu-probe`).
2. An art session window is open: `/run/krutrok-render/gpu-window`, root-owned in a root-owned
   directory, naming this boot and carrying the window's unique random token, with at least `GPU_MIN_LEFT` (60 s) left. Only root writes it
   (`sudo krutrok-render gpu-window open MINUTES`); `/run` empties at reboot.
3. `gpu-guard.py free` finds the GPU free: nobody holds or waits for the gateway's durable GPU
   lease (`GPU_LEASE_DIR`, the gateway's `HOMESERVER_GPU_LEASE_DIR`: no `.holder`, no ticket, stale
   ones included; maintenance windows and `gpu run` take it), other DRM clients hold at most `GPU_FOREIGN_MAX_MIB`
   (256 MiB) in all (from `/proc/*/fdinfo`), and the driver's own counters (`mem_info_gtt_used` +
   `mem_info_vram_used`) are at most `GPU_IDLE_MAX_MIB` (2 GiB). Loaded models fail this.

Otherwise a `prefer` job runs on the CPU as before (its log says why) and a `require` job is
rejected. With the GPU, only the step units (not prep, patch, restore, package or clean) get
`BindPaths=/dev/dri/renderD128`, `DeviceAllow=/dev/dri/renderD128 rw` and
`SupplementaryGroups=render` on top of the unchanged sandbox: `PrivateDevices=yes` still hides every
other device, so no `card*` (display) and no `/dev/kfd` (ROCm compute, where CVE-2026-46229 was).
The job is capped at `GPU_JOB_MAX` (300 s). Steps see `KRUTROK_GPU=1`.

A GPU job's `krrender` slot in the M5 job queue reserves `GPU_JOB_MAX_MIB` (rounded up to whole
GiB, `GPU_LEASE_EXTRA_GIB`) on top of `MEMORY_MAX`: GTT is host memory that memcg does not charge,
so the queue must count it. Install and verify check that this fits the policy's `krrender` ceiling.

**Exclusion with the gateway's GPU lease is a kernel lock.** The lease directory holds
`gpu.flock` (created by install, owned like the directory, mode 644). Every GPU step's main process
starts with `gpu-gate.py`, before any job code: it takes `flock(LOCK_SH)` on that file without
waiting (through a read-only bind) and keeps it open across `exec`, so the step and all its
processes hold it until the last of them exits. A lease holder (`gpu-lease.ts`: maintenance
windows, `gpu run`, code loops), after winning the lease, takes `LOCK_EX` on the same file before
its job runs, and the kernel makes it wait until no render process is left. While a holder has it,
a new step's gate fails at once. The kernel releases a lock when its holder exits, however it dies
or stalls, so this needs no heartbeat, timeout or guard. The gate also refuses unless the guard is
alive (the guard holds `flock(LOCK_EX)` on a lock file in the job's spool for its whole life), the
window that admitted the job is still the open one, the guard has not stopped the job, and the
bound lock file is the one the gateway reported (device:inode, handed over by the guard).

Every lease holder takes the lock on its own open descriptor (the `flock` helper only locks it and
exits), so the lock lives exactly as long as the holder process. The file is
`/var/lib/krutrok-render-gpu/gpu.flock`: only the installer creates it, root-owned in a directory
whose every parent is root-owned and writable by root only, and immutable (`chattr +i`). Nobody
but root can rename, replace or remove it or its path, so a running step and a new lease holder
always lock the same inode (the guard refuses a lock file without the flag). Lease holders never
create it. The guard and a separate fence hold their own shared locks too, given up only once the
job slice is proven empty (its `cgroup.events` reads `populated 0`, or the slice is gone; an
unreadable state keeps the lock). The fence (`krutrok-gpufence-<id>`) is its own transient
unit, outside the dispatcher's cgroup: it stays until the slice is empty and the dispatcher is done
with the GPU or its service has ended (the dispatcher waits up to a minute for it before the next
unit starts in the shared slice), so a step that drops its own lock cannot let a holder in
early even if the dispatcher service and the guard die together. The gateway's `/healthz` reports `gpuLease: {flock: 3, dirId, flockId, writable}`; the
dispatcher's `free` check (each job) and the guard (at start and every 2 s) refuse the GPU unless
the running gateway confirms this contract for this very directory and lock file, so a rolled-back
or reconfigured gateway means CPU only for new jobs.

**Before rolling the gateway back to a build without the lock, or changing its lease directory**
(a host change of its own): `sudo krutrok-render gpu-window close`, then
`sudo systemctl stop krutrok-render-dispatch.path krutrok-render-dispatch.service`, and deploy
only once `systemctl list-units --all 'krutrok-gpufence-*.service'` lists nothing running:
a fence ends only after the job slice is proven empty, GPU probes included. An older gateway does
not take the lock, so a GPU step still running could overlap its first lease. Start the path unit
again afterwards.

**The GPU guard** makes production wait as little as possible and enforces the window and the
memory budget. `gpu-guard.py watch` (root, outside the sandbox) repeats the checks above with its
own reading, takes its own shared lock on `gpu.flock` and signals readiness; it releases that
lock only when no process of the job is left, so a step that drops its own lock cannot let a lease
holder in early. No GPU unit starts before that (without it the job falls back
as if the GPU were busy). Then it polls every 250 ms and kills the step units
(`systemctl kill --signal=SIGKILL`) when:

- the job's clients (processes in `m5jobs-krrender.slice`) hold more than `GPU_JOB_MAX_MIB`
  (8 GiB) of GPU memory;
- the GPU lease gets a holder or a waiter (the holder then waits on the kernel lock until the step
  is gone, about a second), the driver's counters exceed the job's own use by more than
  `GPU_FOREIGN_MAX_MIB` beyond the start in two samples in a row, or a new DRM client appears (full
  scan every 2 s): production wins;
- the window ends, or the owner closes it (`gpu-window close`; the dispatcher checks each second
  that the window that admitted the job is still the open one, so close-and-reopen also stops it);
- the lock file is replaced, or the gateway stops confirming it;
- it cannot read what it needs, or it dies (fail closed: the dispatcher stops the job, and no new
  step's gate passes).

After a stop it keeps killing the step units until the job slice is empty, and holds its share of
the lock until then. The
dispatcher starts no phase once the stop file is there, waits for a launch in progress before it
ends, and its unit stops the job slice when it ends for any reason (`ExecStopPost`). The job ends
`failed` with the reason (for example `stopped: production needs the GPU`). Reasons are
content-blind: sizes and counts, never names.

**Owner commands** (root):

```bash
sudo krutrok-render gpu-window open 45    # 1 to GPU_WINDOW_MAX_MIN (60) minutes, GPU_HOURS only
sudo krutrok-render gpu-window status     # open/closed, and whether the GPU is free now
sudo krutrok-render gpu-window close      # a running GPU job is stopped within seconds
```

`open` refuses outside `GPU_HOURS` (7-22 in `GPU_TZ`, the owner's time zone, default Europe/Stockholm, since the M5 runs on UTC; it refuses if the zone is unknown, clamps the end to it, and shows times with the zone; zones with digits such as Etc/GMT+5 are not accepted), when a window is
already open, and after `GPU_WINDOWS_PER_DAY` (3) windows that day (`$STATE/gpu-windows.log`). It
does not unload models (that would be backend traffic around the gateway): GPU jobs fall back to
the CPU until the models unload at their idle TTL, or the owner unloads them through the gateway
(`POST /admin/models/unload`). A model request during the window loads the model as usual, and the
guard stops the running GPU job.

**Rollout (each step a host change under INFER-633; coordinator write lock, owner's typed yes):**

1. `sudo GPU=probe bash deploy/krutrok-render/install.sh install` from the merge commit's plain
   checkout (add `GPU_LEASE_DIR=<the gateway's HOMESERVER_GPU_LEASE_DIR>` if it is not
   `/var/lib/gille-inference/gateway/data/gpu-leases`) and `GPU_GATEWAY_HEALTH=http://<the
   gateway's tailnet address>:8080/healthz`. The lease directory must be an explicit directory
   below `/var/lib` without symlinks (the dispatcher's sandbox sees it as the host does). Install
   and verify ask the running gateway (`GET /healthz`, field `gpuLease`) and refuse unless it takes
   the kernel lock (`flock: 3`), reports the same `/var/lib/krutrok-render-gpu/gpu.flock` (install
   creates it: root-owned, 0644, immutable), its lease directory is the same directory (device and inode, no
   path is reported) and it can list, create and remove entries there in its own sandbox. Every
   other lease client (`gpu run`, maintenance windows) must run code from this release too.
   Prerequisites: `mesa-vulkan-drivers` (RADV), the render node owned by group `render`.
2. Test window: open a window, unload the models through the gateway, then
   `sudo bash deploy/krutrok-render/install.sh gpu-probe`. It asks the dispatcher service for the
   probe (a request file in `$STATE`) and starts the service, so the probe runs where the M5 job
   queue grants `krrender` slots: like a job it holds a slot (with the GPU reservation), and runs
   under the guard, the GPU gate (kernel lock) and the live window check. The result is printed, and must end
   in `rc=0`. It runs the GPU sandbox once:
   exactly one render node visible, no `/dev/kfd`, Godot selects a RADV device, exits 0, and reads
   back a rendered frame (`PROBE-FRAME-OK`: the centre pixel has the project's magenta clear colour).
   The probe project has a main scene: without one Godot raises an alert, which zenity, kdialog or
   xmessage shows as a dialog on the Xvfb display, and the probe waits until its timeout. That is the
   likely cause of the first window's rc 124 (2026-12-20; reproduced off the M5, not confirmed on it).
   When the probe fails, `LOG godot:` and `LOG xvfb:` lines carry the end of their output.
   `install.sh gpu-probe` refuses to run unless the installed `sandbox.sh` matches the checkout, so
   install the release first.
   The probe also runs the residue test (`gpu-residue.py`, before Godot): right after the model
   unload it allocates fresh VRAM and GTT straight from the amdgpu driver (libdrm, without
   `VRAM_CLEARED`; sized from `GPU_JOB_MAX_MIB`: 384 MiB VRAM and 5,248 MiB GTT at the default
   8,192), never writes them, and requires every byte to read as zero. Then one process fills the
   same amount with a marker, frees it and scans what it gets back, marks that too and exits
   holding it, and a second process scans again. Each phase needs a clean `RESIDUE` line for both
   domains with coverage (at least 128 MiB VRAM and 1 GiB GTT mapped, resident in that domain as
   the process's own DRM fdinfo shows it, before and after the scan, and for the writer marked
   where asked) and a passing positive control (a
   marker written and read back through the same mapping). Too little coverage or unattributable
   residency gives an `INCONCLUSIVE` line and an inconclusive probe (no pass, but not a fault of
   the host); a failed control is a `TOOL` failure. A `LEAK` line is printed the moment it is
   found, Godot is skipped after it, and it decides the run whatever happens next. A pass needs the
   positive `RESIDUE-OK` line (all three phases clean), so a lost line never passes. The
   probe needs at least 4 minutes left in the window. A `LEAK GPU memory residue` line fails it and is
   a no-go until the kernel is fixed. **A clean result is necessary, not sufficient:** it samples
   the pages the kernel hands back, and nothing forces those to be the ones an earlier owner used.
   Before `GPU=on`, also record in INFER-633 how the deployed kernel clears memory for user
   buffers (amdgpu VRAM clearing, TTM zeroed page allocation for GTT) and that no known CVE in that
   path is open. Only the dispatcher's last line `rc=0` in the result counts as a pass.
   Still separate: the guard test (a job that allocates fast is stopped near `GPU_JOB_MAX_MIB`;
   it needs `GPU=on`, so it is the first art session's first job, run by the owner) and the
   window's overhead (model unload and reload times). Results go in INFER-633.
3. Only after step 2 passed: `sudo GPU=on bash deploy/krutrok-render/install.sh install`, tell
   Krutrök (TMRTS-17), and run the first art session with them.

**Rollback:** `sudo GPU=off bash deploy/krutrok-render/install.sh install` (or close the window:
without one, no job gets the GPU).

**Accepted residual risks (GPU):**
- Job code reaches the amdgpu driver's ioctls through the render node. A driver bug could give a
  local privilege escalation. Mitigations: no network (hard to exfiltrate), the render node only,
  no `/dev/kfd`, the syscall filter, short jobs, only in owner-opened windows. Keep the kernel
  current.
- The guard polls: a job that allocates very fast can pass `GPU_JOB_MAX_MIB` for up to one interval
  (250 ms). The GPU is free of production when it starts, so this costs host memory, not models.
- A model load during a job: the job holds up to `GPU_JOB_MAX_MIB` until the guard sees the new
  client (at most about 2 s). The gateway's memory admission sees that memory too, so in the
  worst case a cold start of the largest model is refused once (503, retry).
- Freshly allocated GPU memory is assumed to be zeroed by the driver. That is exactly what the
  residue test checks before `GPU=on`.
