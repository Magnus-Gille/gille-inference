import { z } from "zod";

/**
 * UTC timestamp grammar accepted by the Zod 3 `z.string().datetime()` these versioned schemas were
 * written against: `YYYY-MM-DDTHH:MM[:SS[.fraction]]Z`. Zod 4 requires seconds, which would reject
 * stored minute-precision plans and observations that were valid before the upgrade.
 */
export const legacyUtcDatetime = () => z.union([z.iso.datetime(), z.iso.datetime({ precision: -1 })]);
