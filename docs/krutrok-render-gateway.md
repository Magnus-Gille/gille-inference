# Krutrök gateway and GPU execution (INFER-562)

The gateway accepts Krutrök render operations from the reserved logical principal `service:krutrok-render`. It requires an owner-tier, agent-scoped key from the existing keystore. Rotation preserves the logical principal. The gateway fences this principal before every other route, including public, inference, MCP and operator routes. Bearer credentials, cookies and caller-controlled headers stay on the gateway side of the Unix socket.

The route is closed by default. `HOMESERVER_KRUTROK_RENDER=on` is appropriate only after provisioning and self-testing the broker at `/run/krutrok-render-api/render.sock`. The deployment must grant socket access only to the gateway and the dedicated broker identity. The broker owns the job registry and spool. The gateway streams approved operations and cannot browse the render filesystem or launch a process.

## Broker contract

| Method | Path | Successful response |
| --- | --- | --- |
| POST | `/v1/krutrok/render-jobs` | 202 for a new job or 200 for a committed retry |
| GET | `/v1/krutrok/render-jobs/{id}` | 200 JSON status |
| GET | `/v1/krutrok/render-jobs/{id}/log` | 200 plain-text log |
| POST | `/v1/krutrok/render-jobs/{id}/cancel` | 200 JSON cancellation receipt |
| GET | `/v1/krutrok/render-jobs/{id}/result` | 200 tar attachment after commit |

A lowercase UUIDv4 idempotency key becomes the job ID when the broker first records the submission. Paths must be canonical. A submission uses `application/octet-stream` and an exact `Content-Length` up to 65 MiB. Concatenate the 36 ASCII bytes of the idempotency key, the 8 ASCII bytes `KRUTROK1`, two unsigned big-endian 32-bit lengths (spec then patch), the UTF-8 JSON spec and the raw patch bytes. Use patch length zero to omit a patch. The broker checks both lengths before parsing JSON, rejects reused keys bound to different payloads, and records the submission before exposing a receipt. It must reconcile a lost response or restart against the original queue entry. Transport failure leaves the operation's outcome unknown until reconciled.

