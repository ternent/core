import { base64urlnopad } from "@scure/base";
import { decrypt, encrypt } from "@ternent/armour";
import { validatePublicIdentity, type Identity, type PublicIdentity } from "@ternent/identity";
import {
  createLedger,
  createWriter,
  openLedger,
  type Commit,
  type History,
  type JsonObject,
} from "@ternent/ledger";
import { generateX25519Identity, identityToRecipient } from "age-encryption";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Event = { type: string; data: Json };
export type Role = "member" | "admin";
export type GroupId = `group:${string}`;
export type Member = { identity: PublicIdentity; role: Role };
export type Group = { id: GroupId; default: boolean; members: Member[] };
export type Rejection = {
  commit: string;
  group: GroupId;
  reason: "authority" | "application";
  message: string;
};
export type Returned = { commit: string; group: GroupId; events: Event[]; message: string };
export type ReduceContext = { author: PublicIdentity; version: number };

export type Model<S extends Json> = {
  id: string;
  version: number;
  initial(): S;
  reduce(state: S, event: Event, context: ReduceContext): S;
  squash?(events: readonly Event[]): Event[];
};

export function defineModel<S extends Json>(model: Model<S>): Model<S> {
  return model;
}

type GroupState = {
  id: GroupId;
  isDefault: boolean;
  members: Map<string, Member>;
  // The public recipient of each epoch, in order; the last is current.
  recipients: string[];
  // This identity's secrets for the epochs it holds.
  secrets: Map<number, string>;
  state: Json;
  unsupported?: string;
};
type Replay = {
  groups: Map<GroupId, GroupState>;
  // Secrets wrapped to this identity. One is used only once a record names a recipient it
  // derives, so a forged secret never becomes a group's key.
  wrapped: Map<GroupId, Map<number, string[]>>;
  // Every epoch recipient any group has used. Reuse is rejected, so a key wrapped for one
  // group can't be relabelled to open a copycat group created with the same recipient.
  recipients: Set<string>;
  rejected: Rejection[];
  unreadable: number;
  // This identity's application commits, kept for rebase.
  authored: Map<string, { group: GroupId; events: Event[] }>;
};
type Record =
  | { op: "create"; group: GroupId; model: string; recipient: string }
  | { op: "set"; group: GroupId; identity: PublicIdentity; role: Role }
  | { op: "remove"; group: GroupId; identity: PublicIdentity; recipient: string }
  | { op: "wrap"; group: GroupId; to: string; ciphertext: string }
  | { op: "events"; group: GroupId; epoch: number; ciphertext: string };

const KIND = "concord";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

class Rejected extends Error {
  constructor(
    readonly reason: Rejection["reason"],
    message: string,
  ) {
    super(message);
  }
}

class ConcordDocument<S extends Json> {
  readonly #model: Model<S>;
  readonly #identity: Identity;
  #history: History;
  #replay: Replay;
  #draft: { group: GroupId; events: Event[]; state: S } | null = null;

  constructor(model: Model<S>, identity: Identity, history: History, replay: Replay) {
    this.#model = model;
    this.#identity = identity;
    this.#history = history;
    this.#replay = replay;
  }

  get head(): string {
    return this.#history.head;
  }

  get draft(): { group: GroupId; events: readonly Event[]; state: S } | null {
    return this.#draft;
  }

  get rejected(): readonly Rejection[] {
    return this.#replay.rejected;
  }

  get unreadable(): number {
    return this.#replay.unreadable;
  }

