import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { GraphDraftProblem } from "@getpaseo/protocol/graphs";
import type { SavedGraph } from "./engine";
import type { StoredFlow } from "./flow-storage";
import type { FlowStore, FlowSummary, SaveResult } from "./flow-store";
import { formatProblems, readFlow, sameFlow, type FlowProblem } from "./problems";
import { STARTER_FLOWS } from "./starters";

export type SavedGraphClient = Pick<
  DaemonClient,
  "listGraphs" | "getGraph" | "checkGraph" | "saveGraph"
>;

/** The drafts on this device. What was saved only here, before the Host kept flows, is one too. */
export interface DeviceDrafts {
  flows(): Promise<StoredFlow[]>;
  flow(id: string): Promise<StoredFlow>;
}

/** The Host has it, and this app is too old for its format. */
export class NewerFlowError extends Error {
  constructor() {
    super("This flow was saved by a newer Vorteo. Update this app to open it.");
    this.name = "NewerFlowError";
  }
}

/** Every answer says in `error` why the Host did not do as asked. */
function answered<Answer extends { error: string | null }>(answer: Answer): Answer {
  if (answer.error !== null) throw new Error(answer.error);
  return answer;
}

function flowOf(json: unknown): SavedGraph {
  const flow = readFlow(json);
  if (!flow) throw new NewerFlowError();
  return flow;
}

/** The screen words a problem with the format itself, by its field, in the reader's language. */
function problemOf({ place, field, rule, reason, inGraph }: GraphDraftProblem): FlowProblem {
  if (rule === "format" && field && !inGraph) return { place, field };
  return { place, field, reason: inGraph ? `${inGraph}: ${reason}` : reason };
}

/** Flows the Host keeps and checks. Drafts stay on this device until they are saved. */
export function hostFlowStore(client: () => SavedGraphClient, device: DeviceDrafts): FlowStore {
  const get = async (id: string, version?: number) => {
    const { graph } = answered(await client().getGraph(id, version));
    return graph === null ? null : flowOf(graph);
  };
  const versions = async (id: string) => {
    const answer = await client().getGraph(id);
    // They are known even when the newest of them cannot be read.
    return answer.versions.length ? answer.versions : answered(answer).versions;
  };
  const save = async (graph: SavedGraph, basedOn: number | null): Promise<SaveResult> => {
    const unfinished = formatProblems(graph);
    if (unfinished.length) return { kind: "problems", problems: unfinished };
    const answer = await client().saveGraph(graph, basedOn);
    if (answer.code === "problems") {
      return { kind: "problems", problems: answer.problems.map(problemOf) };
    }
    if (answer.code === "newer_version" && answer.newestVersion !== undefined) {
      // The very same content is this save, made before its answer was lost, or as good as it.
      const newest = await get(graph.id, answer.newestVersion).catch(() => null);
      return newest && sameFlow(newest, graph)
        ? { kind: "saved", graph: newest }
        : { kind: "newer-version", version: answer.newestVersion };
    }
    if (answer.code === "refused" && basedOn !== null) {
      // The Host never had the version this draft started from, as after it was restored.
      const newest = (await versions(graph.id)).at(-1);
      if (newest === undefined) return save(graph, null);
      if (newest !== basedOn) return { kind: "newer-version", version: newest };
    }
    return { kind: "saved", graph: flowOf(answered(answer).graph) };
  };
  return {
    keeper: "host",
    async list() {
      const [{ graphs }, stored] = await Promise.all([
        client().listGraphs().then(answered),
        device.flows(),
      ]);
      const drafts = new Map(stored.flatMap(({ id, draft }) => (draft ? [[id, draft.graph]] : [])));
      const saved = graphs.map(({ graphId: id, name, version, damage }): FlowSummary => {
        const draft = drafts.get(id);
        return { id, name: name ?? draft?.name ?? id, version, damage, hasDraft: !!draft };
      });
      const known = new Set(saved.map(({ id }) => id));
      const unsaved = [...drafts.values(), ...STARTER_FLOWS.filter(({ id }) => !drafts.has(id))];
      return [
        ...saved,
        ...unsaved
          .filter(({ id }) => !known.has(id))
          .map(({ id, name }) => ({ id, name, version: null, hasDraft: drafts.has(id) })),
      ];
    },
    async open(id) {
      const [{ draft }, answer] = await Promise.all([device.flow(id), client().getGraph(id)]);
      // Nothing that is wrong with the Host's copy may stand between the owner and a draft.
      const newest = draft ? readFlow(answer.graph) : null;
      if (draft && newest && sameFlow(newest, draft.graph)) {
        return { newest, draft: { ...draft, basedOn: newest.version } };
      }
      if (draft) return { newest, draft, unread: newest ? undefined : answer.versions.at(-1) };
      const { graph } = answered(answer);
      if (graph !== null) return { newest: flowOf(graph), draft: null };
      const starter = STARTER_FLOWS.find((flow) => flow.id === id);
      return {
        newest: null,
        draft: starter ? { basedOn: null, graph: starter, stamp: null } : null,
      };
    },
    get,
    versions,
    async check(graph) {
      return answered(await client().checkGraph(graph)).problems.map(problemOf);
    },
    save,
  };
}
