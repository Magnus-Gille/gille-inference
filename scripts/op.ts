#!/usr/bin/env tsx
/**
 * op.ts — guided operator procedures on the M5 (INFER-577, ADR-011).
 *
 * USAGE (as magnus on the M5, in ~/repos/gille-inference)
 *   npm run op -- list
 *   npm run op -- <procedure> plan|run|status|stop|finish|abort
 *   npm run op -- keys [sweep]
 *   npm run op -- host [summary|alerts|history|full] [lines]   what runs on the M5 (read-only, INFER-594)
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
import { hostCommand } from "../src/homeserver/op/host-command.js";
import { keysCommand } from "../src/homeserver/op/keys-command.js";
import { procedures } from "../src/homeserver/op/registry.js";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function usage(host: OpHost): void {
  host.print("Användning (på M5, som magnus, i ~/repos/gille-inference):");
  host.print("  npm run op -- list                       visa uppgifterna");
  host.print("  npm run op -- <uppgift> plan             vad som kommer att hända (ändrar inget)");
  host.print("  npm run op -- canary plan|run [--config <namn>]   välj deploy/canary/<namn>.json (standard: current)");
  host.print("  npm run op -- gate-b plan|run [--models <m1,m2>]   mät bara dessa modeller, fem laddningar var (INFER-690)");
  host.print("  npm run op -- roster recover [plan|run|status|stop|finish|abort]   återställ avbruten modelländring i exklusivt fönster (INFER-620)");
  host.print("  npm run op -- roster remove [plan|run|status|stop|finish|abort]   ta bort modellerna i deploy/roster/remove.json, filerna ligger kvar (INFER-750)");
  host.print("  npm run op -- roster residents [plan|run|status|stop|finish|abort]   välj vilka modeller som ligger laddade ihop, enligt deploy/roster/residents.json (INFER-746)");
  host.print("  npm run op -- <uppgift> run              kontrollera, torrköra och starta (en bekräftelse)");
  host.print("  npm run op -- <uppgift> status           läge och journal");
  host.print("  npm run op -- <uppgift> stop             stoppa snällt");
  host.print("  npm run op -- <uppgift> finish           vänta, verifiera, återkalla nyckeln, visa resultatet");
  host.print("  npm run op -- <uppgift> abort            städa från vilket läge som helst");
  host.print("  npm run op -- keys [sweep]               visa (eller städa) kortlivade op-nycklar");
  host.print("  npm run op -- host [summary|alerts|history|full] [rader]   vad som körs på M5:an just nu (läser bara)");
  host.print("Agentstart efter ägarens ja i chatten (INFER-655, bara uppgifter som tillåter det):");
  host.print("  npm run op -- <uppgift> run --approved-by-chat <ref> --not-after <UTC> --residents <m1,m2|-> --expect runner=<sha12> --expect k=v ... [--no-wait]");
}

/** A chat message id: never option-shaped (an unset shell variable must not turn `--no-wait` into a yes). */
const REF = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{5,119}$/;
const FACT = /^([a-zA-Z][a-zA-Z0-9]{0,31})=([A-Za-z0-9_.:,-]{1,300})$/;
/** The approved prior-resident llama-swap models: comma-separated ids, or "-" for none. */
const RESIDENTS = /^(-|[A-Za-z0-9_.:-]{1,80}(,[A-Za-z0-9_.:-]{1,80}){0,15})$/;

/** Reviewed canary config name (INFER-645): maps strictly to deploy/canary/<name>.json. */
const CONFIG_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Models for gate B: comma-separated ids, no option-shaped or empty entry. */
const MODELS = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}(,[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}){0,6}$/;

/**
 * `plan`/`run` flags (INFER-655, INFER-645). `--expect` is only meaningful with
 * `--approved-by-chat`, which needs `--not-after`, `--residents` and at least `runner`.
 * `--config <name>` selects a reviewed file under deploy/canary/ (canary plan|run only).
 * `--models <m1,m2>` replaces gate B's default plan (gate-b plan|run only, INFER-690).
 * Returns null on any invalid or disallowed flag combination.
 */
