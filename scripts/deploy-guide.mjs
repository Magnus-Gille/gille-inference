#!/usr/bin/env node
/**
 * Guided gateway deploy from the owner's Mac (INFER-578, ADR-011's Mac-side counterpart).
 *
 *   npm run deploy:gateway -- plan <full-sha>
 *   npm run deploy:gateway -- run <full-sha> --live <sha12|none> [--approved-by-chat <ref>]
 *   npm run deploy:gateway -- verify | status | abort
 *
 * This is a wrapper, not a second deployer: every change on the M5 is made by the release's own
 * `scripts/deploy-gateway.sh`, started from a temporary worktree at exactly the named commit, so its
 * source-identity gate, `git archive` payload and probes all apply unchanged.
 *
 * The owner key is read from Keychain through `m5-auth`, held in this process, and given only to the
 * environment of the one `deploy` child. It is never printed, written or put in argv.
 */
import { createHash, randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { loadM5Config } from "../client/m5.mjs";
import { redactText, validateProfileConfig } from "../client/m5-client.mjs";
import { assertSshTarget } from "../client/m5-provision.mjs";
import { resolveTailnetGatewayUrl } from "../client/m5-rotate-owner.mjs";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const LIVE_DIR = "/home/magnus/home-server-eval";
const FULL_SHA = /^[0-9a-f]{40}$/;
const LIVE_ARG = /^(?:[0-9a-f]{12}|none)$/;
const APPROVAL_REF = /^[A-Za-z0-9_:/.-]{8,200}$/;
const CONFIRM_WORD = "driftsätt";
const ACTIVITY_MAX_AGE_S = 90; // The gateway writes the file every 15 s.
// Read-only and without a key: the units deploy-gateway.sh refuses on, then the gateway's own activity file.
const READ_ACTIVITY = [
  "units=$(timeout 10 systemctl list-units --state=active,activating,deactivating,reloading --no-legend --plain 'canary-*.service' 'gate-b-*.service' 'roster-*.service') || exit 1",
  'printf "%s\n" "$units"',
  "echo ---",
  "date +%s",
  "timeout 10 sudo -n cat /run/home-gateway/activity.json",
].join("; ");
// The deploy script reads many DEPLOY_* overrides; a leftover one must not steer a guided deploy.
const INHERITED_ENV = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "SSH_AUTH_SOCK"];

/** What happened and what to do next, in the owner's language. */
export const ERRORS = {
  USAGE: ["Fel användning.", "Kör `npm run deploy:gateway -- help`."],
  LOCKED: ["En annan guidad driftsättning pågår på den här datorn.", "Vänta tills den är klar; `status` visar läget."],
  COMMIT_UNKNOWN: ["Commiten finns inte i repot efter en hämtning från origin.", "Kontrollera att hela commit-id:t är rätt."],
  COMMIT_NOT_MERGED: ["Commiten ligger inte på origin/main.", "Merga den först; bara mergad kod driftsätts."],
  FETCH_FAILED: ["Kunde inte hämta origin/main.", "Kontrollera nätet och GitHub-inloggningen och försök igen."],
  CONFIG: ["m5-profilen eller sökvägen till m5-auth är ogiltig.", "Kontrollera ~/.config/m5/config.json, --profile och --auth-helper."],
  M5_UNREACHABLE: ["M5:an svarar inte över ssh.", "Kontrollera Tailscale och `ssh m5`, och försök igen."],
  LIVE_CHANGED: ["Gatewayen kör inte längre den version som godkändes; inget ändrades.", "Kör `plan` igen och be om ett nytt ja."],
  KEY_UNAVAILABLE: ["Ägarnyckeln kunde inte läsas ur nyckelringen.", "Lås upp nyckelringen och kör `m5-auth --check --tailnet`."],
  KEY_REJECTED: ["Gatewayen godtog inte ägarnyckeln, eller gick inte att nå.", "Kör `m5-auth --check --tailnet`; är nyckeln för gammal byts den med `m5 rotate-owner`. Är det gatewayen som är trasig: kör om med --allow-during-maintenance."],
  DRY_RUN_FAILED: ["Torrkörningen stoppades av deploy-skriptet; inget ändrades.", "Läs raderna ovan, åtgärda och kör `plan` igen."],
  CONFIRM_REQUIRED: ["Starten kräver en terminal, eller en hänvisning till Magnus ja i chatten.", "Kör i en terminal, eller ange --approved-by-chat."],
  INTERRUPTED: ["Körningen avbröts; inget ändrades på M5:an.", "Kör samma kommando igen när du vill fortsätta."],
  NOT_CONFIRMED: ["Bekräftelseordet skrevs inte; inget ändrades.", "Kör `run` igen när du vill driftsätta."],
  APPROVAL_USED: ["Det här godkännandet har redan startat en driftsättning.", "Be om ett nytt ja."],
  DEPLOY_FAILED: ["Driftsättningen blev inte godkänd av deploy-skriptet.", "Läs raderna ovan och kör `status`. Rätta och kör om, eller driftsätt den förra versionen igen."],
  VERIFY_FAILED: ["Efterkontrollen hittade en avvikelse.", "Läs raderna ovan. Kör `verify` igen när den är åtgärdad."],
  NOT_ABORTABLE: ["En driftsättning kör just nu och kan inte avbrytas säkert härifrån.", "Vänta tills den är klar; `status` visar läget."],
  WORKTREE_FAILED: ["Kunde inte skapa eller ta bort den tillfälliga arbetskopian.", "Kör `abort` för att städa och försök igen."],
};

