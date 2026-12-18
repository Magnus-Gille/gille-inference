# CPU eval lane sidecars (INFER-597)

Small System One decision models for bulk evaluation by other projects (first: drone-lab), served
on the CPU by one `gille-eval-cpu@<id>.service` per model and reached only through the gateway's
`POST /v1/systemone` with an explicit grant. Gateway behaviour: `src/homeserver/README.md`,
"CPU eval lane".

## Why this is not a roster change

The sidecars are not llama-swap and not the GPU backend: `-ngl 0`, `PrivateDevices=yes` (no
`/dev/kfd` or `/dev/dri`), loopback only, `MemoryMax=6G` each. Installing or restarting one never
restarts llama-swap, never changes GPU residency and takes no GPU lease. Loading a model still
takes host memory that GPU models share, so `install.sh add` loads only inside the gateway's
verified exclusive maintenance window (AGENTS.md, INFER-563): it must run as the child of
`npm run maintenance:run`, which drains and fences every lane until the command exits, and it
refuses with less than 5 minutes of window left. Inside the window it also refuses with less than
16 GiB of usable memory free, fails on any OOM kill during the start, and requires an authenticated
decision with a valid probability before it enables and attests the unit. Any failure stops and
disables the unit and leaves no attestation. `remove` only frees memory and needs no window.

## Only the gateway can use a sidecar

Each instance gets a random 64-hex bearer key in `/etc/gille-inference/eval-cpu/keys/<id>.key`
(directory `root:gille-gateway 0750`, file `0640`). systemd hands it to llama-server as a
credential (`LoadCredential`, `--api-key-file`), never in argv or the environment; the gateway reads
the same file and sends it. `install.sh add` proves that `/v1/systemone` without the key answers
401. The gateway unit must be able to read that directory.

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
against, rebuilt CPU-only and static by `build-runtime.sh`. Ports `8111` (josev-2b), `8112` (laya);
the lane reserves `8110-8119`.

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
  bash deploy/eval-cpu/install.sh add josev-2b 8111 ~/system1-drone-sim/models/Josev-2B-Q8_0.gguf 8ed6b50a4dc6853182abbb8955ebf794af7ff03cda459edc8fc63e96cae8da92 8ea3a8cca4b68d767486c86d16d291d6884ffcd3
npm run maintenance:run -- --base-url <gateway> --ttl-seconds 900 -- sudo --preserve-env=M5_MAINTENANCE_CHILD_DEADLINE_AT \
  bash deploy/eval-cpu/install.sh add laya 8112 ~/system1-drone-sim/models/Laya-Q8_0.gguf ac6a51fd7a7907bc9dd61e85f7e6b989f57a635e2232a8f0345f5c51ca6cb3ea 8ea3a8cca4b68d767486c86d16d291d6884ffcd3
# 4. Gateway env (gateway.env), then the normal gateway deploy:
#    HOMESERVER_EVAL_CPU_MODELS=josev-2b=http://127.0.0.1:8111/v1,laya=http://127.0.0.1:8112/v1
# 5. An eval key for the project, granted only these models (higher max_parallel is fine here):
#    homeserver key mint with --models josev-2b,laya and the project's alias.
```

Rollback: remove the id from `HOMESERVER_EVAL_CPU_MODELS`, redeploy the gateway, then
`sudo bash deploy/eval-cpu/install.sh remove <id>`.
