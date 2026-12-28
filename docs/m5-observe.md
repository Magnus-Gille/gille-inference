# M5 host observer (INFER-594)

A read-only, root-owned collector that lets agents see what runs on the M5 without the owner
pasting commands. Agents otherwise cannot see other accounts' processes: `claude-op` runs with
`ProtectProc=invisible` (INFER-540) and remote shells are deliberately constrained, so model
servers started outside the gateway and llama-swap, and the memory pressure they cause, would
stay invisible to the security owner (ADR-010).

It **observes only**. It never stops, kills, renices or reconfigures anything. Stopping a process
stays an owner action (ADR-010).

## What it collects

`m5-observe.timer` runs `m5-observe.service` about once a minute. Each run writes, under
`/var/lib/m5-observe/`:

| File | Content |
| --- | --- |
| `snapshot.json` | Full snapshot, schema `m5-observe/v1` (below), including `summary_text`, the text report of the same run. |
| `snapshot.txt` | The same as a short text report (`collect.py --show` prints it). |
| `history.jsonl` | One compact line per run (memory, swap, GTT, unsupervised processes ≥ 256 MiB, alert keys); last 2880 runs ≈ 2 days. |
| `alerts.jsonl` | Alert transitions, one line when an alert is raised and one when it clears (written before the alert state, so an interrupted run repeats a transition rather than losing it). |

The snapshot contains:

- **processes** worth seeing: RSS ≥ `heavy_rss_mib` (1 GiB), any watched program (llama-server,
  python, node, claude, …), any GPU user, any listener, and login/tmux processes ≥ 64 MiB. For each:
  pid, ppid, user, start time, RSS, swap, systemd unit from the cgroup, origin, `oom_score_adj`,
  per-process GPU memory from DRM fdinfo, listening sockets, executable, and a **content-free
  command summary** (`cmd`): program name, typed diagnostic flags for known model servers and tmux
  (integers for port, GPU layers, context, threads, parallel; the bind address only as an IP
  literal without an IPv6 zone; the model only as a `.gguf` base name; a tmux socket name; operands
  of free-text or credential options such as `--prompt` or `--api-key` are skipped unread), a script base name when an
  interpreter runs a script file, and the argument count. Any value the secret scan flags is
  dropped too. Nothing else from the command line is stored.
