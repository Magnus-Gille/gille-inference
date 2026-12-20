/**
 * response-format-probe.ts — CLI canary for `response_format` enforcement (INFER-581).
 *
 * Flags:
 *   --base-url <url>                              Gateway base URL (https, or http for loopback)
 *   --model <id>                                  Model ID to probe (repeatable, required)
 *   --mode <json_object|json_schema|both>         Checks to run (default: both)
 *   --timeout-ms <ms>                             Per-request timeout (default: 60000)
 *   --dry-run                                     Validate flags and print plan without HTTP calls
 *   --json                                        Emit machine-readable JSON on stdout
 *
 * Security: API key is read ONLY from M5_API_KEY or HOMESERVER_API_KEY. Passing --api-key in argv
 * is rejected (exit 2) so secrets never appear in /proc/<pid>/cmdline.
 *
 * Exit codes:
 *   0  --dry-run succeeded, or every check returned "enforced"
 *   1  One or more checks returned "ignored" or "inconclusive"
 *   2  Usage / validation error
 */

import { parseBaseUrl } from "../src/homeserver/overflow-contract-probe.js";
import {
  planResponseFormatProbe,
  runResponseFormatProbe,
  validateProbeModel,
  type ResponseFormatProbeMode,
  type ResponseFormatProbeReport,
} from "../src/homeserver/response-format-probe.js";

class UsageError extends Error {}

interface ParsedArgs {
  baseUrl: string;
  models: string[];
  mode: ResponseFormatProbeMode;
  timeoutMs: number;
  dryRun: boolean;
  json: boolean;
}

function parseMode(raw: string): ResponseFormatProbeMode {
  if (raw === "json_object" || raw === "json_schema" || raw === "both") return raw;
  throw new UsageError("invalid --mode (expected json_object, json_schema, or both)");
}

function parseArgs(argv: string[]): ParsedArgs {
  let baseUrl: string | undefined;
  const models: string[] = [];
  let mode: ResponseFormatProbeMode = "both";
  let timeoutMs = 60_000;
  let dryRun = false;
  let json = false;

  const value = (i: number): string => {
    const v = argv[i + 1];
    if (v === undefined) throw new UsageError("an option is missing its value");
    return v;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--api-key" || arg.startsWith("--api-key=")) {
      throw new UsageError("--api-key in argv is forbidden; set M5_API_KEY or HOMESERVER_API_KEY");
    } else if (arg === "--base-url") {
      baseUrl = value(i);
      i += 1;
    } else if (arg === "--model") {
      models.push(value(i));
      i += 1;
    } else if (arg === "--mode") {
      mode = parseMode(value(i));
      i += 1;
    } else if (arg === "--timeout-ms") {
      const raw = value(i);
      if (!/^[0-9]{1,9}$/.test(raw) || Number(raw) < 1) {
        throw new UsageError("invalid --timeout-ms (expected positive integer)");
      }
      timeoutMs = Number(raw);
      i += 1;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--json") {
      json = true;
    } else {
      throw new UsageError("unknown option");
    }
  }

  if (!baseUrl) throw new UsageError("--base-url is required");
  if (models.length === 0) throw new UsageError("at least one --model is required");

  const normalizedBaseUrl = parseBaseUrl(baseUrl);
  const validatedModels = models.map((m) => validateProbeModel(m));
  return { baseUrl: normalizedBaseUrl, models: validatedModels, mode, timeoutMs, dryRun, json };
}

function renderReportText(report: ResponseFormatProbeReport): string {
  const lines: string[] = [];
  lines.push(`response-format-probe (${report.source}): ${report.allEnforced ? "PASS" : "FAIL"}`);
  for (const target of report.results) {
    for (const check of target.checks) {
      const status = check.httpStatus === null ? "no-http" : `HTTP ${check.httpStatus}`;
      const reasonSuffix = check.reasons.length > 0 ? ` [${check.reasons.join(", ")}]` : "";
      lines.push(`- ${target.model} ${check.check}: ${check.verdict} (${status})${reasonSuffix}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.dryRun) {
    const plan = planResponseFormatProbe(args.models, args.mode);
    if (args.json) {
      process.stdout.write(`${JSON.stringify({ dryRun: true, baseUrl: args.baseUrl, mode: args.mode, timeoutMs: args.timeoutMs, targets: plan }, null, 2)}\n`);
    } else {
      process.stdout.write(`response-format-probe dry-run: ${plan.length} model(s), mode=${args.mode}, timeoutMs=${args.timeoutMs}\n`);
      for (const item of plan) {
        process.stdout.write(`- ${item.model}: ${item.checks.join(", ")} (${item.requestCount} request(s))\n`);
      }
    }
    process.exitCode = 0;
    return;
  }

  const apiKey = process.env["M5_API_KEY"] ?? process.env["HOMESERVER_API_KEY"];
  if (!apiKey) {
    throw new UsageError("M5_API_KEY or HOMESERVER_API_KEY must be set");
  }

  const report = await runResponseFormatProbe(args.models, {
    baseUrl: args.baseUrl,
    apiKey,
    mode: args.mode,
    timeoutMs: args.timeoutMs,
  });
  process.stdout.write(args.json ? `${JSON.stringify(report, null, 2)}\n` : renderReportText(report));
  process.exitCode = report.allEnforced ? 0 : 1;
}

main().catch((err: unknown) => {
  const message = err instanceof UsageError
    ? err.message
    : err instanceof Error && /^(base-url-|model-|timeout-|models-)/.test(err.message)
      ? err.message
      : "failed";
  process.stderr.write(`response-format-probe: ${message}\n`);
  process.exitCode = 2;
});
