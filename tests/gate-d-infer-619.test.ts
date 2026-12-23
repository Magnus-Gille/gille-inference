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

describe("INFER-619: gate-d auth/HTTP infra errors and GW_KEY not in curl argv", { timeout: 60_000 }, () => {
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
          GATE_D_SANDBOX: "off", // stub arm; gate-d-sandbox.test.ts covers the sandbox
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

  it("classifies 429, 402, and empty-text assistant error blocks as arm-infra-error", () => {
    const dir = tmp("gd-619-codes-");
    const repo = join(dir, "repo");
    const work = join(dir, "work");
    const out = join(dir, "results.jsonl");
    const bin = join(dir, "bin");
    mkdirSync(join(repo, "gate-d"), { recursive: true });
    mkdirSync(join(repo, "scripts"), { recursive: true });
    mkdirSync(work, { recursive: true });
    mkdirSync(bin, { recursive: true });

    for (const f of ["package.json", "tsconfig.json"]) cpSync(join(REAL_ROOT, f), join(repo, f));
    for (const f of ["run.sh", "sweep.sh", "check.sh", "gate_d_corpus.py", "prompt-identity.sh", "path-inside.py", "peek-scan.py", "corpus.json"]) {
      cpSync(join(REAL_ROOT, "gate-d", f), join(repo, "gate-d", f));
    }
    cpSync(join(REAL_ROOT, "gate-d", "tasks"), join(repo, "gate-d", "tasks"), { recursive: true });
    cpSync(join(REAL_ROOT, "scripts", "pi-benchmark-telemetry.ts"), join(repo, "scripts", "pi-benchmark-telemetry.ts"));
    cpSync(join(REAL_ROOT, "scripts", "pi-verification-telemetry.ts"), join(repo, "scripts", "pi-verification-telemetry.ts"));
    execFileSync("ln", ["-s", join(REAL_ROOT, "node_modules"), join(repo, "node_modules")]);

    const cases = [
      { type: "message_end", message: { role: "assistant", content: [], usage: { input: 0, output: 0 }, stopReason: "error", errorMessage: "HTTP 429 rate_limit_exceeded" } },
      { type: "message_end", message: { role: "assistant", content: [], usage: { input: 0, output: 0 }, stopReason: "error", errorMessage: "HTTP 402 credits_exhausted" } },
      { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "" }], usage: { input: 0, output: 0 }, stopReason: "error", errorMessage: "HTTP 401 unauthorized" } },
    ];
    for (const ev of cases) {
      writeFileSync(join(bin, "pi"), `#!/usr/bin/env bash\nprintf '%s\\n' '${JSON.stringify(ev)}'\nexit 0\n`);
      chmodSync(join(bin, "pi"), 0o755);
      execFileSync("bash", [join(repo, "gate-d", "run.sh"), "pi", "01-make-failing-test-pass"], {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          GW: "https://example.invalid/v1",
          GW_KEY: "dummy-619-key",
          MODEL: "test-model",
          GATE_D_WORKROOT: work,
          GATE_D_SANDBOX: "off", // stub arm; gate-d-sandbox.test.ts covers the sandbox
          GATE_D_OUT: out,
        },
        stdio: "pipe",
      });
    }

    const rows = readFileSync(out, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(rows).toHaveLength(cases.length);
    for (const r of rows) {
      expect(r.exitClass).toBe("arm-infra-error");
      expect(r.pass).toBe(false);
    }
  });

  it("aborts sweep.sh after consecutive arm-infra-error rows", () => {
    const dir = tmp("gd-619-abort-");
    const repo = join(dir, "repo");
    const work = join(dir, "work");
    const out = join(dir, "results.jsonl");
    const bin = join(dir, "bin");
    mkdirSync(join(repo, "gate-d"), { recursive: true });
    mkdirSync(join(repo, "scripts"), { recursive: true });
    mkdirSync(work, { recursive: true });
    mkdirSync(bin, { recursive: true });

    for (const f of ["package.json", "tsconfig.json"]) cpSync(join(REAL_ROOT, f), join(repo, f));
    for (const f of ["run.sh", "sweep.sh", "check.sh", "gate_d_corpus.py", "prompt-identity.sh", "path-inside.py", "peek-scan.py", "corpus.json"]) {
      cpSync(join(REAL_ROOT, "gate-d", f), join(repo, "gate-d", f));
    }
    cpSync(join(REAL_ROOT, "gate-d", "tasks"), join(repo, "gate-d", "tasks"), { recursive: true });
    cpSync(join(REAL_ROOT, "scripts", "pi-benchmark-telemetry.ts"), join(repo, "scripts", "pi-benchmark-telemetry.ts"));
    cpSync(join(REAL_ROOT, "scripts", "pi-verification-telemetry.ts"), join(repo, "scripts", "pi-verification-telemetry.ts"));
    execFileSync("ln", ["-s", join(REAL_ROOT, "node_modules"), join(repo, "node_modules")]);

    const curlLog = join(dir, "curl.log");
    writeFileSync(join(bin, "curl"), `#!/usr/bin/env bash\necho reset >> "${curlLog}"\n`);
    chmodSync(join(bin, "curl"), 0o755);
    writeFileSync(
      join(bin, "pi"),
      `#!/usr/bin/env bash
printf '%s\\n' '{"type":"message_end","message":{"role":"assistant","content":[],"usage":{"input":0,"output":0},"stopReason":"error","errorMessage":"HTTP 401 invalid_api_key"}}'
exit 0
`,
    );
    chmodSync(join(bin, "pi"), 0o755);

    let exitCode = 0;
    let combined = "";
    try {
      execFileSync("bash", [join(repo, "gate-d", "sweep.sh")], {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          GW: "https://example.invalid/v1",
          GW_KEY: "dummy-619-key",
          MODEL: "test-model",
          ARMS: "pi",
          SEEDS: "1",
          GATE_D_WORKROOT: work,
          GATE_D_SANDBOX: "off", // stub arm; gate-d-sandbox.test.ts covers the sandbox
          GATE_D_OUT: out,
          GATE_D_LOG: join(dir, "sweep.log"),
          GATE_D_MAX_CONSECUTIVE_INFRA: "2",
        },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      const e = err as { status?: number; stdout?: string; stderr?: string };
      exitCode = e.status ?? -1;
      combined = `${e.stdout ?? ""}${e.stderr ?? ""}`;
    }

    expect(exitCode).toBe(4);
    expect(combined).toContain("2 consecutive arm-infra-error rows");
    const rows = readFileSync(out, "utf8").trim().split("\n");
    expect(rows).toHaveLength(2);
    // First infra row triggered reset_model (2 curls); second aborted without resetting.
    expect(readFileSync(curlLog, "utf8").trim().split("\n")).toHaveLength(2);
  }, 30_000);
});
