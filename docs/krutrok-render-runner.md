# krutrok render runner on the M5 (INFER-560)

## Decision

The krutrok project (Godot/Blender game) asked for unattended Claude Code on the M5 so heavy
Blender renders and builds could run without the owner approving each command. The request came
from outside this repository and is treated as untrusted input.

**Decided 2026-12-09: no unattended agent on the M5 host, and no change to the host-wide Claude
Code managed settings.** Instead:

1. **Heavy renders and builds** run through a narrow, sandboxed job runner. krutrok's agent works
   wherever it already runs unattended (for example a cloud session), pushes a job file to its own
   repository, and collects the result from a GitHub prerelease. The M5 executes only that job, as
   an identity with no sockets, no devices, no home and no token, under memory, disk, CPU and time
   limits.
2. **Interactive work as `krutrok`** stays possible under the same approval policy as `claude-op`
   (every non-read-only command waits for the owner), optionally through a Remote Control server
   the krutrok project can open sessions on. Before that, `krutrok` must have an egress rule:
   internet and the configured DNS resolvers only, so it can never reach the model backend around
   gateway admission and the GPU lease, the gateway itself, or other hosts on the LAN or tailnet.

`/etc/claude-code/managed-settings.json` (managed-only rules and hooks, auto and bypass modes
disabled, deny rules) stays exactly as INFER-540 installed it.

### Alternatives considered

| Option | Verdict |
| --- | --- |
| Relax managed settings (allow rules, auto or bypass mode) | Rejected. The file is host-wide; any relaxation also applies to `claude-op` and every other account, and an agent with free shell is a much larger surface than a render job. |
| Per-user managed settings for `krutrok` | Not available: Claude Code's managed settings apply to the whole machine. A per-user exception would mean editing that file, which is the option above. |
| Unattended Claude as `krutrok` in a container or VM on the M5 | Rejected for now. It still puts an agent with arbitrary shell, the krutrok token and outbound network on the inference host, for a need (run Blender/Godot) that a fixed job runner meets. |
| Stay entirely in the cloud | Remains the default for everything except heavy renders and builds. |
| Sandboxed job runner (chosen) | Arbitrary job code still runs, but only inside a systemd sandbox whose properties the runner verifies before every run, with no credentials and no sockets. |

## Trust model

- Anyone who can push to the krutrok repository's `render-queue` branch can run code on the M5's
  CPU inside the sandbox. That is the same group that can already change krutrok itself.
- Job content (the repository at the given commit, its `.blend` files, Python and Godot scripts)
  is untrusted code. The boundary is the OS identity, the systemd sandbox and the fixed-size spool
  filesystem, not validation.
- Job output is untrusted data. The publishing side (which holds the token) reads it only while
  the run unit is inactive, only through `O_NOFOLLOW` descriptors, never follows links, caps sizes,
  takes the commit from its own record and sanitizes the status before it builds release notes.
- At most one job's files exist in the writable output spool at a time: the next job starts only
  after the previous result is published. When a job ends, the runner kills every remaining
  process in the unit's cgroup and then deletes anything the job created outside its own output
  directory, before it writes the completion record. If a run ends without that step (host restart,
  unit stop), the next run keeps no result from any unpublished directory, only a failure record.
- The run holds a lock in the queue directory for its whole duration, and sync reads finished
  output only while it holds the same lock, so output never changes while it is being published.
- Publication stages the assets once and keeps them until GitHub reports every asset with the
  same SHA-256 digest; a retry uploads the same bytes, stale runner assets are replaced, and a
  release for another commit is never touched. Staging failures (for example a full spool) keep the
  output for a later retry.
- Nothing in the runner talks to the gateway, the model backend, the GPU lease or Claude Code.

## How it works

| Unit | Identity | Does | Sandbox highlights |
| --- | --- | --- | --- |
| `krutrok-render-sync` (every 5 min) | `krutrok` (fine-grained token for `Magnus-Gille/krutrok` only) | Lists `render-jobs/*.json` on the queue branch, validates each new id once, downloads the commit tarball, extracts regular files only, publishes finished or rejected jobs as prerelease `render-<id>`, cleans up | Unit IP filter denies loopback, link-local, private LANs and the tailnet (only the configured DNS resolvers are allowed), on top of the `krutrok` egress rule; home read-only; gateway, owner and `claude-op` paths inaccessible; 1 GiB memory |
| `krutrok-render-run` (every minute) | `krutrok-job` (system user, no home, no shell, no token) | Runs at most one queued job with Blender (`--background`) or Godot (`--headless`) | `RestrictAddressFamilies=none` (no IP and no Unix sockets) and a private `/run`; `PrivateDevices` (no `/dev/dri`, `/dev/kfd`: CPU only); `ProtectHome=yes`; read-only system; writes only to the output spool; 4 GiB tmpfs `/tmp`; `MemoryMax=12G`, swap 0, `OOMScoreAdjust=1000`; `CPUWeight=idle`, idle I/O; 255 min hard stop |
| `krutrok-egress` (boot) | root | Loads the nftables rule for `krutrok`: DNS to the configured resolvers, otherwise only non-local, non-private destinations, for new and existing connections alike | `krutrok-render-sync` requires it |

