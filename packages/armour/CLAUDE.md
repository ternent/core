# Working on Armour

Armour provides byte encryption and native hybrid key operations in `src/index.ts`.
Keep its interface focused on encryption, decryption, key creation and recipient checks.

## What Armour owns

- Turning a `PublicIdentityBundle`'s raw hybrid encryption key into an age recipient
  (Scure's Bech32) and an `Identity` into a decryption key through
  `withEncryptionSecret`.
- Which key forms are accepted: identities, native ML-KEM-768 + X25519 hybrid strings and a nonempty
  passphrase. Classical and plugin keys reject.
- Not the cryptography. age does the encryption, authentication, armor and scrypt
  limits. Native key creation, recipient derivation and validation belong here. Concord owns
  permission declarations and key distribution. Not signing: Seal.

## How the code stays small

- Let age's errors through. No error classes, codes or result wrappers.
- Copy input bytes before the first `await`: age reads them later. Read recipients
  and passphrases synchronously for the same reason.
- The seed never enters Armour. Only the scoped hybrid secret does, and the Bech32
  words built from it are cleared. A JavaScript string holding a secret key can't be
  erased, and that is accepted.
- No text, file, codec or streaming variants. Callers own transport and size limits.

## Checks

Run `pnpm run check` in this package under the Node version in `.node-version`. The
tests need the native `age` CLI on `PATH` for the interop check. `test/vectors.json`
holds ciphertext made by native age for a personal and a group key; it must keep
decrypting. Update `README.md` and `llms.txt` with any interface change.
