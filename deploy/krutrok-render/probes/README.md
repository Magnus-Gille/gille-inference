# Strix Halo GPU memory accounting probe

This is a one-shot measurement for INFER-562. The probe creates one 32 MiB non-device-local,
host-visible, host-coherent Vulkan allocation, touches it with zero writes, then frees it.
It never reads the allocation, runs a shader, or submits work to a queue. The Vulkan device,
DRM GTT counter, and cgroup device-memory counter must all name AMD PCI function
`0000:c5:00.0` (`1002:1586`). The approved launcher must verify which render node maps to
that function and use the pinned Radeon Vulkan ICD.

## Build-only verification

The probe builds on the target with the installed Vulkan headers and loader. Verify the source
SHA-256 before building and record the produced binary SHA-256. Compile and link without invoking
the output.

```sh
cc -std=c17 -O2 -Wall -Wextra -Werror -Wpedantic -Wformat=2 \
  -fstack-protector-strong -D_FORTIFY_SOURCE=3 -fPIE -pie -Wl,-z,relro,-z,now \
  strix-allocation-accounting.c -Wl,-l:libvulkan.so.1 -o strix-allocation-accounting
sha256sum strix-allocation-accounting.c strix-allocation-accounting
```

Build the read-only cgroup verifier from the repository root with the shared native readers.

```sh
cc -std=c17 -O2 -Wall -Wextra -Werror -Wpedantic -I native/launcher \
  deploy/krutrok-render/probes/verify-probe-cgroup.c \
  native/launcher/cgroup_state.c native/launcher/resource_limits.c \
  native/observer/cgroup_events.c native/observer/cgroup_limits.c -o verify-probe-cgroup
```

## Controlled evaluation

An owner-approved controlled-evaluation envelope and reviewed launcher are required before
execution. Bind the exact source, executable, Vulkan loader and ICD, host and launcher to the
receipt. Verify the following properties in the effective systemd unit before allowing the
program to run.

- Run once in `krrenderprobe.slice/krutrok-gpu-accounting.service` under a dedicated unprivileged
  identity. Its 512 MiB `MemoryMax` and zero `MemorySwapMax` are checked by the probe itself.
- Permit only the reviewed render node as a GPU device. Deny network and host sockets.
  Pass a clean environment with only required runtime settings. The unit receives no
  maintenance or model credentials.
- Use the supplied service and slice as the exact unit templates. The program waits up to five
  seconds for a release belonging to its systemd invocation. The probe checks for at least 11
  seconds until the approved deadline and enforces an eight-second work budget with a Linux
  boot-time timer that includes suspend. The unit independently sets a 15-second runtime cap,
  with a three-second stop timeout
  and `KillMode=control-group`.
- Record an independent exclusive drain and pre/post model, image and gateway health.
  Compare host OOM counters from outside the fixture and retain the startup, stop and restore receipts.
  Stop on missing evidence, unexpected device identity, allocation failure, timeout or health drift.

The privileged supervisor must first hold the approved inference window, independently close
the durable recovery witness, and bind the root-owned slice to the run. The read-only verifier
has these operations.

- `capture-empty-slice` captures the real cgroup-v2 slice device and inode while it is empty.
- `verify-prepared-service SLICE_DEV SLICE_INODE SERVICE_DEV SERVICE_INODE MAIN_PID` opens the
  fixed service cgroup beneath the captured slice. It verifies the bound cgroup identities,
  sole prepared process, 512 MiB RAM, zero swap, 24 tasks, grouped OOM, and 50% CPU with zero
  burst. The supervisor must match the systemd invocation, main PID and effective namespaces,
  device and syscall policies before and after the check. Revalidate ownership and liveness of
  the same exclusive maintenance window before publishing release.
- `verify-empty-slice SLICE_DEV SLICE_INODE` requires the original cgroup to be readable and
  empty after the service has stopped. Keep the slice alive through this check. A missing or
  replaced group is an unverified stop.

