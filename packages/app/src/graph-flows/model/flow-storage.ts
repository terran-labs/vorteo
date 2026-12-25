import { graphSchema, type SavedGraph } from "./engine";
import { readDraft } from "./problems";

/** The part of the app's storage this needs. In a browser every tab shares it. */
export interface KeyedStorage {
  getAllKeys(): Promise<readonly string[]>;
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

/** Runs work while nobody else, in any tab, holds the same name. */
export type Lock = <Result>(name: string, work: () => Promise<Result>) => Promise<Result>;

export interface FlowDraft {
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

type Entry =
  | { kind: "version"; id: string; graph: SavedGraph }
  | { kind: "draft"; id: string; draft: StoredDraft }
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
  const result = graphSchema.safeParse(parse(raw));
  return result.success && result.data.id === id && result.data.version === version
    ? { kind: "version", id, graph: result.data }
    : { kind: "unreadable", id, version, raw };
}

function draftOf(value: unknown, stamp: unknown): StoredDraft | null {
  if (!isFields(value) || typeof stamp !== "string") return null;
  const { basedOn } = value;
  const graph = readDraft(value.graph);
  return graph && (basedOn === null || typeof basedOn === "number")
    ? { basedOn, graph, stamp }
    : null;
}

function readStoredDraft(raw: string): StoredDraft | null {
  const value = parse(raw);
  return draftOf(value, isFields(value) ? value.stamp : null);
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

/**
 * The flows of one Host on this device, an entry for each version and each draft. Each is read by
 * itself, so one that cannot be read takes no other with it. Reading never removes or replaces
 * anything, and a write that would replace something unreadable keeps a copy of it first.
 */
export function flowStorage(storage: KeyedStorage, lock: Lock, serverId: string) {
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
    const draft = readStoredDraft(raw);
    return draft?.graph.id === id
      ? { kind: "draft", id, draft }
      : { kind: "unreadable", id, version: null, raw };
  };

  /** Keeps what cannot be read, or has no place, under a key of its own. The same thing once. */
  const rescue = async (id: string | null, version: number | null, raw: string) => {
    const value = JSON.stringify({ id, version, raw });
    for (let count = 1; ; count += 1) {
      const key = `${root}:rescue:${count}`;
      const held = await storage.getItem(key);
      if (held === value) return;
      if (held !== null) continue;
      await storage.setItem(key, value);
      return;
    }
  };

  const splitVersion = async (id: string, value: unknown) => {
    const raw = JSON.stringify(value);
    const result = graphSchema.safeParse(value);
    if (!result.success || result.data.id !== id) {
      const version = isFields(value) && typeof value.version === "number" ? value.version : null;
      await rescue(id, version, raw);
      return;
    }
    const key = versionKey(id, result.data.version);
    const held = await storage.getItem(key);
    if (held === null) await storage.setItem(key, raw);
    else if (held !== raw) await rescue(id, result.data.version, raw);
  };

  const splitFlow = async (id: string, flow: unknown) => {
    if (!isFields(flow)) {
      await rescue(id, null, JSON.stringify(flow));
      return;
    }
    const { versions = [] } = flow;
    if (Array.isArray(versions)) for (const version of versions) await splitVersion(id, version);
    else await rescue(id, null, JSON.stringify(versions));
    if (!flow.draft) return;
    const draft = draftOf(flow.draft, newId());
    if (draft?.graph.id === id && (await storage.getItem(draftKey(id))) === null) {
      await storage.setItem(draftKey(id), JSON.stringify(draft));
    } else await rescue(id, null, JSON.stringify(flow.draft));
  };

  const splitOldEntry = async () => {
    const isSplit = async (raw: string) => (await storage.getItem(splitKey)) === fingerprint(raw);
    const before = await storage.getItem(root);
    if (before === null || (await isSplit(before))) return;
    await lock(root, async () => {
      const raw = await storage.getItem(root);
      if (raw === null || (await isSplit(raw))) return;
      const flows = parse(raw);
      if (!isFields(flows)) await rescue(null, null, raw);
      else for (const [id, flow] of Object.entries(flows)) await splitFlow(id, flow);
      await storage.setItem(splitKey, fingerprint(raw));
    });
  };

  const entries = async (): Promise<Entry[]> => {
    await splitOldEntry();
    const keys = (await storage.getAllKeys()).filter((key) => key.startsWith(`${root}:`));
    const read = await Promise.all(
      keys.map(async (key) => {
        const raw = await storage.getItem(key);
        return raw === null ? null : readEntry(key, raw);
      }),
    );
    return read.filter((entry) => entry !== null);
  };

  const flows = async (): Promise<StoredFlow[]> => {
    const found = new Map<string, StoredFlow>();
    for (const entry of await entries()) {
      if (entry.id === null) continue;
      const flow = found.get(entry.id) ?? { id: entry.id, versions: [], numbers: [], draft: null };
      if (entry.kind === "version") {
        flow.versions.push(entry.graph);
        flow.numbers.push(entry.graph.version);
      } else if (entry.kind === "draft") flow.draft = entry.draft;
      else if (entry.version !== null) flow.numbers.push(entry.version);
      found.set(entry.id, flow);
    }
    for (const flow of found.values()) flow.versions.sort((a, b) => a.version - b.version);
    return [...found.values()];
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
    /** Adds a version. `next` sees the flow as it is stored now, and says no with a null graph. */
    addVersion<Answer extends { graph: SavedGraph | null }>(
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
        await splitOldEntry();
        const raw = await storage.getItem(draftKey(id));
        const held = raw === null ? null : readStoredDraft(raw);
        if (held && held.stamp !== mine) return { kind: "elsewhere", draft: held };
        if (raw !== null && !held) await rescue(id, null, raw);
        if (!draft) {
          await storage.removeItem(draftKey(id));
          return { kind: "written", stamp: null };
        }
        const stamp = newId();
        await storage.setItem(draftKey(id), JSON.stringify({ ...draft, stamp }));
        return { kind: "written", stamp };
      });
    },
    /** The flow's own random id on this device, and the thread its chat started. */
    readChat(id: string, fresh = false): Promise<FlowChat> {
      return lock(`${root}:${id}`, async () => {
        const held = fresh ? null : readChat(await storage.getItem(chatKey(id)));
        if (held) return held;
        const chat: FlowChat = { uid: newId(), threadId: null };
        await storage.setItem(chatKey(id), JSON.stringify(chat));
        return chat;
      });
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
