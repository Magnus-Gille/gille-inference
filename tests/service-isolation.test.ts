import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = new URL("..", import.meta.url).pathname;
const script = join(root, "scripts", "service-isolation.sh");

function render(service: string): string {
  const out = mkdtempSync(join(tmpdir(), "gille-isolation-render-"));
  if (service === "gateway") {
    execFileSync(
      "bash",
      [
        "-c",
        "source \"$1\"; id() { if [ \"$1\" = -u ] && [ \"$2\" = gille-gateway ]; then printf '4242\\n'; else command id \"$@\"; fi; }; render \"$2\" gateway",
        "--",
        script,
        out,
      ],
      { cwd: root, encoding: "utf8" },
    );
  } else {
    execFileSync("bash", [script, "render", "--service", service, "--output-dir", out], {
      cwd: root,
      encoding: "utf8",
    });
  }
  return readFileSync(join(out, `${service}.conf`), "utf8");
}

function verifyLlamaDeviceAllow(effective: string, reviewedRocmDropin = false): string {
  return execFileSync(
    "bash",
    [
      "-c",
      "source \"$1\"; effective=\"$2\"; reviewed=\"$3\"; show_value() { printf '%s\\n' \"$effective\"; }; reviewed_llama_rocm_dropin() { [ \"$reviewed\" = yes ]; }; require_llama_device_allow llama-swap.service",
      "--",
      script,
      effective,
      reviewedRocmDropin ? "yes" : "no",
    ],
    { cwd: root, encoding: "utf8", stderr: "pipe" },
  );
}

function verifyReviewedRocmDropin(path: string, loadedPath: string, ownerIsRoot = true): string {
  const observedMode = (statSync(path).mode & 0o777).toString(8);
  return execFileSync("bash", [
    "-c",
    "source \"$1\"; fake_dropin_paths=\"$3\"; owner=\"$5\"; observed_mode=\"$6\"; " +
      "show_value() { printf '%s\\n' \"$fake_dropin_paths\"; }; " +
      "require_owner_group() { [ \"$owner\" = yes ] && [ \"$2:$3\" = root:root ]; }; " +
      "require_mode() { [ \"$observed_mode\" = \"$2\" ] || die \"$1 mode is $observed_mode, expected $2\"; }; " +
      "reviewed_llama_rocm_dropin llama-swap.service \"$2\" \"$4\"",
    "--", script, path, loadedPath,
    join(root, "deploy/systemd/llama-swap-rocm-device.conf"), ownerIsRoot ? "yes" : "no", observedMode,
  ], { cwd: root, encoding: "utf8", stderr: "pipe" });
}

function verifyGatewayBackendRelations(
  requires: string,
  wants: string,
  after: string,
  reviewedFragment: boolean,
): string {
  return execFileSync("bash", [
    "-c",
    "source \"$1\"; requires=\"$2\"; wants=\"$3\"; after=\"$4\"; reviewed=\"$5\"; " +
      "show_value() { case \"$2\" in Requires) printf '%s\\n' \"$requires\" ;; Wants) printf '%s\\n' \"$wants\" ;; After) printf '%s\\n' \"$after\" ;; esac; }; " +
      "reviewed_gateway_soft_fragment() { [ \"$reviewed\" = yes ]; }; " +
      "require_gateway_backend_dependency home-gateway.service 999",
    "--", script, requires, wants, after, reviewedFragment ? "yes" : "no",
  ], { cwd: root, encoding: "utf8", stderr: "pipe" });
}

function verifyReviewedGatewayFragment(fragment: string, ownerIsRoot = true): string {
  const observedMode = (statSync(fragment).mode & 0o777).toString(8);
  return execFileSync("bash", [
    "-c",
    "source \"$1\"; fragment=\"$2\"; owner=\"$3\"; observed_mode=\"$4\"; " +
      "require_owner_group() { [ \"$owner\" = yes ] && [ \"$2:$3\" = root:root ]; }; " +
      "require_mode() { [ \"$observed_mode\" = \"$2\" ] || die \"$1 mode is $observed_mode, expected $2\"; }; " +
      "reviewed_gateway_soft_fragment home-gateway.service \"$fragment\"",
    "--", script, fragment, ownerIsRoot ? "yes" : "no", observedMode,
  ], { cwd: root, encoding: "utf8", stderr: "pipe" });
}

function runGatewayApplyFailureHarness(): string {
  const work = mkdtempSync(join(tmpdir(), "gille-isolation-harness-"));
  const log = join(work, "order.log");
  const harness = join(work, "harness.sh");
  writeFileSync(harness, `#!/usr/bin/env bash
LOG="$2"; BACKUP_ROOT="$3"; source "$1"
record() { printf '%s\\n' "$1" >> "$LOG"; }
root_only() { :; }; need() { :; }; acquire_isolation_lock() { :; }; show_value() { printf 'magnus\\n'; }
preflight() { :; }; create_service_user() { :; }; require_gateway_manager_dropin_absent() { :; }; prepare_gateway_user_manager() { :; }; provision_gateway_codeloop_runtime() { :; }; provision_gateway_codeloop_toolchain() { :; }; install() { :; }; stat() { printf '1\\n'; }
backup_unit() { mkdir -p "$3"; printf 'enabled\\n' > "$3/legacy-timer.enabled"; printf 'active\\n' > "$3/legacy-timer.active"; }
disable_legacy_autonomy_timer() { record disable; }
migrate_gateway_state() { record migrate; false; }
cleanup_gateway_partial_secret() { record cleanup; }
restore_legacy_autonomy_timer() { record restore; }
systemctl() { [ "$1" = is-active ] && return 0; return 0; }
apply gateway "$BACKUP_ROOT"
`, { mode: 0o755 });
  try {
    execFileSync("bash", [harness, script, log, work], { cwd: root, encoding: "utf8" });
  } catch {
    // The intentional migration failure propagates after the EXIT handler restores safety.
  }
  return readFileSync(log, "utf8");
}

function runUserManagerHarness(readyOnAttempt: number | null): { status: number; output: string } {
  const work = mkdtempSync(join(tmpdir(), "gille-user-manager-harness-"));
  const harness = join(work, "harness.sh");
  writeFileSync(harness, `#!/usr/bin/env bash
source "$1"
attempt=0
id() { printf '4242\\n'; }
loginctl() { if [ "$1" = show-user ]; then printf 'yes\\n'; else return 0; fi; }
systemctl() { [ "$1" = start ] && printf 'started:%s\\n' "$2"; }
gateway_user_bus_ready() { attempt=$((attempt + 1)); [ "$attempt" -ge "${readyOnAttempt ?? 999}" ]; }
runuser() { printf 'probe\\n'; }
sleep() { :; }
prepare_gateway_user_manager
`, { mode: 0o755 });
  try {
    return { status: 0, output: execFileSync("bash", [harness, script], { cwd: root, encoding: "utf8", stderr: "pipe" }) };
  } catch (error: any) {
    return { status: error.status ?? 1, output: `${error.stdout ?? ""}${error.stderr ?? ""}` };
  }
}

function runGatewayCodeLoopConfigHarness(actualContent: string): { status: number; output: string } {
  const work = mkdtempSync(join(tmpdir(), "gille-code-loop-config-harness-"));
  const fakeRoot = join(work, "var-lib");
  const fakeTree = join(work, "gateway-tree");
  const template = readFileSync(join(root, "deploy", "pi-models.json.example"), "utf8");
  mkdirSync(join(fakeRoot, "gille-gateway", ".pi-code-loop"), { recursive: true });
  mkdirSync(join(fakeTree, "deploy"), { recursive: true });
  writeFileSync(join(fakeTree, "deploy", "pi-models.json.example"), template);
  writeFileSync(join(fakeRoot, "gille-gateway", ".pi-code-loop", "models.json"), actualContent);
  const harness = join(work, "service-isolation-harness.sh");
  writeFileSync(
    harness,
    readFileSync(script, "utf8")
      .replace('readonly ROOT="/var/lib/gille-inference"', `readonly ROOT="${fakeRoot}"`)
      .replace('readonly GATEWAY_TREE="/home/magnus/home-server-eval"', `readonly GATEWAY_TREE="${fakeTree}"`),
  );
  try {
    const output = execFileSync(
      "bash",
      ["-c", "source \"$1\"; require_mode() { :; }; require_owner_group() { :; }; verify_gateway_codeloop_config", "--", harness],
      { cwd: root, encoding: "utf8", stderr: "pipe" },
    );
    return { status: 0, output };
  } catch (error: any) {
    return { status: error.status ?? 1, output: `${error.stdout ?? ""}${error.stderr ?? ""}` };
  }
}

function runAutonomyRefreshHarness(failChown = false): { status: number; log: string[]; work: string; output: string } {
  const work = mkdtempSync(join(tmpdir(), "gille-autonomy-refresh-harness-"));
  const harness = join(work, "harness.sh");
  writeFileSync(harness, `#!/usr/bin/env bash
WORK="$2"; FAIL_CHOWN="$3"; LOG="$WORK/order.log"; source "$1"
record() { printf '%s\\n' "$1" >> "$LOG"; }
install() {
  record "install:$*"
  case " $* " in
    *" /dev/stdin "*) record rejected-dev-stdin; return 72 ;;
    *" -d "*) return 0 ;;
  esac
  return 98
}
mktemp() {
  local requested="$1" path
  case "$requested" in
    */.autonomy-notify.sh.XXXXXX) path="$WORK/.autonomy-notify.sh.tmp" ;;
    */.gille-autonomy-tick.service.XXXXXX) path="$WORK/.gille-autonomy-tick.service.tmp" ;;
    */.gille-autonomy-tick.timer.XXXXXX) path="$WORK/.gille-autonomy-tick.timer.tmp" ;;
    *) return 97 ;;
  esac
  : > "$path"
  printf '%s\\n' "$path"
}
sed() { printf '%s\\n' '#!/usr/bin/env bash' 'exec true'; }
chown() {
  record "chown:$*"
  if [ "$FAIL_CHOWN" = 1 ] && [[ "$*" = *"gille-autonomy-tick.timer"* ]]; then return 73; fi
}
chmod() {
  local mode="$1" path="$2"
  record "chmod:$*"
  case "$path" in
    /var/lib/gille-inference/gateway/bin/*|/etc/systemd/system/*) path="$WORK/installed-\${path##*/}" ;;
  esac
  command chmod "$mode" "$path"
}
mv() {
  local source="$1" destination="$2" translated
  record "mv:$destination"
  translated="$WORK/installed-\${destination##*/}"
  command mv "$source" "$translated"
}
rm() { record "rm:$*"; command rm "$@"; }
systemctl() {
  record "systemctl:$*"
  case "$1" in daemon-reload|enable|is-active) return 0 ;; *) return 96 ;; esac
}
install_gateway_autonomy_timer
`, { mode: 0o755 });
  try {
    const output = execFileSync("bash", [harness, script, work, failChown ? "1" : "0"], {
      cwd: root,
      encoding: "utf8",
      stderr: "pipe",
    });
    return { status: 0, log: readFileSync(join(work, "order.log"), "utf8").trim().split("\n").filter(Boolean), work, output };
  } catch (error: any) {
    return {
      status: error.status ?? 1,
      log: existsSync(join(work, "order.log"))
        ? readFileSync(join(work, "order.log"), "utf8").trim().split("\n").filter(Boolean)
        : [],
      work,
      output: `${error.stdout ?? ""}${error.stderr ?? ""}`,
    };
  }
}

