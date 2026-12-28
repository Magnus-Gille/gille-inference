# ADR-011: Guided operator procedures on the M5 (`npm run op`)

- **Status:** Accepted
- **Date:** 2026-12-10
- **Decider:** project owner
- **Related:** `INFER-577` (this tool), `INFER-558` (gate B, the first procedure), `INFER-563`
  (the next candidate: roster promotion in a maintenance window), `INFER-341` (hardware-key
  presence for privileged keys), [ADR-010](./adr-010-m5-host-security-ownership.md),
  [`gate-b-calibration-runbook.md`](./gate-b-calibration-runbook.md),
  [`release-canary-runbook.md`](./release-canary-runbook.md) (`INFER-592`, the second procedure)

## Context

On 2026-12-10 gate B stalled after the owner had pasted about ten `sudo`/`grep`/`systemd-run`
commands without feedback between them. It was unclear which key was meant (the owner key in the
deploy env file is agent scope and got 403 on the maintenance window), an ad hoc `systemd-run`
mint died with `200/CHDIR` because the gateway runs in its own mount namespace, an empty key ended
up in a file in `$HOME`, and a terminal without terminfo on the box broke `nano` and the
`systemctl` pager. Key handling has gone wrong the same way in other operator steps. Agents may not
run these steps on the M5 themselves (ADR-010), so the owner runs them, and the procedure has to
explain and check itself.

## Decision

Operator work on the M5 that needs root, a privileged key or a backend mutation inside a window is
written as a **guided procedure** and run by the owner with one command:

```bash
npm run op -- <procedure> plan|run|status|stop|finish|abort
npm run op -- keys [sweep]
```

The framework (`src/homeserver/op/`) owns everything that is the same for every procedure. A
procedure (`src/homeserver/op/procedures/<name>.ts`, registered in `registry.ts`) supplies only its
own read-only preflight, root-side preparation, unit, dry-run reading and finish check. Gate B is
the first procedure; the next one is a new file, not a new tool.

The framework's contract:

1. **Verify, do not mutate, the checkout.** HEAD clean, an ancestor of `origin/main`, and
   `node_modules` at the lockfile's versions. Otherwise it refuses and prints the two commands. The
   SHA is stored in the run, and a run never resumes on another SHA.
2. **Read-only checks first, sudo after them.** `sudo -n true` first; only if that fails one
   interactive `sudo -v` (INFER-655: on a host whose owner account is NOPASSWD, `sudo -v` still
   prompts because of the default `(ALL) ALL` rule). Then `sudo -n` per command and `sudo -k` at
   the end. As root only system binaries run (`systemctl`, `systemd-run`,
   `nsenter`, `install`, `grep`, `sha256sum`, `ss`, `cat`, `rm` and `/bin/sh` with the pinned root
   script); node/tsx never run as root. `plan` prints every root command with its reason. Because
   the owner already has full sudo, the pinned argv is transparency, not a security boundary.
3. **Short-lived keys that nobody sees.** A procedure declares scope, lifetime and credential name.
   The pinned root script (`op/root-script.ts`) mints `op-<run-id>-k<n>` through the reviewed
   gateway-namespace path (`nsenter -t <MainPID> -m` + `runuser -u gille-gateway`, kept identical to
   `client/m5-provision.mjs` by a test) and writes the key straight from the CLI's stdout into
   `/run/m5-op/<run-id>/<credential>` (tmpfs, 0700/0600, umask 077). The tool never reads it.
   systemd hands it to the unit with `LoadCredential=`; the source file is deleted as soon as the unit
   is active. Keys are revoked only after the procedure has verified its end state; on failure they
   are kept for `finish`/`abort`, and expiry is the backstop. A revoked alias is never reused.
4. **Dry run in the unit's exact identity and environment**, with the same credential, before the
   one typed confirmation. The procedure parses the dry run and checks each field.
   **Agent start (INFER-655, owner decision 2026-12-20).** A procedure that defines
   `approvalFacts` (`canary`, `gate-b`, and since INFER-671 `roster` but not `roster recover`) may instead be started by this project's agent, from the
   owner's Mac Remote Control session over `ssh m5` as the owner, with
   `run --approved-by-chat <ref> --expect runner=<sha12> --expect <fact>=<value> … [--no-wait]`.
   The owner approves one run in chat after seeing the facts (for `canary`: model, config hash,
   tool_choice none grading mode, runner commit, live gateway commit re-read at start; for
   `gate-b`: live llama-swap config hash, planned load count, runner commit, live gateway commit
   re-read at start; for `roster`: model key, action, config and spec hashes, GGUF and runtime pins,
   runner commit, live gateway commit re-read at start, and the resident set from the host snapshot); `<ref>`
   names that message. The engine compares
   the facts found after the dry run with `--expect` exactly (same keys, same values) and refuses
   with `APPROVAL_MISMATCH`, starting nothing, on any difference. It journals `agent-approved` with
   a sha256 fingerprint of the reference and the facts. One reference starts at most one run: the
   fingerprint is bound to the run in the same state write as its start intent, and a second run with the same
   reference is refused with `APPROVAL_USED` (a run refused before its start does not consume it).
   The unit gets the approved commit and config digest (`CANARY_APPROVED_RUNNER`,
   `CANARY_APPROVED_CONFIG_SHA12`) and its preflight stops if the checkout or config it runs
   differs; it also refuses a dirty worktree, and `op` re-verifies the checkout (clean, same
   commit) right before the start intent (`CHECKOUT_CHANGED`) and journals the unit name and
   full launch spec of the dry run and of the start (`launch[-dryrun]-<sha12>.json` in the run
   directory, sha256 in the journal) before starting
   it. The approval also carries an absolute end, `--not-after <UTC>`: a run whose occupation
   (`occupiedUntil`, for the canary the exclusive window end) would end after it is refused
   (`APPROVAL_EXPIRED`) as an estimate before sudo and again before the key, and exactly at start.
   It carries the approved resident set (`--residents`), which the canary unit checks after the
   drain: a model outside it stops the run before any server starts (fewer is allowed). The
   unit also re-reads the live gateway commit after the window opens and stops on a different or
   missing `.deployed-commit` (`CANARY_APPROVED_GATEWAY`).
   Cleanup of the staged copy never blocks key revocation; a failure is a warning and is retried.
   **Immutable release (INFER-656).** The canary's `prepare` stages the verified commit with
   `git archive` plus the lock-verified `node_modules` into `~/m5-op/stage/<run-id>/`, writes
   `.op-release`, and makes it read-only; the dry run and the live unit both run from there
   (`WorkingDirectory`), so the runner and every helper script its arms load are the approved
   commit whatever happens to the shared checkout. The runner refuses a staged tree that is
   writable or whose release differs. `finish`/`abort` remove the copy.
   A procedure without `approvalFacts` is refused (`AGENT_START_NOT_ALLOWED`) before any
   state, sudo or key. Every other check (checkout, preflight, key, dry run, lock, finish
   verification) is unchanged. The agent never types the confirmation word into a terminal.
   `--no-wait` returns after a verified start; the agent runs `finish` later.
   **Limit:** the tool cannot verify that `<ref>` is really the owner's yes; it trusts the caller.
   The agent passes only the id of a message the owner wrote himself (or one the chat server copied
   from him verbatim) that approves this run after the facts were shown, never an agent's message.
