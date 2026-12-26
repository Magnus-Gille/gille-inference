import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = join(__dirname, "..", "deploy", "autonomy-notify.sh");
// A recognisable sentinel, not a credential: assembled so it never reads as a token literal.
const SENTINEL = ["notify", "sentinel", "543"].join("-");

// A stand-in curl on PATH: records its argv, the content of every `-H @file` header file, and
// the posted body, so the test sees exactly what a /proc/*/cmdline reader would see.
const STUB_CURL = `#!/usr/bin/env bash
out="$STUB_OUT"
printf '%s\\n' "$@" > "$out/argv"
: > "$out/headers"
prev=""
for arg in "$@"; do
  if [ "$prev" = "-H" ] && [ "\${arg#@}" != "$arg" ]; then cat "\${arg#@}" >> "$out/headers"; fi
  if [ "$prev" = "-H" ] && [ "\${arg#@}" = "$arg" ]; then printf '%s\\n' "$arg" >> "$out/headers"; fi
  prev="$arg"
done
cat > "$out/body"
`;

// A stand-in jq, so the test needs no jq on the developer's machine: it implements only the
// script's `jq -n --arg t <text> --argjson c <chat> '{chat_id:$c,text:$t}'` call.
const STUB_JQ = `#!${process.execPath}
const args = process.argv.slice(2);
const value = (flag, name) => { const i = args.findIndex((a, j) => a === flag && args[j + 1] === name); return args[i + 2]; };
process.stdout.write(JSON.stringify({ chat_id: JSON.parse(value("--argjson", "c")), text: value("--arg", "t") }) + "\\n");
`;

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

