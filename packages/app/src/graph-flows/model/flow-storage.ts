import type { SavedGraph } from "./engine";
import { FlowTooLargeError, isTooLarge, readDraft, readFlow } from "./problems";

/** The part of the app's storage this needs. In a browser every tab shares it. */
export interface KeyedStorage {
  getAllKeys(): Promise<readonly string[]>;
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

/** Runs work while nobody else holds the same name. Work may take a lock of another name. */
export type Lock = <Result>(name: string, work: () => Promise<Result>) => Promise<Result>;

/** Who keeps the saved versions, and so whose numbers they have. Drafts are always kept here. */
export type Keeper = "device" | "host";

export interface FlowDraft {
  /** The version it was started from; null when the keeper has none of that number. */
  basedOn: number | null;
  graph: SavedGraph;
}

/** A draft as it is stored. Every write gives it a new stamp, which tells two writers apart. */
export interface StoredDraft extends FlowDraft {
  stamp: string;
}

export type DraftWrite =
  | { kind: "written"; stamp: string | null }
  /** Another tab wrote this draft meanwhile. Nothing was changed. */
  | { kind: "elsewhere"; draft: StoredDraft };

/** Something stored that this app cannot read. It stays stored. */
export interface Unreadable {
  /** Null when not even the flow it belongs to is known. */
  flowId: string | null;
  /** Null for a draft, or for a whole flow. */
  version: number | null;
  raw: string;
}

export interface StoredFlow {
  id: string;
  versions: SavedGraph[];
  /** Also those that cannot be read, so that no save takes their number. */
  numbers: number[];
  draft: StoredDraft | null;
}

export interface FlowChat {
  uid: string;
  threadId: string | null;
}

interface HeldDraft extends StoredDraft {
  /** Whose version `basedOn` is. Absent for this device's own. */
  keeper?: Keeper;
  /** The newest of this device's own versions that this draft, or one before it, took up. */
  upTo?: number;
}

type Entry =
  | { kind: "version"; id: string; graph: SavedGraph }
  | { kind: "draft"; id: string; draft: HeldDraft }
  /** What is left of a draft that was saved or discarded, where something must not come back. */
  | { kind: "settled"; id: string; upTo: number }
  | { kind: "unreadable"; id: string | null; version: number | null; raw: string };

type Fields = Record<string, unknown>;

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function newId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
}

/** Tells whether the old single entry has changed since it was split up. */
function fingerprint(raw: string): string {
  let hash = 0;
  for (let index = 0; index < raw.length; index += 1) {
    hash = Math.imul(hash, 31) + raw.charCodeAt(index);
  }
  return `${raw.length}:${hash}`;
}

function readVersion(id: string, version: number, raw: string): Entry {
  const graph = readFlow(parse(raw));
  return graph?.id === id && graph.version === version
    ? { kind: "version", id, graph }
    : { kind: "unreadable", id, version, raw };
}

function upToOf(value: unknown): number {
  return isFields(value) && typeof value.upTo === "number" ? value.upTo : 0;
}

function draftOf(value: unknown, stamp: unknown): HeldDraft | null {
  if (!isFields(value) || typeof stamp !== "string") return null;
  const { basedOn } = value;
  const graph = readDraft(value.graph);
  if (!graph || !(basedOn === null || typeof basedOn === "number")) return null;
  const upTo = upToOf(value);
  return {
    basedOn,
    graph,
    stamp,
    ...(value.keeper === "host" ? { keeper: "host" } : {}),
    ...(upTo ? { upTo } : {}),
  };
}

/** The stamp of one of this device's own versions, where it stands in for a draft. */
const OWN_VERSION = "version:";

function readStoredDraft(raw: string): HeldDraft | null {
  const value = parse(raw);
  return draftOf(value, isFields(value) ? value.stamp : null);
}

/**
 * A draft's key can say which draft of the old entry was discarded or replaced there, by its
 * fingerprint. Without it, that one would come back as long as the old entry is not split up whole.
 */
function tookPlaceOf(held: string, oldDraft: string): boolean {
  const value = parse(held);
  return isFields(value) && value.instead === fingerprint(oldDraft);
}

function isDiscarded(held: string): boolean {
  const value = parse(held);
  return isFields(value) && typeof value.instead === "string" && value.graph === undefined;
}

