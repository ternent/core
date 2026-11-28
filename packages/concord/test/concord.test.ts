import { readFileSync } from "node:fs";
import { expect, test } from "vite-plus/test";
import { base64urlnopad } from "@scure/base";
import { decrypt, encrypt } from "@ternent/armour";
import { createIdentity, restoreIdentity, type Identity } from "@ternent/identity";
import { createWriter, openLedger } from "@ternent/ledger";
import { generateX25519Identity, identityToRecipient } from "age-encryption";
import * as api from "../src/index.js";
import {
  createDocument,
  defineModel,
  openDocument,
  type Event,
  type GroupId,
  type Json,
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
async function forge(bytes: Uint8Array, signer: Identity, payloads: Uint8Array[]) {
  const writer = createWriter(await openLedger(bytes), signer);
  writer.append(
    payloads.map((payload) => ({ kind: "concord", payload: base64urlnopad.encode(payload) })),
  );
  return (await writer.commit()).export();
}

async function sealRecord(group: string, body: Record<string, Json>, secret: string) {
  const json = JSON.stringify({ concord: 1, group, ...body });
  return encrypt(encoder.encode(json), [await identityToRecipient(secret)]);
}

// The public API never exposes key material, so forging tests read wraps directly. Wraps
// carry no labels, so tests pick a key by the order it was wrapped to the identity.
async function keysOf(bytes: Uint8Array, identity: Identity): Promise<string[]> {
  const keys: string[] = [];
  for (const commit of (await openLedger(bytes)).commits) {
    for (const entry of commit.entries) {
      try {
        const opened = await decrypt(base64urlnopad.decode(entry.payload as string), identity);
        for (const key of JSON.parse(new TextDecoder().decode(opened)).secrets) {
          if (!keys.includes(key)) keys.push(key);
        }
      } catch {
        // Not a wrap for this identity.
      }
    }
  }
  return keys;
}

async function wrapTo(secrets: string[], recipients: Identity[]) {
  const json = JSON.stringify({ concord: 1, secrets });
  return encrypt(
    encoder.encode(json),
    recipients.map((identity) => identity.publicIdentity),
  );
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
      doc.groups.map((g) => [g.default ? "default" : "team", doc.state(g.id)]),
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

  const bobs = await openDocument(doc.export(), { model: notes, identity: bob });
  expect(bobs.state(team)).toEqual({ notes: { 1: "first", 2: "second" } });
  expect(bobs.groups.map((group) => group.id)).toEqual([team]);
  expect(bobs.groups[0].members.map((member) => member.role).sort()).toEqual(["admin", "member"]);
  expect(() => bobs.state()).toThrow(/cannot read/);
  expect(bobs.unreadable).toBeGreaterThan(0);
});

test("removal rotates the key: the removed member reads nothing new and cannot write", async () => {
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

  // Bob still thinks he is a member and writes with the old epoch key.
  bobs.stage(put("3", "from bob"), { group: team });
  await bobs.commit();
  const alices = await openDocument(bobs.export(), { model: notes, identity: alice });
  expect(alices.state(team)).toEqual({ notes: { 1: "before", 2: "after" } });
  expect(alices.rejected).toEqual([expect.objectContaining({ group: team, reason: "authority" })]);
});

test("replay rejects writes by non-members, obsolete epochs and non-admins", async () => {
  const { alice, bob, carol } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  const team = await doc.createGroup();
  await doc.setMember(bob.publicIdentity, { group: team, role: "member" });
  await doc.setMember(carol.publicIdentity, { group: team, role: "member" });
  await doc.removeMember(carol.publicIdentity, { group: team });
  const bytes = doc.export();
  const [bobTeam0, bobTeam1] = await keysOf(bytes, bob);
  const [carolTeam0] = await keysOf(bytes, carol);

  const cases: [Identity, Record<string, Json>, string][] = [
    [carol, { op: "events", events: [put("x", "carol")], version: 1 }, carolTeam0],
    [bob, { op: "events", events: [put("x", "obsolete")], version: 1 }, bobTeam0],
    [bob, { op: "set", identity: carol.publicIdentity, role: "member" }, bobTeam1],
    [bob, { op: "remove", identity: alice.publicIdentity }, await generateX25519Identity()],
  ];
  for (const [index, [signer, body, secret]] of cases.entries()) {
    const forged = await forge(bytes, signer, [await sealRecord(team, body, secret)]);
    const alices = await openDocument(forged, { model: notes, identity: alice });
    expect(alices.state(team)).toEqual({ notes: {} });
    expect(alices.groups.find((group) => group.id === team)?.members).toHaveLength(2);
    // The last forgery uses a key nobody was given, so it is unreadable, not rejected.
    if (index < 3) {
      expect(alices.rejected).toEqual([
        expect.objectContaining({ group: team, reason: "authority" }),
      ]);
    } else {
      expect(alices.rejected).toEqual([]);
    }
  }
});

