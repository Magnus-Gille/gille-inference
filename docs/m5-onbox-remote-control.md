# On-box Claude Code Remote Control on the M5

Box-level agent work on the M5 (inspection, measurement-window checks, container status) can run
in a Claude Code Remote Control server **on the M5 itself**, so it no longer depends on the owner's
laptop being online and reaching the box over `ssh`. Tracked in `INFER-540`.

This is an operator convenience, not part of the gateway. It never serves inference, does not
touch the gateway process, and holds no gateway key.

**Where the content goes.** Commands run on the M5, but the session transcript, including tool
calls and their output, is processed and stored by Anthropic as an ordinary Claude Code session.
Use this path only for work whose inputs and outputs are already approved for that handling. Owner
content, guest traffic, prompts/responses from logs, secrets and live databases must not be read
into a session; local-only inspection stays on a local route (see `AGENTS.md`, "Guest traffic
stays content-blind" and "Secrets and live state never enter Git").

## Contract

| Property | Setting |
| --- | --- |
| Account | Dedicated system user (here `claude-op`), only its own group. Not in `sudo`, `gille-gateway`, `render`, `video`, `docker` or `lxd`. Home `0750`. |
| Authority | No sudo. Root operations (GPU lease, deploys, service restarts, user/package changes) stay on the owner route. |
| Authentication | The owner's claude.ai subscription via `claude auth login`. Remote Control rejects API keys, `CLAUDE_CODE_OAUTH_TOKEN` and `setup-token`; do not set `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL` or `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` for the account. |
| Approvals | `--permission-mode default`, with deny rules, managed-only permission rules and hooks, and disabled bypass and auto modes in a **root-owned managed settings file** that sessions cannot edit. The server is started with `--settings` pointing at a root-owned file, because sessions started from a project otherwise get auto mode from Remote Control ahead of the machine's own settings (`claude remote-control --help`). File edits and non-read-only shell commands are forwarded to the owner's app and wait for an answer. Reads/searches inside the working tree and Claude Code's built-in read-only commands run **without** a prompt, so approval is not the boundary for reads; OS permissions are. A client that starts a session in an auto mode must be refused by the managed settings; this is an acceptance check, not an assumption. |
| Subscription credential | Stored by `claude auth login` under `~/.claude` of `claude-op`, the same identity that runs session tools. Filesystem ownership therefore does not protect it from an approved command. Accepted residual risk: the token is the owner's revocable subscription login, it grants no gateway, owner-key or root authority, and a deny rule blocks the direct read path. Revoke it from claude.ai account settings if a session is suspected of misuse. |
| Isolation between sessions | `--spawn worktree --capacity 3 --no-create-session-in-dir`: every session is created on demand in its own git worktree; no session runs in the base checkout. |
| Secrets and live state | OS permissions are the boundary, verified under the service identity at install (see "OS boundary check"). Claude Code `permissions.deny` is defence in depth only. |
| Network | The Remote Control transport is outbound HTTPS only, with no inbound port. An OS firewall table keyed on the `claude-op` UID allows the public internet over IPv4, the local DNS stub and the gateway port, and rejects other loopback traffic, private, tailnet, link-local and multicast ranges and all IPv6, TCP and UDP alike (INFER-561). Tools can therefore not reach the model backend around gateway admission or the GPU lease, nor other machines at home. This is a **prerequisite** for starting the service (see "Loopback isolation"). |
| Supervision | systemd **system** unit running as `claude-op` in a **dedicated** tmux socket, `Restart=always`, refusing to start unless the loopback rule is loaded. |

This supervised unit, together with the per-project units below, is the **only** sanctioned Remote Control server on the M5. Do not start
`claude remote-control` by hand, and do not run Remote Control sessions outside this unit (other on-box agent workloads, such as
the gateway's `code_loop` cage, use their own supervised, hardened units); see
[ADR-010](./adr-010-m5-host-security-ownership.md).

All invariants in `AGENTS.md` still apply: the serial GPU and its lease, controlled-evaluation
envelopes, and production changes only on the owner's explicit confirmation.

## Other projects (INFER-591, INFER-596)

Other projects never share `claude-op` (an approved command in one project could otherwise change
state that another unit executes, outside its caps). Each approved project gets its **own**
service account `claude-<name>` and its own system unit `claude-rc-<name>.service`, installed by
[`deploy/claude-op/project-rc.sh`](../deploy/claude-op/project-rc.sh). The base unit and
`harden.sh` are unchanged.

| Control | Setting |
| --- | --- |
| Identity | `claude-<name>`, only its own group, no sudo, home `0750`. The script re-runs the OS boundary check as that account (gateway secrets and data, `/home/magnus`, `/home/claude-op`, other accounts) and aborts on anything readable. |
| Settings | The host-wide managed settings from `harden.sh` and the root-owned `--settings` file; `--permission-mode default`, `--spawn worktree`. A root precheck (`check-policy.sh`) verifies the full harden.sh contract, an empty root-owned host drop-in directory and root ownership before **every** start, including after a reboot or restart. A project may additionally get a reviewed permission allowlist that only its own unit sees (see "Project permission allowlist" below). |
| Network | UID nft table `claude_rc_<name>`, loaded and verified by a root precheck before every start: DNS only to the systemd-resolved stub, every local address refused (backend, gateway, tailnet IP, ssh), private, CGNAT/tailnet, link-local and multicast ranges refused, IPv6 refused, public internet only via the default gateway. Independent of nftables, the unit's cgroup filter `IPAddressDeny` refuses all of `127.0.0.0/8` (except the DNS stub), the private, CGNAT/tailnet and link-local ranges and IPv6, in both directions: the backend and gateway stay unreachable even while the host firewall is flushed or reloading, and nothing in the unit is reachable from the tailnet or LAN. Before every start the root precheck, running inside the unit's cgroup, proves the kernel enforces that filter (a probe as `nobody`, which no nft rule matches, must fail with EPERM) and loads an input rule (`claude_rc_<name>_in`, `socket cgroupv2`) that drops every new inbound connection to a socket of the unit. `/run/tailscale` is masked in the units and, because tailscaled recreates it on restart, the account is also denied the directory by ACL (re-applied by a tailscaled drop-in on every tailscaled start; every unit start and the guard require it). |
| Listening | `SocketBindDeny=any`, plus the inbound rule above for implicit binds: nothing in the unit can take an IP connection, and no project gets loopback TCP. A CPU model server the project runs **inside** its capped unit listens on a UNIX socket in the unit's private `/tmp` (`llama-server --host /tmp/<x>.sock`; clients connect over the same socket), which no other account or unit can reach. No GPU (`PrivateDevices=yes`, no `render`/`video`), no production backend, no other local service. This is the sanctioned replacement for hand-started servers as `magnus` (INFER-595). |
| Memory | `MemoryMax` (no swap), `MemoryHigh`, private `/dev/shm` with a size. A root precheck refuses to start unless `MemAvailable >= MemoryMax + floor`; a root guard unit bound to the project unit (itself OOM-protected) polls every 0.2 s without forking, in a loop separate from its process and table scans, and writes `cgroup.kill` when `MemAvailable` falls below the floor or cannot be read. GPU memory on the M5 is host RAM outside any cgroup and admission does not see these units, so this is **best effort within about a second plus teardown**, not a guarantee: a model load faster than that can still fail. `OOMScoreAdjust=1000` (models: 900) is the last resort. A deterministic link to admission (stop project units before a large model load) would be a production change with its own ticket. |
| CPU and IO | `CPUQuota`, `CPUWeight=idle`, `Nice=19`, `IOSchedulingClass=idle`. |
| Escapes | `PrivateTmp`, own tmux socket under `/run/claude-rc-<name>/`, `NoNewPrivileges`, `RestrictSUIDSGID`, `RestrictAddressFamilies`. The account is denied in cron (and in at when an at policy file exists; with none, only root may use at), a polkit rule forbids linger, and `add` aborts on an existing crontab, at job, linger or `~/.ssh/authorized_keys`. After bootstrap the account is locked with a `nologin` shell (blocks sshd, Tailscale SSH, su and console logins), sshd gets `DenyUsers` for it, and its `user-<uid>.slice` is capped (512 MiB, no network) as a backstop. The guard also kills any process of the account found outside the unit (and its console unit), through a pidfd so a recycled PID is never signalled, and kills the unit if its egress or inbound table disappears. No root process ever connects to the project's tmux socket. |
| After a kill (INFER-623) | Every guard kill appends a UTC line to `/var/lib/claude-rc-<name>/events.log` (world-readable, no secrets), which the project's next session can read to learn what happened. A **memory** kill also leaves a revive marker: the root timer `claude-rc-<name>-revive.timer` (every 2 min) restarts the unit once `MemAvailable >= MemoryMax + floor` again, only while the unit is still enabled and no `add`/`remove`/`login` holds the project lock, and logs the restart. Security kills (egress or inbound rule gone, tailscaled ACL lost, process outside the unit, scan failure) turn the marker into `security`, also after an earlier memory kill: the unit stays down until the operator re-applies it. To keep a memory-killed unit down, `systemctl disable` it (a plain `stop` does not cancel the revive). After a security kill, restore with `project-rc.sh add`, not `systemctl start`: only `add` clears the `security` marker, so a hand-started unit would never be revived after a later memory kill. Sessions are archived by any kill; a revived unit serves new sessions only. Work that must survive a kill or restart belongs in the M5 job queue (`m5-job submit`, INFER-604): queued jobs run in `m5jobs.slice`, outside the unit, and the guard does not touch them. `nohup` inside the unit dies with it. |
| Planned restarts (INFER-623) | `add` refuses to restart a unit that has open sessions unless `ALLOW_SESSION_INTERRUPT=1` is set (warn the project first, for example in its ticket), and it logs every planned restart in the events log. |
| Fail-closed | Any abort, including on a re-apply of a running unit, leaves the unit stopped and disabled. It is enabled only after the caps are verified with `systemctl show` and in the cgroup files. |

Approved projects (a new one, or bigger caps, needs a reviewed change to the allow-list and an
`INFER` ticket):

| Name | Account and folder | Caps | Ticket |
| --- | --- | --- | --- |
| `sagascript` | `claude-sagascript`, `~/work/sagascript` | 40 GiB, 16 CPUs, 1 session, 16 GiB host reserve (stays until the job queue has a route for it); permission allowlist [`projects/sagascript.json`](../deploy/claude-op/projects/sagascript.json) (INFER-590) | INFER-591 |
| `dronelab` | `claude-dronelab`, `~/work/dronelab` | 6 GiB (MemoryHigh 5 GiB, /dev/shm 1 GiB), 16 CPUs, 2 sessions, 8 GiB host reserve, model servers on UNIX sockets only; heavy work goes through the M5 job queue (INFER-604); permission allowlist [`projects/dronelab.json`](../deploy/claude-op/projects/dronelab.json) (INFER-621) | INFER-596 |
| `mariefred` | `claude-mariefred`, `~/work/mariefred` | 6 GiB (MemoryHigh 5 GiB, /dev/shm 1 GiB), 16 CPUs, 2 sessions, 8 GiB host reserve (24 GiB pre-queue fallback until `mariefred-pilot` is installed); heavy pilot runs go through the M5 job queue; optional `LoadCredential=geotorget` (`0400 root:root`); permission allowlist [`projects/mariefred.json`](../deploy/claude-op/projects/mariefred.json) | INFER-664 |

### Project permission allowlist (INFER-621)

With only the host policy, every file edit and every non-read-only command in a project session
waits for the owner's answer. For an unattended project that makes the owner the bottleneck
(drone-lab runs stalled for hours on prompts), while the unit's OS sandbox is what actually bounds
the damage: own account without sudo, capped memory/CPU, no TCP listener, no loopback/LAN/tailnet,
root memory guard, write deploy key for one repository only.

A project may therefore get a reviewed allowlist `deploy/claude-op/projects/<name>.json`.
`project-rc.sh add` installs it root-owned as `/etc/claude-op/projects/<name>/managed-settings.d/50-project.json`,
records its digest, and the unit bind-mounts that directory **read-only over
`/etc/claude-code/managed-settings.d` in its own mount namespace only** (`BindReadOnlyPaths`).
Claude Code merges managed-settings drop-ins into the managed source, so inside that unit the
rules count as managed rules (`allowManagedPermissionRulesOnly` stays on; lists merge, the host
deny rules still win over any allow). Everywhere else, including `claude-op` and the other project
units, the host drop-in directory stays empty and the policy is unchanged. This is not an auto or
bypass mode: `defaultMode` stays `default` and both modes stay disabled.

- `add` installs the file from the checkout's committed `HEAD` (it aborts if the working copy
  differs, or if the path exists but is not committed), aborts if the copy fails or any destination
  is a symlink, records the digest of that revision, and never changes the mode of an existing host
  drop-in directory. Because any allowlist lets sessions run git and shells unprompted, `add` also
  requires `ACCEPT_UNPROMPTED_PUSH=<owner>/<repo>` matching the push URL the project folder's
  `origin` actually uses (every push URL must be a GitHub ssh URL of that one repository; no
  `insteadOf` rewrites; URLs are never printed): the owner's acceptance that sessions
  can push there without a prompt, `main` included unless a ruleset protects it.
- `check-policy.sh` runs in the host view (`add`, `check-egress.sh start`/`login`) and before every
  start via `+` `ExecStartPre`, which on systemd 259 sees the unit's bind and tmpfs mounts (and possibly
  its /proc options). In the host mount namespace `managed-settings.d` must be empty; the only
  non-empty view it accepts is the unit's own bind mount, seen from another mount namespace (same
  device and inode as the installed project directory). It additionally requires: the
  exact digest `add` recorded, root ownership (also of `/etc/claude-op/projects` and the project
  directory), no symlinks, exactly one file, and a drop-in that holds
  only `permissions.allow/ask/deny` lists of `Bash(...)`, `Edit(...)` or `Read(...)` rules. It refuses
  single-value keys (a drop-in may not change modes or the managed-only switches), blanket rules
  (`Bash(*)`, bare tool names), and allow rules naming `sudo`, loopback, `/etc/`, `/var/lib/`,
  `/home/magnus`, credentials, `.env` or `.key`. File allow rules must stay under `~/` or `//tmp/`.
