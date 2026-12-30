#!/usr/bin/env node
/**
 * m5 — secret-safe owner-agent client for the Gille Inference gateway.
 *
 * Credentials are resolved internally from macOS Keychain or protected Linux profile files.
 * This command has no key/token/environment/argv or profile-config credential input.
 */
import { accessSync, constants, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  M5_ASK_TIMEOUT_MS_DEFAULT,
  M5_ASK_TIMEOUT_MS_MAX,
  M5_ASK_TIMEOUT_MS_MIN,
  M5_CLIENT_VERSION,
  M5ClientError,
  createPlatformCredentialStore,
  createM5Client,
  diagnoseProfile,
  provisionRemediation,
  redactText,
  validateProfileConfig,
} from "./m5-client.mjs";
import { provisionProfile } from "./m5-provision.mjs";
import { assertYubikey } from "./m5-admin-touch.mjs";
import { parseOverlapSeconds, rotateOwnerKey } from "./m5-rotate-owner.mjs";
import { createMcpStdioBridge, runMcpStdioBridge } from "./m5-stdio-bridge.mjs";
import { getBuildStatus, loadBuildConfig, parseBuildArgs, runBuild } from "./m5-build.mjs";
import { ReviewDenied, loadReviewConfig, runReview } from "./m5-review.mjs";

const MAX_STDIN_BYTES = 3 * 1024 * 1024;

export function defaultConfigPath() {
  return join(homedir(), ".config", "m5", "config.json");
}

export function loadM5Config(path = defaultConfigPath()) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new M5ClientError(
      "missing_config",
      "No valid m5 profile configuration is available.",
    );
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    parsed.version !== 1 ||
    !parsed.profiles ||
    typeof parsed.profiles !== "object"
  ) {
    throw new M5ClientError(
      "invalid_config",
      "m5 config must use version 1 and contain a profiles object.",
    );
  }
  return parsed;
}

const ENDPOINT_MODES = new Set(["public", "private", "auto"]);

