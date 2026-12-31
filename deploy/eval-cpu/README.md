# CPU eval lane sidecars (INFER-597)

Small System One decision models for bulk evaluation by other projects (first: drone-lab), served
on the CPU by one `gille-eval-cpu@<id>.service` per model and reached only through the gateway's
`POST /v1/systemone` with an explicit grant. Gateway behaviour: `src/homeserver/README.md`,
"CPU eval lane".

## Why this is not a roster change

The sidecars are not llama-swap and not the GPU backend: `-ngl 0`, `PrivateDevices=yes` (no
`/dev/kfd` or `/dev/dri`), no network (`PrivateNetwork=yes`, a UNIX socket only), `MemoryMax=6G` each. Installing or restarting one never
restarts llama-swap, never changes GPU residency and takes no GPU lease. Loading a model still
takes host memory that GPU models share, so `install.sh add` loads only inside the gateway's
verified exclusive maintenance window (AGENTS.md, INFER-563): it must run as the child of
`npm run maintenance:run`, which drains and fences every lane until the command exits. It refuses
with less than 5 minutes of window left and re-checks the deadline before the restart and before the
attestation and on every health poll; a signal from the expiring window stops the instance at once
(long steps run in the background so the trap is not delayed). The check trusts the environment
`maintenance:run` sets: it guards against operator mistakes and is not a security boundary. Inside the window it also refuses with less than
16 GiB of usable memory free, fails on any OOM kill during the start, and requires an authenticated
decision with a valid probability before it enables and attests the unit. Any failure stops and
disables the unit and leaves no attestation. `remove` only frees memory and needs no window.

**After a crash** the gateway answers 502 for that model until the owner runs `add` again: units never
restart themselves (`Restart=no`), so no model loads outside a window while the host is up.

**After a reboot** the models come back by themselves (INFER-803). `add` enables an instance only once
it has passed every check. The gateway waits for that start (`Before=home-gateway.service`), which ends
when the model answers, when its process ends, or after 60 seconds (then at most 10 more to stop it), so
the load is over before any request can be admitted. This boot load is an exception to the window rule
and rests on the owner's approval recorded in INFER-803. It is the same root-owned, hash-checked model and runtime, with `MemoryMax=6G`.
A failed start does not stop the gateway. `start-check.sh` refuses every other start: outside `add`, an
instance loads only while the gateway is not running, with its attestation in place, and with at least
10 GiB usable memory free plus 6 GiB for each installed instance. An instance installed before this change is not enabled: run
`add` once.

## Only the gateway can use a sidecar

Each sidecar serves on `/run/gille-eval-cpu/<id>/llama.sock`. The unit runs as a dynamic user with
the gateway's static group (`Group=gille-gateway`), so systemd makes the directory
`<dynamic user>:gille-gateway 0750` and the socket is 0770: only root and the gateway can connect,
and no other process can create or replace the socket, also while the unit is stopped (the
directory is removed and its parent is root-owned). Because the group would also let the sidecar
read what the gateway's group can read, `/etc/gille-inference`, `/var/lib/gille-inference`,
`/run/home-gateway`, `/run/user` and `/srv` are inaccessible inside the unit, `/home` is hidden and
it has no network. `install.sh add` checks group and mode, that the unit's own process serves the
socket (looked up inside its network namespace), and that the gateway account can connect while
`nobody` cannot. Ids are at most 16 characters of `a-z0-9-`, because they name the unit's user.

On top of that each instance has a random 64-hex bearer key in
`/etc/gille-inference/eval-cpu/keys/<id>.key` (directory `root:gille-gateway 0750`, file `0640`).
systemd hands it to llama-server as a credential (`LoadCredential`, `--api-key-file`), never in
argv or the environment; the gateway reads the same file and sends it. `add` proves that
`/v1/systemone` answers 401 without the key and a valid probability with it.

## Runtime identity

Models live content-addressed in `/opt/gille-inference/eval-cpu/models/<sha256>/<file>`, so two
instances can never share a mutable path.