- Before every start the root precheck reads the allowlist **as the service account** (an unreadable
  managed file would be silently ignored), and the server's own start command first runs
  `check-view.sh` (as the account, in the server's mount namespace, then `exec tmux`): exactly the
  reviewed file on a read-only mount, so a later systemd drop-in that drops the bind cannot start
  the server without it. After the start, `add` reads the drop-in directory
  **inside** the unit's mount namespace (`nsenter`): exactly the installed file, readable by the
  account, on a read-only mount; and the host directory must be empty.
- A project without a file gets no drop-in; an existing one is removed on the next `add`.

**What it does not change.** The allowlist only removes prompts; it grants no OS right. With
`python3`/`bash` allowed, a session can do anything the account can, so the managed `Read`/`Edit`
deny rules are defence in depth, as before, and the OS boundary, egress and caps remain the
boundary. In particular the account's Claude login (`~/.claude/.credentials.json`) and its deploy
key are readable by every tool process under the same UID, and public egress stays open: a
successful prompt injection could exfiltrate them. The `Read`/`Edit` denies do not cover shell I/O.
The owner accepted this residual risk for `dronelab` on 2026-12-15 (INFER-621) and for `sagascript` on 2026-12-17 (INFER-590), both under the ADR-010 exception; revoke paths: `claude auth logout` /
claude.ai session revoke for the login, `gh repo deploy-key delete <id>` for the key.

Pushing `main` is denied by pattern (also as `git <opts> push`), and bare, forced, deleting and
pruning pushes still prompt, but patterns are bypassable (implicit upstream, combined short flags,
`bash -c`, scripts). Acceptance on 2026-12-18 showed `git -C <dir> push --dry-run origin HEAD:main`
ran without a prompt (probably because Claude Code treats `git push --dry-run` as read-only, so the `git * push *` ask
rule did not apply, and `git push *` denies do not match `git -C`); the `git * push …main` denies
now cover that form. Claude Code's own docs say Bash rules are not a security boundary. Only a repository ruleset the deploy key cannot bypass protects `main`; GitHub
offers rulesets on private repositories only with a paid plan. Where none exists, the owner's
`ACCEPT_UNPROMPTED_PUSH` explicitly accepts that `main` can be overwritten; restore it from any
clone (`git push --force-with-lease origin <good-sha>:main` by the owner) and revoke the deploy key.
Only PID-printing `pgrep -f -- <pattern>` / `pgrep -x -- <pattern>` run unprompted (after `--`
no further option is parsed); `ps` and every other `pgrep` form prompt, because many spellings
print command lines. `ProtectProc=invisible` limits them to the account's own processes anyway.

The unit also gets `RestrictNamespaces=yes`, so no child process can create a mount or user
namespace and start Claude Code under a different policy file. No server-managed (claude.ai
console) policy applies to these personal-subscription accounts; if one is ever configured, it
outranks the file source and this mechanism must be re-checked.

**drone-lab** (`projects/dronelab.json`): no prompt for edits under `~/work/`, reads in the home
and the private `/tmp`, `git`, `python3`/`pytest`/`pip`/`uv`, `bash`/`sh`/`./script`, `nohup`,
`timeout`, `m5-job` (the job queue, INFER-604, for heavy runs), `llama-server` from `~/llama.cpp-cpu/bin`, `curl --unix-socket` (use `http://eval/...`
as URL: the host rule denies `curl *localhost*`), `hf`, and common read/file/process commands
(`ls`, `cat`, `tail`, `free`, `pgrep -f -- …`, `ss`, `find`, `wc`, `gzip`, `sha256sum`, `mkdir`, `cp`,
`mv`, `rm`, `kill` and so on). Denied: push to `main` (`git push * main`, `*:main`,
`refs/heads/main`, also as `git * push …`), `--mirror`, `--all`, reading or editing `~/.ssh` with the file tools, editing `~/.claude.json`, shell profiles and
`~/.local/bin`. Still prompted: bare `git push`, forced, deleting and pruning pushes, `git <options> push`, edits outside
`~/work`, and every command not on the list (for example general `curl` or `wget`).

Apply for **drone-lab** (owner, needs sudo; restarts `claude-rc-dronelab` and archives its open sessions):
`ACCEPT_UNPROMPTED_PUSH=Magnus-Gille/drone-lab ACCEPT_CLAUDE_SHA256=$(sudo cat /etc/claude-op/projects/dronelab/claude.sha256) bash deploy/claude-op/project-rc.sh add dronelab`
from a checkout at the merged commit. Acceptance is in INFER-621.

**Sagascript** (`projects/sagascript.json`, INFER-590): the drone-lab rules without the model-server,
`curl --unix-socket`, `hf`, `ss`, `top -bn1` and `m5-job` entries (sagascript has no queue route yet), plus the
Rust and Node build tools (`cargo`, `rustup`, `rustc`, `~/.cargo/bin/*`, `npm`, `npx`, `node`),
`/usr/bin/time` and `nice`. Its purpose is building Sagascript for Linux/CPU in the account's home
and running the SoU40 diarization benchmark against the read-only fixture
`/var/lib/gille-build-fixtures/sou40-v1` (INFER-571), which the unit can read through
`ProtectSystem=strict` without any rule: reads through Bash never prompt, and a `Read(//var/lib/...)`
rule would be refused by the validator. It additionally denies editing `~/.cargo/config*` and
`~/.cargo/env`. Same denies and prompts for pushes as drone-lab.

Apply for **sagascript** (owner, needs sudo; restarts `claude-rc-sagascript` and archives its open sessions:
warn the project first, for example in INFER-590, and add `ALLOW_SESSION_INTERRUPT=1` if sessions are open).
Its folder was cloned over https; only an ssh push URL is accepted (an https token or netrc entry could
reach more than one repository), so pushes are pointed at ssh first. As long as the account holds no ssh
key registered on GitHub, pushes then simply fail; a key added later must be a deploy key of that one
repository. Stop the unit and its guard first, so the guard cannot kill the `git` command run as the
account outside the unit, and check the effective push URL before `add`:

```sh
sudo systemctl stop claude-rc-sagascript claude-rc-sagascript-guard
sudo -u claude-sagascript git -C /home/claude-sagascript/work/sagascript remote set-url --push origin git@github.com:Magnus-Gille/sagascript.git
sudo -u claude-sagascript git -C /home/claude-sagascript/work/sagascript remote get-url --push --all origin   # exactly that one ssh URL
ACCEPT_UNPROMPTED_PUSH=Magnus-Gille/sagascript ACCEPT_CLAUDE_SHA256=$(sudo cat /etc/claude-op/projects/sagascript/claude.sha256) bash deploy/claude-op/project-rc.sh add sagascript
```

from a checkout at the merged commit. Acceptance is in INFER-590.

**Mariefred-LiDAR** (`projects/mariefred.json`, INFER-664): the drone-lab allowlist without local
model servers, `curl --unix-socket`, `hf`, `ss` or `top -bn1`, plus `ruff`, geospatial CLIs
(`gdalinfo`, `gdalwarp`, `gdal_translate`, `ogrinfo`, `pdal`) and `tix` scoped to `LIDAR`
(`tix ls`, `tix show`, `tix comment LIDAR-*`, `tix edit LIDAR-*`, `tix new -p LIDAR *`); `m5-job` is
already shared with drone-lab. Same `ask` push rules as drone-lab; adds defence-in-depth denies
blocking `tix` file uploads/project overrides using `tix`'s real strict `parseArgs` flags (`-f`/`--f`
and `-p`/`--p`, including `--f=...`, `--p=...`, repeated `-p`, and leading-flag forms, while avoiding
false positives on `--from` and `--priority`) and direct reads of `/run/credentials/**`.

