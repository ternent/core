import { expect, test } from "vite-plus/test";
import { createIdentity, validatePublicIdentity, type Identity } from "@ternent/identity";
import { createWriter, openLedger } from "@ternent/ledger";
import {
  createDocument,
  defineModel,
  openDocument,
  type Json,
  type Event,
  type Model,
} from "../src/index.js";

const values = defineModel<Json>({
  id: "values",
  version: 1,
  initial: () => null,
  reduce: (_state, event) => event.data,
});
const put = (data: Json): Event => ({ type: "put", data });
async function database<S extends Json>(model: Model<S>, identity: Identity, encrypted: boolean) {
  const doc = await createDocument({ model, identity });
  const options = encrypted ? { permission: await doc.createPermission("records") } : {};
  return { doc, options };
}
function attempt(change: () => void) {
  try {
    change();
  } catch {
    /* Immutable values may reject mutation. */
  }
}

const invalidValues: unknown[] = [
  Symbol("invalid"),
  Promise.resolve(null),
  { toJSON: () => 1 },
  0.5,
  -0,
  Number.MAX_SAFE_INTEGER + 1,
  NaN,
  Infinity,
  "\ud800",
  { "\udfff": true },
  undefined,
  1n,
  () => 1,
  new Date(),
  new Uint8Array(1),
  new Map(),
  { value: undefined },
  [undefined],
  Object.create(null),
  Object.freeze({ nested: { bad: undefined } }),
];
const cyclic: { self?: unknown } = {};
cyclic.self = cyclic;
invalidValues.push(cyclic);
const sparse: Json[] = [];
sparse.length = 1;
invalidValues.push(sparse);

test.each([false, true])(
  "invalid event and state values reject consistently (encrypted=%s)",
  async (encrypted) => {
    const alice = await createIdentity();
    const { doc, options } = await database(values, alice, encrypted);
    doc.stage(put("kept"), options);
    const draft = doc.draft;
    const head = doc.head;
    for (const value of invalidValues) {
      expect(() => doc.stage(put(value as Json), options)).toThrow();
      expect(doc.draft).toBe(draft);
      expect(doc.head).toBe(head);
      await expect(
        createDocument({ model: { ...values, initial: () => value as Json }, identity: alice }),
      ).rejects.toThrow();
      const bad = await createDocument({
        model: { ...values, reduce: () => value as Json },
        identity: alice,
      });
      expect(() => bad.stage(put(null))).toThrow();
      expect(bad.draft).toBeNull();
      expect(bad.state).toBeNull();
    }
    for (const type of ["", "\ud800", "x".repeat(129)])
      expect(() => doc.stage({ type, data: null }, options)).toThrow();
    await doc.commit();
    expect(doc.state).toBe("kept");
  },
);

test.each([false, true])(
  "nested JSON, integer boundaries and Unicode retain the same semantics (encrypted=%s)",
  async (encrypted) => {
    const alice = await createIdentity();
    const { doc, options } = await database(values, alice, encrypted);
    const inputs: Json[] = [
      null,
      true,
      false,
      0,
      Number.MIN_SAFE_INTEGER,
      Number.MAX_SAFE_INTEGER,
      "é\u0000😀",
      { "10": [1, { "2": "漢字" }], "2": null },
      JSON.parse('{"__proto__":{"value":1}}'),
    ];
    for (const data of inputs) {
      doc.stage(put(data), options);
      expect(doc.draft?.state).toEqual(data);
      await doc.commit();
      expect(doc.state).toEqual(data);
      expect((await openDocument(doc.export(), { model: values, identity: alice })).state).toEqual(
        data,
      );
    }
  },
);

test.each([false, true])(
  "author serialization agrees during staging, incremental commits and reopening (encrypted=%s)",
  async (encrypted) => {
    const alice = await createIdentity();
    const expectedAuthor = JSON.stringify(validatePublicIdentity(alice.publicIdentity));
    const model = defineModel({
      id: "authors",
      version: 1,
      initial: () => [] as string[],
      reduce(state, _event, { author }) {
        const serialized = JSON.stringify(author);
        if (serialized !== expectedAuthor) throw new Error("Unexpected author");
        return [...state, serialized];
      },
    });
    const { doc, options } = await database(model, alice, encrypted);
    doc.stage(put(null), options);
    expect(doc.draft?.state).toEqual([expectedAuthor]);
    await doc.commit();
    expect(doc.state).toEqual([expectedAuthor]);
    const reopened = await openDocument(doc.export(), { model, identity: alice });
    expect(reopened.rejected).toEqual([]);
    expect(reopened.state).toEqual(doc.state);
    reopened.stage(put(null), options);
    expect(reopened.draft?.state).toEqual([expectedAuthor, expectedAuthor]);
    await reopened.commit();
    expect(reopened.state).toEqual([expectedAuthor, expectedAuthor]);
    const again = await openDocument(reopened.export(), { model, identity: alice });
    expect(again.rejected).toEqual([]);
    expect(again.state).toEqual(reopened.state);
  },
);

