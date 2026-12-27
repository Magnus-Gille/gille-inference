import { describe, expect, it } from "vitest";
import { dearmorSshSignature, parseSkPublicKey, verifySkSignature, type SkPublicKey } from "../src/homeserver/sk-signature.js";
import { fakeSecurityKey, sshString } from "./sk-authenticator.js";

/** Real security-key signatures from OpenSSH's own test data (regress/unittests/sshsig/testdata). */
const OPENSSH = {
  ed25519_sk: {
    publicKey: "AAAAGnNrLXNzaC1lZDI1NTE5QG9wZW5zc2guY29tAAAAIJsaDYXQYruc6bilCYDIK4YSOeG+zmrRO2M9t03//7LHAAAABHNzaDo=",
    signature: `-----BEGIN SSH SIGNATURE-----
U1NIU0lHAAAAAQAAAEoAAAAac2stc3NoLWVkMjU1MTlAb3BlbnNzaC5jb20AAAAgmxoNhd
Biu5zpuKUJgMgrhhI54b7OatE7Yz23Tf//sscAAAAEc3NoOgAAAAh1bml0dGVzdAAAAAAA
AAAGc2hhNTEyAAAAZwAAABpzay1zc2gtZWQyNTUxOUBvcGVuc3NoLmNvbQAAAEAi+7eTjW
/+LQ2M+sCD+KFtH1n7VFFJon/SZFsxODyV8cWTlFKj617Ys1Ur5TV6uaEXQhck8rBA2oQI
HTPANLIPARI0Vng=
-----END SSH SIGNATURE-----`,
  },
  ecdsa_sk: {
    publicKey: "AAAAInNrLWVjZHNhLXNoYTItbmlzdHAyNTZAb3BlbnNzaC5jb20AAAAIbmlzdHAyNTYAAABBBKDVa5jRcT5V7E6ysmwVi7HJWh7p5D+hebLPakQcpnD2ajJZ6G/4WzuhlYWnclWY63JspDp299Rlhq5AT86/g8AAAAAEc3NoOg==",
    signature: `-----BEGIN SSH SIGNATURE-----
U1NIU0lHAAAAAQAAAH8AAAAic2stZWNkc2Etc2hhMi1uaXN0cDI1NkBvcGVuc3NoLmNvbQ
AAAAhuaXN0cDI1NgAAAEEEoNVrmNFxPlXsTrKybBWLsclaHunkP6F5ss9qRBymcPZqMlno
b/hbO6GVhadyVZjrcmykOnb31GWGrkBPzr+DwAAAAARzc2g6AAAACHVuaXR0ZXN0AAAAAA
AAAAZzaGE1MTIAAAB3AAAAInNrLWVjZHNhLXNoYTItbmlzdHAyNTZAb3BlbnNzaC5jb20A
AABIAAAAIHohGwyy8iKT3zwd1TYA9V/Ioo7h/3zCJUtyq/Qigt/HAAAAIGzidTwq7D/kFa
7Xjcp/KkdbIs4MfQpfAW/0OciajlpzARI0Vng=
-----END SSH SIGNATURE-----`,
  },
} as const;
const MESSAGE = Buffer.from("This is a test, this is only a test");
const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    return (err as { code?: string }).code ?? String(err);
  }
  return "accepted";
};

describe("security-key signatures (INFER-341)", () => {
  it.each(["ed25519_sk", "ecdsa_sk"] as const)("verifies a signature made by OpenSSH itself: %s", (name) => {
    const key = parseSkPublicKey(Buffer.from(OPENSSH[name].publicKey, "base64"));
    const signature = dearmorSshSignature(OPENSSH[name].signature);
    expect(code(() => verifySkSignature(signature, MESSAGE, "unittest", [key]))).toBe("accepted");
    expect(code(() => verifySkSignature(signature, Buffer.from("another message"), "unittest", [key]))).toBe("bad_signature");
    expect(code(() => verifySkSignature(signature, MESSAGE, "other", [key]))).toBe("wrong_namespace");
    expect(code(() => verifySkSignature(signature, MESSAGE, "unittest", []))).toBe("unknown_key");
  });

  it.each(["ed25519", "ecdsa"] as const)("refuses a cryptographically valid %s signature made without a touch", (kind) => {
    const fake = fakeSecurityKey(kind);
    const key = parseSkPublicKey(fake.blob);
    expect(code(() => verifySkSignature(fake.sign("m", "ns"), Buffer.from("m"), "ns", [key]))).toBe("accepted");
    expect(code(() => verifySkSignature(fake.sign("m", "ns", { flags: 0 }), Buffer.from("m"), "ns", [key]))).toBe("not_touched");
    // Setting the flag afterwards breaks the signature, because the authenticator signed the flag.
    const forged = fake.sign("m", "ns", { flags: 0 });
    forged[forged.length - 5] = 1;
    expect(code(() => verifySkSignature(forged, Buffer.from("m"), "ns", [key]))).toBe("bad_signature");
  });

  it("refuses an ordinary software key", () => {
    const blob = Buffer.concat([sshString("ssh-ed25519"), sshString(Buffer.alloc(32, 1))]);
    expect(code(() => parseSkPublicKey(blob))).toBe("not_a_security_key");
  });

  it("refuses truncated and extended input at every length", () => {
    const fake = fakeSecurityKey();
    const keys: SkPublicKey[] = [parseSkPublicKey(fake.blob)];
    const good = fake.sign("m", "ns");
    for (let n = 0; n < good.length; n += 1) {
      expect(code(() => verifySkSignature(good.subarray(0, n), Buffer.from("m"), "ns", keys)), String(n)).toBe("malformed");
    }
    expect(code(() => verifySkSignature(Buffer.concat([good, Buffer.from([0])]), Buffer.from("m"), "ns", keys))).toBe("malformed");
    expect(code(() => dearmorSshSignature("nothing"))).toBe("malformed");
  });
});