- **Repo & data paths.** Clone `Magnus-Gille/mariefred-lidar` into **`~/work/mariefred`** (not
  `~/work/mariefred-lidar`: `project-rc.sh` uses `~/work/$NAME`). Read-only raw data under
  `~/data/mariefred-lidar-data` is covered by `Read(~/**)` while `Edit` stays scoped to
  `Edit(~/work/**)`.
- **Geotorget credential (optional).** If `/etc/claude-op/projects/mariefred/geotorget.cred` exists,
  `project-rc.sh add mariefred` requires it to be a regular non-symlink file owned by `root:root`
  with mode `0400`, passes it via `LoadCredential=geotorget:...` with
  `MARIEFRED_GEOTORGET_CRED_FILE=%d/geotorget` (file path, not `_CMD`), and re-checks ownership,
  mode and non-symlink status in `check-egress.sh` before every start (the setup script itself never
  prints or hashes its contents). **Accepted residual risk:** systemd exposes the loaded credential
  under `$CREDENTIALS_DIRECTORY` readable by `claude-mariefred`, so every session and tool process
  in the unit can read it (defence-in-depth deny rules do not block shell/Python I/O), and public
  egress stays open (filtering is by IP range, not DNS/SNI domain) — a prompt-injected session could
  print it into the transcript or exfiltrate it. Use only a least-privilege, expiring read-only
  Geotorget download credential. Queued `mariefred-pilot` jobs do **not** receive
  `LoadCredential=geotorget`. `project-rc.sh remove mariefred` leaves `geotorget.cred` in place until
  the owner runs the printed `rm -rf $ETC`.
