# Reviewed release regression record (INFER-718)

The producer reads `research/code-health-402/gateway-releases.json` and keeps the
`confirmed_regressions` slot `unknown` until at least one 14-day gateway deployment window has
closed and every closed window has been explicitly confirmed by an owning maintainer. It never
infers regressions automatically from commit messages or issue labels, and never fabricates zero.

## Approved policy (owner decision, 2026-12-29)

- **Counted releases:** `home-gateway.service` deployments only.
- **Observation window:** exactly 14 days (`[published_at, published_at + 14d)`).
- **Overlapping windows:** each confirmed regression is attributed to the **first** gateway
  deployment that contained the introducing commit (verified via git ancestry and confirmed by the
  owning maintainer). An issue is counted at most once across the cohort.
- **Confirmation authority:** an agent may collect candidates (`release-regressions-cli.mjs
  candidates --release <id>`) and ask the owner one question per closed window, but only the owning
  maintainer (`confirmation_role: "owning-maintainer"`) may confirm a window. `"uncertain"` keeps
  the slot `unknown`.

## Workflow

1. After a successful gateway deploy, record the release commit and timestamp in
   `gateway-releases.json` via a normal PR:
   `node research/code-health-402/release-regressions-cli.mjs record --commit <sha> --published-at <ISO-Z>`
2. Once 14 days have passed, gather candidates:
   `node research/code-health-402/release-regressions-cli.mjs candidates --release <release_id>`
3. Record the owner's decision (`none`, `yes` with confirmed regressions JSON, or `uncertain`):
   `node research/code-health-402/release-regressions-cli.mjs confirm --release <release_id> --decision <none|yes|uncertain> --confirmation-id <id>`

The exact objective payload shape and validity rules live in the vendored
[`code-health-contract.md`](../../contracts/grimnir-code-health-v1/docs/code-health-contract.md)
and objective schema.
