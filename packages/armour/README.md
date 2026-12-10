# @ternent/armour

[Agent interface guide](llms.txt): public imports, examples and contracts.

Encrypt and decrypt bytes with [age](https://age-encryption.org). Identity supplies
personal hybrid keys; groups use native hybrid age keys; backups use a passphrase.

```ts
import { encrypt, decrypt, createKey, recipientFor } from "@ternent/armour";

const ciphertext = await encrypt(bytes, [alice.publicIdentity, bob.publicIdentity]);
const plaintext = await decrypt(ciphertext, bob);
```

| Use             | Encrypt with                            | Decrypt with                              |
| --------------- | --------------------------------------- | ----------------------------------------- |
| People          | Their `PublicIdentityBundle` records    | The recipient's `Identity`                |
| A group         | The group's `age1pq1…` hybrid recipient | The group's `AGE-SECRET-KEY-PQ-1…` string |
| Identity backup | `{ passphrase }`                        | `{ passphrase }`                          |

`createKey()` creates a native hybrid age secret key. `recipientFor(secretKey)` derives
its public recipient; `validateRecipient(input)` returns a canonical hybrid recipient
or throws. `Recipient` is the exported `age1pq1…` string type. These operations let
consumers manage keys without importing age or repeating its encoding rules.

```ts
const secretKey = await createKey();
const recipient = await recipientFor(secretKey);
const ciphertext = await encrypt(bytes, [recipient]);
const plaintext = await decrypt(ciphertext, secretKey);
```

Personal encryption requires the full public bundle, not a compact proof signer.

Import these functions from `@ternent/armour`. Personal and native keys use the fixed
ML-KEM-768 + X25519 hybrid scheme. Classical native keys and plugin keys reject;
there is no algorithm selector or fallback. Passphrase encryption remains age scrypt.
Hybrid recipients are 1,959 characters and add roughly 1.6 KiB per recipient to a file.
Identity and group recipients can share one recipient array. Every call uses fresh
randomness. Output is binary age, readable by the `age` CLI and any age library.
Empty plaintext is valid.

Invalid input, a wrong key or passphrase, and tampered ciphertext all reject with an
ordinary `Error`. Plaintext is returned only after age authenticates it. Inputs are
copied when the call starts.

Armour works in memory: bound the size of incoming ciphertext before decrypting.
Passphrase files use scrypt; age rejects a work factor above 2^20 (about 1 GiB of
memory) before deriving a key. Scrypt runs synchronously, so unlock a backup off the
browser's main thread.

Text transport, file reads and storage belong to the caller. For ASCII armor, use
`armor.encode` and `armor.decode` from `age-encryption`. To sign ciphertext, seal its
exact bytes with `@ternent/seal`.

License: ISC.
