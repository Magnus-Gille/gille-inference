import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

// Behavioural test of the release and tailscale-serve handling in deploy/hermes-voice/install.sh
// (INFER-708). The installer needs root and the M5, so its functions are taken from the script and
// run against a temporary /opt and a tailscale stub.
const SCRIPT = readFileSync(resolve("deploy/hermes-voice/install.sh"), "utf8");
const RELEASES = ["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc", "dddddddddddd"].map((c) => `${c}-py3.13.18-0123456789abcdef`);
const [CURRENT, PREVIOUS, OLD, HALF] = RELEASES as [string, string, string, string];
// The serve functions use timeout(1); macOS has none, CI and the M5 run Linux.
const HAS_TIMEOUT = spawnSync("timeout", ["--version"]).status === 0;
const IP = "100.64.0.0";
const DNS = "m5.example.ts.net";

function fn(name: string): string {
  const found = new RegExp(`^${name}\\(\\) \\{[^]*?^\\}$`, "m").exec(SCRIPT);
  if (!found) throw new Error(`${name} not found in install.sh`);
  return found[0];
}

let dir: string;
let opt: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hermes-voice-install-"));
  opt = join(dir, "opt");
  mkdirSync(opt);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function bash(functions: string[], body: string, env: Record<string, string> = {}): { status: number | null; out: string } {
  const program = ["set -euo pipefail", 'die() { echo "ABORT: $*"; exit 1; }', ...functions.map(fn), body].join("\n");
  const r = spawnSync("bash", ["-c", program], {
    encoding: "utf8",
    env: { PATH: `${join(dir, "bin")}:${process.env["PATH"]}`, OPT: opt, RELEASE: join(opt, CURRENT), MARKER: join(opt, `${CURRENT}.complete`), ...env },
  });
  return { status: r.status, out: r.stdout + r.stderr };
}

