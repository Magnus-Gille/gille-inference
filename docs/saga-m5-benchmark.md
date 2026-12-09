# INFER-571 SagaScript CPU benchmark on M5

[SagaScript 1.4.10](https://github.com/Magnus-Gille/sagascript/releases/tag/v1.4.10) at
`d18d281aa07cddd2407ed69112d8c1c836c3a9b1` is the proposed first Linux build.
The reference release has macOS and Windows binaries. Build the locked Linux
headless CLI in the existing offline builder and record the binary SHA-256, image
digest, Rust toolchain, and source revision independently of the job output.

## Initial fixture and profile

The first named profile is SoU40 Swedish diarized transcription using KB-Whisper
Base Q5, Pyannote Segmentation 3.0, and WeSpeaker ResNet34-LM. The score uses the
SagaScript evaluator from the same revision, reference turns, 10 ms frames and a
250 ms collar. Report the speaker count, diarization error rate, and the fraction
of scored reference speech assigned to the wrong speaker. Keep the meeting JSON,
raw audio, intermediate files, and logs with user content within the run.

| Input | SHA-256 |
| --- | --- |
| Public SoU40 MP3 from Sveriges riksdag | `2cba7817151c53038413bfd8eb502374720685b6d2f0deb3a0c0ab93b0c5ace6` |
| Decoded 16 kHz mono WAV from the benchmark manifest | `8ea81aa242e3161abf862028760a87f715e91fa9c00ea014396cb11772b70065` |
| Committed SoU40 RTTM | `cd82b9781d33b390ba3bfed5503ae3529aa0d24c2dc04f6cfb86bb219e527370` |
| KB-Whisper Base Q5 | `aead29b356bca8840e72a8dc2286e2d69e6702639751a1e60cb3c8eacefec546` |
| Pyannote Segmentation 3.0 | `220ad67ca923bef2fa91f2390c786097bf305bceb5e261d4af67b38e938e1079` |
| WeSpeaker ResNet34-LM | `7bb2f06e9df17cdf1ef14ee8a15ab08ed28e8d0ef5054ee135741560df2ec068` |
| SagaScript DER evaluator from the baseline revision | `2c24fa439f71a8988e4f6755b775a8880a1c9d7997eea59705cabb6edee611ee` |

Verify the staged public bundle before admitting it to the builder:

```sh
python3 deploy/build/verify-saga-benchmark-inputs.py /path/to/SoU40-bundle
```

The check compares each regular file against the pinned SHA-256, with no network
access or model execution. An existing locally cached canonical WAV matched the
benchmark manifest. Regeneration with FFmpeg 9.1 produced different bytes, so it
cannot substitute for the canonical file in this profile.

Resolve inputs from owner-approved immutable artifacts. This staging verifier
reports the named fixture, profile and verified file hashes. The execution
profile still needs to bind the approved source revision and build artifact to
the result. Its runtime observer should supply elapsed time and Linux memory
peak with measurement semantics. The worker's allowed metrics are numeric only. A Linux CPU receipt
compares transcription or diarization quality. SAGA-602's macOS/Metal memory
acceptance requires a separately approved Apple Silicon run.

## Admission and verification

Use the existing dedicated rootless builder authentication and slot accounting
for a named invocation. The invocation takes the approved artifact identifier
and the known fixture/profile IDs. Owner-sealed input files are read-only and
visible only to that profile. Start with one concurrent CPU-only job under an
explicit time, memory, process and disk limit. A missing input, failed hash,
insufficient host reserve, cancellation or deadline yields a structured failure.
Reject public job output outside the typed receipt. Verify Cgroup v2 accounting
and that the job is gone after cancellation before enabling the route on M5.

Baseline build preflight on 2026-12-09 found that the offline index has
`serde_json` 1.0.149 while the release lockfile binds 1.0.157. Provision the exact
locked build inputs through the builder's documented offline cache process and
rerun. Keep the lockfile and the no-network runtime boundary.
