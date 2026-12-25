# Qwen 4 27B release-day checklist (pre-release preparation)

Status: preparation only for a dense Qwen 4 27B, which is not public at the time of writing. Nothing
here is a release decision or a live roster entry for it. The Qwen4-35B-A3B results below are
evidence for that model only. Names below marked *expected* must be
replaced with the official values. The precedent is
[`qwen38-27b-release-decision-2026-08-14.md`](./qwen38-27b-release-decision-2026-08-14.md).

Production steps (download to the M5, maintenance window, roster change, gateway deploy) each need
the owner's explicit confirmation under the global and repository authority rules. Exact operator
paths, backups, and canary transcripts go in the private Grimnir operations tracker, not here.

## 1. Detect and archive the release (metadata only)

```bash
npx tsx scripts/ingest-model-release.ts --model Qwen/<official-repo-name>
```

Exit 3 with `"status":"unavailable"` means not public yet. On success, read the archived
`REPORT.md`: immutable revision, `architectures`, parameter count, native MTP, multimodal parts,
context, and license.

## 2. Add the architecture family (code change, if new)

If `architectures` is not already in `FAMILIES` in
[`model-runtime-compatibility.ts`](../src/homeserver/model-runtime-compatibility.ts), add one
family entry from the official `config.json` and a pinned llama.cpp commit that supports it. Then
prove source-level support:

```bash
npx tsx scripts/check-model-runtime-compatibility.ts --release-json <archive>/release.json \
  --llama-dir <pinned llama.cpp checkout> --runtime-revision <40-char sha> --out-dir <dir>
```

The check needs `python3` (converter sources are parsed with its `ast` module) and a C++ compiler
(`c++`, `g++` or `clang++`, used only to preprocess); it stops with an error if either is missing
or does not work.
Use Python 3.12 or newer: a converter with syntax the interpreter cannot parse is reported as "not
proven".