Once those pre-start checks pass, the supervisor can atomically publish a release containing
exactly two newline-terminated lines. The first is the current `InvocationID`. The second is the
absolute deadline in decimal nanoseconds on `CLOCK_BOOTTIME`. The fixed release path is
`/run/krutrok-gpu-accounting/release`. The unit can read its release through a read-only mount.
Both its executable and release file must be root-owned and unwritable by the probe. A stale
invocation or deadline fails closed. Keep the read-only verifier outside the probe's mount namespace.

The lifecycle in `scripts/lib/krutrok_probe_supervisor.py` uses pre-provisioned root-owned staging
and recovery directories with an exclusive, root-owned mode-0600 `supervisor.lock`. Each lock
context handles one lifecycle. The supervisor retains a
closed witness before starting the waiting unit. It requires verified whole-slice emptiness,
restored model/image/gateway health, and verified release of the exclusive maintenance window
before publishing readiness. Before the systemd start, the supervisor also seals
`/var/lib/gille-gpu-recovery/probe-start.json` as a root-owned mode-0600 file. It records
the boot, closed run, deadline, approval digest, canonical lease digest, transient
activation tag, slice identity and protected service and OOM baseline. The activation tag survives an unacknowledged
start, when the invocation ID might not have been reported. A failed publication stops
the start, and a change to the recorded evidence prevents release of the waiting unit.
After rereading the evidence, the supervisor checks cancellation and the original
final-proof freshness deadline immediately before publishing the release.
Each new owned run can replace the last record after closing admission. The record
preserves the comparison point for recovery and grants no permission to reopen admission.

`recover_probe` reconciles a retained closed run without launching another probe.
For a retained run from the current boot, `verify_stopped_systemd_probe` checks the
root-owned start record against the adopted witness and externally approved plan digest. It
requires an idle fixed service with the retained activation, or an absent service with a
previously acknowledged invocation recorded in the release. A missing unit without an
acknowledgement can still have a delayed start pending. The check verifies emptiness of the
exact recorded slice using the approved native verifier. It
rechecks the unit, slice, release and start record before returning the recorded protected
baseline and lease digest for subsequent comparisons. A live or ambiguous service keeps the
witness closed. This read-only check issues no stop, retires no lease, and grants no readiness.
Recovery of a prior-boot run requires empty current staging and separate current-boot evidence.
`reconcile_probe_boot` renews a clean prior-boot witness only after restaging
`/run`, checking for prior probe or foreign maintenance activity, and checking current host health.
`scripts/lib/krutrok_probe_systemd.py` is the systemd-side adapter. It requires Python 3.11 or
newer, exact approved unit/executable/verifier digests, and a trusted host coordinator supplying
protected-state checks, supplemental isolation evidence and token-bound gateway verification.
Include the approved native x86-64 `/usr/sbin/bpftool` executable digest and the approved SHA-256 of the
translated, map-free device policy in the launch inputs. Derive and review the expected policy
independently for the approved kernel and systemd configuration before any GPU window. The
supervisor never enrolls a policy merely because it was present on a waiting process. Stage the
approved service blueprint and verifier under
`/run/krutrok-gpu-supervisor`, outside the probe mount. Install and start the fixed slice
separately under the owner-approved setup. The adapter verifies its emptiness before creating
a transient service with a fresh activation identity and systemd collection on exit. It leaves
the fixed slice in place. It pins the created process with a Linux pidfd and checks the exact
invocation and cgroups. Before release, it checks the live process identity, groups, capabilities,
no-new-privileges, seccomp and network, mount and IPC namespaces. The waiting probe checks that
the socket and io_uring calls in the fixed policy return EPERM. The supervisor requires the marker
from that boot, unit, invocation, PID and UID in the system journal. It confirms the render node
visible to the waiting process matches the host and the intended AMD PCI function without opening
the node. A descriptor-bound cgroup query reads the effective BPF device program before and after
checking its bytecode against the approved digest. After the owned-window acknowledgement, the
supervisor rechecks the pinned unit, cgroup and device attachment within 500 ms before release.
The evaluation envelope must exclude other privileged changes to the probe cgroups, device policy
and render node during the probe. The supervisor signals only the pinned descriptor during cleanup.
Unacknowledged starts and late or ambiguous stop receipts require independent recovery.