export class GuideError extends Error {
  constructor(code, detail) {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}

/** What a deploy may be refused by (`blocking`) or interrupt (`notes`), or undefined when the answer cannot be trusted. */
export function readActivity(text) {
  const [units, rest] = text.split(/^---\n/m);
  const [clock, ...json] = (rest ?? "").split("\n");
  let activity;
  try { activity = JSON.parse(json.join("\n")); } catch { return undefined; }
  if (activity?.schema !== "home-gateway-activity/v1" || !["off", "guest", "exclusive"].includes(activity.maintenance) || typeof activity.model_hold !== "boolean") return undefined;
  if (!(Math.abs(Number(clock) - activity.written_at_ms / 1000) <= ACTIVITY_MAX_AGE_S)) return undefined;
  const counts = [activity.inflight, activity.queued, activity.async_jobs ?? 0];
  if (!counts.every((value) => Number.isSafeInteger(value) && value >= 0)) return undefined;
  const calls = counts.reduce((sum, value) => sum + value, 0);
  return {
    blocking: [
      ...units.split("\n").map((line) => line.trim().split(/\s+/)[0]).filter(Boolean)
        .map((unit) => (/^[A-Za-z0-9@_.:\\-]+\.service$/.test(unit) ? unit : "en okänd enhet")),
      ...(activity.maintenance === "exclusive" ? ["en exklusiv underhållsspärr"] : []),
      ...(activity.model_hold ? ["en modellspärr för en lång körning"] : []),
    ],
    notes: [
      ...(activity.maintenance === "guest" ? ["gästerna är avstängda för underhåll; omstarten häver det"] : []),
      ...(calls > 0 ? [`${calls} anrop eller jobb pågår eller väntar i gatewayen och kan avbrytas av omstarten`] : []),
      // The file's contract: null means that a job store could not be read, so assume work.
      ...(activity.async_jobs === null ? ["det går inte att se om bakgrundsjobb pågår i gatewayen"] : []),
    ],
  };
}

/** GitHub puts the pull request's title in the merge commit's body; its subject only names the branch. */
export function describeCommit(hash, subject, body = "") {
  const pull = /^Merge pull request (#\d+) from /.exec(subject)?.[1];
  const title = body.split("\n").find((line) => line.trim())?.trim();
  // Someone approves what this line says, so no control or direction characters.
  return (pull && title ? `${hash} ${title} (${pull})` : `${hash} ${subject}`).replace(/[\p{Cc}\p{Cf}]/gu, "");
}

export function parseArgs(argv) {
  const [command = "help", ...rest] = argv;
  if (["help", "--help", "-h"].includes(command)) return { command: "help" };
  const usage = (detail) => new GuideError("USAGE", detail);
  const takesSha = command === "plan" || command === "run";
  if (!takesSha && !["verify", "status", "abort"].includes(command)) throw usage("Okänt kommando.");
  const valueFlags = { "--m5-host": "host" };
  const booleanFlags = {};
  if (takesSha) {
    Object.assign(valueFlags, { "--profile": "profile", "--auth-helper": "authHelper" });
    Object.assign(booleanFlags, { "--force-restart": "forceRestart", "--allow-during-maintenance": "allowDuringMaintenance" });
  }
  if (command === "verify") valueFlags["--profile"] = "profile";
  if (command === "run") Object.assign(valueFlags, { "--live": "live", "--approved-by-chat": "approvalRef" });
  const args = { command };
  const positional = [];
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    const name = Object.hasOwn(valueFlags, arg) ? valueFlags[arg] : Object.hasOwn(booleanFlags, arg) ? booleanFlags[arg] : undefined;
    if (name === undefined) {
      if (arg.startsWith("-")) throw usage(`Argument ${index + 1} är ingen flagga för ${command}.`);
      positional.push(arg);
      continue;
    }
    if (args[name] !== undefined) throw usage(`${arg} får anges en gång.`);
    if (Object.hasOwn(booleanFlags, arg)) { args[name] = true; continue; }
    index += 1;
    if (rest[index] === undefined || rest[index].startsWith("-")) throw usage(`${arg} kräver ett värde.`);
    args[name] = rest[index];
  }
  if (positional.length !== (takesSha ? 1 : 0)) throw usage(takesSha ? "Ange exakt en commit." : `${command} tar inga fler argument.`);
  if (takesSha) {
    if (!FULL_SHA.test(positional[0])) throw usage("Commiten ska vara hela id:t med 40 tecken.");
    args.sha = positional[0];
  }
  if (command === "run") {
    if (!LIVE_ARG.test(args.live ?? "")) throw usage("--live ska vara de 12 tecken som `plan` visade, eller none.");
    if (args.approvalRef !== undefined && !APPROVAL_REF.test(args.approvalRef)) throw usage("--approved-by-chat ska vara ett meddelande-id.");
  }
  return args;
}

/** Collects a child's output, optionally passing it on line by line with `secret` removed. */
function createRunner() {
  const run = (command, args, { cwd, env, secret, echo, onSpawn } = {}) => new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    if (child.pid) onSpawn?.(child.pid);
    let stdout = "";
    const forward = (stream, keep) => {
      stream.setEncoding("utf8");
      let pending = "";
      const line = (text) => echo(redactText(text, secret ? [secret] : []));
      stream.on("data", (chunk) => {
        if (keep) stdout += chunk;
        if (!echo) return;
        const lines = (pending + chunk).split("\n");
        pending = lines.pop();
        lines.forEach(line);
      });
      stream.on("end", () => { if (echo && pending) line(pending); });
    };
    forward(child.stdout, !echo);
    forward(child.stderr, false);
    // Ctrl-C reaches the child directly; stay alive to record how it ended.
    const passOn = (signal) => { run.interrupted = true; child.kill(signal); };
    const ignore = () => { run.interrupted = true; };
    process.on("SIGINT", ignore);
    process.on("SIGTERM", passOn);
    process.on("SIGHUP", passOn);
    const finish = (code) => {
      process.removeListener("SIGINT", ignore);
      process.removeListener("SIGTERM", passOn);
      process.removeListener("SIGHUP", passOn);
      resolve({ code, stdout });
    };
    child.on("error", () => finish(127));
    child.on("close", (code) => finish(code ?? 1));
  });
  return run;
}

