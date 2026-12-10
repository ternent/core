# @ternent/concord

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
