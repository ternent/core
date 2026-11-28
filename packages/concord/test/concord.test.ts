import { readFileSync } from "node:fs";
import { expect, test } from "vite-plus/test";
import { base64urlnopad } from "@scure/base";
import { decrypt, encrypt } from "@ternent/armour";
import { createIdentity, restoreIdentity, type Identity } from "@ternent/identity";
import { createWriter, openLedger, type JsonObject } from "@ternent/ledger";
import { generateX25519Identity, identityToRecipient } from "age-encryption";
import * as api from "../src/index.js";
import {
  createDocument,
  defineModel,
  openDocument,
  type Event,
  type GroupId,
} from "../src/index.js";

type Notes = { notes: { [id: string]: string } };

const notes = defineModel<Notes>({
  id: "notes",
  version: 1,
  initial: () => ({ notes: {} }),
  reduce(state, event) {
    const data = event.data as { id: string; title?: string };
    if (event.type === "note.put") return { notes: { ...state.notes, [data.id]: data.title! } };
    if (event.type === "note.remove") {
      if (!(data.id in state.notes)) throw new Error(`No note ${data.id}`);
      const { [data.id]: _removed, ...rest } = state.notes;
      return { notes: rest };
    }
    throw new Error(`Unknown event ${event.type}`);
  },
  squash(events) {
    const last = new Map(events.map((event) => [(event.data as { id: string }).id, event]));
    return [...last.values()];
  },
});

const put = (id: string, title: string): Event => ({ type: "note.put", data: { id, title } });
const encoder = new TextEncoder();

async function people() {
  const [alice, bob, carol, mallory] = await Promise.all(
    Array.from({ length: 4 }, () => createIdentity()),
  );
  return { alice, bob, carol, mallory };
}

// Builds a commit the public API would refuse, to test that replay rejects it.
async function forge(bytes: Uint8Array, signer: Identity, payloads: JsonObject[]) {
  const writer = createWriter(await openLedger(bytes), signer);
  writer.append(payloads.map((payload) => ({ kind: "concord", payload })));
  return (await writer.commit()).export();
}

// The public API never exposes key material, so forging tests read the wraps sent to an
// identity directly.
async function keysOf(bytes: Uint8Array, identity: Identity, group: string) {
  const keys: { [epoch: string]: string } = {};
  for (const commit of (await openLedger(bytes)).commits) {
    for (const { payload } of commit.entries) {
      const wrap = payload as { op?: string; group?: string; to?: string; ciphertext?: string };
      if (wrap.op !== "wrap" || wrap.group !== group || wrap.to !== identity.publicIdentity.id) {
        continue;
      }
      const opened = await decrypt(base64urlnopad.decode(wrap.ciphertext!), identity);
      Object.assign(keys, JSON.parse(new TextDecoder().decode(opened)).epochs);
    }
  }
  return keys;
}

async function eventsEntry(group: string, epoch: number, list: Event[], recipients: string[]) {
  const plaintext = encoder.encode(JSON.stringify({ events: list, version: 1 }));
  const ciphertext = base64urlnopad.encode(await encrypt(plaintext, recipients));
  return { op: "events", group, epoch, ciphertext };
}

async function wrapEntry(group: string, epochs: { [epoch: string]: string }, to: Identity) {
  const ciphertext = await encrypt(encoder.encode(JSON.stringify({ epochs })), [to.publicIdentity]);
  return {
    op: "wrap",
    group,
    to: to.publicIdentity.id,
    ciphertext: base64urlnopad.encode(ciphertext),
  };
}

test("the public interface is createDocument, defineModel and openDocument", () => {
  expect(Object.keys(api).sort()).toEqual(["createDocument", "defineModel", "openDocument"]);
  expect(defineModel(notes)).toBe(notes);
});

