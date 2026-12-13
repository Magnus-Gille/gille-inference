# M5 host observer (INFER-594)

A read-only, root-owned collector that lets agents see what runs on the M5 without the owner
pasting commands. It exists because on 2026-12-13 model servers ran outside the gateway and
llama-swap, the kernel OOM-killed a supervised model instead, and no agent could see it: the ssh
route refuses to run under sandbox settings, the Mac argv guard blocks `ps args`, and `claude-op`
runs with `ProtectProc=invisible` (INFER-540).

It **observes only**. It never stops, kills, renices or reconfigures anything. Stopping a process
stays an owner action (ADR-010).

## What it collects

`m5-observe.timer` runs `m5-observe.service` about once a minute. Each run writes, under
`/var/lib/m5-observe/`:

| File | Content |
| --- | --- |
| `snapshot.json` | Full snapshot, schema `m5-observe/v1` (below). |
| `snapshot.txt` | The same as a short text report (`collect.py --show` prints it). |
| `history.jsonl` | One compact line per run (memory, swap, GTT, unsupervised processes ≥ 256 MiB, alert keys); last 2880 runs ≈ 2 days. |
| `alerts.jsonl` | Alert transitions, one line when an alert is raised and one when it clears. |

The snapshot contains:

- **processes** worth seeing: RSS ≥ `heavy_rss_mib` (1 GiB), any watched program (llama-server,
  python, node, claude, …), any GPU user, any listener, and login/tmux processes ≥ 64 MiB. For each:
  pid, ppid, user, start time, RSS, swap, systemd unit from the cgroup, origin, `oom_score_adj`,
  per-process GPU memory from DRM fdinfo, listening sockets, executable and **redacted argv**.
- **origin**: `system-unit`, `login-session` (ssh or console, with the session's remote host),
  `tmux` (`tmux-spawn-*` scope), `user-manager`, `container`.
- **supervised**: the unit matches `supervised_units` in `/etc/m5-observe/policy.json`.
- **listeners** from `/proc/net/{tcp,udp}{,6}` mapped to the owning process, with scope
  `loopback`, `tailnet`, `all` or `lan-or-other`.
- **memory** (MemAvailable, swap), PSI pressure, load, **GPU** VRAM/GTT/busy per card.
- **oom_kills**: kernel OOM kills in the last 24 h with victim, uid, cgroup/unit and anon RSS.
- **sessions** (`loginctl`), **tmux servers**, **cron** entries (schedule and program name only,
  paused `#PAUSED…` lines marked), enabled **user-manager units** per home.

Alerts (also logged to the journal as `m5-observe raised|cleared …`):

| Kind | When |
| --- | --- |
| `unsupervised_process` | outside supervised units and ≥ 1 GiB, or a watched program ≥ 256 MiB, or a GPU user not in a system unit, or a listener from a user session |
| `exposed_listener` (critical) | a user-session process listens on the tailnet, LAN or all addresses |
| `secret_in_argv` | a process carries a secret-looking argv value (redacted in the snapshot; readable by every local user through `/proc`) |
| `memory` | MemAvailable below `mem_available_min_gib` (16) or swap above `swap_used_max_pct` (50 %) |
| `oom_kill` (critical) | a kernel OOM kill inside the window |

## Privacy boundary

- argv is redacted before it is stored: values of `--api-key`, `--token`, `-H`/`--header`,
  `--password` and similar flags; `NAME=value` where the name contains KEY, TOKEN, SECRET, PASSW,
  AUTH, BEARER, COOKIE or CREDENTIAL; URL userinfo and key/token query parameters;
  `Bearer …`; known token shapes (`sk-`, `hf_`, `ghp_`, `github_pat_`, JWTs, …) and long opaque
  tokens. Only the count of redactions is kept. Regression test: `tests/m5-observe.test.ts`.
- Process environments are never read. Cron lines keep only schedule and program base name;
  environment assignments in crontabs are skipped.
- No prompt, response or owner log content is read. The snapshot is still host-sensitive (process
  names, paths, ports, tailnet addresses of ssh peers), so it is readable only by the readers below,
  not by every local user.

## Who can read it

`/var/lib/m5-observe` is `root 0750`; a POSIX ACL gives read-only access to each reader in
`READERS` (default `claude-op gille-gateway magnus`). `claude-op` keeps its single group, which
`deploy/claude-op/harden.sh` checks. `install.sh verify` proves each reader can read and none can
write, and that an unlisted account (`nobody`) cannot read.

- **On-box Remote Control** (`claude-op`): `cat /var/lib/m5-observe/snapshot.txt` or read
  `snapshot.json`.
- **Owner on the Mac**: `ssh m5 cat /var/lib/m5-observe/snapshot.txt`.
- **Cloud threads and any MCP client with an owner key**: the gateway MCP tool `host_snapshot`
  (`view`: `summary` text report, `full` JSON, `alerts`, `history`; `lines` for the last two). It
  is visible to a minted owner key with scope `agent` or `admin`, and to an owner `ask` key (such
  as the claude.ai connector's backing key) only when the operator lists its alias in
  `HOMESERVER_HOST_SNAPSHOT_ASK_ALIASES` in the gateway env. It reads only
  `HOMESERVER_HOST_SNAPSHOT_DIR` (default `/var/lib/m5-observe`), refuses an unknown schema, and
  marks a snapshot older than 300 s as stale. Installed `m5-cli` clients on an ask key see it only
  with `X-M5-Client-Features: host-snapshot`.

## The unit's boundary

The service runs as root only to read other users' `/proc/<pid>/fd`, the kernel journal and the
cron spool. Its capability bounding set is `CAP_DAC_READ_SEARCH CAP_SYS_PTRACE`; it has
`NoNewPrivileges`, `ProtectSystem=strict` with only its `StateDirectory` writable,
`ProtectHome=read-only`, no network (`IPAddressDeny=any`, `AF_UNIX` only, for `loginctl`), a
`@system-service` syscall filter, 25 % CPU, 256 MB memory and idle I/O. It must not get
`PrivateNetwork` (it reads the host's `/proc/net`) or `ProtectProc`.

## Install, verify, remove (owner, as root)

From a checkout of an accepted commit on the M5:

```bash
sudo bash deploy/m5-observe/install.sh install   # install, first run, verify, print the first report
sudo bash deploy/m5-observe/install.sh verify    # re-check files, units, ACL and freshness
sudo bash deploy/m5-observe/install.sh remove    # stop, remove units, collector and snapshots
```

`install` keeps an existing `/etc/m5-observe/policy.json` (and says when it differs from the
checkout). Edit that file to add a supervised unit, e.g. a new `claude-rc-<name>.service` is
already covered by `claude-rc*.service`. Requires the `acl` package.

## Tuning

`/etc/m5-observe/policy.json` keys: `supervised_units` (fnmatch on the unit name),
`heavy_rss_mib`, `watched_comms`, `watched_rss_mib`, `mem_available_min_gib`,
`swap_used_max_pct`, `oom_window_hours`, `history_lines`. An invalid file falls back to the
defaults and raises an `observer` alert.

## Limits

- One sample a minute: a process that lives and dies between runs is only visible if it was
  OOM-killed (journal) or bound a port during a run.
- Sockets in other network namespaces (rootless containers) are not mapped.
- It is not an enforcement layer. Limits on servers outside the gateway are a separate ticket.
