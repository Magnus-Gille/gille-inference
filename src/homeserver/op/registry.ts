/**
 * Registered operator procedures (INFER-577, ADR-011). A new guided task is one more entry here:
 * a `Procedure` with its own preflight, unit and finish check; the engine, key broker, sudo
 * handling, resumption and error reporting are shared.
 */
import type { Procedure } from "./procedure.js";
import { createGateBProcedure } from "./procedures/gate-b.js";

export function procedures(): Procedure[] {
  return [createGateBProcedure()];
}
