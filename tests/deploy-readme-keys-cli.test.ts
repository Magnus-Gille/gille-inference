import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const README = readFileSync(join(__dirname, "..", "deploy", "README.md"), "utf8");
const PROVISION = readFileSync(join(__dirname, "..", "client", "m5-provision.mjs"), "utf8");
const ROOT_SCRIPT = readFileSync(join(__dirname, "..", "src", "homeserver", "op", "root-script.ts"), "utf8");

describe("deploy/README.md keys CLI wrapper (INFER-598)", () => {
  it("documents systemd-run gwcli and keeps the nsenter + runuser core in sync", () => {
    expect(README).toContain("gwcli() { sudo systemd-run");
    expect(README).toContain('exec nsenter -t "$pid" -m -- sh -c');
    for (const token of [
      ". /etc/gille-inference/gateway/gateway.env",
      "cd /home/magnus/home-server-eval",
      "/usr/sbin/runuser -u gille-gateway --",
      "/home/magnus/home-server-eval/node_modules/.bin/tsx src/homeserver/cli.ts",
    ]) {
      expect(README).toContain(token);
      expect(PROVISION).toContain(token);
      expect(ROOT_SCRIPT).toContain(token);
    }
    // Hugin's M5_GATEWAY_CLI_WRAPPER is single-line, whitespace-split, and appends `keys` itself.
    expect(README).toContain("M5_GATEWAY_CLI_WRAPPER");
    expect(README).toContain("single-line");
    expect(README).toContain("splits it on whitespace");
    expect(README).toContain("appends\n`keys <action> ...` itself");
  });

  it("never documents direct sudo -u gille-gateway invoking tsx outside systemd-run/nsenter", () => {
    expect(README).not.toMatch(/sudo\s+-u\s+gille-gateway\b[^\n]*tsx/);
  });

  it("documents GILLE_AUTONOMY_ENV_FILE and /etc/gille-inference/gateway/gateway.env (INFER-618)", () => {
    expect(README).toContain("GILLE_AUTONOMY_ENV_FILE");
    expect(README).toContain("ROUTING_LIFECYCLE_ADMIN_KEY");
    expect(README).toContain("add the printed key to /etc/gille-inference/gateway/gateway.env");
  });
});
