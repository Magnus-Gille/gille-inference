/**
 * `npm run op -- host [summary|alerts|history|full] [rader]` (INFER-594, delivery 3): the M5 host
 * observer's report in the owner's own terminal. It reads the same files through the same code as the
 * gateway tool `host_snapshot`, so both show the same view. It needs no sudo, no key and no running
 * gateway, and changes nothing.
 */
import { hostSnapshotArgumentProblem, readHostSnapshot } from "../host-snapshot.js";
import type { OpHost } from "./host.js";

const USAGE = "Användning: npm run op -- host [summary|alerts|history|full] [antal rader, bara för alerts och history]";

/** Exit code: 0 = shown, 1 = no snapshot or an outdated one, 2 = wrong arguments. */
export async function hostCommand(
  host: Pick<OpHost, "print">,
  argv: readonly string[],
  options: { dir?: string; nowMs?: number } = {},
): Promise<number> {
  const [view = "summary", lines, ...rest] = argv;
  const args: Record<string, unknown> = { view, ...(lines === undefined ? {} : { lines: /^\d+$/.test(lines) ? Number(lines) : lines }) };
  const linesMisplaced = lines !== undefined && view !== "alerts" && view !== "history";
  if (rest.length > 0 || linesMisplaced || hostSnapshotArgumentProblem(args) !== null) {
    host.print(USAGE);
    return 2;
  }
  const result = await readHostSnapshot(args, options);
  if (result.isError) {
    host.print(result.text);
    return 1;
  }
  const text = view === "summary" ? result.text : JSON.stringify(result.structuredContent, null, 2);
  for (const line of text.split("\n")) host.print(line);
  return (result.structuredContent as { stale: boolean }).stale ? 1 : 0;
}