The packaged [`m5 render` client](../client/README.md#krutrok-render-jobs-m5-render-infer-562) handles the five operations through the dedicated profile. Preserve the client-generated UUID and original inputs so an ambiguous submission can be reconciled against the same job.

Result and log bodies stream after the broker declares the exact length. A 200 result also requires the SHA-256 `Content-Digest` recorded for the committed artifact. The gateway checks the digest while streaming and withholds the final byte until it matches. The downloading client must verify the digest before using or extracting the tar file. Output limits follow the CPU runner defaults. The broker must return 404 for unknown or non-gateway jobs and check for committed runner result metadata before serving bytes. It returns content only for the authenticated logical project. Admission and cancellation retain the CPU runner's behavior.

The broker publishes the spec and patch in one versioned bundle using an atomic rename into the existing runner inbox. Its private journal must share the inbox filesystem. A durable fingerprint binds retries to the normalized spec and raw patch. A pending bundle can be published after a broker interruption. Once published, the receipt survives even if the dispatcher has already consumed the queue entry. The broker retains this receipt for at least the runner's retention period and rejects reuse for different content.

## Stage and verify the broker on M5

Use the [live gateway deployment contract](../deploy/README.md#live-deployment-authoritative) for the gateway source, service restarts and release rollback. Record exact revisions, host observations, the owner approvals that cover host changes and credentials, and the recovery plan in the private operations record.

1. Complete [CPU installation and its sandbox self-test](krutrok-on-m5.md#install-owner-1). The installed dispatcher and broker programs must come from the same accepted broker-capable release. If the CPU-only release is installed, upgrade and reverify the CPU runner from the accepted broker-capable release before staging.
2. From the same immutable release, run `sudo bash deploy/krutrok-render/install.sh stage-broker` under the approved M5 installation action. It checks CPU verification, the installed code, the queue paths and modes, and the absence of an active broker or loaded broker drop-ins. It provisions the dedicated broker identity, the private `0700` journal on the same mount as the runner inbox, and the empty socket group. It saves the two exact unit files in `/etc/krutrok-render/broker-units`, outside the systemd unit paths. Record the unit hashes, ownership and mount IDs. The socket remains stopped and CPU admission retains its prior state.
3. Under the socket activation approval, check the systemd unit paths for pre-existing enablement, dependency and alias links for the broker, including dangling links. Reconcile any such links before installing the staged unit files in the systemd unit directory. Reload systemd with the broker still stopped. Before starting the socket, inspect both resolved units and reconcile all drop-ins against the approved configuration. Verify the listener path, socket owner, group, mode and service binding. Verify `User=krutrok-render-broker`, `Group=krutrok-render`, the expected executable and queue arguments, private network and devices, the socket-related syscall restrictions, and limits of 512 MiB RAM and zero swap. Start `krutrok-render-broker.socket` only after those checks pass. Confirm that `/run/krutrok-render-api/render.sock` is a socket owned by `root:krutrok-render-gateway` with mode `0660`. Check the live confinement and verify atomic publication within the effective service mount namespace. Use the [disposable Linux CI fixture](../native/tests/test_krutrok_broker_systemd.py) as a reference for nonmember denial, publication, retry and service teardown.
4. Grant the gateway only its socket group through the [reviewed service drop-in](../deploy/systemd/home-gateway-krutrok-render.conf). Keep the group empty in the account database so membership comes from the gateway service. Verify the gateway's effective supplemental groups, that its mount namespace hides the runner state, and that unrelated identities still cannot open the socket. For the separately approved gateway canary, enable `HOMESERVER_KRUTROK_RENDER=on` and use the reserved agent-scoped key through the normal gateway. A GET for a fresh unused UUID must return the broker-derived `render_broker_404`. A render request without the proper grant must return 401 or 403, and a request to a non-render route with the reserved grant must return 403. Keep all credentials in the existing secret store. Verify the normal gateway health through the deployment contract. Before inviting normal submissions, use an approved inert CPU render job to prove the atomic journal and inbox handoff, completion and result digest on the real host.

On rollback close the gateway route, restore its prior private configuration and service drop-ins under the live deployment contract, and stop the socket and broker, confirming both stopped. Retain the broker journal and inbox for reconciliation of any ambiguous submission. CPU installation refuses to replace broker code while its units are active. CPU removal refuses to proceed while broker units, the journal or recorded broker identities remain. Retire the broker and reconcile journal retention and identity removal before the separately approved CPU cleanup.

## GPU admission and recovery

Use the existing exclusive window (`maintenance-window.ts`) and canonical GPU lease (`gpu-lease.ts`). Before admitting a GPU unit, fence model admission, verify the drain, and require device and memory isolation evidence for this host. A cgroup memory cap accounts for host RAM. GPU access stays closed whenever isolation evidence is missing, and CPU remains available.
The trusted host supervisor must revalidate the same window immediately before publishing a probe
release. The authenticated maintenance endpoint accepts `POST /admin/maintenance/window`
with `action: "verify"` and the opaque token from `open`. It checks the current window's
expiry, admission drain and fresh canonical mutex ownership. The operator-side client offers
a verification callback tied to that token and the command deadline. An open window remains
busy and fenced through verified retirement of its lease. The same token can retry a close
whose cleanup could not be verified. Neither the Krutrök principal nor a renderer subprocess
receives the operator credential or window token.

The deployment must prove the effective device allow-list, network isolation and lack of host sockets. Keep the exclusive window through renderer shutdown and restoration, verify that the renderer is gone before reopening admission, and compare model service health before and after the window. Test cancellation, renderer failure and interrupted supervision. The current maintenance window keeps process-local state. A surviving GPU job after gateway crash requires an independently supervised stop-and-restoration witness. Render jobs receive no owner credentials or maintenance tokens.

The gateway admission controller and canonical lease clients honor an independent host witness at
`/var/lib/gille-gpu-recovery/witness.json`. The host supervisor must atomically publish a root-owned
record and durably sync its directory. The only ready encoding is
`{"version":1,"bootId":"CURRENT_LINUX_BOOT_ID","state":"ready"}`, optionally ending in one newline.
Previous-boot records keep admission closed until the supervisor verifies recovery on this boot.
A missing or invalid record inside an installed witness directory holds admission closed.
Set `HOMESERVER_GPU_RECOVERY_WITNESS=required` for the integrated services and lease clients after
provisioning so loss of their view of the directory also holds admission closed. An existing witness
is enforced even if the setting is absent. Neither an expired maintenance window nor the ordinary
gateway maintenance toggle can reopen this fence.

Before enabling this contract, provision an empty, persistent
`/var/lib/gille-gpu-recovery/lease-writers.lock` with root ownership, mode `0640` and the
trusted group shared by the gateway and approved canonical lease clients. Use a host-local
filesystem that supports kernel `flock` and install the matching gateway, CLI and job code
while GPU writers are quiescent. Retain the same lock inode throughout operation. Keep its
group limited to trusted lease participants. The gateway and lease clients use the fixed
`/usr/bin/flock` helper to lock their already-open file descriptor. The host supervisor
takes the same kernel lock before publishing either witness state. It verifies live
ownership under that lock before closing admission and consuming a start approval.
If the bounded lock wait expires while the witness is still ready, the supervisor can
retire the verified unstarted window without consuming that approval. An installed
witness directory whose writer lock cannot be verified blocks holder mutations. A host
without the integration can retain its existing path.

The supervisor must close the witness under the live exclusive lease and after a drain, before any
renderer can start. It may publish readiness only after the renderer's cgroup has stopped, orphan
job cleanup has passed, and model, image and gateway health have been checked. The activation
check must exclude or account for direct llama-swap/Ollama clients and in-flight CLI `load`,
`unload` and `ensure-ctx` calls, which do not participate in the gateway drain. Their witness check
protects new calls after closure. The gateway counts HTTP unload operations in the drain. The
probe supervisor implements and tests the durable writer and restart recovery. A trusted live
adapter, approved evaluation, effective unit policy and renderer isolation proof are still
required before activation.

A host RAM cap and reported VRAM capacity cover different resources. The Strix Halo GPU uses
per-process virtual address spaces backed by shared memory. The release evidence must identify
the device memory regions actually accounted for by the running kernel and demonstrate a bound
for the renderer's shared-memory use. See [AMD’s Strix Halo guide](https://rocm.docs.amd.com/en/docs-7.2.0/how-to/system-optimization/strixhalo.html)
and the [Linux device memory controller](https://docs.kernel.org/admin-guide/cgroup-v2.html#dmem).

The [Strix Halo accounting probe](../deploy/krutrok-render/probes/README.md) characterizes a
single bounded non-device-local Vulkan allocation under a separate evaluation envelope.
Its results do not authorize renderer activation.