The approved launch inputs also fix the root-local protected service inventory and memory reserve.
The inventory includes `home-gateway.service` and `llama-swap.service` in `system.slice`.
The supervisor checks available host memory against the 512 MiB probe ceiling plus the approved
reserve. It captures the current boot, host OOM kill count, and each protected service's invocation,
main PID, cgroup identity, restart count and hierarchical OOM counters. Pidfds keep the protected
service processes bound across the checks and detect exit even if sampled properties are stale.
The final refresh after
the gateway acknowledgement includes those checks. The supervisor rechecks them before retiring
the lease and once more after retirement before publishing readiness. Drift or unreadable evidence
keeps the durable fence closed after any attempted start. Separate observations of model
residency and image backend health are also required before production can resume.

The operator process uses `runKrutrokMaintenanceBridge` with a trusted launcher for the Python
host peer. Build the deterministic, single-file host peer with
`python3 scripts/build-krutrok-probe-launcher.py OUTPUT.pyz` from the exact reviewed source.
The installed launcher must verify the archive digest before starting Python in isolated mode
with `-I -S -B` and the approved plan digest and bounded gateway deadline. No credentials enter
its arguments, environment or inherited file descriptors.

The root-owned mode-0700 supervisor stage holds an owner-approved mode-0600 `approval.json`.
The plan fixes the source revision, boot ID, one run ID, wall and boot-time expiry, the probe
artifact and runtime digests, the device-policy digest, protected unit inventory and host reserve.
The host peer binds the earlier window/approval deadline to `CLOCK_BOOTTIME`. It claims the
approval exclusively after a successful gateway preflight, before a probe can start. Stage the
reviewed `radeon-icd.json` in the probe's release directory as a root-owned read-only file for
the probe user. It names the approved Radeon driver by its absolute path. The launcher checks
the approved Vulkan files, the loader mapped by the probe, the read-only staging bind and a
private read-only `/run` without other submounts.

The peer uses `run_gateway_bound_probe` with inherited descriptors 3 (replies) and
4 (requests). Only the operator process holds the gateway credential and the window token.
The descriptors carry fixed preflight, release and retirement messages. Each
acknowledgement repeats the operation and its fresh random challenge. The peer rejects
queued responses outside the exchange. The preflight acknowledgement includes the verified lease digest. The operator
requires the same digest at release and retirement. The private gateway computes it from
the canonical lease's verified owner marker and original mutex directory identity. The
SHA-256 input is the compact ASCII JSON array
`["gpu-lease-recovery-v1", ticketId, ownerPid, mutexDevice, mutexInode]`, with the last three
fields represented as integers. Owner cancellation refuses new work while keeping the channel available
for verified cleanup. The installed operator launcher uses `SIGUSR1` to request cancellation
of probe work once the peer is running. The signal leaves the stop, restore and retirement
checks available. The Python peer makes both descriptors non-inheritable before running the
systemd adapter. It asks for retirement only after the cgroup has stopped and protected host
restoration has been verified. A malformed or lost acknowledgement does not authorize readiness.
The operator bridge also requires the approved model and image inventory. It requests a fresh
admin- and token-bound gateway health receipt during preparation, before release and again before
retirement. The owned close response includes another observation after lease retirement and
confirms there is no active window. The gateway reports ready resident model IDs, the host OOM kill count and the image
backend model inventory. An enabled image backend is checked with a bounded read of `/v1/models`
on its configured literal loopback address. This proves model discovery availability. The GPU
probe still requires the separate host continuity and isolation checks. Any change in the approved
inventory or OOM count prevents the supervisor from accepting the retirement acknowledgement.
Build the standalone operator and Python peer in a fresh detached checkout of the exact reviewed
source revision, with the lockfile dependencies installed in a disposable build environment
and no operator credentials.
Use the repository's pinned esbuild, Node.js 22 or later, and Python 3.11 or later. Set
`ACCEPTED_SOURCE_SHA` from the reviewed release receipt and `OUTPUT_DIR` to an empty staging
directory outside the gateway checkout.