test("the saved vector opens with the expected state for each identity", async () => {
  const vector = JSON.parse(readFileSync(new URL("vector.json", import.meta.url), "utf8"));
  const bytes = encoder.encode(vector.document);
  for (const [name, backup] of Object.entries(vector.identities as Record<string, string>)) {
    const doc = await openDocument(bytes, {
      model: notes,
      identity: await restoreIdentity(backup),
    });
    const groups = Object.fromEntries(
      doc.groups.map((g) => {
        try {
          return [g.default ? "default" : "team", doc.state(g.id)];
        } catch {
          return [g.default ? "default" : "team", null];
        }
      }),
    );
    expect({ groups, unreadable: doc.unreadable, rejected: doc.rejected.length }).toEqual(
      vector.expected[name],
    );
    expect(doc.export()).toEqual(bytes);
  }
});

test("stage, commit, export and reopen give the same state", async () => {
  const { alice } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  expect(doc.state()).toEqual({ notes: {} });
  doc.stage(put("1", "Hello"));
  expect(doc.draft?.state).toEqual({ notes: { 1: "Hello" } });
  expect(doc.state()).toEqual({ notes: {} });
  await doc.commit();
  expect(doc.draft).toBeNull();
  const reopened = await openDocument(doc.export(), { model: notes, identity: alice });
  expect(reopened.state()).toEqual({ notes: { 1: "Hello" } });
  expect(reopened.head).toBe(doc.head);
  expect(reopened.rejected).toEqual([]);
  expect(reopened.unreadable).toBe(0);
  const ledger = await openLedger(doc.export());
  expect(ledger.commits.flatMap((commit) => commit.entries.map((entry) => entry.kind))).toEqual(
    Array(3).fill("concord"),
  );
});

test("a new member reads the group's whole history, and nothing outside it", async () => {
  const { alice, bob } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  const team = await doc.createGroup();
  doc.stage(put("1", "first"), { group: team });
  await doc.commit();
  doc.stage(put("2", "second"), { group: team });
  await doc.commit();
  await doc.setMember(bob.publicIdentity, { group: team, role: "member" });

  doc.stage(put("3", "default only"));
  await doc.commit();
  const bobs = await openDocument(doc.export(), { model: notes, identity: bob });
  expect(bobs.state(team)).toEqual({ notes: { 1: "first", 2: "second" } });
  const bobsTeam = bobs.groups.find((group) => group.id === team);
  expect(bobsTeam?.members.map((member) => member.role).sort()).toEqual(["admin", "member"]);
  expect(() => bobs.state()).toThrow(/cannot read/);
  expect(bobs.unreadable).toBeGreaterThan(0);
});

test("removal rotates the key: the removed member reads nothing new and sees the removal", async () => {
  const { alice, bob } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  const team = await doc.createGroup();
  await doc.setMember(bob.publicIdentity, { group: team, role: "member" });
  doc.stage(put("1", "before"), { group: team });
  await doc.commit();
  await doc.removeMember(bob.publicIdentity, { group: team });
  doc.stage(put("2", "after"), { group: team });
  await doc.commit();

  const bobs = await openDocument(doc.export(), { model: notes, identity: bob });
  expect(bobs.state(team)).toEqual({ notes: { 1: "before" } });
  expect(doc.groups.find((group) => group.id === team)?.members).toHaveLength(1);

  // Membership is public, so Bob's own copy shows his removal and refuses his writes.
  expect(bobs.groups.find((group) => group.id === team)?.members).toHaveLength(1);
  expect(() => bobs.stage(put("3", "from bob"), { group: team })).toThrow(/Only members/);
});

test("a group keeps at least one admin, and admins can promote and demote", async () => {
  const { alice, bob } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  const group = doc.groups[0].id;
  await expect(doc.removeMember(alice.publicIdentity, { group })).rejects.toThrow(
    /at least one admin/,
  );
  await expect(doc.setMember(alice.publicIdentity, { group, role: "member" })).rejects.toThrow(
    /at least one admin/,
  );
  await doc.setMember(bob.publicIdentity, { group, role: "admin" });
  await doc.setMember(alice.publicIdentity, { group, role: "member" });
  const bobs = await openDocument(doc.export(), { model: notes, identity: bob });
  expect(bobs.groups[0].members.find((m) => m.identity.id === alice.publicIdentity.id)?.role).toBe(
    "member",
  );
  await expect(doc.setMember(bob.publicIdentity, { group, role: "member" })).rejects.toThrow(
    /admin/,
  );
});