function parseGlobalArgs(argv) {
  let profile;
  let endpointMode = "public";
  let privateRequested = false;
  let publicRequested = false;
  let autoRequested = false;
  let routeFlagCount = 0;
  let publicGatewayUrl;
  let sshTarget;
  let authHelper;
  let timeoutMsRaw;
  let contentCapture;
  let checkLatest = false;
  let noInference = false;
  let probeInferenceModel;
  let overlapRaw;
  let yubikey;
  const positional = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--profile") {
      const value = argv[index + 1];
      if (!value || value.startsWith("-")) {
        throw new M5ClientError("invalid_args", "--profile requires a profile name.");
      }
      profile = value;
      index += 1;
    } else if (arg === "--private") {
      endpointMode = "private";
      privateRequested = true;
      routeFlagCount += 1;
    } else if (arg === "--public") {
      endpointMode = "public";
      publicRequested = true;
      routeFlagCount += 1;
    } else if (arg === "--auto") {
      endpointMode = "auto";
      autoRequested = true;
      routeFlagCount += 1;
    } else if (arg === "--endpoint") {
      const value = argv[index + 1];
      if (!value || !ENDPOINT_MODES.has(value)) {
        throw new M5ClientError("invalid_args", "--endpoint requires one of: public, private, auto.");
      }
      endpointMode = value;
      if (value === "private") privateRequested = true;
      else if (value === "public") publicRequested = true;
      else if (value === "auto") autoRequested = true;
      routeFlagCount += 1;
      index += 1;
    } else if (arg === "--probe-inference") {
      if (probeInferenceModel !== undefined) {
        throw new M5ClientError("invalid_args", "--probe-inference may be specified only once.");
      }
      const value = argv[index + 1];
      if (!value || value.startsWith("-")) {
        throw new M5ClientError("invalid_args", "--probe-inference requires a model identifier.");
      }
      probeInferenceModel = value;
      index += 1;
    } else if (arg === "--public-gateway-url") {
      const value = argv[index + 1];
      if (!value || value.startsWith("-")) {
        throw new M5ClientError("invalid_args", "--public-gateway-url requires an HTTPS URL.");
      }
      publicGatewayUrl = value;
      index += 1;
    } else if (arg === "--m5-host") {
      const value = argv[index + 1];
      if (!value || value.startsWith("-")) {
        throw new M5ClientError("invalid_args", "--m5-host requires an SSH host or user@host value.");
      }
      sshTarget = value;
      index += 1;
    } else if (arg === "--auth-helper") {
      const value = argv[index + 1];
      if (!value || value.startsWith("-")) {
        throw new M5ClientError(
          "invalid_args",
          "--auth-helper requires an absolute path to m5-auth.",
        );
      }
      if (authHelper !== undefined) {
        throw new M5ClientError(
          "invalid_args",
          "--auth-helper may be specified only once.",
        );
      }
      authHelper = value;
      index += 1;
    } else if (arg === "--timeout-ms") {
      const value = argv[index + 1];
      if (timeoutMsRaw !== undefined) {
        throw new M5ClientError(
          "invalid_args",
          "--timeout-ms may be specified only once.",
        );
      }
      if (!value || value.startsWith("-")) {
        throw new M5ClientError(
          "invalid_args",
          "--timeout-ms requires an integer number of milliseconds.",
        );
      }
      timeoutMsRaw = value;
      index += 1;
    } else if (arg === "--content-capture") {
      const value = argv[index + 1];
      if (contentCapture !== undefined) {
        throw new M5ClientError("invalid_args", "--content-capture may be specified only once.");
      }
      if (value !== "none") {
        throw new M5ClientError("invalid_args", "--content-capture accepts only: none.");
      }
      contentCapture = value;
      index += 1;
    } else if (arg === "--overlap") {
      const value = argv[index + 1];
      if (overlapRaw !== undefined) {
        throw new M5ClientError("invalid_args", "--overlap may be specified only once.");
      }
      if (!value || value.startsWith("-")) {
        throw new M5ClientError("invalid_args", "--overlap requires whole seconds.");
      }
      overlapRaw = value;
      index += 1;
    } else if (arg === "--yubikey") {
      const value = argv[index + 1];
      if (yubikey !== undefined) throw new M5ClientError("invalid_args", "--yubikey may be specified only once.");
      yubikey = assertYubikey(value);
      index += 1;
    } else if (arg === "--check-latest") {
      if (checkLatest) {
        throw new M5ClientError("invalid_args", "--check-latest may be specified only once.");
      }
      checkLatest = true;
    } else if (arg === "--no-inference") {
      if (noInference) {
        throw new M5ClientError("invalid_args", "--no-inference may be specified only once.");
      }
      noInference = true;
    } else if (arg === "--help" || arg === "-h") {
      positional.push("help");
    } else if (arg === "--version" || arg === "-v") {
      positional.push("version");
    } else {
      positional.push(arg);
    }
  }
  return {
    profile,
    endpointMode,
    privateRequested,
    publicRequested,
    autoRequested,
    routeFlagCount,
    positional,
    publicGatewayUrl,
    sshTarget,
    authHelper,
    timeoutMsRaw,
    contentCapture,
    checkLatest,
    noInference,
    probeInferenceModel,
    overlapRaw,
    yubikey,
  };
}

/**
 * Direct-ask request timeout (#154): a strict integer in M5_ASK_TIMEOUT_MS_MIN..
 * M5_ASK_TIMEOUT_MS_MAX. Fractional, non-numeric, and out-of-range values are rejected
 * before config or credential access. The value travels only into createM5Client — never
 * into MCP arguments, profile config, environment, logs, or telemetry.
 */
function parseAskTimeoutMs(raw) {
  if (!/^\d+$/.test(raw)) {
    throw new M5ClientError(
      "invalid_args",
      `--timeout-ms must be an integer number of milliseconds from ${M5_ASK_TIMEOUT_MS_MIN} to ${M5_ASK_TIMEOUT_MS_MAX}.`,
    );
  }
  const parsed = Number(raw);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < M5_ASK_TIMEOUT_MS_MIN ||
    parsed > M5_ASK_TIMEOUT_MS_MAX
  ) {
    throw new M5ClientError(
      "invalid_args",
      `--timeout-ms must be an integer number of milliseconds from ${M5_ASK_TIMEOUT_MS_MIN} to ${M5_ASK_TIMEOUT_MS_MAX}.`,
    );
  }
  return parsed;
}

