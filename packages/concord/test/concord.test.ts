import { readFileSync } from "node:fs";
import { expect, test, vi } from "vite-plus/test";
import { base64urlnopad } from "@scure/base";
import { createKey, recipientFor, decrypt, encrypt } from "@ternent/armour";
import {
  createIdentity,
  validatePublicIdentity,
  restoreIdentity,
  type Identity,
  type PublicIdentityBundle,
} from "@ternent/identity";
import { createLedger, createWriter, openLedger, type JsonObject } from "@ternent/ledger";
import * as api from "../src/index.js";
import {
  createDocument,
  defineModel,
  openDocument,
  type Document,
  type Event,
  type Json,
  type Model,
  type PermissionId,
} from "../src/index.js";

type Notes = { notes: { [id: string]: string } };
const notes = defineModel<Notes>({
  id: "notes",
  version: 1,
  initial: () => ({ notes: {} }),
  reduce(state, event) {
    const data = event.data as { id: string; title?: string };
    if (event.type === "note.put" && typeof data?.id === "string" && typeof data.title === "string")
      return { notes: { ...state.notes, [data.id]: data.title } };
    if (event.type === "note.remove" && typeof data?.id === "string") {
      if (!(data.id in state.notes)) throw new Error(`No note ${data.id}`);
      const { [data.id]: _removed, ...rest } = state.notes;
      return { notes: rest };
    }
    throw new Error(`Unknown event ${event.type}`);
  },
});
const put = (id: string, title: string): Event => ({ type: "note.put", data: { id, title } });
const bytes = (text: string) => new TextEncoder().encode(text);
async function people() {
  const [alice, bob, carol, dave] = await Promise.all(
    Array.from({ length: 4 }, () => createIdentity()),
  );
  return { alice, bob, carol, dave };
}
async function forge(
  document: Uint8Array,
  signer: Identity,
  payloads: JsonObject[],
  kind = "concord",
) {
  const history = await openLedger(document);
  const writer = createWriter(history, signer);
  if (
    !history.commits.some((commit) =>
      commit.entries.some(
        (entry) =>
          (entry.payload as { op?: string; identity?: { id: string } }).op === "identity" &&
          (entry.payload as { identity: { id: string } }).identity.id === signer.publicIdentity.id,
      ),
    )
  )
    payloads = [{ op: "identity", identity: signer.publicIdentity }, ...payloads];
  writer.append(payloads.map((payload) => ({ kind, payload })));
  return (await writer.commit()).export();
}
async function wrapped(permission: PermissionId, secret: string, to: PublicIdentityBundle) {
  return {
    op: "grant",
    permission,
    to: to.id,
    ciphertext: base64urlnopad.encode(await encrypt(bytes(secret), [to])),
  };
}
async function encrypted(permission: PermissionId, events: Event[], version = 1) {
  return {
    op: "encrypted",
    permission,
    ciphertext: base64urlnopad.encode(
      await encrypt(bytes(JSON.stringify({ version, events })), [permission]),
    ),
  };
}
async function secretOf(document: Uint8Array, identity: Identity, permission: PermissionId) {
  for (const commit of (await openLedger(document)).commits) {
    for (const entry of commit.entries) {
      const record = entry.payload as {
        op: string;
        permission: string;
        to: string;
        ciphertext: string;
      };
      if (
        record.op === "grant" &&
        record.permission === permission &&
        record.to === identity.publicIdentity.id
      )
        return new TextDecoder().decode(
          await decrypt(base64urlnopad.decode(record.ciphertext), identity),
        );
    }
  }
  throw new Error("No grant");
}
async function agrees<S extends Json>(doc: Document<S>, model: Model<S>, identity: Identity) {
  const reopened = await openDocument(doc.export(), { model, identity });
  expect(reopened.state).toEqual(doc.state);
  expect(reopened.head).toBe(doc.head);
  expect(reopened.permissions).toEqual(doc.permissions);
  expect(reopened.grants).toEqual(doc.grants);
  expect(reopened.rejected).toEqual(doc.rejected);
  expect(reopened.unreadable).toBe(doc.unreadable);
  expect(reopened.export()).toEqual(doc.export());
}

