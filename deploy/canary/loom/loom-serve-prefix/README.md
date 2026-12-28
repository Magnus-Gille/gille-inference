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

Ubuntu 24.04, clang 18.1.3, about two minutes on four cores. The result needs glibc 2.38 or newer. The AMD GPU
driver is part of the default build and needs no ROCm SDK.

```bash
git clone https://github.com/ROCm/hrx-system && cd hrx-system
git checkout -b backport v0.3.0
git cherry-pick b9fb1cf5c 470725d68 4abd15388
python3 dev.py cmake setup && python3 dev.py cmake configure
python3 dev.py cmake build loom-serve
strip -o loom-serve-0.3.0-prefix build/cmake/loom/src/loom/tools/loom-serve/loom-serve
```

The manifest pins the exact binary. A rebuild has not been shown to be byte-identical, so a new build needs a new pin.

## Checked

On a CPU only, with Loom's own small test model: after other prompts had filled the cache, a second turn with changed
history reused 608 of 661 tokens, against 32 of 661 on the released server. The project's prefix and cache tests pass.
Not checked: a GPU, real weights, speed.
