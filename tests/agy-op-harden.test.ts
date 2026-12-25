import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SCRIPT_PATH = "deploy/agy-op/project-rc.sh";
const SETTINGS_PATH = "deploy/agy-op/projects/mariefred.json";
const PILOT_PATH = "deploy/m5-jobs/bin/mariefred-pilot";
const POLICY_PATH = "deploy/m5-jobs/policy.json";

const p = readFileSync(SCRIPT_PATH, "utf8");
const settings = JSON.parse(readFileSync(SETTINGS_PATH, "utf8")) as Record<string, unknown>;
const policyPy = (() => {
  const start = p.indexOf("python3 -I - \"$sf\" \"$acct\" <<'PY'");
  const bodyStart = p.indexOf("\n", start) + 1;
  const end = p.indexOf("\nPY\n", bodyStart);
  if (start < 0 || end < 0) throw new Error("policy validator python block not found");
  return p.slice(bodyStart, end);
})();

function validateSettings(
  obj: unknown,
  acct = "agy-mariefred",
  opts: { alwaysProceedAccepted?: string | null; symlinkMarker?: boolean } = {},
): boolean {
  const dir = mkdtempSync(join(tmpdir(), "agy-pol-"));
  try {
    const sf = join(dir, "settings.json");
    writeFileSync(sf, JSON.stringify(obj));
    if (opts.symlinkMarker) {
      const target = join(dir, "real-marker");
      writeFileSync(target, `${acct.slice("agy-".length)}\n`);
      symlinkSync(target, join(dir, "always-proceed-accepted"));
    } else if (opts.alwaysProceedAccepted !== undefined && opts.alwaysProceedAccepted !== null) {
      writeFileSync(join(dir, "always-proceed-accepted"), `${opts.alwaysProceedAccepted}\n`);
    }
    const r = spawnSync("python3", ["-I", "-c", policyPy, sf, acct], { encoding: "utf8" });
    return r.status === 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function extractHeredoc(marker: string): string {
  const closing = marker.replace(/^'|'$/g, "");
  const start = p.indexOf(`<<${marker}\n`);
  const end = p.indexOf(`\n${closing}\n`, start);
  if (start < 0 || end < 0) throw new Error(`heredoc ${marker} not found`);
  return p.slice(start + marker.length + 3, end + 1);
}

describe("agy-op project-rc.sh (INFER-664 Stage 2)", () => {
  it("parses project-rc.sh and generated policy/egress/guard/revive scripts cleanly", () => {
    execFileSync("bash", ["-n", SCRIPT_PATH]);
    execFileSync("bash", ["-n", PILOT_PATH]);
    for (const marker of ["'POLICY'", "CHK", "VIEW", "GRD", "REV"]) {
      const body = extractHeredoc(marker);
      // Replace shell-expanded variables from project-rc.sh with safe tokens for syntax check.
      const rendered = (marker === "'POLICY'" ? body : body.replace(/\\\$/g, "$").replace(/\\\\/g, "\\"))
        .replace(/\$\(\([^)]*\)\)/g, "1")
        .replaceAll("${CRED_CHECK_LINES}", "")
        .replaceAll("$HOME_DIR", "/home/agy-mariefred")
        .replaceAll("$SETTINGS_FILE", "/etc/agy-op/projects/mariefred/settings.json")
        .replaceAll("$FOLDER", "/home/agy-mariefred/work/mariefred")
        .replaceAll("$BACKEND_PORT", "8091")
        .replaceAll("$CPU_QUOTA", "1600%")
        .replaceAll("$UID_N", "999")
        .replaceAll("$ACCT", "agy-mariefred")
        .replaceAll("$UNIT", "agy-rc-mariefred")
        .replaceAll("$CONSOLE", "agy-rc-mariefred-console")
        .replaceAll("$TABLE", "agy_rc_mariefred")
        .replaceAll("$STATE", "/var/lib/agy-rc-mariefred")
        .replaceAll("$ETC", "/etc/agy-op/projects/mariefred")
        .replaceAll("$NAME", "mariefred")
        .replaceAll("$JOB_KEY", "mariefredagy")
        .replaceAll("$MEM_MAX", "6G")
        .replaceAll("$FLOOR", "8G");
      const dir = mkdtempSync(join(tmpdir(), "agy-syn-"));
      try {
        const fp = join(dir, "script.sh");
        writeFileSync(fp, rendered);
        execFileSync(marker === "'POLICY'" || marker === "CHK" || marker === "VIEW" ? "sh" : "bash", ["-n", fp]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("enforces hardened systemd, network, binary-pinning and non-bypass settings invariants", () => {
    // Allow-list strictly scoped to mariefred (add/login/console).
    expect(p).toContain("  mariefred)");
    expect(p).toContain("JOB_KEY=mariefredagy");
    expect(p).toContain("! queue_route mariefredagy agy-mariefred pilot /usr/local/lib/m5-jobs/bin/mariefred-pilot");
    expect(p).toContain('m5-job can-submit "$3"');
    expect(p).toContain("ACCEPT_AGY_SHA256");
    expect(p).toContain("ACCEPT_UNPROMPTED_PUSH");
    expect(p).toContain("ACCEPT_AGY_ALWAYS_PROCEED");
    expect(p).toContain('"$ETC/always-proceed-accepted"');
    expect(p).toContain("ap_hint=\"ACCEPT_AGY_ALWAYS_PROCEED=$NAME \"");
    expect(p).toContain("$pe/always-proceed-accepted");
    expect(p).toContain('test "$(stat -c \'%u %g\' "$pe/always-proceed-accepted")" = "0 0"');
    expect(p).toContain("NoNewPrivileges=yes");
    expect(p).toContain("RestrictSUIDSGID=yes");
    expect(p).toContain("RestrictNamespaces=yes");
    expect(p).toContain("PrivateDevices=yes");
    expect(p).toContain("PrivateTmp=yes");
    expect(p).toContain("ProtectProc=invisible");
    expect(p).toContain("SocketBindDeny=any");
    expect(p).toContain("SocketBindAllow=ipv4:tcp");
    expect(p).toContain("IPAddressDeny=127.0.0.0/8 10.0.0.0/8 100.64.0.0/10 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16 224.0.0.0/4 ::/0");
    expect(p).toContain("IPAddressAllow=127.0.0.53 127.0.0.54");
    expect(p).toContain("ExecStart=${START_CHECK}/usr/bin/tmux -S $SOCK new-session -d -s rc $ETC/start-agy.sh --no-server --settings $SETTINGS_FILE --remote-control");
    expect(p).toContain("$ETC/check-view.sh");
    // Root-run check-egress.sh (CHK) must NEVER write or chown inside $HOME_DIR or $FOLDER.
    const chk = extractHeredoc("CHK");
    expect(chk).not.toContain("user_cfg");
    expect(chk).not.toMatch(/chown.*(HOME_DIR|FOLDER)|install\s+-d.*(HOME_DIR|FOLDER)|tee.*(HOME_DIR|FOLDER)|mv\s+.*(HOME_DIR|FOLDER)|settings\.json\.tmp/);
    const view = extractHeredoc("VIEW");
    expect(view).toContain("os.replace(tmp, target)");
    expect(view).toContain('for p in "\\$gem" "\\$cli" "\\$user_cfg"');
    expect(view).toContain('test ! -L "\\$p"');
    expect(p).not.toMatch(/ExecStartPre=.*check-view\.sh/);
    expect(p).toContain('sudo -u "$ACCT" git -C "$FOLDER" rev-parse --show-toplevel');
    expect(p).not.toContain("--dangerously-skip-permissions");
    expect(p).toContain('"$ETC/agy" login --no-browser');
    expect(p).toContain("OOMScoreAdjust=1000");
    expect(p).toContain("ct state new socket cgroupv2 level 2");
  });

  it("accepts the reviewed mariefred agy settings and rejects unsafe overrides", () => {
    expect(settings.toolPermission).toBe("always-proceed");
    expect((settings.permissions as Record<string, string[]>).ask).toEqual([]);
    expect(validateSettings(settings, "agy-mariefred", { alwaysProceedAccepted: "mariefred" })).toBe(true);
    // always-proceed fails closed without matching root-owned marker file.
    expect(validateSettings(settings, "agy-mariefred")).toBe(false);
    expect(validateSettings(settings, "agy-mariefred", { alwaysProceedAccepted: "other" })).toBe(false);
    expect(validateSettings(settings, "agy-mariefred", { symlinkMarker: true })).toBe(false);
    // request-review still passes without marker.
    expect(validateSettings({ ...settings, toolPermission: "request-review" }, "agy-mariefred")).toBe(true);
    const perms = settings.permissions as Record<string, string[]>;
    expect(perms.allow.some((r) => /^command\((curl|wget|ss|hf|huggingface-cli|top|sudo)\b/.test(r))).toBe(false);
    expect(perms.allow.some((r) => r.includes("llama"))).toBe(false);
    expect(perms.allow).not.toContain("command(tix)");
    expect(perms.allow).not.toContain("command(.venv/bin/)");
    expect(perms.allow).toContain("command(.venv/bin/python)");
    expect(perms.allow).toContain("command(.venv/bin/pytest)");
    expect(perms.allow).toContain("command(.venv/bin/ruff)");
    expect(perms.allow).toContain("command(/home/agy-mariefred/.local/bin/uv)");
    expect(perms.allow).toContain("write_file(/var/lib/m5-jobs/work/mariefredagy)");
    expect(perms.allow).toContain("command(/var/lib/m5-jobs/work/mariefredagy/repo/.venv/bin/python)");
    expect(perms.allow).toContain("command(rsync)");
    expect(perms.allow).not.toContain("mcp(m5/*)");
    expect(perms.allow).toContain("mcp(m5/ask)");
    expect(perms.allow).toContain("mcp(m5/list_models)");

    // Reject unsafe mode/permission overrides, blanket regex allows, cross-account paths, and missing denies.
    for (const bad of [
      { ...settings, agentMode: "auto" },
      { ...settings, toolPermission: "auto" },
      { ...settings, allowNonWorkspaceAccess: true },
      { ...settings, sharedServer: "auto-start" },
      { ...settings, permissions: { ...perms, allow: ["command(*)"] } },
      { ...settings, permissions: { ...perms, allow: ["command(regex:.*)"] } },
      { ...settings, permissions: { ...perms, allow: ["command(regex:git .*)"] } },
      { ...settings, permissions: { ...perms, allow: ["command(regex:git .+)"] } },
      { ...settings, permissions: { ...perms, allow: ["command(regex:git .+ .+)"] } },
      { ...settings, permissions: { ...perms, allow: ["command(regex:git -.+)"] } },
      { ...settings, permissions: { ...perms, allow: ["command(regex:tix .+)"] } },
      { ...settings, permissions: { ...perms, allow: ["command(regex:git)"] } },
      { ...settings, permissions: { ...perms, allow: ["command(regex:git push)"] } },
      { ...settings, permissions: { ...perms, allow: ["command(regex:git   push)"] } },
      { ...settings, permissions: { ...perms, allow: ["command(regex:.... -c)"] } },
      { ...settings, permissions: { ...perms, allow: ["command(regex:git (.*))"] } },
      { ...settings, permissions: { ...perms, allow: ["command(regex:git (?:.*))"] } },
      { ...settings, permissions: { ...perms, allow: ["command(regex:git (.*|x))"] } },
      { ...settings, permissions: { ...perms, allow: ["command(regex:git .{0,})"] } },
      { ...settings, permissions: { ...perms, allow: ["command(regex:git push.*)"] } },
      { ...settings, permissions: { ...perms, allow: ["command(git)"] } },
      { ...settings, permissions: { ...perms, allow: ["command(git push)"] } },
      { ...settings, permissions: { ...perms, allow: ["command(git  push)"] } },
      { ...settings, permissions: { ...perms, allow: ["read_file(/etc/gille-inference)"] } },
      { ...settings, permissions: { ...perms, allow: ["read_file(/var/lib/gille-inference)"] } },
      { ...settings, permissions: { ...perms, allow: ["read_file(/var/lib/m5-jobs/work/dronelab)"] } },
      { ...settings, permissions: { ...perms, allow: ["write_file(/var/lib/m5-jobs/work/mariefredagy/../owner)"] } },
      { ...settings, permissions: { ...perms, allow: ["command(/var/lib/m5-jobs/work/mariefredagy/repo/.venv/bin/python /var/lib/gille-inference/x)"] } },
      { ...settings, permissions: { ...perms, allow: ["command(cat /var/lib/gille-inference/x)"] } },
      { ...settings, permissions: { ...perms, allow: ["read_file(/home/agy-other/work)"] } },
      { ...settings, permissions: { ...perms, allow: ["write_file(/home/agy-mariefred/../magnus)"] } },
      { ...settings, permissions: { ...perms, allow: ["command(sudo)"] } },
      { ...settings, permissions: { ...perms, allow: ["mcp(m5/*)"] } },
      { ...settings, permissions: { ...perms, allow: ["mcp(other/ask)"] } },
      { ...settings, permissions: { ...perms, allow: ["mcp(m5/job_cancel)"] } },
      { ...settings, permissions: { ...perms, allow: ["mcp(m5/submit_batch)"] } },
      { ...settings, permissions: { ...perms, deny: [] } },
      { ...settings, permissions: { ...perms, deny: perms.deny.filter((r) => !r.includes("antigravity-oauth-token-unified")) } },
      { ...settings, permissions: { ...perms, deny: perms.deny.filter((r) => r !== "command(git push origin main)") } },
      { ...settings, permissions: { ...perms, deny: perms.deny.filter((r) => r !== "command(regex:git push .* main)") } },
      { ...settings, permissions: { ...perms, deny: perms.deny.filter((r) => r !== "command(regex:tix (-f.*|--f|--f=.*))") } },
      { ...settings, permissions: { ...perms, deny: perms.deny.filter((r) => r !== "command(regex:tix (comment|edit) -p.*)") } },
    ]) {
      expect(validateSettings(bad, "agy-mariefred", { alwaysProceedAccepted: "mariefred" }), JSON.stringify(bad).slice(0, 120)).toBe(false);
    }
  });

  it("blocks tix --f/--p and git push overrides per documented token-by-token regex semantics", () => {
    // Mirrors https://antigravity.google/docs/permissions.md:
    // each whitespace-separated regex: token is anchored as ^(?:pattern)$, prefix-matched,
    // precedence deny > ask > allow. Live agy behavioral verification accompanies ACCEPT_AGY_SHA256.
    const perms = settings.permissions as Record<string, string[]>;
    const toTokenRegexes = (rule: string): RegExp[] | null => {
      const m = /^command\((.+)\)$/.exec(rule);
      if (!m) return null;
      const body = m[1]!;
      if (body.startsWith("regex:")) {
        return body
          .slice("regex:".length)
          .split(/\s+/)
          .map((tok) => new RegExp(`^(?:${tok})$`));
      }
      return body
        .split(/\s+/)
        .map((tok) => new RegExp(`^${tok.replace(/[.+?^${}()|[\]\\]/g, "\\$&")}$`));
    };
    const matchesPrefix = (rule: string, tokens: string[]): boolean => {
      const res = toTokenRegexes(rule);
      if (!res || tokens.length < res.length) return false;
      return res.every((re, i) => re.test(tokens[i]!));
    };
    const verdict = (cmd: string): "allowed" | "ask" | "denied" | "auto-runs (always-proceed)" => {
      const tokens = cmd.split(/\s+/);
      if (perms.deny.some((r) => matchesPrefix(r, tokens))) return "denied";
      if (perms.ask.some((r) => matchesPrefix(r, tokens))) return "ask";
      if (perms.allow.some((r) => matchesPrefix(r, tokens))) return "allowed";
      return "auto-runs (always-proceed)";
    };
    for (const [cmd, expected] of [
      ["tix -f x comment LIDAR-1", "denied"],
      ["tix --f x comment LIDAR-1", "denied"],
      ["tix --f=x comment LIDAR-1", "denied"],
      ["tix comment LIDAR-1 -fx", "denied"],
      ["tix comment LIDAR-1 --f x", "denied"],
      ["tix comment LIDAR-1 --f=x", "denied"],
      ["tix comment LIDAR-1 -b x -f /home/agy-mariefred/.gemini/antigravity-cli/antigravity-oauth-token-unified", "denied"],
      ["tix edit LIDAR-1 -f x", "denied"],
      ["tix edit LIDAR-1 -p INFER", "denied"],
      ["tix --p INFER new -t t", "denied"],
      ["tix --p=INFER new -t t", "denied"],
      ["tix new -p LIDAR --p INFER -t t", "denied"],
      ["tix new -p LIDAR --p=INFER -t t", "denied"],
      ["tix new -p LIDAR -p INFER -t t", "denied"],
      ["tix new -p LIDAR -t t --p INFER", "denied"],
      ["tix new -p LIDAR -t t -f x", "denied"],
      ["tix new -p LIDAR -t a -l a -l b -l c -l d -f x", "denied"],
      ["tix new -p LIDAR -t a -b b -l c -p INFER", "denied"],
      ["tix comment LIDAR-1 -b x -b x -b x -b x -b x -b x -b x -b x -f /home/agy-mariefred/.gemini/antigravity-cli/antigravity-oauth-token-unified", "auto-runs (always-proceed)"],
      ["tix ls", "allowed"],
      ["tix show LIDAR-1", "allowed"],
      ["tix new -p LIDAR -t t --priority high --from mariefred", "auto-runs (always-proceed)"],
      ["tix comment LIDAR-1 -b hello", "auto-runs (always-proceed)"],
      ["git status", "allowed"],
      ["git push origin main", "denied"],
      ["git push origin +main", "denied"],
      ["git push origin HEAD:main", "denied"],
      ["git push -fu origin feat", "denied"],
      ["git push -uf origin feat", "denied"],
      ["git push -vf origin feat", "denied"],
      ["git push -u -v origin feat --force", "denied"],
      ["git push origin +feat", "denied"],
      ["git push --force origin feat", "denied"],
      ["git push --force-with-lease origin feat", "denied"],
      ["git push origin feat", "auto-runs (always-proceed)"],
      ["git push origin fix-123", "auto-runs (always-proceed)"],
      ["git -C /tmp push origin main", "auto-runs (always-proceed)"],
      ["git -c a=b push origin main", "auto-runs (always-proceed)"],
      ["git --git-dir=.git push --force origin main", "auto-runs (always-proceed)"],
    ] as const) {
      expect(verdict(cmd), cmd).toBe(expected);
    }
  });

  it("fails closed on mariefred's optional LoadCredential=geotorget", () => {
    expect(p).toContain("CRED_SRC=$ETC/geotorget.cred");
    expect(p).toContain('sudo test -f "$CRED_SRC" && ! sudo test -L "$CRED_SRC"');
    expect(p).toContain('stat -c \'%u %g %a\' "$CRED_SRC")" = "0 0 400"');
    expect(p).toContain("LoadCredential=geotorget:$CRED_SRC");
    expect(p).toContain("Environment=MARIEFRED_GEOTORGET_CRED_FILE=%d/geotorget");
    expect(p).toContain("${CRED_UNIT_LINES}ProtectProc=invisible");
    expect(p).not.toContain("systemctl show -p LoadCredential");
    expect(p).toContain('if unit_txt=$(systemctl cat "$UNIT"); then');
    expect(p).toContain('grep -Fxq "LoadCredential=geotorget:$CRED_SRC" <<<"$unit_txt"');
    expect(p).toContain('grep -Fxq "Environment=MARIEFRED_GEOTORGET_CRED_FILE=%d/geotorget" <<<"$unit_txt"');
    expect(p).not.toContain('test -r "/run/credentials/$UNIT.service/geotorget"');
    expect(p).toContain("os.open(sys.argv[1], os.O_RDONLY | os.O_NOFOLLOW)");
    expect(p).toContain("stat.S_ISREG(st.st_mode) and st.st_size > 0");
    expect(p).toContain('if proc_env=$(sudo cat "/proc/$tmux_pid/environ" | tr \'\\0\' \'\\n\'); then');
    expect(p).toContain('grep -Fxq "MARIEFRED_GEOTORGET_CRED_FILE=/run/credentials/$UNIT.service/geotorget" <<<"$proc_env"');

    // Execute the exact credential readability snippet against real files/edges.
    const marker = "/usr/bin/python3 -I -c '";
    const start = p.indexOf(marker, p.indexOf('if [ -n "$CRED_UNIT_LINES" ]; then'));
    expect(start).toBeGreaterThan(-1);
    const codeStart = start + marker.length;
    const codeEnd = p.indexOf('\' "/run/credentials/$UNIT.service/geotorget"', codeStart);
    expect(codeEnd).toBeGreaterThan(codeStart);
    const credCheckPy = p.slice(codeStart, codeEnd);

    const base = mkdtempSync(join(tmpdir(), "infer-664-cred-open-"));
    try {
      const okFile = join(base, "geotorget.cred");
      const emptyFile = join(base, "empty.cred");
      const dirPath = join(base, "dir.cred");
      const linkPath = join(base, "link.cred");
      const missingPath = join(base, "missing.cred");
      writeFileSync(okFile, "secret-value");
      writeFileSync(emptyFile, "");
      mkdirSync(dirPath);
      symlinkSync(okFile, linkPath);

      const ok = spawnSync("python3", ["-I", "-c", credCheckPy, okFile], { encoding: "utf8" });
      expect(ok.status).toBe(0);
      expect(ok.stdout).toBe("");

      for (const bad of [emptyFile, dirPath, linkPath, missingPath]) {
        const res = spawnSync("python3", ["-I", "-c", credCheckPy, bad], { encoding: "utf8" });
        expect(res.status, bad).toBe(1);
        expect(res.stdout).toBe("");
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("registers mariefredagy in m5-jobs policy and allows both mariefred and mariefredagy in mariefred-pilot", () => {
    const pol = JSON.parse(readFileSync(POLICY_PATH, "utf8")) as {
      projects: Record<string, { account: string; class: string; workdir: string; commands: Record<string, { exe: string }> }>;
    };
    expect(pol.projects.mariefredagy).toMatchObject({
      account: "agy-mariefred",
      class: "project",
      workdir: "/var/lib/m5-jobs/work/mariefredagy",
      commands: { pilot: { exe: "/usr/local/lib/m5-jobs/bin/mariefred-pilot" } },
    });

    const raw = readFileSync(PILOT_PATH, "utf8");
    const base = mkdtempSync(join(tmpdir(), "infer-664-dual-"));
    try {
      const realBase = execFileSync("python3", ["-I", "-c", "import os,sys; print(os.path.realpath(sys.argv[1]))", base], { encoding: "utf8" }).trim();
      const claudeRoot = join(realBase, "mariefred");
      const agyRoot = join(realBase, "mariefredagy");
      for (const root of [claudeRoot, agyRoot]) {
        mkdirSync(join(root, "repo", ".venv", "bin"), { recursive: true });
        writeFileSync(
          join(root, "repo", ".venv", "bin", "python"),
          '#!/usr/bin/env bash\nprintf "CWD=%s\\nHOME=%s\\nTMPDIR=%s\\n" "$(pwd -P)" "$HOME" "$TMPDIR"\n',
          { mode: 0o755 },
        );
      }
      const rendered = join(realBase, "pilot");
      writeFileSync(
        rendered,
        raw
          .replace("WORK_ROOT=/var/lib/m5-jobs/work/mariefred", `WORK_ROOT=${claudeRoot}`)
          .replace("WORK_ROOT_AGY=/var/lib/m5-jobs/work/mariefredagy", `WORK_ROOT_AGY=${agyRoot}`),
        { mode: 0o755 },
      );

      const agyOut = execFileSync("bash", [rendered, "-m", "mariefred_lidar.pilot"], { cwd: agyRoot, encoding: "utf8" });
      expect(agyOut).toContain(`CWD=${join(agyRoot, "repo")}`);
      expect(agyOut).toContain(`HOME=${agyRoot}/.home`);
      expect(agyOut).toContain(`TMPDIR=${agyRoot}/.tmp`);

      const claudeOut = execFileSync("bash", [rendered, "-m", "mariefred_lidar.pilot"], { cwd: claudeRoot, encoding: "utf8" });
      expect(claudeOut).toContain(`CWD=${join(claudeRoot, "repo")}`);

      // Any other cwd is refused (exit 1).
      const otherDir = join(realBase, "other");
      mkdirSync(otherDir);
      const bad = spawnSync("bash", [rendered, "-V"], { cwd: otherDir, encoding: "utf8" });
      expect(bad.status).toBe(1);
      expect(bad.stderr).toContain("must run from");

      // Symlinked repo under agyRoot is refused even with a valid target venv.
      const realRepo = join(agyRoot, "real-repo");
      mkdirSync(join(realRepo, ".venv", "bin"), { recursive: true });
      writeFileSync(join(realRepo, ".venv", "bin", "python"), "#!/usr/bin/env bash\necho ok\n", { mode: 0o755 });
      rmSync(join(agyRoot, "repo"), { recursive: true, force: true });
      symlinkSync(realRepo, join(agyRoot, "repo"));
      const sym = spawnSync("bash", [rendered, "-V"], { cwd: agyRoot, encoding: "utf8" });
      expect(sym.status).toBe(1);
      expect(sym.stderr).toContain("must not be a symlink");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("start-agy.sh resumes the latest conversation (INFER-683)", () => {
  const EARLIER = "11111111-1111-4111-8111-111111111111";
  const LATEST = "22222222-2222-4222-8222-222222222222";
  const EMPTY = "33333333-3333-4333-8333-333333333333";
  const ARGS = ["--no-server", "--settings", "s.json", "--remote-control"];

  function sql(db: string, statements: string): void {
    execFileSync("python3", ["-I", "-c", "import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.executescript(sys.argv[2]); c.close()", db, statements]);
  }

  // agyBody runs after the stub has logged its arguments. Returns one line of arguments per agy start.
  function start(prepare: (cli: string, add: (id: string, steps: number, time: number) => string) => void, agyBody = ""): string[] {
    const dir = mkdtempSync(join(tmpdir(), "agy-start-"));
    try {
      const cli = join(dir, ".gemini", "antigravity-cli");
      mkdirSync(join(cli, "conversations"), { recursive: true });
      const log = join(dir, "log");
      writeFileSync(log, "");
      writeFileSync(join(dir, "agy"), `#!/bin/bash\necho "$*" >> "${log}"\n${agyBody}\n`, { mode: 0o755 });
      writeFileSync(join(dir, "start-agy.sh"), extractHeredoc("'START'"), { mode: 0o755 });
      prepare(cli, (id, steps, time) => {
        const db = join(cli, "conversations", `${id}.db`);
        sql(db, `CREATE TABLE steps(idx INTEGER);${"INSERT INTO steps VALUES (1);".repeat(steps)}`);
        utimesSync(db, time, time);
        return db;
      });
      spawnSync(join(dir, "start-agy.sh"), ARGS, { env: { PATH: process.env.PATH, HOME: dir }, encoding: "utf8" });
      return readFileSync(log, "utf8").split("\n").filter(Boolean);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const fresh = ARGS.join(" ");
  const resumed = (id: string): string => `${fresh} --conversation ${id}`;
  // The stub exits at once, so a resume is followed by the fallback; only the first start is the choice.
  const choice = (...args: Parameters<typeof start>): string | undefined => start(...args)[0];

  it("picks the last changed conversation and skips newer empty ones", () => {
    expect(choice((_, add) => {
      add(EARLIER, 5, 1000);
      add(LATEST, 1, 2000);
      add(EMPTY, 0, 3000);
    })).toBe(resumed(LATEST));
  });

  it("counts turns that only reached the write-ahead log before a kill", () => {
    expect(choice((cli, add) => {
      add(EARLIER, 1, 2000);
      const db = join(cli, "conversations", `${LATEST}.db`);
      execFileSync("python3", ["-I", "-c", [
        "import os, sqlite3, sys",
        "c = sqlite3.connect(sys.argv[1], isolation_level=None)",
        "c.execute('PRAGMA journal_mode=WAL')",
        "c.execute('CREATE TABLE steps(idx INTEGER)')",
        "c.execute('PRAGMA wal_checkpoint(TRUNCATE)')",
        "c.execute('INSERT INTO steps VALUES (1)')",
        "os.utime(sys.argv[1], (1000, 1000))",
        "os._exit(0)",
      ].join("\n"), db]);
    })).toBe(resumed(LATEST));
  });

  it("ignores subagent, damaged and oddly named conversation files", () => {
    expect(choice((cli, add) => {
      add(EARLIER, 1, 1000);
      add(LATEST, 1, 2000);
      sql(join(cli, "conversation_summaries.db"), `CREATE TABLE conversation_summaries(conversation_id TEXT, nesting_depth INTEGER);
        INSERT INTO conversation_summaries VALUES ('${LATEST}', 1), ('${EARLIER}', 0);`);
      writeFileSync(join(cli, "conversations", `${EMPTY}.db`), "not a database");
      writeFileSync(join(cli, "conversations", "--help.db"), "");
    })).toBe(resumed(EARLIER));
  });

  it("starts a new conversation when there is nothing to resume", () => {
    expect(start((_, add) => { add(EMPTY, 0, 1000); })).toEqual([fresh]);
    expect(start((cli) => { rmSync(cli, { recursive: true }); })).toEqual([fresh]);
  });

  it("falls back to a new conversation when resuming ends agy right away", () => {
    for (const status of [0, 3]) {
      const exitOnResume = `case "$*" in *--conversation*) exit ${status} ;; esac`;
      expect(start((_, add) => { add(LATEST, 1, 1000); }, exitOnResume)).toEqual([resumed(LATEST), fresh]);
    }
  });

  it("resumes the latest conversation when the index has no subagent column", () => {
    expect(choice((cli, add) => {
      add(LATEST, 1, 2000);
      sql(join(cli, "conversation_summaries.db"), "CREATE TABLE conversation_summaries(conversation_id TEXT);");
    })).toBe(resumed(LATEST));
  });
});
