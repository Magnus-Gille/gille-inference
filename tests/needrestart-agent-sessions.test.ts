import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const CONF_DIR = "deploy/needrestart";
const CONFS = readdirSync(CONF_DIR)
  .filter((f) => f.endsWith(".conf"))
  .sort()
  .map((f) => join(CONF_DIR, f));

// Loads every conf.d file in lexical order the way needrestart 3.11 does, on top of two of its
// stock overrides, then applies its selection rule: the first matching regex in lexical order
// decides, default restart.
const HARNESS = `
use strict; use warnings;
our %nrconf = (override_rc => { qr(^dbus) => 0, qr(^gdm) => 0 });
my $count = shift @ARGV;
my @files = splice(@ARGV, 0, $count);
my @units = @ARGV;
for my $fn (@files) {
  eval do { local(@ARGV, $/) = $fn; <> };
  die "Error parsing $fn: $@" if $@;
}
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
  const r = spawnSync("perl", ["-e", HARNESS, String(CONFS.length), ...CONFS, ...units], { encoding: "utf8" });
  expect(r.stderr).toBe("");
  expect(r.status).toBe(0);
  return Object.fromEntries(
    r.stdout.trim().split("\n").map((line) => {
      const [unit = "", flag] = line.split(" ");
      return [unit, flag === "1"];
    }),
  );
}

describe("needrestart overrides for agent sessions, queue jobs and inference (INFER-681, INFER-682)", () => {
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

  it("leaves transient M5 queue jobs running while still restarting m5-jobd.service", () => {
    expect(
      restarts([
        "m5job-mariefred-01234567.service",
        "m5job-dronelab-abcdef01.service",
        "m5job-t-1234.service",
        "m5-jobd.service",
        "m5job.service",
        "m5job-.service",
      ]),
    ).toEqual({
      "m5job-mariefred-01234567.service": false,
      "m5job-dronelab-abcdef01.service": false,
      "m5job-t-1234.service": false,
      "m5-jobd.service": true,
      "m5job.service": true,
      "m5job-.service": true,
    });
  });

  it("leaves inference, evaluations, windows and renders running (INFER-681)", () => {
    const units = [
      "home-gateway.service",
      "llama-swap.service",
      "gille-eval-cpu@josev-2b.service",
      "gille-evals@run.service",
      "gille-evals-gw.service",
      "gille-evals-fetch.service",
      "canary-20261220t213000z.service",
      "gate-b-20261211t213622z.service",
      "roster-20261211t213622z.service",
      "gille-gpu-loom-1a2b.service",
      "krutrok-render-dispatch.service",
      "krutrok-render-ab12-s1.service",
      "krutrok-gpufence-ab12.service",
    ];
    expect(restarts(units)).toEqual(Object.fromEntries(units.map((u) => [u, false])));
  });

  it("still restarts everything else, and keeps the stock overrides", () => {
    expect(
      restarts([
        "ssh.service",
        "tailscaled.service",
        "m5-observe.service",
        "home-gateway-x.service",
        "gille-research-panel.service",
        "canary.service",
        "claude-rcx.service",
        "my-claude-rc.service",
        "dbus.service",
      ]),
    ).toEqual({
      "ssh.service": true,
      "tailscaled.service": true,
      "m5-observe.service": true,
      "home-gateway-x.service": true,
      "gille-research-panel.service": true,
      "canary.service": true,
      "claude-rcx.service": true,
      "my-claude-rc.service": true,
      "dbus.service": false,
    });
  });
});
