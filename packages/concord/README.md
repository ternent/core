# @ternent/concord

[Agent interface guide](llms.txt) · [Stored format and replay contract](SPEC.md)

A portable, verifiable application database reconstructed from signed Ledger history.
There is one model and one application state per reader. Plaintext is the default;
permissions optionally encrypt records and grants distribute their reusable keys.

A permission is a cryptographic capability, not an application role. Signatures establish
authorship; the application's reducer decides domain validity and authoring policy.
Storage, access to the document, publication, synchronization and presentation belong to
the consumer. Plaintext does not imply public distribution.

## A plaintext application database

```ts
import { createIdentity } from "@ternent/identity";
import { createDocument, defineModel, openDocument } from "@ternent/concord";

type Notes = { notes: { [id: string]: string } };
const notes = defineModel<Notes>({
  id: "notes",
  version: 1,
  initial: () => ({ notes: {} }),
  reduce(state, event, { author, version }) {
    // The application can check the verified author and historical event version here.
    const data = event.data as { id?: string; title?: string } | null;
    if (event.type !== "note.put" || typeof data?.id !== "string" || typeof data.title !== "string")
      throw new Error("Invalid note");
    return { notes: { ...state.notes, [data.id]: data.title } };
  },
});

const alice = await createIdentity();
const doc = await createDocument({ model: notes, identity: alice });
doc.stage({ type: "note.put", data: { id: "1", title: "Plaintext" } });
await doc.commit();
const reopened = await openDocument(doc.export(), { model: notes, identity: alice });
reopened.state; // { notes: { 1: "Plaintext" } }
```

No permission configuration is needed. Another identity can open the same bytes and
write plaintext when the model accepts its events. A valid signature alone does not
establish application authorization.

## Selectively encrypt records

```ts
const financial = await doc.createPermission("financial");
doc.stage({ type: "note.put", data: { id: "2", title: "Invoice" } }, { permission: financial });
await doc.commit();

const bob = await createIdentity();
await doc.grantPermission(financial, bob.publicIdentity);
const bobs = await openDocument(doc.export(), { model: notes, identity: bob });
bobs.state; // { notes: { 1: "Plaintext", 2: "Invoice" } }
bobs.permissions; // [{ id: financial, name: "financial", canDecrypt: true }]
```

The permission ID is its native age `age1pq1…` public encryption recipient. Its declaration
is immutable; names are descriptive metadata and need not be unique. Creating a permission
stores its declaration and a grant to its creator in one signed commit. The creator
recovers the private key through the same grant mechanism as every other recipient.

Concord stores each full public identity once in signed history and rebuilds its local
key lookup when opened. Creation publishes the creator; a new author publishes with
its first write. Opening a document writes nothing. A first grant automatically publishes
the supplied recipient bundle in the same commit, so the recipient need not join or author
first. Later grants may use the known identity ID:

```ts
await doc.grantPermission(financial, bob.publicIdentity.id);
```

An unknown ID fails with an error asking for the full public identity. Publications bind
the encryption key to Identity’s compact descriptor; they establish neither key possession
nor application authority. Profiles remain application-owned data. No service is required.

A grant wraps that private key to one identity with Armour. Later grants unlock historical
records. Any key holder can issue grants, without approval from a creator or another key
holder. `grants` lists public `{ entry, permission, to }` metadata; a grant's presence does
not prove its addressee recovered a working key. `canDecrypt` describes this handle only.
All declared permissions and accepted grant records remain inspectable without keys.

Keys can be copied, retained and shared outside Concord. Grants are append-only and cannot
revoke previous disclosure. To change who reads future records, create another permission
and grant its key to the intended identities. Old keys continue to decrypt old records.

Public recipients can encrypt without a private key. Concord's local `stage` convenience
requires the selected permission's key so this handle can validate and replay its own
commit. This is a local validation constraint, not a membership rule or cryptographic
writing restriction. Other permissions may remain unreadable. Models receive the verified
author regardless of which permission protects a batch.