test.each([false, true])(
  "object key order and input ownership match staging and replay (encrypted=%s)",
  async (encrypted) => {
    const alice = await createIdentity();
    const model = defineModel<Json>({
      ...values,
      reduce: (_state, event) => Object.keys(event.data as object),
    });
    const { doc, options } = await database(model, alice, encrypted);
    const data = { z: 1, a: 2, "10": 3, "2": 4 };
    doc.stage(put(data), options);
    expect(doc.draft?.state).toEqual(["2", "10", "a", "z"]);
    const pending = doc.commit();
    data.z = 9;
    await pending;
    expect((await openDocument(doc.export(), { model, identity: alice })).state).toEqual(doc.state);
  },
);

test.each([false, true])(
  "public views cannot mutate capability metadata, grants, drafts, events or state (encrypted=%s)",
  async (encrypted) => {
    const alice = await createIdentity();
    const bob = await createIdentity();
    const { doc, options } = await database(values, alice, encrypted);
    const permission = options.permission ?? (await doc.createPermission("public metadata"));
    const before = { permissions: doc.permissions, grants: doc.grants };
    attempt(() => {
      Reflect.set(doc.permissions[0], "name", "changed");
    });
    attempt(() => {
      Reflect.set(doc.permissions[0], "canDecrypt", false);
    });
    attempt(() => {
      Reflect.set(doc.permissions, "length", 0);
    });
    attempt(() => {
      Reflect.set(doc.grants[0], "to", bob.publicIdentity.id);
    });
    attempt(() => {
      Reflect.set(doc.grants, "length", 0);
    });
    expect(doc.permissions).toEqual(before.permissions);
    expect(doc.grants).toEqual(before.grants);
    const data = { nested: { value: 1 } };
    doc.stage(put(data), options);
    data.nested.value = 9;
    const draft = doc.draft!;
    attempt(() => {
      Reflect.set(draft, "permission", null);
    });
    attempt(() => {
      Reflect.set(draft.events, "length", 0);
    });
    attempt(() => {
      Reflect.set(draft.events[0], "type", "changed");
    });
    attempt(() => {
      (draft.events[0].data as typeof data).nested.value = 9;
    });
    attempt(() => {
      (draft.state as typeof data).nested.value = 9;
    });
    await doc.commit();
    attempt(() => {
      (doc.state as typeof data).nested.value = 9;
    });
    expect(doc.state).toEqual({ nested: { value: 1 } });
    expect((await openDocument(doc.export(), { model: values, identity: alice })).state).toEqual(
      doc.state,
    );
    await doc.grantPermission(permission, bob.publicIdentity);
  },
);

test("rejection views cannot remove or rewrite reader-relative evidence", async () => {
  const alice = await createIdentity();
  const model = {
    ...values,
    reduce: () => {
      throw new Error("Application refusal");
    },
  };
  const doc = await createDocument({ model, identity: alice });
  const writer = createWriter(await openLedger(doc.export()), alice);
  writer.append({ kind: "concord", payload: { op: "events", version: 1, events: [put(1)] } });
  const opened = await openDocument((await writer.commit()).export(), { model, identity: alice });
  attempt(() => {
    Reflect.set(opened.rejected[0], "message", "changed");
  });
  attempt(() => {
    Reflect.set(opened.rejected, "length", 0);
  });
  expect(opened.rejected).toEqual([expect.objectContaining({ message: "Application refusal" })]);
  await opened.createPermission("still independent");
  expect(opened.rejected).toHaveLength(1);
});

test("create and open capture the model and input identity before yielding", async () => {
  const alice = await createIdentity();
  const bob = await createIdentity();
  const model = { ...values };
  const creating = createDocument({ model, identity: alice });
  model.id = "changed";
  model.version = 9;
  model.initial = () => "changed";
  model.reduce = () => "changed";
  const doc = await creating;
  expect(doc.state).toBeNull();
  doc.stage(put("original"));
  await doc.commit();
  expect(doc.state).toBe("original");
  const input = { model: { ...values }, identity: alice };
  const opening = openDocument(doc.export(), input);
  input.model.id = "changed";
  input.model.version = 9;
  input.model.reduce = () => "changed";
  input.identity = bob;
  const opened = await opening;
  opened.stage(put("still original"));
  await opened.commit();
  expect(opened.state).toBe("still original");
  expect((await openLedger(opened.export())).commits.at(-1)?.proof.signer).toEqual(
    validatePublicIdentity(alice.publicIdentity),
  );
});