test("two members agree on a group's state whatever other groups they belong to", async () => {
  const { alice, bob, carol } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  const team = await doc.createGroup();
  const leads = await doc.createGroup();
  await doc.setMember(bob.publicIdentity, { group: team, role: "member" });
  await doc.setMember(carol.publicIdentity, { group: team, role: "member" });
  await doc.setMember(bob.publicIdentity, { group: leads, role: "member" });
  doc.stage(put("1", "team"), { group: team });
  await doc.commit();
  doc.stage(put("2", "leads"), { group: leads });
  await doc.commit();
  const [bobs, carols] = await Promise.all(
    [bob, carol].map((identity) => openDocument(doc.export(), { model: notes, identity })),
  );
  expect(bobs.state(team)).toEqual(carols.state(team));
  expect(bobs.rejected).toEqual(carols.rejected);
  expect(() => carols.state(leads)).toThrow(/cannot read/);
});

// Alice admins a team with Bob and Mallory; Carol was added and then removed (epoch 1).
async function team() {
  const cast = await people();
  const doc = await createDocument({ model: notes, identity: cast.alice });
  const group = await doc.createGroup();
  for (const identity of [cast.bob, cast.carol, cast.mallory]) {
    await doc.setMember(identity.publicIdentity, { group, role: "member" });
  }
  await doc.removeMember(cast.carol.publicIdentity, { group });
  const bytes = doc.export();
  const keys = await keysOf(bytes, cast.alice, group);
  const recipients = [await identityToRecipient(keys["0"]), await identityToRecipient(keys["1"])];
  return { ...cast, doc, group, bytes, recipients };
}

test("replay rejects every membership and events record its authority rules forbid", async () => {
  const { alice, bob, carol, mallory, doc, group, bytes, recipients } = await team();
  const outsider = await createIdentity();
  const fake = await identityToRecipient(await generateX25519Identity());
  const fresh = await identityToRecipient(await generateX25519Identity());
  const other = `group:${base64urlnopad.encode(new Uint8Array(16).fill(5))}`;
  const main = doc.groups.find((g) => g.default)!.id;
  const note = [put("x", "forged")];
  const version0 = {
    op: "events",
    group,
    epoch: 1,
    ciphertext: base64urlnopad.encode(
      await encrypt(encoder.encode(JSON.stringify({ events: note, version: 0 })), [recipients[1]]),
    ),
  };

  const cases: [Identity, JsonObject[], string][] = [
    [carol, [await eventsEntry(group, 1, note, [recipients[1]])], "The author is not a member"],
    [outsider, [await eventsEntry(group, 1, note, [recipients[1]])], "The author is not a member"],
    [
      bob,
      [await eventsEntry(group, 0, note, [recipients[0]])],
      "Not encrypted to the group's current epoch",
    ],
    [
      bob,
      [await eventsEntry(group, 1, note, [fake])],
      "The events can't be read with the epoch's key",
    ],
    [bob, [version0], "The events can't be read with the epoch's key"],
    [
      bob,
      [{ op: "set", group, identity: carol.publicIdentity, role: "member" }],
      "Only an admin can change membership",
    ],
    [
      bob,
      [{ op: "remove", group, identity: mallory.publicIdentity, recipient: fresh }],
      "Only an admin can change membership",
    ],
    [alice, [{ op: "set", group, identity: bob.publicIdentity, role: "member" }], "No change"],
    [
      alice,
      [{ op: "set", group, identity: alice.publicIdentity, role: "member" }],
      "A group keeps at least one admin",
    ],
    [
      alice,
      [{ op: "remove", group, identity: alice.publicIdentity, recipient: fresh }],
      "A group keeps at least one admin",
    ],
    [
      alice,
      [{ op: "remove", group, identity: carol.publicIdentity, recipient: fresh }],
      "Not a member",
    ],
    [mallory, [{ op: "create", group, model: "notes", recipient: fresh }], "The group exists"],
    [alice, [await eventsEntry(other, 0, note, [recipients[1]])], "Unknown group"],
    [
      alice,
      [
        { op: "set", group, identity: carol.publicIdentity, role: "member" },
        await eventsEntry(group, 1, note, [recipients[1]]),
      ],
      "A commit holds one record",
    ],
    [
      alice,
      [
        await eventsEntry(group, 1, note, [recipients[1]]),
        await eventsEntry(main, 0, note, [recipients[1]]),
      ],
      "A commit's entries share one group",
    ],
    [
      alice,
      [{ hello: 1 }, await eventsEntry(group, 1, note, [recipients[1]])],
      "A commit's entries share one group",
    ],
    [
      alice,
      [{ op: "remove", group, identity: mallory.publicIdentity, recipient: recipients[0] }],
      "The key is already in use",
    ],
    [
      alice,
      [{ op: "set", group, identity: bob.publicIdentity, role: "owner" }],
      "Malformed record",
    ],
    [
      alice,
      [{ op: "remove", group, identity: bob.publicIdentity, recipient: "age1nope" }],
      "Malformed record",
    ],
    [alice, [{ op: "events", group, epoch: "one", ciphertext: "x" }], "Malformed record"],
  ];
  for (const [signer, payloads, message] of cases) {
    const opened = await openDocument(await forge(bytes, signer, payloads), {
      model: notes,
      identity: alice,
    });
    expect(opened.rejected).toEqual([expect.objectContaining({ reason: "authority", message })]);
    expect(opened.state(group)).toEqual({ notes: {} });
    expect(opened.groups.find((g) => g.id === group)?.members).toHaveLength(3);
  }
});