- **origin**: `system-unit`, `login-session` (ssh or console, with the session's remote host),
  `tmux` (`tmux-spawn-*` scope), `user-manager`, `container`.
- **supervised**: the process runs in a *system* unit (`/system.slice/<unit>`) whose name matches
  `supervised_units` in `/etc/m5-observe/policy.json`; a user-manager unit with the same name is
  not supervised.
- **listeners** from `/proc/net/{tcp,udp}{,6}` mapped to every process holding the socket
  (`holders`; the serving process is preferred over pid 1), with scope
  `loopback`, `tailnet`, `all` or `lan-or-other`.
- **memory** (MemAvailable, swap), PSI pressure, load, **GPU** VRAM/GTT/busy per card.
- **oom_kills**: the last 20 kernel OOM kills (host-wide and memory-cgroup; every kill in the
  window still drives its alert, count in `oom_kills_in_window`) in the last 24 h across reboots,
  with victim, uid, cgroup/unit and anon RSS. If the journal cannot be read, active OOM alerts are
  kept and an `observer` alert says so.
- **jobs**: the heavy-job queue ([`m5-jobs.md`](m5-jobs.md)) from its public ledger: running and
  waiting entries (project, reserved GiB, times) and why the first one waits. `status` is `absent`
  when the queue is not installed, `stale` or `error` when the ledger cannot be used.
- **evals**: the eval queue (`deploy/evals-runner`, INFER-753): plans that run or wait in the
  runner's order (name, `replay` or `model-test`, state, times), whether the queue is paused, and
  `planned`: one-time `systemd-run --on-calendar` timers that run `m5-evals pause` or `resume`
  (`null` when the timers could not be read, or a switch is set without one readable time, such as
  with `--on-active`). A plan marked running without a live runner is `waiting`. Finished plans,
  arguments, results and failure reasons are left out; a plan name over 80 characters or that looks
  like a credential is shown as `?`. `status` is `absent` when the runner is not installed and
  `error` when its queue cannot be read, for example when the image is not mounted or more than 2000 plan files, finished ones included, lie in it.
- **sessions** (logind's state files in `/run/systemd/sessions`, what `loginctl show-session` reports), **tmux servers**, **cron** entries (a validated schedule and the program name only,
  paused `#PAUSED…` lines marked), enabled **user-manager units** per home.

Alerts (also logged to the journal as `m5-observe raised|cleared …`):

| Kind | When |
| --- | --- |
| `unsupervised_process` | outside supervised units and ≥ 1 GiB, or a watched program ≥ 256 MiB, or a GPU user not in a system unit, or a listener from a user session that `approved_listeners` does not name. RSS in a unit with its own budget is judged by `unit_rss_budget` instead. **Critical** when a GPU user is not in a system unit, or a model server (llama-server, llama-cli, llama-bench, llama-swap, ollama, vllm, gufo, loom-serve) reaches `critical_model_rss_mib` (4096) |
| `unit_rss_budget` | a unit in `unit_rss_budgets` uses more RSS in total than its budget |
| `exposed_listener` (critical) | a user-session process listens on the tailnet, LAN or all addresses |
| `tailscale_serve` (critical) | from `m5-host-guard`'s content-blind `/run/m5-host-guard/tailscale-serve.json` (port numbers + mode tokens only, zero hostnames/IPs/backends, so `m5-observe-collector.apparmor` keeps zero socket and zero `/var/lib/tailscale` access): any Tailscale Funnel port, or any Tailscale Serve port outside `approved_tailscale_serve_ports` (bypasses nftables) |
| `restart_overdue` | from `m5-restart-guard`'s `/run/m5-restart-guard/state.json` (INFER-681): a service that needrestart leaves running has used replaced libraries, or a reboot has been pending, for more than 7 days ([`m5-restart-guard.md`](m5-restart-guard.md)) |
| `secret_in_argv` | any process, supervised or not, carries a secret-looking argv value (only the count is kept; the value is readable by every local user through `/proc`) |
| `observer` | the policy file has invalid keys (ignored), the journal could not be read, or `tailscale-serve.json` is stale/malformed/error, missing or tailscale-absent while serve ports are approved or alerts are active (keeps prior `tailscale_serve` critical alerts marked unverified, INFER-635); **critical** `isolation` when the collector runs without its AppArmor profile in enforce mode or could open another process's memory or environment (INFER-631). Also when an installed `m5-restart-guard` publishes no usable state, or has not listed services for a day |
| `memory` | MemAvailable below `mem_available_min_gib` (16) or swap above `swap_used_max_pct` (50 %) |
| `oom_kill` (critical) | a kernel OOM kill inside the window |

## Privacy boundary

- Command lines are never stored. Only the typed `cmd` summary is kept (above). The argv (up to
  8192 arguments, first 4 KiB of each, iterative and bounded) is scanned in memory for
  secret-looking values (values of `--api-key`, `--token`,
  `-H`/`--header`, `--password` and similar flags; `NAME=value` with KEY, TOKEN, SECRET, PASSW,
  AUTH, BEARER, COOKIE or CREDENTIAL in the name; URL userinfo and key/token query parameters;
  known token shapes and long opaque tokens) only to count them for `secret_in_argv`;
  `argv_scan_complete: false` marks a command line too long to scan fully. Regression
  test: `tests/m5-observe.test.ts`. A bare lowercase git SHA or sha256 (40 or 64 hex characters: a
  container id, an image digest, a content-addressed directory) is not counted in these forms only:
  a component of an absolute local path, after `sha256:`/`sha1:`, or a word on its own that follows
  no option or one of a short list (`DIGEST_OPTS`, such as `--commit` and `-id`). It always counts
  in a remote URL and where the token or the word before it names a credential. A hex key passed as
  a bare positional argument without such a name, as the lone operand of a listed option (`-u`,
  `-c`), or as a component of a local-looking path (a webhook path) is missed.
  Published names keep the strict rule and stay `REDACTED`.
- Process, unit, cgroup and executable names are reduced to vetted labels (other characters
  become `?`, systemd `\xNN` escapes are decoded first, and any known credential prefix such as
  `sk-`, `hf_`, `ghp_` or this gateway's `hs_…_` keys, or a long opaque token, becomes `REDACTED`
  wherever it appears in the name) before they enter the snapshot, alert text or the journal.
  Published base names (program, script, model, socket, cron program) are dropped when they carry
  one. `exe` is the executable's file name only.
- The unit hides the host's secret stores (`/etc/gille-inference`, `/var/lib/gille-inference*`,
  `/root`, `/etc/shadow`, sudoers, `/etc/ssh`) with `InaccessiblePaths=`, although its read
  capability could otherwise reach them.
