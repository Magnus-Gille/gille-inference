import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const CONF = "deploy/needrestart/90-agent-sessions.conf";

// Loads the file the way needrestart 3.11 loads conf.d, on top of two of its stock overrides, then
// applies its selection rule: the first matching regex in lexical order decides, default restart.
const HARNESS = `
use strict; use warnings;
our %nrconf = (override_rc => { qr(^dbus) => 0, qr(^gdm) => 0 });
my $fn = shift @ARGV;
my @units = @ARGV;
eval do { local(@ARGV, $/) = $fn; <> };
die "Error parsing $fn: $@" if $@;
for my $rc (@units) {
  my $restart = 1;
  for my $re (sort keys %{$nrconf{override_rc}}) {
    next unless $rc =~ /$re/;
    $restart = $nrconf{override_rc}->{$re};
    last;
  }
  print "$rc $restart\\n";
}
`;

function restarts(units: string[]): Record<string, boolean> {
  const r = spawnSync("perl", ["-e", HARNESS, CONF, ...units], { encoding: "utf8" });
  expect(r.stderr).toBe("");
  expect(r.status).toBe(0);
  return Object.fromEntries(
    r.stdout.trim().split("\n").map((line) => {
      const [unit = "", flag] = line.split(" ");
      return [unit, flag === "1"];
    }),
  );
}

describe("needrestart override for agent sessions (INFER-681)", () => {
  it("leaves every agent unit and its guard running after a package upgrade", () => {
    const units = [
      "agy-rc-mariefred.service",
      "agy-rc-mariefred-guard.service",
      "claude-rc.service",
      "claude-rc-dronelab.service",
      "claude-rc-dronelab-guard.service",
      "claude-rc-sagascript.service",
    ];
    expect(restarts(units)).toEqual(Object.fromEntries(units.map((u) => [u, false])));
  });

  it("still restarts everything else, and keeps the stock overrides", () => {
    expect(
      restarts([
        "ssh.service",
        "home-gateway.service",
        "llama-swap.service",
        "claude-rcx.service",
        "my-claude-rc.service",
        "dbus.service",
      ]),
    ).toEqual({
      "ssh.service": true,
      "home-gateway.service": true,
      "llama-swap.service": true,
      "claude-rcx.service": true,
      "my-claude-rc.service": true,
      "dbus.service": false,
    });
  });
});