```sh
test "$(git rev-parse HEAD)" = "${ACCEPTED_SOURCE_SHA:?}" &&
  test -z "$(git status --porcelain --untracked-files=all)" &&
  npm run build:krutrok-probe-operator -- --outfile="${OUTPUT_DIR:?}/krutrok-probe-operator.mjs" &&
  python3 -I -S -B scripts/build-krutrok-probe-launcher.py "$OUTPUT_DIR/krutrok-probe.pyz" &&
  sha256sum package-lock.json "$OUTPUT_DIR/krutrok-probe-operator.mjs" "$OUTPUT_DIR/krutrok-probe.pyz"
```

The operator embeds its JavaScript dependencies and runs from the staged file. CI builds both
artifacts outside the checkout and runs each with an empty environment and no arguments. Both
entry points must load and return usage status 2 before opening an operator packet or socket.
Record the source revision, lockfile SHA-256 and both artifact digests in the approval evidence.
Stage the operator separately from the gateway release and verify the installed bytes against
the approved digests before invocation. The gateway deployment omits build output.

The installed, root-owned `krutrok-probe-operator.mjs` entry point is for an owner-run Linux
root session after exact release and evaluation approval. The entry point takes exactly the SHA-256
of `operator.json` as its sole argument. Supply the existing maintenance credential through
the approved operator environment as `M5_MAINTENANCE_KEY`. The process checks that no proxy or
Node option overrides are present. It sends its requests only through the dedicated Unix socket
at `/run/krutrok-maintenance/gateway.sock`. The gateway UID must own the mode-0700 directory and
the mode-0600 socket. This makes the gateway identity the only unprivileged user able to bind
or replace the endpoint. The socket accepts only the authenticated maintenance-window
POST and the bodyless GET used to verify restoration. The operator has no TCP fallback.

The private maintenance-window POST also accepts `observe-recovery` from an authenticated
owner/admin. The request carries exactly `action`, `bootId`, `runId`, `deadlineNs`
(the recorded decimal string), and the sealed `leaseDigest`. This read-only action can
observe a gateway that no longer has the original window token. The gateway requires the
canonical root-owned closed witness for that run and boot and idle, exclusively fenced
admission with no local maintenance window. It observes the canonical mutex before and
after collecting resident-model, image-inventory and host OOM health. It rejects a
changed, foreign or unavailable witness or mutex during the observation, including
replacement of the lease directory when both observations report an absent mutex.

A successful response echoes the run binding and includes `probeHealth` and `mutexState`.
`absent` means the canonical mutex was absent at both samples. `matched` means the sealed
identity still occupies the mutex. A match does not establish process liveness or authorize
retirement. The action does not change host state. Before finishing recovery the supervisor
still needs the separate cgroup and protected-service checks and verified retirement of any
owned lease while the witness remains closed.

For an owner-approved diagnostic, invoke the installed root operator with
`--observe-recovery OPERATOR_SHA256`. Use the original verified plan, approved
inventory and consumed run marker. The isolated host peer takes the supervisor lock,
verifies the exact stopped slice, and derives the lease identity from the sealed start
record. The operator checks the private gateway reply against this binding and the approved
model and image inventory. The peer checks the gateway OOM count against the current host
and rechecks the stopped slice and pinned protected processes before reporting.
`protectedContinuity: false` records drift from the original service or OOM baseline
and requires a separate owner decision. This mode reports observations and leaves the
durable witness closed even when the mutex is absent and protected continuity is verified.
An expired launch plan can identify the retained run for this diagnostic. It grants no
authority to restart the probe, retire its lease or publish readiness.

