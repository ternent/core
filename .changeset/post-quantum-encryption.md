---
"@ternent/identity": minor
"@ternent/armour": minor
"@ternent/seal": minor
"@ternent/ledger": minor
"@ternent/concord": minor
---

Use age ML-KEM-768 + X25519 hybrid encryption for identities, native permission keys,
application batches and grants. One recoverable seed supplies signing and encryption;
public identity IDs bind both public keys. Signing remains Ed25519.

This breaks public identity records, backups and signed document formats: public identity
version 2, backup version 3, Seal version 2, Ledger version 3 and Concord format 2.
The scoped identity hook is `withEncryptionSecret`. Armour owns native key generation,
recipient derivation and validation; Concord no longer depends directly on age.
There is no legacy reader or encryption fallback. Passphrase encryption remains available.
