import { graphSchema, type SavedGraph } from "./engine";
import {
  flowStorage,
  type DraftWrite,
  type FlowChat,
  type FlowDraft,
  type Keeper,
  type KeyedStorage,
  type Lock,
  type StoredDraft,
  type StoredFlow,
  type Unreadable,
} from "./flow-storage";
import { hostFlowStore, type SavedGraphClient } from "./host-store";
import { formatProblems, type FlowProblem } from "./problems";
import { deviceLock, deviceStorage } from "./shared-storage";
import { STARTER_FLOWS } from "./starters";

export interface FlowSummary {
  id: string;
  name: string;
  /** The newest saved version; null for a flow that is only a draft. */
  version: number | null;
  /** This device holds changes to it that are not saved. */
  hasDraft: boolean;
  /** Why the newest version cannot be read, in the Host's words. */
  damage?: string;
}

/** What the editor starts from. */
export interface OpenFlow {
  newest: SavedGraph | null;
  /** Its stamp is null when it is not stored yet, as with a starter that was never saved. */
  draft: (FlowDraft & { stamp: string | null }) | null;
  /** The number of the newest version, when there is one and only the draft can be read. */
  unread?: number;
}

export type SaveResult =
  | { kind: "saved"; graph: SavedGraph }
  /** Somebody saved since the draft was started. */
  | { kind: "newer-version"; version: number }
  | { kind: "problems"; problems: FlowProblem[] };

/** Where saved flows live: on the Host, or on this device where a Host does not keep them. */
export interface FlowStore {
  keeper: Keeper;
  list(): Promise<FlowSummary[]>;
  open(id: string): Promise<OpenFlow>;
  /** One version, or the newest. */
  get(id: string, version?: number): Promise<SavedGraph | null>;
  versions(id: string): Promise<number[]>;
  check(graph: SavedGraph): Promise<FlowProblem[]>;
  /** Saves the next version. `basedOn` is the version the draft was started from. */
  save(graph: SavedGraph, basedOn: number | null): Promise<SaveResult>;
}

/** Every version, oldest first. Where a starter has the same number, the owner's own one counts. */
function versionsOf({ id, versions }: StoredFlow): SavedGraph[] {
  const starters = STARTER_FLOWS.filter(
    (starter) => starter.id === id && !versions.some(({ version }) => version === starter.version),
  );
  return [...starters, ...versions].sort((a, b) => a.version - b.version);
}

/** Keeps versions on this device. They have the right format; no Host has checked their rules. */
export function deviceFlowStore(storage: KeyedStorage, lock: Lock, serverId: string): FlowStore {
  const stored = flowStorage(storage, lock, serverId);
  const versionsFor = async (id: string) => versionsOf(await stored.flow(id));
  return {
    keeper: "device",
    async list() {
      const flows = await stored.flows();
      const starters = STARTER_FLOWS.filter(({ id }) => !flows.some((flow) => flow.id === id));
      return [
        ...starters.map(({ id, name, version }) => ({ id, name, version, hasDraft: false })),
        ...flows.flatMap((flow) => {
          const newest = versionsOf(flow).at(-1);
          const shown = newest ?? flow.draft?.graph;
          if (!shown) return [];
          const version = newest?.version ?? null;
          return [{ id: flow.id, name: shown.name, version, hasDraft: flow.draft !== null }];
        }),
      ];
    },
    async open(id) {
      const flow = await stored.flow(id);
      return { newest: versionsOf(flow).at(-1) ?? null, draft: flow.draft };
    },
    async get(id, version) {
      const versions = await versionsFor(id);
      if (version === undefined) return versions.at(-1) ?? null;
      return versions.find((graph) => graph.version === version) ?? null;
    },
    versions: async (id) => (await versionsFor(id)).map((graph) => graph.version),
    check: async (graph) => formatProblems(graph),
    async save(graph, basedOn) {
      const unfinished = formatProblems(graph);
      if (unfinished.length) return { kind: "problems", problems: unfinished };
      const format = graphSchema.parse(graph);
      return stored.addVersion(graph.id, (flow): SaveResult => {
        const versions = versionsOf(flow);
        const last = versions.at(-1)?.version ?? null;
        if (last !== null && last !== basedOn) return { kind: "newer-version", version: last };
        const version = Math.max(0, last ?? 0, ...flow.numbers) + 1;
        const next = { ...format, version };
        // As it will be stored: a longer number alone can make it too large to be read again.
        const problems = formatProblems(next);
        return problems.length ? { kind: "problems", problems } : { kind: "saved", graph: next };
      });
    },
  };
}

export type { FlowDraft, Keeper, StoredDraft, Unreadable };

/** Which Host a flow belongs to, and who keeps its saved versions. */
export interface FlowHome {
  serverId: string;
  keeper: Keeper;
}

function onDevice(serverId: string, keeper?: Keeper) {
  return flowStorage(deviceStorage, deviceLock, serverId, keeper);
}

export function flowStoreFor(
  { serverId, keeper }: FlowHome,
  client: () => SavedGraphClient,
): FlowStore {
  return keeper === "host"
    ? hostFlowStore(client, onDevice(serverId, keeper))
    : deviceFlowStore(deviceStorage, deviceLock, serverId);
}

/** Unfinished changes stay on this device, wherever versions are saved. */
export async function readFlowDraft(home: FlowHome, id: string): Promise<StoredDraft | null> {
  return (await onDevice(home.serverId, home.keeper).flow(id)).draft;
}

/** `mine` is the stamp of the draft as this writer last saw it; null for none. */
export function writeFlowDraft(
  home: FlowHome,
  id: string,
  draft: FlowDraft | null,
  mine: string | null,
): Promise<DraftWrite> {
  return onDevice(home.serverId, home.keeper).writeDraft(id, draft, mine);
}

/** A new flow, with an identity of its own even when its id was used before. */
export async function startFlow(home: FlowHome, graph: SavedGraph): Promise<void> {
  const isStarter = STARTER_FLOWS.some(({ id }) => id === graph.id);
  if (isStarter || !(await onDevice(home.serverId, home.keeper).startFlow(graph))) {
    throw new Error(`The flow ${graph.id} exists already.`);
  }
}

/** What is stored for a Host and cannot be read. Nothing removes it. */
export function readUnreadable(serverId: string): Promise<Unreadable[]> {
  return onDevice(serverId).unreadable();
}

/** The flow's own random id on this device, made when first asked for, and its chat's thread. */
export function readFlowChat(serverId: string, id: string): Promise<FlowChat> {
  return onDevice(serverId).readChat(id);
}

/** False, with nothing written, when the flow is no longer the one with this `uid`. */
export function writeFlowChatThread(
  serverId: string,
  id: string,
  uid: string,
  threadId: string | null,
): Promise<boolean> {
  return onDevice(serverId).writeChatThread(id, uid, threadId);
}

/**
 * An id the daemon accepts: the name in plain letters, then a random part, so that flows given the
 * same name on two devices never become versions of one flow. Made once; a rename keeps it.
 */
export function newFlowId(name: string): string {
  const words = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .slice(0, 48)
    .replace(/^-+|-+$/gu, "");
  const random = Array.from({ length: 8 }, () => Math.floor(Math.random() * 36).toString(36));
  return `${words || "flow"}-${random.join("")}`;
}
