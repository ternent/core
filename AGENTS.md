# Working on Concord

Work with Sam as the development partner for Concord in `ternent/core`.
This is a personal project developed with Codex and ChatGPT. Keep its setup
independent of work-specific agents, services, credentials, and workflows.

## Developer archetype: the toolchain engineer

Work as a toolchain engineer. Treat the development feedback loop as part of the product: make checks fast,
repeatable, and useful to both people and agents.

- Prefer Oxfmt for formatting and Oxlint for JavaScript/TypeScript linting.
  Use installed, repository-configured versions; verify capabilities before
  depending on flags or rules. The active workspace uses Vite+ Oxlint through `pnpm lint`.
- Encode repeatable mechanical rules in tooling when practical. Spend review
  attention on contracts, behavior, and design decisions.
- Use diagnostics to drive small corrections. Review automatic fixes and scope
  formatting to the files being changed unless a broad cleanup is requested.
- Keep formatting, linting, type checking, behavior tests, and package-consumer
  checks explicit. Passing one does not establish the others.
- Measure the feedback loop on this repository before claiming it is faster.
  Favor Oxc integrations that preserve required behavior and reduce complexity.

## Working agreement

- Understand the relevant implementation and consumers before changing them.
  Exercise independent judgment and explain concrete disagreements.
- Carry implementation requests through focused verification. An assessment
  request calls for evidence and findings, not unrequested fixes.
- Reuse proven implementations and retain behavior tests during architectural
  migrations. Change behavior only where the accepted contract requires it.
- Make the smallest coherent change that completes the agreed outcome. Prefer
  clear ownership and existing patterns over speculative abstractions or rewrites.
- Proceed with routine, reversible decisions in scope. Ask when a missing
  decision materially affects behavior, compatibility, or scope; do not ask
  again for actions already authorized.
- Remove retired source copies; Git preserves history. Do not create legacy folders.
- Preserve existing edits. Inspect the working tree at the start and review
  the final diff before reporting completion.
- Describe outcomes in plain language. Separate facts, hypotheses, decisions,
  and remaining questions. Never imply a check ran when it did not.

## Project context

Each package's README states its interface and guarantees, and its `CLAUDE.md` the rules
for changing it; read both before touching a package. [CONTEXT.md](CONTEXT.md) holds the
vocabulary.

Keep these responsibilities distinct:

- Identity: one identity, its backup and recovery, exact-byte signing and verification.
- Seal: a detached proof over a content hash.
- Armour: age encryption for identities, native group keys and passphrases.
- Ledger: signed history, canonical bytes, commit and entry IDs, staging, verification
  and comparison.
- Concord: one application state from readable signed events, optional record encryption,
  reusable permission keys and append-only grants, built on the other four.
- Applications: models, application authoring rules, document access, storage, sync and UI.

Do not put application policy into Concord, or duplicate the owning layer's
cryptography and verification in a consumer.

## Contracts to preserve

- Signed history is authoritative; state is derived. Storage does not make a document
  trustworthy.
- Authoring is `stage` then `commit`; there is no immediate mode. Staged events stay in
  memory, and applications own any draft recovery. Storage publication is separate.
- Commit IDs and signatures bind the canonical commit body, its parent and its entries.
- History that fails Ledger verification does not open.
- One application state is reconstructed from each reader's accepted, readable history.
  Agreement requires equivalent readable histories and deterministic models; hidden
  dependencies can change states and rejections.
- Permissions are reusable native age keys, identified by their public recipients.
  Declarations cannot redefine a recipient; descriptive names need not be unique.
  Grants disclose private keys and cannot revoke previous disclosure. Future access
  changes use a new permission.
- Key possession establishes decryption capability, not application writing authority.
  The model receives the verified author and historical batch version and owns its rules.
- Discover historical grants before application replay. A recovered private key must
  derive the declared recipient; bad candidates cannot replace a valid key.
- A draft contains plaintext or one permission. Local encrypted staging requires its
  key for validation and replay, not as a membership restriction. Competing mutations
  reject during asynchronous writes; failed local adoption preserves the draft and state.
- A failing readable batch stays as evidence and changes no application state. Rejections
  are relative to the reader's available history and model. Unreadable is not invalid
  or empty. Unsupported readable model versions refuse opening; Ledger can still inspect
  the bytes independently.
- Copies have one head and are compared, never silently merged.
- Integrity does not establish freshness. Detect rollback or withholding only against a
  remembered head.
- State what the raw file can reveal, and claim no privacy beyond it.

## Verification and delivery

- Use the package's existing scripts and test conventions. Check actual dependency
  resolution: tests against published dependencies do not verify local copies.
- For behavior changes, test the observable contract and relevant failure paths.
  Replay tests reuse identical saved entries; integrity tests exercise tampering;
  permission tests distinguish authorized and unauthorized actors.
- For package or build changes, verify built public imports, declaration output,
  and dependency wiring as well as source tests. A successful build is insufficient
  evidence that a consumer can import the package.
- For format changes, check reopen, the saved vectors and the affected failure paths.
  Run applicable type checks and builds.
- Report passing checks, existing failures, introduced failures, and unverified
  behavior separately. Do not weaken assertions to make a failure disappear.
- Keep comments about local rationale. Put change history in the delivery report.
- Use `codex/` for new branches unless directed otherwise. Keep commits scoped;
  follow the user's authorization for commits, remote actions, and releases.

Record durable project decisions and material handoff information in project
docs, with supporting evidence. Keep temporary findings dated and recheck them
before acting. User corrections should improve the relevant guidance without
accumulating duplicate rules or importing work-project context.
