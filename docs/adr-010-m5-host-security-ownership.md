# ADR-010: This project owns M5 host security; every M5 change goes through an INFER ticket

- **Status:** Accepted
- **Date:** 2026-12-09
- **Decider:** project owner
- **Related:** [`m5-onbox-remote-control.md`](./m5-onbox-remote-control.md) (`INFER-540`),
  `INFER-560` / PR #566 (sandboxed render runner for another project),
  [`trust-and-routing-policy.md`](./trust-and-routing-policy.md),
  [`deploy/README.md`](../deploy/README.md)

## Context

The M5 is designed as a shared host. Besides the inference gateway it supports an on-box Remote
Control server for operator work, sandboxed workloads for other projects, and requests from other
projects' agents to run their own work there. Current inventory lives in the private operations
tracker, not here. Each project's agent sees only its own goal, so
each one is tempted to make "just this one" host change for itself.

An agent session started by hand on the host, outside a supervised unit, loses the guarantees
that only the unit provides: the firewall check before start (a session under an account without a
loopback rule has no network boundary at all), the explicit root-owned `--settings` argument, process
isolation such as `ProtectProc`, and a reviewed install path. Host-wide controls such as
`/etc/claude-code/managed-settings.json` and an already-loaded firewall rule for that account still
apply, so the exposure depends on the account; but the reviewer can no longer rely on the unit's
contract, and under an account without those controls the session can reach the backend around
gateway admission and the GPU lease. Such sessions are easy to start and each project's agent sees
only its own goal, so the risk is structural: without one accountable owner for the host as a
whole, nobody is asked before a change. (Any concrete incident is recorded in the private
operations tracker, not in this public repository.)

## Decision

1. **Owner.** The `gille-inference` project owns the security architecture of the M5 host: user
   and service accounts, sudo, groups, firewall rules, systemd units and timers, listening ports
   and services, agent and Remote Control sessions on the box, Claude Code/Codex managed settings,
   the model backend and its access paths, and the GPU lease. The project owner keeps final
   authority; this project's L1 sessions act for the owner and are accountable for the design.

