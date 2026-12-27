# M5 heavy-job queue and shared memory ceiling (INFER-604)

Heavy batch work on the M5 (drone-lab evaluations, krutrok renders, the owner's own batch jobs)
runs in **one** top-level systemd slice, `m5jobs.slice`, whose `MemoryMax` the kernel enforces
for all jobs together (`JOBS_MAX`, 40 GiB). A small root daemon, `m5-jobd`, decides **when** each
job starts: one job at a time by default, in a fixed order, and only when the host has room.
Nothing is ever preempted. The design, its review history (agy rounds 1–3) and the owner's choices
are in the Plane ticket INFER-604.

What this gives:

- Two heavy jobs can never fill the host together: the kernel stops the slice at `JOBS_MAX`.
- Jobs queue instead of starting on top of each other or on top of a model that is loading.
- Gateway inference keeps the rest of the memory. From PR 2 of INFER-604 the gateway answers
  `503 m5_memory_busy` with `Retry-After` when a model cannot load because jobs hold memory.

## Using it (project accounts and the owner)

Each job runs as its project's account (the same account as the project's interactive Remote
Control session, if any) in a transient unit with no network, no devices, and **its own PID
namespace and `/proc`** (`PrivatePIDs=yes`). The interactive session's processes are therefore
invisible and unreachable from the job. That needs systemd 257 or newer. On an older systemd,
`install.sh` refuses to install, and `m5-jobd` does not start the job at all: the job fails with
`pid_isolation_unavailable`.

```bash
m5-job submit eval --mem 24 --runtime 8h -- --arms 3 --seed 7   # queue; prints the job id
m5-job queue                                                    # what runs, what waits, and why
m5-job status <id>                                              # state, position, result
m5-job log <id> --tail 200                                      # the job's own output
m5-job cancel <id>
```

- Your identity is your Unix account (read from the socket); it maps to one project in
  `/etc/m5-jobs/policy.json`. The owner account (`magnus`) is class `owner`: its jobs go ahead of
  project jobs, except that a project job that has waited 6 h goes ahead of newer owner jobs.
- `<command>` must be listed for your project in the policy. Each command is a root-owned,
  non-writable executable under `/usr/local/lib/m5-jobs/bin/` (the owner installs it). Your
  arguments are passed to it unchanged but never appear in unit files, PID 1's journal lines or
  the ledger.
- `--mem` is the job's hard memory limit (GiB, no swap) and also what it reserves in the slice.
  `--runtime` is a hard limit; the unit is stopped when it is reached.
- The job runs in `/var/lib/m5-jobs/work/<project>` (its only writable disk directory), with no
  network, no devices (no GPU), an empty `/run`, a read-only empty `/var/tmp`, a `/tmp` in RAM
  (size `shm_mib`, counted against `--mem`) and a scrubbed environment. Below `/var/lib/m5-jobs`
  the job sees only its own work directory; a work directory that is group-writable or open to
  others (anything looser than `0750`) is refused at submit and at start.
- The unit uses `RemainAfterExit=yes`: when your program exits 0 the daemon stops the unit (which
  also ends any process it left behind) and marks the job `done`. A non-zero exit, an OOM kill or
  the runtime limit marks it `failed` with systemd's result.
- A job that does not fit waits. `m5-job queue` shows the reason (`no_free_slot`, `host_memory`,
  `window_hold`, `gateway_start_unknown`, ...).

**Project jobs and the project RC units.** A project's interactive unit
(`deploy/claude-op/project-rc.sh`, `claude-rc-<project>`) is capped at 6G (MemoryHigh 5G, /dev/shm
1G) once the project has a queue route (dronelab now; sagascript keeps 40G until its policy entry
and command exist); heavy runs go through the queue. Its guard spares the project's own queued jobs: a process of
the account may run only in its RC unit, its console unit, or exactly
`/m5jobs.slice/m5jobs-<project>.slice/m5job-<project>-<uuid>.service`. The guard's memory floor is
8G, below the queue's and the gateway's 20G reserve. A project unit installed before this change
keeps its old guard until `project-rc.sh add <project>` is re-run; do not install project commands
before that.

