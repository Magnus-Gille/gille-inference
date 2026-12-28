# Eval replays and model tests on the M5 (INFER-677, INFER-748)

Runs replays and model tests from the private `evals` repository on the M5 itself, so that a run no longer
needs the owner's Mac to be awake. The model was always on the M5. What moves here is the rest: the harness
(OpenCode), the repositories, the tests that grade a trial, and the queue.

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

**Model tests.** A model test only sends requests to the gateway and stores the answers; nothing a model
wrote is run. Its plan also names a start script:

```json
{"evals": "<full sha>", "script": "tools/hard_tasks/run.py", "args": []}
```

- Only the scripts in `MODEL_TESTS` in `runner.py` are accepted, so a new one needs a pull request and an
  install. It must not be added without the `--sandbox` requirement if it runs what a model wrote.
- The runner adds `--out <results>/rows.jsonl` and nothing else. The other arguments are the script's own;
  `{evals}` and `{plan}` work as above. Started again with the same `--out`, it must continue.
- It gets `M5_API_KEY` (the model-test key), `M5_GATEWAY_URL` and `M5_GPU_LOCAL=1`, and only Python's
  standard library.
- Exit codes: 0 done, 4 GPU busy and 3 stopped early (both resumed; 3 at most five times), anything else failed.
- `m5-evals status` shows the number of rows so far.

The queue runs one plan at a time, oldest first, and is looked at every ten minutes. A run that finds
the GPU busy (exit 4), is stopped or meets a reboot is resumed later. `m5-evals pause` takes effect
before the next plan. Results are in `/var/lib/gille-evals/results/<name>/`, readable by the owner.

OpenCode waits up to 20 minutes for an answer to start (`headerTimeout` in `opencode.json`, in
milliseconds), not its default 5, after which it sends the request again. A trial gets this only if the
evals commit in the plan has a `tools/sandbox.py` that passes `headerTimeout` on. The gateway also
ends every call at `HOMESERVER_CALL_TIMEOUT_MS` (10 minutes by default), so the lower of the two decides. A
gateway deployed before INFER-688 stops sooner, after 5 minutes in which the model server sends nothing.

Refresh the mirrors, packages and OpenCode after new commits or a version bump:
`sudo systemctl start gille-evals-fetch`. Its log names the package directories to use in plans.

## Install

Install and remove are owner steps under [ADR-010](../../docs/adr-010-m5-host-security-ownership.md).

```bash
curl -fsSL https://raw.githubusercontent.com/Magnus-Gille/gille-inference/<sha>/deploy/evals-runner/install.sh | sudo tee /root/evals-runner-install.sh >/dev/null
sudo bash /root/evals-runner-install.sh plan <sha>
sudo bash /root/evals-runner-install.sh install <sha>
```

`install` can be repeated. It keeps existing keys and refuses while a run is active. Afterwards, add
`"gille-evals@*.service"` to `supervised_units` in `/etc/m5-observe/policy.json`.

**Keys.** Both are owner tier, scope inference, for 90 days, and good only for the models listed in `install.sh`:

| File in `/etc/gille-evals` | Alias | For | Models |
| --- | --- | --- | --- |
| `key` | `gille-evals-<time>` | replays | `MODELS` |
| `model-test-key` | `gille-evals-models-<time>` | model tests | `TEST_MODELS` |

A script is given only its own key, so replays do not get the wider list. Both keys are in the unit's one
credential directory, though: see "Known limits". Decision models (`/v1/systemone`) need no other scope:
being on the list is enough. When a key is refused, only its own plans wait. `install` needs both to be
accepted, so rotate an expired one first. A key keeps the models it was minted with; `install` says when
the list has changed since (not for a key from before INFER-748). To rotate: delete the file, install again, then revoke the old alias.

**Remove.** `install.sh remove` stops everything and removes the units. Then revoke both keys
(`keys revoke --alias <alias>`). To delete the data too, disable and delete
`var-lib-gille\x2devals.mount`, then delete
`/var/lib/gille-evals.img` and the empty directory `/var/lib/gille-evals` (while it exists, the host
observer reports the queue as unreadable).

## What contains a run

Trials in replays run model-written code, so the design assumes that code is hostile.

- **Account.** `gille-evals` has no shell, password, group or sudo, and runs only in its unit.
- **Network.** The unit has its own network namespace with only a loopback interface. The one listener
  there is a socket that systemd passes to a proxy, which can reach only the gateway.
- **Files.** Home directories, other services' state and `/etc/gille-inference` are hidden. Only results
  and a private `/tmp` are writable, on a 20 GiB image, so a run cannot fill the disk.
- **Trials.** Each trial also runs in the evals repository's bubblewrap sandbox, which hides the mirrors
  (they contain the answers) and the keys. The runner refuses a replay without it.
- **Load.** 12 GiB of memory without swap, 16 of 32 threads, lowest priority, first to be killed. Nothing starts
  with less than 32 GiB available. Model calls go through the gateway's normal admission.
- **Downloads.** `gille-evals-fetch` has internet but no local network, no keys and no results. The
  packages it installs are trusted like those in CI: OpenCode and test dependencies come from there.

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

- Refusal of `--sandbox`-less replays checks the argument, and of other start scripts the path, not what
  the staged evals commit does. Whoever may stage a checkout decides what runs in the unit.
- The runner process itself holds the keys and sees the mirrors. A bug in the evals sandbox exposes
  them to a trial, including the wider model list, though still without internet.
