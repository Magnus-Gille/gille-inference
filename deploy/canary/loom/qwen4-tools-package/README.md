# Changed Qwen 4 package files for forced tool calls (INFER-701)

These three files replace the files of the same name in `../qwen4-json-package`. Everything else of that
package is used as it is. They let a request's constraint describe a tool call, so a call that
`tool_choice` demands always comes, for an offered tool.

- The tokens `<tool_call>` and `</tool_call>` become selectable, after the reasoning and only where the
  table allows them. The token table must be generated with
  `scripts/loom-constraint-vocabulary.py tokenizer.json constraint_vocabulary.loom --tool-call`.
- The package accepts a second table type, `LTC2`, together with `tools`. The JSON package refuses it.

`../qwen4-35b-a3b-ud-q4-k-xl-tools-sdk-0.3.0.json` pins every file and `../../infer-701-loom-qwen4-tools.json`
measures the package. After a change here, update the file's hash in the first and `manifestSha256` in the
second. The stager generates the token table.

The new files are under this repository's MIT License, like the other `constraint*.loom` files.
