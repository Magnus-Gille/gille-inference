import { afterEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ERRORS, describeCommit, parseArgs, readActivity, runGuide } from "../scripts/deploy-guide.mjs";

// Real git and real child processes; `ssh`, `tailscale`, `m5-auth` and the release's deploy script
// are stand-ins, so nothing here can reach the M5 or a Keychain.
const KEY = ["hs", "owner", "never-print-this-value"].join("_");
const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

const DEPLOY_STUB = `#!/usr/bin/env bash
set -eu
{ echo "mode=$1 sha=\${2:-} cwd=$(pwd -P) head=$(git rev-parse HEAD) umask=$(umask) key=\${HOMESERVER_OWNER_KEY:-none} health=\${DEPLOY_HEALTH_TAILNET_URL:-none} http=\${DEPLOY_PUBLIC_HTTP_URL:-none} force=\${DEPLOY_FORCE_RESTART:-0} stray=\${DEPLOY_CAPABILITY_KEY_ENV:-none}"; } >> "$HOME/deploy.log"
[ ! -e "$HOME/fail-$1" ] || { echo "stopped by the script"; exit 1; }
if [ "$1" = deploy ]; then
  echo "leaky line: $HOMESERVER_OWNER_KEY"
  echo "$2" > "$HOME/live"
  [ ! -e "$HOME/prints-record" ] || echo "  node research/code-health-402/release-regressions-cli.mjs record --commit $2"
fi
echo "$1 ok"
`;