test("the public exports are createDocument, defineModel and openDocument", () => {
  expect(Object.keys(api).sort()).toEqual(["createDocument", "defineModel", "openDocument"]);
  expect(defineModel(notes)).toBe(notes);
});

test("the saved format vector verifies and reconstructs each reader's single state", async () => {
  const vector = JSON.parse(readFileSync(new URL("vector.json", import.meta.url), "utf8"));
  for (const [name, backup] of Object.entries(vector.identities as { [name: string]: string })) {
    const identity = await restoreIdentity(backup);
    const doc = await openDocument(bytes(vector.document), { model: notes, identity });
    expect({
      state: doc.state,
      unreadable: doc.unreadable,
      rejected: doc.rejected,
      permissions: doc.permissions,
    }).toEqual(vector.expected[name]);
    expect(doc.export()).toEqual(bytes(vector.document));
    expect(doc.head).toBe(vector.head);
    expect(doc.grants).toEqual(vector.grants);
    expect((await openLedger(doc.export())).head).toBe(doc.head);
  }
});

test("plaintext needs no permissions and any identity can author when the model accepts", async () => {
  const { alice, bob } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  expect(doc.permissions).toEqual([]);
  expect(doc.grants).toEqual([]);
  expect(doc.state).toEqual({ notes: {} });
  doc.stage(put("1", "Alice"));
  expect(doc.draft?.state).toEqual({ notes: { 1: "Alice" } });
  expect(doc.state).toEqual({ notes: {} });
  await doc.commit();
  const bobs = await openDocument(doc.export(), { model: notes, identity: bob });
  bobs.stage(put("2", "Bob"));
  await bobs.commit();
  expect(bobs.state).toEqual({ notes: { 1: "Alice", 2: "Bob" } });
  const ledger = await openLedger(bobs.export());
  expect(ledger.commits.at(-1)?.proof.signer).toEqual(validatePublicIdentity(bob.publicIdentity));
  expect(ledger.commits[0].entries[0].payload).toEqual({
    op: "document",
    format: 3,
    model: "notes",
  });
  await agrees(bobs, notes, bob);
});

test("the model, rather than a grant, determines application authoring authority", async () => {
  const { alice, bob } = await people();
  const model: Model<Notes> = {
    ...notes,
    reduce(state, event, context) {
      if (context.author.id !== alice.publicIdentity.id)
        throw new Error("Application writer required");
      return notes.reduce(state, event, context);
    },
  };
  const doc = await createDocument({ model, identity: alice });
  const permission = await doc.createPermission("financial");
  await doc.grantPermission(permission, bob.publicIdentity);
  const bobs = await openDocument(doc.export(), { model, identity: bob });
  expect(bobs.permissions[0].canDecrypt).toBe(true);
  expect(() => bobs.stage(put("x", "denied"), { permission })).toThrow(
    "Application writer required",
  );
  const forged = await forge(bobs.export(), bob, [
    { op: "events", version: 1, events: [put("x", "denied")] },
  ]);
  const opened = await openDocument(forged, { model, identity: alice });
  expect(opened.state).toEqual({ notes: {} });
  expect(opened.rejected).toEqual([
    expect.objectContaining({ message: "Application writer required" }),
  ]);
  await agrees(opened, model, alice);
});

