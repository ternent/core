# @ternent/identity

[Agent interface guide](llms.txt): public imports, examples and contracts.

One recoverable identity with Ed25519 signing and ML-KEM-768 + X25519 hybrid encryption
keys. Create or restore it once and pass it to Ledger, Seal and Armour; no consumer
handles the seed.

```ts
import { createIdentity, restoreIdentity, verify } from "@ternent/identity";

const identity = await createIdentity();
const backup = identity.export(); // private: contains the seed
const restored = await restoreIdentity(backup);

const signature = await identity.sign(bytes);
await verify(identity.publicIdentity, bytes, signature); // true
```

Recovery words are opt-in:

```ts
const { identity, mnemonic } = await createMnemonicIdentity({ words: 24, passphrase });
const same = await recoverIdentity(mnemonic, passphrase);
```

| Export                                          | Purpose                                                                |
| ----------------------------------------------- | ---------------------------------------------------------------------- |
| `createIdentity()`                              | New identity from a random seed                                        |
| `restoreIdentity(backup)`                       | Identity from `export()` JSON; rejects mismatched fields               |
| `createMnemonicIdentity({ words, passphrase })` | New identity and its 12- or 24-word BIP-39 phrase                      |
| `recoverIdentity(mnemonic, passphrase?)`        | Same identity from the same words and passphrase                       |
| `verify(publicIdentity, bytes, signature)`      | Strict Ed25519 verification; `false` for any invalid input             |
| `validatePublicIdentity(input)`                 | Frozen compact `PublicIdentity` from a descriptor or bundle, or throws |
| `validatePublicIdentityBundle(input)`           | Frozen full encryption bundle with its binding checked, or throws      |

A compact `PublicIdentity` is `{ version: 3, algorithm: "Ed25519", publicKey,
encryptionKeyHash, id }`. The signing key and encryption-key hash are 32 bytes each,
encoded as canonical unpadded base64url. The hash is SHA-256 of the decoded hybrid
public key. The ID is `identity:` plus hex SHA-256 of
`UTF8("ternent-identity/v3") || 0x00 || signingKey || encryptionKeyHash`.
It binds both keys while allowing signature verification without the full encryption key.

`identity.publicIdentity` is a `PublicIdentityBundle`: the compact fields plus the
1,216-byte `encryptionPublicKey`, encoded as unpadded base64url. Share this full bundle
for encryption with Armour or a first grant in Concord. Validation checks the full key
against its hash whenever supplied. Compact descriptors cannot encrypt on their own.

```ts
import { validatePublicIdentity, validatePublicIdentityBundle } from "@ternent/identity";
import { encrypt } from "@ternent/armour";

const compact = validatePublicIdentity(identity.publicIdentity);
await verify(compact, bytes, signature); // no full encryption key or lookup needed
const bundle = validatePublicIdentityBundle(receivedPublicIdentity);
await encrypt(bytes, [bundle]); // @ternent/armour
```

An `Identity` has `publicIdentity`, `export()`, `sign(bytes)` and
`withEncryptionSecret(use)`. `sign` signs exactly the bytes given; protocols add their
own domain separation. The hybrid secret lent to `use` is zeroed when the callback
settles, so keep no copy. Identity owns raw keys; Armour owns their age encoding.

The backup is `ternent-identity` version `"4"` JSON. One private seed restores both keys.
Signing uses that seed directly. The hybrid secret is 32 bytes derived using HKDF-SHA-256,
empty salt and UTF-8 info `ternent-identity/encryption/v1`, then the age-compatible
MLKEM768X25519 construction from Noble. Recovery words derive the same seed at SLIP-0010
path `m/101010'/25519'/0'`; a different passphrase gives a different identity. Twelve-word
phrases contain 128 bits of entropy; 24-word phrases contain 256 bits.

Encrypting and storing the backup is the application's job, using Armour when needed.
Only the current backup and public identity formats are accepted. Signing remains
Ed25519 and is not post-quantum; hybrid encryption does not upgrade signatures.

Verification rejects non-canonical encodings, small-order and mixed-order keys and
`R` values, and `S` outside the group order.

License: ISC.
