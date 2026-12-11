import { expect, test } from "vite-plus/test";
import { base64urlnopad } from "@scure/base";
import { encrypt } from "@ternent/armour";
import { createIdentity, type Identity, type PublicIdentityBundle } from "@ternent/identity";
import { createWriter, openLedger, type JsonObject } from "@ternent/ledger";
import { createDocument, openDocument } from "../src/index.js";

const model = { id: "count", version: 1, initial: () => 0, reduce: (state: number) => state + 1 };
const event = { type: "increment", data: null };
const publication = (identity: PublicIdentityBundle) => ({ op: "identity", identity });
async function publications(bytes: Uint8Array) {
  return (await openLedger(bytes)).commits
    .flatMap((commit) => commit.entries)
    .map((entry) => entry.payload as { op: string; identity: PublicIdentityBundle })
    .filter((record) => record.op === "identity")
    .map((record) => record.identity.id);
}
async function append(bytes: Uint8Array, signer: Identity, records: JsonObject[]) {
  const writer = createWriter(await openLedger(bytes), signer);
  writer.append(records.map((payload) => ({ kind: "concord", payload })));
  return (await writer.commit()).export();
}

test("grants publish a new recipient atomically and reuse the local lookup after reopening", async () => {
  const alice = await createIdentity();
  const bob = await createIdentity();
  const doc = await createDocument({ model, identity: alice });
  const permission = await doc.createPermission("shared");
  doc.stage(event, { permission });
  await doc.commit();
  const original = doc.export();
  const reader = await openDocument(original, { model, identity: bob });
  expect(reader.export()).toEqual(original);
  expect(await publications(reader.export())).toEqual([alice.publicIdentity.id]);
  const head = doc.head;
  await expect(doc.grantPermission(permission, bob.publicIdentity.id)).rejects.toThrow(
    /Unknown identity/,
  );
  expect(doc.head).toBe(head);
  await doc.grantPermission(permission, bob.publicIdentity);
  const history = await openLedger(doc.export());
  expect(
    history.commits.at(-1)!.entries.map((entry) => (entry.payload as { op: string }).op),
  ).toEqual(["identity", "grant"]);
  expect(
    history.commits.every((commit) => !Object.hasOwn(commit.proof.signer, "encryptionPublicKey")),
  ).toBe(true);
  expect(JSON.stringify(history.commits.at(-1)!.proof.signer).length).toBe(2802);
  const reopened = await openDocument(doc.export(), { model, identity: alice });
  await reopened.grantPermission(permission, bob.publicIdentity.id);
  expect((await openLedger(reopened.export())).commits.at(-1)!.entries).toHaveLength(1);
  expect(await publications(reopened.export())).toEqual([
    alice.publicIdentity.id,
    bob.publicIdentity.id,
  ]);
  expect((await openDocument(reopened.export(), { model, identity: bob })).state).toBe(1);
});

test("a new author publishes once with its first write and staging uses the compact proof author", async () => {
  const alice = await createIdentity();
  const bob = await createIdentity();
  const authors = {
    ...model,
    initial: () => "",
    reduce: (_state: string, _event: unknown, context: unknown) => JSON.stringify(context),
  };
  const initial = await createDocument({ model: authors, identity: alice });
  const doc = await openDocument(initial.export(), { model: authors, identity: bob });
  doc.stage(event);
  const staged = doc.draft!.state;
  await doc.commit();
  expect(doc.state).toBe(staged);
  expect((await openDocument(doc.export(), { model: authors, identity: bob })).state).toBe(staged);
  doc.stage(event);
  await doc.commit();
  expect(await publications(doc.export())).toEqual([
    alice.publicIdentity.id,
    bob.publicIdentity.id,
  ]);
});

test.each([false, true])(
  "a first author's publication survives rejected or unreadable events (encrypted=%s)",
  async (encrypted) => {
    const alice = await createIdentity();
    const bob = await createIdentity();
    const carol = await createIdentity();
    const rejecting = {
      ...model,
      reduce: () => {
        throw new Error("Application refusal");
      },
    };
    const doc = await createDocument({ model: rejecting, identity: alice });
    const shared = await doc.createPermission("shared");
    await doc.grantPermission(shared, carol.publicIdentity);
    const hidden = await doc.createPermission("hidden");
    const batch = { version: 1, events: [event] };
    const record: JsonObject = encrypted
      ? {
          op: "encrypted",
          permission: hidden,
          ciphertext: base64urlnopad.encode(
            await encrypt(new TextEncoder().encode(JSON.stringify(batch)), [hidden]),
          ),
        }
      : { op: "events", ...batch };
    const bytes = await append(doc.export(), bob, [publication(bob.publicIdentity), record]);
    for (const identity of [alice, carol]) {
      const reader = await openDocument(bytes, { model: rejecting, identity });
      const unreadable = encrypted && identity === carol;
      expect(reader.state).toBe(0);
      expect(reader.unreadable).toBe(unreadable ? 1 : 0);
      expect(reader.rejected).toEqual(
        unreadable ? [] : [expect.objectContaining({ message: "Application refusal" })],
      );
      await reader.grantPermission(shared, bob.publicIdentity.id);
      const history = await openLedger(reader.export());
      expect(history.commits.at(-1)!.entries).toHaveLength(1);
      expect(reader.grants.at(-1)?.to).toBe(bob.publicIdentity.id);
      const bobs = await openDocument(reader.export(), { model: rejecting, identity: bob });
      expect(bobs.permissions.find((permission) => permission.id === shared)?.canDecrypt).toBe(
        true,
      );
    }
  },
);