- Home directories are enumerated without following symlinks (only enabled user-unit names).
- Process environments are never read. Cron lines keep only schedule and program base name;
  environment assignments in crontabs are skipped, and an interpreter running inline code
  (`python3 -c …`) is reported as the interpreter alone.
- No prompt, response or owner log content is read. The snapshot is still host-sensitive (process
  names, paths, ports, tailnet addresses of ssh peers), so it is readable only by the readers below,
  not by every local user.

## Who can read it

`/var/lib/m5-observe` is `m5-observe 0750`; a POSIX ACL gives read-only access to each reader in
`READERS` (default `claude-op gille-gateway magnus`). `claude-op` keeps its single group, which
`deploy/claude-op/harden.sh` checks. `install.sh verify` proves each reader can read and none can
write, and that an unlisted account (`nobody`) cannot read.

- **On-box Remote Control** (`claude-op`): `cat /var/lib/m5-observe/snapshot.txt` or read
  `snapshot.json`.
- **Owner on the Mac**: `ssh m5 cat /var/lib/m5-observe/snapshot.txt`.
- **Owner on the M5**: `npm run op -- host` in `~/repos/gille-inference` prints the text report with
  its age; `host alerts [lines]`, `host history [lines]` and `host full` print JSON. It uses the same
  code as the `host_snapshot` tool below, but needs no gateway, key or sudo. It exits 1 when there is
  no snapshot, when it is older than 300 s, or when the requested log is missing, stopped or has gaps.
- **Owner in a browser**: the gateway page `/host` (INFER-601), with a minted owner key of scope
  `agent` or `admin`. The page itself holds no data; it reads `GET /ops/host`, a fixed selection of
  the snapshot, `alerts.jsonl` and `history.jsonl` (worst sample per 10 minutes over 48 h). Missing
  or stopped files are named on the page and never shown as "no alerts". "Laddade modeller" comes from the
  gateway itself, not from the observer (INFER-376).
- **Cloud threads and any MCP client with an owner key**: the gateway MCP tool `host_snapshot`
  (`view`: `summary` text report, `full` JSON, `alerts`, `history`; `lines` for the last two). It
  is visible to a minted owner key with scope `agent` or `admin`, and to an owner-consented
  connector sign-in (such as the claude.ai connector) whose OAuth grant id, from
  `homeserver oauth list`, the operator lists in `HOMESERVER_HOST_SNAPSHOT_OAUTH_GRANTS`
  (comma-separated, exact match). A listed grant keeps the same access whatever its backing key's
  owner scope (not `monitor`/`render`), so `keys restrict` never adds access; a bare `ask` key
  never gets it. It reads
  only `HOMESERVER_HOST_SNAPSHOT_DIR` (default `/var/lib/m5-observe`), refuses an unknown schema,
  marks a snapshot older than 300 s as stale, and holds at most 2 calls at once until their
  responses are sent. `alerts` leaves out transitions newer than the snapshot it returns. `summary` is the
  `summary_text` of the same `snapshot.json`. `alerts`/`history` read the logs backwards in bounded
  chunks and return `log_status` (`ok`, `partial` when records were skipped or the read cap was
  reached, `absent`, `unreadable`); history also reports `newest_sample_age_seconds` and
  `history_stale`.

## The unit's boundary

