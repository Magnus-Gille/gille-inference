import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const SCRIPT = "deploy/m5-project-gh.py";

const PRELUDE = `
import datetime, importlib.util, os, stat, sys, tempfile
spec = importlib.util.spec_from_file_location("gh_attach", ${JSON.stringify(SCRIPT)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
REPO = "Magnus-Gille/mariefred-lidar"
PUB = "Magnus-Gille/gille-inference"
TOK = "github_pat_" + "A1b2" * 10
NOW = datetime.date(2026, 12, 25)
def api(**over):
    table = {
        ("GET", f"/repos/{REPO}"): (200, {"github-authentication-token-expiration": over.get("expires", "2027-03-25 02:00:00 UTC")}, {}),
        ("GET", f"/repos/{m.FOREIGN_REPO}"): (over.get("foreign", 404), {}, None),
        ("GET", "/user/repos?visibility=private&per_page=100"): (200, {}, [{"full_name": n} for n in over.get("listed", [REPO])]),
        ("GET", "/users/Magnus-Gille/repos?per_page=100&page=1"): (200, {}, [{"full_name": f"Magnus-Gille/r{i}"} for i in range(100)]),
        ("GET", "/users/Magnus-Gille/repos?per_page=100&page=2"): (over.get("listing", 200), {}, [{"full_name": PUB, "has_pull_requests": over.get("prs", True)}]),
        ("POST", f"/repos/{PUB}/pulls"): (over.get("pub_pulls", 403), {}, None),
        ("POST", f"/repos/{PUB}/git/refs"): (over.get("pub_refs", 422), {}, None),  # live behaviour without any access
        ("POST", f"/repos/{REPO}/pulls"): (over.get("pulls", 422), {}, None),
        ("POST", f"/repos/{REPO}/git/refs"): (over.get("contents", 422), {}, None),
    }
    opened = over.get("opened")
    def call(token, path, body=None):
        if body is not None:
            assert body == dict([m.PULL_PROBE, m.REF_PROBE])[path.split("/", 4)[4]] and len(m.REF_PROBE[1]["sha"]) == 40
        method = "GET" if body is None else "POST"
        return table.get((method, path)) or (200 if path == opened else 403, {}, None)
    return call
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

  it("probes a repository without pull requests with the impossible branch", () => {
    expect(py("print(verdict(prs=False, pub_refs=403))")).toBe("2027-03-25");
  });

  it.each([
    ['token="ghp_" + "a" * 36', "not a fine-grained"],
    ['token="gho_" + "a" * 36', "not a fine-grained"],
    ['token=TOK + "\\n    evil: x"', "not a fine-grained"],
    ['expires=""', "no expiry"],
    ['expires="2027-12-25 02:00:00 UTC"', "at most 100 days"],
    ["foreign=200", "not limited"],
    ['listed=[REPO, "Magnus-Gille/other"]', "besides"],
    ["prs=False", "may write in Magnus-Gille/gille-inference"],
    ["pub_pulls=422", "may write in Magnus-Gille/gille-inference"],
    ["listing=500", "cannot list the public"],
    ['opened="/user/keys"', "also opens /user/keys"],
    ['opened="/user/emails"', "also opens /user/emails"],
    ['opened=f"/repos/{REPO}/keys"', "mariefred-lidar/keys"],
    ['opened=f"/repos/{REPO}/actions/secrets"', "actions/secrets"],
    ['opened=f"/repos/{REPO}/hooks"', "hooks"],
    ["pulls=403", "lacks write access to pull requests"],
    ["contents=403", "lacks write access to contents"],
  ])("refuses %s and never echoes the token", (args, reason) => {
    const out = py(`print(verdict(${args}))`);
    expect(out).toContain("ABORT");
    expect(out).toContain(reason);
    expect(out).not.toContain("A1b2A1b2");
  });

  it("sends the token only to the first URL and reports refusals as a status", () => {
    const out = py(`
import http.server, threading
seen = []
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        seen.append((self.path, self.headers.get("Authorization") == f"Bearer {TOK}"))
        code = {"/ok": 200, "/move": 302}.get(self.path, 403)
        self.send_response(code); self.send_header("X-Case", "v")
        if code == 302: self.send_header("Location", "/ok")
        self.end_headers()
        if self.path == "/limit": self.wfile.write(b'{"message": "You have exceeded a secondary rate limit"}')
        if code == 200: self.wfile.write(b"[1]")
    def do_POST(self):
        seen.append((self.path, self.rfile.read(int(self.headers["Content-Length"])).decode()))
        self.send_response(422); self.end_headers()
    def log_message(self, *a): pass
s = http.server.HTTPServer(("127.0.0.1", 0), H)
threading.Thread(target=s.serve_forever, daemon=True).start()
os.environ["no_proxy"] = "127.0.0.1"
m.API = f"http://127.0.0.1:{s.server_port}"
print(m.github(TOK, "/ok")[0::2], m.github(TOK, "/no")[0], m.github(TOK, "/move")[0], m.github(TOK, "/ok")[1]["x-case"])
m.github(TOK, "/post", {}); m.github(TOK, "/post", {"a": 1})
print(seen)
try: m.github(TOK, "/limit")
except m.Abort as e: print(e)
`);
    expect(out.split("\n")).toEqual([
      "(200, [1]) 403 302 v",
      "[('/ok', True), ('/no', True), ('/move', True), ('/ok', True), ('/post', '{}'), ('/post', '{\"a\": 1}')]",
      "GitHub rate limit reached; try again later",
    ]);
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
