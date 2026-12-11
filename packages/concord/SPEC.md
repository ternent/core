# Concord format 3

Working decision, 2026-11-28: "Proceed with one application state, reusable encryption
capabilities and append-only grants." Permission names are descriptive metadata and need
not be unique. A permission's native age recipient is its identifier. Local encrypted
staging requires that permission's private key for validation and replay, independently
of application authoring policy.

Working decision, 2026-12-10: encryption uses age ML-KEM-768 + X25519 hybrid keys
through Armour, including native key generation and recipient checks. There is one
recoverable personal identity. This format is a clean break; no legacy reader or migration
adapter is provided. Permission identifiers remain the complete native age recipients.

Working decision, 2026-12-10: "implement the compact identities and local key lookup
in PR #36, with automatic key publication when granting." SaaS integration and signing
migration are outside this format.

Working decision, 2026-12-10: "ML-DSA-65, 24 words only, same single identity."
Signing uses Identity version 4, backup version 5 and Seal version 4. Concord record
format 3 and its public key publication/replay rules apply unchanged.

## Container and records

The sole container is Ledger version 6, including its canonical bytes, signed commit
bodies, entry identifiers, authors and claimed times. Concord does not repeat those fields
in payloads. Entry kind is `"concord"`; payload objects have exactly the fields below.
Extra fields, unknown operations and malformed shapes reject their commit.

| Operation              | Exact payload fields                                                            |
| ---------------------- | ------------------------------------------------------------------------------- |
| Document declaration   | `{ op: "document", format: 3, model: string }`                                  |
| Permission declaration | `{ op: "permission", name: string, recipient: PermissionId }`                   |
| Public identity        | `{ op: "identity", identity: PublicIdentityBundle }`                            |
| Grant                  | `{ op: "grant", permission: PermissionId, to: IdentityId, ciphertext: string }` |
| Plaintext batch        | `{ op: "events", version: positiveSafeInteger, events: Event[] }`               |
| Encrypted batch        | `{ op: "encrypted", permission: PermissionId, ciphertext: string }`             |

Genesis contains the document declaration followed by its author's public identity.
Another format or model ID prevents opening. Later commits may begin with public identity
records, followed by exactly one application batch, one grant, or a permission declaration
and its creator grant. In the pair, the grant names the declared recipient and addresses
the commit signer. A batch contains at least one event and has one visibility scope.

A public identity record is Identity's validated full version 4 bundle, including the
hybrid encryption key. Its decoded key must match the compact encryption-key hash and ID.
Publications may name only the commit author or grant recipient, occur once per identity,
and cannot repeat or replace an earlier publication. Both author and grant recipient must
have a publication in accepted earlier history or the current commit. Validate all record
shapes and references before adding any publication, permission or grant metadata.
Publications are public key material, not profiles, membership, proof of private-key
possession or application writing authority. They never reach the reducer.

A `PermissionId` is a canonical lowercase age hybrid ML-KEM-768 + X25519 recipient:
Bech32 `age1pq` with 1,216 bytes, without the 90-character limit.
It identifies the key itself; there is no separately mutable recipient mapping. `name` is a
nonempty Unicode string and is not unique. A second declaration of an existing recipient
rejects the entire later commit, even if the name is identical. Grants and encrypted batches
must refer to a permission declared earlier in signed order.

`IdentityId` is Identity's `identity:` followed by 64 lowercase hex digits. Grant ciphertext
is binary age encoded as unpadded base64url; its plaintext is the UTF-8 native hybrid
`AGE-SECRET-KEY-PQ-1…` string. Personal and permission keys both use hybrid encryption.
The secret is wrapped through Armour to the validated full public identity bundle.
An addressed identity ID is metadata, not proof of successful decryption.

Encrypted application plaintext is UTF-8 JSON with exactly `{ version, events }`; its age
ciphertext uses the same transport encoding. Events have exactly `{ type, data }`. Data and
state follow the README's Ledger JSON contract. Event versions describe the application,
not this format number. The signed Ledger envelope remains canonical; encrypted plaintext
need not be a second canonical container.

## Optional transport

`@ternent/concord/adapters/solid` transports original bytes with opaque strong ETag
revisions. It adds no fields or records to this format and does not open, verify,
decrypt, replay or merge a document. The application opens pulled bytes through
`openDocument` before adopting their state, and owns synchronization timing and conflicts.