test("a commit whose events fail reduce is rejected whole, and later commits still apply", async () => {
  const { alice, group, bytes, recipients } = await team();
  const bad = await eventsEntry(
    group,
    1,
    [put("1", "kept?"), { type: "note.remove", data: { id: "missing" } }],
    [recipients[1]],
  );
  const later = await openDocument(await forge(bytes, alice, [bad]), {
    model: notes,
    identity: alice,
  });
  later.stage(put("2", "later"), { group });
  await later.commit();
  const reopened = await openDocument(later.export(), { model: notes, identity: alice });
  expect(reopened.state(group)).toEqual({ notes: { 2: "later" } });
  expect(reopened.rejected).toEqual([
    expect.objectContaining({ reason: "application", message: "No note missing" }),
  ]);
});

test("forged, mislabelled and multi-recipient keys give every member the same result", async () => {
  const { alice, bob, mallory, doc, group, bytes, recipients } = await team();
  const fake = await generateX25519Identity();
  const main = doc.groups.find((g) => g.default)!.id;
  const malloryKeys = await keysOf(bytes, mallory, group);
  const forged = await forge(bytes, mallory, [
    await wrapEntry(group, { 1: fake }, bob),
    await wrapEntry(group, { 0: fake }, bob),
  ]);
  const mislabelled = await forge(forged, mallory, [
    await wrapEntry(main, { 0: malloryKeys["1"] }, bob),
  ]);
  const both = await forge(mislabelled, mallory, [
    await eventsEntry(
      group,
      1,
      [put("1", "to two recipients")],
      [recipients[1], await identityToRecipient(fake)],
    ),
  ]);
  const unreadable = await forge(both, mallory, [
    await eventsEntry(
      group,
      1,
      [put("2", "to the fake key only")],
      [await identityToRecipient(fake)],
    ),
  ]);

  const [alices, bobs] = await Promise.all(
    [alice, bob].map((identity) => openDocument(unreadable, { model: notes, identity })),
  );
  expect(alices.state(group)).toEqual({ notes: { 1: "to two recipients" } });
  expect(bobs.state(group)).toEqual(alices.state(group));
  expect(bobs.rejected).toEqual(alices.rejected);
  expect(bobs.rejected).toEqual([
    expect.objectContaining({
      reason: "authority",
      message: "The events can't be read with the epoch's key",
    }),
  ]);
  expect(() => bobs.state(main)).toThrow(/cannot read/);
});

