/** A software stand-in for a FIDO2 security key, producing what `ssh-keygen -Y sign` produces. */
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { SK_ECDSA, SK_ED25519 } from "../src/homeserver/sk-signature.js";

const u32 = (n: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
export const sshString = (v: Buffer | string): Buffer => {
  const b = Buffer.from(v as string);
  return Buffer.concat([u32(b.length), b]);
};
const mpint = (b: Buffer): Buffer => {
  let i = 0;
  while (i < b.length - 1 && b[i] === 0) i += 1;
  const body = b.subarray(i);
  return sshString(body[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), body]) : body);
};

export interface FakeKey {
  type: string;
  blob: Buffer;
  /** A line for the signers file. */
  line(name: string): string;
  sign(message: string | Buffer, namespace: string, opts?: { flags?: number }): Buffer;
  armored(message: string | Buffer, namespace: string, opts?: { flags?: number }): string;
}

export function fakeSecurityKey(kind: "ed25519" | "ecdsa" = "ed25519", application = "ssh:gille-admin"): FakeKey {
  let privateKey: KeyObject;
  let blob: Buffer;
  const type = kind === "ed25519" ? SK_ED25519 : SK_ECDSA;
  if (kind === "ed25519") {
    const pair = generateKeyPairSync("ed25519");
    privateKey = pair.privateKey;
    const x = Buffer.from(pair.publicKey.export({ format: "jwk" }).x!, "base64url");
    blob = Buffer.concat([sshString(type), sshString(x), sshString(application)]);
  } else {
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    privateKey = pair.privateKey;
    const jwk = pair.publicKey.export({ format: "jwk" });
    const point = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]);
    blob = Buffer.concat([sshString(type), sshString("nistp256"), sshString(point), sshString(application)]);
  }
  const signBlob: FakeKey["sign"] = (message, namespace, opts = {}) => {
    const flagsAndCounter = Buffer.concat([Buffer.from([opts.flags ?? 0x01]), u32(7)]);
    const head = [sshString(namespace), sshString(""), sshString("sha512")];
    const signedData = Buffer.concat([
      Buffer.from("SSHSIG"), ...head, sshString(createHash("sha512").update(message).digest()),
    ]);
    const data = Buffer.concat([
      createHash("sha256").update(application).digest(), flagsAndCounter, createHash("sha256").update(signedData).digest(),
    ]);
    let raw: Buffer;
    if (kind === "ed25519") raw = sign(null, data, privateKey);
    else {
      const rs = sign("sha256", data, { key: privateKey, dsaEncoding: "ieee-p1363" });
      raw = Buffer.concat([mpint(rs.subarray(0, 32)), mpint(rs.subarray(32))]);
    }
    const inner = Buffer.concat([sshString(type), sshString(raw), flagsAndCounter]);
    return Buffer.concat([Buffer.from("SSHSIG"), u32(1), sshString(blob), ...head, sshString(inner)]);
  };
  return {
    type,
    blob,
    line: (name) => `${name} ${type} ${blob.toString("base64")} test`,
    sign: signBlob,
    armored: (message, namespace, opts) =>
      `-----BEGIN SSH SIGNATURE-----\n${signBlob(message, namespace, opts).toString("base64").replace(/(.{70})/g, "$1\n")}\n-----END SSH SIGNATURE-----\n`,
  };
}