For a sealed run, the supervisor durably writes the root-only `probe-retired-release.json`
receipt before removing an acknowledged release from staging. It binds the boot, run,
deadline, systemd invocation and SHA-256 of the sealed start. After an interrupted retirement,
a same-boot supervisor can verify the original invocation from that receipt even if the
transient service has been collected and the staged release is gone. It still checks the bound
empty slice and restoration before publishing readiness. A conflicting staged release or
start seal keeps the fence closed. A prior boot or different run cannot inherit the receipt.
The receipt occupies a single slot and never grants another probe launch.

The [optional gateway drop-in](../../systemd/home-gateway-krutrok-operator.conf) provisions
the dedicated runtime directory and opts in to this listener. Install it only with the approved
gateway release and service change. Verify the gateway is using its dedicated account and the
runtime directory is reserved for it. If the private bind fails, existing gateway listeners remain
available and the operator refuses to send any request.

The root-owned mode-0700 supervisor stage must contain the following files from the same
approved evaluation packet.

| File | Mode | Binding |
| --- | --- | --- |
| `operator.json` | `0600` | Exact digest passed to the entry point |
| `approval.json` | `0600` | Probe plan digest in the operator packet |
| `krutrok-probe.pyz` | `0400` | Archive digest in the operator packet |

The operator packet has exactly these fields. The owner populates them from the approved run.

- `version` is `1`.
- `launcherSha256` and `approvalSha256` are the two lowercase SHA-256 digests.
- `gatewayUid` is the installed dedicated gateway account's numeric UID.
- `ttlSeconds`, `drainTimeoutSeconds` and `abortBeforeExpirySeconds` come from the approved window.
- `inventory` contains `residentModels` and `imageModels`. Use `null` for a disabled image backend.

The operator validates the files before opening the window. It passes the verified open archive
as descriptor 5 and lets isolated Python reopen it through `/proc/self/fd/5`. The peer runs in
a separate terminal process group so operator signals become cooperative cancellation. The Python
peer emits its measurement receipt to stdout. The operator adds the gateway retirement receipt on a separate
line, with a successful exit only when the measurement also succeeds. If the private channel
fails or the peer fails to retire the window, the operator waits for the bounded peer to exit and
reports failure. It reaps a wedged peer five seconds after gateway expiry. That process exit
provides no recovery evidence. Before reopening admission, an independently approved owner
recovery must prove the probe cgroup is empty and the protected services have recovered.

The probe emits separate JSON records for pre-driver, before allocation, allocation, allocated,
and after release. It emits a completion record only after successful cleanup and the final
sample. The supervisor reads only the current boot and the verified unit, invocation, PID and
UID's journal stream. It accepts the fixed sequence, an exact 32 MiB allocation, zero OOM events
and bounded counters. It reserves three seconds for stop verification and fails the measurement
if the journal evidence is missing, malformed, late or ambiguous. The independent stop and
restoration checks apply whether the measurement succeeds or fails.

Compare the allocated sample with before allocation. The `ramBytes` counter is for the probe
cgroup. The `dmemVramBytes` counter is scoped to the VRAM region when available.
The `deviceGttBytes` counter is device-wide and concurrent activity makes its delta inconclusive.