test("a wrap holding something that isn't a key neither breaks opening nor blocks removal", async () => {
  const { alice, bob, mallory, group, bytes } = await team();
  const own: GroupId = `group:${base64urlnopad.encode(new Uint8Array(16).fill(3))}`;
  const ownRecipient = await identityToRecipient(await generateX25519Identity());
  const withGarbage = await forge(bytes, mallory, [
    { op: "create", group: own, model: "notes", recipient: ownRecipient },
    await wrapEntry(own, { 0: "garbage" }, bob),
  ]);
  const nextEpoch = await forge(withGarbage, mallory, [
    await wrapEntry(group, { 2: "garbage" }, bob),
    await wrapEntry(group, { 2: `AGE-SECRET-KEY-1${"Q".repeat(58)}` }, alice),
  ]);
  const alices = await openDocument(nextEpoch, { model: notes, identity: alice });
  await alices.removeMember(bob.publicIdentity, { group });
  alices.stage(put("1", "after removal"), { group });
  await alices.commit();

  const [bobs, mallorys] = await Promise.all(
    [bob, mallory].map((identity) => openDocument(alices.export(), { model: notes, identity })),
  );
  expect(bobs.groups.find((g) => g.id === group)?.members).toHaveLength(2);
  expect(() => bobs.state(own)).toThrow(/cannot read/);
  expect(mallorys.state(group)).toEqual({ notes: { 1: "after removal" } });
});

test("a group created with another group's key is rejected, so a relabelled wrap opens nothing", async () => {
  const { bob, mallory, group, bytes, recipients } = await team();
  const bobsWrap = (await openLedger(bytes)).commits
    .flatMap((commit) => commit.entries.map((entry) => entry.payload as JsonObject))
    .find(
      (payload) =>
        payload.op === "wrap" && payload.group === group && payload.to === bob.publicIdentity.id,
    )!;
  const copycat = `group:${base64urlnopad.encode(new Uint8Array(16).fill(4))}`;
  const forged = await forge(bytes, mallory, [
    { op: "create", group: copycat, model: "notes", recipient: recipients[0] },
    { ...bobsWrap, group: copycat },
  ]);
  const bobs = await openDocument(forged, { model: notes, identity: bob });
  expect(bobs.groups.map((g) => g.id)).not.toContain(copycat);
  expect(bobs.rejected).toEqual([
    expect.objectContaining({
      group: copycat,
      reason: "authority",
      message: "The key is already in use",
    }),
  ]);
});

test("a wrap is read only by the member it is addressed to", async () => {
  const { carol, mallory, group, bytes } = await team();
  const keys = await keysOf(bytes, mallory, group);
  const plaintext = encoder.encode(JSON.stringify({ epochs: { 1: keys["1"] } }));
  const ciphertext = await encrypt(plaintext, [mallory.publicIdentity, carol.publicIdentity]);
  const routed = await forge(bytes, mallory, [
    {
      op: "wrap",
      group,
      to: mallory.publicIdentity.id,
      ciphertext: base64urlnopad.encode(ciphertext),
    },
  ]);
  const writes = await openDocument(routed, { model: notes, identity: mallory });
  writes.stage(put("1", "after carol left"), { group });
  await writes.commit();
  const carols = await openDocument(writes.export(), { model: notes, identity: carol });
  expect(carols.state(group)).toEqual({ notes: {} });
  expect(carols.unreadable).toBe(1);
});

test("anyone can create a group and add others, which grants nothing elsewhere", async () => {
  const { alice, mallory, group, bytes } = await team();
  const theirs = await openDocument(bytes, { model: notes, identity: mallory });
  const own = await theirs.createGroup();
  await theirs.setMember(alice.publicIdentity, { group: own, role: "member" });
  const alices = await openDocument(theirs.export(), { model: notes, identity: alice });
  expect(alices.groups.map((g) => g.id)).toContain(own);
  expect(alices.groups.find((g) => g.id === group)?.members).toHaveLength(3);
  expect(alices.groups.find((g) => g.default)?.members).toHaveLength(1);
});