The service runs as the dedicated system account `m5-observe` (no login shell, no home, not root).
Its only privileges are the ambient capabilities `CAP_DAC_READ_SEARCH` and `CAP_SYS_PTRACE`, to
read other users' `/proc/<pid>/fd` and the cron spool, and the `systemd-journal` group (granted by
the unit, not the account) for kernel messages. As a non-root account it cannot make privileged
service-manager or other system-bus calls. It also has `NoNewPrivileges`, `ProtectSystem=strict`
with only its `StateDirectory` writable, `ProtectHome=read-only`, no network (`IPAddressDeny=any`,
no socket family at all, `RestrictAddressFamilies=none`), a `@system-service` syscall filter, 25 % CPU, 256 MB memory and
idle I/O, and its AppArmor profile grants no write in `/proc` (below; `/proc` is not mounted read-only because systemd writes `/proc/self/attr` to attach the profile). It must not get `PrivateNetwork` (it reads the host's `/proc/net`) or `ProtectProc`.

**Memory isolation (INFER-631).** `CAP_SYS_PTRACE` on its own would also pass the kernel's
attach-mode checks: reading any process's memory (`/proc/<pid>/mem`, `process_vm_readv`), taking
its descriptors (`pidfd_getfd`), and walking `/proc/<pid>/root/…` into another mount namespace
past every `InaccessiblePaths=` mask. That would include the notifier's Ratatoskr key while it
runs. The unit therefore requires the AppArmor profile `m5-observe-collector`
(`deploy/m5-observe/m5-observe-collector.apparmor`, installed to `/etc/apparmor.d/`, loaded in
enforce mode). The unit has `AppArmorProfile=` without `-`, so it does not start without the profile, and
`ConditionSecurity=apparmor`, so on a boot without AppArmor (where systemd would ignore the profile) the
collector is skipped rather than run unconfined; the notifier then reports the observer as stale. `install` also requires `apparmor.service` to
be enabled (it reloads `/etc/apparmor.d` at boot; the unit has `Wants=`/`After=` on it).

- **What the profile allows:**
  - `ptrace (read)` only, which covers fd links, fdinfo and exe (PTRACE_MODE_READ); `trace` is
    denied;
  - broad reads, minus `/proc/*/{mem,environ,pagemap,root,cwd,map_files}` and the secret stores
    (mirrored as deny rules), and the crash-dump stores (`/var/crash`, `/var/lib/systemd/coredump`,
    `/var/lib/apport/coredump`), since a dump holds the crashed process's memory;
  - writes only to its state directory;
  - no network and no socket of its own (only the inherited journal stream).
- **No notifier core dump:** `m5-observe-notify.service` has `LimitCORE=0` (checked by verify), and
  `notify.py` makes itself non-dumpable (`PR_SET_DUMPABLE` 0, read back) before it reads the
  credential, refusing to read it otherwise. So a crash does not hand the Ratatoskr key to a piped
  core handler either.
- **Other mount namespaces:** the profile has no `attach_disconnected`, so a path there has no
  name and is refused.
- **Second layer:** `SystemCallFilter=~ptrace process_vm_readv process_vm_writev pidfd_getfd`.
- **Startup gate:** `collect.py` reads its own label before it scans anything and exits 3 without
  collecting unless it is `m5-observe-collector (enforce)`, alone or stacked only with `unconfined`
  (the M5's kernel 7.0.0-48 with systemd 259 reports `m5-observe-collector//&unconfined (enforce)`;
  a stack confines by the intersection of its members). A profile reloaded in complain mode
  therefore stops collection, and the stale snapshot is pushed as `observer-stale`.
- **Refused or capped fd scans:** a process whose fd list or links are refused, or whose scan hits
  `MAX_FDS` (and, for listener alerts, a socket table that is unreadable or cut), keeps the listener and process
  alerts it had while it lives, at no lower severity, marked "(unverified: fd scan refused)". So
  the notifier never sends `cleared` on missing evidence. A carried listener alert also needs its
  endpoint still in the socket table (readable without fd access), or, when every socket behind it
  was resolved (`inodes`), one of those sockets; after any partial or capped scan, or a socket table cut at its read limit, the set is marked
  incomplete (`inodes_truncated`) and only the endpoint counts. The same process means the same pid and
  start time (listener alerts store the owner's start as `pid_start`). A raised `isolation` alert
  likewise stays, marked unverified, until a run proves the boundary again (`isolation.ok`, and
  when a notifier process was the one opened, a refused probe of an `m5-notify` process; `install.sh
  probe` provides one on demand). `isolation.ok` is true only when every
  probed target refused both opens and kept a resolvable fd list.
- **Self-check on every run:** the collector opens, and never reads, `/proc/<pid>/{mem,environ}`
  of pid 1 and of every `m5-notify` process. It records its own label, the results and whether
  the same targets' fd lists stay readable and resolvable in the snapshot field `isolation`. If it is not
  confined, or an open succeeds, it raises the critical `isolation` alert, which the notifier
  pushes.
- **`install.sh verify`** (read-only): requires the reviewed profile, enforce mode, the unit's
  attachment and a last snapshot showing pid 1 refused. It compares the profile *file* with `<sha>` and the loaded
  profile's name and mode; it cannot attest which policy bytes the kernel holds. `probe` reloads the
  reviewed profile first (after checking the installed collector and units against `<sha>`), runs
  its active probe, and only then the full verify against the fresh snapshot. **`install` and `install.sh probe`** also start a `sleep` as `m5-notify` (transient `m5-observe-isolation-probe.service`), run
  the collector and requires that pid's memory and environment to be refused while its fd list
  stays readable.
- **CI:** `.github/workflows/m5-observe-isolation.yml` proves the same on a real kernel. It runs
  the real installer, a hostile copy of the unit that must fail at every route, and a control
  copy without the two layers that must succeed.
- **Cost:** a process whose own AppArmor profile does not grant `readby` to the collector (for
  example a `docker-default` container) cannot have its fd list read. Its listeners and GPU
  memory are then not attributed. The snapshot counts these processes under
  `isolation.fd_denied` instead of hiding them.
The argv secret scan is linear in the size of the command line.

## Owner push for critical alerts and lasting warnings (INFER-616, INFER-601)

The collector stays network-free. A separate oneshot, `m5-observe-notify.timer` →
`m5-observe-notify.service`, runs `notify.py` about once a minute.

- **Boundary:** it runs as account `m5-notify`, with no capabilities, and its network is limited
  to localhost and the tailnet. It reads `snapshot.json` through the same read-only ACL as the
  other readers. Each run sends the owner at most one message through Ratatoskr's authenticated,
  tailnet-only `/api/send` endpoint, the same channel as the autonomy hook.
- **What is sent:** the snapshot's critical alerts are diffed against what was already sent
  (`/var/lib/m5-observe-notify/state.json`). A critical alert not sent yet is pushed, including
  one first raised as a warning that has since become critical. A sent alert that has left the
  snapshot is pushed as `cleared`, once it has been gone for 10 minutes. One message holds at most 10 lines
  and 3000 bytes; only the alerts that fit are recorded as sent, and the rest go out on the next
  run (INFER-624), so a burst is delayed, never dropped. New criticals go before clears; a
  pending clear stays in the state and is sent later (the state keeps up to 4000 keys, or 2000
  old ones while the alert list is truncated). A key repeated in one snapshot is sent once. A critical deferred by the limit is kept in the
  state (`pending`) and delivered on a later run even if it cleared meanwhile, marked
  "(cleared since)" (only a complete snapshot can say that; a truncated one never does). The queue
  drains first, in the order it was filled, before new criticals; it keeps up to 2000 alerts and
  512 KiB of state, older ones first, and any newer ones past that are counted in the message as not
  kept. A failed send marks nothing as sent but still queues every critical it saw (after the first
  delivery; before it, no state is written, so the install's delivery proof holds); criticals that
  did not fit the queue then are counted and reported in the next delivered message (the count is
  of reports: one alert rejected on several failed sends counts once per attempt). If that retry queue
  cannot be saved either (a full disk), the journal says so. A queued critical that the current
  snapshot lists only as a warning is sent marked "(now below critical)".
- **Flapping alerts (INFER-601):** the owner is told `cleared` only when the alert has been gone for
  10 minutes (`CLEAR_AFTER_S`). One that comes back sooner sends nothing, so the last message
  ("critical") stays true. One that comes back later than that is pushed as critical again, also when no run
  in between saw it end. Both this and the 30 minutes below are timed by when the snapshots were taken, so
  an old snapshot read again proves nothing new. The timers are in the state (`gone`, at most 200 keys; past that, or when
  the state is over three quarters of its 1 MiB limit, a clear goes out at once). `observer-stale` clears at once: it already takes 5 minutes to be raised.
- **Lasting warnings (INFER-601):** a warning that has been listed for 30 minutes (`WARN_AFTER_S`) is
  pushed once as `warning for over 30 min: …`. Dips shorter than 10 minutes do not restart the wait. At most
  one digest of warnings is delivered per hour, only when no critical or clear is waiting; what does not
  fit is counted and not repeated. A warning that has lasted long enough is kept (`digest` in the
  state) until it is delivered, also when it ends before that. The end of a warning is not pushed. At most 200 warnings are
  followed at a time (`warn` in the state).
- **Why a diff, not a log:** there is no log cursor, so a torn read, a log rewrite or a clock step
  cannot skip an alert. A critical that appears and clears between two runs (about a minute) is
  not seen. A critical that dips back to a warning stays "sent" until it disappears, so a value
  hovering at a threshold is pushed once, not every minute. A truncated alert list clears nothing.
  A model server run inside an interpreter (`python -m vllm`) is critical only through its GPU use.
- **Stale snapshots:** a snapshot more than 5 minutes off the clock is not used to raise or clear
  anything. Once the notifier has state, a missing or stale snapshot is itself pushed once as a
  critical `observer-stale` alert, so a dead observer is not silent. Queued criticals and the
  count of lost ones still drain while the observer is down; nothing is marked cleared and no sent
  history is trimmed then. A fresh snapshot re-arms the observer-down alert even while its
  "cleared" line still waits behind a backlog. At the truncation cap, an alert delivered on a
  truncated run without being listed keeps its sent record (the state's `hold`, up to 2000 keys)
  until its "cleared" line is sent or a complete snapshot lists it again. A key that was listed
  when sent and is later left out of a truncated list has no such protection: past the cap the
  oldest such keys go first, and their "cleared" line can be lost.
- **First run:** the first run (no state) always sends a message, even when nothing is critical,
  so installing it proves the credential and the sandboxed route. On a reinstall `install` creates
  a `reinstalled` marker in the state directory (as `m5-notify`, without following links); the next
  run then sends "notifier reinstalled" together with any owed clears, and removes the marker only
  after that message was accepted. The sent state survives, so no owed `cleared` is lost
  (INFER-624). A symlinked state directory or a failed marker turns only the notifier off (exit 4).
  `verify` reads `state.json` as `m5-notify` with `O_NOFOLLOW`, requires a regular file holding
  valid state, and requires the marker to be gone.
- **Content:** only the observer's own alert text: program, pid, user, unit, address and port. It
  never includes argv values or other content. A message has at most 10 lines and 3000 bytes.
- **Delivery:** at least once. The state advances only after Ratatoskr accepts the message, so a
  failed send is retried on the next run. Redirects are refused, so the key is never resent.
- **Credential:**
  - It lives in `/etc/m5-observe/notify.env` (root 0600) and reaches the unit only through
    `LoadCredential`. The file holds only `RATATOSKR_SEND_API_KEY`, `RATATOSKR_OWNER_CHAT_ID` and
    optionally `M5_OBSERVE_NOTIFY_URL` (default `http://huginmunin:3034/api/send`, set by hand only).
  - When the file is absent, `install` copies just those lines from `NOTIFY_ENV_FROM`. The default
    source is the gateway's system-service env file `/etc/gille-inference/gateway/gateway.env`.
  - The copy happens before anything is stopped. If the lines are missing, `install` changes
    nothing.
- **Failures:** a notifier failure after the observer's files are replaced (account, credential
  file, drop-ins, a first send that was not delivered, verify) disables only the notifier. `install` then exits 4 with
  `NOTIFIER OFF`, and the observer keeps running.
- **Collector isolation:** the collector unit hides `notify.env`, the notifier's state and
  `/run/credentials` from its read capability. Its AppArmor profile keeps it out of the
  notifier's memory, environment and mount namespace (INFER-631, see the unit's boundary above).
- **Check without sending:**
  `sudo -u m5-notify python3 -I /usr/local/libexec/m5-observe/notify.py --dry-run --state /tmp/x`.

## Install, verify, remove (owner, as root)

Never run the installer from the worktree as root. Copy it out of the accepted commit into a
root-owned file, then name the full SHA and the checkout:

```bash
cd <checkout> && git fetch origin && git checkout --detach <sha>
git --no-replace-objects cat-file blob <sha>:deploy/m5-observe/install.sh | sudo tee /root/m5-observe-install.sh >/dev/null
sudo bash /root/m5-observe-install.sh install <sha> "$PWD"  # install, first run, verify, print the first report
sudo bash /root/m5-observe-install.sh verify <sha> "$PWD"   # re-check files, units, account, ACL and freshness
sudo bash /root/m5-observe-install.sh probe <sha> "$PWD"    # active isolation probe (transient m5-notify process + one collector run)
sudo bash /root/m5-observe-install.sh remove                # stop, remove units, collector and snapshots
```

`remove` stops the collector, then deletes its unit files before it checks that the collector's
cgroup is empty and unloads the profile, so nothing can start a new collector in between (a
`systemctl mask --runtime` cannot override a unit in `/etc/systemd/system`). It also refuses to
unload the profile while any process anywhere still runs under it (this covers a collector left
by an earlier, interrupted remove). If a process remains, it stops with the units gone and the
profile loaded.

Only one `install`, `verify`, `probe` or `remove` runs at a time (`flock` on
`/run/m5-observe-install.lock`; a second one aborts). The installer refuses to run unless its own bytes equal the commit's copy, it is root-owned and it
lies outside the checkout. The checkout must be root's or the invoking owner's (never an agent
account's, such as claude-op's), and files are read with `git cat-file blob`, never `git show`. Every installed file is read from the commit itself (`git show <sha>:…`),
never from worktree bytes. Both units must load from `/etc/systemd/system` with no pending
daemon-reload. `install` creates the `m5-observe` account when missing, refuses an existing policy file
with invalid keys before changing anything, and disables the timer again if the post-start
verification fails.

`install` first disables the timer and stops the service of a previous install, and refuses to
start anything if a drop-in exists for the service or timer. It keeps an existing `/etc/m5-observe/policy.json` (and says when it differs from the
checkout). Edit that file to add a supervised unit, e.g. a new `claude-rc-<name>.service` is
already covered by `claude-rc*.service`. Requires the `acl` package.

## Tuning

`/etc/m5-observe/policy.json` keys: `supervised_units` (fnmatch on the unit name),
`heavy_rss_mib`, `watched_comms`, `watched_rss_mib`, `critical_model_rss_mib`, `mem_available_min_gib`,
`swap_used_max_pct`, `oom_window_hours`, `history_lines`, `approved_listeners`, `unit_rss_budgets`. Each key is checked for type and
bounds; an invalid or unknown key is ignored (its default stays) and raises an `observer` alert.

- `approved_listeners`: `{"user", "unit", "ports"}` entries for TCP listeners on loopback that the
  owner has approved. They match only a process of that user directly in that service of the user's
  own manager (`app.slice/<unit>`). Names are exact, without patterns, so transient `podman-*.scope`
  units cannot be listed. Any other port, unit, user or address still alerts. Add an entry only
  for a listener the owner knows.
- `unit_rss_budgets`: `{"unit", "rss_mib"}` entries for system units. The unit's processes are summed
  (shared pages count once per process) and compared with the budget instead of the global RSS
  thresholds. A model server still becomes critical at `critical_model_rss_mib`.

One invalid entry voids its whole list, so a typo adds alerts and never hides one.

A unit or user name that looks like it holds a credential is refused, since the policy is published in
the snapshot.

**Applying a changed shipped policy.** `install` keeps the policy file on the host. After
`install <sha>`, compare it with the shipped one, and if it holds no local changes, replace it:

```bash
( set -e   # the live file is only replaced by a complete copy the installed collector accepts
  new=$(mktemp -d); mkdir -p "$new/etc/m5-observe"
  git --no-replace-objects cat-file blob <sha>:deploy/m5-observe/policy.json >"$new/etc/m5-observe/policy.json"
  python3 -I /usr/local/libexec/m5-observe/collect.py --root "$new" --check-policy
  sudo install -o root -g root -m 0644 "$new/etc/m5-observe/policy.json" /etc/m5-observe/policy.json.new
  sudo mv -f /etc/m5-observe/policy.json.new /etc/m5-observe/policy.json
  sudo cmp "$new/etc/m5-observe/policy.json" /etc/m5-observe/policy.json
  sudo bash /root/m5-observe-install.sh verify <sha> "$PWD" && echo "policy applied and verified" )
```

In that order: a collector from before INFER-603 reports the two list keys as invalid, and its
installer refuses a policy file that has them. To roll back past it, remove the two keys first.

## Limits

- One sample a minute: a process that lives and dies between runs is only visible if it was
  OOM-killed (journal) or bound a port during a run.
- Sockets in other network namespaces (rootless containers) are not mapped.
- Processes confined by their own AppArmor profile without `readby` for the collector (such as
  docker containers) have no fd scan: counted in `isolation.fd_denied`.
- It is not an enforcement layer. Limits on servers outside the gateway are a separate ticket.
