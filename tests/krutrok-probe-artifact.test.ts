import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("builds a standalone Krutrök operator that loads without approval or credentials", () => {
  const directory = mkdtempSync(join(tmpdir(), "krutrok-probe-artifact-"));
  const bundle = join(directory, "krutrok-probe-operator.mjs");
  try {
    execFileSync("npm", ["run", "build:krutrok-probe-operator", "--", `--outfile=${bundle}`], {
      cwd: fileURLToPath(new URL("../", import.meta.url)),
      env: { HOME: directory, PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter) },
      encoding: "utf8",
      timeout: 10_000,
    });
    const result = spawnSync(process.execPath, [bundle], {
      cwd: directory,
      env: {},
      encoding: "utf8",
      timeout: 10_000,
    });
    if (result.error) throw result.error;
    expect(result.status, result.stderr).toBe(2);
    expect(result.stderr).toMatch(/^usage: node krutrok-probe-operator\.mjs /);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 25_000);