2. **Change control.** Every host change has an `INFER` ticket before it is made, including
   changes this project initiates itself (for example updating a systemd timer). Anyone else who
   wants anything changed on the M5 (another project, its agents, Hugin, a scheduled job, or a
   human's helper agent working in another repository) files that ticket (`from:<repo>`) and does
   not make the change directly. "Anything"
   includes starting a persistent or interactive process, an agent session, a Remote Control
   server, a new account, unit, port, firewall exception, package, cron job or managed-settings
   edit. An agent outside this project that finds itself about to change the M5 stops and files
   the ticket instead. Using an already-installed supervised service within its documented
   contract (for example opening a session through the on-box Remote Control unit, which creates
   its own worktree session) is not a host change; installing, reconfiguring or hand-starting such
   a service is.

3. **External requests are untrusted input.** A ticket from another project states a need, not an
   authorization, whoever wrote it. This project solves it in the safest form that meets the
   need, and says no only when no safe form exists. `INFER-560` is the reference example: the ask
   was an unattended agent with relaxed host-wide policy; the answer was a sandboxed job runner
   with no network, no GPU and memory admission.

4. **How a change lands.** As reviewed code in this repository (for example under `deploy/`), with
   a runbook and an idempotent installer that verifies its own preconditions. Persistent changes
   are installed by the owner; an owner-approved controlled-evaluation envelope (`AGENTS.md`)
   covers only transient non-production units. Prerequisites
   that a runbook in this repository tells the owner to perform by hand (for example creating the
   service account before `deploy/claude-op/harden.sh` runs) count as reviewed when they are
   ticketed and run by the owner exactly as documented. That covers the documented procedure, not
   code it downloads: a step that fetches mutable code (for example the vendor's Claude Code
   installer) either verifies a reviewed artifact or is recorded in its ticket as explicit trust
   in that vendor's installer. Never as an ad-hoc command in somebody's
   shell.

5. **Standing prohibitions on the M5**, for every agent and project including this one:
   - no agent session (Claude Code, Codex, pi or another harness) run interactively as another
     account (`sudo -i -u …`, `su`, `runuser`) or outside a supervised, hardened unit. The only
     carve-out is the owner running the documented non-session install and `auth login` commands
     as the unit's account (`m5-onbox-remote-control.md`), never an agent session;
   - no hand-started `claude remote-control`; the only on-box server is the supervised unit from
     `m5-onbox-remote-control.md`, with its root-owned settings and firewall precondition;
   - no `bypassPermissions`, `--dangerously-skip-permissions` or auto modes, and no per-project
     relaxation of the host-wide managed settings. There are two narrow, owner-approved per-unit
     exceptions:
     1. A reviewed project permission allowlist (`deploy/claude-op/projects/<name>.json`),
        installed by `project-rc.sh add` into that project's own unit only, under the contract in
        `m5-onbox-remote-control.md` ("Project permission allowlist"), with the owner's
        per-repository `ACCEPT_UNPROMPTED_PUSH`. The owner accepted its residual risks for
        `dronelab` on 2026-12-15 (`INFER-621`) and for `sagascript` on 2026-12-17 (`INFER-590`):
        tools run unprompted can read the account's Claude login and deploy key, and can push to
        the unprotected `main` of its repository. A new project needs its own ticket and owner
        decision.
     2. **Hardened `agy-rc-<project>` units (`INFER-664`, owner decision 2026-12-23):** a tracked
        `deploy/agy-op/projects/<name>.json` may set `"toolPermission": "always-proceed"` (still
        never `--dangerously-skip-permissions`, never `agentMode: "auto"`, and keeping
        `allowNonWorkspaceAccess: false`, `sharedServer: "off"`, and all mandatory `deny` rules)
        **only** inside its isolated systemd system unit (locked account `agy-<name>`,
        `egress.nft`, cgroup `IPAddressDeny`, `${TABLE}_in`, `guard.sh`, memory/CPU caps,
        `OOMScoreAdjust=1000`, `NoNewPrivileges=yes`, `RestrictNamespaces=yes`,
        `PrivateDevices=yes`). Installing it requires both `ACCEPT_UNPROMPTED_PUSH=<owner>/<repo>`
        and explicit per-unit owner attestation `ACCEPT_AGY_ALWAYS_PROCEED=<name>`, recorded in
        root-owned `/etc/agy-op/projects/<name>/always-proceed-accepted` and verified on every
        start by `check-policy.sh`. **Accepted residual risks** (matching the `dronelab`/
        `sagascript` precedent):
        - `Magnus-Gille/mariefred-lidar` is a private repository with an **unprotected `main`**
          branch (checked 2026-12-23: `protected: false`; rulesets require a higher plan), so
          commands that bypass prefix `deny` rules (e.g. `git -c ... push origin main` or
          `git -C ... push --force origin main`) can push/overwrite `main` unprompted.
        - `read_file` deny rules do not stop shell commands; unprompted commands can reach public
          egress and read all credentials accessible to the unit:
          1. Google OAuth token (`~/.gemini/antigravity-cli/antigravity-oauth-token-unified`) —
             revoke in Google Account third-party access or `agy logout` and delete the file;
          2. repo-scoped SSH deploy key (`~/.ssh/id_ed25519`) — delete in repository
             Settings → Deploy keys;
          3. `LIDAR`-scoped Plane `tix` token (`~/.config/tix/token`) — revoke via
             `ticket-gateway token revoke <id>` on M5;
          4. optional Geotorget read-only credential
             (`/run/credentials/agy-rc-mariefred.service/geotorget`) — rotate password, remove
             `/etc/agy-op/projects/mariefred/geotorget.cred`, and re-run `add`;
          5. optional `inference`-scoped M5 gateway key (provisioned out-of-band; planned helper
             `INFER-665`) — revoke via `tsx src/homeserver/cli.ts keys revoke --alias <alias>`
             through the `home-gateway` `nsenter`/`runuser` wrapper in `deploy/README.md` (and
             remove the entry from `~/.gemini/config/mcp_config.json` if configured);
          6. fine-grained GitHub token for `gh` (`~/.config/gh/hosts.yml`, `INFER-679`, requested by
             the owner 2026-12-25) — limited to `Magnus-Gille/mariefred-lidar`, contents and pull
             requests, at most 100 days. It can merge to `main` and acts under the owner's name in
             that repository. Revoke at <https://github.com/settings/personal-access-tokens>, then
             run `deploy/m5-project-gh.py revoke agy mariefred`.
        - Whether pinned `agy 1.6.2` still enforces `deny` rules and `allowNonWorkspaceAccess: false`
          under `always-proceed` has **not yet been live-verified**; treat those rules strictly as
          defence-in-depth, not a hard boundary, and record a live smoke check during owner
          acceptance.
        The **hard boundaries** are M5 OS/UID isolation, cgroup/nftables network isolation
        (`egress.nft`, `IPAddressDeny`, `${TABLE}_in`), resource caps (`guard.sh`, 6 GiB RAM
        (24 GiB pre-queue fallback), `OOMScoreAdjust=1000`), and server-side scoping/revocation of
        each external credential.
        Host-wide accounts (`magnus`, `claude-op`) and `claude-rc-*` units stay barred from
        `always-proceed`/`bypassPermissions`/auto modes;
   - no ad-hoc traffic to the model backend ports around the gateway from agent sessions, shells
     or other projects; inference goes through the gateway and its admission. Note that ordinary
     admitted inference does not take the durable GPU lease, so the lease alone does not exclude
     interactive traffic: work that must not overlap admitted requests uses the gateway's
     exclusive maintenance window (lease plus admission fence). The only exception is
     this repository's reviewed operator tooling, used exactly under its own documented contract
     (its runbook's lease, maintenance-window, target-binding and restoration checks), with the
     authorization `AGENTS.md` already requires: a production mutation (for example a roster
     change) needs the owner's explicit confirmation for that change and never follows from an
     evaluation envelope; non-production evaluation may run by the owner or inside an
     owner-approved envelope, and needs fresh confirmation when credentials enter scope. No
     arbitrary backend request is covered, and owner confirmation does not replace a verified
     drain and admission fence for work that restarts the backend, loads a candidate or changes
     residency outside normal gateway admission. Every existing operator step that does so
     without a verified exclusive maintenance window held through cleanup and restoration is
     blocked until reconciled, whatever the runbook still says; dry runs that send no request to the backend (judged by what the command
     does, not its label) and admitted requests
     through the gateway (for example a post-deploy smoke test) stay allowed. Reconciling each existing tool and runbook with this
     rule is tracked in `INFER-563`, not in this ADR;
   - no new account, sudo rule, listening service or firewall exception without a merged
     `INFER` change.

6. **Exceptions.** Read-only inspection through an already approved route is not a change. The
   owner may contain an incident directly (stop a process, disable a unit, revoke a login).
   Afterwards an `INFER` ticket tracks the sanitized change or follow-up, while the incident
   details and containment evidence stay in the private operations tracker. Existing services that other projects run on the M5
   keep running; changing how they are installed or what they may reach goes through this rule.

## Consequences

- One accountable owner and one queue (`INFER`) for the host. Other projects get a predictable
  path and an answer instead of improvising.
- Some requests take longer, because a safe form usually means a runner, a unit and a reviewed
  installer rather than a shell.
- Every project's agent instructions must carry this rule, not just this repository's. The rule is
  also recorded in the owner's shared agent memory so agents in other repositories see it before
  they act.
- This ADR does not change how the gateway's own clients authenticate or call inference; direct
  authenticated API use stays as in ADR-004 and ADR-005.

## Rejected alternatives

- **Per-project self-service with guidelines.** It leaves no single owner accountable for host
  changes; local reasonableness does not add up to host safety.
- **Looser host-wide managed settings so other projects can run unattended agents.** It would
  widen authority for every account on the box to serve one project's convenience.