Before anything else each command runs a **selfcheck** and refuses to run unless it is inside its
own unit, not root, and the protected paths are inaccessible. `run` additionally requires that no
socket family can be opened, no GPU device node or host `/run` is visible, and its cgroup
`memory.max` is at most `job_memory_bytes` with `memory.swap.max` 0. `sync` requires that a
loopback connect is blocked by the unit IP filter (unfiltered loopback always answers at once).

The spool (`/var/lib/krutrok-render`) is its own 64 GiB ext4 image, so job output can never fill
the host disk. Inside it, the watchdog stops a job whose whole workspace (copy of the source,
intermediates, result, log) exceeds 16 GiB. A source is fetched only if the spool still has room
for it plus one run and its publication, so accepted sources can never block every run.

### Protecting inference

- **GPU:** jobs cannot open the GPU at all, so they never compete with the serial GPU or need the
  lease. GPU rendering is out of scope; it would need the maintenance-window lease, which fences
  all inference, and a new owner decision.
- **Memory (unified with the GPU):** a job starts only if `MemAvailable` is at least the job cap
  plus a 16 GiB host reserve, and is killed if `MemAvailable` drops below 8 GiB while it runs.
  Its cgroup cap is 12 GiB and it is the first OOM victim. A refused start leaves no trace and is
  retried on the next tick.
- **CPU and I/O:** idle weight and idle I/O class, so inference and the gateway always win.
- **Disk:** fixed-size spool filesystem; the host keeps its free space.

### Job file (written by krutrok)

Push `render-jobs/<id>.json` to the `render-queue` branch of the krutrok repository:

```json
{
  "version": 1,
  "id": "intro-scene-0001",
  "commit": "<full 40-character commit SHA of krutrok>",
  "tool": "blender",
  "args": ["scenes/intro.blend", "-E", "CYCLES", "-o", "{out}/frame_####", "-s", "1", "-e", "120", "-a"],
  "timeout_minutes": 120
}
```

- Exactly these keys. `id` matches `^[a-z0-9][a-z0-9-]{2,63}$` and the file name. Each id is
  decided once: use a new id to retry a failed or rejected job.
- `args` are passed as argv with no shell. The only substitution is `{out}`, the job's result
  directory (also in `$KRUTROK_OUT`). The working directory is a copy of the repository at
  `commit`; symlinks in the repository are dropped.
- Cycles must use the CPU device; there is no GPU, network or socket in the sandbox.
- The result appears as prerelease `render-<id>` with `status.json`, `log.txt` (capped at 5 MiB)
  and `result.tar.gz`, split into `result.tar.gz.partNNN` assets below 2 GiB each when larger
  (`cat result.tar.gz.part* > result.tar.gz`). The result itself is capped at 8 GiB. A rejected
  job gets a prerelease with only the reason. Do not create `render-*` tags yourself.
- Delete job files once their release exists; the runner refuses to list more than 999 entries.

## Installation (owner)

Owner steps, from a checkout of an accepted commit on the M5, in this order. Nothing changes the
gateway, a model, the GPU, a container or a Claude Code setting.

1. Stop any Claude Code process running as `krutrok`, then load the egress rule and verify it
   (backend and gateway refused as `krutrok`, GitHub reachable; set `GATEWAY_HOST` if
   `tailscale ip -4` does not give the gateway address):
   ```sh
   bash deploy/krutrok-render/install.sh egress
   ```
2. Install Blender (and/or Godot) at a fixed, root-owned path, for example `/opt/blender`, and
   make sure `gh` is logged in for `krutrok` with a fine-grained token limited to the krutrok
   repository (`contents: read and write`, for job files, tarballs and releases).
3. Install the runner. This creates `krutrok-job` and group `krutrok-render`, the 64 GiB spool
   image and its mount unit, the root-owned runner, config and units; applies the same OS boundary
   check as `claude-op` to both identities; runs both units once (their selfchecks must pass);
   prints the `systemd-analyze security` scores; and enables the timers.
   ```sh
   BLENDER=/opt/blender/blender bash deploy/krutrok-render/install.sh install
   ```
4. Optional: a Remote Control server as `krutrok`, so the krutrok project can open sessions on
   demand. Sessions run in worktrees of `RC_DIR` (default `/home/krutrok/work`, a git checkout)
   and every non-read-only command waits for the owner's approval. It refuses to start unless the
   managed settings carry the INFER-540 keys and deny rules:
   ```sh
   bash deploy/krutrok-render/install.sh rc
   ```

`install.sh verify` re-runs every check at any time.

**Rollback:** `install.sh remove` disables the timers and the optional Remote Control server and
removes the units, runner, config and mount (`PURGE=1` also deletes the spool image). The egress
rule, the users and the group stay; remove them by hand if wanted. Stop just the Remote Control
server with `sudo systemctl disable --now claude-rc-krutrok`.

## Residual risks

- Code in a job can use up to 12 GiB RAM, CPU at idle priority and the spool filesystem for up to
  four hours, and can read world-readable files on the host. It cannot reach the network, Unix
  sockets, the GPU, home directories or the gateway state.
- Jobs from the same repository share one identity. A job cannot touch another job's published
  or pending result (see the trust model), but isolation between jobs is not a security boundary:
  everyone who can submit a job can already change what any other job renders.
- A kernel or systemd sandbox escape is out of scope; keep the host patched.
- The `krutrok` token is readable by the sync unit, which never executes job content, and by
  interactive `krutrok` sessions, which run under the owner's per-command approval.

Tests: `python3 -I tests/krutrok_render_test.py` (CI workflow `krutrok-render`).