`install.sh runtime` installs each build once, into `/opt/gille-inference/eval-cpu/runtime/<commit>/`,
and never replaces it. `add` copies the named runtime into the instance's own directory, hash-checks
the copy and writes the attestation with that commit. Upgrading a model's runtime is another `add`
with the new commit: the old attestation is removed before the restart, and a new one is written
only after the restarted instance passed every check.

## Pinned artifacts (first release)

| id | file | bytes | sha256 |
|---|---|---|---|
| `josev-2b` | `Josev-2B-Q8_0.gguf` (mayflowergmbh/Josev-2B-GGUF) | 2,044,588,448 | `8ed6b50a4dc6853182abbb8955ebf794af7ff03cda459edc8fc63e96cae8da92` |
| `laya` | `Laya-Q8_0.gguf` (ggml-org/Laya-GGUF) | 449,397,728 | `ac6a51fd7a7907bc9dd61e85f7e6b989f57a635e2232a8f0345f5c51ca6cb3ea` |

Runtime: llama.cpp `8ea3a8cca4b68d767486c86d16d291d6884ffcd3`, the build drone-lab's evals ran
against, rebuilt CPU-only and static by `build-runtime.sh`.

## Owner steps (on the M5, from a clean checkout of merged main)

```bash
# 1. As magnus, no sudo: build the runtime and note the printed sha256.
bash deploy/eval-cpu/build-runtime.sh 8ea3a8cca4b68d767486c86d16d291d6884ffcd3 ~/eval-cpu-build-$(date +%Y%m%d)
# 2. Install the runtime (sudo; copied and hashed before anything runs it, probes as nobody).
sudo bash deploy/eval-cpu/install.sh runtime ~/eval-cpu-build-<date>/build/bin/llama-server <sha256 from 1> 8ea3a8cca4b68d767486c86d16d291d6884ffcd3
# 3. Each add inside the exclusive window (needs the maintenance key, as for gate B; gateway URL =
#    the tailnet listener from deploy/README.md "Live deployment"). If sudo refuses
#    --preserve-env, use: -- bash -c 'sudo env M5_MAINTENANCE_CHILD_DEADLINE_AT="$M5_MAINTENANCE_CHILD_DEADLINE_AT" bash deploy/eval-cpu/install.sh add ...'
npm run maintenance:run -- --base-url <gateway> --ttl-seconds 900 -- sudo --preserve-env=M5_MAINTENANCE_CHILD_DEADLINE_AT \
  bash deploy/eval-cpu/install.sh add josev-2b ~/system1-drone-sim/models/Josev-2B-Q8_0.gguf 8ed6b50a4dc6853182abbb8955ebf794af7ff03cda459edc8fc63e96cae8da92 8ea3a8cca4b68d767486c86d16d291d6884ffcd3
npm run maintenance:run -- --base-url <gateway> --ttl-seconds 900 -- sudo --preserve-env=M5_MAINTENANCE_CHILD_DEADLINE_AT \
  bash deploy/eval-cpu/install.sh add laya ~/system1-drone-sim/models/Laya-Q8_0.gguf ac6a51fd7a7907bc9dd61e85f7e6b989f57a635e2232a8f0345f5c51ca6cb3ea 8ea3a8cca4b68d767486c86d16d291d6884ffcd3
#    Again after a crash: the installed copy (/opt/gille-inference/eval-cpu/models/<sha256>/<file>) can
#    be the source; add checks its hash and does not copy it. Always one window per model with sudo as
#    the direct command: maintenance:run signals only its direct child, so a shell around two adds
#    could end, and the window open, while an add still runs.
# 4. Gateway env (gateway.env), then the normal gateway deploy:
#    HOMESERVER_EVAL_CPU_MODELS=josev-2b,laya
# 5. An eval key for the project whose model allow-list names only these models (the System One
#    grant endpoint accepts only the reviewed GPU decision ids). Higher max_parallel is fine here:
#    homeserver key mint with --models josev-2b,laya and the project's alias.
```

Rollback: remove the id from `HOMESERVER_EVAL_CPU_MODELS`, redeploy the gateway, then
`sudo bash deploy/eval-cpu/install.sh remove <id>`.