test("invalid publications and invalid commit shapes cannot populate or replace the lookup", async () => {
  const alice = await createIdentity();
  const bob = await createIdentity();
  const carol = await createIdentity();
  const doc = await createDocument({ model, identity: alice });
  const permission = await doc.createPermission("shared");
  const grant = { op: "grant", permission, to: bob.publicIdentity.id, ciphertext: "bad" };
  const cases = [
    [
      publication({
        ...bob.publicIdentity,
        encryptionPublicKey: carol.publicIdentity.encryptionPublicKey,
      }),
      grant,
    ],
    [publication(bob.publicIdentity), { ...grant, permission: "invalid" }],
    [publication(bob.publicIdentity), { op: "events", version: 1, events: [event] }],
    [publication(bob.publicIdentity), grant, grant],
    [publication(bob.publicIdentity), publication(bob.publicIdentity), grant],
  ];
  for (const records of cases) {
    const bytes = await append(doc.export(), alice, records);
    const opened = await openDocument(bytes, { model, identity: alice });
    expect(opened.rejected).toHaveLength(1);
    expect(opened.grants).toEqual(doc.grants);
    expect(opened.permissions).toEqual(doc.permissions);
    await expect(opened.grantPermission(permission, bob.publicIdentity.id)).rejects.toThrow(
      /Unknown identity/,
    );
    await opened.grantPermission(permission, bob.publicIdentity);
    await opened.grantPermission(permission, bob.publicIdentity.id);
    expect(
      (await openDocument(opened.export(), { model, identity: bob })).permissions[0].canDecrypt,
    ).toBe(true);
  }
  await doc.grantPermission(permission, bob.publicIdentity);
  const forged = await append(doc.export(), alice, [
    publication({
      ...bob.publicIdentity,
      encryptionPublicKey: carol.publicIdentity.encryptionPublicKey,
    }),
    grant,
  ]);
  const opened = await openDocument(forged, { model, identity: alice });
  await opened.grantPermission(permission, bob.publicIdentity.id);
  expect(opened.rejected).toHaveLength(1);
  expect(
    (await openDocument(opened.export(), { model, identity: bob })).permissions[0].canDecrypt,
  ).toBe(true);
});

test("failed signing leaves recipient publication out of the accepted history and lookup", async () => {
  const alice = await createIdentity();
  const bob = await createIdentity();
  let fail = false;
  const signer = {
    ...alice,
    sign: (bytes: Uint8Array) => {
      if (fail) throw new Error("signing failed");
      return alice.sign(bytes);
    },
  };
  const doc = await createDocument({ model, identity: signer });
  const permission = await doc.createPermission("shared");
  const original = doc.export();
  fail = true;
  await expect(doc.grantPermission(permission, bob.publicIdentity)).rejects.toThrow(
    "signing failed",
  );
  expect(doc.export()).toEqual(original);
  fail = false;
  await expect(doc.grantPermission(permission, bob.publicIdentity.id)).rejects.toThrow(
    /Unknown identity/,
  );
  await doc.grantPermission(permission, bob.publicIdentity);
  expect(await publications(doc.export())).toEqual([
    alice.publicIdentity.id,
    bob.publicIdentity.id,
  ]);
});

test("Ledger remembers a verified signer even when Concord rejects its first records", async () => {
  const alice = await createIdentity();
  const bob = await createIdentity();
  const initial = await createDocument({ model, identity: alice });
  const bytes = await append(initial.export(), bob, [{ op: "unknown" }]);
  const doc = await openDocument(bytes, { model, identity: bob });
  expect(doc.rejected).toHaveLength(1);
  doc.stage(event);
  await doc.commit();
  const stored = JSON.parse(new TextDecoder().decode(doc.export()));
  expect(typeof stored.commits[1].proof.signer).toBe("object");
  expect(stored.commits[2].proof.signer).toBe(bob.publicIdentity.id);
  const reopened = await openDocument(doc.export(), { model, identity: alice });
  expect(reopened.state).toBe(1);
  expect(reopened.rejected).toHaveLength(1);
});
