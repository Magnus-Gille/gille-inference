# Manual model-evaluation runbook

The former weekly discovery and automatic-promotion jobs are retired. Model evaluation is now an
explicit operator action against an already-staged local GGUF. The run records evidence in the
historical `data/model-scout-registry.jsonl` path so existing rows remain readable; it never changes
the live llama-swap roster.

## Dry run

```bash
npx tsx scripts/evaluate-model.ts \
  --evaluation-id manual-eval-muse-glimmer-20260904-01 \
  --model-id meta-models/Muse-Glimmer-30B-GGUF \
  --gguf /home/magnus/models/muse-glimmer-30b/muse-glimmer-30B-kquant-dynamic.gguf \
  --quant KQ_DYNAMIC \
  --dry-run
```

The artifact must be a regular GGUF below `MODELS_DIR` (default `/home/magnus/models`). The
operator supplies the durable model id and a non-secret, opaque `--evaluation-id` (8–128 safe
identifier characters). Reuse that identity only when retrying the same logical evaluation. An
exact durable retry is a no-op; reuse with different evidence fails closed instead of creating a
duplicate. There is no Hugging Face discovery, candidate ranking, or download step.

## Protected evaluation

The real run acquires the repository-owned exclusive maintenance window: the isolated gateway
identity takes the shared GPU lease, fences owner and guest inference, drains admitted work, and
captures stable llama-swap residency before the evaluator can unload or launch anything. The
opaque release token remains in memory and only this run can close its window. Missing or rejected
maintenance authorization fails before evaluation. The evaluator reserves the final 320 seconds
of the server-owned TTL for cancellation and residency restoration; probe work is aborted before
that deadline rather than being allowed to outlive the lease.

```bash
# Resolve M5_MAINTENANCE_KEY from the approved private operator credential source first.
# EVAL_MODEL_GATEWAY_URL is the verified gateway origin; a real run has no default (INFER-563).
EVAL_MODEL_GATEWAY_URL=<verified-gateway-origin> \
npx tsx scripts/evaluate-model.ts \
  --evaluation-id manual-eval-muse-glimmer-20260904-01 \
  --model-id meta-models/Muse-Glimmer-30B-GGUF \
  --gguf /home/magnus/models/muse-glimmer-30b/muse-glimmer-30B-kquant-dynamic.gguf \
  --quant KQ_DYNAMIC
```

Before it opens the maintenance window or loads a model, the evaluator proves that the configured
registry can be opened and atomically replaced by its effective identity. A failure names only the
registry operation, path, and errno class. The deploy tool prepares that exact file at mode `0600`
and its immediate parent at `0700` for the unprivileged deployment/evaluation identity; it never
recursively changes `data/`. `scripts/deploy-gateway.sh verify` repeats a read-only appendability
check and reports the effective uid without touching the roster or loading a model.

The atomic writer holds `model-scout-registry.jsonl.lock` only for the synchronous commit. An
unclean process death can leave that lock behind; preflight and deploy verification then fail
before any GPU work and name the exact lock path. The lock contains the evaluator PID and creation
time. Inspect that metadata, prove with `ps -p <pid> -o pid=,etime=,command=` that the owning process
is absent, and confirm `GET /admin/maintenance/window` reports inactive. Only then remove the exact
stale lock and rerun the read-only deploy verifier; never remove a lock held by a live evaluator.

The evaluator requires llama-swap's unload request to succeed and `/running` to prove empty before
it starts a loopback-only ephemeral llama-server. It runs the deterministic probe battery
sequentially, commits one content-blind registry row using lock + fsync + atomic rename, restores the pre-run resident model when one
was ready, and only then releases the exclusive window. Spawn failures, termination signals, and
TTL cancellation follow the same cleanup path. The maintenance credential is stripped from the
llama-server child environment. The evaluator does not move, delete, register, or promote the
artifact. A `winner` is evidence for review, not a roster command.

## Evidence and routing

`GET /portal/model-evals.json` exposes the latest content-blind rows for the portal. The routing
generator may consume a sufficiently fresh manual evaluation when the capability ledger is thin;
unknown or weak evidence still escalates to the frontier. Any live roster change requires the
separate owner-reviewed roster workflow.

## Sanctioned paths only: never a hand-started model server (INFER-616)

A hand-started model server once ran outside gateway auth, admission, the GPU lease and
llama-swap's residency accounting while the host was under memory pressure. Details are in the
private operations tracker (INFER-616).

A candidate model, a pinned experiment model or a benchmark reaches the M5 through one of these
paths only:

| Need | Path |
| --- | --- |
| Evaluate a staged GGUF | `scripts/evaluate-model.ts` (above), run by the owner or inside an owner-approved envelope: exclusive window, loopback-only ephemeral server, restoration |
| Another project needs a pinned model (fixed build and file hash) | a grant-only roster entry served by the gateway, with attestation in `GET /v1/models` and a scoped key (INFER-574/607/608, `docs/roster-change-runbook.md`) |
| A small CPU decision model several projects evaluate through the gateway | the CPU eval lane: `gille-eval-cpu@<id>` sidecar, gateway-key only, loaded by `deploy/eval-cpu/install.sh add` inside the exclusive window, and at boot before the gateway starts (INFER-597, INFER-803) |
| A CPU-only model for a project's own agent | inside that project's capped unit, on a UNIX socket only (`docs/m5-onbox-remote-control.md`, INFER-596) |
| A bounded GPU experiment that cannot run through the gateway | an owner-approved controlled-evaluation envelope (AGENTS.md) started with `npm run maintenance:gpu` (`docs/gpu-window-launcher.md`), or the release canary (`npm run op -- canary`, `docs/release-canary-runbook.md`); the INFER-563 window rules apply |
| Ordinary inference | the gateway, with your own key |

Never do the following, whoever asks and whatever an experiment protocol says:

- Start `llama-server`, `llama-cli`, `llama-bench`, ollama, vllm or similar from an ssh login, tmux
  or `systemd-run --user`.
- Bind a model server to the tailnet, the LAN or `0.0.0.0`.
- Put a key on a command line (`--api-key`). Every local account can read `/proc/<pid>/cmdline`.
  Use `--api-key-file` or `LoadCredential` inside a supervised unit.
- Let another project's agent log in to the M5 as the owner. Projects get their own account and
  unit (the INFER-596 pattern) or use the gateway.

Enforcement and detection:

- **Host guard (INFER-595, `deploy/README.md` "Host guard"), once the owner has applied it:**
  - caps login slices at 16 GiB;
  - removes human accounts from the GPU groups;
  - drops new inbound tailnet traffic except ssh and the gateway, including Docker-published ports.
- **Observer (INFER-594):**
  - raises a **critical** alert for a model server of 4 GiB or more outside the supervised units;
  - raises a **critical** alert for a GPU user that is not in a system unit;
  - raises a **critical** alert for any user-session listener on the tailnet;
  - its notifier pushes these alerts to the owner within a few minutes (`docs/m5-observe.md`).
- **Stopping a process found this way:** only the owner may stop it directly (ADR-010). An agent
  files or updates the INFER ticket and reports it.
