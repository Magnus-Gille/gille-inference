import { describe, it, expect, afterEach } from "vitest";
import { spawn, execFileSync } from "node:child_process";
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  existsSync,
  writeFileSync,
  mkdirSync,
  appendFileSync,
  chmodSync,
  statSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * scripts/deploy-gateway.sh (issue #23) — the deploy/verify/dry-run tool that replaces the
 * manual rsync + restart + hand-checked-hash workflow used for the #20 deploy.
 *
 * These tests never ssh anywhere and never touch production. DEPLOY_REMOTE_HOST is always left
 * as an empty string, which flips the script's remote_exec()/rsync_dest() into a purely local
 * mode (see the script's own "Test seam" comment): "remote" commands run via `bash -c` against a
 * disposable local directory standing in for the M5 box, and rsync copies to that directory
 * directly instead of over ssh. Health/capability probes hit real short-lived HTTP servers on
 * 127.0.0.1, so the health-check code path itself (curl, HTTP status, auth header) is exercised
 * for real — only the network hop to the actual box is what's faked away.
 */

const SCRIPT = join(__dirname, "..", "scripts", "deploy-gateway.sh");
const OWNER_KEY = "test-owner-key-0123456789";

const cleanupDirs: string[] = [];
const cleanupServers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanupServers.length) await cleanupServers.pop()!();
  while (cleanupDirs.length) rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
});

function tmpDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(d);
  return d;
}

function initSourceRepo(): string {
  const dir = tmpDir("dg-src-");
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Deploy Test"], { cwd: dir });
  mkdirSync(join(dir, "scripts"), { recursive: true });
  writeFileSync(join(dir, "scripts", "deploy-gateway.sh"), readFileSync(SCRIPT));
  chmodSync(join(dir, "scripts", "deploy-gateway.sh"), 0o755);
  writeFileSync(join(dir, "README.md"), "fixture repo for deploy-gateway.sh tests\n");
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

function headSha(dir: string): string {
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
}

/** A real local HTTP server that always answers 200 — stands in for a healthy /healthz.
 *  `onHit`, when given, runs synchronously before the response is sent — used by the gi#49
 *  ordering test to record exactly when each probe was actually reached relative to other steps. */
function startOkServer(onHit?: () => void): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolvePromise) => {
    const server = createServer((_req, res) => {
      onHit?.();
      res.end("ok");
    });
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      const close = () => new Promise<void>((r) => server.close(() => r()));
      cleanupServers.push(close);
      resolvePromise({ url: `http://127.0.0.1:${port}/healthz`, close });
    });
  });
}

/** A local health endpoint with a terminal HTTP status. The request counter lets readiness tests
 * distinguish immediate terminal failure from an incorrect retry loop. */
function startHealthStatusServer(
  status: number | ((hit: number) => number),
  onHit?: () => void
): Promise<{ url: string; close: () => Promise<void>; hits: () => number }> {
  return new Promise((resolvePromise) => {
    let hitCount = 0;
    const server = createServer((_req, res) => {
      hitCount += 1;
      onHit?.();
      const responseStatus = typeof status === "function" ? status(hitCount) : status;
      res.writeHead(
        responseStatus,
        responseStatus >= 300 && responseStatus < 400 ? { Location: "/healthz" } : undefined
      );
      res.end();
    });
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      const close = () => new Promise<void>((r) => server.close(() => r()));
      cleanupServers.push(close);
      resolvePromise({ url: `http://127.0.0.1:${port}/healthz`, close, hits: () => hitCount });
    });
  });
}

/** A local listener that accepts /healthz and never sends a response. curl's per-request deadline
 * must bound this case; the test remains event-loop friendly because runScript() is asynchronous.
 */
function startHangingHealthServer(): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolvePromise) => {
    const server = createServer(() => {
      // Intentionally leave the response open until curl aborts the request.
    });
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      const close = () => new Promise<void>((r) => server.close(() => r()));
      cleanupServers.push(close);
      resolvePromise({ url: `http://127.0.0.1:${port}/healthz`, close });
    });
  });
}

/** Install a PATH-local curl shim that affects only the configured health URL and delegates every
 * other invocation (including the authenticated capability probe) to the real curl binary. */
function installHealthCurlStub(
  remote: string,
  mode: "refused-once" | "always-refused" | "timeout-once"
): { fakeBin: string; attemptsFile: string; maxTimeFile: string; realCurl: string } {
  const fakeBin = tmpDir("dg-curl-bin-");
  const attemptsFile = join(remote, "TAILNET_HEALTH_ATTEMPTS");
  const maxTimeFile = join(remote, "TAILNET_HEALTH_MAX_TIMES");
  const fakeCurl = join(fakeBin, "curl");
  const realCurl = execFileSync("sh", ["-c", "command -v curl"], { encoding: "utf8" }).trim();
  writeFileSync(
    fakeCurl,
    "#!/bin/sh\n" +
      "set -eu\n" +
      "url=\n" +
      "max_time=\n" +
      "want_max_time=0\n" +
      "for arg in \"$@\"; do\n" +
      "  case \"$arg\" in\n" +
      "    http://*|https://*) url=\"$arg\" ;;\n" +
      "  esac\n" +
      "  if [ \"$want_max_time\" -eq 1 ]; then max_time=\"$arg\"; want_max_time=0; fi\n" +
      "  if [ \"$arg\" = \"--max-time\" ]; then want_max_time=1; fi\n" +
      "done\n" +
      "if [ \"$url\" = \"$DEPLOY_TEST_HEALTH_URL\" ]; then\n" +
      "  attempts=0\n" +
      "  if [ -f \"$DEPLOY_TEST_HEALTH_ATTEMPTS_FILE\" ]; then attempts=\"$(cat \"$DEPLOY_TEST_HEALTH_ATTEMPTS_FILE\")\"; fi\n" +
      "  attempts=$((attempts + 1))\n" +
      "  printf '%s\\n' \"$attempts\" > \"$DEPLOY_TEST_HEALTH_ATTEMPTS_FILE\"\n" +
      "  if [ -n \"${DEPLOY_TEST_HEALTH_MAX_TIME_FILE:-}\" ]; then printf '%s\\n' \"$max_time\" >> \"$DEPLOY_TEST_HEALTH_MAX_TIME_FILE\"; fi\n" +
      (mode === "always-refused"
        ? "  printf '000\\n'; exit 7\n"
        : mode === "timeout-once"
          ? "  if [ \"$attempts\" -eq 1 ]; then printf '000\\n'; exit 28; fi\n"
          : "  if [ \"$attempts\" -eq 1 ]; then printf '000\\n'; exit 7; fi\n") +
      "fi\n" +
      "exec \"$DEPLOY_TEST_REAL_CURL\" \"$@\"\n"
  );
  chmodSync(fakeCurl, 0o755);
  return { fakeBin, attemptsFile, maxTimeFile, realCurl };
}

/** Stands in for /v1/capabilities/learning-task: 200 only for the expected bearer key.
 *  `onHit` (see startOkServer) fires only on the accepted (200) request. */
function startCapabilityServer(
  expectedKey: string,
  onHit?: () => void
): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolvePromise) => {
    const server = createServer((req, res) => {
      const auth = req.headers.authorization ?? "";
      if (auth === `Bearer ${expectedKey}`) {
        onHit?.();
        res.writeHead(200);
        res.end("{}");
      } else {
        res.writeHead(401);
        res.end("{}");
      }
    });
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      const close = () => new Promise<void>((r) => server.close(() => r()));
      cleanupServers.push(close);
      resolvePromise({ url: `http://127.0.0.1:${port}/v1/capabilities/learning-task`, close });
    });
  });
}

/** A URL nothing is listening on, for negative probes. Below the range that the system hands out for port 0. */
const CLOSED_PORT_URL = "http://127.0.0.1:23517/healthz";

/**
 * Runs the script via async spawn(), NOT spawnSync(). This test file's fixture HTTP servers run
 * in-process on the same Node event loop as the test runner; a synchronous spawnSync() would
 * block that event loop for the child's entire lifetime, starving the very servers curl is
 * trying to reach and producing a spurious connect timeout instead of a real pass/fail signal.
 */