describe("deploy/autonomy-notify.sh (INFER-543)", () => {
  it("sends the bearer key as a header without putting it in curl's argv", () => {
    dir = mkdtempSync(join(tmpdir(), "autonomy-notify-"));
    const bin = join(dir, "bin");
    execFileSync("mkdir", ["-p", bin]);
    writeFileSync(join(bin, "curl"), STUB_CURL);
    chmodSync(join(bin, "curl"), 0o755);
    writeFileSync(join(bin, "jq"), STUB_JQ);
    chmodSync(join(bin, "jq"), 0o755);
    const envFile = join(dir, "env");
    writeFileSync(envFile, `RATATOSKR_SEND_API_KEY=${SENTINEL}\nRATATOSKR_OWNER_CHAT_ID=42\n`);

    execFileSync("bash", [SCRIPT], {
      input: '{"summary":"ok"}',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, GILLE_AUTONOMY_ENV_FILE: envFile, STUB_OUT: dir },
    });

    const argv = readFileSync(join(dir, "argv"), "utf8");
    expect(argv).not.toContain(SENTINEL);
    expect(argv).toContain("http://huginmunin:3034/api/send");
    const headers = readFileSync(join(dir, "headers"), "utf8");
    expect(headers).toContain(`Authorization: Bearer ${SENTINEL}`);
    expect(headers).toContain("content-type: application/json");
    const body = JSON.parse(readFileSync(join(dir, "body"), "utf8")) as { chat_id: number; text: string };
    expect(body).toEqual({ chat_id: 42, text: 'AUTONOMY[gille]: {"summary":"ok"}' });
  });

  it("falls back to /etc/gille-inference/gateway/gateway.env when legacy .env is absent (INFER-618)", () => {
    dir = mkdtempSync(join(tmpdir(), "autonomy-notify-fb-"));
    const bin = join(dir, "bin");
    execFileSync("mkdir", ["-p", bin]);
    writeFileSync(join(bin, "curl"), STUB_CURL);
    chmodSync(join(bin, "curl"), 0o755);
    writeFileSync(join(bin, "jq"), STUB_JQ);
    chmodSync(join(bin, "jq"), 0o755);
    const fallbackEnv = join(dir, "gateway.env");
    writeFileSync(fallbackEnv, `RATATOSKR_SEND_API_KEY=${SENTINEL}\nRATATOSKR_OWNER_CHAT_ID=7\n`);
    const rendered = join(dir, "notify.sh");
    const body = readFileSync(SCRIPT, "utf8")
      .replaceAll("@@REMOTE_DIR@@", join(dir, "nonexistent"))
      .replaceAll("/etc/gille-inference/gateway/gateway.env", fallbackEnv);
    writeFileSync(rendered, body);

    const env = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, STUB_OUT: dir };
    delete (env as Record<string, string | undefined>)["GILLE_AUTONOMY_ENV_FILE"];
    execFileSync("bash", [rendered], { input: '{"summary":"fb"}', env });

    const headers = readFileSync(join(dir, "headers"), "utf8");
    expect(headers).toContain(`Authorization: Bearer ${SENTINEL}`);
    expect(JSON.parse(readFileSync(join(dir, "body"), "utf8"))).toEqual({
      chat_id: 7,
      text: 'AUTONOMY[gille]: {"summary":"fb"}',
    });
  });

  it("fails clearly when no env file is readable (INFER-618)", () => {
    dir = mkdtempSync(join(tmpdir(), "autonomy-notify-miss-"));
    const rendered = join(dir, "notify.sh");
    const body = readFileSync(SCRIPT, "utf8")
      .replaceAll("@@REMOTE_DIR@@", join(dir, "missing-remote"))
      .replaceAll("/etc/gille-inference/gateway/gateway.env", join(dir, "missing-system.env"));
    writeFileSync(rendered, body);

    const env = { ...process.env };
    delete (env as Record<string, string | undefined>)["GILLE_AUTONOMY_ENV_FILE"];
    let stderr = "";
    try {
      execFileSync("bash", [rendered], { input: "{}", env, stdio: "pipe" });
      throw new Error("expected failure");
    } catch (err) {
      stderr = String((err as { stderr?: Buffer }).stderr ?? "");
    }
    expect(stderr).toContain("no readable env file");
    expect(stderr).toContain("missing-system.env");
  });

  it("does not fall back when explicit GILLE_AUTONOMY_ENV_FILE is unreadable (INFER-618)", () => {
    dir = mkdtempSync(join(tmpdir(), "autonomy-notify-explicit-"));
    const fallbackEnv = join(dir, "gateway.env");
    writeFileSync(fallbackEnv, `RATATOSKR_SEND_API_KEY=${SENTINEL}\nRATATOSKR_OWNER_CHAT_ID=7\n`);
    const rendered = join(dir, "notify.sh");
    const body = readFileSync(SCRIPT, "utf8")
      .replaceAll("@@REMOTE_DIR@@", join(dir, "missing-remote"))
      .replaceAll("/etc/gille-inference/gateway/gateway.env", fallbackEnv);
    writeFileSync(rendered, body);

    const missingExplicit = join(dir, "missing-explicit.env");
    let stderr = "";
    try {
      execFileSync("bash", [rendered], {
        input: "{}",
        env: { ...process.env, GILLE_AUTONOMY_ENV_FILE: missingExplicit },
        stdio: "pipe",
      });
      throw new Error("expected failure");
    } catch (err) {
      stderr = String((err as { stderr?: Buffer }).stderr ?? "");
    }
    expect(stderr).toContain("env file is not readable");
    expect(stderr).toContain(missingExplicit);
  });

  it("prefers legacy @@REMOTE_DIR@@/.env over fallback when both exist and var is unset (INFER-618)", () => {
    dir = mkdtempSync(join(tmpdir(), "autonomy-notify-both-"));
    const bin = join(dir, "bin");
    execFileSync("mkdir", ["-p", bin]);
    writeFileSync(join(bin, "curl"), STUB_CURL);
    chmodSync(join(bin, "curl"), 0o755);
    writeFileSync(join(bin, "jq"), STUB_JQ);
    chmodSync(join(bin, "jq"), 0o755);
    writeFileSync(join(dir, ".env"), `RATATOSKR_SEND_API_KEY=${SENTINEL}\nRATATOSKR_OWNER_CHAT_ID=11\n`);
    writeFileSync(join(dir, "gateway.env"), `RATATOSKR_SEND_API_KEY=other-key\nRATATOSKR_OWNER_CHAT_ID=99\n`);
    const rendered = join(dir, "notify.sh");
    const body = readFileSync(SCRIPT, "utf8")
      .replaceAll("@@REMOTE_DIR@@", dir)
      .replaceAll("/etc/gille-inference/gateway/gateway.env", join(dir, "gateway.env"));
    writeFileSync(rendered, body);

    const env = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, STUB_OUT: dir };
    delete (env as Record<string, string | undefined>)["GILLE_AUTONOMY_ENV_FILE"];
    execFileSync("bash", [rendered], { input: '{"summary":"legacy"}', env });

    expect(readFileSync(join(dir, "headers"), "utf8")).toContain(`Authorization: Bearer ${SENTINEL}`);
    expect(JSON.parse(readFileSync(join(dir, "body"), "utf8"))).toEqual({
      chat_id: 11,
      text: 'AUTONOMY[gille]: {"summary":"legacy"}',
    });
  });

  it.each([[200, 0], [401, 22]])("with the real curl, HTTP %i exits %i and never prints the key (INFER-618)", async (status, code) => {
    dir = mkdtempSync(join(tmpdir(), "autonomy-notify-http-"));
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "jq"), STUB_JQ);
    chmodSync(join(bin, "jq"), 0o755);
    const envFile = join(dir, "env");
    writeFileSync(envFile, `RATATOSKR_SEND_API_KEY=${SENTINEL}\nRATATOSKR_OWNER_CHAT_ID=42\n`);
    const server = createServer((req, res) => {
      req.resume().on("end", () => { res.statusCode = status; res.end("{}"); });
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    try {
      const rendered = join(dir, "notify.sh");
      const port = (server.address() as AddressInfo).port;
      writeFileSync(rendered, readFileSync(SCRIPT, "utf8").replace("http://huginmunin:3034", `http://127.0.0.1:${port}`));
      const { exit, out } = await new Promise<{ exit: number | null; out: string }>((ok) => {
        const p = spawn("bash", [rendered], {
          env: { PATH: `${bin}:${process.env.PATH ?? ""}`, GILLE_AUTONOMY_ENV_FILE: envFile, no_proxy: "*" },
        });
        let text = "";
        p.stdout.on("data", (d) => (text += d));
        p.stderr.on("data", (d) => (text += d));
        p.on("close", (c) => ok({ exit: c, out: text }));
        p.stdin.end('{"summary":"ok"}');
      });
      expect(exit).toBe(code);
      if (status === 401) expect(out).toContain("401");
      expect(out).not.toContain(SENTINEL);
    } finally {
      await new Promise<void>((ok) => server.close(() => ok()));
    }
  });
});
