# Working on Concord

Concord is one file, `src/index.ts`: a document handle over a Ledger history, with private
groups and a model's reducer. Keep it that small.

## What Concord owns

- Groups, public membership, roles, key epochs and the wraps that distribute them.
- Replay: authority first, then the model's `reduce`, per group.
- The record formats of each entry. `test/vector.json` fixes a document and
  the state each identity sees. A change that breaks it is a format change.
- Not signatures or history (Ledger and Seal), not encryption (Armour and age), not the
  application's meaning (the model), and not storage or sync (the application).

## Rules that keep it sound

- Enforce only what the readers who rely on a rule can verify. A group's state uses only
  that group's events. The one cross-group rule is that no two epochs may share a
  recipient, and it reads only public records.
- Membership records are public so anyone can check authority. Only event data is
  encrypted. A wrapped key is used only if it derives the recipient a membership record
  published for its epoch; a key that merely decrypts something proves nothing.
- Wraps are read before replay, because a member added later is sent keys for epochs that
  began before they joined.
- Authoring signs through a fresh Ledger writer and adopts the result only if replaying the
  new commit accepts it, so failure leaves history and state unchanged.
- Never claim privacy the raw bytes don't give. Update the README's list if a format change
  alters what is visible.

## How the code stays small

- No command layer, capability sets, pluggable system, modes, error codes or subpaths.
  Add one only for a demonstrated need.
- Validate where data enters: `readRecord` for entries, `readEvents` for decrypted events,
  `captureEvent` for staged events. Values that passed aren't checked again.
- Let Ledger and Armour fail clearly; don't re-check what they reject.

## Checks

Run `pnpm run check` in this package under the Node version in `.node-version`. Each
replay rule has a test that fails if the rule is removed; keep it that way when adding one.
Update `README.md` and `llms.txt` with any interface change.