function readRescued(raw: string): Entry {
  const value = parse(raw);
  if (!isFields(value) || typeof value.raw !== "string") {
    return { kind: "unreadable", id: null, version: null, raw };
  }
  return {
    kind: "unreadable",
    id: typeof value.id === "string" ? value.id : null,
    version: typeof value.version === "number" ? value.version : null,
    raw: value.raw,
  };
}

function readChat(raw: string | null): FlowChat | null {
  const value = raw === null ? null : parse(raw);
  if (!isFields(value) || typeof value.uid !== "string") return null;
  return { uid: value.uid, threadId: typeof value.threadId === "string" ? value.threadId : null };
}

/** Null for a value nested too deep to be written out. */
function textOf(value: unknown): string | null {
  try {
    return JSON.stringify(value) ?? null;
  } catch {
    return null;
  }
}

function draftIn(entries: readonly Entry[], id: string): HeldDraft | null {
  const found = entries.find((entry) => entry.kind === "draft" && entry.id === id);
  return found?.kind === "draft" ? found.draft : null;
}

/**
 * What the one entry of before held, as the entries of now, each with the text to store. Where a
 * part cannot be written out by itself, the whole entry stands in for it.
 */
function partsOf(raw: string): { entry: Entry; text: string }[] {
  const unreadable = (id: string | null, version: number | null, value: unknown) => {
    const text = (value === raw ? raw : textOf(value)) ?? raw;
    return { entry: { kind: "unreadable" as const, id, version, raw: text }, text };
  };
  const versionOf = (id: string, value: unknown) => {
    const graph = readFlow(value);
    if (graph?.id === id) {
      return { entry: { kind: "version" as const, id, graph }, text: JSON.stringify(value) };
    }
    const version = isFields(value) && typeof value.version === "number" ? value.version : null;
    return unreadable(id, version, value);
  };
  const draftPart = (id: string, value: unknown) => {
    // The same stamp every time, so that a draft read twice is not taken for another one.
    const draft = draftOf(value, fingerprint(textOf(value) ?? ""));
    if (draft?.graph.id !== id) return unreadable(id, null, value);
    return { entry: { kind: "draft" as const, id, draft }, text: JSON.stringify(draft) };
  };
  const flows = parse(raw);
  if (!isFields(flows)) return [unreadable(null, null, raw)];
  return Object.entries(flows).flatMap(([id, flow]) => {
    if (!isFields(flow)) return [unreadable(id, null, flow)];
    const { draft, versions = [] } = flow;
    const parts: { entry: Entry; text: string }[] = Array.isArray(versions)
      ? versions.map((version) => versionOf(id, version))
      : [unreadable(id, null, versions)];
    return draft ? parts.concat(draftPart(id, draft)) : parts;
  });
}

/**
 * The flows of one Host on this device, an entry for each version and each draft. Where the Host
 * keeps the versions, the newest of this device's own shows as a draft until it is saved there or
 * discarded. The entries of both keepers live side by side, so nothing is moved. Each is read by
 * itself, so one that cannot be read takes no other with it. Reading never removes or replaces
 * anything, and a write that would replace something unreadable keeps a copy of it first.
 */
