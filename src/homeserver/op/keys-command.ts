/**
 * `npm run op -- keys [sweep]` (INFER-577): one place to see and clean the short-lived operator
 * keys, so nobody has to inspect or juggle keys by hand. Only `op-*` aliases are ever shown or
 * touched; other credentials are filtered out before anything is printed.
 */
import { COMMON_ERRORS, OpError, describeError } from "./errors.js";
import type { OpHost } from "./host.js";
import { swedishTime, v } from "./journal.js";
import { KeyBroker, runOfAlias } from "./keys.js";
import type { Procedure } from "./procedure.js";
import { listRuns, lockPath } from "./state.js";

export async function keysCommand(host: OpHost, procs: readonly Procedure[], sweep: boolean, runRoot = "/run/m5-op"): Promise<number> {
  const keys = new KeyBroker(host, runRoot);
  const open = new Set(procs.flatMap((p) => listRuns(host, p.name).filter((s) => s.phase === "created" || s.phase === "started").map((s) => s.runId)));
  if (sweep && !host.tryLock(lockPath(host))) {
    for (const line of describeError(COMMON_ERRORS, new OpError("LOCKED"))) host.print(line);
    return 1;
  }
  try {
    host.print("Nyckelinventariet läses i gatewayens namnrymd; det kräver sudo.");
    if (!(await host.sudoValidate())) throw new OpError("SUDO_DENIED");
    try {
      const active = (await keys.inventory()).filter((k) => k.status === "active");
      if (active.length === 0) host.print("Inga aktiva op-nycklar.");
      for (const k of active) {
        const run = runOfAlias(k.alias);
        const owner = run !== null && open.has(run) ? "pågående körning" : "ingen pågående körning";
        host.print(`${v(k.alias)}  scope ${v(k.scope)}  giltig till ${v(k.expiresAt === null ? "aldrig (!)" : swedishTime(k.expiresAt))}  (${owner})`);
      }
      if (!sweep) {
        if (active.some((k) => !open.has(runOfAlias(k.alias) ?? ""))) host.print("Städa nycklar utan pågående körning:  npm run op -- keys sweep");
        return 0;
      }
      let revoked = 0;
      for (const k of active) {
        if (open.has(runOfAlias(k.alias) ?? "")) continue;
        if (await keys.revoke(k.alias)) revoked += 1;
      }
      for (const dir of await keys.runDirs()) {
        if (!open.has(dir)) await keys.removeRunDir(dir);
      }
      const left = (await keys.inventory()).filter((k) => k.status === "active" && !open.has(runOfAlias(k.alias) ?? ""));
      if (left.length > 0) throw new OpError("KEY_REVOKE_FAILED", left.map((k) => `kvar: ${v(k.alias)}`));
      host.print(`Städat: ${revoked} nycklar återkallade; /run/m5-op utan pågående körningar tömt.`);
      return 0;
    } finally {
      await host.sudoForget();
    }
  } catch (error) {
    const op = error instanceof OpError ? error : new OpError("INTERNAL");
    for (const line of describeError(COMMON_ERRORS, op)) host.print(line);
    return 1;
  } finally {
    if (sweep) host.unlock(lockPath(host));
  }
}
