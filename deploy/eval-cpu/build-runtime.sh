#!/usr/bin/env bash
# Build the CPU-only llama.cpp server for the eval lane (INFER-597). Runs as an ordinary user, no
# sudo, no GPU: it clones the exact commit into a new directory, builds llama-server statically
# with every GPU backend off, and prints the binary's sha256 for the owner to pass to install.sh.
#
#   bash deploy/eval-cpu/build-runtime.sh <40-hex commit> <new-empty-dir> [repo-url]
set -euo pipefail
commit=${1:?commit}; out=${2:?output dir}; repo=${3:-https://github.com/ggml-org/llama.cpp}
[[ $commit =~ ^[0-9a-f]{40}$ ]] || { echo "commit must be 40 hex characters" >&2; exit 2; }
[[ ! -e $out ]] || { echo "$out exists; give a new directory" >&2; exit 2; }
mkdir -p "$out" && out=$(cd "$out" && pwd) && cd "$out"
git init -q src && git -C src remote add origin "$repo"
git -C src fetch -q --depth 1 origin "$commit"
git -C src checkout -q --detach FETCH_HEAD
[[ $(git -C src rev-parse HEAD) == "$commit" ]] || { echo "fetched HEAD is not $commit" >&2; exit 1; }
cmake -S src -B build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DGGML_NATIVE=ON \
  -DGGML_HIP=OFF -DGGML_VULKAN=OFF -DGGML_CUDA=OFF -DGGML_METAL=OFF -DLLAMA_CURL=OFF \
  -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF >/dev/null
nice -n 10 cmake --build build --target llama-server -j 8 >/dev/null
bin=$out/build/bin/llama-server
if ldd "$bin" | grep -E 'libllama|libggml|not found' >/dev/null; then
  echo "llama-server is not self-contained:" >&2; ldd "$bin" >&2; exit 1
fi
echo "commit:  $commit"
echo "version: $("$bin" --version 2>&1 | head -1)"
echo "binary:  $bin"
echo "sha256:  $(sha256sum "$bin" | cut -d' ' -f1)"