test("each group pins its model, and a newer version refuses only that group", async () => {
  const { alice } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  const team = await doc.createGroup();
  const newer = defineModel({ ...notes, version: 2 });
  const v2 = await openDocument(doc.export(), { model: newer, identity: alice });
  v2.stage(put("1", "v2"), { group: team });
  await v2.commit();

  const v1 = await openDocument(v2.export(), { model: notes, identity: alice });
  expect(() => v1.state(team)).toThrow(/needs model version 2/);
  expect(v1.state()).toEqual({ notes: {} });
  const other = defineModel({ ...notes, id: "tasks" });
  const tasks = await openDocument(doc.export(), { model: other, identity: alice });
  expect(() => tasks.state()).toThrow(/uses model notes/);
});

test("events in an unsupported group count as unreadable only for readers without the key", async () => {
  const { alice, bob } = await people();
  const tasks = defineModel<Notes>({
    ...notes,
    id: "tasks",
    reduce: (state, event) => ({ notes: { ...state.notes, [event.type]: "task" } }),
    squash: undefined,
  });
  const theirs = await createDocument({ model: tasks, identity: bob });
  for (const type of ["task.add", "task.done"]) {
    theirs.stage({ type, data: null });
    await theirs.commit();
  }
  const outsider = await openDocument(theirs.export(), { model: notes, identity: alice });
  expect(outsider.unreadable).toBe(2);
  const creator = await openDocument(theirs.export(), { model: notes, identity: bob });
  expect(() => creator.state()).toThrow(/uses model tasks/);
  expect(creator.unreadable).toBe(0);
  expect(creator.rejected).toEqual([]);

  const doc = await createDocument({ model: notes, identity: alice });
  const team = await doc.createGroup();
  const newer = await openDocument(doc.export(), {
    model: defineModel<Notes>({ ...notes, version: 2 }),
    identity: alice,
  });
  newer.stage(put("1", "v2"), { group: team });
  await newer.commit();
  newer.stage(put("2", "v2 again"), { group: team });
  await newer.commit();
  const holder = await openDocument(newer.export(), { model: notes, identity: alice });
  expect(() => holder.state(team)).toThrow(/needs model version 2/);
  expect(holder.unreadable).toBe(0);
  expect(holder.rejected).toEqual([]);
});

test("reduce receives frozen state, so a mutating reducer cannot change accepted state", async () => {
  const { alice } = await people();
  const mutating = defineModel<Notes>({
    ...notes,
    reduce(state, event) {
      state.notes[(event.data as { id: string }).id] = "mutated";
      return state;
    },
  });
  const doc = await createDocument({ model: mutating, identity: alice });
  expect(() => doc.stage(put("1", "x"))).toThrow(TypeError);
  expect(doc.state()).toEqual({ notes: {} });
  expect(doc.draft).toBeNull();
});

test("squash shortens a draft, and a squash that changes the result fails the commit", async () => {
  const { alice } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  for (const title of ["H", "He", "Hello"]) doc.stage(put("1", title));
  await doc.commit();
  expect(doc.state()).toEqual({ notes: { 1: "Hello" } });

  const dropping = defineModel<Notes>({ ...notes, squash: (events) => events.slice(0, 1) });
  const broken = await openDocument(doc.export(), { model: dropping, identity: alice });
  broken.stage(put("2", "a"));
  broken.stage(put("3", "b"));
  await expect(broken.commit()).rejects.toThrow(/squash changed/);
  expect(broken.draft?.events).toHaveLength(2);
  expect(broken.state()).toEqual({ notes: { 1: "Hello" } });
});

