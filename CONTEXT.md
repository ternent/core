# Ternent vocabulary

The words used across the libraries, their READMEs and examples. Ternent documents are
portable, signed histories whose application state is rebuilt by replaying them.

## History

**Identity**: one recoverable private root for ML-DSA-65 signing and ML-KEM-768 + X25519
hybrid encryption, created or restored by `@ternent/identity`. Its
`publicIdentity` is safe to share; the private seed leaves only through `export()`.

**Proof**: a Seal signature over a content hash, naming its signer and claimed time.

**History**: an immutable Ledger history of commits, verified when opened.
_Avoid_: database, log file

**Commit**: a signed step in a history, naming its parent and holding ordered entries.
The first commit is **genesis**; its ID is the **document ID**. The last is the **head**.

**Entry**: one stored item in a commit. In a Concord document every entry is a public
record; only protected application batches and the private keys inside grants are age
ciphertext.

**Diverged**: two copies that share a commit but each moved on from it. Ledger reports
copies as equal, ahead, behind, diverged or unrelated, and never merges them.

## Concord documents

**Document**: a portable application database: a history read through a model by one identity.
Plaintext does not imply public access; the application owns access to the document itself.

**Model**: an application's `id`, `version`, `initial()` state and `reduce` function.
Its definition is captured when opening or creating a document. The model ID is fixed in
signed genesis; authored batches carry historical application versions for the reducer.
An unsupported readable version refuses opening. There is no version ratchet.

**Event**: `{ type, data }`, a fact an application records. Events are staged into a
**draft** and signed together by `commit`.
_Avoid_: command, action

**Batch**: one commit's application events, all plaintext or encrypted to one permission.
A readable batch applies atomically for that reader; unreadable batches are skipped.

**State**: one reader's accepted, readable events reduced through its model. It is derived,
never stored, and can be partial. Agreement requires equivalent readable histories and
models; different keys can lead to different states and rejections.
_Avoid_: projection, snapshot

**Permission**: a reusable native age hybrid ML-KEM-768 + X25519 encryption capability, identified by its public
recipient. Its descriptive name need not be unique. A permission selects record encryption,
not application structure or writing authority.

**Grant**: an append-only, encrypted copy of a permission's private key addressed to an
identity. Any holder can share it; later grants unlock historical records. Grant metadata
is public and does not prove another identity recovered a working key. Disclosed secrets
cannot be revoked; a new permission changes confidentiality for future records.

**Rejected**: a signed commit that fails Concord's record contract or its readable
application batch fails the reader's model. It remains evidence and changes no accepted
state. Rejection is relative to that reader's available history and model.

**Unreadable**: an encrypted application batch record this reader holds no permission key
for. It is neither invalid nor empty; its permission, author and ciphertext size remain
visible. Its event count, types, data and model version require decryption.
