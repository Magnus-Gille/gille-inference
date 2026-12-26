/** INFER-563: a real evaluation sends the admin key to a gateway origin that the operator named. */
import { afterAll, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const dir = mkdtempSync(join(tmpdir(), "evaluate-model-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it.each([
  [{}, "EVAL_MODEL_GATEWAY_URL is required"],
  [{ EVAL_MODEL_GATEWAY_URL: "http://127.0.0.1:9/v1" }, "EVAL_MODEL_GATEWAY_URL must be"],
])("stops before any request with %o", (extra, message) => {
  const gguf = join(dir, "model.gguf");
  writeFileSync(gguf, "GGUF");
  const env: Record<string, string | undefined> = { ...process.env, MODELS_DIR: dir, M5_MAINTENANCE_KEY: "test-key", EVAL_MODEL_REGISTRY: join(dir, "registry.jsonl") };
  delete env["EVAL_MODEL_GATEWAY_URL"];
  const r = spawnSync(process.execPath, [
    "--import", "tsx", join(ROOT, "scripts/evaluate-model.ts"),
    "--evaluation-id", "manual-eval-test-20261226-01", "--model-id", "org/model", "--gguf", gguf,
  ], { cwd: ROOT, encoding: "utf8", env: { ...env, ...extra } });
  expect(r.status).not.toBe(0);
  expect(r.stderr).toContain(message);
}, 30_000);