## Encrypt the whole document externally

```ts
import { encrypt, decrypt } from "@ternent/armour";

const encryptedFile = await encrypt(doc.export(), [alice.publicIdentity]);
const restored = await openDocument(await decrypt(encryptedFile, alice), {
  model: notes,
  identity: alice,
});
```

Private storage, authenticated transport, an outer Armour envelope and selective record
encryption compose independently. Decrypting an outer envelope does not grant inner keys
or application authorization. Armour also supports a passphrase envelope.

## Document interface

| Member                                  | Meaning                                                                                      |
| --------------------------------------- | -------------------------------------------------------------------------------------------- |
| `stage(event, { permission? })`         | Validate and stage one event; omitted permission means plaintext                             |
| `commit()` / `discard()`                | Sign the staged batch / drop it                                                              |
| `state`                                 | Immutable committed state reconstructed from this reader's accepted, readable history        |
| `draft`                                 | Immutable `{ permission, events, state }` preview, or `null`; plaintext permission is `null` |
| `createPermission(name)`                | Commit a declaration and creator grant; return the native age recipient                      |
| `grantPermission(permission, identity)` | Commit a grant to a full public bundle or an identity ID in the local lookup                 |
| `permissions`                           | Detached list of immutable `{ id, name, canDecrypt }` records                                |
| `grants`                                | Detached list of immutable `{ entry, permission, to }` records                               |
| `unreadable`                            | Count of encrypted application batch records this reader has no key for                      |
| `rejected`                              | Detached list of immutable `{ commit, message }` evidence, relative to this reader           |
| `head`, `export()`                      | Current head commit ID and canonical Ledger bytes                                            |

A staged batch is plaintext or uses one permission. Every encrypted `stage` call supplies
that permission explicitly. Switching scope requires committing or discarding first.
Permission creation and grants commit immediately and require an empty draft. Application
events always use `stage` then `commit`; unfinished draft recovery belongs to the consumer.

While an asynchronous write runs, competing mutations reject, including `stage` and
`discard`. Reads keep the previous committed state and draft. Local adoption is atomic:
signing, encryption or replay failure preserves history, state, capabilities and drafts
for retry. Errors are ordinary `Error`s. A locally created permission is not adopted if
its creator grant cannot be recovered. No mutation queue is maintained.

## Store documents in Solid

The optional `@ternent/concord/adapters/solid` export provides a small byte transport.
It has no runtime imports. The document interface remains independent of storage;
the application supplies its authenticated fetch function and chooses when to synchronize.

```ts
import { createSolidAdapter } from "@ternent/concord/adapters/solid";

const storage = createSolidAdapter({ fetch: session.fetch });
const url = "https://your-pod.example/documents/notes.json";
await storage.push(url, doc.export(), { revision: null });
const snapshot = await storage.pull(url);
const reopened = await openDocument(snapshot.bytes, { model: notes, identity: alice });
await storage.push(url, reopened.export(), { revision: snapshot.revision });
```

`session.fetch` comes from the application's Solid login SDK. Login, workspace folders,
access policies, document verification, conflict resolution and automatic sync belong to
the consumer. The adapter does not parse or normalize the bytes.

- `pull(url)` returns `{ bytes, revision: string }` from one uncached GET. It requires
  a successful full response and a readable, quoted strong ETag. The server must expose
  `ETag` through CORS for browser consumers.
- `push(url, bytes, { revision })` returns `{ revision: string | null }`. Use `null` to
  create with `If-None-Match: *`, or a pulled strong revision to update with `If-Match`.
  The server must enforce these conditions. A successful write without a strong ETag
  returns `null`; pull and reconcile before updating again. A later HEAD cannot establish
  which revision belongs to the submitted bytes.
