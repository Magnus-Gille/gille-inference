/**
 * Touch gate for admin gateway keys (INFER-341).
 *
 * When required, the keystore writes a new or replacement `admin` key only with a signature made by
 * an enrolled security key that was touched for exactly that operation. The flow is:
 *
 *   1. `keys authorize <mint|rotate|stage> …` resolves the operation without writing it and stores a
 *      short-lived, single-use challenge.
 *   2. The operator's machine signs the challenge text (one touch).
 *   3. `keys <mint|rotate|stage> … --challenge ID --approval SIG` resolves the operation again,
 *      requires it to be identical, verifies, and consumes the challenge in the SAME transaction
 *      as the key write.
 *
 * This is a guard against mistakes, misread approvals and ordinary tools. It is not a boundary
 * against root on the host, which can change the signers file, the database or this code.
 */
import { randomBytes } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import type Database from "better-sqlite3";
import { SkSignatureError, parseSkPublicKey, verifySkSignature, type SkPublicKey } from "./sk-signature.js";

/**
 * `off` or `required`; anything else refuses every admin key write. Unset means off, unless this
 * database has already seen `required`: then the caller has not loaded the gateway environment.
 */
export const TOUCH_SWITCH_ENV = "HOMESERVER_ADMIN_KEY_TOUCH";
/** Absolute path of the root-owned list of enrolled security keys. */
export const SIGNERS_FILE_ENV = "HOMESERVER_ADMIN_SIGNERS_FILE";
export const APPROVAL_NAMESPACE = "gille-inference-admin-key";
export const CHALLENGE_TTL_SECONDS = 180;
/** Losing the only enrolled key would leave no normal way to rotate, so require a backup. */
export const MIN_ENROLLED_KEYS = 2;

const CHALLENGE_ID = /^akc_[A-Za-z0-9_-]{32}$/;
const APPROVAL = /^[A-Za-z0-9_-]{40,6000}$/;
const SIGNER_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_SIGNERS_FILE_BYTES = 16_384;

export type AdminKeyGateErrorCode =
  | "admin_approval_required"
  | "admin_approval_invalid"
  | "admin_approval_expired"
  | "admin_approval_used"
  | "admin_approval_mismatch"
  | "admin_signers_unusable";

/** The code leads the message, so a caller that only sees stderr can recognise it. */
export class AdminKeyGateError extends Error {
  constructor(public code: AdminKeyGateErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "AdminKeyGateError";
  }
}

/** Everything a touch authorises. Values are the resolved ones, never the flags as typed. */
export type AdminKeyOperation =
  | { action: "test" }
  | {
    action: "mint" | "rotate" | "stage";
    alias: string;
    logicalAlias: string | null;
    /** Keys that this operation revokes (rotate) or will retire at commit (stage). */
    replaces: string[];
    tier: string;
    scope: string;
    ttlSeconds: number;
    overlapSeconds: number | null;
    modelAllowList: string[];
    systemOneModelAllowList: string[];
    embeddingModelAllowList: string[];
    rpm: number;
    tpm: number;
    dailyTokenBudget: number;
    maxParallel: number;
    creditLimit: number;
  };

export interface AdminKeyApproval {
  challengeId: string;
  /** The decoded SSHSIG blob, base64url. */
  signature: string;
}

/** Thrown inside the write transaction by a describe-only call, so nothing it did persists. */
export class AdminOperationDescribed extends Error {
  constructor(public operation: AdminKeyOperation) {
    super("admin operation described");
    this.name = "AdminOperationDescribed";
  }
}

/** Thrown instead when the described operation writes a key that needs no approval. */
export class NotAnAdminOperation extends Error {
  constructor() {
    super("not an admin key operation");
    this.name = "NotAnAdminOperation";
  }
}

export type AdminKeyAuthorization = { describe: true } | { approval: AdminKeyApproval };

export interface EnrolledSigner extends SkPublicKey {
  name: string;
}

type Env = Readonly<Record<string, string | undefined>>;

export function touchRequired(env: Env = process.env): boolean {
  const raw = env[TOUCH_SWITCH_ENV]?.trim() ?? "";
  if (raw === "" || raw === "off") return false;
  if (raw === "required") return true;
  throw new AdminKeyGateError("admin_signers_unusable", `${TOUCH_SWITCH_ENV} must be 'off' or 'required'`);
}

