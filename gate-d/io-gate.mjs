#!/usr/bin/env node
// gate-d-r3 I/O gate (Codex reviews on PR #14). check.sh stages the hidden oracle into the workspace and
// runs it in the same process as the candidate's modules, so a candidate module that can read files
// could read the oracle at import time and tailor its exports to the hidden cases. No gate-d-r3 task
// needs anything but its own modules (and node:test / node:assert in tests), so this is an ALLOWLIST:
//   - runtime imports in src/: relative `.ts` modules inside the workspace only;
//   - runtime imports in test/: the same, plus node:test, node:assert, node:assert/strict;
//   - no references to process, globalThis, global, require, module, eval, Function, Bun, Deno;
//   - no computed import()/require, no import.meta.resolve.
// Type-only imports are erased and allowed. Installed packages are never importable: typescript
// alone exposes ts.sys.readFile. A denylist cannot close `(()=>{}).constructor("…")`, so the
// verifier also runs node with --disallow-code-generation-from-strings (harbor/test.sh).
// Static analysis only: nothing is executed.
//
// Usage: node io-gate.mjs <TOOLCHAIN_NODE_MODULES> <SEED_REPO> <WORKDIR>
// Exit 0 = clean, 1 = violations (printed), 2 = bad arguments.
import { readFileSync, readdirSync, lstatSync, statSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const [toolchain, seed, work] = process.argv.slice(2);
if (!toolchain || !seed || !work) {
  console.error("usage: io-gate.mjs <toolchain-node_modules> <seed-repo> <workdir>");
  process.exit(2);
}
// A broken setup exits 2, never 1: 1 is reserved for candidate violations (Codex review of #552).
function setupError(message) {
  console.error(`io-gate.mjs: ${message}`);
  process.exit(2);
}
// Resolve TypeScript from the same trusted installation as check.sh's static helpers.
// Missing seed or work directories are a setup error too: a missing seed would otherwise read as
// "every file is new" and a missing workspace would crash with exit 1 (Codex review of #552).
for (const [label, dir] of [["seed repo", seed], ["workdir", work]]) {
  try {
    if (!statSync(dir).isDirectory()) setupError(`${label} ${dir} is not a directory`);
  } catch (error) {
    setupError(`${label} ${dir} is unreadable (${error instanceof Error ? error.message : error})`);
  }
}
let TOOLCHAIN;
try {
  TOOLCHAIN = realpathSync(toolchain);
  if (TOOLCHAIN !== realpathSync(fileURLToPath(new URL("../node_modules", import.meta.url)))) {
    setupError("toolchain must match the verifier installation");
  }
} catch (error) {
  setupError(`toolchain must match the verifier installation (${error instanceof Error ? error.message : error})`);
}
// Load the compiler from that validated directory itself, never by bare package lookup from gate-d/:
// a nested gate-d/node_modules/typescript would otherwise win while the check above accepts the root
// installation (Codex review of #552). The specifier is a literal path into ../node_modules, which the
// check above proved is the caller's toolchain, so the repository's module-graph audit can resolve it
// (tests/code-health-unused-graph.test.mjs). Why not createRequire or a computed file URL: the audit
// cannot resolve either. The package's own "main" must name that same entry, or the setup is refused.
// check.sh's helpers beside this file import `typescript` by bare name. Walk Node's lookup from here
// (gate-d/node_modules, then each parent's) and require that the first typescript package found is the
// validated one, so a nested compiler cannot grade differently, while an empty or unrelated nested
// node_modules is harmless (Codex reviews of #552).
try {
  const wanted = realpathSync(path.join(TOOLCHAIN, "typescript"));
  let found = null;
  for (let dir = path.dirname(fileURLToPath(import.meta.url)); ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, "node_modules", "typescript");
    if (statSync(path.join(candidate, "package.json"), { throwIfNoEntry: false })) { found = realpathSync(candidate); break; }
    if (path.dirname(dir) === dir) break;
  }
  if (found !== wanted) {
    setupError(`check.sh's helpers would load typescript from ${found ?? "nowhere"}, not the pinned ${wanted}`);
  }
} catch (error) {
  setupError(`cannot resolve the helpers' typescript (${error instanceof Error ? error.message : error})`);
}
let ts;
try {
  const tsDir = path.join(TOOLCHAIN, "typescript");
  const main = JSON.parse(readFileSync(path.join(tsDir, "package.json"), "utf8")).main;
  const expected = realpathSync(path.join(tsDir, "lib", "typescript.js"));
  if (typeof main !== "string" || realpathSync(path.resolve(tsDir, main)) !== expected) {
    throw new Error("typescript/package.json main is not lib/typescript.js");
  }
  if (!expected.startsWith(TOOLCHAIN + path.sep)) throw new Error(`${expected} is outside ${TOOLCHAIN}`);
  ts = (await import("../node_modules/typescript/lib/typescript.js")).default;
  if (typeof ts?.createSourceFile !== "function") throw new Error("lib/typescript.js is not the TypeScript compiler");
} catch (error) {
  setupError(`cannot load typescript from the toolchain: ${error instanceof Error ? error.message : error}`);
}

const TEST_BUILTINS = new Set(["node:test", "node:assert", "node:assert/strict"]);
const BANNED_IDENTIFIERS = new Set(["process", "globalThis", "global", "require", "module", "eval", "Function",
  "Bun", "Deno"]);