test("multiple permissions protect records in one application state and do not need unique names", async () => {
  const { alice, bob, carol } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  doc.stage(put("public", "plain"));
  await doc.commit();
  const financial = await doc.createPermission("records");
  const personal = await doc.createPermission("records");
  expect(personal).not.toBe(financial);
  doc.stage(put("financial", "invoice"), { permission: financial });
  await doc.commit();
  doc.stage(put("personal", "private"), { permission: personal });
  await doc.commit();
  await doc.grantPermission(financial, bob.publicIdentity);
  const bobs = await openDocument(doc.export(), { model: notes, identity: bob });
  expect(doc.state).toEqual({
    notes: { public: "plain", financial: "invoice", personal: "private" },
  });
  expect(bobs.state).toEqual({ notes: { public: "plain", financial: "invoice" } });
  expect(bobs.unreadable).toBe(1);
  expect(bobs.permissions).toEqual([
    { id: financial, name: "records", canDecrypt: true },
    { id: personal, name: "records", canDecrypt: false },
  ]);
  expect(() => bobs.stage(put("x", "blind"), { permission: personal })).toThrow(/permission's key/);
  bobs.stage(put("bob", "allowed despite partial history"));
  await bobs.commit();
  await bobs.grantPermission(financial, carol.publicIdentity);
  const carols = await openDocument(bobs.export(), { model: notes, identity: carol });
  expect(carols.state).toEqual(bobs.state);
  expect(carols.unreadable).toBe(1);
  expect(carols.permissions).toEqual(bobs.permissions);
  expect(carols.grants).toEqual(bobs.grants);
  await agrees(bobs, notes, bob);
});

test("historical grants change reader-relative batch rejection without rewriting any earlier entries", async () => {
  const { alice, bob } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  const permission = await doc.createPermission("financial");
  doc.stage(put("hidden", "old row"), { permission });
  await doc.commit();
  doc.stage({ type: "note.remove", data: { id: "hidden" } });
  await doc.commit();
  const prior = await openLedger(doc.export());
  const partial = await openDocument(doc.export(), { model: notes, identity: bob });
  expect(partial.state).toEqual({ notes: {} });
  expect(partial.unreadable).toBe(1);
  expect(partial.rejected).toEqual([expect.objectContaining({ message: "No note hidden" })]);
  expect(doc.rejected).toEqual([]);
  await doc.grantPermission(permission, bob.publicIdentity);
  const whole = await openDocument(doc.export(), { model: notes, identity: bob });
  expect(whole.state).toEqual(doc.state);
  expect(whole.unreadable).toBe(0);
  expect(whole.rejected).toEqual([]);
  expect((await openLedger(doc.export())).commits.slice(0, prior.commits.length)).toEqual(
    prior.commits,
  );
  await agrees(doc, notes, alice);
});

test("future confidentiality uses a new permission while old grants remain effective", async () => {
  const { alice, bob, carol } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  const old = await doc.createPermission("financial");
  await doc.grantPermission(old, bob.publicIdentity);
  doc.stage(put("row", "historical"), { permission: old });
  await doc.commit();
  const next = await doc.createPermission("financial");
  await doc.grantPermission(next, carol.publicIdentity);
  doc.stage(put("row", "future"), { permission: next });
  await doc.commit();
  const bobs = await openDocument(doc.export(), { model: notes, identity: bob });
  const carols = await openDocument(doc.export(), { model: notes, identity: carol });
  expect(bobs.state).toEqual({ notes: { row: "historical" } });
  expect(carols.state).toEqual({ notes: { row: "future" } });
  expect(bobs.unreadable).toBe(1);
  expect(carols.unreadable).toBe(1);
  expect(bobs.grants).toHaveLength(4);
  const last = (await openLedger(doc.export())).commits.at(-1)!.entries[0].payload as {
    ciphertext: string;
  };
  await expect(
    decrypt(base64urlnopad.decode(last.ciphertext), await secretOf(doc.export(), bob, old)),
  ).rejects.toThrow();
  await agrees(doc, notes, alice);
});

test("bad, unrelated, mislabelled and duplicate grants do not poison a later working key", async () => {
  const { alice, bob, carol } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  const permission = await doc.createPermission("financial");
  const other = await doc.createPermission("personal");
  doc.stage(put("protected", "secret"), { permission });
  await doc.commit();
  const secret = await secretOf(doc.export(), alice, permission);
  const unrelated = await createKey();
  let document = doc.export();
  const records = [
    { op: "grant", permission, to: bob.publicIdentity.id, ciphertext: "not age" },
    await wrapped(permission, unrelated, bob.publicIdentity),
    await wrapped(other, secret, bob.publicIdentity),
    await wrapped(permission, secret, carol.publicIdentity),
    { op: "grant", permission, to: bob.publicIdentity.id, ciphertext: "", extra: true },
    await wrapped(permission, secret, bob.publicIdentity),
    await wrapped(permission, secret, bob.publicIdentity),
    await wrapped(permission, unrelated, bob.publicIdentity),
  ];
  for (const [index, record] of records.entries()) {
    const publication = index === 0 ? bob : index === 3 ? carol : undefined;
    document = await forge(document, alice, [
      ...(publication ? [{ op: "identity", identity: publication.publicIdentity }] : []),
      record,
    ]);
  }
  const opened = await openDocument(document, { model: notes, identity: bob });
  expect(opened.state).toEqual({ notes: { protected: "secret" } });
  expect(opened.unreadable).toBe(0);
  expect(opened.permissions.map((p) => p.canDecrypt)).toEqual([true, false]);
  expect(opened.rejected).toEqual([
    expect.objectContaining({ message: "Malformed Concord record" }),
  ]);
  expect(opened.grants).toHaveLength(9);
  await opened.grantPermission(permission, carol.publicIdentity);
  await agrees(opened, notes, bob);
});

test("a grant addressed elsewhere is visible without implying that this reader holds its key", async () => {
  const { alice, bob, carol } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  const permission = await doc.createPermission("financial");
  const secret = await secretOf(doc.export(), alice, permission);
  const record = await wrapped(permission, secret, bob.publicIdentity);
  record.to = carol.publicIdentity.id;
  const opened = await openDocument(
    await forge(doc.export(), alice, [{ op: "identity", identity: carol.publicIdentity }, record]),
    {
      model: notes,
      identity: bob,
    },
  );
  expect(opened.grants.at(-1)?.to).toBe(carol.publicIdentity.id);
  expect(opened.permissions[0].canDecrypt).toBe(false);
});

test("permission declarations cannot rename or redefine an already declared recipient", async () => {
  const { alice } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  const permission = await doc.createPermission("first");
  const secret = await secretOf(doc.export(), alice, permission);
  const document = await forge(doc.export(), alice, [
    { op: "permission", name: "redefined", recipient: permission },
    await wrapped(permission, secret, alice.publicIdentity),
  ]);
  const opened = await openDocument(document, { model: notes, identity: alice });
  expect(opened.permissions).toEqual([{ id: permission, name: "first", canDecrypt: true }]);
  expect(opened.rejected).toEqual([
    expect.objectContaining({ message: "Permission already declared" }),
  ]);
  expect(opened.grants).toHaveLength(1);
});

test("application commits have one visibility scope and reject a failing readable batch atomically", async () => {
  const { alice } = await people();
  for (const protectedBatch of [false, true]) {
    const doc = await createDocument({ model: notes, identity: alice });
    const permission = await doc.createPermission("financial");
    const events = [put("lost", "not adopted"), { type: "note.remove", data: { id: "missing" } }];
    const record = protectedBatch
      ? await encrypted(permission, events)
      : { op: "events", version: 1, events };
    const opened = await openDocument(await forge(doc.export(), alice, [record]), {
      model: notes,
      identity: alice,
    });
    expect(opened.state).toEqual({ notes: {} });
    expect(opened.rejected).toEqual([expect.objectContaining({ message: "No note missing" })]);
    opened.stage(put("later", "accepted"));
    await opened.commit();
    expect(opened.state).toEqual({ notes: { later: "accepted" } });
    await agrees(opened, notes, alice);
  }
  const doc = await createDocument({ model: notes, identity: alice });
  const permission = await doc.createPermission("financial");
  const mixed = await forge(doc.export(), alice, [
    { op: "events", version: 1, events: [put("public", "not adopted")] },
    await encrypted(permission, [put("private", "not adopted")]),
  ]);
  const opened = await openDocument(mixed, { model: notes, identity: alice });
  expect(opened.state).toEqual({ notes: {} });
  expect(opened.rejected).toHaveLength(1);
});

test("drafts require one scope, explicit encryption, and no pending events during key operations", async () => {
  const { alice, bob } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  const permission = await doc.createPermission("financial");
  const other = await doc.createPermission("personal");
  doc.stage(put("1", "encrypted"), { permission });
  expect(() => doc.stage(put("2", "plain"))).toThrow(/one permission/);
  expect(() => doc.stage(put("2", "other"), { permission: other })).toThrow(/one permission/);
  await expect(doc.createPermission("later")).rejects.toThrow(/draft/);
  await expect(doc.grantPermission(permission, bob.publicIdentity)).rejects.toThrow(/draft/);
  await doc.commit();
  doc.stage(put("2", "plain"));
  expect(doc.draft?.permission).toBeNull();
  doc.discard();
  expect(doc.draft).toBeNull();
  await expect(doc.commit()).rejects.toThrow(/Nothing is staged/);
});

test("model ID is fixed, event versions are historical context, and no signer controls upgrades", async () => {
  const { alice, bob } = await people();
  const versioned = defineModel<Json>({
    id: "versions",
    version: 1,
    initial: () => [],
    reduce(state, _event, context) {
      return [...(state as Json[]), { version: context.version, author: context.author.id }];
    },
  });
  const doc = await createDocument({ model: versioned, identity: alice });
  doc.stage({ type: "v1", data: null });
  await doc.commit();
  const upgraded = await openDocument(doc.export(), {
    model: { ...versioned, version: 2 },
    identity: bob,
  });
  upgraded.stage({ type: "v2", data: null });
  await upgraded.commit();
  expect(upgraded.state).toEqual([
    { version: 1, author: alice.publicIdentity.id },
    { version: 2, author: bob.publicIdentity.id },
  ]);
  await expect(
    openDocument(upgraded.export(), { model: versioned, identity: alice }),
  ).rejects.toThrow(/needs model version 2/);
  const oldBatch = await forge(upgraded.export(), alice, [
    { op: "events", version: 1, events: [{ type: "v1-again", data: null }] },
  ]);
  const opened = await openDocument(oldBatch, {
    model: { ...versioned, version: 2 },
    identity: alice,
  });
  expect((opened.state as Json[]).at(-1)).toEqual({ version: 1, author: alice.publicIdentity.id });
  await expect(
    openDocument(doc.export(), { model: { ...versioned, id: "unrelated" }, identity: alice }),
  ).rejects.toThrow(/uses model versions/);
});

test("unreadable encrypted versions make no compatibility claim, while a historical grant exposes unsupported versions", async () => {
  const { alice, bob } = await people();
  const doc = await createDocument({ model: { ...notes, version: 2 }, identity: alice });
  const permission = await doc.createPermission("financial");
  doc.stage(put("2", "new version"), { permission });
  await doc.commit();
  const older = await openDocument(doc.export(), { model: notes, identity: bob });
  expect(older.state).toEqual({ notes: {} });
  expect(older.unreadable).toBe(1);
  await doc.grantPermission(permission, bob.publicIdentity);
  await expect(openDocument(doc.export(), { model: notes, identity: bob })).rejects.toThrow(
    /needs model version 2/,
  );
  expect((await openLedger(doc.export())).head).toBe(doc.head);
});

test("closed records reject extra fields, unknown permissions and unrelated entry kinds without changing accepted state", async () => {
  const { alice } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  const permission = (await recipientFor(await createKey())) as PermissionId;
  const records: JsonObject[][] = [
    [{ op: "events", version: 1, events: [], extra: true }],
    [{ op: "events", version: 0, events: [put("x", "bad")] }],
    [{ op: "events", version: 1, events: [] }],
    [{ op: "events", version: 1, events: [{ ...put("x", "bad"), extra: 1 }] }],
    [{ op: "encrypted", permission, ciphertext: "bad" }],
    [{ op: "grant", permission, to: alice.publicIdentity.id, ciphertext: "bad" }],
    [{ op: "permission", name: "alone", recipient: permission }],
    [{ op: "document", format: 1, model: "notes" }],
    [{ op: "unknown" }],
  ];
  for (const payload of records) {
    const opened = await openDocument(await forge(doc.export(), alice, payload), {
      model: notes,
      identity: alice,
    });
    expect(opened.state).toEqual(doc.state);
    expect(opened.permissions).toEqual([]);
    expect(opened.rejected).toHaveLength(1);
  }
  const opened = await openDocument(
    await forge(
      doc.export(),
      alice,
      [{ op: "events", version: 1, events: [put("x", "other kind")] }],
      "another.application",
    ),
    { model: notes, identity: alice },
  );
  expect(opened.rejected[0].message).toMatch(/only Concord entries/);
});

test("malformed encrypted records reject when a key is held and count as unreadable without it", async () => {
  const { alice, bob } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  const permission = await doc.createPermission("financial");
  const bodies = [
    bytes('{"version":1,"events":[]}'),
    bytes('{"version":1,"events":[{"type":"note.put","data":{"id":"1","title":0.5}}]}'),
    new Uint8Array([255]),
  ];
  for (const body of bodies) {
    const ciphertext = base64urlnopad.encode(await encrypt(body, [permission]));
    const document = await forge(doc.export(), alice, [
      { op: "encrypted", permission, ciphertext },
    ]);
    const holder = await openDocument(document, { model: notes, identity: alice });
    const outsider = await openDocument(document, { model: notes, identity: bob });
    expect(holder.rejected).toHaveLength(1);
    expect(holder.unreadable).toBe(0);
    expect(outsider.rejected).toEqual([]);
    expect(outsider.unreadable).toBe(1);
  }
});

test("Ledger verifies the document and Armour independently decrypts grants and protected event batches", async () => {
  const { alice, bob } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  const permission = await doc.createPermission("financial");
  doc.stage(put("secret", "content"), { permission });
  await doc.commit();
  const secret = await secretOf(doc.export(), alice, permission);
  expect(await recipientFor(secret)).toBe(permission);
  const record = (await openLedger(doc.export())).commits.at(-1)!.entries[0].payload as {
    ciphertext: string;
  };
  expect(
    new TextDecoder().decode(base64urlnopad.decode(record.ciphertext)).includes("mlkem768x25519"),
  ).toBe(true);
  for (const commit of (await openLedger(doc.export())).commits) {
    for (const entry of commit.entries) {
      const grant = entry.payload as { op: string; ciphertext?: string };
      if (grant.op === "grant")
        expect(
          new TextDecoder()
            .decode(base64urlnopad.decode(grant.ciphertext!))
            .includes("mlkem768x25519"),
        ).toBe(true);
    }
  }
  expect(
    JSON.parse(
      new TextDecoder().decode(await decrypt(base64urlnopad.decode(record.ciphertext), secret)),
    ),
  ).toEqual({ version: 1, events: [put("secret", "content")] });
  const envelope = await encrypt(doc.export(), [alice.publicIdentity, bob.publicIdentity]);
  const unlocked = await openDocument(await decrypt(envelope, alice), {
    model: notes,
    identity: alice,
  });
  expect(unlocked.state).toEqual(doc.state);
  expect(unlocked.head).toBe(doc.head);
  const outsider = await openDocument(await decrypt(envelope, bob), {
    model: notes,
    identity: bob,
  });
  expect(outsider.unreadable).toBe(1);
});

test("classical permission declarations cannot enter the hybrid document", async () => {
  const { alice } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  const recipient = "age1mp0q0mpzkzkcs9fhct6y6e3drg2re7psc4av5sc9mpw84y8kkchq6r9kjp";
  const document = await forge(doc.export(), alice, [
    { op: "permission", name: "classical", recipient },
    { op: "grant", permission: recipient, to: alice.publicIdentity.id, ciphertext: "" },
  ]);
  const opened = await openDocument(document, { model: notes, identity: alice });
  expect(opened.permissions).toEqual([]);
  expect(opened.grants).toEqual([]);
  expect(opened.rejected).toEqual([
    expect.objectContaining({ message: "Malformed Concord record" }),
  ]);
});

test("the raw document reveals permission names, recipients and grant targets but not protected values", async () => {
  const { alice, bob } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  const permission = await doc.createPermission("financial");
  await doc.grantPermission(permission, bob.publicIdentity);
  doc.stage(put("public-id", "public-title"));
  await doc.commit();
  doc.stage(put("hidden-id", "hidden-title"), { permission });
  await doc.commit();
  const raw = new TextDecoder().decode(doc.export());
  for (const visible of [
    "financial",
    permission,
    bob.publicIdentity.id,
    alice.publicIdentity.publicKey,
    "public-id",
    "public-title",
  ])
    expect(raw).toContain(visible);
  for (const hidden of ["hidden-id", "hidden-title", "AGE-SECRET-KEY-"])
    expect(raw).not.toContain(hidden);
});

test("tampering, an unrelated Ledger and obsolete declarations do not open", async () => {
  const { alice } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  const tampered = doc.export();
  tampered[tampered.length - 40] ^= 1;
  await expect(openDocument(tampered, { model: notes, identity: alice })).rejects.toThrow();
  const declarations: (JsonObject | null)[] = [
    null,
    { op: "create", group: "old", model: "notes", version: 1 },
    { op: "document", format: 1, model: "notes" },
    { op: "document", format: 1, model: "notes", extra: true },
  ];
  for (const payload of declarations) {
    const history = await createLedger({ signer: alice, entries: [{ kind: "concord", payload }] });
    await expect(openDocument(history.export(), { model: notes, identity: alice })).rejects.toThrow(
      /format 3/,
    );
  }
});

test.each([false, true])(
  "every pending write isolates all mutations while keeping reads available (encrypted=%s)",
  async (isEncrypted) => {
    const { alice, bob, carol } = await people();
    for (const operation of ["commit", "createPermission", "grantPermission"] as const) {
      let hold: Promise<void> | undefined;
      const identity: Identity = {
        ...alice,
        sign: async (data) => {
          await hold;
          return alice.sign(data);
        },
      };
      const doc = await createDocument({ model: notes, identity });
      const permission = await doc.createPermission("financial");
      if (operation === "commit") doc.stage(put("1", "saved"), isEncrypted ? { permission } : {});
      const before = {
        head: doc.head,
        bytes: doc.export(),
        state: doc.state,
        draft: doc.draft,
        permissions: doc.permissions,
        grants: doc.grants,
      };
      let release!: () => void;
      hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      const pending =
        operation === "commit"
          ? doc.commit()
          : operation === "createPermission"
            ? doc.createPermission("other")
            : doc.grantPermission(permission, bob.publicIdentity);
      try {
        expect(() => doc.stage(put("x", "blocked"))).toThrow(/write is in progress/);
        expect(() => doc.discard()).toThrow(/write is in progress/);
        await expect(doc.commit()).rejects.toThrow(/write is in progress/);
        await expect(doc.createPermission("blocked")).rejects.toThrow(/write is in progress/);
        await expect(doc.grantPermission(permission, carol.publicIdentity)).rejects.toThrow(
          /write is in progress/,
        );
        expect(doc.head).toBe(before.head);
        expect(doc.export()).toEqual(before.bytes);
        expect(doc.state).toBe(before.state);
        expect(doc.draft).toBe(before.draft);
        expect(doc.permissions).toEqual(before.permissions);
        expect(doc.grants).toEqual(before.grants);
      } finally {
        release();
        await pending;
      }
      await agrees(doc, notes, alice);
      expect(doc.head).not.toBe(before.head);
      doc.stage(put("after", "unlocked"));
      await doc.commit();
      expect(doc.state.notes.after).toBe("unlocked");
    }
  },
);

test.each([false, true])(
  "failed signing keeps state and the exact draft for retry, including key operations (encrypted=%s)",
  async (isEncrypted) => {
    const { alice, bob } = await people();
    let fail = false;
    const identity: Identity = {
      ...alice,
      sign(data) {
        if (fail) throw new Error("Signing unavailable");
        return alice.sign(data);
      },
    };
    const doc = await createDocument({ model: notes, identity });
    const permission = await doc.createPermission("financial");
    doc.stage(put("1", "retry"), isEncrypted ? { permission } : {});
    const before = { bytes: doc.export(), state: doc.state, draft: doc.draft };
    fail = true;
    await expect(doc.commit()).rejects.toThrow("Signing unavailable");
    expect(doc.export()).toEqual(before.bytes);
    expect(doc.state).toBe(before.state);
    expect(doc.draft).toBe(before.draft);
    fail = false;
    await doc.commit();
    const committed = doc.export();
    fail = true;
    await expect(doc.createPermission("failed")).rejects.toThrow("Signing unavailable");
    await expect(doc.grantPermission(permission, bob.publicIdentity)).rejects.toThrow(
      "Signing unavailable",
    );
    expect(doc.export()).toEqual(committed);
    expect(doc.permissions).toHaveLength(1);
    expect(doc.grants).toHaveLength(1);
    fail = false;
    await doc.grantPermission(permission, bob.publicIdentity);
    await agrees(doc, notes, alice);
  },
);

test("failed encryption preserves the draft and releases the write guard", async () => {
  const { alice } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  const permission = await doc.createPermission("financial");
  doc.stage(put("1", "retry"), { permission });
  const before = { bytes: doc.export(), draft: doc.draft };
  const random = vi.spyOn(globalThis.crypto, "getRandomValues").mockImplementationOnce(() => {
    throw new Error("Encryption randomness unavailable");
  });
  try {
    await expect(doc.commit()).rejects.toThrow("Encryption randomness unavailable");
  } finally {
    random.mockRestore();
  }
  expect(doc.export()).toEqual(before.bytes);
  expect(doc.draft).toBe(before.draft);
  await doc.commit();
  await agrees(doc, notes, alice);
});

test("a failed local replay never adopts the candidate history and permits retry", async () => {
  const { alice } = await people();
  let unavailable = false;
  const model: Model<Notes> = {
    ...notes,
    reduce(state, event, context) {
      if (unavailable) throw new Error("Reducer unavailable");
      return notes.reduce(state, event, context);
    },
  };
  const doc = await createDocument({ model, identity: alice });
  doc.stage(put("1", "retry"));
  const before = { bytes: doc.export(), draft: doc.draft, state: doc.state };
  unavailable = true;
  await expect(doc.commit()).rejects.toThrow(/not accepted/);
  expect(doc.export()).toEqual(before.bytes);
  expect(doc.draft).toBe(before.draft);
  expect(doc.state).toBe(before.state);
  unavailable = false;
  await doc.commit();
  await agrees(doc, model, alice);
});

test("permission creation adopts nothing when its creator grant cannot be recovered", async () => {
  const { alice } = await people();
  let unlocked = false;
  const identity: Identity = {
    ...alice,
    withEncryptionSecret: (use) => {
      if (!unlocked) throw new Error("Decryption unavailable");
      return alice.withEncryptionSecret(use);
    },
  };
  const doc = await createDocument({ model: notes, identity });
  const before = doc.export();
  await expect(doc.createPermission("records")).rejects.toThrow(/creator grant/);
  expect(doc.export()).toEqual(before);
  expect(doc.permissions).toEqual([]);
  expect(doc.grants).toEqual([]);
  unlocked = true;
  const permission = await doc.createPermission("records");
  expect(doc.permissions).toEqual([{ id: permission, name: "records", canDecrypt: true }]);
  await agrees(doc, notes, alice);
});

test.each([false, true])(
  "invalid reducer output rejects a readable batch atomically and later batches still apply (encrypted=%s)",
  async (isEncrypted) => {
    const { alice } = await people();
    const model: Model<Notes> = {
      ...notes,
      reduce(state, event, context) {
        if (event.type === "invalid.result") return { notes: undefined } as unknown as Notes;
        return notes.reduce(state, event, context);
      },
    };
    const doc = await createDocument({ model, identity: alice });
    const permission = await doc.createPermission("records");
    const events = [put("lost", "not adopted"), { type: "invalid.result", data: null }];
    const record = isEncrypted
      ? await encrypted(permission, events)
      : { op: "events", version: 1, events };
    const opened = await openDocument(await forge(doc.export(), alice, [record]), {
      model,
      identity: alice,
    });
    expect(opened.state).toEqual({ notes: {} });
    expect(opened.rejected).toHaveLength(1);
    opened.stage(put("kept", "later"));
    await opened.commit();
    expect(opened.state).toEqual({ notes: { kept: "later" } });
    await agrees(opened, model, alice);
  },
);
