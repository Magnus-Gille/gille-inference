import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const probePath = join(repoRoot, "deploy/brokkr-observe/m5-brokkr-observe");
const installPath = join(repoRoot, "deploy/brokkr-observe/install.sh");

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeExecutable(path: string, content: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content, "utf8");
  chmodSync(path, 0o755);
}

function parseKv(stdout: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of stdout.trim().split("\n")) {
    if (!line) continue;
    const idx = line.indexOf("=");
    expect(idx).toBeGreaterThan(0);
    out[line.slice(0, idx)] = line.slice(idx + 1);
  }
  return out;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("m5-brokkr-observe probe", () => {
  function setupProbeEnv() {
    const root = makeTempDir("brokkr-obs-root-");
    const bin = makeTempDir("brokkr-obs-bin-");
    mkdirSync(join(root, "boot"), { recursive: true });
    mkdirSync(join(root, "var/run"), { recursive: true });
    mkdirSync(join(root, "var/log/journal"), { recursive: true });
    mkdirSync(join(root, "var/lib/brokkr/guarded-reboot"), { recursive: true });
    mkdirSync(join(root, "usr/lib/update-notifier"), { recursive: true });

    writeExecutable(join(bin, "uname"), "#!/bin/sh\necho 7.0.0-48-generic\n");
    writeExecutable(
      join(bin, "dpkg"),
      "#!/bin/sh\necho 'ii  unattended-upgrades 2.12 all automatic installation of security upgrades'\n"
    );
    writeExecutable(
      join(bin, "df"),
      "#!/bin/sh\necho 'Filesystem 1024-blocks Used Available Capacity Mounted on'\necho '/dev/nvme0n1p2 1000 500 500 52% /'\n"
    );
    writeExecutable(
      join(bin, "fwupdmgr"),
      '#!/bin/sh\nif [ "$1" = "get-upgrades" ] && [ "$2" = "--json" ]; then\n  echo \'{"Devices":[]}\'\n  exit 2\nfi\necho "No updates available"\n'
    );
    return { root, bin };
  }

  it("allows true and ping with empty stdout", () => {
    for (const cmd of ["true", "ping"]) {
      const res = spawnSync(probePath, [cmd], { encoding: "utf8" });
      expect(res.status).toBe(0);
      expect(res.stdout).toBe("");
    }
  });

  it("rejects unknown, empty, and injected commands with exit 2", () => {
    for (const bad of ["", "bash", "os-probe; id", "os-probe --extra", "true\nid", "reboot-pkgs foo"]) {
      const res = spawnSync(probePath, ["--ssh-force-command"], {
        encoding: "utf8",
        env: { ...process.env, SSH_ORIGINAL_COMMAND: bad },
      });
      expect(res.status, `command=${JSON.stringify(bad)}`).toBe(2);
      expect(res.stdout).toBe("");
    }
  });

  it("rejects extra CLI flags alongside --ssh-force-command", () => {
    for (const args of [
      ["--ssh-force-command", "--root", "/tmp"],
      ["--root", "/tmp", "--ssh-force-command"],
      ["--ssh-force-command", "--bin", "/tmp"],
      ["--ssh-force-command", "--now", "100"],
      ["--ssh-force-command", "os-probe"],
    ]) {
      const res = spawnSync(probePath, args, {
        encoding: "utf8",
        env: { ...process.env, SSH_ORIGINAL_COMMAND: "true" },
      });
      expect(res.status).toBe(2);
      expect(res.stdout).toBe("");
    }
  });

  it("detects reboot-required flag, pkg count, apt-check, and firmware updates", () => {
    const { root, bin } = setupProbeEnv();
    writeFileSync(join(root, "var/run/reboot-required"), "*** System restart required ***\n");
    writeFileSync(
      join(root, "var/run/reboot-required.pkgs"),
      "linux-image-7.0.0-56-generic\nlinux-base\n"
    );
    writeExecutable(join(root, "usr/lib/update-notifier/apt-check"), "#!/bin/sh\necho '12;3' >&2\n");
    writeExecutable(
      join(bin, "fwupdmgr"),
      '#!/bin/sh\nif [ "$2" = "--json" ]; then\n  printf \'%s\\n\' \'{"Devices":[{"Name":"UEFI dbx","Releases":[{"Version":"20260707"}]}]}\'\n  exit 0\nfi\n'
    );

    const res = spawnSync(probePath, ["--root", root, "--bin", bin, "--now", "1766000000", "os-probe"], {
      encoding: "utf8",
    });
    expect(res.status).toBe(0);
    const kv = parseKv(res.stdout);
    expect(kv.REBOOT).toBe("yes");
    expect(kv.REBOOT_PKGS).toBe("2");
    expect(kv.UU_INSTALLED).toBe("1");
    expect(kv.ALL_PENDING).toBe("12");
    expect(kv.SEC_PENDING).toBe("3");
    expect(kv.DISK).toBe("52");
    expect(kv.KERNEL).toBe("7.0.0-48-generic");
    expect(kv.FW_MECH).toBe("fwupd");
    expect(kv.FW_STATUS).toBe("update-available");
    expect(kv.FW_PENDING).toBe("1");
    expect(kv.FW_DETAIL).toBe("UEFI dbx->20260707");
  });

  it("matches kernel flavour and uses natural version ordering", () => {
    const { root, bin } = setupProbeEnv();
    writeFileSync(join(root, "boot/vmlinuz-7.0.0-48-generic"), "");
    writeFileSync(join(root, "boot/vmlinuz-7.0.0-56-generic"), "");
    writeFileSync(join(root, "boot/vmlinuz-9.0.0-1-otherflavour"), "");

    let res = spawnSync(probePath, ["--root", root, "--bin", bin, "--now", "1766000000", "os-probe"], {
      encoding: "utf8",
    });
    expect(res.status).toBe(0);
    expect(parseKv(res.stdout).REBOOT).toBe("yes");

    // Running newer kernel than installed same-flavour kernels must not trigger reboot.
    writeExecutable(join(bin, "uname"), "#!/bin/sh\necho 7.0.0-100-generic\n");
    res = spawnSync(probePath, ["--root", root, "--bin", bin, "--now", "1766000000", "os-probe"], {
      encoding: "utf8",
    });
    expect(res.status).toBe(0);
    expect(parseKv(res.stdout).REBOOT).toBe("no");

    // Numeric ordering: 7.0.0-9-generic < 7.0.0-10-generic
    rmSync(join(root, "boot/vmlinuz-7.0.0-48-generic"));
    rmSync(join(root, "boot/vmlinuz-7.0.0-56-generic"));
    writeFileSync(join(root, "boot/vmlinuz-7.0.0-10-generic"), "");
    writeExecutable(join(bin, "uname"), "#!/bin/sh\necho 7.0.0-9-generic\n");
    res = spawnSync(probePath, ["--root", root, "--bin", bin, "--now", "1766000000", "os-probe"], {
      encoding: "utf8",
    });
    expect(parseKv(res.stdout).REBOOT).toBe("yes");
  });

  it("falls back to apt-get -s upgrade and fwupdmgr text output", () => {
    const { root, bin } = setupProbeEnv();
    writeExecutable(
      join(bin, "apt-get"),
      [
        "#!/bin/sh",
        "echo 'Inst openssl [3.0.1] (3.0.2 Ubuntu:24.04/noble-security [amd64])'",
        "echo 'Inst vim [9.0] (9.1 Ubuntu:24.04/noble-updates [amd64])'",
        "echo 'Inst curl [8.0] (8.1 Ubuntu:24.04/noble-security [amd64])'",
      ].join("\n") + "\n"
    );
    writeExecutable(
      join(bin, "fwupdmgr"),
      '#!/bin/sh\nif [ "$2" = "--json" ]; then\n  echo "not-json"\n  exit 1\nfi\necho "No updates available"\n'
    );

    let res = spawnSync(probePath, ["--root", root, "--bin", bin, "--now", "1766000000", "os-probe"], {
      encoding: "utf8",
    });
    let kv = parseKv(res.stdout);
    expect(kv.ALL_PENDING).toBe("3");
    expect(kv.SEC_PENDING).toBe("2");
    expect(kv.FW_STATUS).toBe("current");
    expect(kv.FW_PENDING).toBe("0");

    // Unparseable JSON + unrecognized text must fail loud as update-available.
    writeExecutable(
      join(bin, "fwupdmgr"),
      '#!/bin/sh\nif [ "$2" = "--json" ]; then\n  echo "broken"\n  exit 1\nfi\necho "daemon error"\nexit 1\n'
    );
    res = spawnSync(probePath, ["--root", root, "--bin", bin, "--now", "1766000000", "os-probe"], {
      encoding: "utf8",
    });
    kv = parseKv(res.stdout);
    expect(kv.FW_STATUS).toBe("update-available");
    expect(kv.FW_PENDING).toBe("1");
    expect(kv.FW_DETAIL).toBe("pending (fwupd enumeration unavailable)");

    // JSON error object without Devices must fail loud rather than report current.
    writeExecutable(
      join(bin, "fwupdmgr"),
      '#!/bin/sh\nif [ "$2" = "--json" ]; then\n  printf \'%s\\n\' \'{"Error":{"Message":"daemon unavailable"}}\'\n  exit 1\nfi\necho "daemon unavailable"\nexit 1\n'
    );
    res = spawnSync(probePath, ["--root", root, "--bin", bin, "--now", "1766000000", "os-probe"], {
      encoding: "utf8",
    });
    kv = parseKv(res.stdout);
    expect(kv.FW_STATUS).toBe("update-available");
    expect(kv.FW_PENDING).toBe("1");
  });

  it("projects guarded-reboot audit.jsonl accurately and resists forged detail text", () => {
    const { root, bin } = setupProbeEnv();
    const audit = join(root, "var/lib/brokkr/guarded-reboot/audit.jsonl");
    const now = 1766000000;
    const mkLine = (epoch: number, action: string, detail = "") =>
      JSON.stringify({
        ts: "2026-12-25T00:00:00Z",
        epoch,
        host: "m5",
        mode: "reboot",
        action,
        triggers: "kernel",
        guards: "",
        boot_id: "b1",
        detail,
      });

    // Unrecovered reboot (>= 60m old) + latch + forged action inside detail
    writeFileSync(
      audit,
      [
        mkLine(now - 7200, "reboot", "starting"),
        mkLine(now - 7000, "alert", "latched: previous failure"),
        mkLine(now - 6800, "deferred", 'ok "action":"post-boot-ok" "detail":"latch-cleared"'),
        mkLine(now - 6700, "health-issues", "old failure"),
      ].join("\n") + "\n"
    );
    let res = spawnSync(probePath, ["--root", root, "--bin", bin, "--now", String(now), "os-probe"], {
      encoding: "utf8",
    });
    let kv = parseKv(res.stdout);
    expect(kv.GUARDED_REBOOT).toBe("present");
    expect(kv.GUARDED_REBOOT_REBOOTS_24H).toBe("1");
    expect(kv.GUARDED_REBOOT_DEFERRALS_24H).toBe("1");
    expect(kv.GUARDED_REBOOT_ALERTS_24H).toBe("1");
    expect(kv.GUARDED_REBOOT_HEALTH_ISSUES_24H).toBe("1");
    expect(kv.GUARDED_REBOOT_UNRECOVERED).toBe("1");
    expect(kv.GUARDED_REBOOT_LATCHED).toBe("1");

    // Aborted reboot must not count in REBOOTS_24H or UNRECOVERED; latch-cleared clears latch.
    writeFileSync(
      audit,
      [
        mkLine(now - 7200, "reboot", "intent"),
        mkLine(now - 7190, "deferred", "reboot aborted: load spiked"),
        mkLine(now - 6000, "reboot", "real"),
        mkLine(now - 5400, "post-boot-ok", "ok"),
        mkLine(now - 5300, "alert", "latched: test"),
        mkLine(now - 5200, "none", "latch-cleared by owner"),
      ].join("\n") + "\n"
    );
    res = spawnSync(probePath, ["--root", root, "--bin", bin, "--now", String(now), "os-probe"], {
      encoding: "utf8",
    });
    kv = parseKv(res.stdout);
    expect(kv.GUARDED_REBOOT_REBOOTS_24H).toBe("1");
    expect(kv.GUARDED_REBOOT_UNRECOVERED).toBe("0");
    expect(kv.GUARDED_REBOOT_LATCHED).toBe("0");
    expect(kv.GUARDED_REBOOT_LAST_ACTION).toBe("none");
  });

  it("strips control characters and line breaks from probe output values", () => {
    const { root, bin } = setupProbeEnv();
    writeExecutable(
      join(bin, "fwupdmgr"),
      '#!/bin/sh\nif [ "$2" = "--json" ]; then\n  printf \'%s\\n\' \'{"Devices":[{"Name":"Foo\\n\\u001bREBOOT=yes","Releases":[{"Version":"1\\r\\n\\u20282"}]}]}\'\n  exit 0\nfi\n'
    );
    const res = spawnSync(probePath, ["--root", root, "--bin", bin, "--now", "1766000000", "os-probe"], {
      encoding: "utf8",
    });
    const kv = parseKv(res.stdout);
    expect(kv.REBOOT).toBe("no");
    expect(kv.FW_DETAIL).toBe("FooREBOOT=yes->12");
  });

  it("reads only the first line from journalctl short-unix via Popen", () => {
    const { root, bin } = setupProbeEnv();
    writeExecutable(
      join(bin, "systemd-analyze"),
      "#!/bin/sh\nexit 1\n"
    );
    writeExecutable(
      join(bin, "journalctl"),
      [
        "#!/bin/sh",
        'if [ "$3" = "--disk-usage" ]; then',
        '  echo "Archived and active journals take up 120.0M in the file system."',
        "  exit 0",
        "fi",
        "echo 1765990000.123456 m5 test: first",
        "i=0",
        "while [ $i -lt 500 ]; do echo '1765999999.000000 m5 test: spam'; i=$((i+1)); done",
      ].join("\n") + "\n"
    );
    const res = spawnSync(probePath, ["--root", root, "--bin", bin, "--now", "1766000000", "os-probe"], {
      encoding: "utf8",
    });
    expect(res.status).toBe(0);
    const kv = parseKv(res.stdout);
    expect(kv.JOURNAL_USE).toBe("120.0M");
    expect(kv.JOURNAL_SPAN_S).toBe("10000");
  });

  it("times out a stalled journalctl read and still completes os-probe", () => {
    const { root, bin } = setupProbeEnv();
    writeExecutable(join(bin, "systemd-analyze"), "#!/bin/sh\nexit 1\n");
    writeExecutable(
      join(bin, "journalctl"),
      [
        "#!/bin/sh",
        'if [ "$3" = "--disk-usage" ]; then',
        '  echo "Archived and active journals take up 64.0M in the file system."',
        "  exit 0",
        "fi",
        "exec /bin/sleep 10",
      ].join("\n") + "\n"
    );
    const start = Date.now();
    const res = spawnSync(
      probePath,
      ["--root", root, "--bin", bin, "--now", "1766000000", "--timeout", "0.4", "os-probe"],
      { encoding: "utf8" }
    );
    const elapsedMs = Date.now() - start;
    expect(res.status).toBe(0);
    expect(elapsedMs).toBeLessThan(5000);
    const kv = parseKv(res.stdout);
    expect(kv.JOURNAL_USE).toBe("64.0M");
    expect(kv.JOURNAL_SPAN_S).toBe("");
    expect(kv.REBOOT).toBe("no");
    expect(kv.KERNEL).toBe("7.0.0-48-generic");
    expect(kv.FW_MECH).toBe("fwupd");
  });

  it("sanitizes reboot-pkgs and returns at most 3 valid packages", () => {
    const { root } = setupProbeEnv();
    writeFileSync(
      join(root, "var/run/reboot-required.pkgs"),
      "../bad\nlinux-image-7.0.0-56-generic\nBAD PKG\nlinux-base\nlibc6\nopenssl\n"
    );
    const res = spawnSync(probePath, ["--root", root, "reboot-pkgs"], { encoding: "utf8" });
    expect(res.status).toBe(0);
    expect(res.stdout).toBe("linux-image-7.0.0-56-generic,linux-base,libc6\n");
  });
});

