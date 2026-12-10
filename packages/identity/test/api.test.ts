import { readFileSync } from "node:fs";
import { expect, test, vi } from "vite-plus/test";
import { base64urlnopad, hex } from "@scure/base";
import { MLKEM768X25519 } from "@noble/post-quantum/hybrid.js";
import { entropyToMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import * as api from "../src/index.js";
import {
  createIdentity,
  restoreIdentity,
  createMnemonicIdentity,
  recoverIdentity,
  verify,
  validatePublicIdentity,
  validatePublicIdentityBundle,
} from "../src/index.js";

const vectors = JSON.parse(readFileSync(new URL("vectors.json", import.meta.url), "utf8"));
const mnemonic = vectors.mnemonic.phrase;

test("the public interface contains the identity and public validation operations", () => {
  expect(Object.keys(api).sort()).toEqual([
    "createIdentity",
    "createMnemonicIdentity",
    "recoverIdentity",
    "restoreIdentity",
    "validatePublicIdentity",
    "validatePublicIdentityBundle",
    "verify",
  ]);
});

test("create, export, restore and exact-byte signing use one usable identity", async () => {
  const identity = await createIdentity();
  expect(Object.keys(identity).sort()).toEqual([
    "export",
    "publicIdentity",
    "sign",
    "withEncryptionSecret",
  ]);
  expect(Object.isFrozen(identity)).toBe(true);
  expect(Object.isFrozen(identity.publicIdentity)).toBe(true);
  const backup = identity.export();
  const restored = await restoreIdentity(backup);
  expect(restored.publicIdentity).toEqual(identity.publicIdentity);
  expect(JSON.parse(restored.export())).toEqual(JSON.parse(backup));
  const bytes = new TextEncoder().encode("exact bytes");
  const signature = await identity.sign(bytes);
  expect(signature).toHaveLength(3309);
  expect(await verify(identity.publicIdentity, bytes, signature)).toBe(true);
  expect(await verify(restored.publicIdentity, bytes, await restored.sign(bytes))).toBe(true);
  expect(await verify(identity.publicIdentity, new Uint8Array([1]), signature)).toBe(false);
  const repeated = await identity.sign(bytes);
  expect(repeated).not.toEqual(signature);
  expect(await verify(identity.publicIdentity, bytes, repeated)).toBe(true);
  expect(await verify((await createIdentity()).publicIdentity, bytes, signature)).toBe(false);
});

test("the version 5 vector fixes both public keys, identity binding and encryption derivation", async () => {
  const identity = await restoreIdentity(JSON.stringify(vectors.backup));
  expect(JSON.parse(identity.export())).toEqual(vectors.backup);
  expect(identity.publicIdentity).toEqual({
    version: 4,
    algorithm: "ML-DSA-65",
    publicKey: vectors.backup.publicKey,
    encryptionPublicKey: vectors.backup.encryptionPublicKey,
    encryptionKeyHash: vectors.seed.public.encryptionKeyHash,
    id: `identity:${vectors.backup.keyId}`,
  });
  expect(
    await verify(
      identity.publicIdentity,
      hex.decode(vectors.signedMessageHex),
      base64urlnopad.decode(vectors.signature),
    ),
  ).toBe(true);
  await identity.withEncryptionSecret((secret) => {
    expect(hex.encode(secret)).toBe(vectors.seed.encryptionSecretHex);
    expect(base64urlnopad.encode(MLKEM768X25519.getPublicKey(secret))).toBe(
      identity.publicIdentity.encryptionPublicKey,
    );
  });
});

test("signing rejects unavailable randomness and remains usable after recovery", async () => {
  const identity = await createIdentity();
  const bytes = new Uint8Array([1, 2, 3]);
  const random = vi.spyOn(crypto, "getRandomValues").mockImplementation(() => {
    throw new Error("Randomness unavailable");
  });
  try {
    await expect(identity.sign(bytes)).rejects.toThrow("Randomness unavailable");
  } finally {
    random.mockRestore();
  }
  expect(await verify(identity.publicIdentity, bytes, await identity.sign(bytes))).toBe(true);
});

test("mutable signing input is captured and temporary secrets are cleared on settlement", async () => {
  const identity = await restoreIdentity(JSON.stringify(vectors.backup));
  const bytes = new Uint8Array([1, 2, 3]);
  const signature = identity.sign(bytes);
  bytes.fill(0);
  expect(await verify(identity.publicIdentity, new Uint8Array([1, 2, 3]), await signature)).toBe(
    true,
  );
  let borrowed: Uint8Array | undefined;
  await identity.withEncryptionSecret(async (secret) => {
    borrowed = secret;
    await Promise.resolve();
    expect(secret.some((byte) => byte !== 0)).toBe(true);
  });
  expect(borrowed?.every((byte) => byte === 0)).toBe(true);
  await expect(
    identity.withEncryptionSecret((secret) => {
      borrowed = secret;
      throw new Error("callback");
    }),
  ).rejects.toThrow("callback");
  expect(borrowed?.every((byte) => byte === 0)).toBe(true);
  await expect(
    identity.withEncryptionSecret(async (secret) => {
      borrowed = secret;
      await Promise.resolve();
      throw new Error("async callback");
    }),
  ).rejects.toThrow("async callback");
  expect(borrowed?.every((byte) => byte === 0)).toBe(true);
  const next = await identity.sign(new Uint8Array());
  expect(await verify(identity.publicIdentity, new Uint8Array(), next)).toBe(true);
});

test("restore rejects malformed and mismatched backup fields", async () => {
  const other = JSON.parse((await createIdentity()).export());
  const invalid = [
    null,
    {},
    { ...vectors.backup, version: "1" },
    { ...vectors.backup, version: "2" },
    { ...vectors.backup, version: "4" },
    { ...vectors.backup, algorithm: "Ed25519" },
    { ...vectors.backup, algorithm: "other" },
    { ...vectors.backup, createdAt: 42 },
    { ...vectors.backup, publicKey: other.publicKey },
    { ...vectors.backup, encryptionPublicKey: other.encryptionPublicKey },
    { ...vectors.backup, keyId: other.keyId },
    { ...vectors.backup, material: { kind: "seed", seed: other.material.seed } },
  ];
  for (const input of invalid)
    await expect(restoreIdentity(JSON.stringify(input))).rejects.toThrow();
  for (const seed of [
    "",
    vectors.backup.material.seed + "!",
    vectors.backup.material.seed + "=",
    " " + vectors.backup.material.seed,
    base64urlnopad.encode(new Uint8Array(31)),
    base64urlnopad.encode(new Uint8Array(33)),
  ]) {
    await expect(
      restoreIdentity(JSON.stringify({ ...vectors.backup, material: { kind: "seed", seed } })),
    ).rejects.toThrow();
  }
  for (const length of [0, 31, 33]) {
    await expect(
      restoreIdentity(
        JSON.stringify({
          ...vectors.backup,
          material: { kind: "seed", seed: base64urlnopad.encode(new Uint8Array(length)) },
        }),
      ),
    ).rejects.toThrow("32 bytes");
  }
  await expect(restoreIdentity("not json")).rejects.toThrow();
});

test("24-word recovery retains the derivation path, root and encryption keys", async () => {
  const { phrase, passphrase, rootSeed, public: publicIdentity } = vectors.mnemonic;
  const identity = await recoverIdentity(phrase, passphrase);
  expect(identity.publicIdentity).toEqual(publicIdentity);
  expect(
    (await recoverIdentity(phrase.replaceAll(" ", "\u3000"), passphrase)).publicIdentity,
  ).toEqual(publicIdentity);
  expect(JSON.parse(identity.export()).material.seed).toBe(rootSeed);
  const restored = await restoreIdentity(identity.export());
  expect(restored.publicIdentity).toEqual(publicIdentity);
  await restored.withEncryptionSecret((secret) => {
    expect(hex.encode(secret)).toBe(vectors.mnemonic.encryptionSecretHex);
    expect(base64urlnopad.encode(MLKEM768X25519.getPublicKey(secret))).toBe(
      publicIdentity.encryptionPublicKey,
    );
  });
  expect((await recoverIdentity(phrase, "different")).publicIdentity).not.toEqual(publicIdentity);
});

test("mnemonic creation always returns 24 words and exports no recovery phrase", async () => {
  for (const passphrase of ["", "optional"]) {
    const created = passphrase
      ? await createMnemonicIdentity({ passphrase })
      : await createMnemonicIdentity();
    expect(created.mnemonic.split(" ")).toHaveLength(24);
    expect((await recoverIdentity(created.mnemonic, passphrase)).publicIdentity).toEqual(
      created.identity.publicIdentity,
    );
    const backup = JSON.parse(created.identity.export());
    expect(backup.mnemonic).toBeUndefined();
    expect(backup.passphrase).toBeUndefined();
  }
  await expect(recoverIdentity("not recovery words")).rejects.toThrow();
  for (const length of [16, 20, 24, 28]) {
    const phrase = entropyToMnemonic(new Uint8Array(length), wordlist);
    await expect(recoverIdentity(phrase)).rejects.toThrow(/24-word/);
  }
});

test("validation returns a detached frozen public identity and verification rejects malformed input", async () => {
  const identity = await createIdentity();
  const input = { ...identity.publicIdentity };
  const validated = validatePublicIdentity(input);
  input.publicKey = "changed";
  expect(validated).toEqual(validatePublicIdentity(identity.publicIdentity));
  expect(validated).not.toHaveProperty("encryptionPublicKey");
  expect(validatePublicIdentityBundle(identity.publicIdentity)).toEqual(identity.publicIdentity);
  expect(() => validatePublicIdentityBundle(validated)).toThrow();
  let reads = 0;
  const changing = {
    ...identity.publicIdentity,
    get encryptionPublicKey() {
      reads++;
      return reads === 1 ? identity.publicIdentity.encryptionPublicKey : "changed";
    },
  };
  expect(validatePublicIdentityBundle(changing)).toEqual(identity.publicIdentity);
  expect(reads).toBe(1);
  expect(Object.isFrozen(validated)).toBe(true);
  for (const publicIdentity of [null, {}, { ...identity.publicIdentity, id: "wrong" }]) {
    expect(() => validatePublicIdentity(publicIdentity)).toThrow();
    expect(await verify(publicIdentity as never, new Uint8Array(), new Uint8Array(3309))).toBe(
      false,
    );
  }
  expect(await verify(identity.publicIdentity, new Uint8Array(), new Uint8Array(3308))).toBe(false);
  await expect(identity.sign("not bytes" as never)).rejects.toThrow();
});

test("the identity ID binds the signing and hybrid public keys", async () => {
  const alice = await createIdentity();
  const bob = await createIdentity();
  for (const changed of [
    { ...alice.publicIdentity, encryptionPublicKey: bob.publicIdentity.encryptionPublicKey },
    { ...alice.publicIdentity, encryptionPublicKey: "" },
    {
      ...alice.publicIdentity,
      encryptionPublicKey: alice.publicIdentity.encryptionPublicKey + "=",
    },
    { ...alice.publicIdentity, publicKey: bob.publicIdentity.publicKey },
    { ...alice.publicIdentity, encryptionKeyHash: bob.publicIdentity.encryptionKeyHash },
    { ...alice.publicIdentity, encryptionKeyHash: "" },
    { ...alice.publicIdentity, encryptionKeyHash: alice.publicIdentity.encryptionKeyHash + "=" },
  ])
    expect(() => validatePublicIdentity(changed)).toThrow();
  const compact = validatePublicIdentity(alice.publicIdentity);
  expect(Object.keys(compact)).toHaveLength(5);
  expect(base64urlnopad.decode(compact.encryptionKeyHash)).toHaveLength(32);
  const message = new Uint8Array([1, 2, 3]);
  const signature = await alice.sign(message);
  expect(await verify(compact, message, signature)).toBe(true);
  expect(
    await verify(
      { ...compact, encryptionKeyHash: bob.publicIdentity.encryptionKeyHash },
      message,
      signature,
    ),
  ).toBe(false);
  const recovered = await recoverIdentity(mnemonic, vectors.mnemonic.passphrase);
  await recovered.withEncryptionSecret((secret) => {
    expect(hex.encode(secret)).toBe(vectors.mnemonic.encryptionSecretHex);
    expect(base64urlnopad.encode(secret)).not.toBe(JSON.parse(recovered.export()).material.seed);
  });
});
