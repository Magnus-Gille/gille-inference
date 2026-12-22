import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const README = readFileSync(join(__dirname, "..", "deploy", "README.md"), "utf8");

describe("deploy/README.md keys CLI wrapper (INFER-598)", () => {
  it("documents systemd-run gwcli and the nsenter + runuser wrapper form", () => {
    expect(README).toContain("gwcli() { sudo systemd-run");
    expect(README).toContain('exec nsenter -t "$pid" -m -- sh -c');
    expect(README).toContain("/usr/sbin/runuser -u gille-gateway --");
    expect(README).toContain(". /etc/gille-inference/gateway/gateway.env");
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