async function readBoundedInput(input) {
  input.setEncoding?.("utf8");
  let text = "";
  for await (const chunk of input) {
    text += String(chunk);
    if (Buffer.byteLength(text, "utf8") > MAX_STDIN_BYTES) {
      throw new M5ClientError(
        "input_too_large",
        "Structured JSON input exceeds the 3 MiB client limit.",
      );
    }
  }
  if (text.trim() === "") {
    throw new M5ClientError("invalid_input", "Structured JSON input is required on stdin.");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new M5ClientError("invalid_input", "stdin must contain one valid JSON value.");
  }
}

function writeJson(stream, value) {
  stream.write(`${JSON.stringify(value)}\n`);
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'"'"'`)}'`;
}

function writeDeployEnv(stream, publicGatewayUrl, authHelper) {
  const publicHttpUrl = new URL(publicGatewayUrl);
  publicHttpUrl.protocol = "http:";
  const authCommand = shellQuote(authHelper);
  stream.write([
    "unset M5_API_KEY HOMESERVER_OWNER_KEY \\",
    "  DEPLOY_HEALTH_TAILNET_URL DEPLOY_CAPABILITY_URL \\",
    "  DEPLOY_PUBLIC_HTTP_URL DEPLOY_PUBLIC_HTTPS_URL &&",
    `eval "$(${authCommand} --env --tailnet)" &&`,
    'test -n "${M5_API_KEY:-}" &&',
    'export HOMESERVER_OWNER_KEY="$M5_API_KEY" &&',
    "unset M5_API_KEY &&",
    'export DEPLOY_HEALTH_TAILNET_URL="${M5_GATEWAY_URL%/}/healthz" &&',
    'export DEPLOY_CAPABILITY_URL="${M5_GATEWAY_URL%/}/v1/capabilities/learning-task" &&',
    `export DEPLOY_PUBLIC_HTTP_URL=${shellQuote(publicHttpUrl.origin)} &&`,
    `export DEPLOY_PUBLIC_HTTPS_URL=${shellQuote(publicGatewayUrl)}`,
    "",
  ].join("\n"));
}

function help() {
  return {
    name: "m5",
    version: M5_CLIENT_VERSION,
    usage: [
      "m5 build status",
      "m5 build [--pull relative/file] [--toolchain version] -- command args",
      "m5 --profile <claude|codex> [--public|--private] doctor [--check-latest] [--no-inference]",
      "m5 --profile <claude|codex> [--public|--private] doctor --probe-inference <model>",
      "eval \"$(m5 --profile <name> deploy-env --auth-helper <absolute-path>)\"",
      "m5 --profile <claude|codex> [--public|--private|--auto|--endpoint <public|private|auto>] mcp",
      "m5 --profile <claude|codex> [--public|--private|--auto|--endpoint <public|private|auto>] models",
      "printf '%s' '<json>' | m5 --profile <claude|codex> [--timeout-ms <1000-600000>] [--content-capture none] ask",
      "printf '%s' '<content-free-json>' | m5 --profile <claude|codex> adoption report",
      "printf '%s' '{\"feedback_handle\":\"<uuid>\",\"usefulness\":\"pass\"}' | m5 --profile <claude|codex> feedback submit",
      "printf '%s' '<json>' | m5 --profile <claude|codex> [--content-capture none] code run",
      "m5 --profile <claude|codex> code status <work_id>",
      "m5 --profile <claude|codex> code result <work_id>",
      "m5 --profile <claude|codex> [--timeout-ms <1000-600000>] review --base <rev> --head <rev> [--model <id>]",
      "m5 --profile <name> --public-gateway-url <https-url> --m5-host <user@host> provision",
      "m5 --profile <name> --m5-host <user@host> --auth-helper <absolute-path> [--overlap <60-86400>] [--yubikey daily|backup] rotate-owner",
    ],
    credential_source: "macOS Keychain or protected Linux profile file (internal only)",
    security_boundary:
      "The gateway sandbox and diff-only server result are authoritative; CLI defaults are not enforcement.",
  };
}

/**
 * INFER-776: map a validated profile and CLI endpoint mode (`public`, `private`, `auto`)
 * onto `createM5Client` transport arguments.
 *
 * - `public`: explicit public HTTPS origin only (no failover).
 * - `private`: explicit private origin only; fails closed if unconfigured (no silent fallback).
 * - `auto`: Tailscale-first when `privateGatewayUrl` is configured, failing over on pre-response
 *   transport errors to the HTTPS `publicGatewayUrl`; degrades cleanly to public-only on
 *   single-URL profiles.
 */
