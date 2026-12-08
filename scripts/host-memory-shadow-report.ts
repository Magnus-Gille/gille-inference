/**
 * host-memory-shadow-report.ts — gate C evidence for host-memory admission (INFER-555, INFER-352).
 *
 * Read-only. Aggregates the gateway's content-blind `host_memory_admission` decision lines, one line
 * at a time (memory stays bounded however long the journal is). Run it on the box against the
 * journal, or anywhere against an exported log file:
 *
 *   journalctl -u home-gateway.service -o cat --since "2026-12-08 21:34:00 UTC" \
 *     | npx tsx scripts/host-memory-shadow-report.ts --since 2026-12-08T21:34:00Z
 *   npx tsx scripts/host-memory-shadow-report.ts --json decisions.log
 *
 * Flags: --since ISO, --until ISO, --oom-start N, --oom-end N (host oom_kill counter), --json.
 * Input: file paths, or stdin when none are given. Output: Markdown (default) or JSON on stdout.
 * Errors are fixed messages: no path, argument or file content is echoed.
 */
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import {
  MAX_LINE_CHARS,
  ShadowReportBuilder,
  renderShadowReport,
  type ReportOptions,
} from "../src/homeserver/host-memory-shadow-report.js";

class UsageError extends Error {}

function parseArgs(argv: string[]): { files: string[]; json: boolean; options: ReportOptions } {
  const files: string[] = [];
  const options: ReportOptions = {};
  let json = false;
  const value = (i: number): string => {
    const v = argv[i + 1];
    if (v === undefined) throw new UsageError("an option is missing its value");
    return v;
  };
  const integer = (raw: string): number => {
    if (!/^[0-9]{1,15}$/.test(raw)) throw new UsageError("an oom_kill counter must be a non-negative integer");
    return Number(raw);
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--json") json = true;
    else if (arg === "--since") { options.since = value(i); i += 1; }
    else if (arg === "--until") { options.until = value(i); i += 1; }
    else if (arg === "--oom-start") { options.oomKillStart = integer(value(i)); i += 1; }
    else if (arg === "--oom-end") { options.oomKillEnd = integer(value(i)); i += 1; }
    else if (arg.startsWith("--")) throw new UsageError("unknown option");
    else files.push(arg);
  }
  return { files, json, options };
}

async function feed(builder: ShadowReportBuilder, input: Readable, label: string): Promise<void> {
  input.on("error", () => { /* surfaced through the iterator below */ });
  const lines = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
  try {
    for await (const line of lines) {
      // An overlong line is counted as malformed by the builder without being parsed.
      builder.addLine(line.length > MAX_LINE_CHARS ? `host_memory_admission ${"x".repeat(MAX_LINE_CHARS)}` : line);
    }
  } catch {
    throw new UsageError(`${label} could not be read`);
  }
}

async function main(): Promise<void> {
  const { files, json, options } = parseArgs(process.argv.slice(2));
  const builder = new ShadowReportBuilder(options);
  if (files.length === 0) await feed(builder, process.stdin, "standard input");
  else for (const [index, file] of files.entries()) await feed(builder, createReadStream(file, "utf8"), `input file ${index + 1}`);
  const report = builder.build();
  process.stdout.write(json ? `${JSON.stringify(report, null, 2)}\n` : renderShadowReport(report));
}

main().catch((err: unknown) => {
  const message = err instanceof UsageError || (err instanceof Error && /^invalid (--since|--until) timestamp$|^invalid oom_kill counter$/.test(err.message))
    ? err.message
    : "failed";
  process.stderr.write(`host-memory-shadow-report: ${message}\n`);
  process.exit(2);
});