function runLlamaTransactionHarness(
  command: "apply" | "rollback" | "failed-apply-rollback" | "failed-apply-invalid-evidence-rollback" | "failed-rollback-retry",
  gatewayInitiallyActive: boolean,
  failure: "none" | "start" | "health" | "verify-fatal" = "none",
): { status: number; log: string[]; output: string; transactionBackup: string | null } {
  const work = mkdtempSync(join(tmpdir(), "gille-llama-dependent-harness-"));
  const log = join(work, "order.log");
  const backup = join(work, "backup");
  const harness = join(work, "harness.sh");
  execFileSync("mkdir", ["-p", backup]);
  writeFileSync(join(backup, "unit.before.txt"), "legacy unit\n");
  writeFileSync(harness, `#!/usr/bin/env bash
LOG="$2"; BACKUP="$3"; COMMAND="$4"; gateway_active="$5"; FAILURE="$6"; source "$1"
record() { printf '%s\\n' "$1" >> "$LOG"; }
note() {
  case "$1" in APPLIED:*|ROLLED\\ BACK:*) record success ;; esac
  case "$1" in *"Backup evidence:"*) printf '%s\\n' "$1" ;; esac
}
root_only() { :; }; need() { :; }; acquire_isolation_lock() { :; }; preflight() { :; }; create_service_user() { :; }
require_atomic_move() { :; }; install() { :; }; rollback_feasible() { :; }; install_dropin() { :; }
backup_unit() { mkdir -p "$3"; printf 'legacy unit\\n' > "$3/unit.before.txt"; }
migrate_llama_state() { record migrate; gateway_active=0; }
verify() {
  record verify
  [ "$FAILURE" != verify-fatal ] || die "synthetic verifier fatal after restart"
}
mv() { :; }; chown() { :; }; chmod() { :; }; rm() { :; }; rmdir() { :; }
show_value() {
  if [ "$2" = User ]; then printf 'magnus\\n'; return; fi
  if [ "$1" = home-gateway.service ] && [ "$2" = ActiveState ]; then
    if [ "$gateway_active" = 1 ]; then printf 'active\\n'; else printf 'inactive\\n'; fi
    return
  fi
  printf '\\n'
}
systemctl() {
  local action="$1"; shift
  [ "\${1:-}" != --quiet ] || shift
  case "$action:\${1:-}" in
    stop:llama-swap.service) record llama-stop; llama_active=0; gateway_active=0 ;;
    restart:llama-swap.service)
      record llama-restart
      case "\${TRANSACTION:-$COMMAND}" in
        failed-apply) return 1 ;;
        failed-rollback) exit 1 ;;
      esac
      llama_active=1
      ;;
    start:home-gateway.service)
      record gateway-start
      [ "$FAILURE" != start ] || return 1
      gateway_active=1
      ;;
    is-active:home-gateway.service) [ "$gateway_active" = 1 ] ;;
    is-active:llama-swap.service) [ "\${llama_active:-1}" = 1 ] ;;
    daemon-reload:) record daemon-reload ;;
  esac
}
wait_for_gateway_health() {
  record gateway-health
  [ "$FAILURE" != health ]
}
case "$COMMAND" in
  apply) apply llama-swap "$BACKUP" ;;
  rollback) rollback llama-swap "$BACKUP" ;;
  failed-apply-rollback|failed-apply-invalid-evidence-rollback)
    TRANSACTION=failed-apply
    if (apply llama-swap "$BACKUP"); then exit 99; fi
    record apply-failed
    gateway_active=0
    TRANSACTION=rollback
    transaction_backup="$(find "$BACKUP" -mindepth 1 -maxdepth 1 -type d -print -quit)"
    if [ "$COMMAND" = failed-apply-invalid-evidence-rollback ]; then
      printf 'unreviewed.service=active\\n' > "$transaction_backup/dependents.apply.state"
    fi
    rollback llama-swap "$transaction_backup"
    ;;
  failed-rollback-retry)
    printf 'verified\\n' > "$BACKUP/receipt"
    TRANSACTION=failed-rollback
    if (rollback llama-swap "$BACKUP"); then exit 99; fi
    record rollback-failed
    gateway_active=0
    TRANSACTION=rollback
    rollback llama-swap "$BACKUP"
    ;;
esac
`, { mode: 0o755 });
  const transactionBackupPaths = () => readdirSync(backup)
    .map((name) => join(backup, name))
    .filter((path) => statSync(path).isDirectory());
  try {
    const output = execFileSync("bash", [harness, script, log, backup, command, gatewayInitiallyActive ? "1" : "0", failure], {
      cwd: root,
      encoding: "utf8",
      stderr: "pipe",
    });
    const transactionBackups = transactionBackupPaths();
    return {
      status: 0,
      log: readFileSync(log, "utf8").trim().split("\n").filter(Boolean),
      output,
      transactionBackup: transactionBackups.length === 1 ? transactionBackups[0]! : null,
    };
  } catch (error: any) {
    const transactionBackups = transactionBackupPaths();
    return {
      status: error.status ?? 1,
      log: readFileSync(log, "utf8").trim().split("\n").filter(Boolean),
      output: `${error.stdout ?? ""}${error.stderr ?? ""}`,
      transactionBackup: transactionBackups.length === 1 ? transactionBackups[0]! : null,
    };
  }
}

