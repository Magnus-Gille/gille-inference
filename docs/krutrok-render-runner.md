# krutrok render runner on the M5 (INFER-560)

## Decision

The krutrok project (Godot/Blender game) asked for unattended Claude Code on the M5 so heavy
Blender renders and builds could run without the owner approving each command. The request came
from outside this repository and is treated as untrusted input.

**Decided 2026-12-09: no unattended agent on the M5 host, and no change to the host-wide Claude
Code managed settings.** Instead the M5 runs a narrow, sandboxed job runner. krutrok's agent works
wherever it already runs unattended (for example a cloud session), pushes a job file to its own
repository, and collects the result from a GitHub prerelease. The M5 executes only that job, as an
identity with no network, no devices, no home and no token, under memory, disk, CPU and time
limits.

This removes the need for unattended approvals instead of weakening them: nothing interactive
runs on the host for krutrok, so `/etc/claude-code/managed-settings.json` (managed-only rules,
auto and bypass modes disabled, deny rules) stays exactly as INFER-540 installed it.

### Alternatives considered

| Option | Verdict |
| --- | --- |
| Relax managed settings (allow rules, auto or bypass mode) | Rejected. The file is host-wide; any relaxation also applies to `claude-op` and every other account, and an agent with free shell is a much larger surface than a render job. |
| Per-user managed settings for `krutrok` | Not available: Claude Code reads one managed settings file per machine. A per-user exception would have to be implemented by editing that file, which is the option above. |
| Unattended Claude as `krutrok` in a container or VM on the M5 | Rejected for now. It still puts an agent with arbitrary shell, the krutrok token and outbound network on the inference host; the isolation would be new infrastructure to maintain and verify, for a need (run Blender/Godot) that a fixed job runner meets. |
| Stay entirely in the cloud | Remains the default for everything except heavy renders and builds. |
| Sandboxed job runner (chosen) | Arbitrary job code still runs, but only inside a systemd sandbox whose properties the runner verifies before every run, with no credentials and no network. |

## Trust model

- Anyone who can push to the krutrok repository's `render-queue` branch can run code on the M5's
  CPU inside the sandbox. That is the same group that can already change krutrok itself.
- Job content (the repository at the given commit, its `.blend` files, Python and Godot scripts)
  is untrusted code. The boundary is the OS identity and the systemd sandbox, not validation.
- Job output is untrusted data. The publishing side (which holds the token) reads it only through
  `O_NOFOLLOW` descriptors, never follows links, caps sizes, takes the commit from its own record
  and sanitizes the status before it builds release notes.
- Nothing in the runner talks to the gateway, the model backend, the GPU lease or Claude Code.

## How it works

Two oneshot units, each with its own identity and timer:

| Unit | Identity | Does | Sandbox highlights |
| --- | --- | --- | --- |
| `krutrok-render-sync` (every 5 min) | `krutrok` (fine-grained token for `Magnus-Gille/krutrok` only) | Lists `render-jobs/*.json` on the queue branch, validates each new id once, downloads the commit tarball, extracts regular files only into the spool, publishes finished or rejected jobs as prerelease `render-<id>`, cleans up | IP filter denies loopback, link-local, private LANs and the tailnet (only the configured DNS resolvers are allowed); home read-only; gateway, owner and `claude-op` paths inaccessible; 1 GiB memory |
| `krutrok-render-run` (every minute) | `krutrok-job` (system user, no home, no shell, no token) | Runs at most one queued job with Blender (`--background`) or Godot (`--headless`) | `PrivateNetwork`, no IP sockets, `PrivateDevices` (no `/dev/dri`, `/dev/kfd`: CPU only), `ProtectHome=yes`, read-only system, write access only to the output spool, 4 GiB tmpfs `/tmp`, `MemoryMax=12G`, swap 0, `OOMScoreAdjust=1000`, `CPUWeight=idle`, idle I/O, 255 min hard stop |

Before anything else each command runs a **selfcheck** and refuses to run if the sandbox is not in
force: not root, protected paths inaccessible, and for `run` no IP sockets and no GPU device nodes;
for `sync` loopback, tailnet and LAN connects must fail with `EPERM` from the unit IP filter.

### Protecting inference

- **GPU:** jobs cannot open the GPU at all, so they never compete with the serial GPU or need the
  lease. GPU rendering is out of scope; it would need the maintenance-window lease, which fences
  all inference, and a new owner decision.
- **Memory (unified with the GPU):** a job starts only if `MemAvailable` is at least the job cap
  plus a 16 GiB host reserve, and is killed if `MemAvailable` drops below 8 GiB while it runs.
  Its cgroup cap is 12 GiB and it is the first OOM victim. A refused start leaves no trace and is
  retried on the next tick.
- **CPU and I/O:** idle weight and idle I/O class, so inference and the gateway always win.
- **Disk:** downloads, extraction, output and the whole spool are capped, and nothing is fetched or
  run if it would take the host below 60 GiB free. The watchdog stops a job that crosses a limit.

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
  decided once: reuse a new id to retry.
- `args` are passed as argv with no shell. The only substitution is `{out}`, the job's result
  directory (also in `$KRUTROK_OUT`). The working directory is a copy of the repository at
  `commit`; symlinks in the repository are dropped.
- Cycles must use the CPU device; there is no GPU in the sandbox.
- The result appears as prerelease `render-<id>` with `status.json`, `log.txt` (capped at 5 MiB)
  and `result.tar.gz`. A rejected job gets a prerelease with only the reason.

## Installation (owner, one time)

Owner steps, from a checkout of an accepted commit on the M5. The script creates `krutrok-job` and
group `krutrok-render`, installs the runner, root-owned config and units, applies the same OS
boundary check as `claude-op` to both identities, verifies the sandbox, and enables the timers.
It changes no gateway, model, GPU, container or Claude Code setting.

Before installing:

1. Stop any Claude Code session or Remote Control server running as `krutrok`; the runner replaces
   that use. `krutrok` keeps its fine-grained token (`contents: read and write` on the krutrok
   repository only, for job files, tarballs and releases).
2. Install Blender (and/or Godot) at a fixed, root-owned path, for example `/opt/blender`.

```sh
BLENDER=/opt/blender/blender bash deploy/krutrok-render/install.sh install
bash deploy/krutrok-render/install.sh verify     # any time; also re-checks the boundary
```

`install` prints the `systemd-analyze security` exposure score for both units.

**Rollback:** `bash deploy/krutrok-render/install.sh remove` disables the timers and removes the
units, runner and config (`PURGE=1` also deletes the spool). Users and group are left for the owner
to delete. Nothing else on the host was changed.

## Residual risks

- Code in a job can use up to 12 GiB RAM, a share of CPU at idle priority and spool disk for up
  to four hours, and can read world-readable files on the host. It cannot reach the network, the
  GPU, home directories or the gateway state.
- A kernel or systemd sandbox escape is out of scope; keep the host patched.
- The `krutrok` token is readable by the sync unit, which never executes job content.

Tests: `python3 -I tests/krutrok_render_test.py` (CI workflow `krutrok-render`).
