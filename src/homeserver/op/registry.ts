/**
 * Registered operator procedures (INFER-577, ADR-011). A new guided task is one more entry here:
 * a `Procedure` with its own preflight, unit and finish check; the engine, key broker, sudo
 * handling, resumption and error reporting are shared.
 */
import type { Procedure } from "./procedure.js";
import { createCanaryProcedure } from "./procedures/canary.js";
import { createGateBProcedure } from "./procedures/gate-b.js";
import { createRosterProcedure } from "./procedures/roster.js";

export function procedures(): Procedure[] {
  return [createGateBProcedure(), createCanaryProcedure(), createRosterProcedure()];
}
