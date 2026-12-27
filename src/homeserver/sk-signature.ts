/**
 * Verification of `ssh-keygen -Y sign` signatures made by a FIDO2 security key (INFER-341).
 *
 * Only the two security-key types are accepted, and the signature must carry the authenticator's
 * "user present" flag. OpenSSH lets a client ask for a signature without a touch, so a signature
 * that merely verifies is NOT proof that somebody touched the key; the flag is, because the
 * authenticator signs it. Formats: OpenSSH PROTOCOL.sshsig and PROTOCOL.u2f.
 */
import { createHash, createPublicKey, verify as cryptoVerify, type KeyObject } from "node:crypto";

export const SK_ED25519 = "sk-ssh-ed25519@openssh.com";
export const SK_ECDSA = "sk-ecdsa-sha2-nistp256@openssh.com";
/** Bit 0 of the authenticator flags: the key was touched. */
export const FLAG_USER_PRESENT = 0x01;

const MAX_BLOB_BYTES = 4_096;
const MAGIC = Buffer.from("SSHSIG");

export type SkSignatureErrorCode =
  | "malformed"
  | "not_a_security_key"
  | "wrong_namespace"
  | "unsupported_hash"
  | "unknown_key"
  | "not_touched"
  | "bad_signature";

export class SkSignatureError extends Error {
  constructor(public code: SkSignatureErrorCode, message: string) {
    super(message);
    this.name = "SkSignatureError";
  }
}

const malformed = (what: string): SkSignatureError => new SkSignatureError("malformed", `malformed ${what}`);

/** Bounds-checked reader for the SSH wire format. */
class Reader {
  private offset = 0;
  constructor(private readonly buf: Buffer, private readonly what: string) {}
  bytes(n: number): Buffer {
    if (n > this.buf.length - this.offset) throw malformed(this.what);
    const out = this.buf.subarray(this.offset, this.offset + n);
    this.offset += n;
    return out;
  }
  u32(): number {
    return this.bytes(4).readUInt32BE(0);
  }
  string(): Buffer {
    return this.bytes(this.u32());
  }
  end(): void {
    if (this.offset !== this.buf.length) throw malformed(this.what);
  }
}

function sshString(value: Buffer | string): Buffer {
  const body = Buffer.from(value as string);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  return Buffer.concat([length, body]);
}

export interface SkPublicKey {
  type: typeof SK_ED25519 | typeof SK_ECDSA;
  application: string;
  key: KeyObject;
  /** The exact public key blob, which is what a signature must carry. */
  blob: Buffer;
  /** `SHA256:…`, as `ssh-keygen -l` prints it. */
  fingerprint: string;
}

export function parseSkPublicKey(blob: Buffer): SkPublicKey {
  if (blob.length > MAX_BLOB_BYTES) throw malformed("public key");
  const r = new Reader(blob, "public key");
  const type = r.string().toString("latin1");
  let key: KeyObject;
  let application: string;
  try {
    if (type === SK_ED25519) {
      const point = r.string();
      if (point.length !== 32) throw malformed("public key");
      key = createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: point.toString("base64url") } });
    } else if (type === SK_ECDSA) {
      if (r.string().toString("latin1") !== "nistp256") throw malformed("public key");
      const point = r.string();
      if (point.length !== 65 || point[0] !== 0x04) throw malformed("public key");
      key = createPublicKey({
        format: "jwk",
        key: { kty: "EC", crv: "P-256", x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") },
      });
    } else {
      throw new SkSignatureError("not_a_security_key", "only FIDO2 security keys (ed25519-sk, ecdsa-sk) are accepted");
    }
    application = r.string().toString("utf8");
    r.end();
  } catch (err) {
    if (err instanceof SkSignatureError) throw err;
    throw malformed("public key"); // for example a point that is not on the curve
  }
  if (!application.startsWith("ssh:")) throw malformed("public key");
  const fingerprint = `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
  return { type, application, key, blob: Buffer.from(blob), fingerprint };
}

/** Decode the armored text that `ssh-keygen -Y sign` prints. */
export function dearmorSshSignature(text: string): Buffer {
  const m = /^\s*-----BEGIN SSH SIGNATURE-----\r?\n([A-Za-z0-9+/=\r\n]+)-----END SSH SIGNATURE-----\s*$/.exec(text);
  if (m === null) throw malformed("signature");
  return Buffer.from(m[1]!.replace(/[\r\n]/g, ""), "base64");
}

/** An ECDSA mpint as exactly 32 big-endian bytes. */
function scalar(mpint: Buffer): Buffer {
  let start = 0;
  while (start < mpint.length - 1 && mpint[start] === 0) start += 1;
  const body = mpint.subarray(start);
  if (body.length === 0 || body.length > 32) throw malformed("signature");
  return Buffer.concat([Buffer.alloc(32 - body.length), body]);
}

/**
 * Verify `signature` (a decoded SSHSIG blob) over `message` and return the matching enrolled key.
 * Throws {@link SkSignatureError} unless the key is enrolled, the namespace is exact, the signature
 * is valid, and the authenticator reports a touch.
 */
export function verifySkSignature<K extends SkPublicKey>(
  signature: Buffer, message: Buffer, namespace: string, enrolled: readonly K[],
): K {
  if (signature.length > MAX_BLOB_BYTES) throw malformed("signature");
  const r = new Reader(signature, "signature");
  if (!r.bytes(MAGIC.length).equals(MAGIC) || r.u32() !== 1) throw malformed("signature");
  const presented = parseSkPublicKey(r.string());
  const ns = r.string();
  const reserved = r.string();
  const hashAlgorithm = r.string().toString("latin1");
  const inner = new Reader(r.string(), "signature");
  r.end();

  if (!ns.equals(Buffer.from(namespace))) throw new SkSignatureError("wrong_namespace", "the signature was made for another purpose");
  if (hashAlgorithm !== "sha512" && hashAlgorithm !== "sha256") {
    throw new SkSignatureError("unsupported_hash", "unsupported signature hash");
  }
  const signer = enrolled.find((candidate) => candidate.blob.equals(presented.blob));
  if (signer === undefined) throw new SkSignatureError("unknown_key", `security key ${presented.fingerprint} is not enrolled`);

  if (inner.string().toString("latin1") !== signer.type) throw malformed("signature");
  let raw: Buffer;
  if (signer.type === SK_ED25519) {
    raw = inner.string();
    if (raw.length !== 64) throw malformed("signature");
  } else {
    const pair = new Reader(inner.string(), "signature");
    raw = Buffer.concat([scalar(pair.string()), scalar(pair.string())]);
    pair.end();
  }
  const flagsAndCounter = inner.bytes(5);
  inner.end();

  const signedData = Buffer.concat([
    MAGIC, sshString(ns), sshString(reserved), sshString(hashAlgorithm),
    sshString(createHash(hashAlgorithm).update(message).digest()),
  ]);
  const authenticatorData = Buffer.concat([
    createHash("sha256").update(signer.application).digest(),
    flagsAndCounter,
    createHash("sha256").update(signedData).digest(),
  ]);
  const valid = signer.type === SK_ED25519
    ? cryptoVerify(null, authenticatorData, signer.key, raw)
    : cryptoVerify("sha256", authenticatorData, { key: signer.key, dsaEncoding: "ieee-p1363" }, raw);
  if (!valid) throw new SkSignatureError("bad_signature", "the signature does not match this operation");
  if ((flagsAndCounter[0]! & FLAG_USER_PRESENT) === 0) {
    throw new SkSignatureError("not_touched", "the security key signed without being touched");
  }
  return signer;
}
