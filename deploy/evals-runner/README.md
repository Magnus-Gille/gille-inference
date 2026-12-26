# Eval replays on the M5 (INFER-677)

Runs replays from the private `evals` repository on the M5 itself, so that a run no longer needs the
owner's Mac to be awake. The model was always on the M5. What moves here is the rest: the harness
(OpenCode or pi), the repositories, the tests that grade a trial, and the queue.

## Use

As the owner account on the M5, without sudo:

```bash
git archive <sha> | ssh m5 m5-evals stage <sha>   # in an evals checkout
ssh m5 m5-evals submit <name> < plan.json
ssh m5 m5-evals status
```

A plan holds an evals commit and arguments for its `tools/replay/run_replay.py`:

```json
{"evals": "<full sha>", "args": ["--sandbox", "--manifest", "{evals}/replay/manifests/v1-2026-12-22.json", "--wait-for-idle", "3600"]}
```

`{evals}`, `{repos}`, `{deps}` and `{plan}` become paths: the staged checkout, the mirrored
repositories, the fetched packages and the files given with `m5-evals file <name> <file>`. The runner
adds the output paths, the run key and the gateway itself. `--sandbox` is required.

For Vitest, give a trial a real `node_modules` directory with links in it. Vitest writes there, so one link
to the read-only packages makes even a correct solution fail. `--grade-cmd` needs an absolute path:

```json
"--sandbox-ro", "{deps}/<repo>-<lock>/node_modules",
"--prepare", "mkdir node_modules && ln -s {deps}/<repo>-<lock>/node_modules/* {deps}/<repo>-<lock>/node_modules/.bin node_modules/",
"--grade-cmd", "python3 {evals}/tools/replay/grade_hidden_tests.py {hidden_tests}"
```

The queue runs one plan at a time, oldest first, and is looked at every ten minutes. A run that finds
the GPU busy (exit 4), is stopped or meets a reboot is resumed later. `m5-evals pause` takes effect
before the next plan. Results are in `/var/lib/gille-evals/results/<name>/`, readable by the owner.

OpenCode waits up to 20 minutes for an answer to start (`headerTimeout` in `opencode.json`, in
milliseconds), not its default 5, after which it sends the request again. A trial gets this only if the
evals commit in the plan has a `tools/sandbox.py` that passes `headerTimeout` on. The gateway also
ends every call at `HOMESERVER_CALL_TIMEOUT_MS` (10 minutes by default), so the lower of the two decides. A
gateway deployed before INFER-688 stops sooner, after 5 minutes in which the model server sends nothing.

Two harnesses are installed: OpenCode (`--harness opencode --model homebox/<model>`) and pi
(`--harness pi --model inference-gille/<model>`). `pi/` holds pi's lock file and configuration, with
the same limits, wait and retry schedule as OpenCode's and no sampling fields, because OpenCode sends
none. The rest is pi's default. pi needs an evals commit whose `tools/sandbox.py` keeps pi's key outside
the trial and whose `run_replay.py` reads pi's events; before that, a gateway error counts as the
model's failure. Two differences remain: pi ignores `Retry-After`, and it does not retry when the
gateway ends a reply halfway ("stream ended unexpectedly"), which OpenCode does.

Refresh the mirrors, packages, OpenCode and pi after new commits or a version bump:
`sudo systemctl start gille-evals-fetch`. Its log names the package directories to use in plans.

## Install

Install and remove are owner steps under [ADR-010](../../docs/adr-010-m5-host-security-ownership.md).

```bash
curl -fsSL https://raw.githubusercontent.com/Magnus-Gille/gille-inference/<sha>/deploy/evals-runner/install.sh | sudo tee /root/evals-runner-install.sh >/dev/null
sudo bash /root/evals-runner-install.sh plan <sha>
sudo bash /root/evals-runner-install.sh install <sha>
```

`install` can be repeated. It keeps an existing key and refuses while a run is active. Afterwards, add
`"gille-evals@*.service"` to `supervised_units` in `/etc/m5-observe/policy.json`.

**Key.** Minted once as `gille-evals-<time>`, 90 days. When it expires, plans wait. To rotate: delete `/etc/gille-evals/key`, install
again, then revoke the old alias.

**Remove.** `install.sh remove` stops everything and removes the units. Then revoke the key
(`keys revoke --alias gille-evals-<time>`). To delete the data too, disable and delete
`var-lib-gille\x2devals.mount`, then delete `/var/lib/gille-evals.img`.

## What contains a run

Trials run model-written code, so the design assumes that code is hostile.

- **Account.** `gille-evals` has no shell, password, group or sudo, and runs only in its unit.
- **Network.** The unit has its own network namespace with only a loopback interface. The one listener
  there is a socket that systemd passes to a proxy, which can reach only the gateway.
- **Files.** Home directories, other services' state and `/etc/gille-inference` are hidden. Only results
  and a private `/tmp` are writable, on a 20 GiB image, so a run cannot fill the disk.
- **Trials.** Each trial also runs in the evals repository's bubblewrap sandbox, which hides the mirrors
  (they contain the answers) and the key. The runner refuses a plan without it.
- **Load.** 12 GiB of memory without swap, 16 of 32 threads, lowest priority, first to be killed. Nothing starts
  with less than 32 GiB available. Model calls go through the gateway's normal admission.
- **Downloads.** `gille-evals-fetch` has internet but no local network, no key and no results. The
  packages it installs are trusted like those in CI: OpenCode, pi (without install scripts) and test dependencies come from there.

`gille-evals@check.service` proves the network, file and sandbox parts from inside the same unit. CI
installs all of it on Ubuntu 26.04 with a fake gateway (`tests/evals-runner/run.sh`).

## Why this design

| Alternative | Why not |
| --- | --- |
| Keep the Mac as runner | A run waits for it to be awake and on power, which is the problem to solve. |
| `m5-job` | Its jobs have no network, so they cannot call the gateway. Opening that would widen it for every project. |
| Firewall rules, as for `hermes-voice` | They must be proven before each start and guarded while it runs. A namespace without a route has nothing to guard. |
| A harness started over ssh | ADR-010 allows harnesses only in a supervised unit. It would also run as the owner, next to the owner's keys. |
| A guest key | Guests are refused instead of queued when the model is busy, and cannot see occupancy, which the idle check needs. |
| Containers | A new daemon or image chain on the host for what systemd and bubblewrap already do. |

The evals checkout is handed over by the owner because the repository is private; the M5 gets no GitHub
credential.

## Known limits

- Refusal of `--sandbox`-less plans checks the argument, not what the staged evals commit does with it.
  Whoever may stage a checkout decides what runs in the unit.
- The runner process itself holds the key and sees the mirrors. A bug in the evals sandbox exposes
  both to a trial, though still without internet.
