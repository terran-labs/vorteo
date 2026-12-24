import { z } from "zod";
import AsyncStorage from "@/storage/app-storage";
import { readValidatedJson } from "@/storage/validated-storage";
import { graphSchema, type SavedGraph } from "./engine";
import { formatProblems, readDraft, type FlowProblem } from "./problems";
import { STARTER_FLOWS } from "./starters";

export interface FlowSummary {
  id: string;
  name: string;
  /** The newest saved version; null for a flow that is only a draft. */
  version: number | null;
}

export type SaveResult =
  | { kind: "saved"; graph: SavedGraph }
  /** Somebody saved since the draft was started. */
  | { kind: "newer-version"; version: number }
  | { kind: "problems"; problems: FlowProblem[] };

/** Where saved flows live. A daemon that serves them becomes a second implementation. */
export interface FlowStore {
  list(): Promise<FlowSummary[]>;
  /** One version, or the newest. */
  get(id: string, version?: number): Promise<SavedGraph | null>;
  versions(id: string): Promise<number[]>;
  check(graph: SavedGraph): Promise<FlowProblem[]>;
  /** Saves the next version. `basedOn` is the version the draft was started from. */
  save(graph: SavedGraph, basedOn: number | null): Promise<SaveResult>;
}

const storedFlow = z.object({
  /** Versions saved on this device. Version 1 of a starter flow is not among them. */
  versions: z.array(graphSchema),
  draft: z.object({ basedOn: z.number().int().nullable(), graph: z.unknown() }).nullable(),
});
const storedFlows = z.record(z.string(), storedFlow);
type StoredFlow = z.infer<typeof storedFlow>;
type StoredFlows = z.infer<typeof storedFlows>;

const EMPTY: StoredFlow = { versions: [], draft: null };

function storageKey(serverId: string): string {
  return `graph-flows:${serverId}`;
}

async function readFlows(serverId: string): Promise<StoredFlows> {
  return (await readValidatedJson(AsyncStorage, storageKey(serverId), storedFlows)) ?? {};
}

let lastWrite: Promise<unknown> = Promise.resolve();

/** One change at a time, each on what is stored now, so two never undo each other. */
function changeFlow<Result>(
  serverId: string,
  id: string,
  change: (flow: StoredFlow) => { flow: StoredFlow; result: Result },
): Promise<Result> {
  const write = async () => {
    const flows = await readFlows(serverId);
    const { flow, result } = change(flows[id] ?? EMPTY);
    await AsyncStorage.setItem(storageKey(serverId), JSON.stringify({ ...flows, [id]: flow }));
    return result;
  };
  const written = lastWrite.then(write, write);
  lastWrite = written;
  return written;
}

function versionsOf(id: string, flow: StoredFlow | undefined): SavedGraph[] {
  return [...STARTER_FLOWS.filter((starter) => starter.id === id), ...(flow?.versions ?? [])];
}

/** Keeps versions in this browser. They have the right format; no Host has checked their rules. */
export function flowStoreFor(serverId: string): FlowStore {
  return {
    async list() {
      const flows = await readFlows(serverId);
      const ids = new Set([...STARTER_FLOWS.map((flow) => flow.id), ...Object.keys(flows)]);
      return [...ids].flatMap((id) => {
        const newest = versionsOf(id, flows[id]).at(-1);
        const shown = newest ?? readDraft(flows[id]?.draft?.graph);
        return shown ? [{ id, name: shown.name, version: newest?.version ?? null }] : [];
      });
    },
    async get(id, version) {
      const versions = versionsOf(id, (await readFlows(serverId))[id]);
      if (version === undefined) return versions.at(-1) ?? null;
      return versions.find((graph) => graph.version === version) ?? null;
    },
    async versions(id) {
      return versionsOf(id, (await readFlows(serverId))[id]).map((graph) => graph.version);
    },
    check: async (graph) => formatProblems(graph),
    async save(graph, basedOn) {
      const parsed = graphSchema.safeParse(graph);
      if (!parsed.success) return { kind: "problems", problems: formatProblems(graph) };
      return changeFlow<SaveResult>(serverId, graph.id, (flow) => {
        const newest = versionsOf(graph.id, flow).at(-1)?.version ?? null;
        if (newest !== null && newest !== basedOn) {
          return { flow, result: { kind: "newer-version", version: newest } };
        }
        const saved = { ...parsed.data, version: (newest ?? 0) + 1 };
        return {
          flow: { versions: [...flow.versions, saved], draft: null },
          result: { kind: "saved", graph: saved },
        };
      });
    },
  };
}

export interface FlowDraft {
  basedOn: number | null;
  graph: SavedGraph;
}

/** Unfinished changes stay on this device, wherever versions are saved. */
export async function readFlowDraft(serverId: string, id: string): Promise<FlowDraft | null> {
  const draft = (await readFlows(serverId))[id]?.draft;
  const graph = readDraft(draft?.graph);
  return draft && graph ? { basedOn: draft.basedOn, graph } : null;
}

export async function writeFlowDraft(
  serverId: string,
  id: string,
  draft: FlowDraft | null,
): Promise<void> {
  await changeFlow(serverId, id, (flow) => ({ flow: { ...flow, draft }, result: null }));
}

/** An id the daemon accepts, made from a name and used by no other flow. */
export function freeFlowId(name: string, taken: ReadonlySet<string>): string {
  const words = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 50);
  const base = words || "flow";
  let id = base;
  for (let count = 2; taken.has(id); count += 1) id = `${base}-${count}`;
  return id;
}
