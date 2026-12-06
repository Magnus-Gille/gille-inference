import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
});