  get groups(): Group[] {
    return [...this.#replay.groups.values()].map((group) => ({
      id: group.id,
      default: group.isDefault,
      members: [...group.members.values()],
    }));
  }

  export(): Uint8Array {
    return this.#history.export();
  }

  state(group?: GroupId): S {
    return this.#readable(group ?? this.#defaultGroup()).state as S;
  }

  stage(event: Event, options: { group?: GroupId } = {}): void {
    const id = options.group ?? this.#draft?.group ?? this.#defaultGroup();
    if (this.#draft && this.#draft.group !== id) {
      throw new Error("A draft holds events for one group; commit or discard it first");
    }
    const group = this.#readable(id);
    if (!group.members.has(this.#identity.publicIdentity.id)) {
      throw new Error("Only members of a group can write to it");
    }
    const captured = captureEvent(event);
    const context = { author: this.#identity.publicIdentity, version: this.#model.version };
    const base = (this.#draft?.state ?? group.state) as S;
    const state = deepFreeze(this.#model.reduce(base, captured, context));
    this.#draft = { group: id, events: [...(this.#draft?.events ?? []), captured], state };
  }

  discard(): void {
    this.#draft = null;
  }

  async commit(): Promise<void> {
    await this.#commitDraft(true);
  }

  async createGroup(): Promise<GroupId> {
    this.#noDraft();
    const id = newGroupId();
    await this.#append(await createRecords(id, this.#model.id, this.#identity.publicIdentity));
    return id;
  }

  async setMember(
    identity: PublicIdentity,
    options: { group: GroupId; role: Role },
  ): Promise<void> {
    this.#noDraft();
    const group = this.#administered(options.group);
    const target = validatePublicIdentity(identity);
    const records: Record[] = [
      { op: "set", group: group.id, identity: target, role: options.role },
    ];
    if (!group.members.has(target.id)) {
      // A new member receives every epoch, so they can read the whole history.
      records.push(await wrap(group.id, Object.fromEntries(group.secrets), target));
    }
    await this.#append(records);
  }

  async removeMember(identity: PublicIdentity, options: { group: GroupId }): Promise<void> {
    this.#noDraft();
    const group = this.#administered(options.group);
    const target = validatePublicIdentity(identity);
    const existing = group.members.get(target.id);
    if (!existing) throw new Error("Not a member of this group");
    const secret = await generateX25519Identity();
    const epoch = group.recipients.length;
    const remaining = [...group.members.values()].filter(
      (member) => member.identity.id !== target.id,
    );
    await this.#append([
      {
        op: "remove",
        group: group.id,
        identity: existing.identity,
        recipient: await identityToRecipient(secret),
      },
      ...(await Promise.all(
        remaining.map((member) => wrap(group.id, { [epoch]: secret }, member.identity)),
      )),
    ]);
  }

  async rebase(remote: Uint8Array, options: { published: string }): Promise<Returned[]> {
    this.#noDraft();
    const local = this.#history.commits;
    const start = local.findIndex((commit) => commit.id === options.published);
    if (start < 0) throw new Error("The published head is not in this history");
    const other = await open(remote, this.#model, this.#identity);
    const remoteIds = new Set<string>(other.#history.commits.map((commit) => commit.id));
    if (!remoteIds.has(options.published)) {
      throw new Error("The published head is not in the remote history");
    }
    const pending = local.slice(start + 1).filter((commit) => !remoteIds.has(commit.id));
    for (const commit of pending) {
      if (commit.proof.signer.id !== this.#identity.publicIdentity.id) {
        throw new Error(`Commit ${commit.id} is another identity's unpublished work`);
      }
      if (!this.#replay.authored.has(commit.id)) {
        throw new Error(`Commit ${commit.id} changes membership; publish or redo it first`);
      }
    }
    const returned: Returned[] = [];
    for (const commit of pending) {
      const { group, events } = this.#replay.authored.get(commit.id)!;
      try {
        for (const event of events) other.stage(event, { group });
        await other.#commitDraft(false);
      } catch (error) {
        other.discard();
        returned.push({ commit: commit.id, group, events, message: messageOf(error) });
      }
    }
    this.#history = other.#history;
    this.#replay = other.#replay;
    return returned;
  }

  async #commitDraft(squash: boolean): Promise<void> {
    const draft = this.#draft;
    if (!draft) throw new Error("Nothing is staged");
    const group = this.#readable(draft.group);
    let events = draft.events;
    if (squash && this.#model.squash) {
      events = this.#model.squash(draft.events.map((event) => structuredClone(event)));
      events = events.map(captureEvent);
      const context = { author: this.#identity.publicIdentity, version: this.#model.version };
      const squashed = events.reduce(
        (state, event) => deepFreeze(this.#model.reduce(state, event, context)),
        group.state as S,
      );
      if (!sameJson(squashed, draft.state)) {
        throw new Error("squash changed the result of the staged events");
      }
    }
    const epoch = group.recipients.length - 1;
    const plaintext = JSON.stringify({ events, version: this.#model.version });
    const ciphertext = await encrypt(encoder.encode(plaintext), [group.recipients[epoch]]);
    await this.#append([
      { op: "events", group: group.id, epoch, ciphertext: base64urlnopad.encode(ciphertext) },
    ]);
    this.#draft = null;
  }

  // Signs `records` as one commit, then adopts it only if this identity's own replay
  // accepts it, so a failure leaves history and state unchanged.
  async #append(records: Record[]): Promise<void> {
    const writer = createWriter(this.#history, this.#identity);
    writer.append(records.map((record) => ({ kind: KIND, payload: record as JsonObject })));
    const history = await writer.commit();
    const replay = cloneReplay(this.#replay);
    const commit = history.commits[history.commits.length - 1];
    await discover(commit, this.#identity, replay);
    await apply(commit, history.commits.length - 1, this.#model, this.#identity, replay);
    const rejection = replay.rejected.find((entry) => entry.commit === commit.id);
    if (rejection) throw new Error(`The commit was not accepted: ${rejection.message}`);
    this.#history = history;
    this.#replay = replay;
  }

  #defaultGroup(): GroupId {
    const group = [...this.#replay.groups.values()].find((entry) => entry.isDefault);
    if (!group) throw new Error("This document has no default group");
    return group.id;
  }

  #readable(id: GroupId): GroupState {
    const group = this.#replay.groups.get(id);
    if (!group || group.secrets.size === 0) {
      throw new Error(`This identity cannot read group ${id}`);
    }
    if (group.unsupported) throw new Error(group.unsupported);
    return group;
  }

  #administered(id: GroupId): GroupState {
    const group = this.#readable(id);
    if (group.members.get(this.#identity.publicIdentity.id)?.role !== "admin") {
      throw new Error("Only an admin of the group can change its membership");
    }
    return group;
  }

  #noDraft(): void {
    if (this.#draft) throw new Error("Commit or discard the draft first");
  }

  static async create<S extends Json>(
    model: Model<S>,
    identity: Identity,
  ): Promise<ConcordDocument<S>> {
    const records = await createRecords(newGroupId(), model.id, identity.publicIdentity);
    const history = await createLedger({
      signer: identity,
      entries: records.map((record) => ({ kind: KIND, payload: record as JsonObject })),
    });
    return replayHistory(history, model, identity);
  }
}

export type Document<S extends Json> = ConcordDocument<S>;

export async function createDocument<S extends Json>(input: {
  model: Model<S>;
  identity: Identity;
}): Promise<Document<S>> {
  return ConcordDocument.create(input.model, input.identity);
}

export async function openDocument<S extends Json>(
  bytes: Uint8Array,
  input: { model: Model<S>; identity: Identity },
): Promise<Document<S>> {
  return open(bytes, input.model, input.identity);
}

async function open<S extends Json>(
  bytes: Uint8Array,
  model: Model<S>,
  identity: Identity,
): Promise<ConcordDocument<S>> {
  return replayHistory(await openLedger(bytes), model, identity);
}

// Wraps are read before replay because a member added later is sent keys for epochs that
// began earlier; replay then uses each key from the point its epoch began.
async function replayHistory<S extends Json>(
  history: History,
  model: Model<S>,
  identity: Identity,
): Promise<ConcordDocument<S>> {
  const replay: Replay = {
    groups: new Map(),
    wrapped: new Map(),
    recipients: new Set(),
    rejected: [],
    unreadable: 0,
    authored: new Map(),
  };
  for (const commit of history.commits) await discover(commit, identity, replay);
  for (const [index, commit] of history.commits.entries()) {
    await apply(commit, index, model, identity, replay);
  }
  return new ConcordDocument(model, identity, history, replay);
}

async function discover(commit: Commit, identity: Identity, replay: Replay): Promise<void> {
  for (const entry of commit.entries) {
    const payload = entry.payload;
    if (!isRecord(payload) || payload.op !== "wrap" || !isGroupId(payload.group)) continue;
    if (payload.to !== identity.publicIdentity.id || typeof payload.ciphertext !== "string") {
      continue;
    }
    const opened = await tryDecrypt(payload.ciphertext, identity);
    if (!isRecord(opened) || !isRecord(opened.epochs)) continue;
    const known = replay.wrapped.get(payload.group) ?? new Map<number, string[]>();
    for (const [key, secret] of Object.entries(opened.epochs)) {
      const epoch = Number(key);
      if (!Number.isSafeInteger(epoch) || epoch < 0 || typeof secret !== "string") continue;
      known.set(epoch, [...(known.get(epoch) ?? []), secret]);
    }
    replay.wrapped.set(payload.group, known);
  }
}

async function apply<S extends Json>(
  commit: Commit,
  index: number,
  model: Model<S>,
  identity: Identity,
  replay: Replay,
): Promise<void> {
  const payloads = commit.entries.map((entry) => entry.payload);
  const groups = new Set(payloads.map((payload) => (isRecord(payload) ? payload.group : null)));
  const group = [...groups].find(isGroupId);
  if (!group) return;
  try {
    if (groups.size !== 1) throw new Rejected("authority", "A commit's entries share one group");
    const records = payloads.map(readRecord);
    const main = records.filter((record) => record.op !== "wrap");
    if (main.length > 1) throw new Rejected("authority", "A commit holds one record");
    if (main[0]) await applyRecord(main[0], commit, index === 0, model, identity, replay);
  } catch (error) {
    if (!(error instanceof Rejected)) throw error;
    replay.rejected.push({
      commit: commit.id,
      group,
      reason: error.reason,
      message: error.message,
    });
  }
}

async function applyRecord<S extends Json>(
  record: Record,
  commit: Commit,
  genesis: boolean,
  model: Model<S>,
  identity: Identity,
  replay: Replay,
): Promise<void> {
  const signer = commit.proof.signer;
  if (record.op === "create") {
    if (replay.groups.has(record.group)) throw new Rejected("authority", "The group exists");
    if (replay.recipients.has(record.recipient)) {
      throw new Rejected("authority", "The key is already in use");
    }
    const group: GroupState = {
      id: record.group,
      isDefault: genesis,
      members: new Map([[signer.id, { identity: signer, role: "admin" }]]),
      recipients: [],
      secrets: new Map(),
      state: deepFreeze(model.initial()),
      unsupported:
        record.model === model.id ? undefined : `Group ${record.group} uses model ${record.model}`,
    };
    replay.groups.set(record.group, group);
    await startEpoch(group, record.recipient, replay);
    return;
  }

  const group = replay.groups.get(record.group);
  if (!group) throw new Rejected("authority", "Unknown group");
  const author = group.members.get(signer.id);

  if (record.op === "events") {
    if (!author) throw new Rejected("authority", "The author is not a member");
    if (record.epoch !== group.recipients.length - 1) {
      throw new Rejected("authority", "Not encrypted to the group's current epoch");
    }
    if (group.unsupported) return;
    const secret = group.secrets.get(record.epoch);
    if (!secret) {
      replay.unreadable += 1;
      return;
    }
    const { events, version } = readEvents(await tryDecrypt(record.ciphertext, secret));
    if (signer.id === identity.publicIdentity.id) {
      replay.authored.set(commit.id, { group: group.id, events });
    }
    if (version > model.version) {
      group.unsupported = `Group ${group.id} needs model version ${version}`;
      return;
    }
    let state = group.state as S;
    try {
      for (const event of events) {
        state = deepFreeze(model.reduce(state, event, { author: signer, version }));
      }
    } catch (error) {
      throw new Rejected("application", messageOf(error));
    }
    group.state = state;
    return;
  }

  if (record.op === "wrap") return;
  if (author?.role !== "admin") {
    throw new Rejected("authority", "Only an admin can change membership");
  }
  const target = group.members.get(record.identity.id);
  if (target?.role === "admin" && (record.op === "remove" || record.role !== "admin")) {
    if (lastAdmin(group, target.identity.id)) {
      throw new Rejected("authority", "A group keeps at least one admin");
    }
  }

  if (record.op === "set") {
    if (target?.role === record.role) throw new Rejected("authority", "No change");
    group.members.set(record.identity.id, { identity: record.identity, role: record.role });
    return;
  }

  if (!target) throw new Rejected("authority", "Not a member");
  if (replay.recipients.has(record.recipient)) {
    throw new Rejected("authority", "The key is already in use");
  }
  group.members.delete(target.identity.id);
  await startEpoch(group, record.recipient, replay);
}

// Takes up a wrapped secret for the new epoch only if it derives the epoch's recorded
// recipient. Anyone can send a wrap, so a secret that isn't a key is skipped, not thrown.
async function startEpoch(group: GroupState, recipient: string, replay: Replay): Promise<void> {
  const epoch = group.recipients.length;
  group.recipients.push(recipient);
  replay.recipients.add(recipient);
  for (const secret of replay.wrapped.get(group.id)?.get(epoch) ?? []) {
    if ((await recipientOf(secret)) === recipient) {
      group.secrets.set(epoch, secret);
      return;
    }
  }
}

async function recipientOf(secret: string): Promise<string | undefined> {
  try {
    return await identityToRecipient(secret);
  } catch {
    return undefined;
  }
}

async function createRecords(
  group: GroupId,
  model: string,
  creator: PublicIdentity,
): Promise<Record[]> {
  const secret = await generateX25519Identity();
  return [
    { op: "create", group, model, recipient: await identityToRecipient(secret) },
    await wrap(group, { 0: secret }, creator),
  ];
}

async function wrap(
  group: GroupId,
  epochs: { [epoch: number]: string },
  to: PublicIdentity,
): Promise<Record> {
  const ciphertext = await encrypt(encoder.encode(JSON.stringify({ epochs })), [to]);
  return { op: "wrap", group, to: to.id, ciphertext: base64urlnopad.encode(ciphertext) };
}

async function tryDecrypt(ciphertext: string, key: Identity | string): Promise<unknown> {
  try {
    return JSON.parse(decoder.decode(await decrypt(base64urlnopad.decode(ciphertext), key)));
  } catch {
    return undefined;
  }
}

function readRecord(value: unknown): Record {
  const invalid = () => new Rejected("authority", "Malformed record");
  if (!isRecord(value) || !isGroupId(value.group)) throw invalid();
  const { group } = value;
  try {
    if (value.op === "create" && typeof value.model === "string" && isRecipient(value.recipient)) {
      return { op: "create", group, model: value.model, recipient: value.recipient };
    }
    if (value.op === "set" && (value.role === "member" || value.role === "admin")) {
      return {
        op: "set",
        group,
        identity: validatePublicIdentity(value.identity),
        role: value.role,
      };
    }
    if (value.op === "remove" && isRecipient(value.recipient)) {
      const identity = validatePublicIdentity(value.identity);
      return { op: "remove", group, identity, recipient: value.recipient };
    }
    if (
      value.op === "wrap" &&
      typeof value.to === "string" &&
      typeof value.ciphertext === "string"
    ) {
      return { op: "wrap", group, to: value.to, ciphertext: value.ciphertext };
    }
    if (
      value.op === "events" &&
      Number.isSafeInteger(value.epoch) &&
      typeof value.ciphertext === "string"
    ) {
      return { op: "events", group, epoch: value.epoch as number, ciphertext: value.ciphertext };
    }
  } catch {
    throw invalid();
  }
  throw invalid();
}

function readEvents(value: unknown): { events: Event[]; version: number } {
  const invalid = () => new Rejected("authority", "The events can't be read with the epoch's key");
  if (!isRecord(value) || !Array.isArray(value.events)) throw invalid();
  if (!Number.isSafeInteger(value.version) || (value.version as number) < 1) throw invalid();
  try {
    return { events: value.events.map(captureEvent), version: value.version as number };
  } catch {
    throw invalid();
  }
}

function captureEvent(value: unknown): Event {
  if (
    !isRecord(value) ||
    typeof value.type !== "string" ||
    value.type.length < 1 ||
    value.type.length > 128
  ) {
    throw new TypeError("An event is { type, data } with a type of 1 to 128 characters");
  }
  if (!isJson(value.data)) throw new TypeError("Event data must be JSON");
  return { type: value.type, data: structuredClone(value.data) };
}

function isJson(value: unknown): value is Json {
  if (value === null || typeof value === "boolean" || typeof value === "string") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJson);
  return (
    typeof value === "object" &&
    Object.getPrototypeOf(value) === Object.prototype &&
    Object.values(value).every(isJson)
  );
}

function isRecord(value: unknown): value is { [key: string]: unknown } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isGroupId(value: unknown): value is GroupId {
  return typeof value === "string" && /^group:[A-Za-z0-9_-]{22}$/.test(value);
}

function isRecipient(value: unknown): value is string {
  return typeof value === "string" && /^age1[02-9ac-hj-np-z]{58}$/.test(value);
}

function newGroupId(): GroupId {
  return `group:${base64urlnopad.encode(crypto.getRandomValues(new Uint8Array(16)))}`;
}

function lastAdmin(group: GroupState, id: string): boolean {
  return ![...group.members.values()].some(
    (member) => member.role === "admin" && member.identity.id !== id,
  );
}

function cloneReplay(replay: Replay): Replay {
  return {
    groups: new Map(
      [...replay.groups].map(([id, group]) => [
        id,
        {
          ...group,
          members: new Map(group.members),
          recipients: [...group.recipients],
          secrets: new Map(group.secrets),
        },
      ]),
    ),
    wrapped: new Map([...replay.wrapped].map(([id, epochs]) => [id, new Map(epochs)])),
    recipients: new Set(replay.recipients),
    rejected: [...replay.rejected],
    unreadable: replay.unreadable,
    authored: new Map(replay.authored),
  };
}

// A squash can build the same state with keys in another order, so comparing
// JSON strings would reject a squash that changed nothing.
function sameJson(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((v, i) => sameJson(v, b[i]))
    );
  }
  if (isRecord(a) && isRecord(b)) {
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every((key) => Object.hasOwn(b, key) && sameJson(a[key], b[key]))
    );
  }
  return a === b;
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