test("replay rejects a role change on an obsolete epoch and removing the last admin", async () => {
  const { alice, bob, carol } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  const team = await doc.createGroup();
  await doc.setMember(bob.publicIdentity, { group: team, role: "member" });
  await doc.setMember(carol.publicIdentity, { group: team, role: "member" });
  await doc.removeMember(carol.publicIdentity, { group: team });
  const bytes = doc.export();
  const [, team0] = await keysOf(bytes, alice);

  const obsolete = await forge(bytes, alice, [
    await sealRecord(team, { op: "set", identity: bob.publicIdentity, role: "admin" }, team0),
  ]);
  const afterObsolete = await openDocument(obsolete, { model: notes, identity: alice });
  expect(afterObsolete.rejected).toEqual([expect.objectContaining({ reason: "authority" })]);
  expect(
    afterObsolete.groups
      .find((g) => g.id === team)
      ?.members.map((m) => m.role)
      .sort(),
  ).toEqual(["admin", "member"]);

  const next = await generateX25519Identity();
  const lastAdmin = await forge(bytes, alice, [
    await sealRecord(team, { op: "remove", identity: alice.publicIdentity }, next),
    await wrapTo([next], [alice]),
  ]);
  const afterLastAdmin = await openDocument(lastAdmin, { model: notes, identity: alice });
  expect(afterLastAdmin.rejected).toEqual([
    expect.objectContaining({ reason: "authority", message: "A group keeps at least one admin" }),
  ]);
  expect(afterLastAdmin.groups.find((g) => g.id === team)?.members).toHaveLength(2);
});

test("replay rejects a group created for someone else, with an established key, or two records at once", async () => {
  const { alice, mallory } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  const main = doc.groups[0].id;
  const bytes = doc.export();
  const forgedGroup = `group:${base64urlnopad.encode(new Uint8Array(16).fill(7))}`;

  const [established] = await keysOf(bytes, alice);
  const cases: [string, Identity][] = [
    [await generateX25519Identity(), alice],
    [established, mallory],
  ];
  for (const [key, admin] of cases) {
    const forged = await forge(bytes, mallory, [
      await sealRecord(
        forgedGroup,
        {
          op: "create",
          model: "notes",
          members: [{ identity: admin.publicIdentity, role: "admin" }],
        },
        key,
      ),
      await wrapTo([key], [alice, mallory]),
    ]);
    for (const identity of [alice, mallory]) {
      const opened = await openDocument(forged, { model: notes, identity });
      expect(opened.groups.map((g) => g.id)).not.toContain(forgedGroup);
    }
    const alices = await openDocument(forged, { model: notes, identity: alice });
    expect(alices.rejected).toEqual([
      expect.objectContaining({ group: forgedGroup, reason: "authority" }),
    ]);
  }

  const [key] = await keysOf(bytes, alice);
  const twoRecords = await forge(bytes, alice, [
    await sealRecord(main, { op: "events", events: [put("1", "first")], version: 1 }, key),
    await sealRecord(main, { op: "events", events: [put("2", "second")], version: 1 }, key),
  ]);
  const opened = await openDocument(twoRecords, { model: notes, identity: alice });
  expect(opened.state()).toEqual({ notes: {} });
  expect(opened.rejected).toEqual([
    expect.objectContaining({
      group: main,
      reason: "authority",
      message: "A commit holds one record per group",
    }),
  ]);
});

