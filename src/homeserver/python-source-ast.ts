/**
 * Structural checks on Python converter sources for `model-runtime-compatibility.ts`, answered by
 * Python's own `ast` module through `python-source-ast.py` (INFER-553). The source is parsed in an
 * isolated interpreter and never executed.
 *
 * A source that does not parse, or uses a form a check does not allow, is "not proven". A missing
 * or broken interpreter is an operator error and throws: it says nothing about the source.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { memoizeBySource } from "./source-memo.js";

const HELPER = fileURLToPath(new URL("./python-source-ast.py", import.meta.url));

type Check = "dictLiteralValue" | "classEmits" | "classRegisters";

const ask = memoizeBySource((source: string, check: Check, ...args: string[]): unknown => {
  const child = spawnSync("python3", ["-I", "-S", "-B", HELPER], {
    input: JSON.stringify({ check, source, args }),
    encoding: "utf8",
    env: { PATH: process.env["PATH"] ?? "" },
    timeout: 30_000,
  });
  if (child.error) throw new Error(`python3 is required to check converter sources: ${child.error.message}`);
  if (child.status !== 0) {
    throw new Error(`python3 source check failed (${child.signal ?? child.status}): ${child.stderr.trim().slice(-500)}`);
  }
  return (JSON.parse(child.stdout) as { answer: unknown }).answer;
});

/**
 * The string `name[key]` takes from the module's one unconditional dict literal `name = {...}`
 * (optionally annotated); the last duplicate key wins. Null (not proven) when:
 * - that assignment is missing from the module body, or the name is bound anywhere else;
 * - an entry is anything but a string constant key and value;
 * - the map, or an alias of it (`a = name`, `a = b = name`, `a = B if c else name`), is used other
 *   than by `k in map`, iteration, `map[k]` or a reading method (`keys`, `values`, `items`, `get`,
 *   `copy`): stored in a container, class or attribute, passed on, written, compared, returned;
 * - the module has a wildcard import or reaches namespaces, frames or object graphs reflectively.
 */
export function pythonDictLiteralValue(source: string, name: string, key: string): string | null {
  const answer = ask(source, "dictLiteralValue", name, key);
  return typeof answer === "string" ? answer : null;
}

/**
 * True when every module-level `class <className>` has plain bases and known decorators and binds
 * `model_arch` exactly once in its body, directly, to `gguf.MODEL_ARCH.<arch>`; nothing in the
 * module writes any `.model_arch`, rebinds `ModelBase` or the class, or uses reflection; and no
 * import-time code names the class other than as a base (INFER-584).
 */
export function pythonClassEmits(source: string, className: string, arch: string): boolean {
  return ask(source, "classEmits", className, arch) === true;
}

/**
 * True when every module-level `class <className>` carries `@ModelBase.register(...)` naming
 * `architecture` as a string constant, every `.register` in the module is such a decorator, and any
 * other class registering `architecture` inherits only from the imported `MmprojModel` (directly or
 * through module classes) without setting another `model_arch` than `MMPROJ` (INFER-584).
 */
export function pythonClassRegisters(source: string, architecture: string, className: string): boolean {
  return ask(source, "classRegisters", architecture, className) === true;
}