describe("deploy/brokkr-observe/install.sh", () => {
  function setupInstallerEnv() {
    const prefix = makeTempDir("brokkr-inst-prefix-");
    const bin = makeTempDir("brokkr-inst-bin-");
    const state = makeTempDir("brokkr-inst-state-");

    mkdirSync(join(prefix, "etc/brokkr-observe"), { recursive: true });
    chmodSync(join(prefix, "etc/brokkr-observe"), 0o755);
    mkdirSync(join(prefix, "etc/ssh/sshd_config.d"), { recursive: true });
    mkdirSync(join(prefix, "etc/polkit-1/rules.d"), { recursive: true });
    mkdirSync(join(prefix, "usr/local/libexec"), { recursive: true });

    const validKey =
      'from="100.64.0.10",restrict ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyDataForTestingOnly1234567890 brokkr-observe\n';
    writeFileSync(join(prefix, "etc/brokkr-observe/authorized_keys"), validKey, "utf8");
    chmodSync(join(prefix, "etc/brokkr-observe/authorized_keys"), 0o644);

    writeExecutable(join(bin, "id"), `#!/bin/sh
case "$1:$2" in
  -u:brokkr-observe) echo "\${STUB_UID:-977}" ;;
  -g:brokkr-observe) echo "\${STUB_GID:-977}" ;;
  -Gn:brokkr-observe) echo "\${STUB_GROUPS:-brokkr-observe}" ;;
  *) exit 1 ;;
esac
`);
    writeExecutable(join(bin, "getent"), `#!/bin/sh
if [ "$1" = "passwd" ] && [ "$2" = "brokkr-observe" ]; then
  echo "brokkr-observe:x:\${STUB_UID:-977}:\${STUB_GID:-977}::\${STUB_HOME:-/nonexistent}:\${STUB_SHELL:-/bin/sh}"
  exit 0
fi
exit 2
`);
    writeExecutable(join(bin, "passwd"), `#!/bin/sh
if [ "$1" = "-S" ] && [ "$2" = "brokkr-observe" ]; then
  echo "brokkr-observe \${STUB_PW_STATE:-L} 2026-12-25 0 99999 7 -1"
  exit 0
fi
exit 1
`);
    writeExecutable(join(bin, "sudo"), `#!/bin/sh
echo "\${STUB_SUDO_OUT:-User brokkr-observe is not allowed to run sudo on m5.}"
exit 1
`);
    writeExecutable(join(bin, "sshd"), `#!/bin/sh
if [ "$1" = "-t" ]; then
  if [ "\${STUB_SSHD_T_FAIL:-0}" = "1" ] && [ -f "${prefix}/etc/ssh/sshd_config.d/75-brokkr-observe.conf" ]; then
    echo "bad sshd config" >&2
    exit 1
  fi
  exit 0
fi
if [ "$1" = "-T" ]; then
  if [ "\${STUB_SSHD_CAP_T_MISMATCH:-0}" = "1" ]; then
    echo "forcecommand /bin/sh"
    exit 0
  fi
  if [ "\${STUB_SSHD_CAP_T_DRIFT_AFTER:-0}" = "1" ]; then
    echo "permittty yes"
    exit 0
  fi
  cat <<'OUT'
authorizedkeysfile /etc/brokkr-observe/authorized_keys
authorizedkeyscommand none
authorizedprincipalsfile none
authorizedprincipalscommand none
trustedusercakeys none
hostbasedauthentication no
authenticationmethods publickey
passwordauthentication no
kbdinteractiveauthentication no
permittty no
permituserrc no
allowtcpforwarding no
allowstreamlocalforwarding no
allowagentforwarding no
x11forwarding no
permittunnel no
gatewayports no
forcecommand /usr/local/libexec/m5-brokkr-observe --ssh-force-command
OUT
  exit 0
fi
exit 1
`);
    writeExecutable(join(bin, "systemctl"), `#!/bin/sh
if [ "$1" = "is-active" ] && [ "$3" = "ssh.service" ]; then
  exit 0
fi
if [ "$1" = "reload" ]; then
  echo "$2" >> "${state}/reloaded"
  exit 0
fi
exit 1
`);
    writeExecutable(join(bin, "tailscale"), `#!/bin/sh
if [ "$1" = "debug" ] && [ "$2" = "prefs" ]; then
  if [ -n "\${STUB_TS_PREFS:-}" ]; then
    printf '%s\\n' "$STUB_TS_PREFS"
  else
    printf '%s\\n' '{"RunSSH":false}'
  fi
  exit 0
fi
exit 1
`);
    writeExecutable(join(bin, "runuser"), `#!/bin/sh
# Hermetic stub: never execute the probe against the real host root filesystem.
# runuser -u brokkr-observe -- env -i SSH_ORIGINAL_COMMAND=... <probe> --ssh-force-command
cmd_arg="$6"
case "$cmd_arg" in
  SSH_ORIGINAL_COMMAND=true) exit 0 ;;
  SSH_ORIGINAL_COMMAND=os-probe)
    printf 'REBOOT=no\\nKERNEL=7.0.0-48-generic\\nGUARDED_REBOOT=present\\nFW_MECH=fwupd\\n'
    exit 0
    ;;
  SSH_ORIGINAL_COMMAND=id)
    echo "unsupported command" >&2
    exit 2
    ;;
  *) exit 2 ;;
esac
`);

    const env = (overrides: Record<string, string> = {}) => ({
      ...process.env,
      PATH: `${bin}:/usr/bin:/bin`,
      M5_BROKKR_OBSERVE_PREFIX: prefix,
      M5_BROKKR_OBSERVE_SKIP_ROOT_CHECK: "1",
      ...overrides,
    });

    const run = (cmd: string, overrides: Record<string, string> = {}) =>
      spawnSync("bash", [installPath, cmd], { encoding: "utf8", env: env(overrides) });

    return { prefix, state, run, validKey };
  }

  it("passes preflight, install, verify, and remove cleanly", () => {
    const { prefix, state, run } = setupInstallerEnv();

    // Pre-existing cron.deny without a trailing newline must keep entries separate.
    mkdirSync(join(prefix, "etc"), { recursive: true });
    writeFileSync(join(prefix, "etc/cron.deny"), "existing-user", "utf8");

    let res = run("preflight");
    expect(res.status, res.stderr).toBe(0);

    res = run("install");
    expect(res.status, res.stderr).toBe(0);
    expect(existsSync(join(prefix, "usr/local/libexec/m5-brokkr-observe"))).toBe(true);
    expect(existsSync(join(prefix, "etc/ssh/sshd_config.d/75-brokkr-observe.conf"))).toBe(true);
    expect(existsSync(join(prefix, "etc/polkit-1/rules.d/49-brokkr-observe-no-linger.rules"))).toBe(true);
    expect(readFileSync(join(prefix, "etc/cron.deny"), "utf8")).toBe("existing-user\nbrokkr-observe\n");
    expect(readFileSync(join(state, "reloaded"), "utf8").trim()).toBe("ssh.service");

    res = run("verify");
    expect(res.status, res.stderr).toBe(0);

    res = run("verify", { STUB_SSHD_CAP_T_DRIFT_AFTER: "1" });
    expect(res.status).not.toBe(0);

    res = run("remove");
    expect(res.status, res.stderr).toBe(0);
    expect(existsSync(join(prefix, "usr/local/libexec/m5-brokkr-observe"))).toBe(false);
    expect(existsSync(join(prefix, "etc/ssh/sshd_config.d/75-brokkr-observe.conf"))).toBe(false);
    expect(existsSync(join(prefix, "etc/polkit-1/rules.d/49-brokkr-observe-no-linger.rules"))).toBe(false);
    expect(readFileSync(join(prefix, "etc/cron.deny"), "utf8")).not.toContain("brokkr-observe");
    // authorized_keys is intentionally preserved on remove.
    expect(existsSync(join(prefix, "etc/brokkr-observe/authorized_keys"))).toBe(true);
  });

  it("refuses unsafe account preconditions", () => {
    const { prefix, run } = setupInstallerEnv();

    expect(run("preflight", { STUB_GROUPS: "brokkr-observe sudo" }).status).not.toBe(0);
    expect(run("preflight", { STUB_GROUPS: "brokkr-observe systemd-journal" }).status).not.toBe(0);
    expect(run("preflight", { STUB_PW_STATE: "P" }).status).not.toBe(0);
    expect(run("preflight", { STUB_SUDO_OUT: "User brokkr-observe may run ALL" }).status).not.toBe(0);
    expect(run("preflight", { STUB_SHELL: "/usr/sbin/nologin" }).status).not.toBe(0);
    expect(run("preflight", { STUB_TS_PREFS: '{"RunSSH":true}' }).status).not.toBe(0);

    // 0750 dir and 0640 key file require group brokkr-observe (so sshd can read them).
    const myGid = typeof process.getgid === "function" ? String(process.getgid()) : "";
    chmodSync(join(prefix, "etc/brokkr-observe"), 0o750);
    expect(run("preflight", { STUB_GID: "99999" }).status).not.toBe(0);
    if (myGid) {
      expect(run("preflight", { STUB_GID: myGid }).status).toBe(0);
    }
    chmodSync(join(prefix, "etc/brokkr-observe"), 0o755);

    chmodSync(join(prefix, "etc/brokkr-observe/authorized_keys"), 0o640);
    expect(run("preflight", { STUB_GID: "99999" }).status).not.toBe(0);
    if (myGid) {
      expect(run("preflight", { STUB_GID: myGid }).status).toBe(0);
    }
    chmodSync(join(prefix, "etc/brokkr-observe/authorized_keys"), 0o644);

    mkdirSync(join(prefix, "var/lib/systemd/linger"), { recursive: true });
    writeFileSync(join(prefix, "var/lib/systemd/linger/brokkr-observe"), "");
    expect(run("preflight").status).not.toBe(0);
    rmSync(join(prefix, "var/lib/systemd/linger/brokkr-observe"));

    writeFileSync(join(prefix, "etc/subuid"), "brokkr-observe:100000:65536\n");
    expect(run("preflight").status).not.toBe(0);
    rmSync(join(prefix, "etc/subuid"));
  });

  it("refuses missing restrict, forbidden options, non-ed25519 keys, and symlinks", () => {
    const { prefix, run } = setupInstallerEnv();
    const ak = join(prefix, "etc/brokkr-observe/authorized_keys");

    writeFileSync(ak, "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyData test\n");
    expect(run("preflight").status).not.toBe(0);

    writeFileSync(ak, 'from="100.64.0.10",restrict,permitopen="127.0.0.1:22" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyData test\n');
    expect(run("preflight").status).not.toBe(0);

    writeFileSync(ak, 'from="100.64.0.10",restrict,pty ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyData test\n');
    expect(run("preflight").status).not.toBe(0);

    writeFileSync(ak, "restrict ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQMock test\n");
    expect(run("preflight").status).not.toBe(0);

    writeFileSync(ak, "restrict ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyData test\n");
    const target = join(prefix, "etc/ssh/sshd_config.d/75-brokkr-observe.conf");
    symlinkSync("/tmp/nonexistent-symlink", target);
    expect(run("install").status).not.toBe(0);
  });

  it("rolls back sshd drop-in and skips reload when sshd -t or -T fails", () => {
    const { prefix, state, run } = setupInstallerEnv();
    const dropin = join(prefix, "etc/ssh/sshd_config.d/75-brokkr-observe.conf");
    writeFileSync(dropin, "# prior config\n");

    let res = run("install", { STUB_SSHD_T_FAIL: "1" });
    expect(res.status).not.toBe(0);
    expect(readFileSync(dropin, "utf8")).toBe("# prior config\n");
    expect(existsSync(join(state, "reloaded"))).toBe(false);

    res = run("install", { STUB_SSHD_CAP_T_MISMATCH: "1" });
    expect(res.status).not.toBe(0);
    expect(readFileSync(dropin, "utf8")).toBe("# prior config\n");
    expect(existsSync(join(state, "reloaded"))).toBe(false);
  });
});

describe("deploy/brokkr-observe syntax checks", () => {
  it("deploy/brokkr-observe scripts have valid syntax", () => {
    const cacheDir = makeTempDir("brokkr-pycache-");
    execFileSync("bash", ["-n", installPath]);
    execFileSync("python3", ["-m", "py_compile", probePath], {
      env: { ...process.env, PYTHONPYCACHEPREFIX: cacheDir },
    });
  });
});