test("replay rejects unknown groups, non-members holding the key, no-op roles and bad removals", async () => {
  const { alice, bob, carol, mallory } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  const team = await doc.createGroup();
  await doc.setMember(bob.publicIdentity, { group: team, role: "member" });
  const bytes = doc.export();
  const [, current] = await keysOf(bytes, alice);
  const unknown = `group:${base64urlnopad.encode(new Uint8Array(16).fill(9))}`;
  const unknownKey = await generateX25519Identity();

  const cases: [Identity, Uint8Array[], string][] = [
    [
      mallory,
      [
        await sealRecord(
          unknown,
          { op: "events", events: [put("x", "y")], version: 1 },
          unknownKey,
        ),
        await wrapTo([unknownKey], [alice]),
      ],
      "Unknown group",
    ],
    [
      carol,
      [await sealRecord(team, { op: "events", events: [put("x", "carol")], version: 1 }, current)],
      "The author is not a member",
    ],
    [
      alice,
      [
        await sealRecord(
          team,
          { op: "set", identity: bob.publicIdentity, role: "member" },
          current,
        ),
      ],
      "No change",
    ],
    [
      alice,
      [await sealRecord(team, { op: "remove", identity: bob.publicIdentity }, current)],
      "A removal is encrypted to a new key",
    ],
  ];
  const next = await generateX25519Identity();
  cases.push([
    alice,
    [
      await sealRecord(team, { op: "remove", identity: carol.publicIdentity }, next),
      await wrapTo([next], [alice]),
    ],
    "Not a member",
  ]);
  const malformed: Record<string, Json>[] = [
    { op: "set", identity: bob.publicIdentity, role: "owner" },
    { concord: 2, op: "events", events: [put("x", "y")], version: 1 },
    { op: "events", events: [put("x", "y")], version: 0 },
  ];
  for (const record of malformed) {
    cases.push([alice, [await sealRecord(team, record, current)], "Malformed record"]);
  }

  for (const [signer, payloads, message] of cases) {
    const opened = await openDocument(await forge(bytes, signer, payloads), {
      model: notes,
      identity: alice,
    });
    expect(opened.rejected).toEqual([expect.objectContaining({ reason: "authority", message })]);
    expect(opened.state(team)).toEqual({ notes: {} });
    expect(opened.groups.find((g) => g.id === team)?.members).toHaveLength(2);
  }
});