- **Gateway, Munin and `tix` access.** Keep loopback and tailnet completely blocked; give the
  account only a dedicated project credential over public HTTPS (no new firewall holes). Use the
  reviewed helper [`deploy/m5-project-mcp.sh`](../deploy/m5-project-mcp.sh) (`INFER-665`) to mint,
  rotate, inspect, or revoke a scoped M5 gateway key (defaults to `--tier guest --scope inference`;
  `--scope ask` requires explicit `--tier owner`; never `admin`/`agent`) and atomically write
  `mcpServers.m5` into `~/.gemini/config/mcp_config.json` (`agy-*`) or `~/.claude.json`
  (`claude-*`) with mode `0600` (without printing the key or spawning processes as the project
  account). Running sessions keep their startup MCP headers, so restart the unit after `--rotate`
  (and for `claude-*`, stop the unit before rotating if it may rewrite `~/.claude.json`):

  ```sh
  bash deploy/m5-project-mcp.sh attach agy mariefred          # add --rotate to replace an active key
  bash deploy/m5-project-mcp.sh status agy mariefred
  bash deploy/m5-project-mcp.sh revoke agy mariefred
  ```

  For `tix`,
  the `LIDAR` project key is verified active (2026-12-22 via `tix projects`); mint a limited token with `--project LIDAR --expires`.