## Opening and discovery

1. Open and verify Ledger once. Check genesis and the supplied model ID.
2. Read commits in signed order. Validate each commit's record shapes and permission
   references and public identity bindings before changing its public identity/permission/grant
   views. Invalid record commits are retained with rejection evidence and do not change
   those views. Rebuild the public identity lookup from structurally valid publications;
   they count even when the commit's application batch is unreadable or later rejected
   by the reducer, so readers with different permissions derive the same public lookup.
3. Discover candidate keys from grants addressed to this identity throughout history.
   Decrypt and parse with Armour and age. Accept a candidate only when its derived public
   recipient equals its permission identifier. A malformed, unrelated or duplicate candidate
   cannot replace a working key or stop later grants being tried. Candidate failures do not
   establish application rejection or another identity's decryptability.
4. Replay valid application batches in signed order using all recovered keys, including
   grants appearing after those batches. Public identity/permission/grant records never reach the
   application's reducer and have no application authoring authority.

All declared permissions and structurally accepted grants are visible through inspection
lists. `canDecrypt` means the local reader holds a verified matching key. Malformed signed
records remain available through rejection evidence and the independently inspectable Ledger.

## Application replay

There is one captured `model.initial()` state per reader. A batch without a key increments
`unreadable` once, irrespective of how many events its ciphertext might contain. It is not
reduced, rejected or treated as an empty event list. If a key is held but age authentication,
UTF-8 decoding or batch validation fails, the batch is rejected.

A readable batch with a version above the supplied model version prevents opening. Otherwise,
reduce each event using the commit's verified compact signer and the batch's recorded
version. The author contains the signing public key and encryption-key hash, not the full
encryption key, and matches the descriptor supplied during staging.
Validate and capture every output. Adopt the resulting state only if the whole batch
succeeds. A throw or invalid output records `{ commit, message }` and preserves the previous
state; later batches still apply. Rejection lists preserve signed commit order.

Rejection is relative to the reader's available history and model. A later grant may make an
earlier update or delete valid, or expose a previously unreadable rejected batch. Agreement
requires equivalent readable histories and deterministic models; hidden dependencies do not
have universal application transaction semantics. A commit is a cryptographic commitment,
not a guarantee that every reader reconstructs the same application outcome.

## Local authoring and adoption

Each staged event selects plaintext or an available permission key. A draft cannot change
scope. Local reduction uses this reader's current readable state. Key possession is required
for local encrypted validation, not application authorization; public recipients remain
usable for encryption independently through Armour and Ledger.

Creating a document publishes the creator's full public identity in genesis. Opening and
capturing an identity never write history. A new author publishes with its first write.
`grantPermission(permission, fullPublicIdentity)` validates and publishes a missing recipient
in the same commit as the grant; no prior recipient authoring or join record is needed.
`grantPermission(permission, identityId)` resolves an already published identity locally;
an unknown ID fails and asks for the full bundle. No external lookup is performed.

Writes acquire the document guard before encryption or signing yields. All competing
mutations fail while reads retain the previous state. Use a fresh Ledger writer to extend
verified history without opening or verifying prior commits again. Prepare a private replay
candidate and adopt history, state and public capability views together only after local
acceptance. Failure preserves the existing draft and accepted values. A new creator grant
must recover the new key before local creation is adopted.

Apply ordinary local application batches incrementally. If a discovered key unlocks an
existing permission's history, reconstruct application outcomes against the already verified
Ledger and known keys before adopting; no additional Ledger verification is needed. Opening
and incremental authoring produce equivalent results for the same identity and model.

## Confidentiality and compatibility limits

A grant discloses a reusable secret. It cannot be undone by another record or by hiding a
materialized grant. Future confidentiality changes require a new permission and new grants.
There is no upgrade governance: any signer can append a readable future-version batch that
older models cannot open. Ledger remains independently usable for inspection, without a
Concord inspection mode. Unreadable encrypted versions provide no compatibility guarantee.

The raw document exposes published full identities, declarations, names, recipients, grant targets, signers, claimed
times, links, plaintext events/versions, protecting permission identifiers and ciphertext
sizes. Signatures provide authorship and integrity, not application authorization or
freshness. Storage access and publication policy remain outside Concord.