test("a draft holds one group, and group operations wait for it", async () => {
  const { alice, bob } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  const team = await doc.createGroup();
  doc.stage(put("1", "default"));
  expect(() => doc.stage(put("2", "team"), { group: team })).toThrow(/one group/);
  await expect(doc.createGroup()).rejects.toThrow(/draft/);
  await expect(doc.setMember(bob.publicIdentity, { group: team, role: "member" })).rejects.toThrow(
    /draft/,
  );
  doc.discard();
  expect(doc.draft).toBeNull();
  await expect(doc.commit()).rejects.toThrow(/Nothing is staged/);
});

test("rebase reapplies only this identity's unpublished work and returns what no longer applies", async () => {
  const { alice, bob } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  const group = doc.groups[0].id;
  await doc.setMember(bob.publicIdentity, { group, role: "member" });
  doc.stage(put("1", "shared"));
  await doc.commit();
  const published = doc.head;
  const shared = doc.export();

  const bobs = await openDocument(shared, { model: notes, identity: bob });
  bobs.stage(put("2", "bob"));
  await bobs.commit();
  bobs.stage({ type: "note.remove", data: { id: "1" } });
  await bobs.commit();

  doc.stage({ type: "note.remove", data: { id: "1" } });
  await doc.commit();
  const remote = doc.export();

  const returned = await bobs.rebase(remote, { published });
  expect(bobs.state()).toEqual({ notes: { 2: "bob" } });
  expect(returned).toEqual([
    expect.objectContaining({
      group,
      message: "No note 1",
      events: [{ type: "note.remove", data: { id: "1" } }],
    }),
  ]);
  const alices = await openDocument(bobs.export(), { model: notes, identity: alice });
  expect(alices.state()).toEqual({ notes: { 2: "bob" } });
  expect((await openLedger(bobs.export())).compare(await openLedger(remote))).toBe("ahead");

  // Rebasing again against the same remote reapplies nothing twice.
  expect(await bobs.rebase(remote, { published })).toEqual([]);
  expect(bobs.state()).toEqual({ notes: { 2: "bob" } });
});

test("rebase refuses other people's unpublished work, a draft and an unknown head", async () => {
  const { alice, bob } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  const group = doc.groups[0].id;
  await doc.setMember(bob.publicIdentity, { group, role: "member" });
  const published = doc.head;
  const remote = doc.export();
  doc.stage(put("1", "alice"));
  await doc.commit();

  const bobs = await openDocument(doc.export(), { model: notes, identity: bob });
  await expect(bobs.rebase(remote, { published })).rejects.toThrow(/another identity/);
  bobs.stage(put("2", "bob"));
  await expect(bobs.rebase(remote, { published })).rejects.toThrow(/draft/);
  bobs.discard();
  await expect(bobs.rebase(remote, { published: `commit:${"0".repeat(64)}` })).rejects.toThrow(
    /not in this history/,
  );
  const membership = await openDocument(remote, { model: notes, identity: alice });
  await membership.setMember(bob.publicIdentity, { group, role: "admin" });
  const unrelated = await createDocument({ model: notes, identity: alice });
  await expect(membership.rebase(unrelated.export(), { published })).rejects.toThrow(
    /not in the remote/,
  );
  await expect(membership.rebase(remote, { published })).rejects.toThrow(/membership/);
});

test("tampered bytes do not open", async () => {
  const { alice } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  const bytes = doc.export();
  const tampered = bytes.slice();
  tampered[tampered.length - 40] ^= 1;
  await expect(openDocument(tampered, { model: notes, identity: alice })).rejects.toThrow();
});

test("the raw bytes show membership but not event types or data", async () => {
  const { alice, bob } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  const team = await doc.createGroup();
  await doc.setMember(bob.publicIdentity, { group: team, role: "member" });
  doc.stage(put("note-id", "secret title"), { group: team });
  await doc.commit();
  const text = new TextDecoder().decode(doc.export());
  for (const visible of [team, '"notes"', '"member"', bob.publicIdentity.publicKey]) {
    expect(text).toContain(visible);
  }
  for (const hidden of ["note.put", "note-id", "secret title"]) expect(text).not.toContain(hidden);
});
