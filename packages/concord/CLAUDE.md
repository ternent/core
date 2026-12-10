# Working on Concord

Concord is one source file: one application state over verified Ledger history, with
optional record encryption through reusable native age permissions and grants.

## Ownership

- Concord owns its closed record shapes, permission declarations, public identity lookup, grant/key discovery,
  readable application replay, staging and atomic local adoption.
- Identity owns identity validation and signing; Seal and Ledger own signed history,
  canonical bytes, IDs and verification. Armour owns native key creation, encoding, recipient checks and encryption through age.
- The model owns domain validity and application authoring rules. Consumers own document
  access, storage, publication, synchronization and presentation.

## Contracts

- Plaintext is the default. There is one model ID and one state per reader. A permission
  is its native age recipient, not an application space or authority. Names may repeat;
  declarations cannot redefine an existing recipient.
- Store full public identity bundles once in signed history and derive the lookup on
  open. Creation publishes its author; new authors publish with their first write.
  Grants automatically publish missing recipients in the same commit, or resolve known
  identity IDs locally. Validate all bindings and record shapes before adopting public
  lookup entries. Opening never writes; publications confer no application authority.
- Creation records the declaration and creator grant together. The creator recovers its
  key through the same grant path as other identities. Anyone with a key can share it.
  Grants are append-only disclosure; future confidentiality uses another permission.
- Discover matching keys throughout history before application replay. A recovered secret
  counts only when its age recipient matches the permission ID. Invalid or unrelated
  candidates never replace a working key or block a later valid grant.
- Public grant metadata is not proof that another identity holds a key. Expose all declared
  permissions and accepted grants; `canDecrypt` describes local possession only.
- Replay uses readable batches in signed order. Unreadable is not invalid or empty.
  A failing readable batch changes no application state; rejections are reader-relative.
  Equivalent readable histories and deterministic models agree. Hidden dependencies can
  change outcomes, including the rejection of updates and deletes.
- Model identity is fixed in genesis. Event versions reach the reducer; unsupported
  readable versions refuse opening. Membership governance and a version ratchet do not
  belong here. Ledger remains usable independently for inspection.
- Capture model/identity configuration and input values before asynchronous work. Validate
  initial state and every reducer output. Keep the common Ledger JSON contract and
  immutable values, sharing only previously captured immutable branches.
- Local drafts have one visibility scope: plaintext or one permission, explicitly selected
  for each encrypted event. Local encrypted staging requires that key for validation;
  application writing authority remains the model's decision.
- Acquire the mutation guard before yielding. Extend Ledger without opening prior history
  again. Adopt a candidate only after local replay succeeds. Failure preserves accepted
  history, state, capability views and draft. New keys unlocking old records require
  application replay using the verified history, not another Ledger verification.
- Keep ordinary errors, direct composition and a small interface. No queues, generic
  projection infrastructure, policy engines or independently persisted permission store.
- State exactly what raw bytes reveal and what requires decryption to verify.

## Verification

README.md states the consumer guarantees; SPEC.md fixes the stored format and replay
contract. `test/vector.json` fixes canonical bytes, a head, public grants and reader states.
A change that breaks it is a format change. Do not preserve retired source copies.

Run the package check and root packed-consumer gate. Cover plaintext, multiple permissions,
historical/delegated grants, malformed candidates, new permissions for future records,
reader-relative rejections, versions, immutable values, call-time capture, concurrent writes,
failures and incremental/reopen equivalence. Verify native Armour/Ledger interoperability.
Update the README, SPEC and llms.txt with interface or format changes.