/** Lines of `<name> <key type> <base64 key> [comment]`; `#` starts a comment line. */
export function parseSigners(text: string): EnrolledSigner[] {
  const unusable = (line: number, why: string): AdminKeyGateError =>
    new AdminKeyGateError("admin_signers_unusable", `signers file line ${line}: ${why}`);
  const signers: EnrolledSigner[] = [];
  for (const [index, raw] of text.split("\n").entries()) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const [name = "", type = "", encoded = ""] = line.split(/\s+/);
    if (!SIGNER_NAME.test(name)) throw unusable(index + 1, "bad name");
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw unusable(index + 1, "bad key");
    let key: SkPublicKey;
    try {
      key = parseSkPublicKey(Buffer.from(encoded, "base64"));
    } catch (err) {
      throw unusable(index + 1, err instanceof SkSignatureError ? err.message : "bad key");
    }
    if (key.type !== type) throw unusable(index + 1, "key type does not match the key");
    if (signers.some((s) => s.name === name || s.blob.equals(key.blob))) throw unusable(index + 1, "duplicate name or key");
    signers.push({ ...key, name });
  }
  return signers;
}

/** Read the enrolled keys. The file and its directory must be changeable by root only. */
export function loadSigners(env: Env = process.env, trustedUid = 0): EnrolledSigner[] {
  const path = env[SIGNERS_FILE_ENV]?.trim() ?? "";
  const unusable = (why: string): AdminKeyGateError =>
    new AdminKeyGateError("admin_signers_unusable", `${SIGNERS_FILE_ENV}: ${why}`);
  if (path === "") throw unusable("not set");
  if (!isAbsolute(path)) throw unusable("must be an absolute path");
  let text: string;
  try {
    const dir = lstatSync(dirname(path));
    const file = lstatSync(path);
    if (!dir.isDirectory() || !file.isFile()) throw unusable("not a regular file in a real directory");
    if ([dir, file].some((st) => st.uid !== trustedUid || (st.mode & 0o022) !== 0)) {
      throw unusable("the file and its directory must be owned by root and writable by root only");
    }
    if (file.size > MAX_SIGNERS_FILE_BYTES) throw unusable("too large");
    text = readFileSync(path, "utf8");
  } catch (err) {
    if (err instanceof AdminKeyGateError) throw err;
    throw unusable(`cannot be read (${(err as NodeJS.ErrnoException).code ?? "error"})`);
  }
  return parseSigners(text);
}

function ensureSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS admin_key_challenges (
      challenge_id       TEXT PRIMARY KEY,
      operation          TEXT NOT NULL,
      created_at         TEXT NOT NULL,
      expires_at         TEXT NOT NULL,
      used_at            TEXT,
      signer_name        TEXT,
      signer_fingerprint TEXT
    );
    CREATE TABLE IF NOT EXISTS admin_key_touch_seen (
      id       INTEGER PRIMARY KEY CHECK (id = 1),
      first_at TEXT NOT NULL
    );
  `);
}

/** Remember that the touch is required here, so a process without the setting cannot skip it silently. */
export function rememberTouchRequired(db: Database.Database): void {
  ensureSchema(db);
  db.prepare(`INSERT OR IGNORE INTO admin_key_touch_seen (id, first_at) VALUES (1, ?)`).run(new Date().toISOString());
}

/** True when the touch has been required on this database, but this process has no setting for it. */
export function touchSettingMissing(db: Database.Database): boolean {
  ensureSchema(db);
  return (process.env[TOUCH_SWITCH_ENV]?.trim() ?? "") === ""
    && db.prepare(`SELECT 1 FROM admin_key_touch_seen`).get() !== undefined;
}

/** With the touch not required: refuse if the setting is missing, and warn if it was turned off again. */
function checkTouchNotSkipped(db: Database.Database, operation: AdminKeyOperation): void {
  if (touchSettingMissing(db)) {
    throw new AdminKeyGateError("admin_signers_unusable",
      `a touch has been required here, but ${TOUCH_SWITCH_ENV} is not set in this environment; load gateway.env`);
  }
  const seen = db.prepare(`SELECT 1 FROM admin_key_touch_seen`).get() !== undefined;
  if (seen && operation.action !== "test") {
    console.error(`[audit] keys.admin-without-touch action=${operation.action} alias=${operation.alias} (${TOUCH_SWITCH_ENV}=off)`);
  }
}

/** Fixed field order comes from the keystore, which builds every operation the same way. */
const serialize = (operation: AdminKeyOperation): string => JSON.stringify(operation);

/** The exact text the operator signs. Readable, so it can be checked before the touch. */
export function challengeMessage(challengeId: string, expiresAt: string, operation: string): string {
  return `Gille Inference admin key approval, version 1\nchallenge: ${challengeId}\nexpires: ${expiresAt}\noperation: ${operation}\n`;
}

export interface AdminKeyChallenge {
  challengeId: string;
  expiresAt: string;
  message: string;
}

export function createChallenge(db: Database.Database, operation: AdminKeyOperation, now: Date = new Date()): AdminKeyChallenge {
  ensureSchema(db);
  const challengeId = `akc_${randomBytes(24).toString("base64url")}`;
  const expiresAt = new Date(now.getTime() + CHALLENGE_TTL_SECONDS * 1_000).toISOString();
  const body = serialize(operation);
  // Used rows are the audit trail; unused ones are worthless once expired.
  db.prepare(`DELETE FROM admin_key_challenges WHERE used_at IS NULL AND expires_at <= ?`).run(now.toISOString());
  db.prepare(`INSERT INTO admin_key_challenges (challenge_id, operation, created_at, expires_at) VALUES (?, ?, ?, ?)`)
    .run(challengeId, body, now.toISOString(), expiresAt);
  return { challengeId, expiresAt, message: challengeMessage(challengeId, expiresAt, body) };
}

/**
 * Verify an approval for `operation` and consume its challenge. Call it inside the transaction that
 * performs the write, so a failed write also releases the challenge and a used one can never write twice.
 */
export function consumeApproval(
  db: Database.Database, operation: AdminKeyOperation, approval: AdminKeyApproval,
  opts: { now?: Date; signers?: EnrolledSigner[] } = {},
): { signer: string; fingerprint: string } {
  if (!CHALLENGE_ID.test(approval.challengeId) || !APPROVAL.test(approval.signature)) {
    throw new AdminKeyGateError("admin_approval_invalid", "malformed challenge or approval");
  }
  ensureSchema(db);
  const now = (opts.now ?? new Date()).toISOString();
  const row = db.prepare(`SELECT operation, expires_at, used_at FROM admin_key_challenges WHERE challenge_id = ?`)
    .get(approval.challengeId) as { operation: string; expires_at: string; used_at: string | null } | undefined;
  if (row === undefined) throw new AdminKeyGateError("admin_approval_invalid", "unknown challenge");
  if (row.used_at !== null) throw new AdminKeyGateError("admin_approval_used", "this approval was already used");
  if (row.expires_at <= now) throw new AdminKeyGateError("admin_approval_expired", "the approval came too late; start again");
  if (row.operation !== serialize(operation)) {
    throw new AdminKeyGateError("admin_approval_mismatch", "the operation differs from the one that was approved");
  }
  let signer: EnrolledSigner;
  try {
    signer = verifySkSignature(
      Buffer.from(approval.signature, "base64url"),
      Buffer.from(challengeMessage(approval.challengeId, row.expires_at, row.operation)),
      APPROVAL_NAMESPACE,
      opts.signers ?? loadSigners(),
    );
  } catch (err) {
    if (err instanceof SkSignatureError) throw new AdminKeyGateError("admin_approval_invalid", err.message);
    throw err;
  }
  const info = db.prepare(
    `UPDATE admin_key_challenges SET used_at = ?, signer_name = ?, signer_fingerprint = ?
      WHERE challenge_id = ? AND used_at IS NULL`,
  ).run(now, signer.name, signer.fingerprint, approval.challengeId);
  if (info.changes !== 1) throw new AdminKeyGateError("admin_approval_used", "this approval was already used");
  return { signer: signer.name, fingerprint: signer.fingerprint };
}

/** The keystore's single check, called right before an admin row is written. */
export function gateAdminKeyWrite(
  db: Database.Database, operation: AdminKeyOperation, authorization: AdminKeyAuthorization | undefined,
): void {
  if (authorization !== undefined && "describe" in authorization) throw new AdminOperationDescribed(operation);
  if (!touchRequired()) {
    checkTouchNotSkipped(db, operation);
    return;
  }
  rememberTouchRequired(db);
  const signers = loadSigners();
  if (signers.length < MIN_ENROLLED_KEYS) {
    throw new AdminKeyGateError("admin_signers_unusable", `at least ${MIN_ENROLLED_KEYS} enrolled security keys are required`);
  }
  if (authorization === undefined) {
    throw new AdminKeyGateError("admin_approval_required", "creating or replacing an admin key needs a touch on an enrolled security key");
  }
  const { signer, fingerprint } = consumeApproval(db, operation, authorization.approval, { signers });
  if (operation.action !== "test") {
    console.error(`[audit] keys.admin-approved action=${operation.action} alias=${operation.alias} signer=${signer} key=${fingerprint}`);
  }
}