export function resolveEndpointTargets(profileConfig, endpointMode, profile) {
  if (!ENDPOINT_MODES.has(endpointMode)) {
    throw new M5ClientError("invalid_args", "--endpoint requires one of: public, private, auto.");
  }
  const safeProfile = /^[a-z][a-z0-9_-]{0,31}$/i.test(profile ?? "") ? profile : "selected";
  if (endpointMode === "auto") {
    if (profileConfig.privateGatewayUrl) {
      return {
        endpoint: "private",
        gatewayUrl: profileConfig.privateGatewayUrl,
        fallbackGatewayUrl: profileConfig.publicGatewayUrl,
      };
    }
    return {
      endpoint: "public",
      gatewayUrl: profileConfig.publicGatewayUrl,
      fallbackGatewayUrl: undefined,
    };
  }
  const gatewayUrl =
    endpointMode === "private"
      ? profileConfig.privateGatewayUrl
      : profileConfig.publicGatewayUrl;
  if (!gatewayUrl) {
    throw new M5ClientError(
      "endpoint_not_configured",
      "The selected profile does not configure that gateway path.",
      {
        failureLayer: endpointMode === "private" ? "private_route_unconfigured" : "public_route_unconfigured",
        retryable: false,
        remediation: `Configure the ${endpointMode} gateway path for the profile, then verify it: m5 --profile ${safeProfile} doctor. Never point a profile at a loopback address as a substitute for a configured route.`,
      },
    );
  }
  return {
    endpoint: endpointMode,
    gatewayUrl,
    fallbackGatewayUrl: undefined,
  };
}

function selectedProfile(config, profile) {
  if (!profile) {
    throw new M5ClientError(
      "profile_required",
      "--profile is required so Claude and Codex never share a credential implicitly.",
    );
  }
  const raw = config.profiles[profile];
  if (!raw) {
    throw new M5ClientError(
      "unknown_profile",
      "The selected profile is not present in m5 config.",
      { remediation: provisionRemediation(profile) },
    );
  }
  return validateProfileConfig(raw);
}

// The trusted receipt must not share a path with anything a job can write back: pulled
// artifacts land inside the worktree, so the receipt goes outside it.
function validatedReceiptPath(receipt, cwd) {
  if (receipt.split(/[\\/]/).includes("..")) {
    throw new M5ClientError("invalid_args", "--receipt may not contain '..' segments.");
  }
  const top = spawnSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
    encoding: "utf8", env: { PATH: "/usr/bin:/bin:/opt/homebrew/bin", LANG: "C.UTF-8" },
  });
  let root; let parent;
  try {
    if (top.status !== 0) throw new Error("not a worktree");
    root = statSync(top.stdout.trim());
    parent = realpathSync(dirname(resolve(cwd, receipt)));
  } catch {
    throw new M5ClientError("invalid_args", "--receipt needs an existing directory and a git worktree.");
  }
  // Compare by filesystem identity, not spelling: case-insensitive volumes accept other
  // spellings of the same directory.
  for (let dir = parent; ; dir = dirname(dir)) {
    const info = statSync(dir);
    if (info.dev === root.dev && info.ino === root.ino) {
      throw new M5ClientError("invalid_args", "--receipt must name a file outside the worktree being built.");
    }
    if (dirname(dir) === dir) break;
  }
  const destination = join(parent, basename(receipt));
  // Checked before the job is sent (lstat: a dangling link counts as existing), so a stale
  // receipt never costs a fixture run; the final write still uses exclusive creation.
  let taken = true;
  try { lstatSync(destination); } catch (error) { taken = error?.code !== "ENOENT"; }
  if (taken) throw new M5ClientError("invalid_args", "--receipt names an existing file; choose a new path.");
  try { accessSync(parent, constants.W_OK); }
  catch { throw new M5ClientError("invalid_args", "--receipt directory is not writable."); }
  return destination;
}