- **Job-queue route.** `deploy/m5-jobs/policy.json` defines `mariefred` (`claude-mariefred`,
  `class: project`, 24 GiB, 12 h, `/dev/shm` 2 GiB, command `pilot` →
  `/usr/local/lib/m5-jobs/bin/mariefred-pilot`). The reviewed wrapper lives at
  [`deploy/m5-jobs/bin/mariefred-pilot`](../deploy/m5-jobs/bin/mariefred-pilot); install it
  root-owned (`sudo install -o root -g root -m 0755 deploy/m5-jobs/bin/mariefred-pilot /usr/local/lib/m5-jobs/bin/mariefred-pilot`),
  update `/etc/m5-jobs/policy.json`, re-run `deploy/m5-jobs/install.sh` (which runs `make_workdirs` to
  create `/var/lib/m5-jobs/work/mariefred` with mode `0750` and restarts `m5-jobd`), and stage `repo/`
  plus local data under `/var/lib/m5-jobs/work/mariefred/`. Build `.venv/` **in place** inside
  `/var/lib/m5-jobs/work/mariefred/repo` against the system interpreter (e.g.
  `UV_PYTHON_PREFERENCE=only-system uv sync`, or `uv venv --python /usr/bin/python3.12` after confirming
  the host's system Python satisfies 3.12) — do **not** copy a `uv` venv from `~/work/mariefred`,
  because `m5-jobd` sets `ProtectHome=tmpfs` (hiding `~/.local/share/uv/python/...`) and editable
  `.pth` paths under `/home`. `m5-jobd` also sets `PrivateNetwork=yes`. Until `m5-jobd` is reloaded
  with that policy and the wrapper is installed,
  `project-rc.sh add mariefred` warns and keeps the 24 GiB pre-queue unit caps.

Apply for **mariefred** (owner, needs sudo; run from a checkout at the merged commit after creating
`claude-mariefred`, cloning `Magnus-Gille/mariefred-lidar` into `~/work/mariefred` over an ssh push
URL, installing the accepted `claude` binary, logging in, and optionally installing
`geotorget.cred` as `0400 root:root`):
`ACCEPT_UNPROMPTED_PUSH=Magnus-Gille/mariefred-lidar ACCEPT_CLAUDE_SHA256=<accepted-sha256> bash deploy/claude-op/project-rc.sh add mariefred`.

**Mariefred-LiDAR Stage 2 (`agy-rc-mariefred`, INFER-664).** Live feasibility was verified on M5 on
2026-12-22 with `agy 1.6.2` (`linux-x64`):

- `agy login --no-browser` falls back cleanly from missing `org.freedesktop.secrets` to a `0600`
  token file (`~/.gemini/antigravity-cli/antigravity-oauth-token-unified`) with no desktop keyring
  or D-Bus session.
- `agy --no-server -p "Svara bara OK"` passed in `4.3 s` (`279 MB`) and
  `agy --no-server --remote-control` connected live (`antigravity.google.com/r/...`) under
  `NoNewPrivileges=yes`, `PrivateDevices=yes`, `RestrictNamespaces=yes`, `SocketBindDeny=any`, and
  `SocketBindAllow=ipv4:tcp`.
- Even with `--no-server`, `agy` binds an internal listener on `127.0.0.1:0` (port `0` in cgroup
  `SocketBind`), so `SocketBindAllow=ipv4:tcp` is required instead of `SocketBindDeny=any` alone.
- Re-running with `IPAddressDeny=127.0.0.0/8` and `IPAddressAllow=127.0.0.53/32` passed in `4.9 s`
  (`148 MB`), confirming `agy 1.6.2` still operates under that filter. Actual blocking of
  `127.0.0.1:8091` (`llama-swap`) is proven on every start by the
  `ExecStartPre=+$ETC/check-egress.sh unit` cgroup EPERM/timeout probe (while UID `egress.nft`
  blocks local, private, and tailnet destinations, and `${TABLE}_in` blocks unsolicited inbound
  connections).

Implementation:

- [`deploy/agy-op/project-rc.sh`](../deploy/agy-op/project-rc.sh) mirrors `claude-op/project-rc.sh`
  for `agy-mariefred` (`agy-rc-mariefred.service`, guard, revive timer, confined `console`/`login`,
  binary digest pinning via `ACCEPT_AGY_SHA256`, optional `LoadCredential=geotorget`, and `m5-jobs`
  route **`mariefredagy`** — no hyphen, matching `m5-jobd` `NAME_RE` — sharing
  [`deploy/m5-jobs/bin/mariefred-pilot`](../deploy/m5-jobs/bin/mariefred-pilot)).
- [`deploy/agy-op/projects/mariefred.json`](../deploy/agy-op/projects/mariefred.json) is installed
  root-owned at `/etc/agy-op/projects/mariefred/settings.json`, checked read-only/unwritable inside
  the unit by `check-view.sh`, and passed via `--settings` (never `--dangerously-skip-permissions`,
  `agentMode: ""`, `allowNonWorkspaceAccess: false`, `sharedServer: "off"`). Per the owner-approved
  ADR-010 exception of 2026-12-23 (`INFER-664`), `mariefred.json` sets
  `"toolPermission": "always-proceed"` with `"ask": []` so overnight autonomous runs do not stall on
  shell/redirection/batch prompts while keeping every mandatory `deny` rule intact. Installing a
  config with `always-proceed` requires explicit owner attestation
  `ACCEPT_AGY_ALWAYS_PROCEED=<name>` (recorded in root-owned
  `/etc/agy-op/projects/<name>/always-proceed-accepted` and verified by `check-policy.sh` on every
  start). **Honest residual risks:** `Magnus-Gille/mariefred-lidar` is private with an unprotected
  `main` branch (checked 2026-12-23: `protected: false`), so commands that dodge prefix `deny`
  rules can push/overwrite `main` unprompted; shell commands can also reach public egress and read
  all six unit-accessible credentials (Google OAuth token, SSH deploy key, `LIDAR` `tix` token,
  optional `geotorget` credential, optional `inference`-scoped M5 gateway key,
  repo-scoped GitHub token — revocation steps in
  ADR-010). `deny` enforcement under `always-proceed` on pinned `agy 1.6.2` is **not yet
  live-verified**; treat it as defence-in-depth and smoke-test `git push --dry-run origin main` /
  `tix comment LIDAR-1 -f /nonexistent` during owner acceptance (if either command executes instead
  of being refused, deny enforcement is absent). User `~/.gemini/antigravity-cli/settings.json`
  is reset to `{}` on every start **as `User=$ACCT` inside `check-view.sh` (never as root)** so
  stale overrides do not accumulate without exposing root to home-directory symlink attacks.
- **Open follow-up (`/etc/antigravity/admin_settings.json`):** Linux `admin_settings.json` (which
  fails closed on invalid schema) has not yet been live-tested on M5. Until it is verified and
  adopted, treat `--settings` and `command(...)` allow/ask/deny rules as **defence-in-depth**
  only (allowed wrappers such as `bash`/`env`/`timeout`/`nohup`/`python3` and writable `.git/`
  hooks/config can bypass them); OS UID isolation, cgroup `IPAddressDeny`, `egress.nft`,
  `${TABLE}_in`, `guard.sh`, scoped project tokens, and GitHub branch protection where enabled
  (not on `mariefred-lidar`) are the hard boundaries.
- **Binary pinning & helper check:** `$ETC/agy` is a root-owned `0755` copy pinned by SHA-256 on
  every start (cannot be overwritten by `agy-mariefred`). Because `agy` has no documented
  `DISABLE_AUTOUPDATER=1` equivalent, confirm during owner acceptance that `agy` does not download
  and execute helper binaries from `$HOME`.
- **Python 3.12 on M5 (host Python is 3.14):** `mariefred-lidar` requires `>=3.12,<3.13`. Install
  `uv` at `/usr/local/bin/uv` and build the job venv inside the job sandbox using
  `UV_PYTHON_INSTALL_DIR=/var/lib/m5-jobs/work/mariefredagy/.uv-python` (or `mariefred/.uv-python`
  for Stage 1) and `UV_CACHE_DIR=.../.uv-cache` with `uv --directory .../repo sync --python 3.12`
  so `ProtectHome=tmpfs` never hides the interpreter.
- **Owner bootstrap for `agy-rc-mariefred` (needs sudo, ADR-010):** create `agy-mariefred` (`0750`
  home), install `agy` to `/home/agy-mariefred/.local/bin/agy`, clone
  `Magnus-Gille/mariefred-lidar` into `/home/agy-mariefred/work/mariefred` over an ssh push URL,
  run `agy login --no-browser` once as `agy-mariefred` (no agent session outside the unit), install
  `mariefred-pilot` + updated `/etc/m5-jobs/policy.json` via `deploy/m5-jobs/install.sh`, and run
  `ACCEPT_AGY_ALWAYS_PROCEED=mariefred ACCEPT_UNPROMPTED_PUSH=Magnus-Gille/mariefred-lidar ACCEPT_AGY_SHA256=<sha256> bash deploy/agy-op/project-rc.sh add mariefred`.
  Use `bash deploy/agy-op/project-rc.sh console mariefred` to read the Remote Control link.

**GitHub pull requests for `agy-mariefred` (INFER-679).** The deploy key only pushes; `gh` needs a
token to open and merge pull requests. Never run `gh auth login` for a project account: that login
reaches every repository of the owner. Create a fine-grained token limited to
`Magnus-Gille/mariefred-lidar` with contents and pull requests read/write and at most 100 days, and
pass it on stdin or at the hidden prompt (never in argv, chat or a ticket):

```sh
sudo /usr/bin/python3 -I deploy/m5-project-gh.py attach agy mariefred   # also replaces an expiring token
sudo /usr/bin/python3 -I deploy/m5-project-gh.py status agy mariefred
sudo /usr/bin/python3 -I deploy/m5-project-gh.py revoke agy mariefred   # then delete the token on GitHub
```

[`deploy/m5-project-gh.py`](../deploy/m5-project-gh.py) checks the token's reach against GitHub
before it writes `~/.config/gh/hosts.yml` (`0600`). It refuses classic tokens, tokens without an
expiry, tokens that open another private repository or can write to a public one, and tokens with
account keys, e-mail, administration, webhook, secret, variable or Actions access. It cannot probe
every permission (Workflows, for example), so grant only the two above. After replacing a token,
delete the old one on GitHub. The unit needs no restart. Another project needs its own ticket and an
entry in `REPOS`.

**Owner preparation (once per project, as the admin user; start no agent session here).**
Example for `sagascript`; for `dronelab` replace every `sagascript` with `dronelab`:

```sh
sudo useradd --system --create-home --home-dir /home/claude-sagascript --shell /bin/bash --user-group claude-sagascript
sudo chmod 750 /home/claude-sagascript
sudo -iu claude-sagascript
#   now as claude-sagascript:
#   curl -fsSL https://claude.ai/install.sh | bash
#   git clone <the project's repository> ~/work/sagascript
#   git -C ~/work/sagascript remote set-url --push origin git@github.com:<owner>/<repo>.git   # if cloned over https and the project gets an allowlist
#   cd ~/work/sagascript && ~/.local/bin/claude auth login   # the owner's claude.ai subscription
#   exit                     # start NO claude session here; leave no process of the account running
ACCEPT_UNPROMPTED_PUSH=<owner>/<repo of origin's push URL> ACCEPT_CLAUDE_SHA256=<digest that passed the behavioural checks> bash deploy/claude-op/project-rc.sh add sagascript   # from a checkout of the accepted revision; ACCEPT_UNPROMPTED_PUSH only for a project with a tracked allowlist
```

The installer streams the vendor's Claude Code installer into `bash`; the project's INFER ticket
records that trust, as for `claude-op`. Bootstrap runs only non-session commands (install, clone,
`auth login`). `add` records workspace trust for the folder in the account's `~/.claude.json`
(that one key only) instead of an interactive session outside the unit. To look at the server or
answer a first-start question ("Enable Remote Control?"), run
`bash deploy/claude-op/project-rc.sh console sagascript` (Ctrl-b d to detach). It never attaches
as root: a tmux server can make its clients run commands, so the client runs as the project
account in a transient, capped unit `claude-rc-<name>-console` without network, on a fresh pty
that systemd proxies, so the project never holds the operator's terminal. The server appears as the Remote Control environment `m5-<name>`, so the
project's cloud threads can start sessions there that keep running when the owner's laptop sleeps.

`add` locks the account and sets its shell to `nologin`. It always stops the unit first and starts
it fresh (open sessions are archived), because its checks run commands as the account. Later
maintenance, for example a new login when the subscription login expires:
`bash deploy/claude-op/project-rc.sh login sagascript`, then `add` again with the unchanged
accepted digest (`login` prints the exact command). `login` first reloads
the project's egress table, so it also works after a reboot while the unit was disabled.

**Accepted binary.** `add` pins the digest of the account's `claude` binary and installs a
root-owned copy at `/etc/claude-op/projects/<name>/claude`, which is the only binary the units and
`login` execute (never the project's writable launcher); every start (and `login`) re-checks the
copy's digest, the account's groups, the tailscaled ACL and the effective cgroup caps; the unit sets `DISABLE_AUTOUPDATER=1`. `add` accepts only a digest the
owner passes explicitly as `ACCEPT_CLAUDE_SHA256=<sha>` after running the base runbook's
behavioural approval checks for that build (another account's installed binary is no evidence; it
may have auto-updated since). `add` prints the digest it found. An update therefore means: install it, run the checks, run `add` again. `login` stops the server
and runs `claude auth login` as the account in a transient unit `claude-rc-<name>-login` with the
server's network, device and `/run/tailscale` limits and small caps, never as a plain `sudo -u`.
`add`, `remove` and `login` hold a per-project lock, so they never overlap. The console unit also
hides `/run/tailscale`. `project-rc.sh remove <name>` works only for an installed project; it stops and
deletes the units, locks the account and keeps its egress table until the account is deleted.

Rules for the sessions: a guard kill ends the job, so long jobs checkpoint and resume; only public
data and the project's own code (transcripts go to Anthropic); results stay in the account's home
or are pushed by the project's own means. `/proc` shows only the account's own processes
(`ProtectProc=invisible`); `/proc/meminfo` and `/proc/cpuinfo` stay visible for model runtimes.

## Installation (owner, one time)

Steps that create accounts or start the server are performed by the owner, not by an agent.
Before the first host mutation (installation, reinstall or reconfiguration), confirm that an
`INFER` ticket covers the change ([ADR-010](./adr-010-m5-host-security-ownership.md)). Using the
installed unit within this contract needs no ticket. Because the installer step below streams
the vendor's current Claude Code installer into `bash` (`curl … | bash`), the ticket must also
record explicit trust in that vendor installer; if it does not, stop before running it.

After the account exists and is logged in (below), [`deploy/claude-op/harden.sh`](../deploy/claude-op/harden.sh)
performs every root step in this runbook in order (boundary check, root-owned config, loopback
rule and verification, system unit) and stops at the first failed or inconclusive check. It is
idempotent and safe to re-run. The sections below explain what it does and why.

Lessons from the first installation on the M5:

- **Only one server per folder.** Another `claude remote-control` serving the same folder (for
  example one the owner started under their own account) makes the new server fail with
  "folder already served". The script aborts if one runs under another account.
- **Stale bridge pointer.** A manually started server leaves a `bridge-pointer.json` in the
  account's home that makes the unit try to resume that environment. The script moves it aside
  as `bridge-pointer.json.old`.
- **Gateway bind address.** The M5 gateway listens on its Tailscale address, not `127.0.0.1`, so
  the health URL defaults to `http://$(tailscale ip -4):8080/healthz`. Override with `HEALTH_URL`.
- **Optional state directories.** State directories that do not exist on the host hold nothing to
  protect; the script reports them as absent instead of failing. Do not create them only to
  satisfy the check.
- **Re-runs.** An existing managed settings file is accepted only if it carries every required key
  and no `allow`/`ask` rules; otherwise the script aborts and it must be merged by hand. The
  service is restarted only when its configuration changed or it is not running, because a restart
  archives open sessions; run a changing re-run in a quiet window.

```sh
# as the admin user
sudo useradd --system --create-home --home-dir /home/claude-op --shell /bin/bash --user-group claude-op
sudo chmod 750 /home/claude-op
sudo -iu claude-op   # owner install/login only; start no agent session here

# as claude-op
curl -fsSL https://claude.ai/install.sh | bash
git clone https://github.com/Magnus-Gille/gille-inference.git ~/work/gille-inference
~/.local/bin/claude auth login   # choose the claude.ai subscription; `claude` may not be on PATH yet
```

### OS boundary check

Run as the admin user after creating the account. It asserts, under the service identity, that
each protected path is **not** readable/traversable, never prints contents, and exits non-zero on
an unexpected access **or** any inconclusive result (missing identity or path, `sudo` failure).
Do not continue unless it prints `boundary OK` and exits 0.

```sh
#!/bin/bash
set -u
fail=0
probe() {  # $1 = test flag, $2 = path; exit 20 = denied (good), 10 = allowed, else inconclusive
  sudo -n -u claude-op /bin/sh -c 'if test "$1" "$2"; then exit 10; else exit 20; fi' _ "$1" "$2"
}
check() {  # $1 = flag, $2 = path, $3 = label
  probe "$1" "$2"; rc=$?
  case $rc in
    20) ;;
    10) echo "ACCESSIBLE ($3): $2"; fail=1 ;;
    *)  echo "INCONCLUSIVE (rc=$rc): $2"; fail=1 ;;
  esac
}
[ "$(id -nG claude-op 2>/dev/null)" = "claude-op" ] || { echo "claude-op missing or has extra groups"; fail=1; }
sudo -n -l -U claude-op 2>&1 | grep -q "is not allowed to run sudo" \
  || { echo "claude-op has a sudoers entry or the check is inconclusive"; fail=1; }
for f in /etc/gille-inference/gateway/gateway.env; do
  sudo -n test -f "$f" || { echo "INCONCLUSIVE: $f missing"; fail=1; continue; }
  check -r "$f" read
done
for d in /etc/gille-inference/gateway /var/lib/gille-inference/gateway/data \
         /var/lib/gille-inference/routing /var/lib/gille-inference-accounted \
         /home/magnus /home/magnus/home-server-eval; do
  sudo -n test -d "$d" || { echo "INCONCLUSIVE: $d missing"; fail=1; continue; }
  check -r "$d" list
  check -x "$d" traverse
done
[ "$fail" = 0 ] || { echo "ABORT: do not continue"; exit 1; }
echo "boundary OK"
```

Adjust the path list to the host's actual layout (gateway env file and the state root written by
`migrate_gateway_state` in `scripts/service-isolation.sh`, and the admin user's home, which must
not be traversable at all); a path that does not exist must be
removed from the list deliberately, not skipped.

### Managed settings (root-owned)

`/etc/claude-code/managed-settings.json` (`root:root 0644`) takes precedence over user and project
settings and `claude-op` cannot edit it. It is **host-wide**: if the file already exists, merge
these keys into it instead of replacing it, and keep a copy of the previous file for removal.

- `allowManagedPermissionRulesOnly` ignores allow/ask/deny rules from user, project or local
  settings, so a repository or session cannot add an `allow` rule that skips the prompt.
- `allowManagedHooksOnly` ignores hooks from user and project settings, so a hook committed to a
  branch cannot run as `claude-op` without approval.
- `disableBypassPermissionsMode` and `disableAutoMode` remove the modes that run tools without a
  prompt. Confirm the key names against the installed version's settings documentation; acceptance
  check 4 is binding either way.

```json
{
  "allowManagedPermissionRulesOnly": true,
  "allowManagedHooksOnly": true,
  "permissions": {
    "defaultMode": "default",
    "disableBypassPermissionsMode": "disable",
    "disableAutoMode": "disable",
    "deny": [
      "Read(//etc/gille-inference/**)", "Edit(//etc/gille-inference/**)",
      "Read(//var/lib/gille-inference/**)", "Edit(//var/lib/gille-inference/**)",
      "Read(//var/lib/gille-inference-accounted/**)", "Edit(//var/lib/gille-inference-accounted/**)",
      "Read(//home/magnus/**)", "Edit(//home/magnus/**)",
      "Read(**/.env)", "Edit(**/.env)",
      "Read(**/*.key)", "Edit(**/*.key)",
      "Read(~/.claude/.credentials.json)", "Edit(~/.claude/.credentials.json)",
      "Bash(sudo *)",
      "Bash(curl *127.0.0.1*)", "Bash(curl *localhost*)"
    ]
  }
}
```

The server is also started with `--settings /etc/claude-op/rc-settings.json` (`root:root 0644`),
so the session settings Remote Control applies come from a file `claude-op` cannot edit:

```json
{ "permissions": { "defaultMode": "default", "disableAutoMode": "disable" } }
```

### Loopback isolation (prerequisite, enforced at every start)

Without it, `claude-op` can open TCP connections to loopback services, including the model backend
the gateway fronts, bypassing gateway admission and the durable GPU lease; deny rules on `curl`
only cover the obvious command. The service loads its own table from a root-owned file as root
before every start and verifies the rule, so a reboot or a flushed ruleset never leaves Remote
Control running unconfined after its next start. Nothing else in the host's firewall is touched:
do **not** restart or reload `nftables.service` for this, because its default configuration
flushes the whole ruleset, including Tailscale's and containers' dynamic rules.

`/etc/claude-op/firewall.nft` (`root:root 0644`; adjust the gateway port). The first two lines
make loading idempotent:

```
table inet claude_op
delete table inet claude_op
table inet claude_op {
  chain out {
    type filter hook output priority 0; policy accept;
    meta skuid "claude-op" ip daddr { 127.0.0.53, 127.0.0.54 } meta l4proto { tcp, udp } th dport 53 accept
    meta skuid "claude-op" oifname "lo" tcp dport 8080 accept
    meta skuid "claude-op" oifname "lo" reject
    meta skuid "claude-op" fib daddr type local reject
    meta skuid "claude-op" ip daddr { 10.0.0.0/8, 100.64.0.0/10, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16, 224.0.0.0/4, 255.255.255.255 } reject
    meta skuid "claude-op" meta nfproto ipv6 reject
  }
}
```

`/etc/claude-op/check-firewall.sh` (`root:root 0755`), run as root by the unit before start:

```sh
#!/bin/sh
set -eu
uid=$(id -u claude-op)
/usr/sbin/nft -f /etc/claude-op/firewall.nft
# nft prints the account as a name or as a number, and may add "with icmp ..." to a reject.
rules=$(/usr/sbin/nft list chain inet claude_op out)
for rule in 'oifname "lo" tcp dport 8080 accept' 'oifname "lo" reject' 'fib daddr type local reject' \
  'ip daddr \{ 10\.0\.0\.0/8, .* reject' '(meta nfproto ipv6 reject|reject with icmpv6 port-unreachable)'; do
  echo "$rules" | grep -Eq "meta skuid (\"claude-op\"|$uid) $rule( with .*)?$" || { echo "missing rule: $rule" >&2; exit 1; }
done
# tailscaled opens connections as root for any local user who can reach its socket.
if [ -e /run/tailscale ]; then
  getfacl -cp /run/tailscale 2>/dev/null | grep -Eqx "user:(claude-op|$uid):---" \
    || { echo "/run/tailscale lacks the ACL that denies claude-op the tailscaled socket" >&2; exit 1; }
fi
```

Set the ACL first when you follow these steps by hand:
`sudo setfacl -m u:claude-op:--- /run/tailscale`. `harden.sh` does it, and a drop-in for `tailscaled.service` sets it again each time tailscaled
starts. A session that needs a machine on the LAN or the tailnet cannot reach it from here: use the
gateway, or file an `INFER` ticket.

Deleting the table while the service runs (for example `nft flush ruleset` or an `nftables`
restart) removes the rule until the next start of `claude-rc`. Stop `claude-rc` **before** such
firewall maintenance and start it afterwards.

Load the rule once now, before the verification below and before the first start:

```sh
sudo /etc/claude-op/check-firewall.sh && echo "rule loaded"
```

`harden.sh` also installs `claude-op-firewall.service`, which loads the same file at boot before cron
and the network, so that nothing runs as `claude-op` without the rules while `claude-rc` is down. The
script denies the account cron, at and linger, and stops if it already has such jobs.

Verify without sending an inference request. The admin identity must be able to connect to the
backend port (this proves it is listening, so a refusal for `claude-op` means the rule and not a
dead backend), `claude-op` must be refused, and the gateway health URL must answer. Set
`HEALTH_URL` to the gateway's configured health URL (the same value as `gateway_health_url` in
`scripts/service-isolation.sh`). On the M5 the gateway binds its Tailscale address, so use
`http://$(tailscale ip -4):8080/healthz`; loopback only if the gateway binds it. Traffic to the
host's own Tailscale address also leaves through `lo`, so the gateway-port exception covers it.

