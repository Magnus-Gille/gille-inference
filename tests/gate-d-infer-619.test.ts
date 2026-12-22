import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const REAL_ROOT = resolve(__dirname, "..");
const tempDirs: string[] = [];

function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("INFER-619: gate-d auth/HTTP infra errors and GW_KEY not in curl argv", () => {
  it("never passes GW_KEY in curl argv during sweep.sh reset_model", () => {
    const dir = tmp("gd-619-curl-");
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const argvLog = join(dir, "curl-argv.log");
    const headerLog = join(dir, "curl-headers.log");
    const bodyLog = join(dir, "curl-body.log");
    writeFileSync(
      join(bin, "curl"),
      `#!/usr/bin/env bash
printf '%s\\n' "$@" >> "${argvLog}"
prev=""
for arg in "$@"; do
  if [ "$prev" = "-H" ] && [ "\${arg#@}" != "$arg" ]; then cat "\${arg#@}" >> "${headerLog}"; fi
  if [ "$prev" = "-d" ]; then printf '%s\\n' "$arg" >> "${bodyLog}"; fi
  prev="$arg"
done
`,
    );
    chmodSync(join(bin, "curl"), 0o755);

    const sweep = readFileSync(join(REAL_ROOT, "gate-d", "sweep.sh"), "utf8");
    const fnStart = sweep.indexOf("reset_model() {");
    const fnEnd = sweep.indexOf("\n}\n", fnStart) + 3;
    expect(fnStart).toBeGreaterThan(0);
    const fn = sweep.slice(fnStart, fnEnd);
    const secret = ["gw", "secret", "619"].join("-");
    execFileSync("bash", ["-c", `set -eu\nLOG="${join(dir, "sweep.log")}"\nGW="https://example.invalid/v1"\nGW_KEY="${secret}"\nMODEL='m"x'\n${fn}\nreset_model`], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
    });

    expect(readFileSync(argvLog, "utf8")).not.toContain(secret);
    expect(readFileSync(headerLog, "utf8")).toContain(`Authorization: Bearer ${secret}`);
    const bodyLines = readFileSync(bodyLog, "utf8").trim().split("\n");
    expect(JSON.parse(bodyLines[1]!)).toMatchObject({ model: 'm"x' });
  });

  it("classifies pi exiting 0 after HTTP 401 with no assistant turn as arm-infra-error, excluded by sweep.sh", () => {
    const dir = tmp("gd-619-pi-");
    const repo = join(dir, "repo");
    const work = join(dir, "work");
    const out = join(dir, "results.jsonl");
    const bin = join(dir, "bin");
    mkdirSync(join(repo, "gate-d"), { recursive: true });
    mkdirSync(join(repo, "scripts"), { recursive: true });
    mkdirSync(work, { recursive: true });
    mkdirSync(bin, { recursive: true });

    // Copy minimal gate-d runner + telemetry + first fixture task.
    for (const f of ["package.json", "tsconfig.json"]) {
      cpSync(join(REAL_ROOT, f), join(repo, f));
    }
    for (const f of ["run.sh", "sweep.sh", "check.sh", "gate_d_corpus.py", "prompt-identity.sh", "path-inside.py", "peek-scan.py", "corpus.json"]) {
      cpSync(join(REAL_ROOT, "gate-d", f), join(repo, "gate-d", f));
    }
    cpSync(join(REAL_ROOT, "gate-d", "tasks"), join(repo, "gate-d", "tasks"), { recursive: true });
    cpSync(join(REAL_ROOT, "scripts", "pi-benchmark-telemetry.ts"), join(repo, "scripts", "pi-benchmark-telemetry.ts"));
    cpSync(join(REAL_ROOT, "scripts", "pi-verification-telemetry.ts"), join(repo, "scripts", "pi-verification-telemetry.ts"));
    execFileSync("ln", ["-s", join(REAL_ROOT, "node_modules"), join(repo, "node_modules")]);

    // Stub pi exits 0 after emitting a 401 error event with zero assistant turns.
    writeFileSync(
      join(bin, "pi"),
      `#!/usr/bin/env bash
printf '%s\\n' '{"type":"message_end","message":{"role":"assistant","content":[],"usage":{"input":0,"output":0},"stopReason":"error","errorMessage":"HTTP 401 invalid_api_key"}}'
exit 0
`,
    );
    chmodSync(join(bin, "pi"), 0o755);

    execFileSync("bash", [join(repo, "gate-d", "run.sh"), "pi", "01-make-failing-test-pass"], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        GW: "https://example.invalid/v1",
        GW_KEY: "dummy-619-key",
        MODEL: "test-model",
        GATE_D_WORKROOT: work,
        GATE_D_OUT: out,
      },
      stdio: "pipe",
    });

    const rows = readFileSync(out, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.exitClass).toBe("arm-infra-error");
    expect(rows[0]!.pass).toBe(false);

    // Verify sweep.sh count_rows excludes arm-infra-error rows so they remain resumable.
    const sweep = readFileSync(join(REAL_ROOT, "gate-d", "sweep.sh"), "utf8");
    const cStart = sweep.indexOf("count_rows() {");
    const cEnd = sweep.indexOf("\n}\n", cStart) + 3;
    const countFn = sweep.slice(cStart, cEnd);
    const counted = execFileSync(
      "bash",
      ["-c", `set -eu\nOUT="${out}"\nCORPUS_REVISION="gate-d-r1"\nTASK_REVISIONS="{}"\nPROMPT_VARIANT="none"\nPROMPT_SHA=""\n${countFn}\ncount_rows pi test-model 01-make-failing-test-pass`],
      { encoding: "utf8" },
    ).trim();
    expect(counted).toBe("0");
  });
});
