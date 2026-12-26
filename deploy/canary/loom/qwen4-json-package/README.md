# Changed Qwen 4 package files for JSON formats (INFER-693)

These files replace or extend files of
[loom-fun/Qwen4-35B-A3B-UD-Q4_K_XL-loom](https://huggingface.co/loom-fun/Qwen4-35B-A3B-UD-Q4_K_XL-loom)
at revision `da3648458a5fd85b7e354a98f38bb69aec30bc90`. The files named `constraint*.loom` are new here. The
others are upstream files with changes.

Upstream's model page states the MIT license and its `model.json` states Apache-2.0. The changed upstream
files stay under upstream's terms, and the new files are under this repository's MIT License.

`../qwen4-35b-a3b-ud-q4-k-xl-json-sdk-0.3.0.json` pins every file. After a change here, update its hash there
and `manifestSha256` in `../../infer-693-loom-qwen4-json.json`. The token table is not stored: the stager
generates it from the package's tokenizer with `scripts/loom-constraint-vocabulary.py`.