describe("service-isolation migration contract (#151)", () => {
  it("orders the isolated gateway after its dedicated user manager", () => {
    const unit = execFileSync(
      "bash",
      [
        "-c",
        "source \"$1\"; id() { if [ \"$1\" = -u ] && [ \"$2\" = gille-gateway ]; then printf '4242\\n'; else command id \"$@\"; fi; }; render_dropin gateway",
        "--",
        script,
      ],
      { cwd: root, encoding: "utf8" },
    );
    expect(unit).toContain("[Unit]\nWants=user@4242.service\nAfter=user@4242.service\n");
    expect(unit).not.toContain("BindsTo=");
    expect(unit.indexOf("[Unit]")).toBeLessThan(unit.indexOf("[Service]"));
  });

  it("gives the gateway a private runtime directory for the job queue's start-lease file (INFER-604)", () => {
    const unit = execFileSync(
      "bash",
      [
        "-c",
        "source \"$1\"; id() { if [ \"$1\" = -u ] && [ \"$2\" = gille-gateway ]; then printf '4242\\n'; else command id \"$@\"; fi; }; render_dropin gateway",
        "--",
        script,
      ],
      { cwd: root, encoding: "utf8" },
    );
    expect(unit).toContain("\nRuntimeDirectory=home-gateway\nRuntimeDirectoryMode=0700\n");
  });

  it("renders a dedicated manager recovery contract without changing other user managers", () => {
    const unit = execFileSync("bash", ["-c", "source \"$1\"; render_gateway_manager_recovery", "--", script], {
      cwd: root, encoding: "utf8",
    });
    expect(unit).not.toContain("Wants=");
    expect(unit).not.toContain("Upholds=");
    expect(unit).toContain("Restart=on-failure");
    expect(unit).toContain("OOMScoreAdjust=-500");
    expect(unit).not.toContain("KillMode=");
  });

  it("verifies the exact manager recovery policy and effective OOM score", () => {
    const work = mkdtempSync(join(tmpdir(), "gille-manager-recovery-"));
    const file = join(work, "50-gille-gateway-recovery.conf");
    writeFileSync(file, execFileSync("bash", ["-c", "source \"$1\"; render_gateway_manager_recovery", "--", script], { encoding: "utf8" }));
    const verify = `source "$1"; dropin="$3"; score="$4"; require_owner_group() { :; }; require_mode() { :; }; \
show_value() { case "$2" in DropInPaths) printf '%s\\n' "$dropin" ;; Restart) printf 'on-failure\\n' ;; OOMScoreAdjust) printf '%s\\n' "$score" ;; Wants) printf 'user@4242.service\\n' ;; MainPID) printf '1234\\n' ;; esac; }; \
effective_oom_score_adj() { printf '%s\\n' "$score"; }; \
verify_gateway_manager_recovery 4242 "$2"`;
    expect(() => execFileSync("bash", ["-c", verify, "--", script, file, file, "-500"], { encoding: "utf8" })).not.toThrow();
    expect(() => execFileSync("bash", ["-c", verify, "--", script, file, file, "100"], { encoding: "utf8", stderr: "pipe" })).toThrow();
  });

  it("fails gateway startup unless both user-manager transports are visible inside its mount namespace", () => {
    const unit = execFileSync(
      "bash",
      [
        "-c",
        "source \"$1\"; id() { if [ \"$1\" = -u ] && [ \"$2\" = gille-gateway ]; then printf '4242\\n'; else command id \"$@\"; fi; }; render_dropin gateway",
        "--",
        script,
      ],
      { cwd: root, encoding: "utf8" },
    );
    expect(unit).toContain("ExecStartPre=/usr/bin/test -S /run/user/4242/systemd/private");
    expect(unit).toContain("ExecStartPre=/usr/bin/test -S /run/user/4242/bus");
    expect(unit).toContain("BindReadOnlyPaths=/run/user/4242\n");
    expect(unit).not.toContain("BindReadOnlyPaths=/run/user/4242/bus");
    const source = readFileSync(script, "utf8");
    expect(source).toContain('require_show_contains "$unit" ExecStartPre "/usr/bin/test -S /run/user/$uid/systemd/private"');
    expect(source).toContain('require_show_contains "$unit" ExecStartPre "/usr/bin/test -S /run/user/$uid/bus"');
    expect(source).toContain('require_show_exact_set "$unit" BindReadOnlyPaths "$GATEWAY_TREE" "/run/user/$gateway_uid"');
  });

  it("keeps the isolated gateway off AF_NETLINK because pasta is manager-spawned", () => {
    const unit = execFileSync(
      "bash",
      [
        "-c",
        "source \"$1\"; id() { if [ \"$1\" = -u ] && [ \"$2\" = gille-gateway ]; then printf '4242\\n'; else command id \"$@\"; fi; }; render_dropin gateway",
        "--",
        script,
      ],
      { cwd: root, encoding: "utf8" },
    );
    expect(unit).toContain("RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6");
    expect(unit).not.toContain("AF_NETLINK");
    const source = readFileSync(script, "utf8");
    expect(source).toContain('require_show_exact_set "$unit" RestrictAddressFamilies AF_UNIX AF_INET AF_INET6');
  });

  it("requires an explicit restart acknowledgement and traps every post-mutation refresh failure", () => {
    expect(() =>
      execFileSync("bash", [script, "refresh-isolation", "--service", "gateway"], {
        cwd: root,
        encoding: "utf8",
        stderr: "pipe",
      }),
    ).toThrow(/refresh-isolation requires --ack-service-restart/);
    const source = readFileSync(script, "utf8");
    expect(source).toContain('atomic_render_dropin "$service" "$dropin"');
    expect(source).toContain("trap 'refresh_exit_handler \"$?\"' EXIT");
    expect(source).toContain("restore_gateway_netlink=0");
    expect(source).toContain("restore_gateway_user_manager_order=0");
    expect(source).toContain("restore_gateway_session_bus=0");
    expect(source).toContain('( verify gateway 1 "$restore_gateway_user_manager_order" "$restore_gateway_netlink" "$restore_gateway_session_bus" 0 0 )');
    const refresh = source.slice(source.indexOf("refresh_isolation()"), source.indexOf("verify() {"));
    expect(refresh.indexOf('readlink "$REFRESH_TOOLCHAIN_CURRENT"')).toBeLessThan(refresh.indexOf("REFRESH_ACTIVE=1"));
    expect(refresh.indexOf('verify_gateway_codeloop_toolchain "$prior_digest"')).toBeLessThan(refresh.indexOf("REFRESH_ACTIVE=1"));
    expect(refresh.indexOf("REFRESH_ACTIVE=1")).toBeLessThan(refresh.indexOf("provision_gateway_codeloop_toolchain"));
  });

  it("keeps the original gateway alive through manager restart, then restarts the gateway last", () => {
    const work = mkdtempSync(join(tmpdir(), "gille-refresh-order-"));
    const fakeRoot = join(work, "root");
    const fakeEtc = join(work, "etc");
    const fakeTree = join(work, "tree");
    const fakeSystemd = join(work, "systemd");
    const backup = join(work, "backup");
    const marker = join(fakeRoot, "gateway", "isolation-marker");
    const dropin = join(fakeSystemd, "home-gateway.service.d", "50-service-isolation.conf");
    mkdirSync(join(fakeRoot, "gateway"), { recursive: true });
    mkdirSync(join(fakeTree, "deploy"), { recursive: true });
    mkdirSync(join(fakeSystemd, "home-gateway.service.d"), { recursive: true });
    writeFileSync(marker, "isolated\n");
    writeFileSync(dropin, "[Unit]\nWants=user@4242.service\nAfter=user@4242.service\n");

    const harness = join(work, "service-isolation-refresh-harness.sh");
    writeFileSync(
      harness,
      readFileSync(script, "utf8")
        .replace('readonly ROOT="/var/lib/gille-inference"', `readonly ROOT="${fakeRoot}"`)
        .replace('readonly ETC="/etc/gille-inference"', `readonly ETC="${fakeEtc}"`)
        .replace('readonly GATEWAY_TREE="/home/magnus/home-server-eval"', `readonly GATEWAY_TREE="${fakeTree}"`)
        .replaceAll("/etc/systemd/system", fakeSystemd) + `
LOG="$2"
live_gateway_pid=1000
record() { printf '%s\\n' "$1" >> "$LOG"; }
root_only() { :; }
need() { :; }
acquire_isolation_lock() { :; }
id() { printf '4242\\n'; }
prepare_gateway_user_manager() { :; }
gateway_codeloop_enabled() { return 1; }
provision_gateway_codeloop_config() { :; }
provision_gateway_codeloop_toolchain() { :; }
verify_manager_live_oom_policy() { :; }
gateway_user_bus_ready() { :; }
gateway_user_default_target_active() { :; }
sleep() { :; }
install() {
  if [[ " $* " == *" -d "* ]]; then mkdir -p "\${@: -1}"; else cp "\${@: -2:1}" "\${@: -1}"; fi
}
chown() { :; }
chmod() { :; }
atomic_install_file() { cp "$1" "$2"; }
atomic_render_dropin() { render_dropin "$1" >/dev/null; record reload; }
show_value() {
  case "$2" in
    Wants) record soft-graph-observed; printf 'user@4242.service\\n' ;;
    User) printf 'gille-gateway\\n' ;;
    MainPID) printf '%s\\n' "$live_gateway_pid" ;;
  esac
}
systemctl() {
  case "$*" in
    'show home-gateway.service '*) : ;;
    'restart user@4242.service') record "manager-restart:$live_gateway_pid" ;;
    'is-active --quiet user@4242.service') : ;;
    'restart home-gateway.service') record "gateway-restart:$live_gateway_pid"; live_gateway_pid=2000 ;;
    'is-active --quiet home-gateway.service') : ;;
  esac
}
verify() { record verified; }
refresh_isolation gateway "$3"
`,
      { mode: 0o755 },
    );
    const log = join(work, "order.log");
    let output = "";
    try {
      output = execFileSync("bash", ["-c", "source \"$1\"", "--", harness, log, backup], { cwd: root, encoding: "utf8", stderr: "pipe" });
    } catch (error: any) {
      output = `${error.stdout ?? ""}${error.stderr ?? ""}`;
    }
    expect(output).toContain("REFRESHED: gateway isolation");
    expect(readFileSync(log, "utf8")).toBe(
      "reload\nsoft-graph-observed\nmanager-restart:1000\ngateway-restart:1000\nverified\n",
    );
  });

  it("accepts the soft gateway-to-manager graph before a manager restart", () => {
    expect(() => execFileSync("bash", ["-c", `
source "$1"
show_value() {
  case "$1:$2" in
    home-gateway.service:Wants) printf 'user@4242.service\\n' ;;
    home-gateway.service:Requires|home-gateway.service:BindsTo|home-gateway.service:PartOf) ;;
    user@4242.service:PropagatesStopTo) ;;
  esac
}
require_gateway_manager_restart_safe home-gateway.service 4242
`, "--", script], { cwd: root, encoding: "utf8", stderr: "pipe" })).not.toThrow();
  });

  it.each(["Requires", "BindsTo", "PartOf"])(
    "rejects a direct gateway %s edge to the dedicated manager before restart",
    (property) => {
      expect(() => execFileSync("bash", ["-c", `
source "$1"
show_value() {
  case "$1:$2" in
    home-gateway.service:Wants) printf 'user@4242.service\\n' ;;
    home-gateway.service:${property}) printf 'user@4242.service\\n' ;;
    user@4242.service:PropagatesStopTo) ;;
  esac
}
require_gateway_manager_restart_safe home-gateway.service 4242
`, "--", script], { cwd: root, encoding: "utf8", stderr: "pipe" })).toThrow();
    },
  );

  it.each(["Wants", "Requires", "BindsTo", "PartOf", "PropagatesStopTo"])(
    "refuses manager restart when the %s observation fails",
    (property) => {
      expect(() => execFileSync("bash", ["-c", `
source "$1"
failed_property="$2"
show_value() {
  [ "$2" != "$failed_property" ] || return 1
  case "$1:$2" in home-gateway.service:Wants) printf 'user@4242.service\\n' ;; esac
}
require_gateway_manager_restart_safe home-gateway.service 4242
`, "--", script, property], { cwd: root, encoding: "utf8", stderr: "pipe" })).toThrow();
    },
  );

  it("rejects manager stop propagation to the gateway before restart", () => {
    expect(() => execFileSync("bash", ["-c", `
source "$1"
show_value() {
  case "$1:$2" in
    home-gateway.service:Wants) printf 'user@4242.service\\n' ;;
    home-gateway.service:Requires|home-gateway.service:BindsTo|home-gateway.service:PartOf) ;;
    user@4242.service:PropagatesStopTo) printf 'home-gateway.service\\n' ;;
  esac
}
require_gateway_manager_restart_safe home-gateway.service 4242
`, "--", script], { cwd: root, encoding: "utf8", stderr: "pipe" })).toThrow();
  });

  it("accepts only the reviewed Pi provider config in the dedicated runtime", () => {
    const canonical = readFileSync(join(root, "deploy", "pi-models.json.example"), "utf8");
    const legacy = canonical
      .replace('"apiKey": "$HS_API_KEY"', '"apiKey": "HS_API_KEY"')
      .replace('      "authHeader": true,\n', "");

    expect(runGatewayCodeLoopConfigHarness(canonical)).toEqual({ status: 0, output: "" });
    const stale = runGatewayCodeLoopConfigHarness(legacy);
    expect(stale.status).not.toBe(0);
    expect(stale.output).toContain("differs from the reviewed template");
  });

  it("backs up, canonicalizes, and restores the Pi provider config within refresh-isolation", () => {
    const source = readFileSync(script, "utf8");
    const refresh = source.slice(source.indexOf("refresh_isolation()"), source.indexOf("verify() {"));
    expect(refresh).toContain('models.json.before');
    expect(refresh.indexOf('models.json.before')).toBeLessThan(refresh.indexOf("REFRESH_ACTIVE=1"));
    expect(refresh.indexOf("REFRESH_ACTIVE=1")).toBeLessThan(refresh.indexOf("provision_gateway_codeloop_config"));
    expect(source).toContain("restore_gateway_codeloop_config || return 1");
  });

  it("restores the exact prior Pi provider config after a failed refresh", () => {
    const work = mkdtempSync(join(tmpdir(), "gille-refresh-pi-config-"));
    const backup = join(work, "backup");
    const destination = join(work, "models.json");
    mkdirSync(backup);
    writeFileSync(join(backup, "models.json.before"), "legacy-provider-config\n");
    writeFileSync(destination, "reviewed-provider-config\n");

    execFileSync(
      "bash",
      [
        "-c",
        "source \"$1\"; REFRESH_BACKUP=\"$2\"; REFRESH_CODELOOP_CONFIG=\"$3\"; atomic_install_gateway_codeloop_config() { cp \"$1\" \"$2\"; }; restore_gateway_codeloop_config",
        "--",
        script,
        backup,
        destination,
      ],
      { cwd: root, encoding: "utf8" },
    );
    expect(readFileSync(destination, "utf8")).toBe("legacy-provider-config\n");
  });

  it("atomically restores the exact prior toolchain pointer recorded before refresh", () => {
    const work = mkdtempSync(join(tmpdir(), "gille-refresh-toolchain-pointer-"));
    const fakeRoot = join(work, "var-lib");
    const backup = join(work, "backup");
    const digestBefore = "a".repeat(64);
    const digestAfter = "b".repeat(64);
    const before = join(fakeRoot, "gateway", "code-loop-toolchain", "versions", digestBefore, "node_modules");
    const after = join(fakeRoot, "gateway", "code-loop-toolchain", "versions", digestAfter, "node_modules");
    const current = join(fakeRoot, "gateway", "node_modules");
    mkdirSync(before, { recursive: true });
    mkdirSync(after, { recursive: true });
    mkdirSync(backup);
    symlinkSync(after, current);
    writeFileSync(join(backup, "toolchain-current.before"), `${before}\n`);
    const harness = join(work, "service-isolation-harness.sh");
    writeFileSync(
      harness,
      readFileSync(script, "utf8").replace(
        'readonly ROOT="/var/lib/gille-inference"',
        `readonly ROOT="${fakeRoot}"`,
      ),
    );

    const output = execFileSync(
      "bash",
      [
        "-c",
        "source \"$1\"; REFRESH_BACKUP=\"$2\"; REFRESH_TOOLCHAIN_CURRENT=\"$3\"; chown() { :; }; mv() { if [ \"$(uname -s)\" = Darwin ]; then command mv -fh \"$2\" \"$3\"; else command mv -Tf \"$2\" \"$3\"; fi; }; verify_gateway_codeloop_toolchain() { printf 'toolchain-verify:%s\\n' \"$1\"; }; restore_gateway_codeloop_toolchain_pointer",
        "--",
        harness,
        backup,
        current,
      ],
      { cwd: root, encoding: "utf8" },
    );
    expect(output).toContain(`toolchain-verify:${digestBefore}`);
    expect(readlinkSync(current)).toBe(before);
  });

  it("restores and verifies a pre-netlink gateway drop-in after refresh failure", () => {
    const work = mkdtempSync(join(tmpdir(), "gille-refresh-legacy-dropin-"));
    const backup = join(work, "backup");
    const dropin = join(work, "50-service-isolation.conf");
    execFileSync("mkdir", ["-p", backup]);
    writeFileSync(
      join(backup, "dropin.before.conf"),
      "[Service]\nRestrictAddressFamilies=AF_UNIX AF_INET AF_INET6\n",
    );
    const output = execFileSync(
      "bash",
      [
        "-c",
        "source \"$1\"; REFRESH_BACKUP=\"$2\"; REFRESH_DROPIN=\"$3\"; REFRESH_UNIT=home-gateway.service; atomic_install_file() { cp \"$1\" \"$2\"; }; systemctl() { :; }; verify() { printf 'verify:%s\\n' \"$*\"; [ \"$*\" = 'gateway 1 0 0 0 0 0' ]; }; restore_isolation_refresh; cat \"$3\"",
        "--",
        script,
        backup,
        dropin,
      ],
      { cwd: root, encoding: "utf8" },
    );
    expect(output).toContain("verify:gateway 1 0 0 0 0 0");
    expect(output).toContain("RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6\n");
    expect(output).not.toContain("AF_NETLINK");
  });

  it("removes a newly installed manager recovery drop-in when gateway refresh fails", () => {
    const work = mkdtempSync(join(tmpdir(), "gille-manager-refresh-rollback-"));
    const backup = join(work, "backup");
    mkdirSync(backup);
    const gatewayDropin = join(work, "gateway.conf");
    const managerDropin = join(work, "manager.conf");
    writeFileSync(join(backup, "dropin.before.conf"), "[Unit]\nRequires=user@4242.service\n");
    writeFileSync(gatewayDropin, "[Unit]\nBindsTo=user@4242.service\n");
    writeFileSync(managerDropin, "[Unit]\nWants=home-gateway.service\n");
    execFileSync("bash", ["-c", `source "$1"; REFRESH_BACKUP="$2"; REFRESH_DROPIN="$3"; REFRESH_MANAGER_DROPIN="$4"; REFRESH_MANAGER_EXISTED=0; REFRESH_UNIT=home-gateway.service; \
restore_gateway_codeloop_config() { :; }; restore_gateway_codeloop_toolchain_pointer() { :; }; atomic_install_file() { cp "$1" "$2"; }; systemctl() { :; }; verify() { :; }; restore_isolation_refresh`, "--", script, backup, gatewayDropin, managerDropin], { encoding: "utf8" });
    expect(existsSync(managerDropin)).toBe(false);
    expect(readFileSync(gatewayDropin, "utf8")).toBe("[Unit]\nRequires=user@4242.service\n");
  });

  it("restarts the manager under its restored OOM policy before the gateway after a failed refresh", () => {
    const work = mkdtempSync(join(tmpdir(), "gille-manager-refresh-live-rollback-"));
    const backup = join(work, "backup");
    mkdirSync(backup);
    const gatewayDropin = join(work, "gateway.conf");
    const managerDropin = join(work, "manager.conf");
    writeFileSync(join(backup, "dropin.before.conf"), "[Unit]\nRequires=user@4242.service\n");
    writeFileSync(gatewayDropin, "[Unit]\nWants=user@4242.service\n");
    writeFileSync(managerDropin, "[Service]\nOOMScoreAdjust=-500\n");
    const output = execFileSync("bash", ["-c", `
source "$1"
REFRESH_BACKUP="$2"
REFRESH_DROPIN="$3"
REFRESH_MANAGER_DROPIN="$4"
REFRESH_MANAGER_EXISTED=0
REFRESH_MANAGER_UID=4242
REFRESH_MANAGER_POLICY_MUTATION_ATTEMPTED=1
REFRESH_UNIT=home-gateway.service
live_score=-500
restore_gateway_codeloop_config() { :; }
restore_gateway_codeloop_toolchain_pointer() { :; }
atomic_install_file() { cp "$1" "$2"; }
show_value() { case "$2" in OOMScoreAdjust) printf '0\\n' ;; MainPID) printf '1234\\n' ;; esac; }
effective_oom_score_adj() { printf '%s\\n' "$live_score"; }
gateway_user_bus_ready() { :; }
gateway_user_default_target_active() { :; }
systemctl() {
  case "$*" in
    'daemon-reload') printf 'reload\\n' ;;
    'restart user@4242.service')
      [ ! -e "$REFRESH_MANAGER_DROPIN" ] || return 1
      live_score=0
      printf 'manager-restart\\n'
      ;;
    'restart home-gateway.service')
      [ "$live_score" = 0 ] || return 1
      printf 'gateway-restart\\n'
      ;;
  esac
}
verify() { [ "$live_score" = 0 ] && printf 'verified\\n'; }
restore_isolation_refresh
`, "--", script, backup, gatewayDropin, managerDropin], { encoding: "utf8" });
    expect(output).toMatch(/reload\nmanager-restart\ngateway-restart\nverified\n/);
    expect(existsSync(managerDropin)).toBe(false);
  });

  it("reloads the legacy manager OOM policy before restarting the gateway during migration rollback", () => {
    const work = mkdtempSync(join(tmpdir(), "gille-manager-migration-rollback-"));
    const fakeRoot = join(work, "root");
    const fakeEtc = join(work, "etc");
    const fakeTree = join(work, "tree");
    const fakeSystemd = join(work, "systemd");
    const backup = join(work, "backup");
    const log = join(work, "order.log");
    mkdirSync(join(fakeRoot, "gateway", "data"), { recursive: true });
    mkdirSync(join(fakeEtc, "gateway"), { recursive: true });
    mkdirSync(fakeTree);
    mkdirSync(join(fakeSystemd, "home-gateway.service.d"), { recursive: true });
    mkdirSync(join(fakeSystemd, "user@4242.service.d"), { recursive: true });
    mkdirSync(backup);
    writeFileSync(join(fakeEtc, "gateway", "gateway.env"), "fake=1\n");
    writeFileSync(join(backup, "unit.before.txt"), "legacy unit\n");
    writeFileSync(join(backup, "gateway-data.mode"), "0700\n");
    writeFileSync(join(fakeSystemd, "home-gateway.service.d", "50-service-isolation.conf"), "isolation\n");
    writeFileSync(join(fakeSystemd, "user@4242.service.d", "50-gille-gateway-recovery.conf"), "recovery\n");
    const harness = join(work, "service-isolation-harness.sh");
    writeFileSync(harness, readFileSync(script, "utf8")
      .replace('readonly ROOT="/var/lib/gille-inference"', `readonly ROOT="${fakeRoot}"`)
      .replace('readonly ETC="/etc/gille-inference"', `readonly ETC="${fakeEtc}"`)
      .replace('readonly GATEWAY_TREE="/home/magnus/home-server-eval"', `readonly GATEWAY_TREE="${fakeTree}"`)
      .replaceAll("/etc/systemd/system", fakeSystemd));
    const command = `
source "$1"
LOG="$3"
FAIL_MANAGER="$4"
loaded_user="\${5:-magnus}"
live_score=-500
gateway_active=1
root_only() { :; }
need() { :; }
acquire_isolation_lock() { :; }
id() { printf '4242\\n'; }
rollback_feasible() { :; }
capture_transaction_dependents() { :; }
restore_transaction_dependents() { :; }
restore_legacy_autonomy_timer() { printf 'timer-restored\\n' >> "$LOG"; }
render_gateway_manager_recovery() { printf 'recovery\\n'; }
chown() { :; }
install() { cp "\${@: -2:1}" "\${@: -1}"; }
show_value() { case "$2" in User) printf '%s\\n' "$loaded_user" ;; OOMScoreAdjust) printf '0\\n' ;; MainPID) printf '1234\\n' ;; esac; }
effective_oom_score_adj() { printf '%s\\n' "$live_score"; }
gateway_user_bus_ready() { :; }
gateway_user_default_target_active() { :; }
systemctl() {
  case "$*" in
    'stop home-gateway.service') gateway_active=0 ;;
    'is-active --quiet home-gateway.service') [ "$gateway_active" = 1 ] ;;
    'is-active --quiet user@4242.service') : ;;
    'daemon-reload') loaded_user=magnus; printf 'reload\\n' >> "$LOG" ;;
    'restart user@4242.service')
      if [ "$FAIL_MANAGER" = 1 ]; then printf 'manager-failed\\n' >> "$LOG"; return 1; fi
      live_score=0
      printf 'manager-restart\\n' >> "$LOG"
      ;;
    'restart home-gateway.service')
      if [ "$FAIL_MANAGER" = 0 ]; then [ "$live_score" = 0 ] || return 1; fi
      gateway_active=1
      printf 'gateway-restart\\n' >> "$LOG"
      ;;
  esac
}
rollback gateway "$2"
`;
    expect(() => execFileSync("bash", ["-c", command, "--", harness, backup, log, "1"], { encoding: "utf8", stderr: "pipe" })).toThrow();
    expect(readFileSync(log, "utf8")).toBe("reload\nmanager-failed\ngateway-restart\ntimer-restored\n");
    expect(existsSync(join(backup, "rollback-pending-manager"))).toBe(true);
    expect(existsSync(join(fakeSystemd, "user@4242.service.d", "50-gille-gateway-recovery.conf"))).toBe(false);
    mkdirSync(join(backup, "rollback-receipt"));
    expect(() => execFileSync("bash", ["-c", command, "--", harness, backup, log, "0", "gille-gateway"], { encoding: "utf8", stderr: "pipe" })).toThrow();
    expect(existsSync(join(backup, "rollback-pending-manager"))).toBe(true);
    execFileSync("rmdir", [join(backup, "rollback-receipt")]);
    const resumed = execFileSync("bash", ["-c", command, "--", harness, backup, log, "0", "gille-gateway"], { encoding: "utf8" });
    expect(resumed).toContain("ROLLED BACK: gateway");
    expect(readFileSync(log, "utf8")).toBe("reload\nmanager-failed\ngateway-restart\ntimer-restored\nreload\nmanager-restart\ngateway-restart\ntimer-restored\nreload\nmanager-restart\ngateway-restart\ntimer-restored\n");
    expect(existsSync(join(backup, "rollback-pending-manager"))).toBe(false);
  });

  it("can restore and exactly verify the superseded netlink drop-in after a failed refresh", () => {
    const work = mkdtempSync(join(tmpdir(), "gille-refresh-netlink-dropin-"));
    const backup = join(work, "backup");
    const dropin = join(work, "50-service-isolation.conf");
    execFileSync("mkdir", ["-p", backup]);
    writeFileSync(
      join(backup, "dropin.before.conf"),
      [
        "[Unit]",
        "Requires=user@991.service",
        "After=user@991.service",
        "[Service]",
        "BindReadOnlyPaths=/home/gille-gateway/home-server-eval /run/user/991/systemd",
        "ExecStartPre=/usr/bin/test -S /run/user/991/systemd/private",
        "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK",
        "",
      ].join("\n"),
    );
    const output = execFileSync(
      "bash",
      [
        "-c",
        "source \"$1\"; REFRESH_BACKUP=\"$2\"; REFRESH_DROPIN=\"$3\"; REFRESH_UNIT=home-gateway.service; atomic_install_file() { cp \"$1\" \"$2\"; }; systemctl() { :; }; verify() { printf 'verify:%s\\n' \"$*\"; [ \"$*\" = 'gateway 1 1 1 0 0 0' ]; }; restore_isolation_refresh; cat \"$3\"",
        "--",
        script,
        backup,
        dropin,
      ],
      { cwd: root, encoding: "utf8" },
    );
    expect(output).toContain("verify:gateway 1 1 1 0 0 0");
    expect(output).toContain("AF_NETLINK");
    expect(output).toContain("BindReadOnlyPaths=/home/gille-gateway/home-server-eval /run/user/991/systemd");
    expect(output).toContain("Requires=user@991.service");
  });

  it("can restore and exactly verify a prior session-bus drop-in after a failed refresh", () => {
    const work = mkdtempSync(join(tmpdir(), "gille-refresh-session-bus-dropin-"));
    const backup = join(work, "backup");
    const dropin = join(work, "50-service-isolation.conf");
    execFileSync("mkdir", ["-p", backup]);
    writeFileSync(
      join(backup, "dropin.before.conf"),
      [
        "[Unit]",
        "Requires=user@991.service",
        "After=user@991.service",
        "[Service]",
        "BindReadOnlyPaths=/home/gille-gateway/home-server-eval /run/user/991/systemd /run/user/991/bus",
        "ExecStartPre=/usr/bin/test -S /run/user/991/systemd/private",
        "ExecStartPre=/usr/bin/test -S /run/user/991/bus",
        "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6",
        "",
      ].join("\n"),
    );
    const output = execFileSync(
      "bash",
      [
        "-c",
        "source \"$1\"; REFRESH_BACKUP=\"$2\"; REFRESH_DROPIN=\"$3\"; REFRESH_UNIT=home-gateway.service; atomic_install_file() { cp \"$1\" \"$2\"; }; systemctl() { :; }; verify() { printf 'verify:%s\\n' \"$*\"; [ \"$*\" = 'gateway 1 1 0 1 0 0' ]; }; restore_isolation_refresh; cat \"$3\"",
        "--",
        script,
        backup,
        dropin,
      ],
      { cwd: root, encoding: "utf8" },
    );
    expect(output).toContain("verify:gateway 1 1 0 1 0 0");
    expect(output).toContain("/run/user/991/bus");
  });

  it("runs the refresh restoration hook and preserves the failing exit status", () => {
    let status: number | null = null;
    let output = "";
    try {
      execFileSync(
        "bash",
        [
          "-c",
          "source \"$1\"; REFRESH_ACTIVE=1; REFRESH_BACKUP=/safe/backup; REFRESH_DROPIN=/safe/dropin; REFRESH_UNIT=home-gateway.service; restore_isolation_refresh() { printf 'restore-called\\n'; }; refresh_exit_handler 23",
          "--",
          script,
        ],
        { cwd: root, encoding: "utf8", stderr: "pipe" },
      );
    } catch (error: any) {
      status = error.status ?? null;
      output = `${error.stdout ?? ""}${error.stderr ?? ""}`;
    }
    expect(status).toBe(23);
    expect(output).toContain("restore-called");
    expect(output).toContain("prior gateway drop-in was restored and verified");
  });

  it("waits for delayed gateway health but times out fail-closed without printing its locator", () => {
    const delayed = execFileSync("bash", ["-c", `source "$1"; count=0; systemctl(){ return 0; }; gateway_health_url(){ printf 'private-locator'; }; curl(){ count=$((count+1)); [ "$count" -ge 3 ]; }; sleep(){ :; }; wait_for_gateway_health home-gateway.service; printf '%s' "$count"`, "--", script], { encoding: "utf8" });
    expect(delayed).toBe("3");
    let timeoutOutput = "";
    try {
      execFileSync("bash", ["-c", `source "$1"; systemctl(){ return 0; }; gateway_health_url(){ printf 'private-locator'; }; curl(){ return 1; }; sleep(){ :; }; wait_for_gateway_health home-gateway.service`, "--", script], { encoding: "utf8", stderr: "pipe" });
    } catch (error: any) {
      timeoutOutput = `${error.stdout ?? ""}${error.stderr ?? ""}`;
    }
    expect(timeoutOutput).toContain("bounded 30s readiness window");
    expect(timeoutOutput).not.toContain("private-locator");
    expect(readFileSync(script, "utf8")).toContain("--connect-timeout 1 --max-time 4");
  });

  it("waits for a delayed lingered user manager bus after explicitly starting user@UID", () => {
    const result = runUserManagerHarness(3);
    expect(result.status).toBe(0);
    expect(result.output).toContain("started:user@4242.service");
  });

  it("uses the private systemd transport when the session-bus socket is absent", () => {
    const source = readFileSync(script, "utf8");
    expect(source).toContain('env -u DBUS_SESSION_BUS_ADDRESS XDG_RUNTIME_DIR="/run/user/$uid" systemctl --user is-active default.target');
    expect(source).toContain('if [ -S "/run/user/$uid/bus" ]');
  });

  it("fails closed with actionable user-manager context when the bus never becomes ready", () => {
    const result = runUserManagerHarness(null);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("did not become ready after 10s");
    expect(result.output).toContain("journalctl -u user@4242.service");
  });

  it("allows only reviewed Pi package provenance when cloning the code-loop runtime", () => {
    const mario = "/home/magnus/.local/lib/node_modules/@mariozechner/pi-coding-agent/dist/cli.js";
    const earendil = "/home/magnus/.local/lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js";
    expect(execFileSync("bash", ["-c", "source \"$1\"; gateway_codeloop_package_from_resolved_path \"$2\"", "--", script, mario], { encoding: "utf8" }).trim()).toBe("@mariozechner/pi-coding-agent");
    expect(execFileSync("bash", ["-c", "source \"$1\"; gateway_codeloop_package_from_resolved_path \"$2\"", "--", script, earendil], { encoding: "utf8" }).trim()).toBe("@earendil-works/pi-coding-agent");
    expect(() => execFileSync("bash", ["-c", "source \"$1\"; gateway_codeloop_package_from_resolved_path \"$2\"", "--", script, "/tmp/unknown/cli.js"], { encoding: "utf8" })).toThrow();
  });

  it("is executable from the committed tree for the documented direct invocation", () => {
    expect(statSync(script).mode & 0o111).not.toBe(0);
    expect(execFileSync(script, ["--help"], { cwd: root, encoding: "utf8" })).toContain("Usage: scripts/service-isolation.sh");
  });

  it.each(["gateway", "cloudflared", "llama-swap"])("renders a fail-closed hardened %s drop-in", (service) => {
    const unit = render(service);
    expect(unit).toContain("# Generated by scripts/service-isolation.sh; do not hand-edit.");
    expect(unit).toContain("NoNewPrivileges=true");
    expect(unit).toContain("ProtectSystem=strict");
    expect(unit).toContain("ProtectHome=tmpfs");
    expect(unit).toContain("PrivateTmp=true");
    expect(unit).toContain("RestrictSUIDSGID=true");
    expect(unit).toContain("UMask=0077");
    expect(unit).toContain("CapabilityBoundingSet=");
    expect(unit).not.toContain("User=magnus");
  });

  it("keeps the gateway's durable state and secret file outside the owner home", () => {
    const unit = render("gateway");
    expect(unit).toContain("User=gille-gateway");
    expect(unit).toContain("EnvironmentFile=/etc/gille-inference/gateway/gateway.env");
    expect(unit).toContain("BindPaths=/var/lib/gille-inference/gateway/data:/home/magnus/home-server-eval/data");
    expect(unit).toContain("BindReadOnlyPaths=/home/magnus/home-server-eval");
    expect(unit).toContain("InaccessiblePaths=-/home/magnus/home-server-eval/.claude");
    expect(unit).toContain("InaccessiblePaths=-/home/magnus/home-server-eval/.ssh");
    expect(unit).not.toContain("BindReadOnlyPaths=/home/magnus\n");
    expect(unit).toContain("Environment=HOMESERVER_CODE_LOOP_RUNTIME_WORKROOT=/var/lib/gille-inference/gateway/data/code-loop-work");
    expect(unit).not.toContain("Environment=HOMESERVER_CODE_LOOP_WORKROOT=");
    expect(unit).not.toContain("/var/lib/gille-inference/gateway/code-loop-work");
    expect(unit).toContain("Environment=HOMESERVER_CODE_LOOP_RUNTIME_PI_BIN=/var/lib/gille-inference/gille-gateway/.local/bin/pi");
    expect(unit).toContain("Environment=HOMESERVER_CODE_LOOP_RUNTIME_PI_AGENT_DIR=/var/lib/gille-inference/gille-gateway/.pi-code-loop");
    expect(unit).toContain("Environment=HOMESERVER_CODE_LOOP_RUNTIME_NODE_MODULES_DIR=/var/lib/gille-inference/gateway/node_modules");
    expect(unit).not.toContain("Environment=HOMESERVER_CODE_LOOP_PI_BIN=");
    expect(unit).not.toContain("Environment=HOMESERVER_CODE_LOOP_PI_AGENT_DIR=");
    const source = readFileSync(script, "utf8");
    expect(source).toContain("provision_gateway_codeloop_toolchain");
    expect(source).toContain('digest="$(sha256sum "$GATEWAY_TREE/package-lock.json")"');
    expect(source).toContain('runuser -u "$GATEWAY_USER" -- test ! -w "$current"');
    expect(source).toContain('validate_gateway_codeloop_toolchain_links "$resolved"');
    expect(source).toContain('[ "$(stat -c \'%U\' "$current")" = root ]');
    expect(source).not.toContain('stat -c \'%U:%G\' "$current"');
    const refresh = source.slice(source.indexOf("refresh_isolation()"), source.indexOf("verify() {"));
    expect(refresh.indexOf("provision_gateway_codeloop_toolchain")).toBeGreaterThan(-1);
    expect(refresh.indexOf("provision_gateway_codeloop_toolchain")).toBeLessThan(refresh.indexOf('atomic_render_dropin "$service" "$dropin"'));
  });

  it("refreshes the gateway code_loop toolchain without restarting services (INFER-587)", () => {
    const source = readFileSync(script, "utf8");
    const fn = source.slice(source.indexOf("refresh_codeloop_toolchain()"), source.indexOf("main() {"));
    const lockFn = source.slice(source.indexOf("acquire_isolation_lock()"), source.indexOf("unit_for()"));
    expect(lockFn).not.toContain("install -d");
    expect(lockFn).toContain("ISOLATION_LOCK_HELD");
    expect(source).toContain("/run/gille-service-isolation.lock");
    expect(source).not.toContain("/run/lock/gille-service-isolation.lock");
    // Exercise the real acquire_isolation_lock checks (symlink dir, symlink file, dir, non-root, ok + re-entrant).
    const lockWork = realpathSync(mkdtempSync(join(tmpdir(), "gille-iso-lock-")));
    try {
      const runLock = (lockPath: string, statUid = "0", extra = "") =>
        execFileSync(
          "bash",
          [
            "-c",
            `LOCK_LOG="$3"; SERVICE_ISOLATION_LOCK_FILE="$2" source "$1"; need() { :; }; flock() { echo "FLOCK:$*" >> "$LOCK_LOG"; }; stat() { echo "${statUid}"; }; ${extra ? `${extra}; ` : ""}acquire_isolation_lock; echo "HELD=$ISOLATION_LOCK_HELD"`,
            "--",
            script,
            lockPath,
            join(lockWork, "flock.log"),
          ],
          { encoding: "utf8", stderr: "pipe" },
        );
      const realDir = join(lockWork, "real");
      mkdirSync(realDir);
      const symDir = join(lockWork, "symdir");
      symlinkSync(realDir, symDir);
      expect(() => runLock(join(symDir, "x.lock"))).toThrow(/lock directory.*absent or unsafe/);
      const target = join(realDir, "target");
      writeFileSync(target, "");
      const symLock = join(realDir, "sym.lock");
      symlinkSync(target, symLock);
      expect(() => runLock(symLock)).toThrow(/is a symlink/);
      const dirLock = join(realDir, "dir.lock");
      mkdirSync(dirLock);
      expect(() => runLock(dirLock)).toThrow(/not a root-owned regular file/);
      const nonRoot = join(realDir, "nonroot.lock");
      writeFileSync(nonRoot, "");
      expect(() => runLock(nonRoot, "1000")).toThrow(/not a root-owned regular file/);
      const okLock = join(realDir, "ok.lock");
      const out = runLock(okLock, "0");
      expect(out).toContain("HELD=1");
      expect(readFileSync(join(lockWork, "flock.log"), "utf8").trim().split("\n")).toEqual(["-w 60 9"].map((x) => `FLOCK:${x}`));
      // Re-entrant call does not invoke flock again.
      const out2 = runLock(okLock, "0", "acquire_isolation_lock");
      expect(out2).toContain("HELD=1");
      expect(readFileSync(join(lockWork, "flock.log"), "utf8").trim().split("\n")).toHaveLength(2);
    } finally {
      rmSync(lockWork, { recursive: true, force: true });
    }
    expect(fn).toContain("provision_gateway_codeloop_toolchain");
    expect(fn).toContain("acquire_isolation_lock");
    expect(fn).toContain("toolchain_refresh_exit_handler");
    expect(fn).not.toContain("if ! (provision_gateway_codeloop_toolchain)");
    expect(fn).not.toContain("systemctl restart");
    expect(source).toContain('refresh-codeloop-toolchain) refresh_codeloop_toolchain "$service" ;;');
    // Pre-swap verification protects the live pointer against drifted version directories.
    const prov = source.slice(source.indexOf("provision_gateway_codeloop_toolchain()"), source.indexOf("restore_gateway_codeloop_toolchain_pointer()"));
    expect(prov.indexOf('verify_gateway_codeloop_toolchain_version "$version" "$digest"')).toBeGreaterThan(-1);
    expect(prov.indexOf('verify_gateway_codeloop_toolchain_version "$version" "$digest"')).toBeLessThan(prov.indexOf('mv -Tf "$temp_link" "$current"'));
    expect(prov).toContain('could not write code_loop toolchain identity marker');

    for (const svc of ["cloudflared", "llama-swap"]) {
      expect(() =>
        execFileSync("bash", [script, "refresh-codeloop-toolchain", "--service", svc], {
          cwd: root,
          encoding: "utf8",
          stderr: "pipe",
        }),
      ).toThrow(/refresh-codeloop-toolchain only applies to gateway/);
    }

    const work = realpathSync(mkdtempSync(join(tmpdir(), "gille-tc-refresh-")));
    try {
      const fakeRoot = join(work, "root");
      const fakeEtc = join(work, "etc");
      const fakeTree = join(work, "tree");
      const markerDir = join(fakeRoot, "gateway");
      const marker = join(markerDir, "isolation-marker");
      const envDir = join(fakeEtc, "gateway");
      const envFile = join(envDir, "gateway.env");
      mkdirSync(markerDir, { recursive: true });
      mkdirSync(envDir, { recursive: true });
      mkdirSync(join(fakeTree, "node_modules", "pkg"), { recursive: true });
      writeFileSync(join(fakeTree, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
      writeFileSync(join(fakeTree, "package-lock.json"), '{"lockfileVersion":3,"name":"v1"}\n');
      writeFileSync(envFile, "HOMESERVER_CODE_LOOP=on\n");

      const harness = join(work, "service-isolation-tc-harness.sh");
      writeFileSync(
        harness,
        readFileSync(script, "utf8")
          .replace('readonly ROOT="/var/lib/gille-inference"', `readonly ROOT="${fakeRoot}"`)
          .replace('readonly ETC="/etc/gille-inference"', `readonly ETC="${fakeEtc}"`)
          .replace('readonly GATEWAY_TREE="/home/magnus/home-server-eval"', `readonly GATEWAY_TREE="${fakeTree}"`),
      );
      const portableShims = [
        "root_only() { :; }",
        "need() { :; }",
        "acquire_isolation_lock() { :; }",
        "unit_for() { echo home-gateway.service; }",
        "chown() { :; }",
        "runuser() { shift 3; if [ \"$1\" = test ] && [ \"$2\" = \"!\" ] && [ \"$3\" = -w ]; then python3 -c 'import os,sys; sys.exit(1 if os.stat(sys.argv[1]).st_mode & 0o022 else 0)' \"$4\"; else \"$@\"; fi; }",
        "install() { local mode=\"\" isdir=0 args=(); while [ \"$#\" -gt 0 ]; do case \"$1\" in -d) isdir=1 ;; -m) shift; mode=\"$1\" ;; -o|-g) shift ;; *) args+=(\"$1\") ;; esac; shift; done; if [ \"$isdir\" = 1 ]; then for d in \"${args[@]}\"; do mkdir -p \"$d\"; [ -z \"$mode\" ] || chmod \"$mode\" \"$d\"; done; else cp \"${args[0]}\" \"${args[1]}\"; [ -z \"$mode\" ] || chmod \"$mode\" \"${args[1]}\"; fi; }",
        "mv() { if [ \"$1\" = -T ] || [ \"$1\" = -Tf ]; then if [ \"$(uname -s)\" = Darwin ]; then if [ \"$1\" = -Tf ]; then shift; command mv -fh \"$1\" \"$2\"; else shift; command mv -n \"$1\" \"$2\"; fi; else command mv \"$@\"; fi; else command mv \"$@\"; fi; }",
        "sha256sum() { if command -v /usr/bin/sha256sum >/dev/null 2>&1; then /usr/bin/sha256sum \"$@\"; else shasum -a 256 \"$@\"; fi; }",
        "find() { local args=() darwin=0; [ \"$(uname -s)\" = Darwin ] && darwin=1; while [ \"$#\" -gt 0 ]; do case \"$1\" in /111) [ \"$darwin\" = 1 ] && args+=(+111) || args+=(/111) ;; /022) [ \"$darwin\" = 1 ] && args+=(+022) || args+=(/022) ;; -user|-group) shift; args+=(-true) ;; *) args+=(\"$1\") ;; esac; shift; done; command find \"${args[@]}\"; }",
        "stat() { if [ \"$1\" = -c ]; then python3 -c 'import os,sys; fmt,p=sys.argv[1:3]; m=os.lstat(p).st_mode & 0o777; print(f\"root:gille-gateway:{m:o}\" if fmt==\"%U:%G:%a\" else \"root\")' \"$2\" \"$3\"; else command stat \"$@\"; fi; }",
      ].join("\n");
      const runFn = (setup: string) =>
        execFileSync(
          "bash",
          ["-c", `source "$1"; ${portableShims}; ${setup}; refresh_codeloop_toolchain gateway`, "--", harness],
          { encoding: "utf8", stderr: "pipe" },
        );

      // Refuses when the gateway is not yet isolated.
      expect(() => runFn("show_value() { echo magnus; }")).toThrow(/is not already isolated/);
      // Refuses when the isolation marker is absent.
      expect(() => runFn("show_value() { echo gille-gateway; }")).toThrow(/isolation marker is absent or unsafe/);
      // Refuses when the isolation marker is a symlink.
      const realMarker = join(work, "real-marker");
      writeFileSync(realMarker, "ok\n");
      symlinkSync(realMarker, marker);
      expect(() => runFn("show_value() { echo gille-gateway; }")).toThrow(/isolation marker is absent or unsafe/);
      rmSync(marker);
      writeFileSync(marker, "ok\n");
      // Refuses when env file is missing/unreadable rather than silently reporting NO-OP.
      rmSync(envFile);
      expect(() => runFn("show_value() { echo gille-gateway; }")).toThrow(/gateway env file is absent or unreadable/);
      // No-ops cleanly when code_loop is explicitly disabled.
      writeFileSync(envFile, "HOMESERVER_CODE_LOOP=off\n");
      const disabledOut = runFn("show_value() { echo gille-gateway; }");
      expect(disabledOut).toContain("NO-OP: code_loop is disabled");

      // Real temp-root provisioning: pointer moves to v1, reruns cleanly, moves to v2 keeping v1.
      writeFileSync(envFile, "HOMESERVER_CODE_LOOP=on\n");
      const systemctlFail = 'systemctl() { echo "UNEXPECTED_SYSTEMCTL:$*" >&2; return 1; }';
      const out1 = runFn(`show_value() { echo gille-gateway; }; ${systemctlFail}`);
      expect(out1).toContain("REFRESHED: gateway code_loop toolchain");
      const currentLink = join(fakeRoot, "gateway", "node_modules");
      const v1Target = readlinkSync(currentLink);
      expect(v1Target).toMatch(/\/versions\/[a-f0-9]{64}\/node_modules$/);
      // Idempotent rerun keeps the same target.
      expect(runFn(`show_value() { echo gille-gateway; }; ${systemctlFail}`)).toContain("REFRESHED");
      expect(readlinkSync(currentLink)).toBe(v1Target);
      // Update lockfile to v2: flips pointer to v2 while leaving v1 intact for running jobs.
      writeFileSync(join(fakeTree, "package-lock.json"), '{"lockfileVersion":3,"name":"v2"}\n');
      runFn(`show_value() { echo gille-gateway; }; ${systemctlFail}`);
      const v2Target = readlinkSync(currentLink);
      expect(v2Target).not.toBe(v1Target);
      expect(existsSync(v1Target)).toBe(true);
      // Drifted existing v1 version dir fails BEFORE flipping the live pointer off v2.
      writeFileSync(join(fakeTree, "package-lock.json"), '{"lockfileVersion":3,"name":"v1"}\n');
      chmodSync(join(v1Target, "pkg", "index.js"), 0o666);
      expect(() => runFn(`show_value() { echo gille-gateway; }; ${systemctlFail}`)).toThrow(
        /writable or foreign-owned entries/,
      );
      expect(readlinkSync(currentLink)).toBe(v2Target);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("allows cloudflared only the network and files it requires", () => {
    const unit = render("cloudflared");
    expect(unit).toContain("User=gille-cloudflared");
    expect(unit).toContain("ExecStart=/usr/bin/cloudflared --config /etc/gille-inference/cloudflared/config.yml --no-autoupdate tunnel run m5-inference");
    expect(unit).toContain("ReadOnlyPaths=/etc/gille-inference/cloudflared");
    expect(unit).toContain("MemoryDenyWriteExecute=true");
    expect(unit).toContain("RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6");
    expect(unit).not.toContain("AF_NETLINK");
  });

  it("keeps llama-swap loopback-only and explicitly grants the render device group", () => {
    const unit = render("llama-swap");
    expect(unit).toContain("User=gille-llama-swap");
    expect(unit).toContain("SupplementaryGroups=render video");
    expect(unit).toContain("BindReadOnlyPaths=/home/magnus/models");
    expect(unit).toContain("BindReadOnlyPaths=/home/magnus/llama.cpp");
    expect(unit).toContain("DeviceAllow=/dev/dri/renderD128 rw");
    expect(unit).toContain("DeviceAllow=/dev/dri/card0 rw");
    expect(unit).toContain("ProtectClock=true");
    expect(unit).toContain("IPAddressDeny=any");
    expect(unit).toContain("IPAddressAllow=127.0.0.0/8");
    expect(unit).toContain("IPAddressAllow=::1/128");
    expect(unit).toContain("RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6");
    expect(unit).not.toContain("AF_NETLINK");
    expect(unit.indexOf("DeviceAllow=\n")).toBeLessThan(unit.indexOf("DeviceAllow=/dev/null rw"));
  });

  it("accepts the exact llama-swap device set including ProtectClock's implied RTC rule regardless of order", () => {
    const effective = [
      "/dev/dri/card0 rw",
      "char-rtc r",
      "/dev/random r",
      "/dev/null rw",
      "/dev/dri/renderD128 rw",
      "/dev/urandom r",
    ].join(" ");
    expect(verifyLlamaDeviceAllow(effective)).toBe("");
  });

  it("rejects every additional effective llama-swap device rule", () => {
    const effective = [
      "/dev/null rw",
      "/dev/urandom r",
      "/dev/random r",
      "/dev/dri/renderD128 rw",
      "/dev/dri/card0 rw",
      "char-rtc r",
      "/dev/mem r",
    ].join(" ");
    expect(() => verifyLlamaDeviceAllow(effective)).toThrow(/effective DeviceAllow differs from the reviewed allowlist/);
  });

  it("accepts only the reviewed ROCm variant with exactly /dev/kfd added", () => {
    const base = [
      "/dev/null rw", "/dev/urandom r", "/dev/random r",
      "/dev/dri/renderD128 rw", "/dev/dri/card0 rw", "char-rtc r",
    ];
    const rocm = [...base, "/dev/kfd rw"].join(" ");
    expect(verifyLlamaDeviceAllow(rocm, true)).toBe("");
    expect(() => verifyLlamaDeviceAllow(rocm, false)).toThrow(/reviewed allowlist/);
    expect(() => verifyLlamaDeviceAllow(base.join(" "), true)).toThrow(/reviewed allowlist/);
    expect(() => verifyLlamaDeviceAllow([...base, "/dev/kfd rw", "/dev/mem r"].join(" "), true))
      .toThrow(/reviewed allowlist/);
  });

  it("requires the ROCm drop-in's exact bytes, mode, root owner and loaded path", () => {
    const dir = mkdtempSync(join(tmpdir(), "gille-rocm-dropin-"));
    const dropin = join(dir, "60-systemone-rocm.conf");
    const template = readFileSync(join(root, "deploy/systemd/llama-swap-rocm-device.conf"));
    writeFileSync(dropin, template);
    chmodSync(dropin, 0o644);
    expect(verifyReviewedRocmDropin(dropin, dropin)).toBe("");
    expect(() => verifyReviewedRocmDropin(dropin, `${dropin}.other`)).toThrow(/not loaded/);
    expect(() => verifyReviewedRocmDropin(dropin, dropin, false)).toThrow();
    chmodSync(dropin, 0o600);
    expect(() => verifyReviewedRocmDropin(dropin, dropin)).toThrow(/mode is 600/);
    chmodSync(dropin, 0o644);
    writeFileSync(dropin, Buffer.concat([template, Buffer.from("# drift\n")]));
    expect(() => verifyReviewedRocmDropin(dropin, dropin)).toThrow(/differs from the reviewed template/);
    writeFileSync(dropin, template);
    const symlink = join(dir, "link.conf");
    symlinkSync(dropin, symlink);
    expect(() => verifyReviewedRocmDropin(symlink, symlink)).toThrow(/not a regular file/);
  });

  it("accepts the krutrok render lane only with its exact, loaded drop-in (INFER-562)", () => {
    const dir = mkdtempSync(join(tmpdir(), "gille-render-lane-"));
    const dropin = join(dir, "70-krutrok-render.conf");
    const template = readFileSync(join(root, "deploy/krutrok-render/gateway-lane.conf"));
    const check = (
      props: { groups: string; rw: string; loaded: string; group?: string; pid?: string; procGroups?: string; passwd?: string },
      path = dropin,
      mode?: string,
    ): string =>
      execFileSync("bash", [
        "-c",
        "source \"$1\"; groups=\"$3\"; rw=\"$4\"; loaded=\"$5\"; observed_mode=\"$6\"; group_entry=\"$7\"; main_pid=\"$8\"; " +
          "show_value() { case \"$2\" in SupplementaryGroups) printf '%s\\n' \"$groups\" ;; ReadWritePaths) printf '%s\\n' \"$rw\" ;; DropInPaths) printf '%s\\n' \"$loaded\" ;; MainPID) printf '%s\\n' \"$main_pid\" ;; esac; }; " +
          "getent() { if [ \"$1\" = passwd ]; then printf '%s\\n' \"$passwd_entries\"; else [ -n \"$group_entry\" ] && printf '%s\\n' \"$group_entry\"; fi; }; passwd_entries=\"${10}\"; " +
          "process_groups() { printf ' %s\\n' \"$proc_groups\"; }; proc_groups=\"$9\"; " +
          "require_owner_group() { [ \"$2:$3\" = root:root ]; }; " +
          "require_mode() { [ -z \"$observed_mode\" ] || [ \"$observed_mode\" = \"$2\" ] || die \"$1 mode is $observed_mode, expected $2\"; }; " +
          "require_gateway_render_lane home-gateway.service \"$2\"",
        "--", script, path, props.groups, props.rw, props.loaded, mode ?? "",
        props.group ?? "krutrok-render:x:4321:", props.pid ?? "", props.procGroups ?? "", props.passwd ?? "root:x:0:0::/root:/bin/bash",
      ], { cwd: root, encoding: "utf8", stderr: "pipe" });
    const data = "/var/lib/gille-inference/gateway/data";
    const queue = "-/var/lib/krutrok-render/incoming";
    // Absent: neither the group nor the queue path may appear.
    expect(check({ groups: "", rw: data, loaded: "" })).toBe("");
    expect(check({ groups: "", rw: data, loaded: "", pid: "77", procGroups: "44" })).toBe("");
    expect(() => check({ groups: "", rw: data, loaded: "", pid: "77", procGroups: "4321" })).toThrow(/running gateway does not match/);
    expect(check({ groups: "", rw: data, loaded: "", group: "" })).toBe("");
    expect(() => check({ groups: "krutrok-render", rw: data, loaded: "" })).toThrow(/without its reviewed drop-in/);
    expect(() => check({ groups: "", rw: `${data} ${queue}`, loaded: "" })).toThrow(/reviewed allowlist/);
    // Present: exact bytes, loaded, group and exactly one extra writable path.
    writeFileSync(dropin, template);
    chmodSync(dropin, 0o644);
    expect(check({ groups: "krutrok-render", rw: `${data} ${queue}`, loaded: dropin })).toBe("");
    expect(() => check({ groups: "krutrok-render", rw: `${data} ${queue}`, loaded: "" })).toThrow(/not loaded/);
    expect(() => check({ groups: "", rw: `${data} ${queue}`, loaded: dropin })).toThrow(/SupplementaryGroups differs/);
    expect(() => check({ groups: "krutrok-render", rw: `${data} ${queue} /var/lib/krutrok-render`, loaded: dropin }))
      .toThrow(/reviewed allowlist/);
    expect(() => check({ groups: "krutrok-render render", rw: `${data} ${queue}`, loaded: dropin }))
      .toThrow(/SupplementaryGroups differs/);
    // Never through /etc/group, and never with a deleted group.
    expect(() => check({ groups: "krutrok-render", rw: `${data} ${queue}`, loaded: dropin, group: "krutrok-render:x:4321:gille-gateway" }))
      .toThrow(/has members/);
    expect(() => check({ groups: "krutrok-render", rw: `${data} ${queue}`, loaded: dropin, passwd: "intruder:x:1500:4321::/home/i:/bin/sh" }))
      .toThrow(/primary group/);
    expect(() => check({ groups: "krutrok-render", rw: `${data} ${queue}`, loaded: dropin, group: "" }))
      .toThrow(/missing group/);
    // The running process must match the drop-in (fixture GIDs, no host procfs needed).
    expect(check({ groups: "krutrok-render", rw: `${data} ${queue}`, loaded: dropin, pid: "77", procGroups: "44 4321" })).toBe("");
    expect(() => check({ groups: "krutrok-render", rw: `${data} ${queue}`, loaded: dropin, pid: "77", procGroups: "44" }))
      .toThrow(/running gateway does not match/);
    expect(() => check({ groups: "krutrok-render", rw: `${data} ${queue}`, loaded: dropin }, dropin, "600")).toThrow(/mode is 600/);
    writeFileSync(dropin, Buffer.concat([template, Buffer.from("ReadWritePaths=/var/lib/krutrok-render\n")]));
    expect(() => check({ groups: "krutrok-render", rw: `${data} ${queue}`, loaded: dropin })).toThrow(/differs from the reviewed template/);
    writeFileSync(dropin, template);
    const link = join(dir, "link.conf");
    symlinkSync(dropin, link);
    expect(() => check({ groups: "krutrok-render", rw: `${data} ${queue}`, loaded: link }, link)).toThrow(/not a regular file/);
  });

  it("retains the isolated user-manager requirement while softening only the backend restart dependency", () => {
    expect(verifyGatewayBackendRelations(
      "llama-swap.service user@999.service system.slice",
      "network-online.target",
      "llama-swap.service user@999.service",
      false,
    )).toBe("");
    const requires = "user@999.service system.slice sysinit.target";
    const wants = "llama-swap.service network-online.target";
    const after = "llama-swap.service user@999.service network-online.target";
    expect(verifyGatewayBackendRelations(requires, wants, after, true)).toBe("");
    expect(() => verifyGatewayBackendRelations(`${requires} llama-swap.service`, wants, after, true))
      .toThrow(/hard backend dependency/);
    expect(() => verifyGatewayBackendRelations("system.slice", wants, after, true))
      .toThrow(/user-manager dependency/);
    expect(() => verifyGatewayBackendRelations(requires, "network-online.target", after, true))
      .toThrow(/soft backend dependency/);
    expect(() => verifyGatewayBackendRelations(requires, wants, "user@999.service", true))
      .toThrow(/backend ordering/);
    expect(readFileSync(script, "utf8")).toContain('require_gateway_backend_dependency "$unit" "$gateway_uid"');
  });

  it("recognizes only the old or new base dependency form", () => {
    const dir = mkdtempSync(join(tmpdir(), "gille-gateway-backend-"));
    const fragment = join(dir, "home-gateway.service");
    writeFileSync(fragment, "[Unit]\nAfter=llama-swap.service\nWants=network-online.target\nRequires=llama-swap.service\n[Service]\n");
    chmodSync(fragment, 0o644);
    expect(() => verifyReviewedGatewayFragment(fragment)).toThrow();
    writeFileSync(fragment, "[Unit]\nAfter=llama-swap.service\nWants=network-online.target\nWants=llama-swap.service\n[Service]\n");
    expect(verifyReviewedGatewayFragment(fragment)).toBe("");
    expect(() => verifyReviewedGatewayFragment(fragment, false)).toThrow();
    chmodSync(fragment, 0o600);
    expect(() => verifyReviewedGatewayFragment(fragment)).toThrow(/mode is 600/);
    chmodSync(fragment, 0o644);
    writeFileSync(fragment, "[Unit]\nRequires=llama-swap.service\nRequires=other-critical.service\n[Service]\n");
    expect(() => verifyReviewedGatewayFragment(fragment)).toThrow(/neither the reviewed/);
    const symlink = join(dir, "link.conf");
    symlinkSync(fragment, symlink);
    expect(() => verifyReviewedGatewayFragment(symlink)).toThrow(/not a regular file/);
  });

  it("stages an exact one-line, hash-gated full-unit replacement", () => {
    const dir = mkdtempSync(join(tmpdir(), "gille-gateway-unit-patch-"));
    const source = join(dir, "source.service");
    const output = join(dir, "staged.service");
    const old = "[Unit]\nAfter=llama-swap.service network.target\nWants=network-online.target\nRequires=llama-swap.service\n[Service]\nEnvironment=EXAMPLE_VALUE\n";
    writeFileSync(source, old);
    const digest = execFileSync("shasum", ["-a", "256", source], { encoding: "utf8" }).split(" ")[0];
    const patcher = join(root, "scripts/soften-gateway-backend-unit.py");
    const run = (hash: string, from = source, to = output) => execFileSync("python3", [
      patcher, "--source", from, "--output", to, "--expected-sha256", hash,
    ], { cwd: root, encoding: "utf8", stderr: "pipe" });
    expect(() => run("0".repeat(64))).toThrow(/differs from approved baseline/);
    expect(existsSync(output)).toBe(false);
    expect(run(digest)).toContain("output_sha256=");
    expect(readFileSync(output, "utf8")).toBe(old.replace("Requires=llama-swap.service", "Wants=llama-swap.service"));
    expect((statSync(output).mode & 0o777)).toBe(0o600);
    expect(() => run(digest)).toThrow(/File exists/);
    const drift = join(dir, "drift.service");
    writeFileSync(drift, old.replace("Requires=llama-swap.service", "Requires=llama-swap.service other.service"));
    const driftHash = execFileSync("shasum", ["-a", "256", drift], { encoding: "utf8" }).split(" ")[0];
    expect(() => run(driftHash, drift, join(dir, "drift-output"))).toThrow(/unexpected \[Unit\]/);
  });

  it("rejects unknown services and does not silently apply all services", () => {
    expect(() => execFileSync("bash", [script, "render", "--service", "all"], { cwd: root, encoding: "utf8" }))
      .toThrow(/unknown service/i);
  });

  it("keeps code-loop auth and owner-home paths out of the migration payload", () => {
    const source = readFileSync(script, "utf8");
    expect(source).toContain("loginctl enable-linger");
    expect(source).toContain("DBUS_SESSION_BUS_ADDRESS");
    expect(source).toContain("dedicated Pi runtime contains auth.json");
    expect(source).toContain('$GATEWAY_TREE/deploy/pi-models.json.example');
    expect(source).not.toContain("gateway_codeloop_source_dir");
    expect(source).toContain("[ ! -e \"$home/.pi-code-loop/auth.json\" ]");
    expect(source).not.toContain("BindReadOnlyPaths=/home/magnus\n");
    expect(source).toContain("InaccessiblePaths=-$GATEWAY_TREE/.claude");
    expect(source).toContain("list-units 'code-loop-*.scope' --state=active --no-legend --plain)\" || die \"could not query Magnus code-loop scopes");
    expect(source).toContain("[ -z \"$active_scopes\" ] || die \"active Magnus code-loop scope exists");
    expect(source).toContain("show gille-autonomy-tick.service -p ActiveState --value)\" || die \"could not query Magnus autonomy tick state");
    expect(source).toContain('case "$autonomy_state" in inactive|failed)');
    expect(source).not.toContain("cp -a \"$source_agent\"");
  });

  it("has a real one-service rollback path and keeps tunnel credentials root-owned", () => {
    const source = readFileSync(script, "utf8");
    expect(source).toContain('chown -R "root:$TUNNEL_USER" "$ETC/cloudflared"');
    expect(source).toContain('find "$ETC/cloudflared" -type d -exec chmod 0750 {} +');
    expect(source).toContain('find "$ETC/cloudflared" -type f -exec chmod 0640 {} +');
    expect(source).toContain('find "$ETC/cloudflared" \\( ! -user root -o ! -group "$TUNNEL_USER" \\) -print -quit');
    expect(source).toContain('rm -f "$dropin"');
    expect(source).toContain('mv "$ROOT/gateway/data" "$GATEWAY_DATA"');
    expect(source).toContain('mv "$ETC/cloudflared" "$TUNNEL_SOURCE"');
    expect(source).toContain('rollback-receipt');
  });

  it("does not duplicate or overwrite state during an apply/rollback lifecycle", () => {
    const source = readFileSync(script, "utf8");
    expect(source).toContain('[ ! -e "/etc/systemd/system/$unit.d/50-service-isolation.conf" ]');
    expect(source).toContain('[ ! -d "$ROOT/gateway/data" ] || rmdir "$ROOT/gateway/data"');
    expect(source).toContain('mv "$LLAMA_TREE/config.yaml" "$ETC/llama-swap/config.yaml"');
    expect(source).toContain('[ ! -e "$LLAMA_TREE/config.yaml" ] || die "legacy llama-swap config remains in owner home"');
    expect(source).toContain('rm -f "$ETC/gateway/gateway.env"');
    expect(source).toContain('mv "$ETC/llama-swap/config.yaml" "$LLAMA_TREE/config.yaml"');
  });

  it("moves the autonomy cadence with gateway state instead of leaving the owner timer behind", () => {
    const source = readFileSync(script, "utf8");
    expect(source).toContain("disable_legacy_autonomy_timer");
    expect(source).toContain("install_gateway_autonomy_timer");
    expect(source).toContain("Environment=GILLE_AUTONOMY_ENV_FILE=$ETC/gateway/gateway.env");
    expect(source).toContain("systemctl is-active --quiet gille-autonomy-tick.timer");
  });

  it("refreshes real rendered autonomy units without passing process-substitution stdin to install", () => {
    const result = runAutonomyRefreshHarness();
    expect(result.status, result.output).toBe(0);
    expect(result.log).not.toContain("rejected-dev-stdin");
    expect(readFileSync(join(result.work, "installed-gille-autonomy-tick.service"), "utf8"))
      .toContain("EnvironmentFile=/etc/gille-inference/gateway/gateway.env");
    expect(readFileSync(join(result.work, "installed-gille-autonomy-tick.timer"), "utf8"))
      .toContain("OnCalendar=*-*-* 05:30:00");
    expect(result.log).toContain("chown:root:root " + join(result.work, ".gille-autonomy-tick.service.tmp"));
    expect(result.log).toContain("chmod:0644 " + join(result.work, ".gille-autonomy-tick.timer.tmp"));
    expect(result.log.indexOf("mv:/etc/systemd/system/gille-autonomy-tick.timer"))
      .toBeLessThan(result.log.indexOf("systemctl:daemon-reload"));
    expect(readdirSync(result.work).filter((name) => name.startsWith(".gille-autonomy-tick"))).toEqual([]);
  });

  it("cleans destination-filesystem unit temporaries and stays fail-closed when refresh preparation fails", () => {
    const result = runAutonomyRefreshHarness(true);
    expect(result.status).not.toBe(0);
    expect(result.log).not.toContain("systemctl:daemon-reload");
    expect(readdirSync(result.work).filter((name) => name.startsWith(".gille-autonomy-tick"))).toEqual([]);
  });

  it("uses the configured tailnet listener rather than assuming gateway loopback", () => {
    const source = readFileSync(script, "utf8");
    expect(source).toContain("gateway_health_url()");
    expect(source).toContain('"$(gateway_health_url)"');
    expect(source).not.toContain("http://127.0.0.1:8080/healthz");
  });

  it("makes repeat apply and rollback verified no-ops", () => {
    const source = readFileSync(script, "utf8");
    expect(source).toContain("NO-OP: $service is already isolated and verified");
    expect(source).toContain("NO-OP: $service is already rolled back and verified");
    expect(source).toContain('systemctl stop "$unit" || die "could not stop $unit; refusing rollback mutation"');
    expect(source).toContain("isolated autonomy timer stayed active");
    expect(source).toContain('if ! verify "$service" 0; then');
    expect(source).toContain('rollback_feasible "$service"\n  install_dropin "$service"');
  });

  it("verifies effective systemd capability, filesystem, and loopback/device constraints", () => {
    const source = readFileSync(script, "utf8");
    expect(source).toContain('require_show_empty "$unit" CapabilityBoundingSet');
    expect(source).toContain('require_show_exact_set "$unit" BindPaths "$ROOT/gateway/data:$GATEWAY_DATA"');
    expect(source).toContain('require_show_exact_set "$unit" InaccessiblePaths "-$GATEWAY_TREE/.claude"');
    expect(source).toContain('[ "$(show_value "$unit" DevicePolicy)" = closed ]');
    expect(source).toContain('require_llama_device_allow "$unit"');
    expect(source).toContain('[ "$(show_value "$unit" ProtectClock)" = yes ]');
    expect(source).toContain('require_show_exact_set "$unit" IPAddressDeny 0.0.0.0/0 ::/0');
    expect(source).toContain('require_show_exact_set "$unit" IPAddressAllow 127.0.0.0/8 ::1/128');
  });

  it("normalizes canonical bind modifiers and rejects extra effective allowlist entries", () => {
    const normalized = execFileSync("bash", ["-c", "source \"$1\"; printf '%s\\n' '/a:/a:rbind /b:rw /c' | normalize_show_set", "--", script], { encoding: "utf8" });
    expect(normalized.trim().split("\n")).toEqual(["/a", "/b", "/c"]);
    const source = readFileSync(script, "utf8");
    expect(source).toContain('require_show_exact_set "$unit" BindPaths "$ROOT/gateway/data:$GATEWAY_DATA"');
    expect(source).toContain('require_show_exact_set "$unit" RestrictAddressFamilies AF_UNIX AF_INET AF_INET6');
    expect(source).toContain('require_show_empty "$unit" BindReadOnlyPaths');
    expect(source).toContain('require_show_empty "$unit" BindPaths');
    expect(source).toContain('effective $property differs from the reviewed allowlist');
    expect(source).toContain('effective DeviceAllow differs from the reviewed allowlist');
  });

  it("restores the legacy timer when gateway state migration fails after it was disabled", () => {
    expect(runGatewayApplyFailureHarness().trim().split("\n")).toEqual(["disable", "migrate", "cleanup", "restore"]);
  });

  it("distinguishes sudo's successful no-rule listing from an actual command grant", () => {
    const denied = "User gille-gateway is not allowed to run sudo on m5.";
    const granted = "User gille-gateway may run the following commands on m5:\n    (ALL) NOPASSWD: ALL";
    expect(execFileSync("bash", ["-c", "source \"$1\"; sudo_output_is_nonprivileged \"$2\"", "--", script, denied], { encoding: "utf8" })).toBe("");
    expect(() => execFileSync("bash", ["-c", "source \"$1\"; sudo_output_is_nonprivileged \"$2\"", "--", script, granted], { encoding: "utf8" }))
      .toThrow();
  });

  it("keeps the shared config parent traversable across sequential service migrations", () => {
    const source = readFileSync(script, "utf8");
    expect(source).toContain('install -d -m 0755 -o root -g root "$ETC"');
    expect(source).toContain('install -d -m 0750 -o root -g "$GATEWAY_USER" "$ETC/gateway"');
    expect(source).toContain('install -d -m 0750 -o root -g "$LLAMA_USER" "$ETC/llama-swap"');
  });

  it.each(["apply", "rollback"] as const)("restores and health-checks an active gateway after llama-swap %s", (command) => {
    const result = runLlamaTransactionHarness(command, true);
    expect(result.status, result.output).toBe(0);
    expect(result.log).toContain("gateway-start");
    expect(result.log).toContain("gateway-health");
    expect(result.log.indexOf("gateway-start")).toBeLessThan(result.log.indexOf("gateway-health"));
    expect(result.log.indexOf("gateway-health")).toBeLessThan(result.log.indexOf("success"));
  });

  it.each(["apply", "rollback"] as const)("preserves an intentionally inactive gateway during llama-swap %s", (command) => {
    const result = runLlamaTransactionHarness(command, false);
    expect(result.status, result.output).toBe(0);
    expect(result.log).not.toContain("gateway-start");
    expect(result.log).not.toContain("gateway-health");
  });

  it.each(["start", "health"] as const)("fails closed when active gateway restoration fails at %s", (failure) => {
    const result = runLlamaTransactionHarness("apply", true, failure);
    expect(result.status).not.toBe(0);
    expect(result.log).not.toContain("verify");
    expect(result.output).not.toContain("private-locator");
  });

  it("reports the exact transaction backup once when verify fatally exits after restart, without issuing a receipt", () => {
    const result = runLlamaTransactionHarness("apply", true, "verify-fatal");
    expect(result.status).not.toBe(0);
    expect(result.log).toContain("gateway-start");
    expect(result.log).toContain("gateway-health");
    expect(result.log).toContain("verify");
    expect(result.log).not.toContain("success");
    expect(result.output).toContain("synthetic verifier fatal after restart");
    expect(result.output).not.toContain("private-locator");
    expect(result.transactionBackup).not.toBeNull();
    const backupPath = result.transactionBackup!;
    expect(result.output.split(backupPath)).toHaveLength(2);
    expect(existsSync(join(backupPath, "receipt"))).toBe(false);
  });

  it("uses original pre-apply evidence when rollback follows a failed llama-swap apply", () => {
    const result = runLlamaTransactionHarness("failed-apply-rollback", true);
    expect(result.status, result.output).toBe(0);
    expect(result.log).toContain("apply-failed");
    expect(result.log).toContain("gateway-start");
    expect(result.log).toContain("gateway-health");
    expect(result.log.indexOf("gateway-start")).toBeGreaterThan(result.log.indexOf("apply-failed"));
    expect(result.log.indexOf("gateway-health")).toBeLessThan(result.log.indexOf("success"));
  });

  it("rejects invalid pre-apply dependency evidence before mutating rollback state", () => {
    const result = runLlamaTransactionHarness("failed-apply-invalid-evidence-rollback", true);
    expect(result.status).not.toBe(0);
    expect(result.log).not.toContain("llama-stop");
    expect(result.log).not.toContain("success");
    expect(result.output).toContain("state evidence is invalid");
    expect(result.output).not.toContain("private-locator");
  });

  it("reuses pre-rollback evidence when a failed rollback is retried", () => {
    const result = runLlamaTransactionHarness("failed-rollback-retry", true);
    expect(result.status, result.output).toBe(0);
    expect(result.log).toContain("rollback-failed");
    expect(result.log).toContain("gateway-start");
    expect(result.log).toContain("gateway-health");
    expect(result.log.indexOf("gateway-start")).toBeGreaterThan(result.log.indexOf("rollback-failed"));
    expect(result.log.indexOf("gateway-health")).toBeLessThan(result.log.indexOf("success"));
  });
});