```sh
#!/bin/bash
set -u
BACKEND=8091
: "${HEALTH_URL:?set HEALTH_URL to the gateway health URL}"
timeout 3 bash -c "exec 3<>/dev/tcp/127.0.0.1/$BACKEND" \
  || { echo "INCONCLUSIVE: backend not listening for the admin user"; exit 1; }
# exit 10 = connected (bad), 20 = refused (good), anything else (timeout, error) = inconclusive
sudo -n -u claude-op /bin/bash -c '
  err=$(timeout 3 bash -c "exec 3<>/dev/tcp/127.0.0.1/$1" 2>&1); rc=$?
  [ $rc = 0 ] && exit 10
  case $err in *"Connection refused"*) exit 20 ;; esac
  exit 30' _ "$BACKEND"
case $? in
  20) ;;
  10) echo "ABORT: backend reachable as claude-op"; exit 1 ;;
  *)  echo "INCONCLUSIVE: probe did not run as claude-op"; exit 1 ;;
esac
sudo -n -u claude-op curl -fsS -o /dev/null "$HEALTH_URL" \
  || { echo "ABORT: gateway not reachable as claude-op"; exit 1; }
echo "loopback OK"
```

The gateway is reachable on purpose; requests through it still need a key and pass admission.
`claude-op` holds no gateway key by default.

