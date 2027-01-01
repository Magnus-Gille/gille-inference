import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("pins the exact native adapter shipped by the decision-model release contract", () => {
  const read = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url));
  const digest = createHash("sha256").update(read("scripts/systemone-native-server.py")).digest("hex");
  expect(read("deploy/specs/bespoke-nimble-9b.yaml").toString()).toContain(`Adapter SHA256: ${digest}`);
  expect(read("docs/systemone-customer-access.md").toString()).toContain(`adapter SHA256 \`${digest}\``);
});

// Linux only (prctl, /proc). Run here and not as a CI step: the code-health series is pinned to the exact bytes of ci.yml.
it.skipIf(process.platform !== "linux")("keeps the contract of the llama.cpp Nimble adapter (INFER-731)", () => {
  const script = new URL("./test_systemone_nimble_llama.py", import.meta.url).pathname;
  const result = spawnSync("python3", [script], { encoding: "utf8", timeout: 60_000 });
  expect(result.status, result.stderr).toBe(0);
}, 70_000);

it.skipIf(process.platform !== "linux")("keeps the contract of the Loom Nimble adapter (INFER-749)", () => {
  const script = new URL("./test_systemone_nimble_loom.py", import.meta.url).pathname;
  const result = spawnSync("python3", [script], { encoding: "utf8", timeout: 60_000 });
  expect(result.status, result.stderr).toBe(0);
}, 70_000);

it.skipIf(process.platform !== "linux")("compares the two Nimble adapters (INFER-731)", () => {
  const script = new URL("./test_nimble_bench.py", import.meta.url).pathname;
  const result = spawnSync("python3", [script], { encoding: "utf8", timeout: 60_000 });
  expect(result.status, result.stderr).toBe(0);
}, 70_000);

it("keeps the contract of the Decider v1.3 adapter (INFER-823)", () => {
  const script = new URL("./test_systemone_decider_v13.py", import.meta.url).pathname;
  const result = spawnSync("python3", [script], { encoding: "utf8", timeout: 60_000 });
  expect(result.status, result.stderr).toBe(0);
}, 70_000);

it("keeps the contract of the Loom Nemotron adapter and package (INFER-823)", () => {
  const script = new URL("./test_systemone_nemotron_loom.py", import.meta.url).pathname;
  const result = spawnSync("python3", [script], { encoding: "utf8", timeout: 60_000 });
  expect(result.status, result.stderr).toBe(0);
}, 70_000);
