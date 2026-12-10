#!/usr/bin/env tsx
/**
 * op.ts — guided operator procedures on the M5 (INFER-577, ADR-011).
 *
 * USAGE (as magnus on the M5, in ~/repos/gille-inference)
 *   npm run op -- list
 *   npm run op -- <procedure> plan|run|status|stop|finish|abort
 *   npm run op -- keys [sweep]
 *
 * The tool verifies the checkout, checks the host, asks for sudo once, mints a short-lived key
 * that it never sees (root writes it to /run/m5-op, systemd hands it to the unit with
 * LoadCredential=), dry-runs the unit in its exact environment, asks for one typed confirmation
 * and starts it. `finish` verifies the end state before revoking the key; `abort` is safe from any
 * state. See docs/adr-011-guided-operator-procedures.md.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ACTIONS, Engine, type Action } from "../src/homeserver/op/engine.js";
import { COMMON_ERRORS, OpError, describeError } from "../src/homeserver/op/errors.js";
import { realHost, type OpHost } from "../src/homeserver/op/host.js";
import { keysCommand } from "../src/homeserver/op/keys-command.js";
import { procedures } from "../src/homeserver/op/registry.js";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function usage(host: OpHost): void {
  host.print("Användning (på M5, som magnus, i ~/repos/gille-inference):");
  host.print("  npm run op -- list                       visa uppgifterna");
  host.print("  npm run op -- <uppgift> plan             vad som kommer att hända (ändrar inget)");
  host.print("  npm run op -- <uppgift> run              kontrollera, torrköra och starta (en bekräftelse)");
  host.print("  npm run op -- <uppgift> status           läge och journal");
  host.print("  npm run op -- <uppgift> stop             stoppa snällt");
  host.print("  npm run op -- <uppgift> finish           vänta, verifiera, återkalla nyckeln, visa resultatet");
  host.print("  npm run op -- <uppgift> abort            städa från vilket läge som helst");
  host.print("  npm run op -- keys [sweep]               visa (eller städa) kortlivade op-nycklar");
}

export async function main(argv: string[], host: OpHost = realHost()): Promise<number> {
  const [first, second, ...rest] = argv;
  const all = procedures();
  if (first === undefined || first === "help" || first === "--help" || first === "-h") {
    usage(host);
    return first === undefined ? 1 : 0;
  }
  if (first === "list") {
    for (const p of all) host.print(`${p.name.padEnd(10)} ${p.title}`);
    return 0;
  }
  if (first === "keys") {
    return keysCommand(host, all, second === "sweep");
  }
  const proc = all.find((p) => p.name === first);
  if (proc === undefined || second === undefined || !(ACTIONS as readonly string[]).includes(second) || rest.length > 0) {
    for (const line of describeError(COMMON_ERRORS, new OpError(proc === undefined ? "UNKNOWN_PROCEDURE" : "USAGE"))) host.print(line);
    return 2;
  }
  return new Engine(proc, { host, repo: REPO, node: process.execPath }).dispatch(second as Action);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    () => {
      console.log("FEL INTERNAL: oväntat fel i verktyget.");
      process.exitCode = 1;
    },
  );
}
