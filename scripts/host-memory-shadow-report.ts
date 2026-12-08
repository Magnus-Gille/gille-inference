/**
 * host-memory-shadow-report.ts — gate C evidence for host-memory admission (INFER-555, INFER-352).
 *
 * Read-only. Aggregates the gateway's content-blind `host_memory_admission` decision lines.
 * Run it on the box against the journal, or anywhere against an exported log file:
 *
 *   journalctl -u home-gateway.service -o cat --since "2026-12-08 20:59:00 UTC" \
 *     | npx tsx scripts/host-memory-shadow-report.ts --since 2026-12-08T20:59:00Z
 *   npx tsx scripts/host-memory-shadow-report.ts --json decisions.log
 *
 * Flags: --since ISO, --until ISO, --oom-start N, --oom-end N (host oom_kill counter), --json.
 * Input: file paths, or stdin when none are given. Output: Markdown (default) or JSON on stdout.
 */
import { readFileSync } from "node:fs";
import {
  buildShadowReport,
  parseAdmissionLog,
  renderShadowReport,
  type ReportOptions,
} from "../src/homeserver/host-memory-shadow-report.js";

function parseArgs(argv: string[]): { files: string[]; json: boolean; options: ReportOptions } {
  const files: string[] = [];
  const options: ReportOptions = {};
  let json = false;
  const value = (i: number, flag: string): string => {
    const v = argv[i + 1];
    if (v === undefined) throw new Error(`${flag} needs a value`);
    return v;
  };
  const integer = (raw: string, flag: string): number => {
    if (!/^[0-9]+$/.test(raw)) throw new Error(`${flag} must be a non-negative integer`);
    return Number(raw);
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--json") json = true;
    else if (arg === "--since") { options.since = value(i, arg); i += 1; }
    else if (arg === "--until") { options.until = value(i, arg); i += 1; }
    else if (arg === "--oom-start") { options.oomKillStart = integer(value(i, arg), arg); i += 1; }
    else if (arg === "--oom-end") { options.oomKillEnd = integer(value(i, arg), arg); i += 1; }
    else if (arg.startsWith("--")) throw new Error(`unknown flag ${arg}`);
    else files.push(arg);
  }
  return { files, json, options };
}

function main(): void {
  const { files, json, options } = parseArgs(process.argv.slice(2));
  const text = files.length === 0
    ? readFileSync(0, "utf8")
    : files.map((file) => readFileSync(file, "utf8")).join("\n");
  const { records, skippedLines } = parseAdmissionLog(text);
  const report = buildShadowReport(records, skippedLines, options);
  process.stdout.write(json ? `${JSON.stringify(report, null, 2)}\n` : renderShadowReport(report));
}

try {
  main();
} catch (err) {
  process.stderr.write(`host-memory-shadow-report: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(2);
}