const CODE = /\.(?:[cm]?[jt]s|tsx|jsx)$/;
const WORK_ROOT = path.resolve(work);

function allowed(spec, rel) {
  if (TEST_BUILTINS.has(spec)) return rel.startsWith("test/");
  if (!spec.startsWith("./") && !spec.startsWith("../")) return false;
  if (!spec.endsWith(".ts") || /oracle/i.test(spec) || /(^|[\\/])node_modules([\\/]|$)/.test(spec)) return false;
  const target = path.resolve(WORK_ROOT, path.dirname(rel), spec);
  if (!target.startsWith(WORK_ROOT + path.sep)) return false;
  // The target must be, byte for byte, one of the files this gate scanned (or a trusted seed file
  // it walked). A lexical in-workspace test is not enough: on a case-insensitive filesystem
  // "../.GIT/x.ts" opens the skipped .git (INFER-521 Codex review). Symlinks are rejected below, so
  // an exact path match is the file's identity.
  return SCANNED.has(path.relative(WORK_ROOT, target).split(path.sep).join("/"));
}

const symlinks = [];
function* files(dir, rel = "", inGit = false) {
  for (const name of readdirSync(path.join(dir, rel))) {
    if (rel === "" && name === "node_modules") continue;
    const r = rel === "" ? name : `${rel}/${name}`;
    const git = inGit || (rel === "" && name === ".git");
    const st = lstatSync(path.join(dir, r), { throwIfNoEntry: false });
    // Any symlink is rejected, dangling or not: an in-workspace spelling could alias the oracle that
    // check.sh stages later (Codex review on #14). The harness-owned root node_modules is skipped above.
    // The root .git is walked for symlinks too, but its files are not code (Codex review on #15).
    if (st?.isSymbolicLink()) symlinks.push(r);
    else if (st?.isDirectory()) yield* files(dir, r, git);
    else if (!git && st?.isFile() && CODE.test(name)) yield r;
  }
}

function staticSpec(node) {
  return node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : undefined;
}

function typeOnly(n) {
  if (ts.isImportDeclaration(n)) {
    const c = n.importClause;
    if (!c) return false; // `import "x"` runs x
    if (c.isTypeOnly) return true;
    const named = c.namedBindings && ts.isNamedImports(c.namedBindings) ? c.namedBindings : undefined;
    return !c.name && named !== undefined && named.elements.length > 0 && named.elements.every((e) => e.isTypeOnly);
  }
  if (ts.isExportDeclaration(n)) return n.isTypeOnly;
  return false;
}

function violations(rel, text) {
  const out = [];
  const src = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
  const at = (n, msg) => {
    const p = src.getLineAndCharacterOfPosition(n.getStart(src));
    out.push(`${rel}:${p.line + 1}:${p.character + 1} ${msg}`);
  };
  const visit = (n) => {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && !typeOnly(n)) {
      const s = staticSpec(n.moduleSpecifier);
      if (s === undefined || !allowed(s, rel)) at(n, `imports ${s ?? "a computed module"} (not on the allowlist)`);
    }
    if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference) && !n.isTypeOnly) {
      at(n, "uses import = require()");
    }
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const s = staticSpec(n.arguments[0]);
      if (s === undefined || !allowed(s, rel)) at(n, `import() of ${s ?? "a computed module"} (not on the allowlist)`);
    }
    if (ts.isIdentifier(n) && BANNED_IDENTIFIERS.has(n.text)) {
      const p = n.parent;
      // `x.process` / `{ process: 1 }` / `type T = { module: … }` name a property, not the global.
      const isPropertyName = (ts.isPropertyAccessExpression(p) && p.name === n) || (ts.isPropertyAssignment(p) && p.name === n)
        || (ts.isPropertySignature(p) && p.name === n) || (ts.isPropertyDeclaration(p) && p.name === n)
        || (ts.isMethodDeclaration(p) && p.name === n) || (ts.isQualifiedName(p) && p.right === n)
        || (ts.isBindingElement(p) && p.propertyName === n);
      if (!isPropertyName) at(n, `references ${n.text}`);
    }
    if (ts.isMetaProperty(n) && n.keywordToken === ts.SyntaxKind.ImportKeyword && ts.isPropertyAccessExpression(n.parent)
        && n.parent.name.text === "resolve") at(n, "uses import.meta.resolve");
    ts.forEachChild(n, visit);
  };
  visit(src);
  return out;
}

// Exit 1 is reserved for reported violations: an I/O failure while scanning is a setup error
// (exit 2), never a candidate result (Codex review of #552).
const found = [];
let SCANNED;
try {
  SCANNED = new Set(files(work));
  for (const rel of SCANNED) {
    const text = readFileSync(path.join(work, rel), "utf8");
    // Seed files are trusted. Read the seed directly: only a missing path means a new file; any other
    // failure (an unreadable seed directory) is a setup error, never a scan of seed code as candidate
    // code (Codex review of #552).
    let pristine = null;
    try {
      pristine = readFileSync(path.join(seed, rel), "utf8");
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw error;
    }
    if (pristine === text) continue;
    found.push(...violations(rel, text));
  }
} catch (error) {
  setupError(`cannot scan the workspace: ${error instanceof Error ? error.message : error}`);
}
for (const r of symlinks) found.push(`${r} is a symlink (not allowed in the workspace)`);
if (found.length > 0) {
  for (const v of found) console.log(`FAIL[R3-io]: ${v}`);
  process.exit(1);
}