- `SolidStorageError.status` preserves failed HTTP statuses, including `401`, `403`,
  `404`, `409` and `412`. Network errors propagate without retries. A failed response
  after sending a write can leave its outcome unknown; pull before retrying. Revisions
  are opaque transport values and do not establish history integrity or freshness.

Both operations buffer a whole document in memory. Resource URLs must be absolute HTTP(S)
URLs without credentials or fragments. The adapter captures the submitted bytes before
yielding; the application retains its document and drafts when a transport operation fails.

## Partial replay and application validity

An unreadable batch is not invalid or empty. Its events do not reach the reducer. A
readable batch applies all its events atomically: a throwing reducer or invalid output
rejects the entire batch and leaves the previous state; later readable batches continue.

State can be incomplete. Readers with different keys can have different states and
rejection lists. For example, a delete may succeed for a reader who saw an encrypted row
and fail for a reader who never saw its creation. A later grant can change that outcome
when the same signed entries are replayed. Agreement requires equivalent readable histories
and equivalent deterministic models; arbitrary dependencies across hidden records have no
global consistency guarantee.

Prefer independently protected rows, self-contained upserts and deliberate handling of
unknown rows or references. A reducer should throw when it lacks facts required to validate
an event. Local staging validates against this handle's readable state, not hidden history;
applications requiring complete state can check `unreadable` before authoring. Zero unreadable
records means no encountered encrypted batch lacked a key, not that every declared
permission is available or that all signed events were accepted.

## Model and JSON contract

Model ID, positive safe-integer version, `initial` and `reduce` are captured at create/open.
Model identity must match genesis. Every event batch carries its author's configured
version, passed as reducer context. Older versions remain allowed; there is no version
ratchet. Opening refuses an unsupported readable version. Any signer can append such a
batch and make older applications refuse that copy. Ledger remains independently usable
for inspection. An encrypted version is unknown without its key.

`initial` and `reduce` must be synchronous, pure and deterministic, including their handling
of older events. Capturing functions does not freeze changing closures or sandbox application
code. Reducers receive immutable state and events and a frozen `{ author, version }` context.
`author` is the compact `PublicIdentity` from the proof: signing key, encryption-key hash
and identity ID. Staging and replay use the same descriptor; full encryption keys do not
reach the reducer.

Event data, initial state and reducer results use the same Ledger JSON semantics:
well-formed Unicode strings and object keys, safe integers excluding negative zero, null,
booleans, dense arrays and plain objects. Fractions, undefined, functions, cycles and class
instances reject. Event `type` is a well-formed string of 1–128 UTF-16 code units. Object
key order matches Ledger; Unicode normalization is not performed. Inputs are captured before
asynchronous work, new values are detached and immutable, and captured branches can be
shared safely between successive states without recopying accumulated state.

## What verification and the raw file reveal

Ledger verifies signatures, canonical bytes, linkage and history integrity before opening.
It does not establish identity claims, data truth, application authorization or freshness.
A remembered head is needed to detect rollback or withholding. Claimed times are not trusted
timestamps. Rejected signed records remain in history; deletion never erases disclosure.

An unencrypted file reveals the model ID, permission names and native public recipients,
published full public identities, grant target identity IDs, commit order and links, signer keys, claimed times, and ciphertext
sizes. Plaintext batch events and versions are visible. Protected event types, values and
versions require their key; the protecting permission remains visible. Grants encrypt native
private keys. An outer Armour envelope protects these inner records while still exposing
file size and external transport/storage metadata.

This is cryptographic record confidentiality, not server-enforced row access control.
Processing is in memory with Ledger's default 16 MiB limit. Capturing values, reducer calls,
serialization and some cryptographic work can block browser rendering despite asynchronous
methods. Consumers own workload sizing and execution placement. JavaScript key strings
cannot be reliably zeroed. Copies have one head and are never silently merged; synchronization
and conflict resolution belong to the consumer.

License: ISC.