export async function main(
  argv,
  {
    input = process.stdin,
    output = process.stdout,
    error = process.stderr,
    configLoader = loadM5Config,
    credentialStore = createPlatformCredentialStore(),
    fetch: fetchImpl = globalThis.fetch,
    bridgeRunner = runMcpStdioBridge,
    provisioner = provisionProfile,
    ownerRotator = rotateOwnerKey,
    buildRunner = runBuild,
    buildStatusRunner = getBuildStatus,
    reviewConfigLoader = loadReviewConfig,
    reviewGit,
    cwd,
  } = {},
) {
  let selectedProfileName;
  try {
    if (argv[0] === "build") {
      if (argv[1] === "status") {
        if (argv.length !== 2) throw new M5ClientError("invalid_args", "m5 build status accepts no arguments.");
        writeJson(output, await buildStatusRunner());
        return 0;
      }
      const parsed = parseBuildArgs(argv.slice(1));
      const { receipt, ...request } = parsed;
      const destination = receipt === undefined ? undefined : validatedReceiptPath(receipt, cwd ?? process.cwd());
      const result = await buildRunner({ ...request, stdout: output, stderr: error });
      // Worker-verified fixture digests go to their own local file, never mixed with job output.
      // Written only after a protocol-complete run; an existing file is never overwritten.
      if (destination !== undefined) {
        await writeFile(destination, `${JSON.stringify({ exit_code: result.exit_code, fixtures: result.fixtures })}\n`, { flag: "wx", mode: 0o644 });
      }
      return result.exit_code;
    }
    const {
      profile,
      endpointMode,
      privateRequested,
      publicRequested,
      autoRequested,
      routeFlagCount,
      positional,
      publicGatewayUrl,
      sshTarget,
      authHelper,
      timeoutMsRaw,
      contentCapture,
      checkLatest,
      noInference,
      probeInferenceModel,
      overlapRaw,
      yubikey,
    } = parseGlobalArgs(argv);
    selectedProfileName = profile;
    const command = positional[0];
    // #487: the opt-out applies only to the two content-bearing commands; reject it elsewhere
    // before config, credential or network access rather than implying it did something.
    if (contentCapture !== undefined && command !== "ask" && !(command === "code" && positional[1] === "run")) {
      throw new M5ClientError("invalid_args", "--content-capture is only valid with ask and code run.");
    }
    const withContentCapture = (value) => {
      if (contentCapture === undefined) return value;
      if (!value || typeof value !== "object" || Array.isArray(value)) return value;
      if (Object.prototype.hasOwnProperty.call(value, "content_capture") && value.content_capture !== contentCapture) {
        throw new M5ClientError("invalid_args", "--content-capture conflicts with the input's content_capture.");
      }
      return { ...value, content_capture: contentCapture };
    };
    // Scope before value: the flag is meaningless outside a direct ask, and both
    // rejections must land before config loading, credential lookup, or any I/O.
    if (timeoutMsRaw !== undefined && command !== "ask" && command !== "review") {
      throw new M5ClientError(
        "invalid_args",
        "--timeout-ms is only valid with ask and review.",
      );
    }
    if (checkLatest && command !== "doctor") {
      throw new M5ClientError("invalid_args", "--check-latest is only valid with doctor.");
    }
    if (noInference && command !== "doctor") {
      throw new M5ClientError("invalid_args", "--no-inference is only valid with doctor.");
    }
    if (noInference && probeInferenceModel !== undefined) {
      throw new M5ClientError("invalid_args", "--no-inference cannot be combined with --probe-inference.");
    }
    if (command === "doctor" && autoRequested) {
      throw new M5ClientError(
        "invalid_args",
        "--auto / --endpoint auto is not valid with doctor; use --public or --private to target one route.",
      );
    }
    if (command === "provision" && autoRequested) {
      throw new M5ClientError(
        "invalid_args",
        "--auto / --endpoint auto is not valid with provision.",
      );
    }
    if (command === "deploy-env") {
      if (privateRequested) {
        throw new M5ClientError(
          "invalid_args",
          "--private is not valid with deploy-env; tailnet URLs come from m5-auth.",
        );
      }
      if (autoRequested) {
        throw new M5ClientError(
          "invalid_args",
          "--auto / --endpoint auto is not valid with deploy-env; tailnet URLs come from m5-auth.",
        );
      }
      if (routeFlagCount > 1) {
        throw new M5ClientError(
          "invalid_args",
          "Specify at most one route flag (--public, --private, --auto, or --endpoint).",
        );
      }
    }
    if (command === "doctor" && routeFlagCount > 1) {
      throw new M5ClientError("invalid_args", "Specify at most one of --public or --private with doctor.");
    }
    if (
      command !== "doctor" &&
      command !== "deploy-env" &&
      command !== "rotate-owner" &&
      routeFlagCount > 1
    ) {
      throw new M5ClientError(
        "invalid_args",
        "Specify at most one route flag (--public, --private, --auto, or --endpoint).",
      );
    }
    let inferenceProbe;
    if (probeInferenceModel !== undefined) {
      if (command !== "doctor") {
        throw new M5ClientError("invalid_args", "--probe-inference is only valid with doctor.");
      }
      if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(probeInferenceModel)) {
        throw new M5ClientError("invalid_args", "--probe-inference requires a valid model identifier.");
      }
      if (routeFlagCount !== 1 || publicRequested === privateRequested) {
        throw new M5ClientError("invalid_args", "--probe-inference requires exactly one of --public or --private.");
      }
      inferenceProbe = {
        route: privateRequested ? "private" : "public",
        model: probeInferenceModel,
      };
    }
    const askTimeoutMs =
      timeoutMsRaw === undefined ? M5_ASK_TIMEOUT_MS_DEFAULT : parseAskTimeoutMs(timeoutMsRaw);
    if (authHelper !== undefined && command !== "deploy-env" && command !== "rotate-owner") {
      throw new M5ClientError(
        "invalid_args",
        "--auth-helper is only valid with deploy-env and rotate-owner.",
      );
    }
    if (overlapRaw !== undefined && command !== "rotate-owner") {
      throw new M5ClientError("invalid_args", "--overlap is only valid with rotate-owner.");
    }
    if (yubikey !== undefined && command !== "rotate-owner") {
      throw new M5ClientError("invalid_args", "--yubikey is only valid with rotate-owner.");
    }
    if (command === "deploy-env") {
      if (positional.length !== 1) {
        throw new M5ClientError(
          "invalid_args",
          "deploy-env does not accept positional arguments.",
        );
      }
      if (authHelper === undefined) {
        throw new M5ClientError(
          "invalid_args",
          "--auth-helper is required with deploy-env.",
        );
      }
      if (!isAbsolute(authHelper)) {
        throw new M5ClientError(
          "invalid_args",
          "--auth-helper requires an absolute path to m5-auth.",
        );
      }
    }
    if (!command || command === "help") {
      writeJson(output, help());
      return 0;
    }
    if (command === "version") {
      writeJson(output, { name: "m5", version: M5_CLIENT_VERSION });
      return 0;
    }

    if (command === "provision") {
      if (!profile) {
        throw new M5ClientError("profile_required", "--profile is required for provisioning.");
      }
      const provisioned = await provisioner({
        profile,
        publicGatewayUrl,
        sshTarget,
        configPath: defaultConfigPath(),
      });
      const result = await diagnoseProfile({
        profile,
        profileConfig: provisioned.profileConfig,
        credentialStore,
        fetch: fetchImpl,
      });
      writeJson(output, result);
      return result.status === "mcp_reachable" ? 0 : 1;
    }
    if (command === "rotate-owner") {
      // INFER-602: owner-attended overlap rotation of the dedicated gateway-owner credential.
      if (positional.length !== 1 || publicGatewayUrl !== undefined || privateRequested || publicRequested || autoRequested) {
        throw new M5ClientError("invalid_args", "rotate-owner accepts only --profile, --m5-host, --auth-helper, --overlap and --yubikey.");
      }
      if (sshTarget === undefined) throw new M5ClientError("invalid_args", "--m5-host is required with rotate-owner.");
      if (authHelper === undefined || !isAbsolute(authHelper)) {
        throw new M5ClientError("invalid_args", "--auth-helper requires an absolute path to m5-auth.");
      }
      const overlapSeconds = parseOverlapSeconds(overlapRaw);
      const rotateProfile = selectedProfile(configLoader(), profile);
      const summary = await ownerRotator({
        sshTarget,
        profileConfig: rotateProfile,
        authHelper,
        overlapSeconds,
        ...(yubikey === undefined ? {} : { yubikey }),
        fetch: fetchImpl,
        log: (line) => error.write(`m5 rotate-owner: ${line}\n`),
      });
      writeJson(output, summary);
      return 0;
    }
    if (publicGatewayUrl !== undefined || sshTarget !== undefined) {
      throw new M5ClientError("invalid_args", "--public-gateway-url and --m5-host are only valid with provision and rotate-owner.");
    }

    const config = configLoader();
    const profileConfig = selectedProfile(config, profile);
    if (command === "deploy-env") {
      writeDeployEnv(output, profileConfig.publicGatewayUrl, authHelper);
      return 0;
    }
    if (command === "doctor") {
      const result = await diagnoseProfile({
        profile,
        profileConfig,
        credentialStore,
        fetch: fetchImpl,
        checkLatest,
        inferenceProbe,
        ...(noInference ? { noInference: true } : {}),
        ...(inferenceProbe === undefined && privateRequested ? { inferenceRoute: "private" } : {}),
      });
      writeJson(output, result);
      return result.status === "mcp_reachable" ? 0 : 1;
    }

    const { endpoint, gatewayUrl, fallbackGatewayUrl } = resolveEndpointTargets(
      profileConfig,
      endpointMode,
      profile,
    );
    const createClient = () =>
      createM5Client({
        gatewayUrl,
        ...(fallbackGatewayUrl === undefined ? {} : { fallbackGatewayUrl }),
        endpoint,
        profile,
        credentialStore,
        fetch: fetchImpl,
        timeoutMs: askTimeoutMs,
      });

    // INFER-249: every review check runs before the credential lookup or any network call; a
    // denial is terminal and exits 3 so a harness can tell it apart from a transport failure.
    if (command === "review") {
      try {
        const result = await runReview({
          // Resolved only here, so a vanished working directory cannot break other commands.
          cwd: cwd ?? process.cwd(),
          args: positional.slice(1),
          config: await reviewConfigLoader(),
          createClient,
          ...(reviewGit ? { git: reviewGit } : {}),
        });
        writeJson(output, result);
        return result.status === "reviewed" ? 0 : 1;
      } catch (caught) {
        if (caught instanceof ReviewDenied) {
          writeJson(output, caught.toJSON());
          return 3;
        }
        if (caught instanceof M5ClientError) throw caught;
        throw new M5ClientError("invalid_args", redactText(caught instanceof Error ? caught.message : "m5 review failed."));
      }
    }

    const client = await createClient();

    if (command === "mcp") {
      let buildConfig;
      try { buildConfig = await loadBuildConfig(); } catch { /* Build is omitted unless locally configured. */ }
      const bridge = createMcpStdioBridge({ client, profile, buildConfig });
      await bridgeRunner({ bridge, input, output });
      return 0;
    }
    if (command === "models") {
      writeJson(output, await client.models());
      return 0;
    }
    if (command === "ask") {
      writeJson(output, await client.ask(withContentCapture(await readBoundedInput(input))));
      return 0;
    }
    if (command === "adoption") {
      if (positional[1] !== "report") {
        throw new M5ClientError("invalid_args", "adoption requires: report.");
      }
      writeJson(output, await client.reportAdoption(await readBoundedInput(input)));
      return 0;
    }
    if (command === "feedback") {
      if (positional[1] !== "submit" || positional.length !== 2) {
        throw new M5ClientError("invalid_args", "feedback requires: submit.");
      }
      writeJson(output, await client.recordExecutionFeedback(await readBoundedInput(input)));
      return 0;
    }
    if (command === "code") {
      const operation = positional[1];
      if (operation === "run") {
        writeJson(output, await client.codeRun(withContentCapture(await readBoundedInput(input))));
        return 0;
      }
      if (operation === "status") {
        writeJson(output, await client.codeStatus(positional[2]));
        return 0;
      }
      if (operation === "result") {
        writeJson(output, await client.codeResult(positional[2]));
        return 0;
      }
      throw new M5ClientError(
        "invalid_args",
        "code requires one of: run, status, result.",
      );
    }
    throw new M5ClientError("invalid_args", "Unknown m5 command.");
  } catch (caught) {
    const safe =
      caught instanceof M5ClientError
        ? caught
        : new M5ClientError(
            "client_error",
            redactText(caught instanceof Error ? caught.message : "m5 failed."),
          );
    writeJson(error, safe.toJSON(selectedProfileName));
    return argv[0] === "build" ? 125 : 1;
  }
}

const isMain =
  typeof process !== "undefined" &&
  process.argv[1] != null &&
  (process.argv[1].endsWith("/m5.mjs") || process.argv[1].endsWith("/m5"));

if (isMain) {
  process.exitCode = await main(process.argv.slice(2));
}