This measures accounting for this allocation path. Rendering eligibility still needs an enforced
budget for the actual renderer, model-memory isolation, and a verified recovery path. An increase
in one counter alone does not establish an enforced limit. See
[Vulkan memory allocation](https://docs.vulkan.org/spec/latest/chapters/memory.html)
and the [Linux device memory controller](https://docs.kernel.org/admin-guide/cgroup-v2.html#dmem).

### Retaining a verified orphan

The owner can invoke the reviewed local operator with
`--quarantine-orphan OPERATOR_SHA256 RECOVERY_SHA256` after exact separate approval.
It requires the original sealed start, a new unexpired same-boot approval bound to the exact
queue inode, and the same writer lock as the gateway. The host peer derives the historical
gateway PID from the sealed protected-service snapshot. A present numeric PID, including a
reused PID, prevents the move. The approved caller must pin the canonical queue and the
private archive, verify the approved current protected processes, and validate fresh
authenticated gateway observations before and after the move.

The private archive is on the queue filesystem. The transaction writes a root-only intent
bound to the run, approval, directory and file digests, then moves the matched holder as a
directory using Linux `renameat2(RENAME_NOREPLACE)`. The holder inode, marker and any
interrupted canonical heartbeat temporary are preserved. Both parent directories are synced.
An interrupted operation can resume against the same intent and evidence with the same
approval. After expiry, resumption requires a new owner approval bound to the exact earlier
intent's SHA-256. It preserves those original bytes. A conflicting, missing or double-present holder, or a retained holder without its
exact intent, requires a new operator investigation. The transaction leaves the GPU witness
closed. Diagnostic observation remains read-only.

The separate root-owned mode-0600 `quarantine-approval.json` in the operator staging directory
binds the installed operator and original consumed launch approval. It is canonical sorted,
compact ASCII JSON with exactly one final LF. Its field set is version 1, operation
`retain-orphan`, `bootId`, `runId`, `operatorSha256`, `launchSha256`, `notAfterEpochMs`,
`notAfterBoottimeNs` (decimal string), `gatewayUid`, `leaseRoot` and `archive` (device/inode
pairs), `protectedHost` (exact approved current protected service and OOM snapshot), and
`resumeIntentSha256` (digest or null). Provision the canonical queue beneath
`/var/lib/gille-inference/gateway/data/gpu-leases` and a private root mode-0700 archive
beneath `/var/lib/gille-gpu-recovery/quarantine` on the same filesystem. The installed
launcher must match the approved operator packet. The original boot and consumed launcher
approval must remain verifiable.

The operator authenticates two separate private Unix-socket health observations, each bound to
the run, lease and approved queue inode. The second requires an absent canonical holder. The
root supervisor also checks independently approved replacement-service identities, pinned live
processes and OOM counters around both observations. It verifies the exact approval files and
both time limits again immediately before publishing intent and before retaining the holder. On a lost acknowledgement the operator
keeps the fence closed and requires reconciliation of the retained evidence. Successful
retention reports a closed witness.

### Restoring readiness from a retained lease

Run the reviewed operator with `--restore-quarantined OPERATOR_SHA256 READINESS_SHA256`
only under separate exact restoration approval. The distinct root-owned mode-0600
`readiness-approval.json` has the same canonical field set as the retention approval,
operation `restore-quarantined`, and the required `resumeIntentSha256` for the exact saved
intent. Preserve the archive directory and its inode. This command requires the matched holder
already in the private archive and an absent canonical holder. It has no authority to move a
holder left in the canonical queue.

Both fresh authenticated observations must report an absent holder for the same approved queue,
run and lease. The host keeps the canonical lease writer lock from checking the archive through
the final ready publication. It verifies the bound stopped slice, replacement host baseline,
pinned processes, retained contents and approval around stage cleanup and at the final write.
The second gateway observation happens after stage cleanup. A refused observation leaves the
witness closed and the retained stage acknowledgement available for another verification.

The archive's `readiness-<runId>-<readinessSha256>.json` records the verified attempt before
readiness publication. It preserves the exact approval and retention intent hashes. On a
lost acknowledgement, use the authoritative current-boot witness and retained evidence for
reconciliation. The readiness attempt record does not confirm that the witness replacement
happened. The operator prints `recoveryWitness: "ready"` after durable replacement and readback.
