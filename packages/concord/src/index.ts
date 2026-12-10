import { base64urlnopad } from "@scure/base";
import {
  createKey,
  recipientFor,
  validateRecipient,
  decrypt,
  encrypt,
  type Recipient,
} from "@ternent/armour";
import {
  validatePublicIdentity,
  validatePublicIdentityBundle,
  type Identity,
  type PublicIdentity,
  type PublicIdentityBundle,
} from "@ternent/identity";
import {
  createLedger,
  createWriter,
  openLedger,
  type Commit,
  type History,
  type JsonObject,
} from "@ternent/ledger";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Event = { type: string; data: Json };
export type PermissionId = Recipient;
export type Permission = Readonly<{ id: PermissionId; name: string; canDecrypt: boolean }>;
export type Grant = Readonly<{ entry: string; permission: PermissionId; to: string }>;
export type Rejection = Readonly<{ commit: string; message: string }>;
export type ReduceContext = Readonly<{ author: PublicIdentity; version: number }>;
export type Model<S extends Json> = {
  id: string;
  version: number;
  initial: () => S;
  reduce: (state: S, event: Event, context: ReduceContext) => S;
};

export function defineModel<S extends Json>(model: Model<S>): Model<S> {
  return model;
}

type Events = { version: number; events: Event[] };
type Application =
  | ({ op: "events" } & Events)
  | { op: "encrypted"; permission: PermissionId; ciphertext: string };
type PermissionRecord = { op: "permission"; name: string; recipient: PermissionId };
type GrantRecord = { op: "grant"; permission: PermissionId; to: string; ciphertext: string };
type IdentityRecord = { op: "identity"; identity: PublicIdentityBundle };
type Record = IdentityRecord | PermissionRecord | GrantRecord | Application;
type Replay<S> = {
  identities: Map<string, PublicIdentityBundle>;
  permissions: Map<PermissionId, string>;
  grants: Grant[];
  keys: Map<PermissionId, string>;
  state: S;
  unreadable: number;
  rejected: Rejection[];
};

const KIND = "concord";
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
// Only captured values may share their already validated, deeply immutable branches.
const jsonValues = new WeakSet<object>();

class ConcordDocument<S extends Json> {
  readonly #model: Model<S>;
  readonly #identity: Identity;
  #history: History;
  #replay: Replay<S>;
  #draft: Readonly<{ permission: PermissionId | null; events: readonly Event[]; state: S }> | null =
    null;
  #writing = false;

  constructor(model: Model<S>, identity: Identity, history: History, replay: Replay<S>) {
    this.#model = model;
    this.#identity = identity;
    this.#history = history;
    this.#replay = replay;
  }

