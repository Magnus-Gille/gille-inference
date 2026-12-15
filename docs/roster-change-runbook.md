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

Adds one llama.cpp chat entry to the llama-swap roster, or replaces one, without breaking the
INFER-563 rule: llama-swap is restarted only inside a verified exclusive maintenance window that
is held until the previous residency is restored. The owner runs one command on the M5, as
`magnus`, from a clean checkout of merged `main`:

```bash
cd ~/repos/gille-inference && git checkout main && git pull --ff-only && npm ci
npm run op -- roster run
```

The tool checks the checkout and the box, asks for the sudo password, and makes the model file and
runtime read-only for group and others. It mints a short-lived admin key
`op-roster-<run>-k<n>` (2 h) that nobody sees, and dry-runs the runner as root in the unit's exact
environment. Then it asks the owner to type `roster`, starts the transient root unit and waits.
When the unit has exited, it verifies the receipt, revokes the key and prints the result block for
the ticket.

Inside the unit the runner:

0. Validates that no directory on the way to an artifact is group- or world-writable, then removes
   group/other write from the GGUF, runtime and projector **before** hashing or executing them (the
   dry run only reports what it will lock, and never executes a runtime others can still write or whose
   path is not proven safe: its version check then reads "deferred" or fails). It re-checks the GGUF hash, the runtime's `--version`, that
   `gateway.env` lists the key in `HOMESERVER_GRANT_ONLY_MODELS` when the config says
   `grantOnly: true` (last assignment, as systemd reads it), and that the **running** gateway hides
   the key from the runner's admin key, which names no model: the key must be in neither the config
   nor the running roster (the gateway's well-formed `/v1/models` lists other entries but not it),
   and then one chat request must get 403 `model_not_allowed`. A gateway that does not enforce can
   only forward a request for a model llama-swap does not serve, so nothing loads. Both checks go
   only to the gateway, also in the dry run. A grant-only `replace` is refused for now: the live
   policy for a key that is already served cannot be proven without loading it. Finally the listeners on the gateway
   port and 8091 must belong to home-gateway and llama-swap.
1. Opens the exclusive maintenance window (config: 30–60 minutes; the TTL ends 3 minutes before
   the approved end, after the GGUF hash) and drains for at most 60 s.
2. Refuses, without changing anything, unless at most one model was ready and `/running`
   matches the window's evidence.
3. Removes any old attestation for the key, then starts the change only if at least 1,250 s of
   the window are left (the worst case of every
   bounded step that follows: each command has a 90 s limit, warm-up 180 s, restore 300 s).
   Runs promote-manual's transaction under its lock and recovery record: backup → apply → read
   back → `systemctl restart llama-swap` → listed → warm-up. Any failure restores the backup and
   restarts the service. If another promote-manual holds the lock, it stops without touching
   llama-swap and keeps the fence.
4. Unloads everything, reloads the model that was ready before (2-token request), and proves that
   llama-swap's residency is exactly that model, ready.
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

## When the result is not GO

- **Rolled back:** the previous config is live again and the receipt says why. Fix the spec in a
  PR and run again.
- **Recovery record left (`promote.pending`):** the transaction was interrupted between backup and
  verified rollback. **Do not run `promote-manual --recover` by hand**: it replaces the live config
  and restarts llama-swap, and once the failed run's fence has expired that restart would happen
  while the gateway admits traffic (an INFER-563 violation). Recovery is an owner-confirmed step
  inside a fresh, verified exclusive window held through residency restoration; until a guided
  procedure for it exists (INFER-620), stop, keep the GPU otherwise idle, and hand the receipt to an
  agent, which files the incident and asks the owner.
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

The exclusive window takes an `m5-jobd` hold (INFER-604). A run is allowed only against a gateway
whose window is covered by **one** confirmed hold for its whole TTL, never renewed mid-window
(INFER-604 PR #632). An empty queue is not enough, because a failed renewal would end the fence
early. Until that gateway is deployed, do not run `roster run`.

## What it never does

- It does not change the gateway configuration, model budgets, keys other than its own, or
  any roster entry except the one in the config.
- It never runs a native or Gufo spec, a LoRA spec, or a spec with an unresolved
  `/operator-resolve/` path.