test("a commit whose events fail reduce is rejected whole, and later commits still apply", async () => {
  const { alice } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  const group = doc.groups[0].id;
  const [secret] = await keysOf(doc.export(), alice);
  const bad = await sealRecord(
    group,
    {
      op: "events",
      events: [put("1", "kept?"), { type: "note.remove", data: { id: "missing" } }],
      version: 1,
    },
    secret,
  );
  const withBad = await forge(doc.export(), alice, [bad]);
  const later = await openDocument(withBad, { model: notes, identity: alice });
  later.stage(put("2", "later"));
  await later.commit();
  const reopened = await openDocument(later.export(), { model: notes, identity: alice });
  expect(reopened.state()).toEqual({ notes: { 2: "later" } });
  expect(reopened.rejected).toEqual([
    expect.objectContaining({ reason: "application", message: "No note missing" }),
  ]);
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

test("a forged key wrap and an unsolicited group carry no authority", async () => {
  const { alice, bob, mallory } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  const team = await doc.createGroup();
  await doc.setMember(bob.publicIdentity, { group: team, role: "member" });
  const bytes = doc.export();

  const fake = await generateX25519Identity();
  const wrap = await wrapTo([fake], [bob]);
  const removal = await sealRecord(team, { op: "remove", identity: alice.publicIdentity }, fake);
  const forged = await forge(bytes, mallory, [removal, wrap]);
  const bobs = await openDocument(forged, { model: notes, identity: bob });
  expect(bobs.groups.find((group) => group.id === team)?.members).toHaveLength(2);
  expect(bobs.rejected).toEqual([expect.objectContaining({ reason: "authority" })]);

  const theirs = await openDocument(bytes, { model: notes, identity: mallory });
  expect(theirs.groups).toEqual([]);
  const own = await theirs.createGroup();
  await theirs.setMember(alice.publicIdentity, { group: own, role: "member" });
  const alices = await openDocument(theirs.export(), { model: notes, identity: alice });
  expect(alices.groups.map((group) => group.id)).toContain(own);
  expect(alices.groups.find((group) => group.id === team)?.members).toHaveLength(2);
  expect(alices.groups.find((group) => group.default)?.members).toHaveLength(1);
});

test("a member cannot take over a group with a fake key for an epoch others hold", async () => {
  const { alice, bob, mallory } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  const team = await doc.createGroup();
  await doc.setMember(bob.publicIdentity, { group: team, role: "member" });
  await doc.setMember(mallory.publicIdentity, { group: team, role: "member" });
  doc.stage(put("1", "from alice"), { group: team });
  await doc.commit();
  const bytes = doc.export();

  const fake = await generateX25519Identity();
  const forged = await forge(bytes, mallory, [
    await wrapTo([fake], [bob]),
    await sealRecord(
      team,
      {
        op: "create",
        model: "notes",
        members: [{ identity: mallory.publicIdentity, role: "admin" }],
      },
      fake,
    ),
  ]);
  const withEvent = await forge(forged, mallory, [
    await sealRecord(team, { op: "events", events: [put("1", "from mallory")], version: 1 }, fake),
  ]);

  const [bobs, alices] = await Promise.all(
    [bob, alice].map((identity) => openDocument(withEvent, { model: notes, identity })),
  );
  expect(bobs.state(team)).toEqual({ notes: { 1: "from alice" } });
  expect(bobs.groups.find((g) => g.id === team)?.members).toHaveLength(3);
  expect(bobs.state(team)).toEqual(alices.state(team));
  expect(bobs.rejected.map((r) => r.reason)).toEqual(["authority", "authority"]);
});

test("re-sending another group's key to a member moves no records", async () => {
  const { alice, bob, carol } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  const main = doc.groups[0].id;
  const team = await doc.createGroup();
  for (const identity of [bob, carol]) {
    await doc.setMember(identity.publicIdentity, { group: main, role: "member" });
    await doc.setMember(identity.publicIdentity, { group: team, role: "member" });
  }
  doc.stage(put("1", "private"), { group: team });
  await doc.commit();
  const bytes = doc.export();

  const [, teamKey] = await keysOf(bytes, bob);
  const relabelled = await forge(bytes, bob, [await wrapTo([teamKey], [carol])]);
  const [carols, alices] = await Promise.all(
    [carol, alice].map((identity) => openDocument(relabelled, { model: notes, identity })),
  );
  expect(carols.groups.map((g) => g.id).sort()).toEqual([main, team].sort());
  expect(carols.state(team)).toEqual({ notes: { 1: "private" } });
  expect(carols.state(team)).toEqual(alices.state(team));
  expect(carols.rejected).toEqual([]);
});

test("a fake key planted for the next epoch does not displace the real one", async () => {
  const { alice, bob, carol, mallory } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  const team = await doc.createGroup();
  for (const identity of [bob, carol, mallory]) {
    await doc.setMember(identity.publicIdentity, { group: team, role: "member" });
  }
  const fake = await generateX25519Identity();
  const planted = await forge(doc.export(), mallory, [await wrapTo([fake], [bob])]);
  const later = await openDocument(planted, { model: notes, identity: alice });
  await later.removeMember(carol.publicIdentity, { group: team });
  later.stage(put("1", "after removal"), { group: team });
  await later.commit();
  const withFakeEvent = await forge(later.export(), mallory, [
    await sealRecord(team, { op: "events", events: [put("2", "fake epoch")], version: 1 }, fake),
  ]);

  const [bobs, alices] = await Promise.all(
    [bob, alice].map((identity) => openDocument(withFakeEvent, { model: notes, identity })),
  );
  expect(bobs.state(team)).toEqual({ notes: { 1: "after removal" } });
  expect(bobs.state(team)).toEqual(alices.state(team));
  expect(bobs.groups.find((g) => g.id === team)?.members).toHaveLength(3);
  expect(bobs.rejected).toEqual([expect.objectContaining({ reason: "authority" })]);
});

test("re-sending a group's current key to a member after a removal changes nothing", async () => {
  const { alice, bob, carol, mallory } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  const team = await doc.createGroup();
  for (const identity of [bob, carol, mallory]) {
    await doc.setMember(identity.publicIdentity, { group: team, role: "member" });
  }
  await doc.removeMember(carol.publicIdentity, { group: team });
  const current = (await keysOf(doc.export(), mallory)).at(-1)!;
  const resent = await openDocument(
    await forge(doc.export(), mallory, [await wrapTo([current], [bob])]),
    {
      model: notes,
      identity: alice,
    },
  );
  resent.stage(put("1", "after removal"), { group: team });
  await resent.commit();

  const [bobs, alices] = await Promise.all(
    [bob, alice].map((identity) => openDocument(resent.export(), { model: notes, identity })),
  );
  expect(bobs.state(team)).toEqual({ notes: { 1: "after removal" } });
  expect(bobs.state(team)).toEqual(alices.state(team));
  expect(bobs.groups.find((g) => g.id === team)?.members).toHaveLength(3);
  expect(bobs.rejected).toEqual([]);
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

test("the raw bytes show no group ID, model, event type, role or data", async () => {
  const { alice, bob } = await people();
  const doc = await createDocument({ model: notes, identity: alice });
  const team = await doc.createGroup();
  await doc.setMember(bob.publicIdentity, { group: team, role: "member" });
  doc.stage(put("note-id", "secret title"), { group: team });
  await doc.commit();
  const text = new TextDecoder().decode(doc.export());
  for (const hidden of [
    team,
    doc.groups[0].id as GroupId,
    '"notes"',
    "note.put",
    "admin",
    '"member"',
    "secret title",
  ]) {
    expect(text).not.toContain(hidden);
  }
});
