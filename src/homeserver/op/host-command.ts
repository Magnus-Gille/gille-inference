/**
 * `npm run op -- host [summary|alerts|history|full] [rader]` (INFER-594, delivery 3): the M5 host
 * observer's report in the owner's own terminal. It reads the same files through the same code as the
 * gateway tool `host_snapshot`, so both show the same view. It needs no sudo, no key and no running
 * gateway, and changes nothing.
 */
import { hostSnapshotArgumentProblem, readHostSnapshot } from "../host-snapshot.js";
import type { OpHost } from "./host.js";

const USAGE = "Användning: npm run op -- host [summary|alerts|history|full] [antal rader, bara för alerts och history]";

/** The files belong to the observer's account, so nothing in them may steer the owner's terminal. */
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/g;

/** Exit code: 0 = shown, 1 = something is missing, outdated or incomplete, 2 = wrong arguments. */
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
  const show = (text: string): void => {
    for (const line of text.split("\n")) host.print(line.replace(CONTROL_CHARACTERS, "?"));
  };
  if (result.isError) {
    show(result.text);
    return 1;
  }
  show(view === "summary" ? result.text : JSON.stringify(result.structuredContent, null, 2));
  return (result.structuredContent as { warnings: string[] }).warnings.length > 0 ? 1 : 0;
}
