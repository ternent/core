import { hmac } from "@noble/hashes/hmac.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256, sha512 } from "@noble/hashes/sha2.js";
import { concatBytes, randomBytes } from "@noble/hashes/utils.js";
import { base64urlnopad, hex } from "@scure/base";
import { generateMnemonic, mnemonicToSeed, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { MLKEM768X25519 } from "@noble/post-quantum/hybrid.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";

export type PublicIdentity = Readonly<{
  version: 4;
  algorithm: "ML-DSA-65";
  publicKey: string;
  encryptionKeyHash: string;
  id: string;
}>;

export type PublicIdentityBundle = PublicIdentity & Readonly<{ encryptionPublicKey: string }>;

export interface Identity {
  readonly publicIdentity: PublicIdentityBundle;
  export(): string;
  sign(bytes: Uint8Array): Promise<Uint8Array>;
  withEncryptionSecret<T>(use: (secret: Uint8Array) => T | Promise<T>): Promise<T>;
}

// SLIP-0010 hardened path m/101010'/25519'/0'.
const DERIVATION_PATH = [101010, 25519, 0];

export async function createIdentity(): Promise<Identity> {
  return fromSeed(randomBytes(32), new Date().toISOString());
}

export async function restoreIdentity(backup: string): Promise<Identity> {
  const { format, version, algorithm, createdAt, publicKey, encryptionPublicKey, keyId, material } =
    JSON.parse(backup);
  if (
    format !== "ternent-identity" ||
    version !== "5" ||
    algorithm !== "ML-DSA-65" ||
    typeof createdAt !== "string" ||
    material?.kind !== "seed"
  ) {
    throw new Error("Not a ternent-identity version 5 backup");
  }
  const seed = base64urlnopad.decode(material.seed);
  if (seed.length !== 32) throw new TypeError("An identity root must contain 32 bytes");
  const identity = fromSeed(seed, createdAt);
  if (
    publicKey !== identity.publicIdentity.publicKey ||
    encryptionPublicKey !== identity.publicIdentity.encryptionPublicKey ||
    `identity:${keyId}` !== identity.publicIdentity.id
  ) {
    throw new Error("Backup public key does not match its seed");
  }
  return identity;
}

export async function createMnemonicIdentity({
  passphrase = "",
}: { passphrase?: string } = {}): Promise<{
  identity: Identity;
  mnemonic: string;
}> {
  const mnemonic = generateMnemonic(wordlist, 256);
  return { identity: await recoverIdentity(mnemonic, passphrase), mnemonic };
}

export async function recoverIdentity(mnemonic: string, passphrase = ""): Promise<Identity> {
  if (!validateMnemonic(mnemonic, wordlist) || mnemonic.normalize("NFKD").split(" ").length !== 24)
    throw new Error("Recovery requires a valid 24-word phrase");
  let node = hmac(
    sha512,
    new TextEncoder().encode("ed25519 seed"),
    await mnemonicToSeed(mnemonic, passphrase),
  );
  for (const index of DERIVATION_PATH) {
    const hardened = new Uint8Array(4);
    new DataView(hardened.buffer).setUint32(0, index + 0x80000000);
    node = hmac(
      sha512,
      node.subarray(32),
      concatBytes(new Uint8Array(1), node.subarray(0, 32), hardened),
    );
  }
  return fromSeed(node.slice(0, 32), new Date().toISOString());
}

export async function verify(
  publicIdentity: PublicIdentity,
  bytes: Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  try {
    const publicKey = base64urlnopad.decode(validatePublicIdentity(publicIdentity).publicKey);
    return ml_dsa65.verify(signature, bytes, publicKey);
  } catch {
    return false;
  }
}

export function validatePublicIdentity(input: unknown): PublicIdentity {
  if (typeof input !== "object" || input === null) {
    throw new TypeError("Invalid public identity");
  }
  const { version, algorithm, publicKey, encryptionKeyHash, encryptionPublicKey, id } =
    input as Record<string, unknown>;
  if (
    Object.keys(input).length !== (Object.hasOwn(input, "encryptionPublicKey") ? 6 : 5) ||
    version !== 4 ||
    algorithm !== "ML-DSA-65" ||
    typeof publicKey !== "string" ||
    typeof encryptionKeyHash !== "string"
  ) {
    throw new TypeError("Invalid public identity");
  }
  const key = base64urlnopad.decode(publicKey);
  const hash = base64urlnopad.decode(encryptionKeyHash);
  if (
    key.length !== ml_dsa65.lengths.publicKey ||
    hash.length !== 32 ||
    id !== identityId(key, hash)
  ) {
    throw new TypeError("Invalid public identity");
  }
  if (Object.hasOwn(input, "encryptionPublicKey")) {
    if (typeof encryptionPublicKey !== "string") throw new TypeError("Invalid encryption key");
    const encryptionKey = base64urlnopad.decode(encryptionPublicKey);
    if (
      encryptionKey.length !== MLKEM768X25519.lengths.publicKey ||
      base64urlnopad.encode(sha256(encryptionKey)) !== encryptionKeyHash
    )
      throw new TypeError("Encryption key does not match its identity");
  }
  return Object.freeze({ version, algorithm, publicKey, encryptionKeyHash, id });
}

export function validatePublicIdentityBundle(input: unknown): PublicIdentityBundle {
  const bundle = { ...(input as PublicIdentityBundle) };
  const identity = validatePublicIdentity(bundle);
  const { encryptionPublicKey } = bundle;
  if (typeof encryptionPublicKey !== "string") throw new TypeError("Missing encryption key");
  return Object.freeze({ ...identity, encryptionPublicKey });
}

function fromSeed(seed: Uint8Array, createdAt: string): Identity {
  const signingSeed = hkdf(
    sha256,
    seed,
    undefined,
    new TextEncoder().encode("ternent-identity/signing/v1"),
    32,
  );
  let signingKeys: ReturnType<typeof ml_dsa65.keygen>;
  try {
    signingKeys = ml_dsa65.keygen(signingSeed);
  } finally {
    signingSeed.fill(0);
  }
  const key = signingKeys.publicKey;
  const secret = encryptionSeed(seed);
  let encryptionKey: Uint8Array;
  try {
    encryptionKey = MLKEM768X25519.getPublicKey(secret);
  } finally {
    secret.fill(0);
  }
  const hash = sha256(encryptionKey);
  const publicIdentity: PublicIdentityBundle = Object.freeze({
    version: 4,
    algorithm: "ML-DSA-65",
    publicKey: base64urlnopad.encode(key),
    encryptionPublicKey: base64urlnopad.encode(encryptionKey),
    encryptionKeyHash: base64urlnopad.encode(hash),
    id: identityId(key, hash),
  });
  return Object.freeze({
    publicIdentity,
    export: () =>
      JSON.stringify(
        {
          format: "ternent-identity",
          version: "5",
          algorithm: "ML-DSA-65",
          createdAt,
          publicKey: publicIdentity.publicKey,
          encryptionPublicKey: publicIdentity.encryptionPublicKey,
          keyId: publicIdentity.id.slice("identity:".length),
          material: { kind: "seed", seed: base64urlnopad.encode(seed) },
        },
        null,
        2,
      ),
    // Signing runs before the first await, so later changes to `bytes` cannot alter it.
    sign: async (bytes: Uint8Array) => ml_dsa65.sign(bytes, signingKeys.secretKey),
    async withEncryptionSecret<T>(use: (secret: Uint8Array) => T | Promise<T>): Promise<T> {
      const secret = encryptionSeed(seed);
      try {
        return await use(secret);
      } finally {
        secret.fill(0);
      }
    },
  });
}

function identityId(publicKey: Uint8Array, encryptionKeyHash: Uint8Array): string {
  return `identity:${hex.encode(sha256(concatBytes(new TextEncoder().encode("ternent-identity/v4\0"), publicKey, encryptionKeyHash)))}`;
}

function encryptionSeed(seed: Uint8Array): Uint8Array {
  // Domain separation keeps the recoverable root out of the encryption scheme.
  return hkdf(
    sha256,
    seed,
    undefined,
    new TextEncoder().encode("ternent-identity/encryption/v1"),
    32,
  );
}