export function flowStorage(
  storage: KeyedStorage,
  lock: Lock,
  serverId: string,
  keeper: Keeper = "device",
) {
  /** Until 2026-12-24 this key held all flows in one entry. It is split up once and left alone. */
  const root = `graph-flows:${serverId}`;
  const splitKey = `${root}:split`;
  const versionKey = (id: string, version: number) => `${root}:version:${id}:${version}`;
  const draftKey = (id: string) => `${root}:draft:${id}`;
  const chatKey = (id: string) => `${root}:chat:${id}`;

  const readEntry = (key: string, raw: string): Entry | null => {
    const [kind, id = "", version = ""] = key.slice(root.length + 1).split(":");
    if (kind === "version") return readVersion(id, Number(version), raw);
    if (kind === "rescue") return readRescued(raw);
    if (kind !== "draft") return null;
    if (isDiscarded(raw)) return { kind: "settled", id, upTo: upToOf(parse(raw)) };
    const draft = readStoredDraft(raw);
    return draft?.graph.id === id
      ? { kind: "draft", id, draft }
      : { kind: "unreadable", id, version: null, raw };
  };

  /** Keeps what cannot be read, or has no place, under a key nobody else writes. The same thing once. */
  const rescue = async (id: string | null, version: number | null, raw: string) => {
    const value = JSON.stringify({ id, version, raw });
    const keys = (await storage.getAllKeys()).filter((key) => key.startsWith(`${root}:rescue:`));
    const held = await Promise.all(keys.map((key) => storage.getItem(key)));
    if (!held.includes(value)) await storage.setItem(`${root}:rescue:${id}:${newId()}`, value);
  };

  const keyOf = (entry: Entry): string | null => {
    if (entry.kind === "version") return versionKey(entry.id, entry.graph.version);
    return entry.kind === "draft" ? draftKey(entry.id) : null;
  };

  /** A draft as the keeper's versions see it. A number of the other keeper means nothing there. */
  const seen = ({ basedOn, graph, stamp, keeper: of = "device" }: HeldDraft): StoredDraft => ({
    basedOn: of === keeper ? basedOn : null,
    graph,
    stamp,
  });

  /** Stores a part of the old entry where nothing is yet. Answers with it when there is no room. */
  const storePart = async ({ entry, text }: { entry: Entry; text: string }) => {
    const key = keyOf(entry);
    const held = key === null ? null : await storage.getItem(key);
    if (held === text || (held !== null && tookPlaceOf(held, text))) return null;
    if (key !== null && (held === null || isDiscarded(held))) {
      return storage.setItem(key, text).then(
        () => null,
        () => entry,
      );
    }
    // What took its place counts, so this one is kept beside it.
    const version = entry.kind === "version" ? entry.graph.version : null;
    const spare: Entry =
      entry.kind === "unreadable"
        ? entry
        : { kind: "unreadable", id: entry.id, version, raw: text };
    return rescue(spare.id, spare.version, text).then(
      () => null,
      () => spare,
    );
  };

  /**
   * Stores what the old entry held, part by part. Answers with the parts a full storage did not
   * take: they are read from the old entry until a later read finds room for them.
   */
  const splitOldEntry = async (): Promise<Entry[]> => {
    const isSplit = async (raw: string) => (await storage.getItem(splitKey)) === fingerprint(raw);
    const before = await storage.getItem(root);
    if (before === null || (await isSplit(before))) return [];
    return lock(root, async () => {
      const raw = await storage.getItem(root);
      if (raw === null || (await isSplit(raw))) return [];
      const left: Entry[] = [];
      for (const part of partsOf(raw)) {
        const unstored = await storePart(part);
        if (unstored) left.push(unstored);
      }
      if (!left.length) await storage.setItem(splitKey, fingerprint(raw)).catch(() => undefined);
      return left;
    });
  };

  const entries = async (): Promise<Entry[]> => {
    const left = await splitOldEntry();
    const keys = (await storage.getAllKeys()).filter((key) => key.startsWith(`${root}:`));
    const read = await Promise.all(
      keys.map(async (key) => {
        const raw = await storage.getItem(key);
        return raw === null ? null : readEntry(key, raw);
      }),
    );
    return [...read.filter((entry) => entry !== null), ...left];
  };

  const flows = async (): Promise<StoredFlow[]> => {
    const found = new Map<string, StoredFlow>();
    const settled = new Map<string, number>();
    for (const entry of await entries()) {
      if (entry.id === null) continue;
      if (entry.kind === "settled") {
        settled.set(entry.id, entry.upTo);
        continue;
      }
      const flow = found.get(entry.id) ?? { id: entry.id, versions: [], numbers: [], draft: null };
      if (entry.kind === "version") {
        flow.versions.push(entry.graph);
        flow.numbers.push(entry.graph.version);
      } else if (entry.kind === "draft") flow.draft = seen(entry.draft);
      else if (entry.version !== null) flow.numbers.push(entry.version);
      found.set(entry.id, flow);
    }
    for (const flow of found.values()) {
      flow.versions.sort((a, b) => a.version - b.version);
      const own = keeper === "host" ? flow.versions.at(-1) : undefined;
      // Saved here before the Host kept flows, and not taken up since: work the Host has not got.
      if (own && !flow.draft && own.version > (settled.get(flow.id) ?? 0)) {
        flow.draft = { basedOn: null, graph: own, stamp: `${OWN_VERSION}${own.version}` };
      }
    }
    return [...found.values()];
  };

  /** Which of this device's own versions a write takes up, by the draft held and the one it saw. */
  const takenUp = (raw: string | null, held: HeldDraft | null, mine: string | null): number => {
    const before = raw === null ? 0 : upToOf(parse(raw));
    if (keeper === "device") return before;
    if (held) return Math.max(before, held.keeper === "host" ? 0 : (held.basedOn ?? 0));
    return Math.max(
      before,
      mine?.startsWith(OWN_VERSION) ? Number(mine.slice(OWN_VERSION.length)) : 0,
    );
  };

  /** Puts a draft, or its absence, in place of the one held and of the old entry's. */
  const putDraft = async (
    id: string,
    draft: FlowDraft | null,
    upTo = 0,
  ): Promise<string | null> => {
    // It could not be read again.
    if (draft && isTooLarge(draft.graph)) throw new FlowTooLargeError();
    const stamp = draft && newId();
    const put = (instead?: string) => {
      if (!draft && !instead && !upTo) return storage.removeItem(draftKey(id));
      const kept = {
        ...draft,
        stamp,
        ...(draft && keeper === "host" ? { keeper } : {}),
        ...(upTo ? { upTo } : {}),
        // Without a draft it is always there, empty if need be: it tells a settled draft apart.
        instead: draft ? instead : (instead ?? ""),
      };
      return storage.setItem(draftKey(id), JSON.stringify(kept));
    };
    if ((await storage.getItem(root)) === null) await put();
    else {
      // In turn with a split, which may be about to store the old draft here.
      await lock(root, async () => {
        const old = partsOf((await storage.getItem(root)) ?? "{}").find(
          ({ entry }) => entry.kind === "draft" && entry.id === id,
        );
        await put(old && fingerprint(old.text));
      });
    }
    return stamp;
  };

  const putNewChat = async (id: string): Promise<FlowChat> => {
    const chat: FlowChat = { uid: newId(), threadId: null };
    await storage.setItem(chatKey(id), JSON.stringify(chat));
    return chat;
  };

  const flow = async (id: string): Promise<StoredFlow> =>
    (await flows()).find((entry) => entry.id === id) ?? {
      id,
      versions: [],
      numbers: [],
      draft: null,
    };

  return {
    flows,
    flow,
    async unreadable(): Promise<Unreadable[]> {
      return (await entries()).flatMap((entry) =>
        entry.kind === "unreadable"
          ? [{ flowId: entry.id, version: entry.version, raw: entry.raw }]
          : [],
      );
    },
    /** Adds a version. `next` sees the flow as it is stored now, and says no without a graph. */
    addVersion<Answer extends { kind: string; graph?: SavedGraph }>(
      id: string,
      next: (stored: StoredFlow) => Answer,
    ): Promise<Answer> {
      return lock(`${root}:${id}`, async () => {
        const answer = next(await flow(id));
        if (answer.graph) {
          await storage.setItem(versionKey(id, answer.graph.version), JSON.stringify(answer.graph));
        }
        return answer;
      });
    },
    /** Writes or removes a draft, unless another writer than `mine` has changed it since. */
    writeDraft(id: string, draft: FlowDraft | null, mine: string | null): Promise<DraftWrite> {
      return lock(`${root}:${id}`, async () => {
        const left = await splitOldEntry();
        const raw = await storage.getItem(draftKey(id));
        const own = raw === null ? null : readStoredDraft(raw);
        if (raw !== null && !own && !isDiscarded(raw)) await rescue(id, null, raw);
        // Without room to split the old entry, the draft in it is still the one that is read.
        const held = own ?? draftIn(left, id);
        if (held && held.stamp !== mine) return { kind: "elsewhere", draft: seen(held) };
        const upTo = takenUp(raw, held, mine);
        return { kind: "written", stamp: await putDraft(id, draft, upTo) };
      });
    },
    /**
     * Starts a flow as a draft, with a chat of its own. False, with nothing changed, when anything
     * is stored under its id already, even something unreadable.
     */
    startFlow(graph: SavedGraph): Promise<boolean> {
      const { id } = graph;
      return lock(`${root}:${id}`, async () => {
        if ((await flows()).some((stored) => stored.id === id)) return false;
        await putNewChat(id);
        await putDraft(id, { basedOn: null, graph });
        return true;
      });
    },
    /** The flow's own random id on this device, and the thread its chat started. */
    readChat(id: string): Promise<FlowChat> {
      return lock(
        `${root}:${id}`,
        async () => readChat(await storage.getItem(chatKey(id))) ?? (await putNewChat(id)),
      );
    },
    writeChatThread(id: string, uid: string, threadId: string | null): Promise<boolean> {
      return lock(`${root}:${id}`, async () => {
        if (readChat(await storage.getItem(chatKey(id)))?.uid !== uid) return false;
        await storage.setItem(chatKey(id), JSON.stringify({ uid, threadId }));
        return true;
      });
    },
  };
}