function askInTerminal(question) {
  if (!process.stdin.isTTY) return Promise.resolve(undefined);
  const reader = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    reader.on("close", () => resolve(""));
    reader.question(question, (answer) => { resolve(answer.trim()); reader.close(); });
  });
}

/** A pid is reused after a while, so a process is known by its pid and start time together. */
function identify(pid) {
  const ps = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { PATH: process.env.PATH, LC_ALL: "C", TZ: "UTC" } });
  return { pid, start: ps.status === 0 ? ps.stdout.trim() : "" };
}
function alive(known) {
  if (!Number.isSafeInteger(known?.pid) || known.pid <= 0) return false;
  try { process.kill(known.pid, 0); } catch (error) { if (error?.code !== "EPERM") return false; }
  // The pid is in use. Only a different start time proves that it is another process.
  const { start } = identify(known.pid);
  return !start || !known.start || start === known.start;
}

/** One JSON line per step in a private directory; holds commit ids and times, never output. */
function createState(dir) {
  const runs = join(dir, "runs");
  const lock = join(dir, "lock");
  mkdirSync(runs, { recursive: true, mode: 0o700 });
  const read = (id) => readFileSync(join(runs, id), "utf8").split("\n").filter(Boolean).flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; } // A crash can leave one half-written line.
  });
  const all = () => readdirSync(runs).filter((name) => name.endsWith(".jsonl")).sort();
  return {
    dir,
    all,
    read,
    append: (id, event) => appendFileSync(join(runs, id), `${JSON.stringify(event)}\n`, { mode: 0o600 }),
    /** True while the guide or the deploy script it started is running. */
    running() {
      try {
        const held = JSON.parse(readFileSync(lock, "utf8"));
        return Array.isArray(held) && held.some(alive);
      } catch {
        return false;
      }
    },
    acquire() {
      try {
        writeFileSync(lock, JSON.stringify([identify(process.pid)]), { flag: "wx", mode: 0o600 });
      } catch {
        // A lock whose processes are gone is left for `abort`, which also cleans up after them.
        throw new GuideError("LOCKED", this.running() ? undefined : "Den tidigare körningen avbröts. Kör `abort` först.");
      }
    },
    /** The deploy script can outlive a killed guide, so the lock names it too. */
    addProcess(pid) {
      try {
        writeFileSync(`${lock}.new`, JSON.stringify([identify(process.pid), identify(pid)]), { mode: 0o600 });
        renameSync(`${lock}.new`, lock);
      } catch {
        // The deploy already runs; it must be waited for, also without this extra note.
      }
    },
    release: () => rmSync(lock, { force: true }),
  };
}