function addTree(name: string): void {
  const bin = join(opt, name, "venv/bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "python"), "#!/bin/sh\n");
  chmodSync(join(bin, "python"), 0o755);
}
function addMarker(name: string, usedAt: number, kind = "complete"): void {
  const marker = join(opt, `${name}.${kind}`);
  writeFileSync(marker, "");
  utimesSync(marker, usedAt, usedAt);
}

describe("lifted packages (INFER-756)", () => {
  const LOCK = readFileSync(resolve("deploy/hermes-voice/requirements/hermes.txt"), "utf8");
  const repins = [...SCRIPT.matchAll(/^repin (\S+) (\S+) (\S+)$/gm)].map((m) => m.slice(1) as [string, string, string]);
  const run = (pyproject: string) => {
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src/pyproject.toml"), pyproject);
    const r = bash(["repin"], `cd "$DIR"\n${repins.map((r) => `repin ${r.join(" ")}`).join("\n")}`, { DIR: dir });
    return { ...r, text: readFileSync(join(dir, "src/pyproject.toml"), "utf8") };
  };
  const pins = (at: 1 | 2) => `dependencies = [\n  "certifi==${repins[0]![at]}",\n  "PyJWT[crypto]==${repins[1]![at]}",  # why\n  "Pillow==${repins[2]![at]}",\n]\n`;

  it("changes Hermes's own pins to the locked versions", () => {
    expect(repins.map((r) => r[0])).toEqual(["certifi", "PyJWT", "Pillow"]);
    for (const [name, , version] of repins) expect(LOCK).toMatch(new RegExp(`^${name}(\\[crypto\\])?==${version.replaceAll(".", "\\.")} `, "im"));
    expect(run(pins(1))).toMatchObject({ status: 0, text: pins(2) });
  });

  it("stops the build when Hermes pins something else", () => {
    expect(run(pins(2))).toMatchObject({ status: 1, out: expect.stringContaining("no longer pins certifi") });
  });
});

describe("releases", () => {
  const ready = () => bash(["release_ready"], "release_ready && echo ready || echo build").out.trim();

  it("reuses a release only when both its marker and its tree are there", () => {
    expect(ready()).toBe("build");
    addMarker(CURRENT, 1000);
    expect(ready()).toBe("build"); // an interrupted cleanup left the marker alone
    addTree(CURRENT);
    expect(ready()).toBe("ready");
    rmSync(join(opt, `${CURRENT}.complete`));
    expect(ready()).toBe("build");
    symlinkSync("/dev/null", join(opt, `${CURRENT}.complete`));
    expect(ready()).toBe("build");
  });

  it("removes the marker before the tree", () => {
    addTree(CURRENT);
    addMarker(CURRENT, 1000);
    // rm stops at the tree, as an interruption would.
    const r = bash(["drop_release"], 'rm() { case $1 in -rf) return 1 ;; esac; command rm "$@"; }\ndrop_release "$RELEASE" || echo interrupted');
    expect(r.out.trim()).toBe("interrupted");
    expect(readdirSync(opt)).toEqual([CURRENT]);
  });

  it("keeps the current release and the one used last before it, and removes the rest", () => {
    for (const [name, usedAt] of [[CURRENT, 4000], [OLD, 1000], [PREVIOUS, 2000]] as const) {
      addTree(name);
      addMarker(name, usedAt);
    }
    addTree(HALF); // never finished
    addMarker("eeeeeeeeeeee-py3.13.18-0123456789abcdef", 3000); // marker without a tree
    mkdirSync(join(opt, "someone-elses-directory"));
    const r = bash(["drop_release", "prune_releases"], "prune_releases");
    expect(r.status).toBe(0);
    expect(readdirSync(opt).sort()).toEqual([CURRENT, `${CURRENT}.complete`, PREVIOUS, `${PREVIOUS}.complete`, "someone-elses-directory"].sort());
    expect(bash(["drop_release", "prune_releases"], "prune_releases")).toEqual({ status: 0, out: "" });
  });

  it("prefers a release that passed verification over a newer one that did not", () => {
    for (const [name, builtAt] of [[CURRENT, 4000], [HALF, 3000], [PREVIOUS, 1000]] as const) {
      addTree(name);
      addMarker(name, builtAt);
    }
    // HALF was built and then failed verification; PREVIOUS ran until then.
    expect(bash(["mark_used"], `mark_used "$OPT/${PREVIOUS}"; mark_used "$RELEASE"; mark_used "$OPT/not-there"`).status).toBe(0);
    expect(bash(["drop_release", "prune_releases"], "prune_releases").out.trim()).toBe(`removed old release ${HALF}`);
    expect(readdirSync(opt).filter((name) => !name.endsWith(".complete") && !name.endsWith(".used")).sort()).toEqual([CURRENT, PREVIOUS].sort());
  });

  it("gives a changed build script a new build id", () => {
    const line = /BUILD_ID=\$\([^]*?cut -c1-16\)/.exec(SCRIPT)![0];
    const env = Object.fromEntries(["HERMES_COMMIT", "PY_URL", "PY_SHA256", "VOICE_URL", "VOICE_TGZ_SHA256", "VOICE_ONNX_SHA256", "VOICE_JSON_SHA256"].map((k) => [k, "x"]));
    const id = (script: string) => bash([], `${line}\necho "$BUILD_ID"`, { ...env, HERE: resolve("deploy/hermes-voice"), BUILD_SCRIPT: script }).out.trim();
    expect(id("one")).toMatch(/^[0-9a-f]{16}$/);
    expect(id("one")).not.toBe(id("two"));
    expect(SCRIPT).toContain('/bin/bash -euo pipefail -c "$BUILD_SCRIPT" "$RELEASE"');
  });
});

describe.skipIf(!HAS_TIMEOUT)("tailscale serve after a port change", () => {
  const SERVE = ["serve_off", "read_served", "serve_off_old", "serve_check"];
  const web = "/etc/hermes-voice/web";
  const page = (port: number, api: number, extra: Record<string, unknown> = {}) => ({
    TCP: { [port]: { HTTPS: true } },
    Web: { [`${DNS}:${port}`]: { Handlers: {
      "/": { Path: web },
      "/hermes": { Proxy: `http://${IP}:${api}/v1` },
      "/stt": { Proxy: `http://${IP}:8080/v1/audio/transcriptions` },
      ...extra,
    } } },
  });
  function serve(status: unknown, body: string, opts: { webPort?: number; port?: number; served?: string } = {}) {
    mkdirSync(join(dir, "bin"), { recursive: true });
    writeFileSync(join(dir, "status.json"), JSON.stringify(status));
    rmSync(join(dir, "log"), { force: true });
    writeFileSync(join(dir, "bin/tailscale"), `#!/bin/bash\nif [ "$2" = status ]; then cat "${dir}/status.json"; else echo "$*" >>"${dir}/log"; [ -n "\${STUCK:-}" ] || echo '{}' >"${dir}/status.json"; fi\n`);
    chmodSync(join(dir, "bin/tailscale"), 0o755);
    if (opts.served !== undefined) writeFileSync(join(dir, "served"), opts.served);
    const r = bash(SERVE, `read_served\n${body}`, {
      SERVED: join(dir, "served"), WEB: web, TS_IP: IP, TS_DNS: DNS, GATEWAY_PORT: "8080",
      WEB_PORT: String(opts.webPort ?? 8446), PORT: String(opts.port ?? 8642),
    });
    return { ...r, off: existsSync(join(dir, "log")) ? readFileSync(join(dir, "log"), "utf8").trim().split("\n") : [] };
  }
  const OFF_8446 = ["/hermes", "/stt", "/"].map((m) => `serve --https=8446 --set-path ${m} off`);

  it("turns off the page on the old port, with or without a record of the last install", () => {
    for (const served of [undefined, `8446 ${IP} 8642 8080\n`]) {
      expect(serve(page(8446, 8642), "serve_off_old", { webPort: 8447, served })).toMatchObject({ status: 0, out: "", off: OFF_8446 });
    }
  });

  it("does nothing when the port is unchanged", () => {
    expect(serve(page(8446, 8642), "serve_off_old").off).toEqual([]);
  });

  it("leaves the old port alone when it also holds someone else's entry", () => {
    const r = serve(page(8446, 8642, { "/other": { Proxy: "http://127.0.0.1:9" } }), "serve_off_old", { webPort: 8447 });
    expect(r.status).toBe(1);
    expect(r.out).toContain("/other");
    expect(r.off).toEqual([]);
  });

  it("lets go of the old port when someone else has taken it over", () => {
    const theirs = { TCP: { 8446: { HTTPS: true } }, Web: { [`${DNS}:8446`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:9" } } } } };
    expect(serve(theirs, "serve_off_old", { webPort: 8447 })).toMatchObject({ status: 0, off: [] });
  });

  it("reports that the old port is not clear, so that the record keeps it", () => {
    const r = serve(page(8446, 8642), "export STUCK=1\nserve_off_old || echo kept", { webPort: 8447 });
    expect(r.out).toContain("could not turn off");
    expect(r.out).toContain("kept");
    expect(SCRIPT).toMatch(/if serve_off_old; then\n  printf .*> "\$SERVED\.new"/);
  });

  it("recognises its own entries after the API port changed, but does not count them as served", () => {
    const status = page(8446, 8642);
    expect(serve(status, 'echo "[$(serve_check)]"', { port: 8643 }).out.trim()).toBe("[]");
    expect(serve(status, 'echo "[$(serve_check full)]"', { port: 8643 }).out.trim()).toBe("[missing:/hermes]");
    expect(serve(page(8446, 9999), 'echo "[$(serve_check)]"').out.trim()).toBe(`[${DNS}:8446/hermes]`);
  });

  it("does not stop on a damaged record, because remove must always work", () => {
    const r = serve(page(8446, 8642), "serve_off_old", { webPort: 8447, served: "garbage; rm -rf /" });
    expect(r.status).toBe(0);
    expect(r.out).toContain("damaged");
    expect(r.off).toEqual(OFF_8446);
  });
});

describe("verify file boundary (INFER-756)", () => {
  it("allows public /etc/gille-inference/attestations and eval-cpu/*.env while keeping eval-cpu/keys and other entries protected", () => {
    const root = join(dir, "root");
    mkdirSync(join(root, "etc/gille-inference/gateway"), { recursive: true });
    mkdirSync(join(root, "etc/gille-inference/attestations"), { recursive: true });
    mkdirSync(join(root, "etc/gille-inference/eval-cpu/keys"), { recursive: true });
    writeFileSync(join(root, "etc/gille-inference/eval-cpu/laya.env"), "MODEL=laya\n");
    symlinkSync("/etc/shadow", join(root, "etc/gille-inference/eval-cpu/link.env"));
    mkdirSync(join(root, "etc/gille-inference/eval-cpu/dir.env"), { recursive: true });
    writeFileSync(join(root, "etc/gille-inference/eval-cpu/unexpected.txt"), "secret\n");
    mkdirSync(join(root, "etc/gille-inference/new-unknown-dir"), { recursive: true });
    mkdirSync(join(root, "var/lib/gille-inference/gateway"), { recursive: true });
    mkdirSync(join(root, "var/lib/gille-inference/blind-context"), { recursive: true });
    mkdirSync(join(root, "var/lib/gille-inference/attestations"), { recursive: true });
    mkdirSync(join(root, "var/lib/gille-inference/eval-cpu"), { recursive: true });
    writeFileSync(join(root, "var/lib/gille-inference/gpu.lock"), "");

    const r = bash(
      ["collect_protected_paths"],
      `collect_protected_paths "$ROOT" | tr '\\0' '\\n' | sort`,
      { ROOT: root },
    );
    expect(r.status).toBe(0);
    const rel = r.out.trim().split("\n").map((p) => p.slice(root.length));
    expect(rel).toEqual([
      "/etc/gille-inference/eval-cpu/dir.env",
      "/etc/gille-inference/eval-cpu/keys",
      "/etc/gille-inference/eval-cpu/link.env",
      "/etc/gille-inference/eval-cpu/unexpected.txt",
      "/etc/gille-inference/gateway",
      "/etc/gille-inference/new-unknown-dir",
      "/var/lib/gille-inference/attestations",
      "/var/lib/gille-inference/eval-cpu",
      "/var/lib/gille-inference/gateway",
    ]);
  });

  it("fails closed when attestations or eval-cpu is a symlink or regular file", () => {
    const root = join(dir, "root-sym");
    mkdirSync(join(root, "etc/gille-inference"), { recursive: true });
    symlinkSync("/tmp", join(root, "etc/gille-inference/attestations"));
    writeFileSync(join(root, "etc/gille-inference/eval-cpu"), "not a dir\n");

    const r = bash(
      ["collect_protected_paths"],
      `collect_protected_paths "$ROOT" | tr '\\0' '\\n' | sort`,
      { ROOT: root },
    );
    expect(r.status).toBe(0);
    const rel = r.out.trim().split("\n").map((p) => p.slice(root.length));
    expect(rel).toEqual([
      "/etc/gille-inference/attestations",
      "/etc/gille-inference/eval-cpu",
    ]);
  });
});
