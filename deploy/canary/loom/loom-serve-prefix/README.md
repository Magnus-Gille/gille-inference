# loom-serve 0.3.0 with a repaired prefix cache (INFER-744)

A build of `loom-serve` from ROCm/hrx-system tag `v0.3.0` plus three later commits from its `main` branch.
No released version holds them (2026-12-28). The code is Apache-2.0 WITH LLVM-exception. Drop this build when a
release with the commits can run our packages.

## Why

Two things let the server reuse an earlier turn. An idle row continues when the new prompt starts with everything
in that row. A client that leaves out the generated reasoning breaks that. The fallback is the prefix cache, two
entries by default. In 0.3.0 a full cache saves only the first prefill window of a new prompt, never a point near its
end. Glimmer then reuses 512 tokens and NemoChonk 5,632, whatever the length of the conversation.

## Commits, in order

| Commit | Title |
| --- | --- |
| `b9fb1cf5c` | Advance full prefix caches without dropping shared branches |
| `470725d68` | Follow branches from restored prefix roots (PR 3676) |
| `4abd15388` | Preserve prefix capture across scheduling cuts |

## Build

Ubuntu 24.04, clang 20.1.2, about 15 minutes on four cores. The result needs glibc 2.38 or newer. The AMD GPU
driver is part of the default build and needs no ROCm SDK. `LOOM_IMPORT_CXX` is off by default, but the Qwen 4 package
compiles a `.cxx` file when it loads. clang 18 cannot build that importer against libstdc++ 13.

```bash
git clone https://github.com/ROCm/hrx-system && cd hrx-system
git checkout -b backport v0.3.0
git cherry-pick b9fb1cf5c 470725d68 4abd15388
python3 dev.py cmake setup
python3 dev.py cmake configure -DCMAKE_C_COMPILER=clang-20 -DCMAKE_CXX_COMPILER=clang++-20 \
  -DLOOM_IMPORT_CXX=ON "-DCMAKE_EXE_LINKER_FLAGS=-static-libstdc++ -static-libgcc"
python3 dev.py cmake build loom-serve
strip -o loom-serve-0.3.0-prefix-r2 build/cmake/loom/src/loom/tools/loom-serve/loom-serve
```

The manifest pins the exact binary. A rebuild has not been shown to be byte-identical, so a new build needs a new pin.

## Check every build before pinning it

```bash
python3 -I deploy/canary/loom/loom-serve-prefix/load-check.py <manifest.json> <workdir> \
  <loom-serve from the hrx_loom 0.3.0 wheel> <new loom-serve>
```

It loads the real package without a GPU and compares how far the release and the new build get.
For manifests with `linkFrom`-only weight entries (such as INFER-789's
`muse-glimmer-1.5-30b-thinkingless-q4-k-m-prefix-sdk-0.3.0.json`, which links the owner-verified
`Muse-Glimmer-1.5-30B-Thinkingless-Q4_K-loom.gguf` — `15686273472` bytes, sha256
`70b64b2e0ddd08511c980a7effb2a62bae18c9915ecf175ec56b39ccc5e9f3bc` (pure-`Q4_K` tensor layout matching `UD-Q4_K_XL` 1:1 across all 731 tensors) — into the upstream
`model.json`'s `package/parameter/Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf` slot), `load-check.py`
reads the first 40 MB of the local GGUF and verifies that `loom-serve --device=task` accepts its
metadata and tensor layout against `weights.loom`/`llm.loom` offline before opening an exclusive
GPU window. Production keeps that slot name (INFER-791), so the command line and the attestation say
`UD-Q4_K_XL` although the weights are Thinkingless `Q4_K`; their sha256 identifies them. Renaming the slot
changes the manifest and needs a new measurement.

It does not compile the GPU kernels. `compile-check.c` does that, also without a GPU, for one program and one set of
config values at a time. Run it when a deployment setting that reaches the package changes.

## Builds

| File on the M5 | sha256 | Result |
| --- | --- | --- |
| `loom-serve-0.3.0-prefix` | `8abc4c36…08bf` | Do not use. Built without the C++ importer, so it could not load Qwen 4 on the M5 (2026-12-28). |
| `loom-serve-0.3.0-prefix-r2` | `bb45f0ad…6f5e` | Gets as far as the release with the Qwen 4 and Glimmer packages. |

On a CPU, with Loom's own small test model: after other prompts had filled the cache, a second turn with changed
history reused 608 of 661 tokens in both builds, against 32 of 661 on the released server.
Kernels on a GPU, real weights and speed were checked later on the M5, with Qwen 4 and Glimmer: see
`docs/release-canary-runbook.md`, runs `canary-20261228t160858z` and `canary-20261229t111228z`.