A newer llama.cpp revision also means a new relocatable runtime bundle (origin-relative runpath,
checksums, `readelf -d`/`ldd` with nothing resolving through `scratch`); see
[`deploy/README.md`](../deploy/README.md#deploying-llama-swap-roster-changes).

### Qwen4-35B-A3B release (2026-12-04)

The first open Qwen 4 model is `Qwen/Qwen4-35B-A3B` (`Qwen4MoeForConditionalGeneration`). Upstream
llama.cpp `74e7f44650e264c311e777cd894e24f9847dc050` ("model: qwen4", #33626) maps the official
`Qwen4`/`Qwen4Moe` classes onto the existing `qwen4exp` runtime, and `FAMILIES` now carries that
family. Its MTP head ships as a separate sidecar GGUF and is drafted by the arch-generic `draft-mtp`
implementation, so the family overrides the arch-named MTP source check. The checker reports PASS
for this architecture at that commit (source-level only). The 27B steps below still apply once a
dense Qwen 4 release exists.

### Runtime baseline (decided 2026-12-25, INFER-515)

Start the runtime search for a dense Qwen 4 release at llama.cpp
`74e7f44650e264c311e777cd894e24f9847dc050` or a later commit already used by a reviewed spec in
[`deploy/specs/`](../deploy/specs). Use a newer commit if the official architecture needs it.

**No-go for `v1.0.0`** (`b1b770d90d94cad9e9ea5b993bdbc383a522fb28`), the candidate noted here on
2026-11-13. It was never built or measured on the M5, and there is no reason to do so now:
`74e7f446` is 610 commits newer, contains it, and is the first runtime
pinned in `deploy/specs/` with the official `Qwen4`/`Qwen4Moe` mapping (source-level; no dense Qwen 4
model has been run). `87a9305f` (NemoChonk) and `055a5ff6` (Glimmer 1.5) also contain it.

What the later pins settled, and what they did not:

- Native MTP on `74e7f446`: with the vendor's Q8_0 MTP sidecar (`draft-mtp`, n-max 3), the
  Qwen4-35B-A3B release canary accepted only ~25 % of drafts and decode fell from ~52 to ~41 tok/s,
  so it is served without speculation. That pin lacks 33778, which corrects the `qwen4exp` MTP input
  normalization; upstream reports better draft acceptance on this model (external, no figure given).
  33778 and 33702 are in `87a9305f` and `055a5ff6` and are unmeasured here. For any MTP test, start at
  `87a9305f` or later and repeat the acceptance and parity checks.
- Images: the Qwen4-35B-A3B image canary passed on `74e7f446` (2026-12-04, one slot; the current
  two-slot profile was measured text-only). The canary suite sends images inline as data URLs, so
  `--media-allow-private-urls` (32115) is not needed for it.
- Q8 KV on Vulkan: the change behind the isolated backport in
  [`strix-kv-dequant-candidate-2026-08-15.md`](./strix-kv-dequant-candidate-2026-08-15.md) was merged
  upstream as 25494, with follow-ups 30487 and 31526. All three are in the three pins above, so do not
  carry the backport forward to them. The Qwen3.8 pin does not contain 25494. The speedup has not been
  measured on the M5.
- Build: keep `-DLLAMA_BUILD_UI=OFF -DLLAMA_USE_PREBUILT_UI=OFF`; the prebuilt download is on by
  default. In the source of all three pins these flags skip both the npm build, which would fetch the
  brand tarball (32112), and the prebuilt download. This is source-level only; confirm it at the next
  build.
- Not done: an A/B of the Qwen3.8 27B profile between its pin
  (`9b05354ec6fb58b4e665e9a39ebc40285c015638`) and a newer runtime. That model stays on its pin, and
  moving it needs its own A/B with MTP parity: 32078, 31660 and 31927 change the GDN graph and MTP
  state handling, so its earlier MTP results do not carry over.

## 3. Stage weights (M5, owner-confirmed download)

```bash
npx tsx scripts/stage-model-release.ts --model Qwen/<official-repo-name> --revision <sha> \
  --out-root <operator model staging root>
```

## 4. Convert and quantize (M5, CPU-only)

```bash
npx tsx scripts/convert-model-release.ts --staged-dir <staged revision dir> \
  --llama-dir <pinned llama.cpp checkout> --out-dir <operator dir> --name Qwen4-27B \
  --quant Q4_K_M,Q8_0 --mmproj --dry-run
```

Drop `--dry-run` to execute. Omit `--mmproj` for a text-only release. Keep the resulting
`conversion-manifest.json` hashes for the spec and decision record. Before relying on Q4_K_M, repeat
the deterministic parity check from the Qwen3.8 record (reference vs BF16 vs Q4_K_M final text).
The run takes an output-folder lock, publishes only after every step succeeds (so a failed run can
simply be rerun), and requires a clean pinned llama.cpp checkout plus the staging manifest. A run
killed by a signal or host loss leaves `.conversion.lock` and a large `.conversion-run-*` directory
behind. To recover: confirm the PID recorded in the lock is gone and that no converter or quantizer
from that run is still running (`pgrep -f convert_hf_to_gguf.py`, `pgrep -x llama-quantize`; a
killed parent does not stop its children). Then remove only the files listed under
`plannedOutputs` in the lock (never other `.gguf` files in the folder), the run directory, and the
lock, and rerun.
Staged files are checked against `stage-manifest.json` by size; add `--verify-hashes` for a full
SHA-256 re-check. Tool identity is re-checked before publishing, so a llama.cpp checkout or binary
changed mid-run fails the run instead of being recorded.

## 5. Smoke test (maintenance window, no roster change)

```bash
npx tsx scripts/evaluate-model.ts --evaluation-id manual-eval-qwen4-27b-<yyyymmdd>-01 \
  --model-id Qwen/<official-repo-name> --gguf <models-dir>/qwen4-27b/Qwen4-27B-Q4_K_M.gguf \
  --quant Q4_K_M --dry-run
```

Then the real run per [`model-evaluation-runbook.md`](./model-evaluation-runbook.md). Also run one
short release canary of the exact serving profile (text, thinking off per request, image if
multimodal, MTP acceptance) under the GPU lease. **Blocked until `INFER-563`:** a lease-only
canary does not exclude admitted traffic; do not run it until it runs inside a verified exclusive
maintenance window held through cleanup and residency restoration
([ADR-010](./adr-010-m5-host-security-ownership.md)).

## 6. Customer release

1. Fill in [`deploy/specs/qwen4-27b.yaml`](../deploy/specs/qwen4-27b.yaml): key, paths, hashes, and
   any settings the canary changed. Write a short decision record next to the Qwen3.8 one.
2. Add the served ID where it is hand-maintained (`rg -n '"qwen38-27b"' src/homeserver`):
   `MODEL_META` and `MODEL_FAMILY` in `routing-table-generator.ts`, `MODEL_IDS` in
   `execution-feedback-report.ts`, and `KNOWN_MODEL_IDS` in `adoption-evidence-bundle.ts`.
3. Update `src/homeserver/portal.html` ("What's running", "How to use it") and
   `src/homeserver/README.md` in the same change.
4. Owner-confirmed roster transaction:
   `tsx scripts/promote-manual.ts --key qwen4-27b --spec <reviewed private spec> --dry-run`, then
   without `--dry-run` with `PROMOTE_MAX_SERVED` set to the current roster size plus one.
   **Blocked until `INFER-563`:** the live (non-dry-run) step restarts llama-swap without a verified
   drain and admission fence; do not run it until reconciled
   ([ADR-010](./adr-010-m5-host-security-ownership.md)). The dry run remains allowed.
5. Owner-confirmed gateway deploy with `scripts/deploy-gateway.sh deploy <accepted-full-sha>`, then
   authenticated private and public edge canaries against the new ID and a tested rollback.

A roster addition is explicit use only. Automatic routing still needs task evidence.
