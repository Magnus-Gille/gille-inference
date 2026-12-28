/**
 * Registered operator procedures (INFER-577, ADR-011). A new guided task is one more entry here:
 * a `Procedure` with its own preflight, unit and finish check; the engine, key broker, sudo
 * handling, resumption and error reporting are shared.
 */
import type { Procedure } from "./procedure.js";
import { createCanaryProcedure, DEFAULT_CANARY_PATHS } from "./procedures/canary.js";
import { createGateBProcedure } from "./procedures/gate-b.js";
import { createRosterProcedure, createRosterRecoverProcedure, createRosterRemoveProcedure, createRosterResidentsProcedure } from "./procedures/roster.js";

export interface ProcedureOptions {
  /** Reviewed canary config path (repo-relative, already validated by op.ts). */
  canaryConfigPath?: string;
  /** Comma-separated models gate B measures instead of its default plan (validated by op.ts). */
  gateBModels?: string;
}

export function procedures(options: ProcedureOptions = {}): Procedure[] {
  const canaryPaths = options.canaryConfigPath === undefined
    ? DEFAULT_CANARY_PATHS
    : { ...DEFAULT_CANARY_PATHS, config: options.canaryConfigPath, explicitConfig: true };
  return [createGateBProcedure(undefined, options.gateBModels), createCanaryProcedure(canaryPaths), createRosterProcedure(), createRosterRecoverProcedure(), createRosterRemoveProcedure(), createRosterResidentsProcedure()];
}