  get state(): S {
    return this.#replay.state;
  }
  get head(): string {
    return this.#history.head;
  }
  get draft() {
    return this.#draft;
  }
  get unreadable(): number {
    return this.#replay.unreadable;
  }
  get rejected(): readonly Rejection[] {
    return [...this.#replay.rejected];
  }
  get grants(): readonly Grant[] {
    return [...this.#replay.grants];
  }
  get permissions(): readonly Permission[] {
    return [...this.#replay.permissions].map(([id, name]) =>
      Object.freeze({ id, name, canDecrypt: this.#replay.keys.has(id) }),
    );
  }

  export(): Uint8Array {
    return this.#history.export();
  }

  stage(event: Event, options: { permission?: PermissionId } = {}): void {
    this.#idle();
    const permission = options.permission ?? null;
    if (this.#draft && this.#draft.permission !== permission)
      throw new Error("A draft holds plaintext or one permission; commit or discard it first");
    if (permission !== null) this.#key(permission);
    const captured = captureEvent(event);
    const context = Object.freeze({
      author: validatePublicIdentity(this.#identity.publicIdentity),
      version: this.#model.version,
    });
    const base = this.#draft ? this.#draft.state : this.#replay.state;
    const state = captureJson(this.#model.reduce(base, captured, context)) as S;
    this.#draft = Object.freeze({
      permission,
      events: Object.freeze([...(this.#draft?.events ?? []), captured]),
      state,
    });
  }

  discard(): void {
    this.#idle();
    this.#draft = null;
  }

  async commit(): Promise<void> {
    return this.#write(async () => {
      const draft = this.#draft;
      if (!draft) throw new Error("Nothing is staged");
      const body: Events = { version: this.#model.version, events: [...draft.events] };
      const record: Application =
        draft.permission === null
          ? { op: "events", ...body }
          : {
              op: "encrypted",
              permission: draft.permission,
              ciphertext: base64urlnopad.encode(
                await encrypt(encoder.encode(JSON.stringify(body)), [draft.permission]),
              ),
            };
      await this.#append([record]);
      this.#draft = null;
    });
  }

  async createPermission(name: string): Promise<PermissionId> {
    return this.#write(async () => {
      this.#noDraft();
      if (typeof name !== "string" || !name || /\p{Cs}/u.test(name))
        throw new TypeError("A permission needs a nonempty Unicode name");
      const secret = await createKey();
      const recipient = await recipientFor(secret);
      await this.#append([
        { op: "permission", name, recipient },
        await grant(recipient, secret, this.#identity.publicIdentity),
      ]);
      return recipient;
    });
  }

  async grantPermission(
    permission: PermissionId,
    identity: PublicIdentityBundle | string,
  ): Promise<void> {
    return this.#write(async () => {
      this.#noDraft();
      const secret = this.#key(permission);
      const target =
        typeof identity === "string"
          ? this.#replay.identities.get(identity)
          : validatePublicIdentityBundle(identity);
      if (!target) throw new Error("Unknown identity; supply its full public identity");
      const records: Record[] = [];
      if (!this.#replay.identities.has(target.id))
        records.push({ op: "identity", identity: target });
      records.push(await grant(permission, secret, target));
      await this.#append(records);
    });
  }

  #key(permission: PermissionId): string {
    const secret = this.#replay.keys.get(permission);
    if (!secret) throw new Error("This identity does not hold the permission's key");
    return secret;
  }

  #idle(): void {
    if (this.#writing) throw new Error("A document write is in progress");
  }

  #noDraft(): void {
    if (this.#draft) throw new Error("Commit or discard the draft first");
  }

  async #write<T>(write: () => Promise<T>): Promise<T> {
    this.#idle();
    this.#writing = true;
    try {
      return await write();
    } finally {
      this.#writing = false;
    }
  }

  async #append(records: Record[]): Promise<void> {
    const author = this.#identity.publicIdentity;
    if (
      !this.#replay.identities.has(author.id) &&
      !records.some((record) => record.op === "identity" && record.identity.id === author.id)
    )
      records = [{ op: "identity", identity: author }, ...records];
    const writer = createWriter(this.#history, this.#identity);
    writer.append(records.map((record) => ({ kind: KIND, payload: record as JsonObject })));
    const history = await writer.commit();
    const commit = history.commits[history.commits.length - 1];
    let replay: Replay<S> = {
      ...this.#replay,
      identities: new Map(this.#replay.identities),
      permissions: new Map(this.#replay.permissions),
      grants: [...this.#replay.grants],
      keys: new Map(this.#replay.keys),
      rejected: [...this.#replay.rejected],
    };
    const batch = await discover(commit, this.#identity, replay);
    const historicalKey = [...replay.keys.keys()].some(
      (key) => !this.#replay.keys.has(key) && this.#replay.permissions.has(key),
    );
    // A later grant can change earlier application outcomes; Ledger is already verified.
    if (historicalKey)
      replay = await replayHistory(history, this.#model, this.#identity, replay.keys);
    else if (batch) await apply(batch, commit, this.#model, replay);
    const created = records.find((record) => record.op === "permission");
    if (created && !replay.keys.has(created.recipient)) {
      throw new Error("Could not recover the permission's creator grant");
    }
    const rejection = replay.rejected.find((item) => item.commit === commit.id);
    if (rejection) throw new Error(`The commit was not accepted: ${rejection.message}`);
    this.#history = history;
    this.#replay = replay;
  }
}

export type Document<S extends Json> = ConcordDocument<S>;

export async function createDocument<S extends Json>(input: {
  model: Model<S>;
  identity: Identity;
}): Promise<Document<S>> {
  const model = captureModel(input.model);
  const identity = captureIdentity(input.identity);
  const declaration = { op: "document", format: 3, model: model.id };
  const history = await createLedger({
    signer: identity,
    entries: [
      { kind: KIND, payload: declaration },
      { kind: KIND, payload: { op: "identity", identity: identity.publicIdentity } },
    ],
  });
  return new ConcordDocument(
    model,
    identity,
    history,
    await replayHistory(history, model, identity),
  );
}

export async function openDocument<S extends Json>(
  bytes: Uint8Array,
  input: { model: Model<S>; identity: Identity },
): Promise<Document<S>> {
  const model = captureModel(input.model);
  const identity = captureIdentity(input.identity);
  const history = await openLedger(bytes);
  return new ConcordDocument(
    model,
    identity,
    history,
    await replayHistory(history, model, identity),
  );
}

async function replayHistory<S extends Json>(
  history: History,
  model: Model<S>,
  identity: Identity,
  keys = new Map<PermissionId, string>(),
): Promise<Replay<S>> {
  const genesis = history.commits[0];
  const declaration = genesis.entries[0]?.payload;
  if (
    genesis.entries.length !== 2 ||
    genesis.entries[0].kind !== KIND ||
    !hasKeys(declaration, ["op", "format", "model"]) ||
    declaration.op !== "document" ||
    declaration.format !== 3 ||
    typeof declaration.model !== "string"
  )
    throw new Error("Not a Concord format 3 document");
  if (declaration.model !== model.id) throw new Error(`Document uses model ${declaration.model}`);
  const publication = readRecord(genesis.entries[1].payload);
  if (
    genesis.entries[1].kind !== KIND ||
    publication.op !== "identity" ||
    publication.identity.id !== genesis.proof.signer.id
  )
    throw new Error("Genesis must publish its author's public identity");
  const replay: Replay<S> = {
    identities: new Map([[publication.identity.id, publication.identity]]),
    permissions: new Map(),
    grants: [],
    keys: new Map(keys),
    state: captureJson(model.initial()) as S,
    unreadable: 0,
    rejected: [],
  };
  const pending: { commit: Commit; batch?: Application; error?: string }[] = [];
  // Discover keys throughout history before applying events, including historical grants.
  for (const commit of history.commits.slice(1)) {
    try {
      pending.push({ commit, batch: await discover(commit, identity, replay) });
    } catch (error) {
      pending.push({ commit, error: messageOf(error) });
    }
  }
  for (const { commit, batch, error } of pending) {
    if (error !== undefined) reject(replay, commit, error);
    else if (batch) await apply(batch, commit, model, replay);
  }
  return replay;
}

async function discover<S>(
  commit: Commit,
  identity: Identity,
  replay: Replay<S>,
): Promise<Application | undefined> {
  if (commit.entries.some((entry) => entry.kind !== KIND))
    throw new Error("A commit holds only Concord entries");
  const entries = commit.entries.map((entry) => ({
    record: readRecord(entry.payload),
    id: entry.id,
  }));
  const publications: PublicIdentityBundle[] = [];
  while (entries[0]?.record.op === "identity")
    publications.push((entries.shift()!.record as IdentityRecord).identity);
  const records = entries.map((entry) => entry.record);
  const first = records[0];
  const creatorGrant =
    records.length === 2 &&
    first.op === "permission" &&
    records[1].op === "grant" &&
    records[1].permission === first.recipient &&
    records[1].to === commit.proof.signer.id;
  if (
    !creatorGrant &&
    (records.length !== 1 || first.op === "permission" || first.op === "identity")
  )
    throw new Error(
      "A commit holds one application batch, one grant, or a permission with its creator grant",
    );
  const recipient = creatorGrant
    ? (records[1] as GrantRecord)
    : first.op === "grant"
      ? first
      : undefined;
  const ids = new Set<string>();
  for (const published of publications) {
    if (
      ids.has(published.id) ||
      replay.identities.has(published.id) ||
      (published.id !== commit.proof.signer.id && published.id !== recipient?.to)
    )
      throw new Error("Unexpected public identity publication");
    ids.add(published.id);
  }
  if (!replay.identities.has(commit.proof.signer.id) && !ids.has(commit.proof.signer.id))
    throw new Error("Author must publish its public identity");
  if (recipient && !replay.identities.has(recipient.to) && !ids.has(recipient.to))
    throw new Error("Unknown grant identity");
  if (first.op === "permission") {
    if (replay.permissions.has(first.recipient)) throw new Error("Permission already declared");
  } else if (first.op !== "events" && !replay.permissions.has(first.permission))
    throw new Error("Unknown permission");
  // Validate the entire commit before adopting any of its public lookup entries.
  for (const published of publications) replay.identities.set(published.id, published);
  if (creatorGrant && first.op === "permission") {
    replay.permissions.set(first.recipient, first.name);
    await recover(records[1] as GrantRecord, entries[1].id, identity, replay);
    return undefined;
  }
  if (first.op === "grant") {
    await recover(first, entries[0].id, identity, replay);
    return undefined;
  }
  return first as Application;
}

async function recover<S>(
  record: GrantRecord,
  entry: string,
  identity: Identity,
  replay: Replay<S>,
): Promise<void> {
  replay.grants.push(Object.freeze({ entry, permission: record.permission, to: record.to }));
  if (record.to !== identity.publicIdentity.id || replay.keys.has(record.permission)) return;
  try {
    const secret = decoder.decode(
      await decrypt(base64urlnopad.decode(record.ciphertext), identity),
    );
    if ((await recipientFor(secret)) === record.permission)
      replay.keys.set(record.permission, secret);
  } catch {
    /* A bad candidate cannot replace a valid key or prevent later grants. */
  }
}

async function apply<S extends Json>(
  record: Application,
  commit: Commit,
  model: Model<S>,
  replay: Replay<S>,
): Promise<void> {
  let batch: Events;
  if (record.op === "encrypted") {
    const secret = replay.keys.get(record.permission);
    if (!secret) {
      replay.unreadable++;
      return;
    }
    try {
      batch = readEvents(
        JSON.parse(decoder.decode(await decrypt(base64urlnopad.decode(record.ciphertext), secret))),
      );
    } catch (error) {
      reject(replay, commit, messageOf(error));
      return;
    }
  } else batch = record;
  if (batch.version > model.version)
    throw new Error(`Document needs model version ${batch.version}`);
  let state = replay.state;
  try {
    const context = Object.freeze({
      author: validatePublicIdentity(commit.proof.signer),
      version: batch.version,
    });
    for (const event of batch.events) state = captureJson(model.reduce(state, event, context)) as S;
  } catch (error) {
    reject(replay, commit, messageOf(error));
    return;
  }
  replay.state = state;
}

function reject<S>(replay: Replay<S>, commit: Commit, message: string): void {
  replay.rejected.push(Object.freeze({ commit: commit.id, message }));
}

async function grant(
  permission: PermissionId,
  secret: string,
  to: PublicIdentityBundle,
): Promise<GrantRecord> {
  const ciphertext = base64urlnopad.encode(await encrypt(encoder.encode(secret), [to]));
  return { op: "grant", permission, to: to.id, ciphertext };
}

function readRecord(value: unknown): Record {
  if (hasKeys(value, ["op", "identity"]) && value.op === "identity")
    return { op: "identity", identity: validatePublicIdentityBundle(value.identity) };
  if (
    hasKeys(value, ["op", "name", "recipient"]) &&
    value.op === "permission" &&
    typeof value.name === "string" &&
    value.name.length > 0 &&
    isPermissionId(value.recipient)
  )
    return value as PermissionRecord;
  if (
    hasKeys(value, ["op", "permission", "to", "ciphertext"]) &&
    value.op === "grant" &&
    isPermissionId(value.permission) &&
    typeof value.to === "string" &&
    /^identity:[0-9a-f]{64}$/.test(value.to) &&
    typeof value.ciphertext === "string"
  )
    return value as GrantRecord;
  if (
    hasKeys(value, ["op", "permission", "ciphertext"]) &&
    value.op === "encrypted" &&
    isPermissionId(value.permission) &&
    typeof value.ciphertext === "string"
  )
    return value as Application;
  if (hasKeys(value, ["op", "version", "events"]) && value.op === "events")
    return { op: "events", ...readEvents({ version: value.version, events: value.events }) };
  throw new Error("Malformed Concord record");
}

function readEvents(value: unknown): Events {
  if (
    !hasKeys(value, ["version", "events"]) ||
    !isVersion(value.version) ||
    !Array.isArray(value.events) ||
    value.events.length === 0
  )
    throw new Error("Malformed application batch");
  return { version: value.version, events: value.events.map(captureEvent) };
}

function captureEvent(value: unknown): Event {
  if (!hasKeys(value, ["type", "data"])) throw new TypeError("An event is { type, data }");
  const { type, data } = value;
  if (typeof type !== "string" || type.length < 1 || type.length > 128 || /\p{Cs}/u.test(type)) {
    throw new TypeError("An event is { type, data } with a type of 1 to 128 characters");
  }
  return Object.freeze({ type, data: captureJson(data) });
}

function captureModel<S extends Json>(value: Model<S>): Model<S> {
  if (!isRecord(value)) throw new TypeError("A model is { id, version, initial, reduce }");
  const { id, version, initial, reduce } = value;
  if (
    typeof id !== "string" ||
    !id ||
    /\p{Cs}/u.test(id) ||
    !isVersion(version) ||
    typeof initial !== "function" ||
    typeof reduce !== "function"
  ) {
    throw new TypeError("A model needs an id, a positive integer version, initial and reduce");
  }
  return Object.freeze({ id, version, initial, reduce });
}

function captureIdentity(identity: Identity): Identity {
  return Object.freeze({
    publicIdentity: validatePublicIdentityBundle(identity.publicIdentity),
    sign: identity.sign.bind(identity),
    export: identity.export.bind(identity),
    withEncryptionSecret: identity.withEncryptionSecret.bind(identity),
  });
}

// Copy each new JSON branch once. Captured branches are deeply immutable and can be shared
// by successive states without copying the accumulated application state.
function captureJson(value: unknown, parents = new Set<object>()): Json {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || Object.is(value, -0))
      throw new TypeError("Numbers must be safe integers, excluding negative zero");
    return value;
  }
  if (typeof value === "string") {
    if (/\p{Cs}/u.test(value)) throw new TypeError("Strings must be well-formed Unicode");
    return value;
  }
  if (
    typeof value !== "object" ||
    (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype)
  ) {
    throw new TypeError("Values must be plain Ledger JSON");
  }
  if (jsonValues.has(value)) return value as Json;
  if (parents.has(value)) throw new TypeError("JSON cannot contain cycles");
  parents.add(value);
  const copy = Array.isArray(value)
    ? Array.from(value, (child) => captureJson(child, parents))
    : Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((key) => {
            if (/\p{Cs}/u.test(key)) throw new TypeError("Object keys must be well-formed Unicode");
            return [key, captureJson((value as { [key: string]: unknown })[key], parents)];
          }),
      );
  parents.delete(value);
  Object.freeze(copy);
  jsonValues.add(copy);
  return copy;
}

function isRecord(value: unknown): value is { [key: string]: unknown } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasKeys<K extends string>(value: unknown, keys: K[]): value is { [P in K]: unknown } {
  return (
    isRecord(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function isPermissionId(value: unknown): value is PermissionId {
  try {
    validateRecipient(value);
    return true;
  } catch {
    return false;
  }
}

function isVersion(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 1;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