export async function runGuide(argv, {
  out = (line) => process.stdout.write(`${line}\n`),
  run = createRunner(),
  ask = askInTerminal,
  repo = REPO,
  stateDir = join(homedir(), ".config", "m5", "deploy"),
  configLoader = loadM5Config,
  env = process.env,
  now = () => new Date(),
} = {}) {
  const args = parseArgs(argv);
  if (args.command === "help") {
    [
      "npm run deploy:gateway -- plan <commit>                      visa vad som skulle ske; ändrar inget",
      "npm run deploy:gateway -- run <commit> --live <12 tecken>    driftsätt och kontrollera",
      "npm run deploy:gateway -- verify                             kontrollera det som kör nu",
      "npm run deploy:gateway -- status                             senaste körningen och det som kör nu",
      "npm run deploy:gateway -- abort                              städa efter en avbruten körning på Macen",
      "Flaggor: --approved-by-chat <id>, --force-restart, --allow-during-maintenance, --profile, --auth-helper, --m5-host",
    ].forEach((line) => out(line));
    return 0;
  }
  const host = args.host ?? "m5";
  try { assertSshTarget(host); } catch { throw new GuideError("USAGE", "--m5-host är ogiltig."); }
  const state = createState(stateDir);
  const cleanEnv = Object.fromEntries(INHERITED_ENV.filter((name) => env[name] !== undefined).map((name) => [name, env[name]]));
  // Ctrl-C during a child ends only that child, so steps that tolerate a failed child must ask.
  const stopIfInterrupted = () => { if (run.interrupted) throw new GuideError("INTERRUPTED"); };
  const git = async (gitArgs, cwd = repo) => run("git", ["-C", cwd, ...gitArgs], { env: cleanEnv });

  const readLive = async () => {
    const result = await run("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", host, `if test -e '${LIVE_DIR}/.deployed-commit'; then cat '${LIVE_DIR}/.deployed-commit'; else echo none; fi`], { env: cleanEnv });
    const value = result.stdout.trim();
    if (result.code !== 0 || !(FULL_SHA.test(value) || value === "none")) throw new GuideError("M5_UNREACHABLE");
    return value;
  };
  const short = (sha) => (sha === "none" ? "none" : sha.slice(0, 12));

  const publicEnv = () => {
    let origin;
    try {
      const profiles = configLoader().profiles;
      const profile = args.profile ?? "codex";
      origin = new URL(validateProfileConfig(Object.hasOwn(profiles, profile) ? profiles[profile] : undefined).publicGatewayUrl).origin;
    } catch {
      throw new GuideError("CONFIG");
    }
    const http = new URL(origin);
    http.protocol = "http:";
    return { DEPLOY_REMOTE_HOST: host, DEPLOY_REMOTE_DIR: LIVE_DIR, DEPLOY_PUBLIC_HTTP_URL: http.origin, DEPLOY_PUBLIC_HTTPS_URL: origin };
  };

  /** Run the script of the checked-out release itself, from its root, as its source gate requires. */
  const deployScript = (worktree, scriptArgs, extra, options = {}) => run(
    // The archived source must stay readable for the gateway's service account.
    "bash", ["-c", 'umask 022; exec "$0" "$@"', join(worktree, "scripts", "deploy-gateway.sh"), ...scriptArgs],
    { cwd: worktree, env: { ...cleanEnv, ...extra }, echo: (line) => out(`  │ ${line}`), ...options },
  );

  const removeWorktree = async (worktree) => {
    await git(["worktree", "remove", "--force", worktree]);
    rmSync(dirname(worktree), { recursive: true, force: true });
    await git(["worktree", "prune"]);
    if (existsSync(worktree)) throw new GuideError("WORKTREE_FAILED");
  };
  const withWorktree = async (sha, onCreate, body) => {
    const worktree = join(realpathSync(mkdtempSync(join(tmpdir(), "gille-deploy-"))), "release");
    onCreate(worktree);
    try {
      if ((await git(["worktree", "add", "--quiet", "--detach", worktree, sha])).code !== 0) throw new GuideError("WORKTREE_FAILED");
      return await body(worktree);
    } finally {
      // A leftover copy is untidy, not a failed deploy.
      await removeWorktree(worktree).catch(() => out(`OBS: den tillfälliga arbetskopian kunde inte tas bort: ${worktree}`));
    }
  };

  const fetchMain = async () => {
    if ((await git(["fetch", "--quiet", "origin", "+refs/heads/main:refs/remotes/origin/main"])).code !== 0) throw new GuideError("FETCH_FAILED");
  };

  if (args.command === "status" || args.command === "abort") {
    const last = state.all().at(-1);
    const events = last ? state.read(last) : [];
    const running = state.running();
    if (args.command === "abort") {
      if (running) throw new GuideError("NOT_ABORTABLE");
      for (const worktree of events.filter((event) => event.worktree).map((event) => event.worktree)) {
        // Only ever a path this tool made.
        if (basename(worktree) === "release" && basename(dirname(worktree)).startsWith("gille-deploy-") && existsSync(dirname(worktree))) await removeWorktree(worktree);
      }
      state.release();
      out("Städat på Macen. Inget ändrades på M5:an.");
    }
    if (events.length === 0) out("Ingen guidad driftsättning har körts från den här datorn.");
    else {
      const started = events[0];
      const end = events.at(-1);
      const texts = { prepared: "avbröts innan M5:an ändrades", deploying: "avbröts under driftsättningen", failed: "misslyckades", deployed: "driftsatt, men efterkontrollen blev inte klar", refused: "stoppades innan M5:an ändrades", verified: "klar och kontrollerad" };
      out(`Senaste körningen: ${started.release.slice(0, 12)} (${started.at}), ${running ? "pågår" : texts[end.event] ?? "okänt läge"}. Före: ${short(started.live)}.`);
    }
    const live = await readLive();
    out(live === "none"
      ? "Gatewayen saknar godkänd version: en driftsättning pågår eller blev inte klar."
      : `Gatewayen kör ${live}.`);
    // The last release known to have been accepted, also after several failed attempts.
    const accepted = state.all().reverse().map((name) => {
      const run = state.read(name);
      return run.at(-1)?.event === "verified" ? run[0].release : run[0]?.live;
    }).find((sha) => FULL_SHA.test(sha ?? ""));
    if (live === "none" && !running && accepted) {
      out(`Tillbaka till den förra: npm run deploy:gateway -- run ${accepted} --live none`);
      out("Svarar gatewayen fel eller inte alls, lägg till --allow-during-maintenance.");
    }
    return 0;
  }

  if (args.command === "verify") {
    const live = await readLive();
    if (live === "none") throw new GuideError("VERIFY_FAILED", "Gatewayen saknar godkänd version.");
    const extra = publicEnv();
    if ((await git(["cat-file", "-e", `${live}^{commit}`])).code !== 0) await fetchMain();
    const result = await withWorktree(live, () => {}, (worktree) => deployScript(worktree, ["verify"], extra));
    if (result.code !== 0) throw new GuideError("VERIFY_FAILED");
    out(`✓ Gatewayen kör ${live} och klarade kontrollen.`);
    return 0;
  }

  // plan and run share every check, so nothing is approved on a weaker look than the one before start.
  const authHelper = args.authHelper ?? join(homedir(), ".local", "bin", "m5-auth");
  if (!isAbsolute(authHelper)) throw new GuideError("CONFIG");
  const planned = { ...publicEnv() };
  await fetchMain();
  if ((await git(["cat-file", "-e", `${args.sha}^{commit}`])).code !== 0) throw new GuideError("COMMIT_UNKNOWN");
  if ((await git(["merge-base", "--is-ancestor", args.sha, "refs/remotes/origin/main"])).code !== 0) throw new GuideError("COMMIT_NOT_MERGED");
  const live = await readLive();
  if (args.command === "run" && short(live) !== args.live) throw new GuideError("LIVE_CHANGED", `Nu kör: ${short(live)}.`);
  // After an unfinished deploy the files can already be in place while the old process still runs;
  // the script would then skip the restart and certify the wrong process.
  const restart = args.forceRestart || live === "none";
  if (restart) planned.DEPLOY_FORCE_RESTART = "1";
  if (args.allowDuringMaintenance) planned.DEPLOY_ALLOW_DURING_MAINTENANCE = "1";

  const m5Name = host.slice(host.indexOf("@") + 1);
  const authEnv = { ...cleanEnv, GILLE_TAILSCALE_HOST: m5Name };
  const check = await run(authHelper, ["--check", "--tailnet"], { env: authEnv });
  // Unreachable (3), rejected (4) or inconclusive (5) is also what a broken release looks like, and
  // rolling it back must stay possible. The deploy script still probes with the key at the end.
  if (check.code !== 0 && !(args.allowDuringMaintenance && [3, 4, 5].includes(check.code))) {
    throw new GuideError(check.code === 1 || check.code === 127 ? "KEY_UNAVAILABLE" : "KEY_REJECTED");
  }

  out(`Ny version:   ${args.sha}`);
  out(`Kör nu:       ${live}`);
  const known = live !== "none" && (await git(["cat-file", "-e", `${live}^{commit}`])).code === 0;
  if (known) {
    const range = async (from, to) => (await git(["log", "-z", "--first-parent", "--format=%h%x1f%s%x1f%b", `${from}..${to}`])).stdout
      .split("\0").filter(Boolean).map((entry) => describeCommit(...entry.split("\x1f")));
    const added = await range(live, args.sha);
    const removed = await range(args.sha, live);
    const list = (title, lines) => {
      if (lines.length === 0) return;
      out(`${title} (${lines.length}):`);
      lines.slice(0, 20).forEach((line) => out(`  ${line}`));
      if (lines.length > 20) out(`  … och ${lines.length - 20} till`);
    };
    list("Tillkommer", added);
    list("Backas bort", removed);
    if (added.length + removed.length === 0) out("Samma version som redan kör.");
  }
  out("Ägarnyckel:   finns i nyckelringen" + (check.code === 0 ? " och godtas av gatewayen" : "; OBS: gatewayen godtar den inte just nu eller svarar inte"));
  if (live === "none") out("OBS: gatewayen saknar godkänd version. En annan driftsättning kan pågå; kontrollera det först.");
  if (restart) out("Gatewayen startas om även om inget ändrats.");
  if (args.allowDuringMaintenance) out("OBS: spärren för pågående underhåll och mätningar är avstängd.");
  // Only information: the deploy script makes the binding check itself, with the key, right before it starts.
  const seen = await run("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=5", host, READ_ACTIVITY], { env: cleanEnv });
  const activity = seen.code === 0 ? readActivity(seen.stdout) : undefined;
  if (!activity) out("Pågår nu:     okänt; det kontrolleras när driftsättningen startar");
  else {
    out(`Pågår nu:     ${activity.blocking.join(", ") || "inget som stoppar en driftsättning"}`);
    if (activity.blocking.length > 0 && !args.allowDuringMaintenance) out("OBS: driftsättningen kan stoppas så länge det pågår.");
    activity.notes.forEach((note) => out(`OBS: ${note}.`));
  }

  // The dry run shows the same addresses as the deploy will use.
  const tailnet = await resolveTailnetGatewayUrl((command, commandArgs) => run(command, commandArgs, { env: cleanEnv }), m5Name);
  planned.DEPLOY_HEALTH_TAILNET_URL = `${tailnet}/healthz`;
  planned.DEPLOY_CAPABILITY_URL = `${tailnet}/v1/capabilities/learning-task`;

  stopIfInterrupted();
  const dryRun = async (worktree) => {
    out("Torrkörning:");
    if ((await deployScript(worktree, ["dry-run", args.sha], planned)).code !== 0) throw new GuideError("DRY_RUN_FAILED");
  };
  const extraFlags = `${args.forceRestart ? " --force-restart" : ""}${args.allowDuringMaintenance ? " --allow-during-maintenance" : ""}`;
  if (args.command === "plan") {
    await withWorktree(args.sha, () => {}, dryRun);
    out("Inget har ändrats. Driftsätt med:");
    out(`  npm run deploy:gateway -- run ${args.sha} --live ${short(live)}${extraFlags}`);
    return 0;
  }

  state.acquire();
  const id = `${now().toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}.jsonl`;
  const record = (event, fields = {}) => state.append(id, { event, at: now().toISOString(), ...fields });
  try {
    const approval = args.approvalRef === undefined ? undefined : createHash("sha256").update(args.approvalRef).digest("hex");
    if (approval && state.all().some((name) => state.read(name).some((event) => event.event === "deploying" && event.approval === approval))) {
      throw new GuideError("APPROVAL_USED");
    }
    let phase = "prepared";
    try {
      await withWorktree(args.sha, (worktree) => record("prepared", { release: args.sha, live, worktree }), async (worktree) => {
        await dryRun(worktree);
        if (!approval) {
          const answer = await ask(`Skriv ${CONFIRM_WORD} för att driftsätta ${short(args.sha)}: `);
          if (answer === undefined) throw new GuideError("CONFIRM_REQUIRED");
          if (answer.normalize("NFC") !== CONFIRM_WORD) throw new GuideError("NOT_CONFIRMED");
        }
        // Re-read last: the wait for an answer is when someone else could have deployed.
        const current = await readLive();
        if (current !== live) throw new GuideError("LIVE_CHANGED", `Nu kör: ${short(current)}.`);
        const read = await run(authHelper, [], { env: authEnv });
        const key = read.stdout.trim();
        if (read.code !== 0 || !/^hs_owner_[A-Za-z0-9_-]+$/.test(key)) throw new GuideError("KEY_UNAVAILABLE");
        stopIfInterrupted();
        phase = "deploying";
        record("deploying", approval ? { approval } : {});
        out("Driftsätter:");
        let recordLine = false;
        const deployed = await deployScript(worktree, ["deploy", args.sha], {
          ...planned,
          HOMESERVER_OWNER_KEY: key,
        }, {
          secret: key,
          onSpawn: state.addProcess,
          echo: (line) => {
            recordLine ||= line.includes("release-regressions-cli.mjs record");
            out(`  │ ${line}`);
          },
        });
        if (deployed.code !== 0) throw new GuideError("DEPLOY_FAILED", live === "none" ? undefined : `Förra versionen: ${live}`);
        phase = "deployed";
        record("deployed");
        // INFER-718: a release from before the deploy script printed this line still has to be recorded.
        if (!recordLine) {
          const at = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
          const id = `gw-${at.replace(/[-:Z]/g, "").replace("T", "-")}-${args.sha.slice(0, 8)}`;
          out("NEXT:");
          out(`  node research/code-health-402/release-regressions-cli.mjs record --commit ${args.sha} --published-at ${at} --release-id ${id}`);
        }
        out("Efterkontroll:");
        if ((await deployScript(worktree, ["verify"], publicEnv())).code !== 0) throw new GuideError("VERIFY_FAILED");
        if ((await readLive()) !== args.sha) throw new GuideError("VERIFY_FAILED", "Gatewayens version är inte den som driftsattes.");
        phase = "verified";
        record("verified");
      });
    } catch (error) {
      if (phase === "prepared") record("refused", { code: error?.code ?? "UNKNOWN" });
      if (phase === "deploying") record("failed");
      throw error;
    }
    out(`✓ Klart: gatewayen kör ${args.sha}.${live === "none" ? "" : ` Förra versionen: ${live}.`}`);
    out("Kvar att göra: anteckna driftsättningen i gateway-releases.json via en PR. Kommandot står efter NEXT ovan.");
    return 0;
  } finally {
    state.release();
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runGuide(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error) => {
      const [meaning, next] = ERRORS[error?.code] ?? ["Ett oväntat fel i verktyget.", "Kör `status` och lämna felet till en agent."];
      process.stderr.write(`✗ ${error?.code ?? "INTERNAL"}: ${meaning}\n${error?.detail ? `  ${error.detail}\n` : ""}  Gör så här: ${next}\n`);
      process.exitCode = 1;
    },
  );
}
