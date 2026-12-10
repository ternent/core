# Working on Identity

Identity is one file, `src/index.ts`: seven functions that produce or check one
`Identity`. Ledger, Seal and Armour take that object directly. Keep it that small.

## What Identity owns

- Key creation, the `ternent-identity` version 5 backup, BIP-39 recovery at SLIP-0010
  path `m/101010'/25519'/0'` with 24-word phrases only, exact-byte ML-DSA-65 signing
  and verification, and deterministic hybrid encryption keys.
- The compact version 4 `PublicIdentity`, its full `PublicIdentityBundle` and the `id`
  binding to the signing key and SHA-256 hash of the encryption key. Full bundles
  validate the encryption key against that hash; compact descriptors verify without it.
- Not protocol messages. Seal and Ledger build their own domain-separated bytes and
  call `sign` on them. Not age encoding either: Armour derives recipients itself.

## How the code stays small

- Use Noble and Scure for every primitive and encoding. Don't write a Base64, hex or
  Bech32 routine, and don't wrap a library call that already fails clearly.
- Use Noble’s public pure ML-DSA-65 signing and verification with an empty context
  and default hedged randomness. Identity checks exact key lengths, canonical
  encoding and identity binding; Noble owns signature decoding and verification.
- Validate where data enters (`restoreIdentity`, `validatePublicIdentity`, `verify`),
  then trust the values you built. Seeds produced inside the package aren't re-checked.
- The 32-byte private root leaves only through `export()`. Derive a separate signing
  seed with HKDF-SHA-256 and `ternent-identity/signing/v1`; clear it after key expansion.
  Retain the expanded signing key privately. Restore checks root length before HKDF.
- `withEncryptionSecret` lends a domain-separated HKDF-SHA-256 hybrid
  secret and zeroes it when the callback settles, including on failure.
- `sign` runs before its first `await`, which captures the caller's bytes.

## Checks

Run `pnpm run check` in this package under the Node version in `.node-version`.
`test/vectors.json` holds existing backups, signatures and derivations; changing a
result there breaks every stored identity. Update `README.md` and `llms.txt` with any
interface change.
