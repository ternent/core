---
"@ternent/identity": minor
"@ternent/armour": minor
"@ternent/seal": minor
"@ternent/ledger": minor
"@ternent/concord": minor
---

Replace Ed25519 with fixed pure ML-DSA-65 signing and 24-word-only recovery. One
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