export function parseRunFlags(flags: readonly string[]): {
  agentApproval?: { ref: string; expect: Record<string, string>; notAfter: string; residents: string };
  noWait?: boolean;
  configName?: string;
  models?: string;
} | null {
  let ref: string | undefined;
  let notAfter: string | undefined;
  let residents: string | undefined;
  let configName: string | undefined;
  let models: string | undefined;
  const expect: Record<string, string> = {};
  let noWait = false;
  for (let i = 0; i < flags.length; i += 1) {
    const f = flags[i]!;
    if (f === "--no-wait") { if (noWait) return null; noWait = true; continue; }
    const value = flags[i + 1];
    if (value === undefined) return null;
    if (f === "--config") {
      if (configName !== undefined || !CONFIG_NAME.test(value)) return null;
      configName = value;
    } else if (f === "--models") {
      if (models !== undefined || value.length > 300 || !MODELS.test(value)) return null;
      models = value;
    } else if (f === "--approved-by-chat") {
      if (ref !== undefined || !REF.test(value)) return null;
      ref = value;
    } else if (f === "--residents") {
      if (residents !== undefined || !RESIDENTS.test(value)) return null;
      residents = value;
    } else if (f === "--not-after") {
      if (notAfter !== undefined || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?Z$/.test(value) || !Number.isFinite(Date.parse(value))) return null;
      notAfter = value;
    } else if (f === "--expect") {
      const m = FACT.exec(value);
      if (m === null || m[1]! in expect) return null;
      expect[m[1]!] = m[2]!;
    } else {
      return null;
    }
    i += 1;
  }
  if (ref === undefined && (Object.keys(expect).length > 0 || notAfter !== undefined || residents !== undefined)) return null;
  if (ref !== undefined && (expect["runner"] === undefined || notAfter === undefined || residents === undefined)) return null;
  return {
    ...(ref === undefined || notAfter === undefined || residents === undefined ? {} : { agentApproval: { ref, expect, notAfter, residents } }),
    ...(noWait ? { noWait } : {}),
    ...(configName === undefined ? {} : { configName }),
    ...(models === undefined ? {} : { models }),
  };
}

export async function main(argv: string[], host: OpHost = realHost()): Promise<number> {
  let [first, second, ...flags] = argv;
  const variants: Record<string, string> = { recover: "roster-rec", remove: "roster-rm", residents: "roster-res" };
  if (first === "roster" && second !== undefined && Object.hasOwn(variants, second)) {
    first = variants[second];
    if (flags[0] !== undefined && (ACTIONS as readonly string[]).includes(flags[0])) {
      second = flags[0];
      flags = flags.slice(1);
    } else {
      second = "run";
    }
  }
  const parsed = parseRunFlags(flags);
  const configPath = parsed?.configName === undefined ? undefined : `deploy/canary/${parsed.configName}.json`;
  const all = procedures({
    ...(configPath === undefined ? {} : { canaryConfigPath: configPath }),
    ...(parsed?.models === undefined ? {} : { gateBModels: parsed.models }),
  });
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
  if (first === "host") {
    return hostCommand(host, argv.slice(1));
  }
  const proc = all.find((p) => p.name === first);
  const hasRunOnlyFlags = parsed !== null && (parsed.agentApproval !== undefined || parsed.noWait === true);
  const hasConfigFlag = parsed !== null && parsed.configName !== undefined;
  const flagsOk = parsed !== null
    && (!hasRunOnlyFlags || second === "run")
    && (parsed.models === undefined || (first === "gate-b" && (second === "plan" || second === "run")))
    && (!hasConfigFlag || (first === "canary" && (second === "plan" || second === "run")));
  if (proc === undefined || second === undefined || !(ACTIONS as readonly string[]).includes(second) || !flagsOk) {
    for (const line of describeError(COMMON_ERRORS, new OpError(proc === undefined ? "UNKNOWN_PROCEDURE" : "USAGE"))) host.print(line);
    return 2;
  }
  const engineOpts = parsed === null ? {} : {
    ...(parsed.agentApproval === undefined ? {} : { agentApproval: parsed.agentApproval }),
    ...(parsed.noWait ? { noWait: parsed.noWait } : {}),
  };
  return new Engine(proc, { host, repo: REPO, node: process.execPath, ...engineOpts }).dispatch(second as Action);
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