5. **Resumption from reality.** Run state lives in `~/m5-op/runs/<run-id>/` (0700/0600), but each
   command re-derives the situation from systemd, the key inventory and the key file. An intent is
   written before every action. A key is reused only when its alias is active, its file exists and
   enough lifetime remains; otherwise it is revoked and a new one minted. A unit that was ever
   started is never started again; then only `status`, `stop`, `finish` and `abort` apply.
   Preflight, dry run and confirmation always run again. One lock per host stops concurrent runs.
6. **`abort` is safe from any state.** It stops the unit gracefully (only if its `TimeoutStopSec`
   covers recovery), reports what still needs the owner, revokes every active `op-<procedure>-*` key
   and empties the procedure's `/run/m5-op` directories. The tool itself never loads, unloads or
   restarts a backend (INFER-563): the procedure's unit does that inside its own window, and a window
   that is not proven released is released by the server at its TTL.
7. **Terminal and leaks.** No editor, pager or TUI; plain lines; children get `SYSTEMD_PAGER=cat`
   and a TERM with terminfo. Output, journal (`journal.jsonl`) and the pasteable `receipt.md` are
   built from fixed text plus values that pass an allow-list (`op/journal.ts`); a value outside it
   is replaced, not regex-scrubbed. A canary test runs the whole flow with key-shaped strings in
   every unexpected place.
8. **Every failure has a code.** The shared catalog (`op/errors.ts`) plus the procedure's own say
   what happened and what to do next, in Swedish.

`npm run op -- keys` lists active `op-*` keys with expiry and whether a run still owns them;
`keys sweep` revokes the ones without an open run. Other credentials are filtered out before
anything is printed.

## Consequences

- The owner runs `plan`, then `run`, types one word, and later `finish`. No key is pasted, shown or
  stored in `$HOME`.
- A new operator task (INFER-563 roster promotion, a migration, a benchmark window) is a new
  procedure file with its own tests against the fake host in `tests/op-fake-host.ts`.
- Units that use a key must read it from `$CREDENTIALS_DIRECTORY/<credential>`; gate B's runner
  does, and still accepts `M5_MAINTENANCE_KEY` for other callers.
- Mac-side deploys (`scripts/deploy-gateway.sh` with the Keychain helper) are not changed by this
  decision. INFER-578 adds the Mac-side counterpart, `npm run deploy:gateway`
  (`scripts/deploy-guide.mjs`): the same plan/run/status/abort shape and chat approval, but outside
  this framework, because it runs on the Mac, needs no root and mints no key.

- INFER-341 adds an owner-only `maintenance` scope for the keys these procedures mint, so that they
  need no admin key and no YubiKey touch. A gateway older than PR #799 refuses the mint, so after a
  rollback below it, run these procedures from a checkout of that same older commit.

## Rejected alternatives

- **A better runbook or a shell script:** still blind, without state or checks between steps.
- **An agent running on the M5:** ADR-010 forbids agent sessions with sudo or outside supervised
  units. (The INFER-655 agent start runs on the owner's Mac and invokes the tool over ssh as the
  owner, like the existing deploy path; no agent session runs on the box.)
- **Ansible/just/make:** no typed checks, a new package on the box, and no reuse of the TS modules.
- **A long-lived admin key in a file in `$HOME`:** admin must be explicit and exceptional, and the
  file outlives the run.
- **Minting through `POST /admin/keys`:** needs an admin key already.
- **Keeping the key in the tool and piping it to the unit:** ties an hours-long unit to the SSH
  session. `SetCredential=` leaks through `systemctl show`.
- **The whole tool as root, or `sudo -v` before `npm ci`:** install scripts and code in a tree the
  owner can write would run as root.
- **The tool doing checkout and `npm ci` itself:** it would mutate the code it runs.
- **A TUI library:** terminal-fragile (the Ghostty incident).
- **Gate B only (the ticket's first proposal):** the owner asked for a general framework on
  2026-12-10 because key handling had gone wrong in several operator steps, so the lifecycle and key
  broker are shared from the start and gate B is the first user.