function runScript(
  mode: string,
  cwd: string,
  env: Record<string, string>,
  options: { expectedRevision?: string | null; script?: string } = {}
): Promise<{ status: number; stdout: string; stderr: string }> {
  let expectedRevision = options.expectedRevision;
  if (expectedRevision === undefined && (mode === "deploy" || mode === "dry-run")) {
    try {
      expectedRevision = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      // A syntactically valid placeholder lets non-Git fixture tests reach the source guard.
      expectedRevision = "0".repeat(40);
    }
  }
  const script =
    options.script ??
    (existsSync(join(cwd, "scripts", "deploy-gateway.sh"))
      ? join(cwd, "scripts", "deploy-gateway.sh")
      : SCRIPT);
  const args = [script, mode];
  if (expectedRevision !== null && expectedRevision !== undefined) args.push(expectedRevision);
  return new Promise((resolvePromise) => {
    const child = spawn("bash", args, { cwd, env: { ...process.env, ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("close", (code) => resolvePromise({ status: code ?? -1, stdout, stderr }));
  });
}

function baseEnv(remoteDir: string, overrides: Partial<Record<string, string>> = {}): Record<string, string> {
  return {
    DEPLOY_REMOTE_HOST: "", // activates the local test seam — no ssh
    DEPLOY_REMOTE_DIR: remoteDir,
    DEPLOY_WORKDIR_PROBE_CMD: `echo ${remoteDir}`,
    DEPLOY_INSTALL_CMD: "true",
    DEPLOY_MODEL_REGISTRY_PREPARE_CMD: "true",
    DEPLOY_MODEL_REGISTRY_VERIFY_CMD: "true",
    DEPLOY_RESTART_CMD: "true",
    // Benign defaults for the issue #30 interpreter preflight: a fixture ExecStart line whose
    // path is never actually stat'd because DEPLOY_INTERPRETER_CHECK_CMD is stubbed to "true".
    // Tests that specifically exercise the preflight override both of these directly.
    DEPLOY_EXECSTART_PROBE_CMD: `echo '{ path=${remoteDir}/node_modules/.bin/tsx ; argv[]=${remoteDir}/node_modules/.bin/tsx src/homeserver/cli.ts serve ; }'`,
    DEPLOY_INTERPRETER_CHECK_CMD: "true",
    // Benign no-op stubs for the gi#49 autonomy-tick unit render/lingering-check/enable steps:
    // like every other remote-mutating step, tests that don't specifically exercise them must
    // never touch a real user systemd session, $HOME/.config/systemd/user, or loginctl. Tests
    // that care override the relevant one(s) directly. (DEPLOY_INTERPRETER_CHECK_CMD above is
    // reused verbatim for the timer's own interpreter check -- same override var, same idiom.)
    DEPLOY_UNITS_RENDER_CMD: "true",
    DEPLOY_UNITS_RELOAD_CMD: "true",
    DEPLOY_LINGER_CHECK_CMD: "true",
    DEPLOY_UNITS_ENABLE_CMD: "true",
    DEPLOY_NOTIFY_INSTALL_CMD: "true",
    DEPLOY_ISOLATED_TICK_MARKER_CMD: "false",
    DEPLOY_ISOLATED_TOOLCHAIN_REFRESH_CMD: "true",
    DEPLOY_MAINTENANCE_UNITS_CMD: "true",
    DEPLOY_MAINTENANCE_WINDOW_CMD: 'printf \'{"active":false}\\n\'',
    // Nonempty placeholders let tests that target source/path/install/restart gates get past the
    // deploy-only certification preflight. Tests exercising successful certification override
    // these with real local servers; negative probe tests override the relevant value to empty.
    DEPLOY_HEALTH_READY_TIMEOUT_S: "3",
    DEPLOY_HEALTH_TAILNET_URL: "http://127.0.0.1:9/healthz",
    DEPLOY_CAPABILITY_URL: "http://127.0.0.1:9/v1/capabilities/learning-task",
    // The live verifier is independently covered below. Fixture deploys must remain offline.
    DEPLOY_PUBLIC_EDGE_VERIFY_CMD: "true",
    HOMESERVER_OWNER_KEY: OWNER_KEY,
    ...overrides,
  };
}

/** Writes docs/m5-routing.json into a source-repo fixture and commits it, so deploy-gateway.sh's
 *  routing-table seed logic (issue #44) has a real "committed table" to sync from. `content`
 *  defaults to a distinguishable fixture table so tests can assert exactly which bytes ended up
 *  on the "remote". */
function writeCommittedRoutingTable(srcDir: string, content = '{"routing":{},"escalateToFrontier":[],"_fixture":"committed"}\n'): void {
  mkdirSync(join(srcDir, "docs"), { recursive: true });
  writeFileSync(join(srcDir, "docs", "m5-routing.json"), content);
  execFileSync("git", ["add", "-A"], { cwd: srcDir });
  execFileSync("git", ["commit", "-q", "-m", "add fixture routing table"], { cwd: srcDir });
}

/** Writes the real (placeholder-bearing) deploy/systemd/gille-autonomy-tick.{service,timer}
 *  templates into a source-repo fixture and commits them, so a real deploy's main rsync ships
 *  them to the "remote" fixture dir exactly like a real checkout would -- letting a test exercise
 *  the REAL (unstubbed) DEPLOY_UNITS_RENDER_CMD default and assert on the rendered output. */
function writeAutonomyTickUnitTemplate(srcDir: string): void {
  mkdirSync(join(srcDir, "deploy", "systemd"), { recursive: true });
  writeFileSync(
    join(srcDir, "deploy", "systemd", "gille-autonomy-tick.service"),
    "[Unit]\nDescription=gille autonomy controller tick (gi#49)\n\n[Service]\nType=oneshot\nWorkingDirectory=@@REMOTE_DIR@@\nExecStart=@@REMOTE_DIR@@/node_modules/.bin/tsx scripts/autonomy-tick-cli.ts\n"
  );
  writeFileSync(
    join(srcDir, "deploy", "systemd", "gille-autonomy-tick.timer"),
    "[Unit]\nDescription=Daily gille autonomy tick\n\n[Timer]\nOnCalendar=*-*-* 05:30:00\nPersistent=true\n\n[Install]\nWantedBy=timers.target\n"
  );
  execFileSync("git", ["add", "-A"], { cwd: srcDir });
  execFileSync("git", ["commit", "-q", "-m", "add fixture autonomy-tick unit templates"], { cwd: srcDir });
}

/** Copies the repository's real autonomy notification hook template into a disposable source
 *  fixture. The deploy test then exercises the real render/install command without ever invoking
 *  the hook or contacting Ratatoskr. */
function writeAutonomyNotifyTemplate(srcDir: string): void {
  mkdirSync(join(srcDir, "deploy"), { recursive: true });
  writeFileSync(
    join(srcDir, "deploy", "autonomy-notify.sh"),
    readFileSync(join(__dirname, "..", "deploy", "autonomy-notify.sh"), "utf8")
  );
  execFileSync("git", ["add", "-A"], { cwd: srcDir });
  execFileSync("git", ["commit", "-q", "-m", "add fixture autonomy notify template"], { cwd: srcDir });
}

describe("scripts/deploy-gateway.sh", () => {
  describe("explicit deployment source binding (issue #69)", () => {
    function sourceBindingFixture(): {
      current: string;
      currentOther: string;
      stale: string;
      currentSha: string;
      staleSha: string;
    } {
      const repo = initSourceRepo();
      const staleSha = headSha(repo);
      writeFileSync(join(repo, "current.txt"), "current\n");
      execFileSync("git", ["add", "current.txt"], { cwd: repo });
      execFileSync("git", ["commit", "-q", "-m", "current"], { cwd: repo });
      const currentSha = headSha(repo);
      const worktrees = tmpDir("dg-source-binding-");
      const currentPath = join(worktrees, "current-detached");
      const currentOtherPath = join(worktrees, "current-other-detached");
      const stalePath = join(worktrees, "stale-detached");
      execFileSync("git", ["worktree", "add", "-q", "--detach", currentPath, currentSha], {
        cwd: repo,
      });
      execFileSync(
        "git",
        ["worktree", "add", "-q", "--detach", currentOtherPath, currentSha],
        { cwd: repo }
      );
      execFileSync("git", ["worktree", "add", "-q", "--detach", stalePath, staleSha], {
        cwd: repo,
      });
      const current = realpathSync(currentPath);
      const currentOther = realpathSync(currentOtherPath);
      const stale = realpathSync(stalePath);
      return { current, currentOther, stale, currentSha, staleSha };
    }

    function expectRejectedBeforeRemote(
      r: { status: number; stdout: string; stderr: string },
      remote: string,
      remoteCalled: string
    ): void {
      expect(r.status).not.toBe(0);
      expect(existsSync(remoteCalled)).toBe(false);
      expect(readFileSync(join(remote, ".deployed-commit"), "utf8")).toBe("prior-marker\n");
    }

    it("rejects a missing expected revision before any remote call or deploy mutation", async () => {
      const { current } = sourceBindingFixture();
      const remote = tmpDir("dg-remote-");
      const remoteCalled = join(remote, "REMOTE_CALLED");
      writeFileSync(join(remote, ".deployed-commit"), "prior-marker\n");

      const r = await runScript(
        "deploy",
        current,
        baseEnv(remote, {
          DEPLOY_WORKDIR_PROBE_CMD: `touch '${remoteCalled}'; echo '${remote}'`,
        }),
        { expectedRevision: null }
      );

      expectRejectedBeforeRemote(r, remote, remoteCalled);
      expect(r.stderr).toMatch(/explicit full 40-character commit SHA/);
    });

    it("rejects the correct script invoked from the wrong physical cwd before mutation", async () => {
      const { current, currentOther, currentSha } = sourceBindingFixture();
      const remote = tmpDir("dg-remote-");
      const remoteCalled = join(remote, "REMOTE_CALLED");
      writeFileSync(join(remote, ".deployed-commit"), "prior-marker\n");

      const r = await runScript(
        "deploy",
        currentOther,
        baseEnv(remote, {
          DEPLOY_WORKDIR_PROBE_CMD: `touch '${remoteCalled}'; echo '${remote}'`,
        }),
        {
          expectedRevision: currentSha,
          script: join(current, "scripts", "deploy-gateway.sh"),
        }
      );

      expectRejectedBeforeRemote(r, remote, remoteCalled);
      expect(r.stdout).toContain(`Expected source: ${current} @ ${currentSha}`);
      expect(r.stdout).toContain(`Actual source: ${currentOther} @ ${currentSha}`);
      expect(r.stdout).toContain(`Actual worktree root: ${currentOther}`);
    });

    it("rejects a subdirectory of the correct worktree before mutation", async () => {
      const { current, currentSha } = sourceBindingFixture();
      const subdir = join(current, "scripts");
      const remote = tmpDir("dg-remote-");
      const remoteCalled = join(remote, "REMOTE_CALLED");
      writeFileSync(join(remote, ".deployed-commit"), "prior-marker\n");

      const r = await runScript(
        "deploy",
        subdir,
        baseEnv(remote, {
          DEPLOY_WORKDIR_PROBE_CMD: `touch '${remoteCalled}'; echo '${remote}'`,
        }),
        {
          expectedRevision: currentSha,
          script: join(current, "scripts", "deploy-gateway.sh"),
        }
      );

      expectRejectedBeforeRemote(r, remote, remoteCalled);
      expect(r.stdout).toContain(`Expected source: ${current} @ ${currentSha}`);
      expect(r.stdout).toContain(`Actual source: ${subdir} @ ${currentSha}`);
      expect(r.stdout).toContain(`Actual worktree root: ${current}`);
    });

    it("applies the same source binding to dry-run before its first remote probe", async () => {
      const { current, currentOther, currentSha } = sourceBindingFixture();
      const remote = tmpDir("dg-remote-");
      const remoteCalled = join(remote, "REMOTE_CALLED");
      writeFileSync(join(remote, ".deployed-commit"), "prior-marker\n");

      const r = await runScript(
        "dry-run",
        currentOther,
        baseEnv(remote, {
          DEPLOY_WORKDIR_PROBE_CMD: `touch '${remoteCalled}'; echo '${remote}'`,
        }),
        {
          expectedRevision: currentSha,
          script: join(current, "scripts", "deploy-gateway.sh"),
        }
      );

      expectRejectedBeforeRemote(r, remote, remoteCalled);
      expect(r.stdout).toContain(`Expected source: ${current} @ ${currentSha}`);
      expect(r.stdout).toContain(`Actual source: ${currentOther} @ ${currentSha}`);
    });

    it("rejects a stale clean detached worktree before mutation", async () => {
      const { stale, currentSha, staleSha } = sourceBindingFixture();
      const remote = tmpDir("dg-remote-");
      const remoteCalled = join(remote, "REMOTE_CALLED");
      writeFileSync(join(remote, ".deployed-commit"), "prior-marker\n");
      expect(execFileSync("git", ["status", "--porcelain"], { cwd: stale, encoding: "utf8" })).toBe("");

      const r = await runScript(
        "deploy",
        stale,
        baseEnv(remote, {
          DEPLOY_WORKDIR_PROBE_CMD: `touch '${remoteCalled}'; echo '${remote}'`,
        }),
        { expectedRevision: currentSha }
      );

      expectRejectedBeforeRemote(r, remote, remoteCalled);
      expect(r.stdout).toContain(`Expected source: ${stale} @ ${currentSha}`);
      expect(r.stdout).toContain(`Actual source: ${stale} @ ${staleSha}`);
    });

    it("allows the correct clean detached worktree to reach the existing deploy gates", async () => {
      const { current, currentSha } = sourceBindingFixture();
      const remote = tmpDir("dg-remote-");
      const local = await startOkServer();
      const tailnet = await startOkServer();
      const cap = await startCapabilityServer(OWNER_KEY);
      expect(
        execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
          cwd: current,
          encoding: "utf8",
        }).trim()
      ).toBe("HEAD");

      const r = await runScript(
        "deploy",
        current,
        baseEnv(remote, {
          DEPLOY_HEALTH_LOCAL_URL: local.url,
          DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
          DEPLOY_CAPABILITY_URL: cap.url,
        }),
        { expectedRevision: currentSha }
      );

      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toContain(`Expected source: ${current} @ ${currentSha}`);
      expect(r.stdout).toContain(`Actual source: ${current} @ ${currentSha}`);
      expect(readFileSync(join(remote, ".deployed-commit"), "utf8").trim()).toBe(currentSha);
    });
  });

  describe("immutable commit payload (issue #69)", () => {
    it("does not ship an ignored STATUS.md from an otherwise clean accepted checkout", async () => {
      const src = initSourceRepo();
      const remote = tmpDir("dg-remote-");
      chmodSync(remote, 0o755);
      writeFileSync(join(src, ".gitignore"), "STATUS.md\n");
      execFileSync("git", ["add", ".gitignore"], { cwd: src });
      execFileSync("git", ["commit", "-q", "-m", "ignore local status"], { cwd: src });
      writeFileSync(join(src, "STATUS.md"), "private local handoff\n");
      expect(execFileSync("git", ["status", "--porcelain"], { cwd: src, encoding: "utf8" })).toBe("");
      const local = await startOkServer();
      const tailnet = await startOkServer();
      const cap = await startCapabilityServer(OWNER_KEY);

      const r = await runScript(
        "deploy",
        src,
        baseEnv(remote, {
          DEPLOY_HEALTH_LOCAL_URL: local.url,
          DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
          DEPLOY_CAPABILITY_URL: cap.url,
        })
      );

      expect(r.status).toBe(0);
      expect(existsSync(join(remote, "STATUS.md"))).toBe(false);
      expect(statSync(remote).mode & 0o777).toBe(0o755);
      expect(readFileSync(join(remote, ".deployed-commit"), "utf8").trim()).toBe(headSha(src));
    });

    it("rsyncs committed bytes when a tracked worktree file changes and is restored during sync", async () => {
      const src = initSourceRepo();
      const committedReadme = readFileSync(join(src, "README.md"), "utf8");
      const remote = tmpDir("dg-remote-");
      const fakeBin = tmpDir("dg-rsync-race-bin-");
      const fakeRsync = join(fakeBin, "rsync");
      const backup = join(tmpDir("dg-rsync-race-backup-"), "README.md");
      const realRsync = execFileSync("sh", ["-c", "command -v rsync"], {
        encoding: "utf8",
      }).trim();
      const realGit = execFileSync("sh", ["-c", "command -v git"], {
        encoding: "utf8",
      }).trim();
      writeFileSync(
        fakeRsync,
        "#!/usr/bin/env bash\n" +
          "set -u\n" +
          "restore_source() {\n" +
          "  \"$REAL_GIT\" -C \"$MUTABLE_SOURCE\" show HEAD:README.md > \"$SOURCE_BACKUP\"\n" +
          "  /bin/mv -f \"$SOURCE_BACKUP\" \"$MUTABLE_SOURCE/README.md\"\n" +
          "}\n" +
          "trap restore_source EXIT HUP INT TERM\n" +
          "printf '%s\\n' 'transient unreviewed bytes' > \"$MUTABLE_SOURCE/README.md\"\n" +
          "\"$REAL_RSYNC\" \"$@\"\n"
      );
      chmodSync(fakeRsync, 0o755);
      const local = await startOkServer();
      const tailnet = await startOkServer();
      const cap = await startCapabilityServer(OWNER_KEY);

      const r = await runScript(
        "deploy",
        src,
        baseEnv(remote, {
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
          REAL_RSYNC: realRsync,
          REAL_GIT: realGit,
          MUTABLE_SOURCE: src,
          SOURCE_BACKUP: backup,
          DEPLOY_HEALTH_LOCAL_URL: local.url,
          DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
          DEPLOY_CAPABILITY_URL: cap.url,
        })
      );

      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(readFileSync(join(remote, "README.md"), "utf8")).toBe(committedReadme);
      expect(readFileSync(join(src, "README.md"), "utf8")).toBe(committedReadme);
      expect(execFileSync("git", ["status", "--porcelain"], { cwd: src, encoding: "utf8" })).toBe("");
    });
  });

  it("refuses a dirty source tree before touching the remote at all", async () => {
    const src = initSourceRepo();
    const remote = tmpDir("dg-remote-");
    writeFileSync(join(src, "uncommitted.txt"), "oops\n");
    const r = await runScript(
      "deploy",
      src,
      baseEnv(remote, { DEPLOY_WORKDIR_PROBE_CMD: "echo SHOULD_NOT_BE_CALLED" })
    );
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/deploy source must be clean/);
    expect(existsSync(join(remote, ".deployed-commit"))).toBe(false);
  });

  it("refuses a non-addressable (non-git) source tree", async () => {
    const src = tmpDir("dg-notgit-");
    const remote = tmpDir("dg-remote-");
    const r = await runScript("deploy", src, baseEnv(remote));
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/not an addressable Git checkout/);
    expect(existsSync(join(remote, ".deployed-commit"))).toBe(false);
  });

  it("refuses when the remote WorkingDirectory does not match DEPLOY_REMOTE_DIR", async () => {
    const src = initSourceRepo();
    const remote = tmpDir("dg-remote-");
    const r = await runScript("deploy", src, baseEnv(remote, { DEPLOY_WORKDIR_PROBE_CMD: "echo /some/other/path" }));
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/does not match the configured/);
    expect(existsSync(join(remote, ".deployed-commit"))).toBe(false);
  });

  it("leaves the marker absent when the tailnet health probe fails", async () => {
    const src = initSourceRepo();
    const remote = tmpDir("dg-remote-");
    const local = await startOkServer();
    const badTailnet = CLOSED_PORT_URL;
    const r = await runScript(
      "deploy",
      src,
      baseEnv(remote, {
        DEPLOY_HEALTH_LOCAL_URL: local.url,
        DEPLOY_HEALTH_TAILNET_URL: badTailnet,
        DEPLOY_CAPABILITY_URL: "http://127.0.0.1:1/unused",
      })
    );
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/tailnet readiness (?:budget exhausted|failed)/i);
    expect(existsSync(join(remote, ".deployed-commit"))).toBe(false);
  });

  describe("tailnet readiness polling", () => {
    it("does not use the old fixed two-second sleep in the default restart command", () => {
      expect(readFileSync(SCRIPT, "utf8")).not.toContain(
        "systemctl restart '$DEPLOY_UNIT' && sleep 2 && systemctl is-active '$DEPLOY_UNIT'"
      );
    });

    it("retries one transient connection refusal and certifies only after HTTP 200", async () => {
      const src = initSourceRepo();
      const remote = tmpDir("dg-remote-");
      const orderLog = join(remote, "ORDER_LOG");
      const tailnet = await startOkServer(() => appendFileSync(orderLog, "tailnet\n"));
      const cap = await startCapabilityServer(OWNER_KEY);
      const curlStub = installHealthCurlStub(remote, "refused-once");
      const r = await runScript(
        "deploy",
        src,
        baseEnv(remote, {
          DEPLOY_HEALTH_READY_TIMEOUT_S: "3",
          DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
          DEPLOY_CAPABILITY_URL: cap.url,
          DEPLOY_TEST_HEALTH_URL: tailnet.url,
          DEPLOY_TEST_HEALTH_ATTEMPTS_FILE: curlStub.attemptsFile,
          DEPLOY_TEST_REAL_CURL: curlStub.realCurl,
          DEPLOY_RESTART_CMD: `echo restart >> '${orderLog}'`,
          DEPLOY_UNITS_ENABLE_CMD: `echo enable >> '${orderLog}'`,
          PATH: `${curlStub.fakeBin}:${process.env.PATH ?? ""}`,
        })
      );

      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(readFileSync(curlStub.attemptsFile, "utf8").trim()).toBe("2");
      expect(readFileSync(orderLog, "utf8").trim().split("\n")).toEqual([
        "restart",
        "tailnet",
        "enable",
      ]);
      expect(readFileSync(join(remote, ".deployed-commit"), "utf8").trim()).toBe(headSha(src));
    });

    it("retries one HTTP 503 and certifies after the next HTTP 200", async () => {
      const src = initSourceRepo();
      const remote = tmpDir("dg-remote-");
      const tailnet = await startHealthStatusServer((hit) => (hit === 1 ? 503 : 200));
      const cap = await startCapabilityServer(OWNER_KEY);
      const r = await runScript(
        "deploy",
        src,
        baseEnv(remote, {
          DEPLOY_HEALTH_READY_TIMEOUT_S: "3",
          DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
          DEPLOY_CAPABILITY_URL: cap.url,
        })
      );

      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(tailnet.hits()).toBe(2);
      expect(readFileSync(join(remote, ".deployed-commit"), "utf8").trim()).toBe(headSha(src));
    });

    it("exhausts persistent HTTP 503 within the budget without a marker or autonomy mutation", async () => {
      const src = initSourceRepo();
      const remote = tmpDir("dg-remote-");
      const enableCalled = join(remote, "AUTONOMY_ENABLE_CALLED");
      const notifyCalled = join(remote, "AUTONOMY_NOTIFY_CALLED");
      writeFileSync(join(remote, ".deployed-commit"), "prior-marker\n");
      const tailnet = await startHealthStatusServer(503);
      const cap = await startCapabilityServer(OWNER_KEY);
      const r = await runScript(
        "deploy",
        src,
        baseEnv(remote, {
          DEPLOY_HEALTH_READY_TIMEOUT_S: "1",
          DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
          DEPLOY_CAPABILITY_URL: cap.url,
          DEPLOY_UNITS_ENABLE_CMD: `touch '${enableCalled}'`,
          DEPLOY_NOTIFY_INSTALL_CMD: `touch '${notifyCalled}'`,
        })
      );

      expect(r.status).not.toBe(0);
      expect(tailnet.hits()).toBeGreaterThan(0);
      expect(existsSync(join(remote, ".deployed-commit"))).toBe(false);
      expect(existsSync(enableCalled)).toBe(false);
      expect(existsSync(notifyCalled)).toBe(false);
    });

    it("retries one curl timeout and certifies after the next HTTP 200", async () => {
      const src = initSourceRepo();
      const remote = tmpDir("dg-remote-");
      const tailnet = await startOkServer();
      const cap = await startCapabilityServer(OWNER_KEY);
      const curlStub = installHealthCurlStub(remote, "timeout-once");
      const r = await runScript(
        "deploy",
        src,
        baseEnv(remote, {
          DEPLOY_HEALTH_READY_TIMEOUT_S: "3",
          DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
          DEPLOY_CAPABILITY_URL: cap.url,
          DEPLOY_TEST_HEALTH_URL: tailnet.url,
          DEPLOY_TEST_HEALTH_ATTEMPTS_FILE: curlStub.attemptsFile,
          DEPLOY_TEST_HEALTH_MAX_TIME_FILE: curlStub.maxTimeFile,
          DEPLOY_TEST_REAL_CURL: curlStub.realCurl,
          PATH: `${curlStub.fakeBin}:${process.env.PATH ?? ""}`,
        })
      );

      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(readFileSync(curlStub.attemptsFile, "utf8").trim()).toBe("2");
      const maxTimes = readFileSync(curlStub.maxTimeFile, "utf8")
        .trim()
        .split("\n")
        .map(Number);
      expect(maxTimes.length).toBeGreaterThan(0);
      expect(maxTimes.every((value) => value >= 1 && value <= 3)).toBe(true);
      expect(maxTimes.every((value, index) => index === 0 || value <= maxTimes[index - 1])).toBe(true);
      expect(readFileSync(join(remote, ".deployed-commit"), "utf8").trim()).toBe(headSha(src));
    });

    it("exhausts persistent connection refusal without a marker or autonomy mutation", async () => {
      const src = initSourceRepo();
      const remote = tmpDir("dg-remote-");
      const enableCalled = join(remote, "AUTONOMY_ENABLE_CALLED");
      const notifyCalled = join(remote, "AUTONOMY_NOTIFY_CALLED");
      writeFileSync(join(remote, ".deployed-commit"), "prior-marker\n");
      const tailnet = await startOkServer();
      const cap = await startCapabilityServer(OWNER_KEY);
      const curlStub = installHealthCurlStub(remote, "always-refused");
      const r = await runScript(
        "deploy",
        src,
        baseEnv(remote, {
          DEPLOY_HEALTH_READY_TIMEOUT_S: "1",
          DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
          DEPLOY_CAPABILITY_URL: cap.url,
          DEPLOY_TEST_HEALTH_URL: tailnet.url,
          DEPLOY_TEST_HEALTH_ATTEMPTS_FILE: curlStub.attemptsFile,
          DEPLOY_TEST_REAL_CURL: curlStub.realCurl,
          DEPLOY_UNITS_ENABLE_CMD: `touch '${enableCalled}'`,
          DEPLOY_NOTIFY_INSTALL_CMD: `touch '${notifyCalled}'`,
          PATH: `${curlStub.fakeBin}:${process.env.PATH ?? ""}`,
        })
      );

      expect(r.status).not.toBe(0);
      expect(Number(readFileSync(curlStub.attemptsFile, "utf8").trim())).toBeGreaterThan(0);
      expect(existsSync(join(remote, ".deployed-commit"))).toBe(false);
      expect(existsSync(enableCalled)).toBe(false);
      expect(existsSync(notifyCalled)).toBe(false);
    });

    it("bounds a hanging health response by the readiness deadline without a marker or autonomy mutation", async () => {
      const src = initSourceRepo();
      const remote = tmpDir("dg-remote-");
      const enableCalled = join(remote, "AUTONOMY_ENABLE_CALLED");
      const notifyCalled = join(remote, "AUTONOMY_NOTIFY_CALLED");
      writeFileSync(join(remote, ".deployed-commit"), "prior-marker\n");
      const hanging = await startHangingHealthServer();
      const startedAt = Date.now();
      const r = await runScript(
        "deploy",
        src,
        baseEnv(remote, {
          DEPLOY_HEALTH_READY_TIMEOUT_S: "1",
          DEPLOY_HEALTH_TAILNET_URL: hanging.url,
          DEPLOY_CAPABILITY_URL: "http://127.0.0.1:1/unused",
          DEPLOY_UNITS_ENABLE_CMD: `touch '${enableCalled}'`,
          DEPLOY_NOTIFY_INSTALL_CMD: `touch '${notifyCalled}'`,
        })
      );
      const elapsedMs = Date.now() - startedAt;

      expect(r.status).not.toBe(0);
      // Leave enough room for process startup/CI scheduling while proving the old 10s curl bound
      // is not used for a one-second readiness budget.
      expect(elapsedMs).toBeLessThan(5_000);
      expect(existsSync(join(remote, ".deployed-commit"))).toBe(false);
      expect(existsSync(enableCalled)).toBe(false);
      expect(existsSync(notifyCalled)).toBe(false);
    }, 15_000);

    it.each([
      [401, "unauthorized"],
      [404, "not found"],
      [302, "redirect"],
    ])("fails terminal %s health status (%s) without retrying", async (status) => {
      const src = initSourceRepo();
      const remote = tmpDir("dg-remote-");
      const enableCalled = join(remote, "AUTONOMY_ENABLE_CALLED");
      const notifyCalled = join(remote, "AUTONOMY_NOTIFY_CALLED");
      const tailnet = await startHealthStatusServer(status);
      const cap = await startCapabilityServer(OWNER_KEY);
      const r = await runScript(
        "deploy",
        src,
        baseEnv(remote, {
          DEPLOY_HEALTH_READY_TIMEOUT_S: "3",
          DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
          DEPLOY_CAPABILITY_URL: cap.url,
          DEPLOY_UNITS_ENABLE_CMD: `touch '${enableCalled}'`,
          DEPLOY_NOTIFY_INSTALL_CMD: `touch '${notifyCalled}'`,
        })
      );

      expect(r.status).not.toBe(0);
      expect(tailnet.hits()).toBe(1);
      expect(existsSync(join(remote, ".deployed-commit"))).toBe(false);
      expect(existsSync(enableCalled)).toBe(false);
      expect(existsSync(notifyCalled)).toBe(false);
    });
  });

  it("leaves the marker absent when the authenticated capability probe is rejected (wrong key)", async () => {
    const src = initSourceRepo();
    const remote = tmpDir("dg-remote-");
    const local = await startOkServer();
    const tailnet = await startOkServer();
    const cap = await startCapabilityServer(OWNER_KEY);
    const r = await runScript(
      "deploy",
      src,
      baseEnv(remote, {
        DEPLOY_HEALTH_LOCAL_URL: local.url,
        DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
        DEPLOY_CAPABILITY_URL: cap.url,
        HOMESERVER_OWNER_KEY: "wrong-key",
      })
    );
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/authenticated capability probe returned HTTP 401/);
    expect(existsSync(join(remote, ".deployed-commit"))).toBe(false);
  });

  it("does not arm autonomy or write a marker when capability fails after tailnet readiness", async () => {
    const src = initSourceRepo();
    const remote = tmpDir("dg-remote-");
    const enableCalled = join(remote, "AUTONOMY_ENABLE_CALLED");
    const notifyCalled = join(remote, "AUTONOMY_NOTIFY_CALLED");
    const orderLog = join(remote, "ORDER_LOG");
    const tailnet = await startOkServer(() => appendFileSync(orderLog, "tailnet\n"));
    const cap = await startCapabilityServer(OWNER_KEY);
    const curlStub = installHealthCurlStub(remote, "refused-once");
    const r = await runScript(
      "deploy",
      src,
      baseEnv(remote, {
        DEPLOY_HEALTH_READY_TIMEOUT_S: "3",
        DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
        DEPLOY_CAPABILITY_URL: cap.url,
        DEPLOY_TEST_HEALTH_URL: tailnet.url,
        DEPLOY_TEST_HEALTH_ATTEMPTS_FILE: curlStub.attemptsFile,
        DEPLOY_TEST_REAL_CURL: curlStub.realCurl,
        HOMESERVER_OWNER_KEY: "wrong-key",
        DEPLOY_UNITS_ENABLE_CMD: `touch '${enableCalled}'`,
        DEPLOY_NOTIFY_INSTALL_CMD: `touch '${notifyCalled}'`,
        PATH: `${curlStub.fakeBin}:${process.env.PATH ?? ""}`,
      })
    );

    expect(r.status).not.toBe(0);
    expect(readFileSync(curlStub.attemptsFile, "utf8").trim()).toBe("2");
    expect(readFileSync(orderLog, "utf8").trim().split("\n")).toEqual(["tailnet"]);
    expect(existsSync(join(remote, ".deployed-commit"))).toBe(false);
    expect(existsSync(enableCalled)).toBe(false);
    expect(existsSync(notifyCalled)).toBe(false);
  });

  it("leaves the marker absent when public HTTPS edge verification fails", async () => {
    const src = initSourceRepo();
    const remote = tmpDir("dg-remote-");
    const tailnet = await startOkServer();
    const cap = await startCapabilityServer(OWNER_KEY);
    const r = await runScript(
      "deploy",
      src,
      baseEnv(remote, {
        DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
        DEPLOY_CAPABILITY_URL: cap.url,
        DEPLOY_PUBLIC_EDGE_VERIFY_CMD: "false",
      })
    );
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/public HTTPS edge verification failed/);
    expect(existsSync(join(remote, ".deployed-commit"))).toBe(false);
  });

  it("writes the exact 40-char marker only after every probe passes, and never logs the bearer key", async () => {
    const src = initSourceRepo();
    const remote = tmpDir("dg-remote-");
    const local = await startOkServer();
    const tailnet = await startOkServer();
    const cap = await startCapabilityServer(OWNER_KEY);
    const r = await runScript(
      "deploy",
      src,
      baseEnv(remote, {
        DEPLOY_HEALTH_LOCAL_URL: local.url,
        DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
        DEPLOY_CAPABILITY_URL: cap.url,
      })
    );
    expect(r.status).toBe(0);
    const sha = headSha(src);
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    const marker = readFileSync(join(remote, ".deployed-commit"), "utf8").trim();
    expect(marker).toBe(sha);

    // INFER-718: the printed command must be one the record tool accepts as it stands.
    const next = /^  node (research\/\S+) (record --commit \S+ --published-at \S+ --release-id gw-\d{8}-\d{6}-[0-9a-f]{8})$/m.exec(r.stdout);
    const registry = join(tmpDir("dg-registry-"), "gateway-releases.json");
    writeFileSync(registry, readFileSync(join(import.meta.dirname, "../research/code-health-402/gateway-releases.json")));
    execFileSync("node", [join(import.meta.dirname, "..", next![1]!), ...next![2]!.split(" "), "--registry", registry]);
    const recorded = JSON.parse(readFileSync(registry, "utf8")).releases.at(-1);
    expect(recorded.commit).toBe(sha);
    expect(Math.abs(Date.now() - Date.parse(recorded.published_at))).toBeLessThan(120_000);
    expect(r.stdout + r.stderr).not.toContain(OWNER_KEY);
  });

  it("restarts on the first deploy but skips the restart on an immediately repeated, unchanged deploy", async () => {
    const src = initSourceRepo();
    const remote = tmpDir("dg-remote-");
    const local = await startOkServer();
    const tailnet = await startOkServer();
    const cap = await startCapabilityServer(OWNER_KEY);
    const env = baseEnv(remote, {
      DEPLOY_HEALTH_LOCAL_URL: local.url,
      DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
      DEPLOY_CAPABILITY_URL: cap.url,
    });

    const r1 = await runScript("deploy", src, env);
    expect(r1.status).toBe(0);
    expect(r1.stdout).toMatch(/Restarting home-gateway\.service \(payload changed\)/);

    const r2 = await runScript("deploy", src, env);
    expect(r2.status).toBe(0);
    expect(r2.stdout).toMatch(/Skipping restart -- rsync reported no changes/);
  });

  it("restarts after a content change even when rsync emits a large itemized receipt", async () => {
    const src = initSourceRepo();
    const committedReadme = readFileSync(join(src, "README.md"), "utf8");
    const remote = tmpDir("dg-remote-");
    writeFileSync(join(remote, "README.md"), "stale live bytes\n");

    const fakeBin = tmpDir("dg-large-rsync-bin-");
    const fakeRsync = join(fakeBin, "rsync");
    const realRsync = execFileSync("sh", ["-c", "command -v rsync"], {
      encoding: "utf8",
    }).trim();
    writeFileSync(
      fakeRsync,
      "#!/bin/sh\n" +
        "set -eu\n" +
        "append_receipt=1\n" +
        "for arg in \"$@\"; do\n" +
        "  if [ \"$arg\" = \"--server\" ]; then append_receipt=0; fi\n" +
        "done\n" +
        "\"$REAL_RSYNC\" \"$@\"\n" +
        "status=$?\n" +
        // Keep this receipt sanitized and below exec-style output limits while making it much
        // larger than a pipe buffer. The first itemized line lets grep exit early, reproducing
        // the pipefail/SIGPIPE failure in the deploy script's payload_changed check.
        "if [ \"$append_receipt\" -eq 1 ]; then\n" +
        "  awk 'BEGIN { for (i = 0; i < 50000; i++) print \">f+++++++++ synthetic-item\" }'\n" +
        "fi\n" +
        "exit \"$status\"\n"
    );
    chmodSync(fakeRsync, 0o755);

    const restartSentinel = join(remote, "RESTARTED_SENTINEL");
    const local = await startOkServer();
    const tailnet = await startOkServer();
    const cap = await startCapabilityServer(OWNER_KEY);
    const r = await runScript(
      "deploy",
      src,
      baseEnv(remote, {
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        REAL_RSYNC: realRsync,
        DEPLOY_RESTART_CMD: `touch '${restartSentinel}'`,
        DEPLOY_HEALTH_LOCAL_URL: local.url,
        DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
        DEPLOY_CAPABILITY_URL: cap.url,
      })
    );

    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(readFileSync(join(remote, "README.md"), "utf8")).toBe(committedReadme);
    expect(existsSync(restartSentinel)).toBe(true);
    expect(readFileSync(join(remote, ".deployed-commit"), "utf8").trim()).toBe(headSha(src));
  });

  it("dry-run prints a plan and never mutates anything, even against a matching remote", async () => {
    const src = initSourceRepo();
    const remote = tmpDir("dg-remote-");
    const r = await runScript("dry-run", src, baseEnv(remote));
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/PLAN: would deploy commit [0-9a-f]{40}/);
    expect(r.stdout).toMatch(/PLAN: remote WorkingDirectory verified/);
    expect(r.stdout).toMatch(/PLAN: LAST, only after every check above passes: render\/install deploy\/autonomy-notify\.sh/);
    // gi#49: the autonomy-tick systemd unit render/enable step must appear in the plan too.
    expect(r.stdout).toMatch(/PLAN: LAST, only after every check above passes: render gille-autonomy-tick\.service/);
    expect(existsSync(join(remote, ".deployed-commit"))).toBe(false);
  });

  it("dry-run refuses on a path mismatch instead of silently planning against the wrong target", async () => {
    const src = initSourceRepo();
    const remote = tmpDir("dg-remote-");
    const r = await runScript("dry-run", src, baseEnv(remote, { DEPLOY_WORKDIR_PROBE_CMD: "echo /wrong" }));
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).toMatch(/WorkingDirectory check FAILED|does not match the configured/);
  });

  it("verify reports the marker commit and confirms a spot-checked file's content", async () => {
    const src = initSourceRepo();
    mkdirSync(join(src, "src", "homeserver"), { recursive: true });
    writeFileSync(join(src, "src", "homeserver", "gateway.ts"), "export const marker = 1;\n");
    execFileSync("git", ["add", "-A"], { cwd: src });
    execFileSync("git", ["commit", "-q", "-m", "add gateway.ts"], { cwd: src });
    const sha = headSha(src);

    const remote = tmpDir("dg-remote-");
    mkdirSync(join(remote, "src", "homeserver"), { recursive: true });
    writeFileSync(join(remote, "src", "homeserver", "gateway.ts"), "export const marker = 1;\n");
    // learning-task-contract.ts (also in the default spot-check set) is deliberately omitted on
    // the remote here, to prove verify degrades to a WARN for a missing file instead of crashing.
    writeFileSync(join(remote, ".deployed-commit"), `${sha}\n`);

    const r = await runScript("verify", src, baseEnv(remote));
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`Marker commit: ${sha}`);
    expect(r.stdout).toMatch(/OK: src\/homeserver\/gateway\.ts content matches marker commit/);
  });

  it("verify flags a content mismatch instead of trusting a stale marker", async () => {
    const src = initSourceRepo();
    mkdirSync(join(src, "src", "homeserver"), { recursive: true });
    writeFileSync(join(src, "src", "homeserver", "gateway.ts"), "export const marker = 1;\n");
    execFileSync("git", ["add", "-A"], { cwd: src });
    execFileSync("git", ["commit", "-q", "-m", "add gateway.ts"], { cwd: src });
    const sha = headSha(src);

    const remote = tmpDir("dg-remote-");
    mkdirSync(join(remote, "src", "homeserver"), { recursive: true });
    writeFileSync(join(remote, "src", "homeserver", "gateway.ts"), "export const marker = 2; // hand-edited\n");
    writeFileSync(join(remote, ".deployed-commit"), `${sha}\n`);

    const r = await runScript("verify", src, baseEnv(remote));
    expect(r.status).not.toBe(0);
    expect(r.stdout).toMatch(/MISMATCH: src\/homeserver\/gateway\.ts differs from marker commit/);
  });

  it("verify WARNs on a spot-check file genuinely missing on the remote instead of aborting the whole run", async () => {
    // Regression test: an earlier version piped the remote hash lookup through `set -e` +
    // `pipefail` without a trailing `|| true`, so a truly-missing remote file (both shasum and
    // sha256sum failing) killed the entire `verify` process instead of reaching the intended
    // per-file WARN branch. Caught by hand-verifying an M5 (qwen3-30b-instruct) review of this
    // script's failure paths, which raised a different, false-positive claim about the deploy
    // path but prompted the empirical check that found this real bug in the verify path instead.
    const src = initSourceRepo();
    mkdirSync(join(src, "src", "homeserver"), { recursive: true });
    writeFileSync(join(src, "src", "homeserver", "gateway.ts"), "export const marker = 1;\n");
    execFileSync("git", ["add", "-A"], { cwd: src });
    execFileSync("git", ["commit", "-q", "-m", "add gateway.ts"], { cwd: src });
    const sha = headSha(src);

    const remote = tmpDir("dg-remote-"); // gateway.ts intentionally never created here
    writeFileSync(join(remote, ".deployed-commit"), `${sha}\n`);

    const r = await runScript("verify", src, baseEnv(remote));
    expect(r.status).not.toBe(0);
    // Must reach the graceful WARN branch and finish normally, not die with a bash/pipefail error.
    expect(r.stdout).toMatch(/WARN: could not hash remote src\/homeserver\/gateway\.ts/);
    expect(r.stdout).toContain(`Marker commit: ${sha}`);
    expect(r.stderr).not.toMatch(/set -e|pipefail|unbound variable/i);
  });

  it("verify reports no marker as a failure without mutating anything", async () => {
    const src = initSourceRepo();
    const remote = tmpDir("dg-remote-");
    const r = await runScript("verify", src, baseEnv(remote));
    expect(r.status).not.toBe(0);
    expect(r.stdout).toMatch(/no \.deployed-commit marker present/);
  });

  it("verify fails when the effective evaluator identity cannot append the registry", async () => {
    const src = initSourceRepo();
    const remote = tmpDir("dg-remote-");
    writeFileSync(join(remote, ".deployed-commit"), `${headSha(src)}\n`);
    const r = await runScript("verify", src, baseEnv(remote, {
      DEPLOY_MODEL_REGISTRY_VERIFY_CMD: "false",
    }));
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/registry is not appendable by the effective evaluator identity/i);
  });

  it("deploy fails before restart when exact registry preparation fails", async () => {
    const src = initSourceRepo();
    const remote = tmpDir("dg-remote-");
    const restarted = join(remote, "RESTARTED");
    const r = await runScript("deploy", src, baseEnv(remote, {
      DEPLOY_MODEL_REGISTRY_PREPARE_CMD: "false",
      DEPLOY_RESTART_CMD: `touch '${restarted}'`,
    }));
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/could not prepare the manual-evaluation registry/i);
    expect(existsSync(restarted)).toBe(false);
    expect(existsSync(join(remote, ".deployed-commit"))).toBe(false);
  });

  describe("routing-table copy-if-absent seeding (issue #44)", () => {
    it("excludes SQLite -wal and -shm sidecars so live route state is never rsynced", () => {
      const script = readFileSync(SCRIPT, "utf8");
      expect(script).toContain("--exclude '*.db-wal'");
      expect(script).toContain("--exclude '*.db-shm'");
      expect(script).toContain("--exclude '*.sqlite-wal'");
      expect(script).toContain("--exclude '*.sqlite-shm'");
    });

    it("an already-adopted routing table SURVIVES a deploy (adopt -> deploy -> still adopted)", async () => {
      const src = initSourceRepo();
      writeCommittedRoutingTable(src, '{"routing":{},"escalateToFrontier":[],"_fixture":"committed-v2"}\n');
      const remote = tmpDir("dg-remote-");
      // Simulate the #7 routing-lifecycle CLI's `adopt` having already written a human-approved
      // table directly onto the box, out of band from any deploy.
      mkdirSync(join(remote, "docs"), { recursive: true });
      const adoptedContent = '{"routing":{"code-implement":{"model":"mellum"}},"escalateToFrontier":[],"_fixture":"ADOPTED-BY-OPERATOR"}\n';
      writeFileSync(join(remote, "docs", "m5-routing.json"), adoptedContent);

      const local = await startOkServer();
      const tailnet = await startOkServer();
      const cap = await startCapabilityServer(OWNER_KEY);
      const r = await runScript(
        "deploy",
        src,
        baseEnv(remote, {
          DEPLOY_HEALTH_LOCAL_URL: local.url,
          DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
          DEPLOY_CAPABILITY_URL: cap.url,
        })
      );
      expect(r.status).toBe(0);
      // The whole point of #44: the deploy must NOT revert the box to the committed table.
      expect(readFileSync(join(remote, "docs", "m5-routing.json"), "utf8")).toBe(adoptedContent);
      expect(r.stdout).toMatch(/OK: docs\/m5-routing\.json already present on the remote -- left untouched/);
    });

    it("a fresh box with no routing table gets seeded with the committed copy", async () => {
      const src = initSourceRepo();
      const committedContent = '{"routing":{},"escalateToFrontier":[],"_fixture":"committed-v1"}\n';
      writeCommittedRoutingTable(src, committedContent);
      const remote = tmpDir("dg-remote-"); // no docs/m5-routing.json here at all

      const local = await startOkServer();
      const tailnet = await startOkServer();
      const cap = await startCapabilityServer(OWNER_KEY);
      const r = await runScript(
        "deploy",
        src,
        baseEnv(remote, {
          DEPLOY_HEALTH_LOCAL_URL: local.url,
          DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
          DEPLOY_CAPABILITY_URL: cap.url,
        })
      );
      expect(r.status).toBe(0);
      expect(readFileSync(join(remote, "docs", "m5-routing.json"), "utf8")).toBe(committedContent);
      expect(r.stdout).toMatch(/SEEDED: docs\/m5-routing\.json was absent on the remote/);
    });

    it("the main rsync excludes docs/m5-routing.json (never deletes or reverts it via --delete either)", async () => {
      const src = initSourceRepo();
      writeCommittedRoutingTable(src, '{"routing":{},"escalateToFrontier":[],"_fixture":"committed"}\n');
      const remote = tmpDir("dg-remote-");
      mkdirSync(join(remote, "docs"), { recursive: true });
      const adoptedContent = '{"routing":{},"escalateToFrontier":[],"_fixture":"ADOPTED"}\n';
      writeFileSync(join(remote, "docs", "m5-routing.json"), adoptedContent);
      // An unrelated stale file that SHOULD be removed by --delete, to prove the exclude is
      // scoped to the one path and doesn't accidentally disable --delete generally.
      writeFileSync(join(remote, "docs", "stale-unrelated-file.md"), "should be deleted\n");

      const local = await startOkServer();
      const tailnet = await startOkServer();
      const cap = await startCapabilityServer(OWNER_KEY);
      const r = await runScript(
        "deploy",
        src,
        baseEnv(remote, {
          DEPLOY_HEALTH_LOCAL_URL: local.url,
          DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
          DEPLOY_CAPABILITY_URL: cap.url,
        })
      );
      expect(r.status).toBe(0);
      expect(readFileSync(join(remote, "docs", "m5-routing.json"), "utf8")).toBe(adoptedContent);
      expect(existsSync(join(remote, "docs", "stale-unrelated-file.md"))).toBe(false);
    });
  });

  describe("mutable agent-cache residues (issue #65)", () => {
    it("preserves the approved disposable Aider tag cache without treating it as reviewed payload", async () => {
      const src = initSourceRepo();
      const remote = tmpDir("dg-remote-");
      const cacheDir = join(remote, ".aider.tags.cache.v4");
      mkdirSync(cacheDir, { recursive: true });
      const cacheMarker = join(cacheDir, "agent-generated-index");
      writeFileSync(cacheMarker, "");

      const tailnet = await startOkServer();
      const cap = await startCapabilityServer(OWNER_KEY);
      const r = await runScript(
        "deploy",
        src,
        baseEnv(remote, {
          DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
          DEPLOY_CAPABILITY_URL: cap.url,
        })
      );

      expect(r.status).toBe(0);
      expect(statSync(cacheMarker).isFile()).toBe(true);
    });

    it("fails closed and leaves no marker when an unexpected residue cannot be deleted", async () => {
      const src = initSourceRepo();
      const remote = tmpDir("dg-remote-");
      const fakeBin = tmpDir("dg-bin-");
      const fakeRsync = join(fakeBin, "rsync");
      // GNU rsync may temporarily make an owned read-only directory writable during deletion,
      // so chmod-based fault injection is not portable. This PATH-local stub reproduces rsync's
      // standard undeletable-residue failure (exit 23) without sudo, chattr, or platform features.
      writeFileSync(
        fakeRsync,
        "#!/bin/sh\n" +
          "printf '%s\\n' 'rsync: [generator] delete_file: unlink(.unexpected-agent-residue): Permission denied (13)' >&2\n" +
          "exit 23\n"
      );
      chmodSync(fakeRsync, 0o755);

      const r = await runScript(
        "deploy",
        src,
        baseEnv(remote, {
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        })
      );

      expect(r.status).not.toBe(0);
      expect(r.stdout + r.stderr).toMatch(/unexpected-agent-residue/);
      expect(r.stdout + r.stderr).toMatch(/could not reconcile the live tree with the reviewed payload/);
      expect(existsSync(join(remote, ".deployed-commit"))).toBe(false);
    });
  });

  describe("ExecStart interpreter preflight before restart (issue #30)", () => {
    it("refuses to restart (and never invokes the restart command) when the ExecStart interpreter is missing", async () => {
      const src = initSourceRepo();
      const remote = tmpDir("dg-remote-");
      const missingTsxPath = join(remote, "node_modules", ".bin", "tsx"); // deliberately never created
      const sentinel = join(remote, "RESTARTED_SENTINEL");

      const local = await startOkServer();
      const tailnet = await startOkServer();
      const cap = await startCapabilityServer(OWNER_KEY);
      const r = await runScript(
        "deploy",
        src,
        baseEnv(remote, {
          DEPLOY_HEALTH_LOCAL_URL: local.url,
          DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
          DEPLOY_CAPABILITY_URL: cap.url,
          DEPLOY_EXECSTART_PROBE_CMD: `echo '{ path=${missingTsxPath} ; argv[]=${missingTsxPath} src/homeserver/cli.ts serve ; }'`,
          DEPLOY_INTERPRETER_CHECK_CMD: "", // empty falls back to the script's real default: test -x "$exec_path"
          DEPLOY_RESTART_CMD: `touch '${sentinel}'`,
        })
      );
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/ExecStart interpreter .* is missing or not executable after/);
      expect(r.stderr).toMatch(/issue #30/);
      expect(existsSync(sentinel)).toBe(false); // restart must never have been attempted
      expect(existsSync(join(remote, ".deployed-commit"))).toBe(false);
    });

    it("proceeds with the restart when the ExecStart interpreter is present and executable", async () => {
      const src = initSourceRepo();
      const remote = tmpDir("dg-remote-");
      const tsxPath = join(remote, "node_modules", ".bin", "tsx");
      mkdirSync(join(remote, "node_modules", ".bin"), { recursive: true });
      writeFileSync(tsxPath, "#!/bin/sh\n");
      execFileSync("chmod", ["+x", tsxPath]);
      const sentinel = join(remote, "RESTARTED_SENTINEL");

      const local = await startOkServer();
      const tailnet = await startOkServer();
      const cap = await startCapabilityServer(OWNER_KEY);
      const r = await runScript(
        "deploy",
        src,
        baseEnv(remote, {
          DEPLOY_HEALTH_LOCAL_URL: local.url,
          DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
          DEPLOY_CAPABILITY_URL: cap.url,
          DEPLOY_EXECSTART_PROBE_CMD: `echo '{ path=${tsxPath} ; argv[]=${tsxPath} src/homeserver/cli.ts serve ; }'`,
          DEPLOY_INTERPRETER_CHECK_CMD: "", // real default: test -x "$exec_path"
          DEPLOY_RESTART_CMD: `touch '${sentinel}'`,
        })
      );
      expect(r.status).toBe(0);
      expect(r.stdout).toMatch(/OK: ExecStart interpreter present and executable/);
      expect(existsSync(sentinel)).toBe(true);
      expect(readFileSync(join(remote, ".deployed-commit"), "utf8").trim()).toBe(headSha(src));
    });
  });

  describe("local health probe default (issue #30)", () => {
    it("does not require DEPLOY_HEALTH_LOCAL_URL by default -- an unset local probe is skipped, not deploy-blocking", async () => {
      const src = initSourceRepo();
      const remote = tmpDir("dg-remote-");
      const tailnet = await startOkServer();
      const cap = await startCapabilityServer(OWNER_KEY);
      const r = await runScript(
        "deploy",
        src,
        baseEnv(remote, {
          // DEPLOY_HEALTH_LOCAL_URL intentionally omitted -- must default to unset/best-effort.
          DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
          DEPLOY_CAPABILITY_URL: cap.url,
        })
      );
      expect(r.status).toBe(0);
      expect(r.stdout).toMatch(/SKIP: local health probe not configured/);
      expect(readFileSync(join(remote, ".deployed-commit"), "utf8").trim()).toBe(headSha(src));
    });

    it.each([
      [
        "tailnet health URL",
        { DEPLOY_HEALTH_TAILNET_URL: "" },
        /DEPLOY_HEALTH_TAILNET_URL is not set/,
      ],
      [
        "capability URL",
        { DEPLOY_CAPABILITY_URL: "" },
        /DEPLOY_CAPABILITY_URL is not set/,
      ],
      [
        "capability credential",
        { DEPLOY_CAPABILITY_KEY_ENV: "DEPLOY_TEST_MISSING_OWNER_KEY", DEPLOY_TEST_MISSING_OWNER_KEY: "" },
        /\$DEPLOY_TEST_MISSING_OWNER_KEY is not set/,
      ],
      [
        "invalid capability credential selector",
        { DEPLOY_CAPABILITY_KEY_ENV: "DEPLOY-TEST-MISSING-OWNER-KEY" },
        /DEPLOY_CAPABILITY_KEY_ENV is not a valid environment-variable name/,
      ],
      [
        "public HTTP origin",
        { DEPLOY_PUBLIC_EDGE_VERIFY_CMD: "", DEPLOY_PUBLIC_HTTP_URL: "", DEPLOY_PUBLIC_HTTPS_URL: "https://example.test" },
        /DEPLOY_PUBLIC_HTTP_URL and DEPLOY_PUBLIC_HTTPS_URL must both be set/,
      ],
      [
        "public HTTPS origin",
        { DEPLOY_PUBLIC_EDGE_VERIFY_CMD: "", DEPLOY_PUBLIC_HTTP_URL: "http://example.test", DEPLOY_PUBLIC_HTTPS_URL: "" },
        /DEPLOY_PUBLIC_HTTP_URL and DEPLOY_PUBLIC_HTTPS_URL must both be set/,
      ],
    ])(
      "rejects missing %s before payload materialization or any remote mutation",
      async (_label, missingConfig, expectedError) => {
        const src = initSourceRepo();
        const remote = tmpDir("dg-remote-");
        const remoteAccessed = join(remote, "REMOTE_ACCESSED");
        const rsyncCalled = join(remote, "RSYNC_CALLED");
        const installCalled = join(remote, "INSTALL_CALLED");
        const restartCalled = join(remote, "RESTART_CALLED");
        const liveContent = join(remote, "live-content.txt");
        const fakeBin = tmpDir("dg-bin-");
        writeFileSync(join(remote, ".deployed-commit"), "prior-marker\n");
        writeFileSync(liveContent, "prior-content\n");
        const fakeRsync = join(fakeBin, "rsync");
        writeFileSync(fakeRsync, `#!/bin/sh\ntouch '${rsyncCalled}'\nexit 1\n`);
        chmodSync(fakeRsync, 0o755);

        const r = await runScript(
          "deploy",
          src,
          baseEnv(remote, {
            ...missingConfig,
            DEPLOY_WORKDIR_PROBE_CMD: `touch '${remoteAccessed}'; echo '${remote}'`,
            DEPLOY_INSTALL_CMD: `touch '${installCalled}'`,
            DEPLOY_RESTART_CMD: `touch '${restartCalled}'`,
            PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
          })
        );

        expect(r.status).not.toBe(0);
        expect(r.stderr).toMatch(expectedError);
        expect(existsSync(remoteAccessed)).toBe(false);
        expect(existsSync(rsyncCalled)).toBe(false);
        expect(existsSync(installCalled)).toBe(false);
        expect(existsSync(restartCalled)).toBe(false);
        expect(readFileSync(join(remote, ".deployed-commit"), "utf8")).toBe("prior-marker\n");
        expect(readFileSync(liveContent, "utf8")).toBe("prior-content\n");
      }
    );
  });

  describe("tailnet readiness budget validation", () => {
    it("declares a 30-second default readiness budget", () => {
      expect(readFileSync(SCRIPT, "utf8")).toMatch(
        /DEPLOY_HEALTH_READY_TIMEOUT_S="\$\{DEPLOY_HEALTH_READY_TIMEOUT_S-30\}"/
      );
    });

    it("accepts the 60-second upper bound without waiting for it", async () => {
      const src = initSourceRepo();
      const remote = tmpDir("dg-remote-");
      const tailnet = await startHealthStatusServer(200);
      const cap = await startCapabilityServer(OWNER_KEY);
      const r = await runScript(
        "deploy",
        src,
        baseEnv(remote, {
          DEPLOY_HEALTH_READY_TIMEOUT_S: "60",
          DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
          DEPLOY_CAPABILITY_URL: cap.url,
        })
      );

      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(tailnet.hits()).toBe(1);
      expect(readFileSync(join(remote, ".deployed-commit"), "utf8").trim()).toBe(headSha(src));
    });

    it.each(["", "0", "-1", "61", "1.5", "text"])(
      "rejects invalid DEPLOY_HEALTH_READY_TIMEOUT_S=%j before payload or remote mutation",
      async (budget) => {
        const src = initSourceRepo();
        const remote = tmpDir("dg-remote-");
        const remoteAccessed = join(remote, "REMOTE_ACCESSED");
        const rsyncCalled = join(remote, "RSYNC_CALLED");
        const installCalled = join(remote, "INSTALL_CALLED");
        const restartCalled = join(remote, "RESTART_CALLED");
        const autonomyCalled = join(remote, "AUTONOMY_CALLED");
        const fakeBin = tmpDir("dg-budget-bin-");
        writeFileSync(join(remote, ".deployed-commit"), "prior-marker\n");
        const fakeRsync = join(fakeBin, "rsync");
        writeFileSync(fakeRsync, `#!/bin/sh\ntouch '${rsyncCalled}'\nexit 1\n`);
        chmodSync(fakeRsync, 0o755);

        const r = await runScript(
          "deploy",
          src,
          baseEnv(remote, {
            DEPLOY_HEALTH_READY_TIMEOUT_S: budget,
            DEPLOY_WORKDIR_PROBE_CMD: `touch '${remoteAccessed}'; echo '${remote}'`,
            DEPLOY_INSTALL_CMD: `touch '${installCalled}'`,
            DEPLOY_RESTART_CMD: `touch '${restartCalled}'`,
            DEPLOY_NOTIFY_INSTALL_CMD: `touch '${autonomyCalled}'`,
            DEPLOY_UNITS_ENABLE_CMD: `touch '${autonomyCalled}'`,
            PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
          })
        );

        expect(r.status).not.toBe(0);
        expect(`${r.stdout}\n${r.stderr}`).toMatch(/DEPLOY_HEALTH_READY_TIMEOUT_S/);
        expect(existsSync(remoteAccessed)).toBe(false);
        expect(existsSync(rsyncCalled)).toBe(false);
        expect(existsSync(installCalled)).toBe(false);
        expect(existsSync(restartCalled)).toBe(false);
        expect(existsSync(autonomyCalled)).toBe(false);
        expect(readFileSync(join(remote, ".deployed-commit"), "utf8")).toBe("prior-marker\n");
      }
    );
  });

  describe("gi#49 autonomy-tick systemd unit render/interpreter-check/lingering-check/enable", () => {
    it("uses the durable isolation marker for an active isolated timer and never recreates owner units", async () => {
      const src = initSourceRepo();
      const remote = tmpDir("dg-remote-");
      const fakeHome = tmpDir("dg-home-");
      const orderLog = join(remote, "ORDER_LOG");
      const local = await startOkServer();
      const tailnet = await startOkServer(() => appendFileSync(orderLog, "tailnet\n"));
      const cap = await startCapabilityServer(OWNER_KEY, () => appendFileSync(orderLog, "cap\n"));
      const r = await runScript("deploy", src, baseEnv(remote, {
        HOME: fakeHome,
        DEPLOY_HEALTH_LOCAL_URL: local.url,
        DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
        DEPLOY_CAPABILITY_URL: cap.url,
        DEPLOY_PUBLIC_EDGE_VERIFY_CMD: `echo edge >> '${orderLog}'`,
        DEPLOY_ISOLATED_TICK_MARKER_CMD: "true",
        DEPLOY_ISOLATED_TICK_VERIFY_CMD: "true",
        DEPLOY_ISOLATED_TICK_REFRESH_CMD: "true",
        DEPLOY_ISOLATED_TOOLCHAIN_REFRESH_CMD: `echo toolchain >> '${orderLog}'`,
      }));
      expect(r.status).toBe(0);
      expect(existsSync(join(fakeHome, "bin", "autonomy-notify.sh"))).toBe(false);
      expect(existsSync(join(fakeHome, ".config", "systemd", "user", "gille-autonomy-tick.timer"))).toBe(false);
      expect(r.stdout).toMatch(/isolated system-scope/);
      expect(r.stdout).toMatch(/isolated code_loop toolchain aligned with deployed lockfile/);
      expect(readFileSync(orderLog, "utf8").trim().split("\n")).toEqual([
        "tailnet",
        "cap",
        "edge",
        "toolchain",
      ]);
      expect(existsSync(join(remote, ".deployed-commit"))).toBe(true);
    });

    it("fails closed when isolated code_loop toolchain refresh fails (INFER-587)", async () => {
      const src = initSourceRepo();
      const remote = tmpDir("dg-remote-");
      const fakeHome = tmpDir("dg-home-");
      const local = await startOkServer();
      const tailnet = await startOkServer();
      const cap = await startCapabilityServer(OWNER_KEY);
      const r = await runScript("deploy", src, baseEnv(remote, {
        HOME: fakeHome,
        DEPLOY_HEALTH_LOCAL_URL: local.url,
        DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
        DEPLOY_CAPABILITY_URL: cap.url,
        DEPLOY_ISOLATED_TICK_MARKER_CMD: "true",
        DEPLOY_ISOLATED_TICK_VERIFY_CMD: "true",
        DEPLOY_ISOLATED_TICK_REFRESH_CMD: "true",
        DEPLOY_ISOLATED_TOOLCHAIN_REFRESH_CMD: "false",
      }));
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/isolated code_loop toolchain refresh failed/i);
      expect(existsSync(join(remote, ".deployed-commit"))).toBe(false);
    });

    it("skips isolated code_loop toolchain refresh in legacy mode (INFER-587)", async () => {
      const src = initSourceRepo();
      writeAutonomyNotifyTemplate(src);
      const remote = tmpDir("dg-remote-");
      const fakeHome = tmpDir("dg-home-");
      const toolchainCalled = join(remote, "TOOLCHAIN_CALLED");
      const local = await startOkServer();
      const tailnet = await startOkServer();
      const cap = await startCapabilityServer(OWNER_KEY);
      const r = await runScript("deploy", src, baseEnv(remote, {
        HOME: fakeHome,
        DEPLOY_HEALTH_LOCAL_URL: local.url,
        DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
        DEPLOY_CAPABILITY_URL: cap.url,
        DEPLOY_ISOLATED_TICK_MARKER_CMD: "false",
        DEPLOY_ISOLATED_TOOLCHAIN_REFRESH_CMD: `touch '${toolchainCalled}'`,
        DEPLOY_NOTIFY_INSTALL_CMD: "",
      }));
      expect(r.status).toBe(0);
      expect(existsSync(toolchainCalled)).toBe(false);
    });

    it("mentions isolated code_loop toolchain refresh in dry-run plan (INFER-587)", async () => {
      const src = initSourceRepo();
      const remote = tmpDir("dg-remote-");
      const r = await runScript("dry-run", src, baseEnv(remote, {
        DEPLOY_DRY_RUN_OFFLINE: "1",
      }));
      expect(r.status).toBe(0);
      expect(r.stdout).toMatch(/code_loop toolchain mirror/i);
    });

    it("reports skipped (not aligned) when refresh returns NO-OP and exercises the default command (INFER-587)", async () => {
      const src = initSourceRepo();
      const remote = tmpDir("dg-remote-");
      const fakeHome = tmpDir("dg-home-");
      const fakeBin = tmpDir("dg-sudo-bin-");
      const sudoLog = join(remote, "SUDO_LOG");
      writeFileSync(join(fakeBin, "sudo"), `#!/bin/sh\necho "$*" >> '${sudoLog}'\necho "NO-OP: code_loop is disabled; toolchain refresh skipped"\n`);
      chmodSync(join(fakeBin, "sudo"), 0o755);
      const local = await startOkServer();
      const tailnet = await startOkServer();
      const cap = await startCapabilityServer(OWNER_KEY);
      const r = await runScript("deploy", src, baseEnv(remote, {
        HOME: fakeHome,
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        DEPLOY_HEALTH_LOCAL_URL: local.url,
        DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
        DEPLOY_CAPABILITY_URL: cap.url,
        DEPLOY_ISOLATED_TICK_MARKER_CMD: "true",
        DEPLOY_ISOLATED_TICK_VERIFY_CMD: "true",
        DEPLOY_ISOLATED_TICK_REFRESH_CMD: "true",
        DEPLOY_ISOLATED_TOOLCHAIN_REFRESH_CMD: "",
      }));
      expect(r.status).toBe(0);
      expect(readFileSync(sudoLog, "utf8").trim()).toBe(
        `${remote}/scripts/service-isolation.sh refresh-codeloop-toolchain --service gateway`,
      );
      expect(r.stdout).toContain("isolated code_loop toolchain refresh skipped (code_loop disabled)");
      expect(r.stdout).not.toContain("aligned with deployed lockfile");
    });

    it("fails closed for a failed or inactive isolated timer instead of falling back to owner units", async () => {
      const src = initSourceRepo();
      const remote = tmpDir("dg-remote-");
      const fakeHome = tmpDir("dg-home-");
      const local = await startOkServer();
      const tailnet = await startOkServer();
      const cap = await startCapabilityServer(OWNER_KEY);
      const r = await runScript("deploy", src, baseEnv(remote, {
        HOME: fakeHome,
        DEPLOY_HEALTH_LOCAL_URL: local.url,
        DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
        DEPLOY_CAPABILITY_URL: cap.url,
        DEPLOY_ISOLATED_TICK_MARKER_CMD: "true",
        DEPLOY_ISOLATED_TICK_VERIFY_CMD: "false",
        DEPLOY_ISOLATED_TICK_REFRESH_CMD: "true",
      }));
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/isolated autonomy artifact.*incomplete or unhealthy/i);
      expect(existsSync(join(fakeHome, "bin", "autonomy-notify.sh"))).toBe(false);
    });

    it("uses legacy owner units only when the durable isolation marker is absent", async () => {
      const src = initSourceRepo();
      writeAutonomyNotifyTemplate(src);
      const remote = tmpDir("dg-remote-");
      const fakeHome = tmpDir("dg-home-");
      const local = await startOkServer();
      const tailnet = await startOkServer();
      const cap = await startCapabilityServer(OWNER_KEY);
      const r = await runScript("deploy", src, baseEnv(remote, {
        HOME: fakeHome,
        DEPLOY_HEALTH_LOCAL_URL: local.url,
        DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
        DEPLOY_CAPABILITY_URL: cap.url,
        DEPLOY_ISOLATED_TICK_MARKER_CMD: "false",
        DEPLOY_NOTIFY_INSTALL_CMD: "",
      }));
      expect(r.status).toBe(0);
      expect(existsSync(join(fakeHome, "bin", "autonomy-notify.sh"))).toBe(true);
    });

    it("renders, installs, and updates the autonomy notification hook at mode 0755 without leaking secrets", async () => {
      const src = initSourceRepo();
      writeAutonomyNotifyTemplate(src);
      const remote = tmpDir("dg-remote-");
      const fakeHome = tmpDir("dg-home-");
      const notifySecret = "ratatoskr-test-secret-never-print";
      const ownerChatId = "123456789";
      writeFileSync(
        join(remote, ".env"),
        `RATATOSKR_SEND_API_KEY=${notifySecret}\nRATATOSKR_OWNER_CHAT_ID=${ownerChatId}\n`
      );
      const local = await startOkServer();
      const tailnet = await startOkServer();
      const cap = await startCapabilityServer(OWNER_KEY);
      const env = baseEnv(remote, {
        HOME: fakeHome,
        DEPLOY_NOTIFY_INSTALL_CMD: "", // exercise the real render + atomic install command
        DEPLOY_HEALTH_LOCAL_URL: local.url,
        DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
        DEPLOY_CAPABILITY_URL: cap.url,
      });

      const first = await runScript("deploy", src, env);
      expect(first.status).toBe(0);
      const installedPath = join(fakeHome, "bin", "autonomy-notify.sh");
      expect(existsSync(installedPath)).toBe(true);
      const installed = readFileSync(installedPath, "utf8");
      expect(installed).toContain(`ENV_FILE="${remote}/.env"`);
      expect(installed).toContain("http://huginmunin:3034/api/send");
      expect(installed).not.toContain("@@REMOTE_DIR@@");
      expect(installed).not.toMatch(/http:\/\/\d{1,3}(?:\.\d{1,3}){3}/);
      expect(statSync(installedPath).mode & 0o777).toBe(0o755);
      expect(first.stdout + first.stderr + installed).not.toContain(notifySecret);
      expect(first.stdout + first.stderr + installed).not.toContain(ownerChatId);

      appendFileSync(join(src, "deploy", "autonomy-notify.sh"), "# managed-update-sentinel\n");
      execFileSync("git", ["add", "deploy/autonomy-notify.sh"], { cwd: src });
      execFileSync("git", ["commit", "-q", "-m", "update fixture autonomy notify template"], { cwd: src });

      const second = await runScript("deploy", src, env);
      expect(second.status).toBe(0);
      expect(readFileSync(installedPath, "utf8")).toContain("# managed-update-sentinel");
      expect(statSync(installedPath).mode & 0o777).toBe(0o755);
      expect(second.stdout + second.stderr).not.toContain(notifySecret);
      expect(second.stdout + second.stderr).not.toContain(ownerChatId);
    });

    it("fails closed without a deployment marker when the notification hook cannot be installed", async () => {
      const src = initSourceRepo();
      const remote = tmpDir("dg-remote-");
      const local = await startOkServer();
      const tailnet = await startOkServer();
      const cap = await startCapabilityServer(OWNER_KEY);
      const r = await runScript(
        "deploy",
        src,
        baseEnv(remote, {
          DEPLOY_NOTIFY_INSTALL_CMD: "false",
          DEPLOY_HEALTH_LOCAL_URL: local.url,
          DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
          DEPLOY_CAPABILITY_URL: cap.url,
        })
      );
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/failed to render\/install autonomy notification hook \(gi#58\)/);
      expect(existsSync(join(remote, ".deployed-commit"))).toBe(false);
    });

    it("renders the installed unit with the actual remote dir + absolute tsx path -- no placeholder, no npx/env", async () => {
      const src = initSourceRepo();
      writeAutonomyTickUnitTemplate(src); // real templates, so the REAL render command has something to substitute
      const remote = tmpDir("dg-remote-");
      const fakeHome = tmpDir("dg-home-");
      const local = await startOkServer();
      const tailnet = await startOkServer();
      const cap = await startCapabilityServer(OWNER_KEY);
      const r = await runScript(
        "deploy",
        src,
        baseEnv(remote, {
          HOME: fakeHome, // the render step's `$HOME` must expand to THIS fixture dir, not the real one
          DEPLOY_UNITS_RENDER_CMD: "", // empty falls back to the script's real default (sed render + cp; daemon-reload is a separate, still-stubbed step)
          DEPLOY_HEALTH_LOCAL_URL: local.url,
          DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
          DEPLOY_CAPABILITY_URL: cap.url,
        })
      );
      expect(r.status).toBe(0);
      const renderedPath = join(fakeHome, ".config", "systemd", "user", "gille-autonomy-tick.service");
      expect(existsSync(renderedPath)).toBe(true);
      const rendered = readFileSync(renderedPath, "utf8");
      expect(rendered).toContain(`WorkingDirectory=${remote}`);
      expect(rendered).toContain(`ExecStart=${remote}/node_modules/.bin/tsx scripts/autonomy-tick-cli.ts`);
      expect(rendered).not.toContain("@@REMOTE_DIR@@"); // placeholder must be fully substituted
      expect(rendered).not.toContain("npx");
      expect(rendered).not.toContain("/usr/bin/env");
      // The .timer has no path to substitute -- copied as-is alongside the rendered .service.
      expect(existsSync(join(fakeHome, ".config", "systemd", "user", "gille-autonomy-tick.timer"))).toBe(true);
      expect(readFileSync(join(remote, ".deployed-commit"), "utf8").trim()).toBe(headSha(src));
    });

    it("fails the deploy (no marker) when the unit render/copy/daemon-reload step fails", async () => {
      const src = initSourceRepo();
      const remote = tmpDir("dg-remote-");
      const local = await startOkServer();
      const tailnet = await startOkServer();
      const cap = await startCapabilityServer(OWNER_KEY);
      const r = await runScript(
        "deploy",
        src,
        baseEnv(remote, {
          DEPLOY_HEALTH_LOCAL_URL: local.url,
          DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
          DEPLOY_CAPABILITY_URL: cap.url,
          DEPLOY_UNITS_RENDER_CMD: "false",
        })
      );
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/failed to render\/install gille-autonomy-tick unit files \(gi#49\)/);
      expect(existsSync(join(remote, ".deployed-commit"))).toBe(false);
    });

    it("fails the deploy (no marker) when user lingering cannot be confirmed, even after attempting enable-linger, and names the remediation command", async () => {
      const src = initSourceRepo();
      const remote = tmpDir("dg-remote-");
      const local = await startOkServer();
      const tailnet = await startOkServer();
      const cap = await startCapabilityServer(OWNER_KEY);
      const r = await runScript(
        "deploy",
        src,
        baseEnv(remote, {
          DEPLOY_HEALTH_LOCAL_URL: local.url,
          DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
          DEPLOY_CAPABILITY_URL: cap.url,
          DEPLOY_LINGER_CHECK_CMD: "false", // simulates a persistently-refused enable-linger
        })
      );
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/user lingering is not enabled for this account/);
      expect(r.stderr).toMatch(/loginctl enable-linger/); // exact remediation command must be named
      expect(existsSync(join(remote, ".deployed-commit"))).toBe(false);
    });

    it("fails the deploy (no marker) when enabling gille-autonomy-tick.timer itself fails", async () => {
      const src = initSourceRepo();
      const remote = tmpDir("dg-remote-");
      const local = await startOkServer();
      const tailnet = await startOkServer();
      const cap = await startCapabilityServer(OWNER_KEY);
      const r = await runScript(
        "deploy",
        src,
        baseEnv(remote, {
          DEPLOY_HEALTH_LOCAL_URL: local.url,
          DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
          DEPLOY_CAPABILITY_URL: cap.url,
          DEPLOY_UNITS_ENABLE_CMD: "false",
        })
      );
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/failed to enable gille-autonomy-tick\.timer \(gi#49\)/);
      expect(existsSync(join(remote, ".deployed-commit"))).toBe(false);
    });

    it("arms the timer (enable --now) only after restart + every health/capability probe pass, immediately before the marker write", async () => {
      const src = initSourceRepo();
      const remote = tmpDir("dg-remote-");
      const orderLog = join(remote, "ORDER_LOG");
      const record = (label: string) => appendFileSync(orderLog, `${label}\n`);
      // onHit fires synchronously inside each real HTTP server's request handler, so the log
      // reflects the actual chronological order the deploy script reached each step in --
      // the deploy script itself runs strictly sequentially (each remote/curl call blocks the
      // next line), so this is a reliable ordering signal, not a race.
      const local = await startOkServer(() => record("local-health"));
      const tailnet = await startOkServer(() => record("tailnet-health"));
      const cap = await startCapabilityServer(OWNER_KEY, () => record("capability"));
      const r = await runScript(
        "deploy",
        src,
        baseEnv(remote, {
          DEPLOY_HEALTH_LOCAL_URL: local.url,
          DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
          DEPLOY_CAPABILITY_URL: cap.url,
          DEPLOY_RESTART_CMD: `echo restart >> '${orderLog}'`,
          DEPLOY_UNITS_ENABLE_CMD: `echo enable >> '${orderLog}'`,
        })
      );
      expect(r.status).toBe(0);
      const order = readFileSync(orderLog, "utf8").trim().split("\n");
      expect(order).toEqual(["restart", "local-health", "tailnet-health", "capability", "enable"]);
      expect(readFileSync(join(remote, ".deployed-commit"), "utf8").trim()).toBe(headSha(src));
    });
  });

  describe("active maintenance window gate (INFER-657)", () => {
    function startWindowServer(status: number, body: string, expectedKey: string) {
      return new Promise<{ url: string; close: () => Promise<void> }>((resolvePromise) => {
        const server = createServer((req, res) => {
          if (req.url === "/admin/maintenance/window") {
            if (req.headers.authorization !== `Bearer ${expectedKey}`) {
              res.writeHead(401, { "content-type": "application/json" });
              res.end('{"error":"unauthorized"}');
              return;
            }
            res.writeHead(status, { "content-type": "application/json" });
            res.end(body);
            return;
          }
          res.writeHead(200);
          res.end("ok");
        });
        server.listen(0, "127.0.0.1", () => {
          const { port } = server.address() as AddressInfo;
          const close = () => new Promise<void>((r) => server.close(() => r()));
          cleanupServers.push(close);
          resolvePromise({ url: `http://127.0.0.1:${port}/admin/maintenance/window`, close });
        });
      });
    }

    it("refuses deploy when an active canary/gate-b/roster unit is reported, preserving .deployed-commit, and allows override", async () => {
      const src = initSourceRepo();
      const remote = tmpDir("dg-remote-");
      writeFileSync(join(remote, ".deployed-commit"), "old-marker\n");
      const r = await runScript(
        "deploy",
        src,
        baseEnv(remote, {
          DEPLOY_MAINTENANCE_UNITS_CMD: "echo 'canary-20261223t000000z.service loaded active running Canary'",
        })
      );
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/refusing to deploy.*canary-20261223t000000z\.service/);
      expect(readFileSync(join(remote, ".deployed-commit"), "utf8")).toBe("old-marker\n");

      const gateB = await runScript(
        "deploy",
        src,
        baseEnv(remote, {
          DEPLOY_MAINTENANCE_UNITS_CMD: "echo 'gate-b-20261223t000000z.service loaded deactivating stop-sigterm GateB'",
        })
      );
      expect(gateB.status).not.toBe(0);
      expect(gateB.stderr).toMatch(/refusing to deploy.*gate-b-20261223t000000z\.service/);
      expect(readFileSync(join(remote, ".deployed-commit"), "utf8")).toBe("old-marker\n");

      const local = await startOkServer();
      const tailnet = await startOkServer();
      const cap = await startCapabilityServer(OWNER_KEY);
      const overridden = await runScript(
        "deploy",
        src,
        baseEnv(remote, {
          DEPLOY_MAINTENANCE_UNITS_CMD: "echo 'gate-b-20261223t000000z.service loaded active running GateB'",
          DEPLOY_ALLOW_DURING_MAINTENANCE: "1",
          DEPLOY_HEALTH_LOCAL_URL: local.url,
          DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
          DEPLOY_CAPABILITY_URL: cap.url,
        })
      );
      expect(overridden.status, overridden.stdout + overridden.stderr).toBe(0);
      expect(overridden.stderr).toMatch(/WARN: DEPLOY_ALLOW_DURING_MAINTENANCE=1.*gate-b-20261223t000000z\.service/);
      expect(readFileSync(join(remote, ".deployed-commit"), "utf8").trim()).toBe(headSha(src));
    });

    it("refuses deploy while a model hold is active (INFER-700)", async () => {
      const src = initSourceRepo();
      const remote = tmpDir("dg-remote-");
      writeFileSync(join(remote, ".deployed-commit"), "old-marker\n");
      const refused = await runScript("deploy", src, baseEnv(remote, {
        DEPLOY_MAINTENANCE_WINDOW_CMD: `echo '{"active":false,"modelHold":{"id":"x"}}'`,
      }));
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toMatch(/refusing to deploy.*model hold is active/);
      expect(readFileSync(join(remote, ".deployed-commit"), "utf8")).toBe("old-marker\n");
    });

    it("refuses deploy when /admin/maintenance/window reports active=true, derives URL from DEPLOY_CAPABILITY_URL, and allows override", async () => {
      const src = initSourceRepo();
      const remote = tmpDir("dg-remote-");
      writeFileSync(join(remote, ".deployed-commit"), "old-marker\n");
      const winActive = await startWindowServer(200, '{"active":true}', OWNER_KEY);
      const origin = new URL(winActive.url).origin;
      const local = await startOkServer();
      const tailnet = await startOkServer();

      // Derive window URL from DEPLOY_CAPABILITY_URL (including query string) without DEPLOY_MAINTENANCE_WINDOW_URL.
      const refused = await runScript(
        "deploy",
        src,
        baseEnv(remote, {
          DEPLOY_MAINTENANCE_WINDOW_CMD: "",
          DEPLOY_MAINTENANCE_WINDOW_URL: "",
          DEPLOY_HEALTH_LOCAL_URL: local.url,
          DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
          DEPLOY_CAPABILITY_URL: `${origin}/v1/capabilities/learning-task?probe=1`,
        })
      );
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toMatch(/exclusive maintenance window is active/);
      expect(readFileSync(join(remote, ".deployed-commit"), "utf8")).toBe("old-marker\n");

      const cap = await startCapabilityServer(OWNER_KEY);
      const overridden = await runScript(
        "deploy",
        src,
        baseEnv(remote, {
          DEPLOY_MAINTENANCE_WINDOW_CMD: "",
          DEPLOY_MAINTENANCE_WINDOW_URL: winActive.url,
          DEPLOY_ALLOW_DURING_MAINTENANCE: "1",
          DEPLOY_HEALTH_LOCAL_URL: local.url,
          DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
          DEPLOY_CAPABILITY_URL: cap.url,
        })
      );
      expect(overridden.status, overridden.stdout + overridden.stderr).toBe(0);
      expect(overridden.stderr).toMatch(/WARN: DEPLOY_ALLOW_DURING_MAINTENANCE=1/);
      expect(readFileSync(join(remote, ".deployed-commit"), "utf8").trim()).toBe(headSha(src));
    });

    it("fails closed on probe failure, bad scheme/URL, HTTP 401/500, or malformed JSON; override allows crash-loop rollback", async () => {
      const src = initSourceRepo();
      const remote = tmpDir("dg-remote-");
      writeFileSync(join(remote, ".deployed-commit"), "old-marker\n");

      const badUnits = await runScript("deploy", src, baseEnv(remote, { DEPLOY_MAINTENANCE_UNITS_CMD: "false" }));
      expect(badUnits.status).not.toBe(0);
      expect(badUnits.stderr).toMatch(/could not check active canary\/gate-b\/roster units/);
      expect(readFileSync(join(remote, ".deployed-commit"), "utf8")).toBe("old-marker\n");

      for (const badBody of ['printf "not-json\\n"', "printf '{}'\\n", 'printf \'{"active":"true"}\\n\'']) {
        const badJson = await runScript("deploy", src, baseEnv(remote, { DEPLOY_MAINTENANCE_WINDOW_CMD: badBody }));
        expect(badJson.status).not.toBe(0);
        expect(badJson.stderr).toMatch(/invalid JSON/);
        expect(readFileSync(join(remote, ".deployed-commit"), "utf8")).toBe("old-marker\n");
      }

      const badScheme = await runScript(
        "deploy",
        src,
        baseEnv(remote, { DEPLOY_MAINTENANCE_WINDOW_CMD: "", DEPLOY_MAINTENANCE_WINDOW_URL: "file:///etc/passwd" })
      );
      expect(badScheme.status).not.toBe(0);
      expect(badScheme.stderr).toMatch(/must use http or https scheme/);
      expect(readFileSync(join(remote, ".deployed-commit"), "utf8")).toBe("old-marker\n");

      const badUrl = await runScript(
        "deploy",
        src,
        baseEnv(remote, {
          DEPLOY_MAINTENANCE_WINDOW_CMD: "",
          DEPLOY_MAINTENANCE_WINDOW_URL: "",
          DEPLOY_CAPABILITY_URL: "not-a-url",
        })
      );
      expect(badUrl.status).not.toBe(0);
      expect(badUrl.stderr).toMatch(/could not derive maintenance window URL/);
      expect(readFileSync(join(remote, ".deployed-commit"), "utf8")).toBe("old-marker\n");

      const http401 = await startWindowServer(200, '{"active":false}', "different-key");
      const unauthorized = await runScript(
        "deploy",
        src,
        baseEnv(remote, { DEPLOY_MAINTENANCE_WINDOW_CMD: "", DEPLOY_MAINTENANCE_WINDOW_URL: http401.url })
      );
      expect(unauthorized.status).not.toBe(0);
      expect(unauthorized.stderr).toMatch(/HTTP 401/);
      expect(readFileSync(join(remote, ".deployed-commit"), "utf8")).toBe("old-marker\n");

      const http500 = await startWindowServer(500, '{"active":false}', OWNER_KEY);
      const badHttp = await runScript(
        "deploy",
        src,
        baseEnv(remote, { DEPLOY_MAINTENANCE_WINDOW_CMD: "", DEPLOY_MAINTENANCE_WINDOW_URL: http500.url })
      );
      expect(badHttp.status).not.toBe(0);
      expect(badHttp.stderr).toMatch(/HTTP 500/);
      expect(readFileSync(join(remote, ".deployed-commit"), "utf8")).toBe("old-marker\n");

      // Crash-loop rollback: unreachable window URL refused by default, allowed with override + warning.
      const unreachableBlocked = await runScript(
        "deploy",
        src,
        baseEnv(remote, { DEPLOY_MAINTENANCE_WINDOW_CMD: "false" })
      );
      expect(unreachableBlocked.status).not.toBe(0);
      expect(unreachableBlocked.stderr).toMatch(/maintenance window probe command failed/);
      expect(readFileSync(join(remote, ".deployed-commit"), "utf8")).toBe("old-marker\n");

      const local = await startOkServer();
      const tailnet = await startOkServer();
      const cap = await startCapabilityServer(OWNER_KEY);
      const rollbackOverride = await runScript(
        "deploy",
        src,
        baseEnv(remote, {
          DEPLOY_MAINTENANCE_WINDOW_CMD: "false",
          DEPLOY_ALLOW_DURING_MAINTENANCE: "1",
          DEPLOY_HEALTH_LOCAL_URL: local.url,
          DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
          DEPLOY_CAPABILITY_URL: cap.url,
        })
      );
      expect(rollbackOverride.status, rollbackOverride.stdout + rollbackOverride.stderr).toBe(0);
      expect(rollbackOverride.stderr).toMatch(/WARN: DEPLOY_ALLOW_DURING_MAINTENANCE=1.*probe command failed/);
      expect(readFileSync(join(remote, ".deployed-commit"), "utf8").trim()).toBe(headSha(src));

      // dry-run prints the maintenance check BEFORE rsync; --help mentions admin scope and gate-b.
      const dry = await runScript("dry-run", src, baseEnv(remote, { DEPLOY_DRY_RUN_OFFLINE: "1" }));
      expect(dry.status).toBe(0);
      const maintIdx = dry.stdout.indexOf("canary/gate-b/roster units");
      const rsyncIdx = dry.stdout.indexOf("PLAN: rsync ");
      expect(maintIdx).toBeGreaterThan(-1);
      expect(rsyncIdx).toBeGreaterThan(maintIdx);

      const help = await runScript("--help", src, baseEnv(remote));
      expect(help.status).toBe(0);
      expect(help.stdout).toMatch(/admin-scoped bearer key/);
      expect(help.stdout).toMatch(/DEPLOY_ALLOW_DURING_MAINTENANCE=1/);

      const winIdle = await startWindowServer(200, '{"active":false}', OWNER_KEY);
      const ok = await runScript(
        "deploy",
        src,
        baseEnv(remote, {
          DEPLOY_MAINTENANCE_WINDOW_CMD: "",
          DEPLOY_MAINTENANCE_WINDOW_URL: winIdle.url,
          DEPLOY_HEALTH_LOCAL_URL: local.url,
          DEPLOY_HEALTH_TAILNET_URL: tailnet.url,
          DEPLOY_CAPABILITY_URL: cap.url,
        })
      );
      expect(ok.status, ok.stdout + ok.stderr).toBe(0);
      expect(readFileSync(join(remote, ".deployed-commit"), "utf8").trim()).toBe(headSha(src));
    });
  });
});