**Host guard lift.** `sudo m5-host-guard lift <minutes>` (at most 230) also holds the queue
(`window_hold`, `allow_running=true`, the lift plus 10 minutes): running jobs continue, nothing new
starts until `restore` (or the lift's own timer). Each restore attempt first takes a fresh
15-minute hold, so a restore that keeps failing never lets jobs start on an uncapped host; the
hold is released only after the caps are back (or at the end of `rollback`), and its id is kept
when m5-jobd does not confirm the release. If the queue is installed but `m5-jobd` is not
listening, does not answer or refuses, the lift is refused and the cap stays.
The lift also writes the root-owned marker `/run/m5-host-guard-lift.active` before taking the
hold and removes it only after the caps are back. `m5-jobd` itself refuses to start any job
(reason `host_guard_lift`) while that marker exists or cannot be read safely, so the queue stays
closed even if every hold expires during a stalled restore. A new lift is refused while the marker is
left over from an unfinished restore; run `restore` first. A new lift keeps any hold ids an
earlier restore could not get confirmed released.

**Shared Remote Control unit.** `claude-rc.service` (claude-op, `harden.sh`) runs with
MemoryHigh 7G / MemoryMax 8G, no swap and `OOMPolicy=continue`.

GPU work is not queued here: it needs an exclusive maintenance window (`docs/gpu-window-launcher.md`, INFER-563).
While such a window is held, no job starts, and a window cannot open while a job runs.

## Files

| Path | What |
|---|---|
| `/etc/systemd/system/m5jobs.slice` | the ceiling (`MemoryMax=40G`, no swap, CPU and IO weight below production) |
| `/etc/systemd/system/m5-jobd.service` | the daemon (root, sandboxed, only `CAP_SYS_ADMIN` for PID 1's private bus and `CAP_DAC_READ_SEARCH`) |
| `/etc/m5-jobs/policy.json` | projects, accounts, commands, limits, readers, leases |
| `/usr/local/bin/m5-job` | client |
| `/run/m5-jobs/sock/jobd.sock` | queue socket; POSIX ACL per allowed account, no group |
| `/run/m5-jobs/public/ledger.json` | what runs and waits (no argv, no paths); ACL-readable by the policy's readers |
| `/run/m5-jobs/spool/<id>/spec.json` | the job's argv, root 0400 + read ACL for its account; bind-mounted into the job |
| `/var/lib/m5-jobs/state.json` | durable queue (root 0600) |
| `/var/lib/m5-jobs/work/<project>` | job working directory, `0750 <account>` below root-owned `0755` parents |

## Install, verify, remove (owner, sudo)

From a plain checkout owned by you (not a worktree, not another account's), at the accepted commit:

```bash
cd ~/repos/gille-inference && git fetch origin && git checkout --detach <sha>
git --no-replace-objects cat-file blob <sha>:deploy/m5-jobs/install.sh | sudo tee /root/m5-jobs-install.sh >/dev/null
sudo bash /root/m5-jobs-install.sh install <sha> "$PWD"
```

If `m5-observe` is already installed, its `/etc/m5-observe/policy.json` is kept on upgrade: add
`"m5-jobd.service"` to its `supervised_units` once, or the observer reports the daemon itself as
unsupervised.

`install` refuses unless the checkout's HEAD is `<sha>` and the running installer is byte-identical
to the commit's copy; every installed file comes from the commit. It keeps an existing
`/etc/m5-jobs/policy.json`, creates the work directories for accounts that exist, starts the
slice and the daemon, and runs `verify`. `verify` re-checks the files, the units (no drop-ins), the
slice's `memory.max` against the policy, the work-directory and command paths, and that the
ledger is fresh, readable by the readers and by nobody else. `remove` refuses while a job runs or
the ledger lists a running job or granted lease, and checks that the daemon and the slice really
stopped before it deletes anything. Finished jobs keep no argv or command path in `state.json`.

Adding a project: add it to `/etc/m5-jobs/policy.json`, put its command(s) as root-owned `0755`
files in `/usr/local/lib/m5-jobs/bin/`, re-run `install` (creates the work directory), then
`sudo systemctl restart m5-jobd`. A queued job survives a daemon restart; after a host reboot,
jobs that were running are marked `failed (host_reboot)` and never rerun automatically.

### Upgrade order (PR 3a)

1. Host guard first (`deploy/host-guard/install.sh apply` at the new SHA), with no lift active.
2. Then m5-jobs (`install.sh install`) with an empty queue (`m5-job queue` shows nothing running).
   From here every job has its own PID namespace, and m5-jobd also treats a leftover lift drop-in
   as a lift.
3. Last, `project-rc.sh add <project>`. Its guard spares only queued jobs whose unit has
   `PrivatePIDs=yes`. The interactive cap drops to 6 GiB only when the running m5-jobd accepts
   the account and the project's command is installed; until then the unit keeps its old caps.

## Turning on the gateway side

After the gateway is deployed at a commit that contains INFER-604 PR 2:

1. Check that `HOMESERVER_HOST_MEMORY_MODEL_BUDGETS_GIB` in `gateway.env` names every served
   model; a model without a budget is refused while a job runs. After step 3 the gateway also
   logs `[host-memory-admission] N served model(s) have no ... entry` at startup when one is
   missing (`journalctl -u home-gateway | grep host-memory-admission`). Keep
   `HOMESERVER_HOST_MEMORY_RESERVE_GIB` unset (default 20) or at least 20.
2. `sudo scripts/service-isolation.sh refresh-isolation --service gateway --ack-service-restart`
   renders `RuntimeDirectory=home-gateway` (mode 0700) for the start-fence file.
3. Set `HOMESERVER_BACKEND_START_TIMEOUT_S` in `gateway.env` to the `healthCheckTimeout` of the live
   llama-swap config, and update it whenever that changes. Without it a call that ended without an
   answer can hold back jobs and model starts for the whole call timeout (INFER-691). Then set
   `HOMESERVER_HOST_MEMORY_JOB_ENFORCE=on` and restart `home-gateway`.
4. `sudo scripts/service-isolation.sh verify --service gateway` fails if step 2 is missing.

Then a model start that would not fit while a job runs gets `503 m5_memory_busy` with a
`Retry-After`; loaded models keep serving.

## Contract with other components

- **Gateway (INFER-604 PR 2).** Reads the ledger and `m5jobs.slice/memory.stat`; publishes its
  model cold-start leases in `/run/home-gateway/start-leases.json` before it reads the ledger.
  `m5-jobd` publishes a job as `starting` before it reads those leases (start fence). Until PR 2
  is deployed the file is absent and `m5-jobd` treats it as "no cold start in progress". The file
  is replaced atomically and has exactly this shape:

  ```json
  {"schema": "home-gateway-start-leases/v1",
   "leases": [{"model": "qwen3-coder-next-80b", "budget_bytes": 73014444032, "expires_at_ms": 1765720000000}]}
  ```

  `budget_bytes` is a whole number of bytes or the string `"unknown"`; `expires_at_ms` is a Unix
  time in milliseconds. Expired entries are ignored. Any other shape (no or another `schema`, a
  missing, non-numeric or non-finite `expires_at_ms`, a bad budget, an unreadable file) counts as
  an unknown cold start and nothing starts (`gateway_start_unknown`).
- **Ledger (`m5-jobs-ledger/v1`).** `/run/m5-jobs/public/ledger.json`, replaced atomically about
  every tick: `generated_at` (Unix seconds), `boot_id`, `jobs_max_bytes`, `global_slots`,
  `slice` (`memory_max`, `anon_shmem`, `populated`), `running`, `queue`, `holds`, `blocked`
  (why the head waits) and `next` (the id that starts next). Every entry in `running` holds its
  `mem_bytes` reservation: jobs in `starting`, `running` or `cancelling`, and `kind: "lease"`
  entries in `granted`, even while the slice is momentarily empty between krutrok steps. The
  gateway (PR 2) therefore sums `mem_bytes` over **all** of `running`, treats a non-empty `running`
  as "jobs active" whatever `slice.populated` says. A missing ledger (not installed) or a stale
  one (> 30 s, daemon stopped) falls back to the kernel: the slice's `memory.max` while it is
  populated, else nothing. A ledger that exists but cannot be read or trusted (permissions,
  malformed, future timestamp) is unknown and fails closed. The gateway log's `jobLedger` is
  `ok|missing|stale|failed|off`.
- **Window holds.** `window_hold(ttl, allow_running)` (root and `gille-gateway`, at most 16 active): with
  `allow_running=false` it is refused while any job or lease is active; with `true` (used by
  `m5-host-guard lift`) running jobs continue but nothing new starts.
- **krutrok (PR 3b, `deploy/krutrok-render/dispatch.sh`).** The root dispatcher takes a slot
  lease per render (`m5-job lease-enqueue krrender --mem <MEMORY_MAX+4>` → poll `lease-status`
  every 5 s, at most `LEASE_WAIT` → run its units in `m5jobs-krrender.slice` → `lease-release`,
  stopping leftover units first when the daemon answers `slice_still_populated`). The lease is
  bound to the dispatcher's InvocationID and is only dropped when the dispatcher is gone **and**
  its slice is empty; a second `lease-enqueue` from the same run replaces an idle leftover. The
  render runner's installer refuses to run without the queue (docs/krutrok-on-m5.md).
- **Observer.** `m5-observe` treats a process below `m5jobs.slice` as supervised only when the
  ledger lists its exact unit (or an active lease for its slice); anything else there alerts.

## Troubleshooting

- `m5-job: the queue daemon is not reachable` – `systemctl status m5-jobd`; jobs fail closed.
- Queue never starts: `m5-job queue` shows the reason. `slice_memory_max_mismatch` means the slice
  file and `jobs_max_gib` in the policy differ; fix one and re-run `install`.
  `slice_unexpectedly_populated` means a process the queue does not track runs in `m5jobs.slice`.
- Policy changes take effect on `systemctl restart m5-jobd`. Queued jobs the new policy no longer
  allows (project or command removed, account changed, limits lowered) end as
  `failed (policy_changed)`; the command path and work directory are checked again at start.
- A job ended `oom-kill`: it used more than its `--mem`; resubmit with more, up to the
  project's `max_mem_gib`.
