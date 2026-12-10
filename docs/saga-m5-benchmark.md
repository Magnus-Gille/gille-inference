# INFER-571 SagaScript CPU benchmark on M5

[SagaScript 1.4.10](https://github.com/Magnus-Gille/sagascript/releases/tag/v1.4.10) at
`d18d281aa07cddd2407ed69112d8c1c836c3a9b1` is the proposed first Linux build.
The reference release has macOS and Windows binaries. Build the locked Linux
headless CLI in the existing offline builder ([m5-remote-build.md](./m5-remote-build.md))
and record the binary SHA-256, image digest, Rust toolchain, and source revision.

The benchmark runs as an ordinary build job. It adds one thing to the builder: a
**read-only, owner-imported fixture** mounted at `/fixtures/<id>`. It adds no new
account, network path, GPU access, gateway key, service, or longer time window.

## Initial fixture and profile

The first named profile is SoU40 Swedish diarized transcription using KB-Whisper
Base Q5, Pyannote Segmentation 3.0, and WeSpeaker ResNet34-LM. The score uses the
SagaScript evaluator from the same revision, reference turns, 10 ms frames and a
250 ms collar. Report the speaker count, diarization error rate, and the fraction
of scored reference speech assigned to the wrong speaker. Keep the meeting JSON,
raw audio, intermediate files, and logs with user content within the run.

Fixture ID `sou40-v1` holds exactly these files. They are pinned in `FIXTURES` in
`scripts/m5-build-worker.py`; adding or changing a fixture is a reviewed code change
and a new fixture ID, never an in-place replacement.

| File | Input | SHA-256 |
| --- | --- | --- |
| `SoU40.mp3` | Public SoU40 MP3 from Sveriges riksdag | `2cba7817151c53038413bfd8eb502374720685b6d2f0deb3a0c0ab93b0c5ace6` |
| `SoU40.wav` | Decoded 16 kHz mono WAV from the benchmark manifest | `8ea81aa242e3161abf862028760a87f715e91fa9c00ea014396cb11772b70065` |
| `SoU40.rttm` | Committed SoU40 RTTM | `cd82b9781d33b390ba3bfed5503ae3529aa0d24c2dc04f6cfb86bb219e527370` |
| `kb-whisper-base-q5_0.bin` | KB-Whisper Base Q5 | `aead29b356bca8840e72a8dc2286e2d69e6702639751a1e60cb3c8eacefec546` |
| `pyannote-segmentation-3.0.onnx` | Pyannote Segmentation 3.0 | `220ad67ca923bef2fa91f2390c786097bf305bceb5e261d4af67b38e938e1079` |
| `wespeaker-resnet34-lm.onnx` | WeSpeaker ResNet34-LM | `7bb2f06e9df17cdf1ef14ee8a15ab08ed28e8d0ef5054ee135741560df2ec068` |
| `eval_der.py` | SagaScript DER evaluator from the baseline revision | `2c24fa439f71a8988e4f6755b775a8880a1c9d7997eea59705cabb6edee611ee` |

The seven files total 300,855,413 bytes (286.9 MiB); the WAV alone is
142,016,098 bytes. That is over the 128 MiB snapshot limit, which is why they are
imported by the owner instead of uploaded with each job. An existing locally cached
canonical WAV matched the benchmark manifest. Regeneration with FFmpeg 9.1 produced
different bytes, so it cannot substitute for the canonical file in this profile.

## Owner import (once per fixture ID)

The import is a host change under INFER-571 and is run by the owner as root. It
uses `scripts/import-m5-build-fixture.py` from the root-owned payload that
`scripts/deploy-m5-build.sh apply` stages under `/opt/gille-build/staged/<sha>/`.
That release must already be the installed worker: the script refuses a payload
that is not root-owned, or whose worker differs from the live
`/usr/local/libexec/m5-build-worker`, so it can only import pins the live worker
enforces.

1. Put the seven files in one directory on the M5, for example by `scp` from the
   machine that holds the verified bundle into the owner's home.
2. Run, as root, with the accepted release SHA:

   ```sh
   sudo python3 -I /opt/gille-build/staged/<sha>/scripts/import-m5-build-fixture.py sou40-v1 /home/<owner>/sou40-bundle
   ```

The script copies each file into a root-only (0700) staging directory, hashing
exactly the bytes it writes. Only when every file matches its pin does it make them
readable and rename the directory to `/var/lib/gille-build-fixtures/sou40-v1/`,
then runs the worker's own check and removes the fixture again if that fails.
Files are `root:root 0644` in `0755` directories: the data is public, and the
rootless runtime that performs the bind mount runs as an unmapped subordinate ID
that needs world read/traverse. Only root can change, add, or remove anything. It
refuses an unknown ID, a symlinked or missing file, a loose fixture root, and an
existing fixture, and removes its staging directory on any failure. It prints a
JSON receipt with the verified digests.

Disk cost is about 287 MiB on the root filesystem, twice that until the source
bundle is deleted. The import refuses to start if the copy would leave less than
10 GiB or 10 % of that filesystem free, removes staging left by an interrupted
earlier import, and cleans up on Ctrl-C, SIGTERM and SIGHUP. Removing a fixture (`rm -r /var/lib/gille-build-fixtures/<id>`)
is a separate, owner-approved cleanup step.

**Live acceptance before SagaScript uses it** (the mount is not exercised by the
offline tests):

```sh
m5 build --fixture sou40-v1 -- sh -c 'sha256sum /fixtures/sou40-v1/* && grep " /fixtures/sou40-v1 ro," /proc/self/mountinfo'
```

The hashes show the files are readable; the `mountinfo` line shows `/fixtures/sou40-v1`
is its own mount with the `ro` option first (a failed `touch` would not prove that,
because the directory is root-owned either way).

## Running the benchmark

```sh
m5 build --fixture sou40-v1 --receipt "$HOME/sou40-fixtures-$(date +%s).json" --pull reports/sou40-receipt.json -- <sagascript benchmark command>
```

MCP `build_run` takes the same selection as `fixtures: ["sou40-v1"]`.

For every selected fixture, the worker, before it starts the container:

- takes the build account's fixture lock, so at most **one fixture job** runs at a
  time (ordinary builds still use the other slots). The `podman run` launcher
  inherits the lock descriptor, so the lock outlives a killed worker until the
  launcher has exited. The fixture container's
  server-generated name is recorded until its removal is confirmed; while a
  recorded container still exists or cannot be confirmed gone, or any process of
  the build account still names it (a detached `podman run` launcher could still
  start it), new fixture jobs and plain builds of the same worktree are refused as
  `build_fixture_busy`, and stale-worktree cleanup skips that worktree;
- re-verifies the installed fixture: root-owned, not group/world-writable,
  single-link regular files, exactly the pinned file set, and every SHA-256;
- emits a `fixture` record with the verified digests, which the client returns as
  `fixtures` (MCP) or, with the CLI's `--receipt <file>`, writes as
  `{"exit_code": …, "fixtures": {…}}` to that new local file after a
  protocol-complete run. Job output never enters that file, an existing file is
  not overwritten, and the file must lie outside the worktree being built (where
  pulled artifacts land);
- bind-mounts the directory read-only at `/fixtures/<id>`.

A missing, changed, or unsafe fixture refuses the job before any code runs. An old
worker refuses the `fixtures` request key as an invalid header, so a client never
silently runs without its fixture; the client then reports a generic
`build_worker_failure`, which with `--fixture` usually means the worker predates
INFER-571. A current worker reports `build_fixture_busy` (retry later) or
`build_fixture_unavailable` (the owner must import or repair the fixture), and
`build_fixture_unknown` for an ID the worker does not pin. Each build start clears
a fixture marker once it proves the container and its launcher gone; the daily
timer cannot reach podman (its unit hides `/run/user`) and only skips the marked
worktree. The importer
holds the worker installation lock (shared) through publication, so the worker
cannot be replaced mid-import. Like the builder's other mounts, the fixture mount carries no SELinux
relabel option; the live acceptance run above confirms the host allows it.

All existing builder limits apply unchanged: no network, no GPU, no credentials,
2 CPUs and 8 GiB (no swap) per container inside the 6-CPU/24 GiB build slice,
512 processes, 30-minute wall limit, 256 MiB output, 16 MiB per pulled file, and
cancellation on SSH disconnect or timeout through the worker's verified
`podman rm --force`. If SoU40 does not finish within 30 minutes on 2 CPUs, or
needs more than 8 GiB, the job fails with that limit; a longer or larger window is
a new owner decision, not a flag.

## Receipt semantics

- **Worker-verified (trusted):** fixture ID and file digests, exit code.
- **Job-reported (untrusted, sandboxed):** everything in the pulled receipt file:
  SagaScript revision and binary SHA-256, model hashes as seen inside the job, wall
  time, speaker count, DER, wrong-speaker fraction, and memory. Report Linux memory
  as the container cgroup's `memory.peak` and/or GNU time's maximum RSS, and name
  which one. These are **warm-cache** runs: the worker reads every fixture file to
  verify it just before the container starts, so their page cache is usually
  already charged outside the container and `memory.peak` may exclude it. Treat
  container memory as the process cost, not the whole host cost.

Linux results are evidence for transcription and diarization quality and for
Linux CPU behaviour only. They do not answer SAGA-602's macOS memory question
(ONNX Runtime build and deployment target); that needs a separately approved Apple
Silicon run (a Mac or a GitHub macOS runner), outside the M5.

## Dependencies

The Sagascript Linux build needs its locked dependencies in the builder's offline
cache. Baseline preflight on 2026-12-09 found `serde_json` 1.0.149 in the offline
index while the release lockfile binds 1.0.157; provisioning that cache is
INFER-572. Keep the lockfile and the no-network runtime boundary.
