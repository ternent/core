import { readFileSync } from "node:fs";
import { expect, test } from "vite-plus/test";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { concatBytes } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { base64urlnopad, hex } from "@scure/base";
import { validatePublicIdentity, verify, type PublicIdentity } from "../src/index.js";

const vector = JSON.parse(readFileSync(new URL("ml-dsa-vector.json", import.meta.url), "utf8")) as {
  seedHex: string;
  publicKeyHex: string;
  messageHex: string;
  signatureHex: string;
};
const publicKey = hex.decode(vector.publicKeyHex);
const encryptionKeyHash = new Uint8Array(32);
const descriptor = (key: Uint8Array): PublicIdentity => ({
  version: 4,
  algorithm: "ML-DSA-65",
  publicKey: base64urlnopad.encode(key),
  encryptionKeyHash: base64urlnopad.encode(encryptionKeyHash),
  id: `identity:${hex.encode(sha256(concatBytes(new TextEncoder().encode("ternent-identity/v4\0"), key, encryptionKeyHash)))}`,
});

test("ML-DSA-65 key generation and pure verification match the independent vector", async () => {
  const keys = ml_dsa65.keygen(hex.decode(vector.seedHex));
  expect(hex.encode(keys.publicKey)).toBe(vector.publicKeyHex);
  expect(
    await verify(
      descriptor(publicKey),
      hex.decode(vector.messageHex),
      hex.decode(vector.signatureHex),
    ),
  ).toBe(true);
});

test("public keys need the exact length, canonical encoding and identity binding", async () => {
  for (const length of [0, 32, 1951, 1953]) {
    const identity = descriptor(new Uint8Array(length));
    expect(() => validatePublicIdentity(identity)).toThrow();
    expect(await verify(identity, new Uint8Array(), new Uint8Array(3309))).toBe(false);
  }
  const identity = descriptor(publicKey);
  for (const changed of [
    { ...identity, publicKey: identity.publicKey + "=" },
    { ...identity, publicKey: " " + identity.publicKey },
    { ...identity, id: `identity:${"0".repeat(64)}` },
    { ...identity, algorithm: "Ed25519" },
    { ...identity, version: 3 },
  ]) {
    expect(() => validatePublicIdentity(changed)).toThrow();
    expect(await verify(changed as PublicIdentity, new Uint8Array(), new Uint8Array(3309))).toBe(
      false,
    );
  }
});

test("malformed signatures and changed messages return false", async () => {
  const message = hex.decode(vector.messageHex);
  const signature = hex.decode(vector.signatureHex);
  const changed = signature.slice();
  changed[100] ^= 1;
  for (const invalid of [
    signature.subarray(0, -1),
    concatBytes(signature, new Uint8Array(1)),
    new Uint8Array(3309),
    new Uint8Array(3309).fill(255),
    changed,
  ])
    expect(await verify(descriptor(publicKey), message, invalid)).toBe(false);
  expect(
    await verify(descriptor(publicKey), concatBytes(message, new Uint8Array([1])), signature),
  ).toBe(false);
});
