/**
 * Allow-list logging for the operator tool (INFER-577).
 *
 * The tool never reads a key (root writes it straight into /run/m5-op and systemd hands it to the
 * unit), so there is nothing secret in its memory to leak. On top of that, everything it prints or
 * writes is built from fixed text plus values that pass `safeValue`: a closed field list and a
 * narrow character set with a length cap. A value that does not pass is replaced by a marker, not
 * scrubbed with a regex, so unexpected command output can never reach stdout, the journal or the
 * receipt verbatim.
 */
import type { OpHost } from "./host.js";

const SAFE = /^[A-Za-z0-9ÅÄÖåäö _.,:;/@+=()%'"#<>[\]|*`!?~-]{0,400}$/;
/**
 * Anything shaped like a bearer key is refused even if it fits the charset: the `hs_<tier>_`
 * prefix, or a long token-like run that is not plain lowercase hex (git and sha256 digests are).
 */
function keyShaped(value: string): boolean {
  if (/hs_[a-z]+_/i.test(value)) return true;
  return (value.match(/[A-Za-z0-9_-]{40,}/g) ?? []).some((run) => !/^[0-9a-f]+$/.test(run));
}

export function safeValue(value: unknown): string {
  if (value === null || value === undefined) return "-";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "-";
  if (typeof value === "boolean") return value ? "ja" : "nej";
  if (typeof value !== "string") return "[ej visad]";
  if (!SAFE.test(value) || keyShaped(value)) return "[ej visad]";
  return value;
}

export const JOURNAL_FIELDS = [
  "procedure", "runId", "step", "status", "code", "unit", "alias", "scope", "expiresAt", "sha",
  "count", "model", "state", "path", "detail", "ttlSeconds", "at", "approvalRef", "approvedFacts", "launcher",
] as const;
export type JournalField = (typeof JOURNAL_FIELDS)[number];
export type JournalFields = Partial<Record<JournalField, string | number | boolean | null>>;

export function journalLine(at: string, event: string, fields: JournalFields): string {
  const out: Record<string, string> = { at: safeValue(at), event: safeValue(event) };
  for (const name of JOURNAL_FIELDS) {
    if (name in fields) out[name] = safeValue(fields[name]);
  }
  return `${JSON.stringify(out)}\n`;
}

export class Journal {
  private path: string | null = null;
  constructor(private readonly host: OpHost) {}

  attach(path: string): void {
    this.path = path;
  }

  event(event: string, fields: JournalFields = {}): void {
    if (this.path === null) return;
    this.host.appendPrivate(this.path, journalLine(new Date(this.host.now()).toISOString(), event, fields));
  }

  /** A line for the owner. Dynamic parts must come through `v`. */
  say(line: string): void {
    this.host.print(line);
  }
}

/** Shorthand for interpolating a dynamic value into an owner-facing line. */
export const v = safeValue;

/** Swedish wall-clock time for an ISO instant, e.g. "tor 11 dec 03:00". */
export function swedishTime(isoOrMs: string | number): string {
  const d = new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return "okänd tid";
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Stockholm",
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(d);
}