function setup() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "deploy-guide-")));
  dirs.push(home);
  const bin = join(home, "bin");
  const repo = join(home, "repo");
  mkdirSync(bin);
  const tool = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}`);
    chmodSync(join(bin, name), 0o755);
  };
  tool("ssh", 'echo ssh >> "$HOME/ssh.log"; [ ! -e "$HOME/ssh-down" ] || exit 255\ncase "$*" in *activity.json*) cat "$HOME/activity"; exit;; esac\ncat "$HOME/live" 2>/dev/null || echo none\n');
  tool("tailscale", "echo 100.64.0.10\n");
  tool("m5-auth", `if [ "\${1:-}" = --check ]; then exit "$(cat "$HOME/auth" 2>/dev/null || echo 0)"; fi\nprintf %s ${KEY}\n`);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const origin = join(home, "origin.git");
  git("init", "-q", "--bare", "-b", "main", origin);
  git("clone", "-q", origin, repo);
  mkdirSync(join(repo, "scripts"));
  writeFileSync(join(repo, "scripts", "deploy-gateway.sh"), DEPLOY_STUB, { mode: 0o755 });
  const commit = (title: string) => {
    git("-C", repo, "add", "-A");
    git("-C", repo, "commit", "-q", "--allow-empty", "-m", title);
    return git("-C", repo, "rev-parse", "HEAD");
  };
  git("-C", repo, "checkout", "-q", "-B", "main");
  const first = commit("first release");
  const second = commit("second release");
  git("-C", repo, "push", "-q", "origin", "main");
  const unmerged = commit("not merged");
  writeFileSync(join(home, "live"), `${first}\n`);
  const lines: string[] = [];
  const stateDir = join(home, "state");
  const guide = (argv: string[], options: { ask?: () => Promise<string | undefined> } = {}) => runGuide(
    argv[0] === "plan" || argv[0] === "run" ? [...argv, "--auth-helper", join(bin, "m5-auth")] : argv,
    {
      out: (line: string) => lines.push(line),
      ask: options.ask ?? (async () => "driftsätt"),
      repo,
      stateDir,
      configLoader: () => ({ version: 1, profiles: { codex: { publicGatewayUrl: "https://inference.example.test" } } }),
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, DEPLOY_CAPABILITY_KEY_ENV: "STRAY", DEPLOY_REMOTE_HOST: "" },
    },
  );
  const deployLog = () => (existsSync(join(home, "deploy.log")) ? readFileSync(join(home, "deploy.log"), "utf8").trim().split("\n") : []);
  const journal = () => readdirSync(join(stateDir, "runs")).sort().flatMap((name) => readFileSync(join(stateDir, "runs", name), "utf8").trim().split("\n").map((line) => JSON.parse(line)));
  const worktrees = () => git("-C", repo, "worktree", "list").split("\n").length;
  return { home, repo, first, second, unmerged, lines, stateDir, guide, deployLog, journal, worktrees };
}

/** What the read-only look at the M5 prints: units, a separator, the M5's clock and the activity file. */
const activityText = (fields = {}, units = "") => `${units}\n---\n1000\n${JSON.stringify({
  schema: "home-gateway-activity/v1", written_at_ms: 990_000, inflight: 0, queued: 0, async_jobs: 0, model_hold: false, maintenance: "off", ...fields,
})}\n`;

const modes = (log: string[]) => log.map((line) => line.split(" ")[0].slice(5));
const live12 = (sha: string) => sha.slice(0, 12);

describe("guided gateway deploy", () => {
  it("plan runs only the dry run, without the key, and prints the exact next command", async () => {
    const s = setup();
    await s.guide(["plan", s.second]);
    expect(modes(s.deployLog())).toEqual(["dry-run"]);
    expect(s.deployLog()[0]).toContain("key=none");
    expect(s.deployLog()[0]).toContain("health=http://100.64.0.10:8080/healthz");
    const text = s.lines.join("\n");
    expect(text).toContain("second release");
    expect(text).toContain(`run ${s.second} --live ${live12(s.first)}`);
    expect(s.worktrees()).toBe(1);
  });

  it("plan says what is going on, and does not depend on knowing it", async () => {
    const s = setup();
    const plan = async () => { s.lines.length = 0; await s.guide(["plan", s.second]); return s.lines.join("\n"); };
    expect(await plan()).toContain("Pågår nu:     okänt");
    writeFileSync(join(s.home, "activity"), activityText());
    expect(await plan()).toContain("Pågår nu:     inget som stoppar");
    writeFileSync(join(s.home, "activity"), activityText({ model_hold: true, inflight: 2 }, "canary-x.service loaded active running Canary\n"));
    const busy = await plan();
    expect(busy).toContain("Pågår nu:     canary-x.service, en modellspärr");
    expect(busy).toContain("kan stoppas så länge");
    expect(busy).toContain("OBS: 2 anrop");
    expect(modes(s.deployLog())).toEqual(["dry-run", "dry-run", "dry-run"]);
  });

  it("trusts only a fresh and complete activity file", () => {
    expect(readActivity(activityText())).toEqual({ blocking: [], notes: [] });
    // null: a job store could not be read, which is not the same as no jobs.
    expect(readActivity(activityText({ maintenance: "exclusive", async_jobs: null }))).toEqual({ blocking: ["en exklusiv underhållsspärr"], notes: [expect.stringContaining("det går inte att se")] });
    expect(readActivity(activityText({ maintenance: "guest" }))).toEqual({ blocking: [], notes: [expect.stringContaining("gästerna")] });
    expect(readActivity(activityText({}, "canary-a\\x2db.service loaded\n\u25cf odd\n"))?.blocking).toEqual(["canary-a\\x2db.service", "en okänd enhet"]);
    for (const bad of ["", "\n---\n1000\n", activityText({ written_at_ms: 900_000 }), activityText({ schema: "other" }), activityText({ maintenance: "maybe" }), activityText({ model_hold: undefined }), activityText({ queued: "1" })]) {
      expect(readActivity(bad), bad).toBeUndefined();
    }
  });

  it("names a merged pull request by its title", () => {
    expect(describeCommit("abc1234", "Merge pull request #12 from me/branch", "\nExplain the change\n\nMore")).toBe("abc1234 Explain the change (#12)");
    expect(describeCommit("abc1234", "Merge pull request #12 from me/branch", "")).toBe("abc1234 Merge pull request #12 from me/branch");
    expect(describeCommit("abc1234", "feat: squashed (#13)", "Details")).toBe("abc1234 feat: squashed (#13)");
    expect(describeCommit("abc1234", "Merge pull request #12 from me/branch", "\u001b[2JSafe\u202e title\r")).toBe("abc1234 [2JSafe title (#12)");
  });

  it("lists commits whose text holds the separators", async () => {
    const s = setup();
    execFileSync("git", ["-C", s.repo, "checkout", "-q", "-B", "main", s.second]);
    execFileSync("git", ["-C", s.repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "odd one", "-m", "body \u001e tail \u001f end"]);
    execFileSync("git", ["-C", s.repo, "push", "-q", "origin", "main"], { stdio: "ignore" });
    const sha = execFileSync("git", ["-C", s.repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    await s.guide(["plan", sha]);
    expect(s.lines.join("\n")).toMatch(/Tillkommer \(2\):\n {2}[0-9a-f]+ odd one\n {2}[0-9a-f]+ second release/);
  });

  it("does not deploy after Ctrl-C while it looks at the M5", async () => {
    const s = setup();
    // The terminal signals the guide and its child; ssh then fails, which the look itself tolerates.
    writeFileSync(join(s.home, "bin", "ssh"), '#!/usr/bin/env bash\ncase "$*" in *activity.json*) kill -INT "$PPID"; sleep 0.3; exit 130;; esac\ncat "$HOME/live"\n');
    await expect(s.guide(["run", s.second, "--live", live12(s.first), "--approved-by-chat", "cmsg_example123"])).rejects.toMatchObject({ code: "INTERRUPTED" });
    expect(s.deployLog()).toEqual([]);
  });

  it("run deploys from a worktree at the release, gives the key to that child only, and hides it", async () => {
    const s = setup();
    await s.guide(["run", s.second, "--live", live12(s.first)]);
    const log = s.deployLog();
    expect(modes(log)).toEqual(["dry-run", "deploy", "verify"]);
    const deploy = log[1];
    expect(deploy).toContain(`head=${s.second}`);
    expect(deploy).not.toContain(`cwd=${s.repo} `);
    expect(deploy).toContain("umask=0022");
    expect(deploy).toContain(`key=${KEY}`);
    expect(deploy).toContain("health=http://100.64.0.10:8080/healthz http=http://inference.example.test");
    expect(deploy).toContain("stray=none");
    expect(log[0]).toContain("key=none");
    expect(log[2]).toContain("key=none");
    expect(s.lines.join("\n")).toContain("leaky line: [REDACTED]");
    expect(s.lines.at(-1)).toContain("gateway-releases.json");
    // The fake deploy script prints no record command, like a release from before INFER-718.
    expect(s.lines.join("\n")).toMatch(new RegExp(`record --commit ${s.second} --published-at \\d{4}-\\d\\d-\\d\\dT[\\d:]{8}Z --release-id gw-\\d{8}-\\d{6}-${s.second.slice(0, 8)}`));
    expect(s.lines.join("\n") + JSON.stringify(s.journal())).not.toContain(KEY);
    expect(s.journal().map((event) => event.event)).toEqual(["prepared", "deploying", "deployed", "verified"]);
    expect(s.worktrees()).toBe(1);
    expect(existsSync(join(s.stateDir, "lock"))).toBe(false);
  });

  it("leaves the record command to a deploy script that prints it", async () => {
    const s = setup();
    writeFileSync(join(s.home, "prints-record"), "");
    await s.guide(["run", s.second, "--live", live12(s.first)]);
    expect(s.lines.filter((line) => line.includes("release-regressions-cli.mjs record"))).toHaveLength(1);
  });

  it("stops before the M5 changes when a check fails", async () => {
    const s = setup();
    const refuses = (argv: string[], code: string, options = {}) => expect(s.guide(argv, options), code).rejects.toMatchObject({ code });
    const run = ["run", s.second, "--live", live12(s.first)];
    await refuses(["run", s.unmerged, "--live", live12(s.first)], "COMMIT_NOT_MERGED");
    await refuses(["run", "f".repeat(40), "--live", live12(s.first)], "COMMIT_UNKNOWN");
    await refuses(["run", s.second, "--live", live12(s.second)], "LIVE_CHANGED");
    await refuses(run, "NOT_CONFIRMED", { ask: async () => "ja" });
    await refuses(run, "CONFIRM_REQUIRED", { ask: async () => undefined });
    // Someone else deploys while the question is open.
    await refuses(run, "LIVE_CHANGED", { ask: async () => { writeFileSync(join(s.home, "live"), s.second); return "driftsätt"; } });
    writeFileSync(join(s.home, "live"), s.first);
    writeFileSync(join(s.home, "auth"), "4");
    await refuses(run, "KEY_REJECTED");
    writeFileSync(join(s.home, "auth"), "1");
    await refuses(run, "KEY_UNAVAILABLE");
    writeFileSync(join(s.home, "auth"), "0");
    writeFileSync(join(s.home, "fail-dry-run"), "");
    await refuses(run, "DRY_RUN_FAILED");
    writeFileSync(join(s.home, "ssh-down"), "");
    await refuses(run, "M5_UNREACHABLE");
    expect(modes(s.deployLog())).not.toContain("deploy");
    expect(s.worktrees()).toBe(1);
  });

  it("lets one chat approval start one deploy; a refusal does not use it up", async () => {
    const s = setup();
    const approved = ["--approved-by-chat", "cmsg_example123"];
    const ask = async () => { throw new Error("must not ask"); };
    writeFileSync(join(s.home, "fail-dry-run"), "");
    await expect(s.guide(["run", s.second, "--live", live12(s.first), ...approved], { ask })).rejects.toMatchObject({ code: "DRY_RUN_FAILED" });
    rmSync(join(s.home, "fail-dry-run"));
    await s.guide(["run", s.second, "--live", live12(s.first), ...approved], { ask });
    await expect(s.guide(["run", s.first, "--live", live12(s.second), ...approved], { ask })).rejects.toMatchObject({ code: "APPROVAL_USED" });
    expect(JSON.stringify(s.journal())).not.toContain("cmsg_example123");
  });

  it("reports a failed deploy and offers the previous release", async () => {
    const s = setup();
    writeFileSync(join(s.home, "fail-deploy"), "");
    await expect(s.guide(["run", s.second, "--live", live12(s.first)])).rejects.toMatchObject({ code: "DEPLOY_FAILED" });
    expect(s.journal().at(-1).event).toBe("failed");
    rmSync(join(s.home, "live"));
    s.lines.length = 0;
    await s.guide(["status"]);
    expect(s.lines.join("\n")).toContain("misslyckades");
    expect(s.lines.join("\n")).toContain(`run ${s.first} --live none`);
    rmSync(join(s.home, "fail-deploy"));
    // A crashed gateway cannot answer the key check; only the explicit incident flag accepts that.
    writeFileSync(join(s.home, "auth"), "3");
    await expect(s.guide(["run", s.first, "--live", "none"])).rejects.toMatchObject({ code: "KEY_REJECTED" });
    // A second failure must not lose the last accepted release.
    writeFileSync(join(s.home, "fail-deploy"), "");
    await expect(s.guide(["run", s.second, "--live", "none", "--allow-during-maintenance"])).rejects.toMatchObject({ code: "DEPLOY_FAILED" });
    rmSync(join(s.home, "fail-deploy"));
    s.lines.length = 0;
    await s.guide(["status"]);
    expect(s.lines.join("\n")).toContain(`run ${s.first} --live none`);
    for (const code of ["3", "4", "5"]) {
      writeFileSync(join(s.home, "auth"), code);
      rmSync(join(s.home, "live"), { force: true });
      await s.guide(["run", s.first, "--live", "none", "--allow-during-maintenance"]);
      expect(s.journal().at(-1).event).toBe("verified");
    }
  });

  it("restarts the gateway after an unfinished deploy, where the script would see no changes", async () => {
    const s = setup();
    await s.guide(["run", s.second, "--live", live12(s.first)]);
    expect(s.deployLog()[1]).toContain("force=0");
    rmSync(join(s.home, "live"));
    await s.guide(["run", s.second, "--live", "none"]);
    expect(s.deployLog()[4]).toMatch(/^mode=deploy .* force=1 /);
    expect(s.lines.join("\n")).toContain("startas om");
  });

  it("abort cleans up after a killed run but never interrupts a live one", async () => {
    const s = setup();
    await s.guide(["run", s.second, "--live", live12(s.first)]);
    const lock = join(s.stateDir, "lock");
    const known = (pid: number) => ({ pid, start: execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { PATH: process.env.PATH, LC_ALL: "C", TZ: "UTC" } }).trim() });
    const gone = { pid: spawnSync("true").pid!, start: "Mon Jan  1 00:00:00 2024" };
    // The guide is gone but the deploy script it started still runs.
    writeFileSync(lock, JSON.stringify([gone, known(process.pid)]));
    await expect(s.guide(["abort"])).rejects.toMatchObject({ code: "NOT_ABORTABLE" });
    await expect(s.guide(["run", s.first, "--live", live12(s.second)])).rejects.toMatchObject({ code: "LOCKED" });
    // A reused pid is another process, and an empty lock names none.
    writeFileSync(lock, "");
    await s.guide(["abort"]);
    writeFileSync(lock, JSON.stringify([gone, { ...known(process.pid), start: gone.start }]));
    await expect(s.guide(["run", s.first, "--live", live12(s.second)])).rejects.toMatchObject({ code: "LOCKED" });
    // A run killed while it had its worktree.
    const left = mkdtempSync(join(tmpdir(), "gille-deploy-"));
    dirs.push(left);
    execFileSync("git", ["-C", s.repo, "worktree", "add", "--quiet", "--detach", join(left, "release"), s.first]);
    const outside = join(s.home, "release");
    mkdirSync(outside);
    const event = (worktree: string) => JSON.stringify({ event: "prepared", at: "2099-01-01T00:00:00.000Z", release: s.first, live: s.second, worktree });
    writeFileSync(join(s.stateDir, "runs", "2099.jsonl"), `${event(join(left, "release"))}\n${event(outside)}\n{"half`);
    await s.guide(["abort"]);
    expect(existsSync(left)).toBe(false);
    expect(existsSync(outside)).toBe(true);
    expect(existsSync(lock)).toBe(false);
    expect(s.worktrees()).toBe(1);
  });

  it("verify checks the live release without the key", async () => {
    const s = setup();
    await s.guide(["verify"]);
    expect(s.deployLog()).toHaveLength(1);
    expect(s.deployLog()[0]).toMatch(new RegExp(`mode=verify .*head=${s.first}.* key=none`));
  });

  it("parses strictly", () => {
    const sha = "a".repeat(40);
    for (const argv of [["run", sha], ["run", sha, "--live", "main"], ["plan", "abc"], ["plan", sha, "extra"], ["plan", sha, "--live", "none"], ["status", sha],
      ["deploy", sha], ["run", sha, "--live", "none", "--live", "none"], ["run", sha, "--live", "none", "--approved-by-chat", "ja"]]) {
      expect(() => parseArgs(argv), argv.join(" ")).toThrow("USAGE");
    }
    for (const [meaning, next] of Object.values(ERRORS)) expect(meaning && next).toBeTruthy();
  });
});
