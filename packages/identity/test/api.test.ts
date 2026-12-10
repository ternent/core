import { readFileSync } from "node:fs";
import { expect, test } from "vite-plus/test";
import { base64urlnopad, hex } from "@scure/base";
import { MLKEM768X25519 } from "@noble/post-quantum/hybrid.js";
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
const mnemonic =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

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
  expect(signature).toHaveLength(64);
  expect(await verify(identity.publicIdentity, bytes, signature)).toBe(true);
  expect(await verify(restored.publicIdentity, bytes, await restored.sign(bytes))).toBe(true);
  expect(await verify(identity.publicIdentity, new Uint8Array([1]), signature)).toBe(false);
  expect(await verify((await createIdentity()).publicIdentity, bytes, signature)).toBe(false);
});

test("the version 4 vector fixes both public keys, identity binding and encryption derivation", async () => {
  const identity = await restoreIdentity(JSON.stringify(vectors.backup));
  expect(JSON.parse(identity.export())).toEqual(vectors.backup);
  expect(identity.publicIdentity).toEqual({
    version: 3,
    algorithm: "Ed25519",
    publicKey: vectors.backup.publicKey,
    encryptionPublicKey: vectors.backup.encryptionPublicKey,
    encryptionKeyHash: vectors.seed.public.encryptionKeyHash,
    id: `identity:${vectors.backup.keyId}`,
  });
  expect(hex.encode(await identity.sign(new Uint8Array()))).toBe(
    "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
  );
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
  ]) {
    await expect(
      restoreIdentity(JSON.stringify({ ...vectors.backup, material: { kind: "seed", seed } })),
    ).rejects.toThrow();
  }
  await expect(restoreIdentity("not json")).rejects.toThrow();
});

test("mnemonic recovery retains the selected derivation path and fixed public keys", async () => {
  const cases = [
    [
      mnemonic,
      "TREZOR",
      "6IBjlSqvqPfmXohZXC-oqbjX71wHutV9vvrRtw5VrUE",
      "u7XruZ6e2gC5owNbLcZEqRFbgD8GPrqjyn-l5-SIz64",
    ],
    [
      "liberty bag shell level tip galaxy glow shrimp cram hood lawsuit error waste zoo wash rough cinnamon firm sister mistake awful seven nurse hawk",
      "",
      "E71yH7ReOw9yPR0rACZpa_ZU1D8xotD0uYhv5-bDih0",
      "GXKurndvf5UYhth7C_uuVjUf84V_17xe0kpIyVS12WI",
    ],
    [
      "legal winner thank year wave sausage worth useful legal winner thank yellow",
      "",
      "8gb5_L0cJPiga567IOtUgTydVa_2361Al17RE0v6sfA",
      "9OLA_8sUT8OZ0ILgUUzjI3Bq_uBKGa9Z5fmAPhf1RmE",
    ],
  ];
  for (const [words, passphrase, publicKey, seed] of cases) {
    const identity = await recoverIdentity(words, passphrase);
    expect(identity.publicIdentity.publicKey).toBe(publicKey);
    expect(JSON.parse(identity.export()).material.seed).toBe(seed);
    const restored = await restoreIdentity(identity.export());
    expect(restored.publicIdentity).toEqual(identity.publicIdentity);
    await restored.withEncryptionSecret((secret) => {
      expect(base64urlnopad.encode(MLKEM768X25519.getPublicKey(secret))).toBe(
        identity.publicIdentity.encryptionPublicKey,
      );
    });
  }
  expect((await recoverIdentity(mnemonic, "TREZOR")).publicIdentity).toEqual(
    vectors.mnemonic.public,
  );
  expect((await recoverIdentity(mnemonic, "different")).publicIdentity).not.toEqual(
    (await recoverIdentity(mnemonic, "TREZOR")).publicIdentity,
  );
});

test("mnemonic creation defaults to 12 words, supports 24 and exports no recovery phrase", async () => {
  for (const words of [undefined, 24] as const) {
    const created = await createMnemonicIdentity({ words, passphrase: "optional" });
    expect(created.mnemonic.split(" ")).toHaveLength(words ?? 12);
    expect((await recoverIdentity(created.mnemonic, "optional")).publicIdentity).toEqual(
      created.identity.publicIdentity,
    );
    const backup = JSON.parse(created.identity.export());
    expect(backup.mnemonic).toBeUndefined();
    expect(backup.passphrase).toBeUndefined();
  }
  await expect(recoverIdentity("not recovery words")).rejects.toThrow();
  await expect(createMnemonicIdentity({ words: 18 as 12 })).rejects.toThrow();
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
    expect(await verify(publicIdentity as never, new Uint8Array(), new Uint8Array(64))).toBe(false);
  }
  expect(await verify(identity.publicIdentity, new Uint8Array(), new Uint8Array(63))).toBe(false);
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
  const recovered = await recoverIdentity(mnemonic, "TREZOR");
  await recovered.withEncryptionSecret((secret) => {
    expect(hex.encode(secret)).toBe(vectors.mnemonic.encryptionSecretHex);
    expect(base64urlnopad.encode(secret)).not.toBe(JSON.parse(recovered.export()).material.seed);
  });
});
