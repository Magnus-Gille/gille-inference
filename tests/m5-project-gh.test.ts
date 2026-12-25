import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const SCRIPT = "deploy/m5-project-gh.py";

const PRELUDE = `
import datetime, importlib.util, os, stat, sys, tempfile
spec = importlib.util.spec_from_file_location("gh_attach", ${JSON.stringify(SCRIPT)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
REPO = "Magnus-Gille/mariefred-lidar"
TOK = "github_pat_" + "A1b2" * 10
NOW = datetime.date(2026, 12, 25)
def api(**over):
    table = {
        ("GET", f"/repos/{REPO}"): (200, {"github-authentication-token-expiration": over.get("expires", "2027-03-25 02:00:00 UTC")}, {}),
        ("GET", f"/repos/{m.FOREIGN_REPO}"): (over.get("foreign", 404), {}, None),
        ("GET", "/user/repos?visibility=private&per_page=100"): (200, {}, [{"full_name": n} for n in over.get("listed", [REPO])]),
        ("GET", f"/repos/{REPO}/keys"): (over.get("admin", 403), {}, None),
        ("GET", f"/repos/{REPO}/actions/secrets"): (over.get("secrets", 403), {}, None),
        ("POST", f"/repos/{REPO}/pulls"): (over.get("pulls", 422), {}, None),
        ("POST", f"/repos/{REPO}/git/refs"): (over.get("contents", 422), {}, None),
    }
    return lambda token, path, method="GET": table[(method, path)]
def verdict(token=TOK, **over):
    try:
        return str(m.check_token(token, REPO, api(**over), NOW))
    except m.Abort as e:
        return f"ABORT {e}"
`;

function py(body: string): string {
  const r = spawnSync("python3", ["-I", "-B", "-c", PRELUDE + body], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
}

describe("m5-project-gh.py (INFER-679)", () => {
  it("accepts a fine-grained, expiring token limited to the project's repository", () => {
    expect(py("print(verdict())")).toBe("2027-03-25");
  });

  it.each([
    ['token="ghp_" + "a" * 36', "not a fine-grained"],
    ['token="gho_" + "a" * 36', "not a fine-grained"],
    ['token=TOK + "\\n    evil: x"', "not a fine-grained"],
    ['expires=""', "no expiry"],
    ['expires="2027-12-25 02:00:00 UTC"', "at most 100 days"],
    ["foreign=200", "not limited"],
    ['listed=[REPO, "Magnus-Gille/other"]', "besides"],
    ["admin=200", "administration"],
    ["secrets=200", "secrets"],
    ["pulls=403", "lacks write access to pull requests"],
    ["contents=403", "lacks write access to contents"],
  ])("refuses %s and never echoes the token", (args, reason) => {
    const out = py(`print(verdict(${args}))`);
    expect(out).toContain("ABORT");
    expect(out).toContain(reason);
    expect(out).not.toContain("A1b2A1b2");
  });

  it("writes a 0600 login, replaces it, keeps config.yml and removes it", () => {
    const out = py(`
home = tempfile.mkdtemp(); uid = os.getuid()
print(m.status_line(home, uid))
m.attach(home, uid, TOK, "Magnus-Gille")
d = home + "/.config/gh"
open(d + "/config.yml", "a").write("editor: vi\\n")
m.attach(home, uid, TOK + "B", "Magnus-Gille")
print(oct(stat.S_IMODE(os.stat(d + "/hosts.yml").st_mode)), sorted(os.listdir(d)))
print(open(d + "/hosts.yml").read().count(TOK + "B"), "editor: vi" in open(d + "/config.yml").read())
print(m.revoke(home, uid), m.revoke(home, uid), m.status_line(home, uid))
`);
    expect(out.split("\n")).toEqual([
      "gh login: absent",
      "0o600 ['config.yml', 'hosts.yml']",
      "2 True",
      "True False gh login: absent",
    ]);
  });

  it("does not follow a symlinked config directory", () => {
    const out = py(`
home, other = tempfile.mkdtemp(), tempfile.mkdtemp()
os.symlink(other, home + "/.config")
try:
    m.attach(home, os.getuid(), TOK, "Magnus-Gille"); print("wrote")
except OSError:
    print("refused", os.listdir(other))
`);
    expect(out).toBe("refused []");
  });

  it("refuses accounts without a reviewed repository", () => {
    const r = spawnSync("python3", ["-I", "-B", SCRIPT, "status", "claude", "op"], { encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("no reviewed repository");
  });
});
