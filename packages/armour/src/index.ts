import { base64urlnopad, bech32 } from "@scure/base";
import {
  validatePublicIdentityBundle,
  type Identity,
  type PublicIdentityBundle,
} from "@ternent/identity";
import { Decrypter, Encrypter, generateHybridIdentity, identityToRecipient } from "age-encryption";

export type Passphrase = { passphrase: string };
export type Recipient = `age1pq1${string}`;

export async function createKey(): Promise<string> {
  return generateHybridIdentity();
}

export async function recipientFor(secretKey: string): Promise<Recipient> {
  if (!secretKey.startsWith("AGE-SECRET-KEY-PQ-1"))
    throw new TypeError("Expected an age hybrid secret key");
  return validateRecipient(await identityToRecipient(secretKey));
}

export function validateRecipient(value: unknown): Recipient {
  if (typeof value !== "string" || !value.startsWith("age1pq1"))
    throw new TypeError("Expected an age hybrid recipient");
  const { prefix, words } = bech32.decode(value, false);
  if (
    prefix !== "age1pq" ||
    bech32.fromWords(words).length !== 1216 ||
    bech32.encode(prefix, words, false) !== value
  )
    throw new TypeError("Expected a canonical age hybrid recipient");
  return value as Recipient;
}

export async function encrypt(
  plaintext: Uint8Array,
  target: readonly (PublicIdentityBundle | string)[] | Passphrase,
): Promise<Uint8Array> {
  const bytes = copyBytes(plaintext);
  const encrypter = new Encrypter();
  if (isPassphrase(target)) {
    encrypter.setPassphrase(readPassphrase(target));
  } else {
    if (!Array.isArray(target) || target.length === 0) {
      throw new TypeError("Encrypt needs at least one recipient");
    }
    for (const recipient of target) encrypter.addRecipient(toRecipient(recipient));
  }
  return encrypter.encrypt(bytes);
}

export async function decrypt(
  ciphertext: Uint8Array,
  key: Identity | string | Passphrase,
): Promise<Uint8Array> {
  const bytes = copyBytes(ciphertext);
  const decrypter = new Decrypter();
  if (typeof key === "string") {
    if (!key.startsWith("AGE-SECRET-KEY-PQ-1"))
      throw new TypeError("Expected an age hybrid secret key");
    decrypter.addIdentity(key);
    return decrypter.decrypt(bytes);
  }
  if (isPassphrase(key)) {
    decrypter.addPassphrase(readPassphrase(key));
    return decrypter.decrypt(bytes);
  }
  if (typeof key?.withEncryptionSecret !== "function") {
    throw new TypeError("Decrypt needs an Identity, an age secret key or a passphrase");
  }
  return key.withEncryptionSecret((secret) => {
    const words = bech32.toWords(secret);
    try {
      decrypter.addIdentity(bech32.encode("age-secret-key-pq-", words).toUpperCase());
    } finally {
      words.fill(0);
    }
    return decrypter.decrypt(bytes);
  });
}

function toRecipient(recipient: PublicIdentityBundle | string): string {
  if (typeof recipient === "string") {
    return validateRecipient(recipient);
  }
  const publicKey = base64urlnopad.decode(
    validatePublicIdentityBundle(recipient).encryptionPublicKey,
  );
  return bech32.encode("age1pq", bech32.toWords(publicKey), false);
}

function isPassphrase(value: unknown): value is Passphrase {
  return typeof value === "object" && value !== null && Object.hasOwn(value, "passphrase");
}

function readPassphrase({ passphrase }: Passphrase): string {
  if (typeof passphrase !== "string" || passphrase === "") {
    throw new TypeError("A passphrase must be a nonempty string");
  }
  return passphrase;
}

// age reads its input after the first await, so the caller's buffer is copied first.
function copyBytes(value: Uint8Array): Uint8Array {
  if (!(value instanceof Uint8Array)) throw new TypeError("Expected bytes");
  return new Uint8Array(value);
}
