# Roster change runbook (`npm run op -- roster`)

- **Tickets:** `INFER-607` (this procedure), `INFER-574` (first use: agent-swarm's pinned
  Qwen4-35B-A3B Q8_0), `INFER-583` (LFM3-1.7B)
- **Procedure:** [ADR-011](./adr-011-guided-operator-procedures.md); code in
  `src/homeserver/op/procedures/roster.ts`, runner `scripts/roster-change.ts`, pure logic
  `src/homeserver/roster-change.ts`; the transaction itself is `promoteTransactionally` in
  `scripts/promote-manual.ts`
- **Config:** `deploy/roster/current.json` (reviewed in a PR; one change at a time)

## Order for a grant-only model (INFER-574)

The gateway with grant-only support (PR #608) must be deployed and restarted with the key in
`HOMESERVER_GRANT_ONLY_MODELS` **before** the roster run; the dry run refuses otherwise. The
gateway must be able to read `/etc/gille-inference/attestations` (no `InaccessiblePaths` over it).

## What it does

Adds one llama.cpp, Gufo or Loom chat entry to the llama-swap roster, or replaces one, without breaking the
INFER-563 rule: llama-swap is restarted only inside a verified exclusive maintenance window that
is held until the previous residency is restored. The owner runs one command on the M5, as
`magnus`, from a clean checkout of merged `main`:

```bash
cd ~/repos/gille-inference && git checkout main && git pull --ff-only && npm ci
npm run op -- roster run
```

The tool checks the checkout and the box and asks for the sudo password. It mints a short-lived maintenance key
`op-roster-<run>-k<n>` (2 h) that nobody sees, and dry-runs the runner as root in the unit's exact
environment. Then it asks the owner to type `roster`, starts the transient root unit and waits.
When the unit has exited, it verifies the receipt, revokes the key and prints the result block for
the ticket.

Inside the unit the runner:

0. Validates that no directory on the way to an artifact, and no artifact (GGUF, runtime,
   projector), is group- or world-writable; anything else is refused, in the dry run too. The tool
   changes no permissions itself: a write handle opened before a chmod would survive it, so the
   owner runs `chmod go-w` on the files before the run (for SWARM's GGUF:
   `chmod go-w ~/models/qwen4-35b-a3b/Qwen4-35B-A3B-Q8_0.gguf`). It re-checks the GGUF hash, the runtime's `--version`, that
   `gateway.env` lists the key in `HOMESERVER_GRANT_ONLY_MODELS` when the config says
   `grantOnly: true` (last assignment, as systemd reads it), and that the **running** gateway hides
   the key: the maintenance- or admin-scope `GET /admin/models/grant-only` must list it. That endpoint returns the
   gateway's loaded list and reads nothing else, so the check sends no backend request and cannot
   load a model (also in the dry run). An older gateway answers 404 and the run is refused. Finally the listeners on the gateway
   port and 8091 must belong to home-gateway and llama-swap.
1. Opens the exclusive maintenance window (config: 30–60 minutes; the TTL ends 3 minutes before
   the approved end, after the GGUF hash) and drains for at most 60 s.
2. Refuses, without changing anything, unless at most one model was ready (or models that one resident set holds, see below) and `/running`
   matches the window's evidence.
3. Removes any old attestation for the key, then starts the change only if at least 1,250 s of
   the window are left (the worst case of every
   bounded step that follows: each command has a 90 s limit, warm-up 180 s, restore 300 s).
   Runs promote-manual's transaction under its lock and recovery record: backup → apply → read
   back → `systemctl restart llama-swap` → listed → warm-up. Any failure restores the backup and
   restarts the service. If another promote-manual holds the lock, it stops without touching
   llama-swap and keeps the fence.
4. Unloads everything, reloads the model that was ready before (2-token request), and proves that
   llama-swap's residency is exactly that model (or those models), ready.
5. Checks oom_kill and the guarded units (home-gateway, cloudflared, claude-rc unchanged;
   llama-swap active).
6. Writes `/etc/gille-inference/attestations/<key>.json` right after a successful transaction
   (it describes the roster entry; a rolled-back or failed change leaves no attestation). The file is root-owned 0644 and holds
   the GGUF file name and sha256, the runtime commit, the spec sha256, the ticket and the time,
   but never a path.
7. Releases the window only when no recovery record is left, there is no host anomaly and
   residency is proven. Otherwise the gateway keeps the fence only until its TTL (at most the
   approved window): after that, traffic flows again whatever state llama-swap is in, so the owner
   looks at the box as soon as the result is not GO.
8. Revokes its own key after a verified, released run. GO also requires the attestation whenever
   the roster changed.

Evidence (`plan.json`, `window.json`, `receipt.json`, `summary.md`) is written by root to
`/var/lib/m5-roster/runs/<run>/<time>/`, root-owned 0755/0644, so the runner never writes through a
path the operator account controls, and `op` reads it without sudo. The attestation states the
hash that was verified at promotion time; it does not re-hash the file later.

## Removing an entry (INFER-750)

`npm run op -- roster remove` takes entries out of the roster: up to eight in one window with one restart,
all of them or none (INFER-773). Its config is `deploy/roster/remove.json` (`ticket`,
`action: "remove"`, `models`, `windowSeconds`), so `current.json`
keeps describing the entry it last changed. The window, key, dry run, confirmation (type `remove`),
backup, rollback, restoration and `roster recover` are the same as for a change. What differs:

- **It refuses before anything changes** when an entry is missing or ambiguous, when no other entry would
  be left, when any line that stays and is not a comment still names a removed model or one of its
  aliases (a preload hook, a group, or a path with a directory named exactly like the model; the error
  gives the line), or when one of the models is loaded: residency must be the same
  afterwards, so load another model or let it idle out first. It does not check whether another entry
  uses the same weight files; check that before deleting them. Only entries removed together may name each other.
- **Success means** that llama-swap lists exactly the models it listed before, without the removed ones.
  Any other list restores the backup. Their attestations are deleted only after that.
- **It deletes no files.** Weights and runtime stay until the owner approves the deletion in a separate
  step. Until then the way back is a new `add` with a reviewed spec. Write it from the old entry in
  `<backupId>.yaml` beside the live config (the receipt and summary name it). Never copy that file back
  or restart by hand (INFER-563).
- **If only the attestation is left** (the receipt says `promoted: true`, `attestationRemoved: false`, or
  the runner died before writing a receipt and the entry is already gone from the live config),
  a rerun refuses because the entries are already gone. Run `op roster remove abort`, then delete
  `/etc/gille-inference/attestations/<model>.json` for each removed model as root with the owner's approval.
- **It refuses while the gateway's routing table names one of the models**, in the dry run and again inside the
  window, whether or not `HOMESERVER_USE_ROUTING_TABLE` is on. It reads the adopted database when `gateway.env`
  sets `HOMESERVER_ROUTING_TABLE_PATH`, otherwise `docs/m5-routing.json` in the deployed tree. Adopt a reviewed
  replacement first ([micro-routing](./constitutional-micro-routing.md)): a deploy keeps the adopted table.
  The check does not see a route to an entry's alias, a path set in a systemd drop-in, a JSON table edited without
  a gateway reload, or an older table that a rollback or an expired candidate brings back. Rule those out by hand,
  and do not roll back to a table from before the removal.
- In the same pull request as `remove.json`, add the models to `RETIRED_MODEL_IDS` in
  `src/homeserver/routing-table-generator.ts`: their old evidence must not win a route. Take an id out again if
  the model comes back, or it is never routed.
- Remove the model's `HOMESERVER_HOST_MEMORY_MODEL_BUDGETS_GIB` entry afterwards; a budget for a model
  that is not served is harmless but misleading. Before the removal, check that no other line in `gateway.env`
  names the model (`HOMESERVER_REVIEW_CASCADE_*_MODEL`, `HOMESERVER_SHADOW_LANE_MODEL`,
  `HOMESERVER_DISAGREEMENT_GATE_MODEL`, `HOMESERVER_CODE_LOOP_MODEL`).

An agent start after the owner's yes uses these facts and no `spec`, `gguf` or `runtime`:

```bash
npm run op -- roster remove run --approved-by-chat <msg-ref> --not-after <UTC> --residents <models|-> \
  --expect runner=<sha12> --expect model=<key,key,…> --expect action=remove \
  --expect config=<sha12 of deploy/roster/remove.json> --expect gateway=<first 12 of .deployed-commit>
```

## Models that stay loaded together (INFER-746)

`npm run op -- roster residents` changes which models llama-swap keeps loaded at the same time, and their
idle timeouts. Its config is `deploy/roster/residents.json`:

- `sets`: lists of 2–3 served models that may be loaded together. Put the heaviest set first: the run proves
  that one. A model outside every set still runs alone and evicts the others. `[]` removes the sets again.
- `ttl`: new idle timeouts in seconds for the named entries; `0` never unloads by itself. A model that leaves the
  sets must get another value.
- `minFreeGib`: usable host memory that must be left while the first set is loaded.

The window, key, dry run, confirmation (type `residents`), backup, rollback, restoration and `roster recover`
are the same as for a change. The differences:

- Inside the transaction the runner loads every model of the first set, lets them all compute at once, and
  requires all of them still ready with `minFreeGib` left. Otherwise the old config returns. When the config
  already says the same, nothing is written, but the proof still runs. If it fails then, there is no older config to return to: the sets
  stay until a run with `"sets": []` takes them away. The proof is one
  short request per model: it does not show the memory of long prompts or how much slower they get.
- The gateway has its own copy of the sets (`HOMESERVER_RESIDENT_SETS`). **To add a set**, run this first and
  change the gateway after it. **To take one away**, change the gateway first **and restart it**. The dry run refuses while
  `gateway.env` still names the set, but it cannot see a missing restart. Between the two steps of adding a set,
  the gateway's memory check still counts on an eviction that no longer happens, so do them close together.
- With sets in place, every roster run accepts and restores two loaded models if one set holds both. When
  the sets go away, only the chat model is loaded again.
- It writes a marked `routing:` block just above `models:` and refuses a config that groups models in any
  other way, or where the block was edited by hand.
- A later `replace` of a member writes the `ttl` of its spec again: run this once more afterwards.
  `roster remove` refuses a model that a set still names.
- Release canaries, Gate B and `scripts/evaluate-model.ts` still handle only one loaded model.

The way back is a pull request with `"sets": []` and the old `ttl` values (today `1800`), run the same way.
An agent start uses the facts `runner`, `action=residents`, `config` and `gateway`.

## Gufo entries (INFER-545)

A Gufo spec goes through the same run. Its config has `gufo` pins instead of `runtimeCommit`:

- `imageSha256`: the digest of the image the closure came from. Its first 12 characters must name the
  release directory in the spec's `runtime_bin`, and they are the `runtime` fact of an agent start.
- `launcherSha256` and `envSha256`: the installed `gufo-server.sh` and `gufo-runtime.env`.
- `draftSha256` and `mmprojSha256`: required exactly when the spec has a draft model or a projector.
- `shardSha256s`: required exactly when `gguf` names the first shard of a split model (`-00001-of-000NN.gguf`).
  It lists the other shards in order; `ggufSha256` pins the first. Gufo opens them all by itself.

Gufo 0.38.1 speculates with `speculative: dspark`, 0.45.0 with `speculative: mtp`; `draft_model` names the
drafter for either.

The runtime must already be installed with `scripts/stage-gufo-runtime.sh install`
([deploy/README.md](../deploy/README.md)); that step touches no service and needs no window. The runner
never executes Gufo in its checks. It requires the release directory and every `/nix/store` path in
the env file to be root-only, and all pinned files to match. It does not re-hash the closure: the
install step verified it against the approved manifest. `imageSha256` therefore names the source; what
binds the runtime is the launcher and env hashes plus that install check. A Gufo entry cannot be
grant-only yet, because the gateway publishes only attestations with a llama.cpp commit.

After the ordinary warm-up the transaction also asks the new entry for one forced tool call and, with
a projector, for the colour of a small test image. The warm-up and both probes share one 180 s
deadline. A wrong answer rolls the change back like any other failure. This proves that the
capabilities work, not how good they are; quality evidence belongs in the ticket.

## Loom entries (INFER-537)

A Loom spec (`runtime_kind: loom`) also goes through the same run. Its config has an empty `resolve`
and `loom` pins instead of `runtimeCommit`:

- `manifestSha256`: the reviewed package manifest under `deploy/canary/loom/`. It names every file of
  the engine, the model programs, the weights, the projector and the draft heads with its sha256. Its
  first 12 characters must end the release directory's name, and they are the `runtime` fact of an
  agent start.
- `launcherSha256`: the installed `deploy/loom-server.py`.
- `ggufSha256` is the spec's `gguf`, the first shard of the target weights; the manifest must agree.

The release must already be installed with `scripts/install-loom-runtime.py`
([deploy/README.md](../deploy/README.md)); that step touches no service and needs no window. The runner
requires every file of it to be root-only and re-hashes the whole release against the manifest (about
as long as hashing any GGUF of that size). It executes nothing of it in its checks. The tool-call
probe, the image probe (with `image: true`), the shared 180 s deadline and the rollback work as for
Gufo, and a Loom entry cannot be grant-only yet for the same reason.

For an id in `LOOM_MODEL_IDS` the attestation has a second use (INFER-701): the gateway enforces JSON formats
and forced tool calls only while it names a manifest in `LOOM_CONSTRAINT_MANIFESTS`. Change the entry only through
this runner. Deploy the gateway first and change the entry after it; to go back, change the entry first. A gateway
older than INFER-701 sends `/delegate` task types that imply JSON to this entry without a table, and the changed
package refuses them. Until both are in place, JSON formats and forced calls get `400`. The run's own tool-call probe
sends no table, so afterwards send one `json_schema` request and one forced call through the gateway.

INFER-745 replaces the package's server with one that has a repaired prefix cache and adds the optional spec fields
`prefill_capacity` and `prefix_cache_capacity`. Its manifest must be in the running gateway's
`LOOM_CONSTRAINT_MANIFESTS` before the entry changes, and the full-memory run in
[release-canary-runbook.md](./release-canary-runbook.md) must have passed as defined there. To go back, run `op roster run` from a clean checkout of
`3c555149` (`git checkout --detach 3c555149 && npm ci`): that commit is on `main`, and its config and spec are the
entry served before. No revert PR is needed first, but `main` must follow. The earlier release
(`…-tools-sdk-0.3.0-6a12716d98d2`, with its own launcher) stays on disk until the owner says otherwise.

INFER-812 changes one model program of that package. Order: gateway with manifest `23336b5e82f8` approved, then the
release, then the entry. Give the release it replaces (`…-r2-sdk-0.3.0-e7b8fa65faaa`) as the last argument to
`install-loom-runtime.py`, so that the weights are linked, not copied. To go back, run `op roster run` from a clean
checkout of `affd8408`, whose config and spec are the entry served before; both manifests stay approved, so the gateway
need not change. `replace` writes the spec's idle timeout, so when the resident set is in use, run
`op roster residents` once more after either change.

To return to the stock package, restore this config and the spec from commit `9ddee873` with action `replace`, and
keep its release directory (`…-123d03a713ca`) on disk until the owner says otherwise.

The rollback spec is the model's llama.cpp spec; keep its weights on disk until the owner says
otherwise.

## Nimble on Loom, and back (INFER-731)

`bespoke-nimble-9b` is a System One decision model and goes through the same run. Its two configs lie
beside `current.json`; copy the wanted one to `deploy/roster/current.json` in a pull request first.

- [`nimble-loom.json`](../deploy/roster/nimble-loom.json) has `loom` pins like a chat model. The release holds
  our adapter, the tokenizer files, the model programs and the weights. `launcherSha256` is
  `deploy/loom-nimble-server.py`, installed under the usual name `loom-server.py`. The spec also names `python`,
  the environment of the installed PyTorch release. It is not re-hashed: the run requires that only root can
  change any file of that release, which must stay installed for it.
- [`nimble-pytorch.json`](../deploy/roster/nimble-pytorch.json) is the way back. Its `native` pins name the commit
  the release was installed from (the `runtime` fact of an agent start) and the hash of the adapter script;
  `ggufSha256` pins the adapter weights. The helpers, the environment and base weights inside the release are not
  re-hashed; the run requires that only root can change them.
  The script lies apart from the release, under `/opt/gille-systemone-adapters/sha256-<its SHA256>/`. The older copy
  inside the release refuses `input_token_limit` and is not used.

A replacement writes only the fields of the spec. For Nimble the dry run refuses when the live entry has others
(`liveEntryDroppedFields`). Before the first switch, prove that the way back describes today's entry. `op` reads only `current.json`, so
call the runner itself, as root with the owner's yes, from the clean checkout. It needs no key and changes nothing:

```bash
sudo /usr/bin/env HOME="$HOME" "$(command -v node)" --import tsx scripts/roster-change.ts --dry-run --config deploy/roster/nimble-pytorch.json
```

Anything but `liveEntryMatchesSpec: true` and `ready: true` stops the switch.

Stage and install the Loom release before the run. Neither step touches a service or needs a window:

```bash
M=deploy/canary/loom/bespoke-nimble-9b-q8-sdk-0.3.0.json
python3 -I scripts/stage-loom-canary.py --manifest $M <manifest-sha256> <staging-dir>
sudo /usr/bin/python3 -I scripts/install-loom-runtime.py install <staging-dir> $M <manifest-sha256> \
  deploy/loom-nimble-server.py <launcher-sha256> <release-dir>
```

The model programs and the GGUF are linked from local copies made with
[`experiments/loom-nimble`](../experiments/loom-nimble/README.md) and
[`scripts/nimble-convert-gguf.py`](nimble-llamacpp-plan.md). Then run `<release-dir>/loom-server.py --python
<python> --check` as the service account: it loads the tokenizer without a GPU and prints `ready`.

The warm-up sends one typed question and checks the probabilities. There is no other probe, so
afterwards send one call with several questions and `input_token_limit` through the gateway, and check
that `usage` counts the shared text once. A request that hangs in Loom ends after 120 s and the entry starts again.
If the process is stuck inside the GPU driver it cannot be stopped until the driver lets go, and answers 503 until then.

## Agent start after the owner's yes in chat (INFER-671)

The owner does not have to run it (INFER-655 pattern; [ADR-011](./adr-011-guided-operator-procedures.md)).
The agent asks the owner in the thread for one roster run. The ask names the model and action, the
ticket, the GGUF and runtime pins, the live gateway commit, the models loaded in llama-swap just
before the ask (from the host snapshot; passed as `--residents`), the window length and the absolute
end time, and says whether the old weights stay on disk for a rollback. After the owner's written yes, the
agent starts it from the owner's Mac Remote Control session over `ssh m5`, as `magnus`, from a clean
checkout of merged `main`, without typing `roster`:

```bash
npm run op -- roster run --approved-by-chat <msg-ref> --not-after <UTC> --residents <models|-> \
  --expect runner=<sha12> --expect model=<key> --expect action=<add|replace> \
  --expect config=<sha12 of deploy/roster/current.json> --expect spec=<sha12 of the spec file> \
  --expect gguf=<first 12 of ggufSha256> --expect runtime=<first 12 of runtimeCommit> \
  --expect gateway=<first 12 of .deployed-commit>
```

Every fact must equal what the dry run and the live `.deployed-commit` report, or nothing starts
(`APPROVAL_MISMATCH`). One reference starts at most one run (`APPROVAL_USED`), and a run that would
hold the window past `--not-after` is refused (`APPROVAL_EXPIRED`). `--not-after` bounds the
window; a stop that lands in the middle of a transaction may still finish restoring within the
unit's stop grace after it, as for the canary.

The unit of every real run (typed or agent) gets `ROSTER_APPROVED_RUNNER`,
`ROSTER_APPROVED_CONFIG_SHA12` and `ROSTER_APPROVED_SPEC_SHA12`. An agent start also gets
`ROSTER_APPROVED_RESIDENTS` and `ROSTER_APPROVED_GATEWAY`. Before the window opens, the runner
refuses a dirty or different checkout, a changed config and a changed spec. `git status` can run
the repository's own filters, so it runs as the checkout's owner (`setpriv`), never as root, with
`--no-optional-locks` so it never rewrites the owner's index, and with the owner's `HOME` so it
reads the same global excludes as `op`'s own check; the dry run runs the same check and
must report `worktreeClean: true`. The unit runs as root from the owner's checkout, so these pins
are defence in depth: the real gate is `op`'s checkout verification right before start, and this
crosses no new boundary only because the operator account already has full sudo. Right after the window opens, before
anything changes, it re-checks the resident set and the live `.deployed-commit`. On drift it stops
with no change and releases the unused window.

`roster recover` stays owner-only: an agent start is refused there.

## When the result is not GO

- **Rolled back:** the previous config is live again and the receipt says why. Fix the spec in a
  PR and run again.
- **Recovery record left (`promote.pending`):** the transaction was interrupted between backup and
  verified rollback. **Do not run `promote-manual --recover` by hand**: it replaces the live config
  and restarts llama-swap, and once the failed run's fence has expired that restart would happen
  while the gateway admits traffic (an INFER-563 violation). Instead, run the owner-confirmed
  fenced recovery command (`INFER-620`), which opens a fresh verified exclusive maintenance window,
  runs recovery under the `promote-manual` lock, restores the previous resident, proves residency,
  and releases the window only after verification:

  ```bash
  npm run op -- roster recover
  ```

  *(Supports `plan|run|status|stop|finish|abort`; owner-confirmed only with `recover` — agent start
  is disabled. Requires `promote.pending` and its backup file on disk.)*
- **Restoring the previous resident:** a System One decision model (for example `clef-flash`) is
  reloaded through `/v1/systemone`, every other model with a 1-token chat request, the same
  requests gate B uses.
- **Residency not restored or host anomaly:** the window stays fenced only until its TTL, then
  traffic resumes. Look at
  `systemctl status llama-swap`, `journalctl -u <run>` and the receipt before anything else.

## Stopping a run

`npm run op -- roster stop` or `abort` sends SIGTERM. The runner never cuts a transaction: it
finishes promotion or rollback, unloads and restores, and only then exits. systemd waits up to the
full mutation budget plus margin (`TimeoutStopSec` = 1,500 s) before it would kill the unit, and the
short-lived key outlives that.

## Known dependency

The exclusive window takes an `m5-jobd` hold (INFER-604). Before it changes anything, the runner
requires the window's evidence to report `holdModel: "single"` (one confirmed hold, never renewed
mid-window) and a `jobHoldExpiresAt` that is null (no queue installed) or not before the window's
`expiresAt`. An older gateway is refused before the change starts, and the window is released.

## What it never does

- It does not change the gateway configuration, model budgets, keys other than its own, or
  any roster entry except the one in the config.
- It never runs a native spec, a LoRA spec, or a spec with an unresolved
  `/operator-resolve/` path.
