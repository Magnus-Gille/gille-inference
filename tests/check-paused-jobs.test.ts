/** INFER-563: pausing a cron line is proven by the process list, not by the crontab. */
import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** Runs the script against a fixed process list: other test files spawn these jobs for real. */
function check(processes: string[], pgrepFailure = 0): { status: number | null; stdout: string } {
  const dir = mkdtempSync(join(tmpdir(), "paused-jobs-"));
  dirs.push(dir);
  writeFileSync(join(dir, "list"), processes.map((p) => `${p}\n`).join(""));
  const stub = (name: string, body: string): void => {
    writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  // `pgrep -f -- PATTERN`; list lines are "PID COMMAND".
  stub("pgrep", pgrepFailure ? `exit ${pgrepFailure}` : `out="$(grep -E -- "$3" "${dir}/list" | cut -d' ' -f1)"; [ -n "$out" ] && echo "$out"`);
  stub("ps", "echo jobuser");
  const r = spawnSync("bash", [join(ROOT, "scripts/check-paused-jobs.sh")], {
    encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env["PATH"]}` },
  });
  return { status: r.status, stdout: r.stdout };
}

describe("check-paused-jobs.sh", () => {
  it("passes when nothing is left", () => {
    expect(check(["10 node /srv/app/cli.ts serve", "11 cli.ts gpu status"])).toMatchObject({ status: 0, stdout: expect.stringContaining("OK:") });
  });

  it.each([
    ["node tsx scripts/gate-chat-replay.ts --n 60", "nightly replay"],
    ["bash /home/x/harvest-nightly.sh", "nightly harvest"],
    ["npx tsx scripts/weekly-research-sweep.ts", "weekly research sweep"],
    ["node tsx src/homeserver/deep-research-cli.ts run --query q", "deep-research run"],
    ["node tsx src/homeserver/cli.ts gpu run --model other --eta 5m -- sleep 1", "GPU lease holder or waiter"],
  ])("reports %s", (command, label) => {
    const r = check([`4242 ${command}`]);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(`RUNNING pid=4242 user=jobuser ${label}`);
  });

  it("never prints a command line", () => {
    expect(check(["7 npx tsx scripts/harvest-verdicts.ts --api-key=secret"]).stdout).not.toContain("secret");
  });

  it("does not report success when the process list cannot be read", () => {
    expect(check([], 3).status).toBe(2);
  });
});

describe("achilles-glm52-m5.sh live runs", () => {
  const run = (args: string[], env: Record<string, string> = {}) =>
    spawnSync("bash", [join(ROOT, "scripts/achilles-glm52-m5.sh"), ...args], { encoding: "utf8", env: { ...process.env, ...env } });

  it("are refused, also through the internal mode, while the dry run works", () => {
    for (const r of [
      run(["baseline", "--ack-live-traffic-risk"]),
      run(["sweep", "--budgets", "20"]),
      run(["__inner", "baseline", "20"], { ACHILLES_HARNESS_INNER: "1" }),
    ]) {
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("live runs are refused");
    }
    expect(run(["baseline", "--dry-run"]).status).toBe(0);
  });
});
