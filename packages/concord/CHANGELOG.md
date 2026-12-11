# @ternent/concord

## 0.7.0

### Minor Changes

- 29e02a8: Replace Ed25519 with fixed pure ML-DSA-65 signing and 24-word-only recovery. One
  32-byte private root supplies a separately derived signing key and the existing
  hybrid encryption key. Recovery derivation and encryption bytes remain unchanged
  for the same root. Production signatures use fresh randomness.

  This is a current-format-only replacement: public identity version 4, backup version
  5, Seal version 4 and Ledger version 6. Compact proof identities and full encryption
  bundles are retained. Concord record format 3, local public-key lookup, automatic
  publication, grants and replay are preserved. There is no legacy reader. Remove the
  word-count option from mnemonic creation; recovery accepts only 24-word phrases.

  Store the full signing descriptor only in an author's first Ledger proof and reference
  its identity ID thereafter. Resolve references from earlier verified proofs locally.
  Exposed Seal proofs, signed messages, commit/entry IDs and public APIs remain complete
  and unchanged by this storage representation.

### Patch Changes

- Updated dependencies [29e02a8]
  - @ternent/identity@0.9.0
  - @ternent/armour@0.6.0
  - @ternent/ledger@0.5.0

## 0.6.0

### Minor Changes

- 47ff0ce: Use age ML-KEM-768 + X25519 hybrid encryption for identities, native permission keys,
  application batches and grants. One recoverable seed supplies signing and encryption;
  public identity IDs bind both public keys. Signing remains Ed25519.

  This breaks public identity records, backups and signed document formats: public identity
  version 3, backup version 4, Seal version 3, Ledger version 4 and Concord format 3.
  The scoped identity hook is `withEncryptionSecret`. Armour owns native key generation,
  recipient derivation and validation; Concord no longer depends directly on age.
  There is no legacy reader or encryption fallback. Passphrase encryption remains available.

  Use compact signing identities that commit to the encryption-key hash. Concord stores
  full public bundles once in signed history, publishes new recipients with their first
  grant, and rebuilds a local identity lookup for subsequent grants by ID. Seal and Ledger
  verification remain self-contained.

### Patch Changes

- Updated dependencies [47ff0ce]
  - @ternent/identity@0.8.0
  - @ternent/armour@0.5.0
  - @ternent/ledger@0.4.0

## 0.5.0

### Minor Changes

- 30336b6: Add the optional `@ternent/concord/adapters/solid` export for explicit byte pulls and conditional pushes through a caller-provided authenticated fetch function.

## 0.4.0

### Minor Changes

- 23ec8a4: Replace the five libraries with smaller public interfaces. These are breaking changes
  to the pre-1.0 APIs; applications must migrate before upgrading.

  - Identity provides identity creation, backup, recovery, exact-byte signing and strict
    verification. The version 2 backup and mnemonic derivation path are preserved.
  - Seal provides detached content-hash proofs. The CLI, artifacts and manifests are removed.
  - Armour encrypts and decrypts bytes with identities, native age keys or a passphrase.
    Input bytes, including Node Buffers, are copied when each call starts.
  - Ledger uses canonical version 2 histories with a Seal proof per commit. Authoring is
    staged, histories are immutable, and comparison never merges diverged copies.
  - Concord reconstructs one application state from readable signed events. Plaintext is
    the default; optional record encryption uses native age recipients as permission IDs.
    Append-only grants share reusable keys, including historical access, without membership,
    roles or upgrade governance. Applications own authoring rules through verified reducer
    context. Unsupported readable model versions refuse opening. Drafts have one visibility
    scope; local encrypted staging requires the selected key for validation and replay.
    Captured model configuration, immutable JSON, write isolation and atomic adoption are
    preserved. Reducer authors use the same normalized identity during staging and replay.
    The stored Concord format and interface break compatibility with the previous
    group-based design. No migration adapter is included.

### Patch Changes

- Updated dependencies [23ec8a4]
  - @ternent/identity@0.7.0
  - @ternent/armour@0.4.0
  - @ternent/ledger@0.3.0