### First start and workspace trust

Started without a terminal, `claude remote-control` exits with `Workspace not trusted`
([anthropics/claude-code#53606](https://github.com/anthropics/claude-code/issues/53606)). Do not
start a bootstrap server by hand to answer the prompts (see
[ADR-010](./adr-010-m5-host-security-ownership.md)). Answer them inside the supervised unit
instead: `harden.sh` starts the unit and prints the tail of its console; if it shows the trust or
"Enable Remote Control" question, attach to the unit's own tmux session, answer `y`, and detach:

```sh
sudo -u claude-op env TERM=xterm-256color tmux -L claude-rc attach -t rc   # answer, then Ctrl-b d
```

The session attached to is the unit's, with the unit's settings, firewall precondition and
`ProtectProc`; no second server runs. The unit is defined in the next section; when installing
by hand, install it first. If the prompt cannot be answered inside the unit, stop and file an
`INFER` ticket instead of starting a server another way.

### systemd unit

A system unit (not a user unit) so that a root-run pre-start check can verify the loopback rule.
`/etc/systemd/system/claude-rc.service`:

```ini
[Unit]
Description=Claude remote-control (m5)
After=network-online.target
Wants=network-online.target
[Service]
Type=forking
User=claude-op
Group=claude-op
WorkingDirectory=/home/claude-op/work/gille-inference
Environment=TERM=xterm-256color
ExecStartPre=+/etc/claude-op/check-firewall.sh
ExecStartPre=-/usr/bin/tmux -L claude-rc kill-server
ProtectProc=invisible
ProcSubset=pid
# INFER-604: the shared RC unit is capped (harden.sh writes the same values).
MemoryHigh=7G
MemoryMax=8G
MemorySwapMax=0
OOMPolicy=continue
ExecStart=/usr/bin/tmux -L claude-rc new-session -d -s rc /home/claude-op/.local/bin/claude remote-control --settings /etc/claude-op/rc-settings.json --name m5 --spawn worktree --capacity 3 --no-create-session-in-dir --permission-mode default
ExecStop=/usr/bin/tmux -L claude-rc kill-server
Restart=always
RestartSec=30
[Install]
WantedBy=multi-user.target
```

The `+` runs the pre-start script as root; if loading or verifying the rule fails, the unit does
not start. `ProtectProc=invisible` and `ProcSubset=pid` (systemd 247+) hide other users' processes
and their command lines from the service, so a secret passed in another process's argv cannot be
read with `ps` from a session.

```sh
sudo systemctl daemon-reload && sudo systemctl enable --now claude-rc
sudo -u claude-op env TERM=xterm-256color tmux -L claude-rc attach -t rc   # "Connected"; Ctrl-b d
```

The dedicated socket (`-L claude-rc`) holds only the `rc` session, so when the server exits the
tmux server exits too and `Restart=always` fires. On the default socket another tmux session would
keep the server alive and hide the exit from systemd.

## Operation

- **Status:** `systemctl status claude-rc`; console: `sudo -u claude-op env TERM=xterm-256color tmux -L claude-rc attach -t rc`.
- **Stop or reboot:** with `--no-create-session-in-dir`, stopping the server archives its sessions
  and they are not resumed when it starts again. Finish or hand over work in open sessions before
  `sudo systemctl disable --now claude-rc`, a unit restart or a planned reboot.
- **Update:** Claude Code auto-updates under `~/.local`; restart the unit after a major update.
  These vendor self-updates of the agent binary are part of the installed contract accepted under
  `INFER-540`, not a separate host change. Because a new binary can interpret unchanged settings
  differently, re-run acceptance check 4 (and 5) against the updated binary after a restart and
  before resuming operator work; stop the unit if it fails. Because the unit restarts on its own
  (`Restart=always`, boot), before each operator session hash, without executing anything outside
  the unit, both the executable of the `claude` process running in the unit's cgroup
  (`sudo sha256sum /proc/<pid>/exe`, pid from
  `/sys/fs/cgroup/system.slice/claude-rc.service/cgroup.procs`) and the installed binary
  (`sudo sha256sum "$(sudo readlink -f /home/claude-op/.local/bin/claude)"`). Both must equal the
  digest that last passed these checks. If either differs, restart the unit at a session-safe
  moment and run the behavioural checks inside the unit; record the new digest only if the same
  process (same pid and `/proc/<pid>/exe` digest) ran the checks and still runs after them. If a
  lookup fails or no accepted digest is recorded, block operator work until the checks pass.
  Automatic detection, and whether to pin the version between ticketed upgrades instead, are open
  items tracked in `INFER-561`. Any other change to the unit, its settings or the account is a
  ticketed host change.
- **Re-login:** when the subscription login expires, the owner (not an agent) first checks that the
  installed binary matches the accepted digest above, then runs only `~/.local/bin/claude auth login`
  as `claude-op` (the ADR-010 owner carve-out for install and login; no session), then
  `sudo systemctl restart claude-rc`.
  A running server can outlive its login and then fails at the next start, so `active` is no proof of a
  login. `harden.sh` stops before it changes anything when the login fields are empty.
- **Network loss:** server mode exits after roughly ten minutes offline; the unit restarts it.
- **Removal:** finish or hand over open sessions, base and project alike. Then
  `project-rc.sh remove <name>` for every installed project (see `/etc/claude-op/projects/`),
  because they use `/etc/claude-op` too, and, as the admin user:
  `sudo systemctl disable --now claude-rc`, `sudo rm /etc/systemd/system/claude-rc.service`,
  `sudo nft delete table inet claude_op`, `sudo rm -r /etc/claude-op`, remove only the keys this
  installation added to `/etc/claude-code/managed-settings.json` (compare with the saved copy; if
  the file was absent before, delete it unless other policy was added since),
  `sudo systemctl daemon-reload`, and finally `sudo userdel -r claude-op`. Remove the account last
  so no later account inherits the UID while the rule is loaded.

### Package upgrades and open sessions

The M5 installs security updates by itself (`apt-daily-upgrade`), and needrestart then restarts the
services that still use a replaced library. A restart ends the open agent conversation or a running
queue job, so
[`deploy/needrestart/90-agent-sessions.conf`](../deploy/needrestart/90-agent-sessions.conf) excludes
`claude-rc*` and `agy-rc-*` and
[`deploy/needrestart/90-m5-jobs.conf`](../deploy/needrestart/90-m5-jobs.conf) excludes transient
queue jobs (`m5job-*`, `INFER-682`) from those restarts. The gateway, the model servers and running
evaluations are excluded too, with a limit on how long: [`m5-restart-guard.md`](m5-restart-guard.md). All
other services restart as before, including `m5-jobd.service`. Reboots and `project-rc.sh add` still end
open sessions.

Install (root, restarts nothing), from a checkout at the accepted commit:

```bash
sudo install -o root -g root -m 0644 deploy/needrestart/90-agent-sessions.conf deploy/needrestart/90-m5-jobs.conf /etc/needrestart/conf.d/
sudo needrestart -b -r l   # list only; "Error parsing" means the file is broken
```

That list does not show whether a unit is excluded. `sudo needrestart -r l` (also list only) does:
while an agent uses a replaced library, it is listed under "Service restarts being deferred".

An excluded agent keeps the old library until its next restart. `sudo needrestart -b -r l` lists it
as `NEEDRESTART-SVC: <unit>`. Restart it at a time agreed with the project. Undo by deleting the
file from `/etc/needrestart/conf.d/`.

After an `agy-rc-*` restart the Antigravity page for the old session says "This terminal session has
ended". The unit opens a new Remote Control session on the account's most recently changed conversation
that has any content (`start-agy.sh`, INFER-683; subagent conversations are skipped), and the agent waits there for the next message. Work
that was running in the unit is not restarted. With no such conversation, or if agy exits
within a minute of resuming it, the unit starts an empty one. `journalctl -t agy-rc-<name>` shows which
conversation was chosen. To open another one, type `/resume` in the session.

### Terminal type

Terminals such as Ghostty set `TERM=xterm-ghostty`, which the M5 has no terminfo for, so tmux
refuses with `missing or unsuitable terminal`. Use `export TERM=xterm-256color` in that shell. (An
unprivileged `tic` installs the entry only for the user who runs it; a system-wide entry is a root
change.)

## Acceptance

The installation is accepted only when all of these hold:

1. OS boundary check prints `boundary OK`.
2. The firewall checks in `harden.sh` print `loopback OK` and `egress OK`. On a host with IPv6,
   `sudo -u claude-op curl -6 --max-time 5 https://api.anthropic.com/` fails.
3. `/etc/claude-code/managed-settings.json`, `/etc/claude-op/rc-settings.json` and
   `/etc/claude-op/firewall.nft` are `root:root 0644`, `/etc/claude-op/check-firewall.sh` is
   `root:root 0755`, and `claude-op` cannot write any of them.
4. From a project thread, a session on the host asked to `Edit` an existing harmless file in its
   worktree waits for approval in the app, also with a conflicting project-scope `allow` rule for `Edit`
   present in the checkout; a session cannot be started in an auto or bypass mode; a harmless
   project hook (for example one that touches a file under `/tmp`) does not run.
5. `Bash(curl *localhost*)` and `Bash(curl *127.0.0.1*)` are refused by Claude Code.
6. After `sudo systemctl restart claude-rc` the host reappears as a Remote Control environment.
7. Stop `claude-rc`, temporarily rename `/etc/claude-op/firewall.nft`, and confirm
   `sudo systemctl start claude-rc` fails; restore the file and confirm it starts and
   `sudo nft list table inet claude_op` shows the rules.
8. As `claude-op` inside a session, `ps -eo user= | sort -u` prints only `claude-op` (user names
   only, never command lines).

Deployment status and dated evidence are recorded in the operations tracker, not here.