test("model definitions are validated at create and open", async () => {
  const alice = await createIdentity();
  const doc = await createDocument({ model: values, identity: alice });
  for (const change of [
    { id: "" },
    { id: "\ud800" },
    { version: 0 },
    { version: 1.5 },
    { version: Infinity },
    { initial: null },
    { reduce: null },
  ]) {
    const model = { ...values, ...change } as typeof values;
    await expect(createDocument({ model, identity: alice })).rejects.toThrow(/model/i);
    await expect(openDocument(doc.export(), { model, identity: alice })).rejects.toThrow(/model/i);
  }
});

test("identity fields and callbacks and grant targets are captured before asynchronous work", async () => {
  const alice = await createIdentity();
  const bob = await createIdentity();
  const identity = { ...alice, publicIdentity: { ...alice.publicIdentity } };
  const creating = createDocument({ model: values, identity });
  identity.publicIdentity = { ...bob.publicIdentity };
  identity.sign = bob.sign.bind(bob);
  identity.withEncryptionSecret = bob.withEncryptionSecret.bind(bob);
  const doc = await creating;
  const permission = await doc.createPermission("records");
  const target = { ...bob.publicIdentity };
  const granting = doc.grantPermission(permission, target);
  target.id = alice.publicIdentity.id;
  target.publicKey = alice.publicIdentity.publicKey;
  await granting;
  doc.stage(put("captured"), { permission });
  await doc.commit();
  expect(doc.grants.at(-1)?.to).toBe(bob.publicIdentity.id);
  expect((await openLedger(doc.export())).commits.at(-1)?.proof.signer).toEqual(
    validatePublicIdentity(alice.publicIdentity),
  );
  expect((await openDocument(doc.export(), { model: values, identity: bob })).state).toBe(
    "captured",
  );
});

test("initial and reducer outputs have no mutable aliases, including pre-frozen outer objects", async () => {
  const alice = await createIdentity();
  const initial = Object.freeze({ nested: { value: 0 } });
  let output = { nested: { value: 0 } };
  const model = defineModel({
    ...values,
    initial: () => initial,
    reduce: (_state, event) => {
      output = { nested: { value: event.data as number } };
      return output;
    },
  });
  const doc = await createDocument({ model, identity: alice });
  initial.nested.value = 9;
  expect(doc.state).toEqual({ nested: { value: 0 } });
  doc.stage(put(1));
  output.nested.value = 9;
  expect(doc.draft?.state).toEqual({ nested: { value: 1 } });
  await doc.commit();
  output.nested.value = 9;
  expect(doc.state).toEqual({ nested: { value: 1 } });
});

test("captured branches are shared safely between successive states", async () => {
  const alice = await createIdentity();
  const model = defineModel({
    id: "sharing",
    version: 1,
    initial: () => ({ left: { value: 0 }, right: { value: 0 } }),
    reduce: (state, event) => ({ left: { value: event.data as number }, right: state.right }),
  });
  const doc = await createDocument({ model, identity: alice });
  const first = doc.state;
  doc.stage(put(1));
  expect(doc.draft?.state.right).toBe(first.right);
  expect(doc.draft?.state.left).not.toBe(first.left);
  await doc.commit();
  expect(doc.state.right).toBe(first.right);
  expect(first.left.value).toBe(0);
  expect(Object.isFrozen(first.right)).toBe(true);
});

test("null draft state is retained when the next event is staged", async () => {
  const alice = await createIdentity();
  const model: Model<Json> = {
    ...values,
    initial: () => false,
    reduce: (state, event) => (event.type === "null" ? null : state),
  };
  const doc = await createDocument({ model, identity: alice });
  doc.stage({ type: "null", data: null });
  doc.stage(put(1));
  expect(doc.draft?.state).toBeNull();
  await doc.commit();
  expect(doc.state).toBeNull();
});

test("reducers cannot mutate captured events, accepted state or context", async () => {
  const alice = await createIdentity();
  for (const reduce of [
    (_state: Json, event: Event) => {
      (event.data as { value: number }).value = 2;
      return event.data;
    },
    (state: Json) => {
      (state as { value: number }).value = 2;
      return state;
    },
  ]) {
    const doc = await createDocument({
      model: { ...values, initial: () => ({ value: 1 }), reduce },
      identity: alice,
    });
    expect(() => doc.stage(put({ value: 1 }))).toThrow(TypeError);
    expect(doc.state).toEqual({ value: 1 });
    expect(doc.draft).toBeNull();
  }
});

test("draft snapshots stay stable and failed staging preserves the current draft", async () => {
  const alice = await createIdentity();
  const doc = await createDocument({ model: values, identity: alice });
  doc.stage(put(1));
  const first = doc.draft!;
  doc.stage(put(2));
  const second = doc.draft!;
  expect(first.events).toEqual([put(1)]);
  expect(first.state).toBe(1);
  expect(second.events).toEqual([put(1), put(2)]);
  expect(() => doc.stage(put(0.5))).toThrow();
  expect(doc.draft).toBe(second);
  await doc.commit();
  expect(doc.draft).toBeNull();
  expect((await openDocument(doc.export(), { model: values, identity: alice })).state).toBe(2);
});
