# Secret scanning

Gitleaks runs in two places, always on a checkout with full history:

- **`CI / Gitleaks`** is the gate. A pull request is scanned over its own commits. A push to `main`
  is scanned over the whole history of `main`, merged commits included.
- **`Secret scan of all branches`** runs on every push to any branch and scans every branch and tag
  with all history. A finding fails that job and its summary names the commit, file, rule and
  branch, never the text. The job can therefore be red on a commit whose own code is clean: read
  the branch name first.

They were one scan until 2026-12-27 (INFER-716). A harmless string on an unmerged branch then
turned `main` red for days.

Known limits:

- Some pushes start no workflow: a branch cut before that date (GitHub uses the workflow files of
  the pushed commit), a `[skip ci]` commit and a push made with `GITHUB_TOKEN`. The next ordinary
  push scans what they left behind.
- The scan uses the ignore list of the pushed branch, so an old branch can report a finding that
  `main` has already accepted.
- Text added only while resolving a merge is not in `git log -p`, and neither scan sees it.

Run the all-branches scan locally with Gitleaks 8.30.1 installed:

```bash
scripts/scan-branch-secrets.sh .
```

The CI job also creates an uncommitted, invented test marker and checks that
this configuration rejects it. The marker has its own narrow rule and is not a
credential format. Run that configuration check locally after installing the
same version of Gitleaks:

```bash
scripts/verify-gitleaks-config.sh
```

## Allowlist policy

All allowlist entries must be narrow, documented false positives using only
invented values: exact literal, exact path, and a short explanation. Never
allowlist a live credential, a credential-shaped production value, an entire
rule, or a broad directory. Rotate a real secret immediately and remove it
from history where appropriate; an allowlist is not remediation.
