import { graphSchema, type SavedGraph } from "@/graph-flows/model/engine";
import { flowSteps } from "@/graph-flows/model/steps";
import { isAgentToolCallItem, type StreamItem } from "@/types/stream";

/**
 * The mark an agent puts a proposed flow in: `<!-- flow {…} -->`, on one line. The thread view
 * leaves HTML comments out, so the owner reads the words and the panel reads the flow.
 */
const MARKED_FLOW = /<!--\s*flow\s+(\{.*\})\s*-->/gu;
const FENCED_FLOW = /```json\s*\n([\s\S]*?)\n\s*```/gu;

export function markFlow(graph: SavedGraph): string {
  return `<!-- flow ${JSON.stringify(graph)} -->`;
}

/** Where a thread last wrote a whole flow, before anything reads the JSON. */
export interface FlowSource {
  text: string;
  /** Set when the agent saved the flow on the Host. */
  savedVersion: number | null;
}

export type FlowProposal =
  | { kind: "flow"; graph: SavedGraph; savedVersion: number | null }
  /** The agent marked a flow that does not have the format. */
  | { kind: "unreadable" };

function lastMatch(text: string, pattern: RegExp): string | null {
  return [...text.matchAll(pattern)].at(-1)?.[1] ?? null;
}

function flowInReply(text: string): string | null {
  if (text.includes("<!--")) {
    const marked = lastMatch(text, MARKED_FLOW);
    if (marked) return marked;
  }
  if (!text.includes("```json")) return null;
  const fenced = lastMatch(text, FENCED_FLOW);
  // Other JSON in a reply is not a flow, and not a mistake either.
  return fenced && parseFlow(fenced, 1) ? fenced : null;
}

/** An agent writes no version, or a guess: the Host numbers versions itself. */
function parseFlow(text: string, version: number): SavedGraph | null {
  const json = parseJson(text);
  if (typeof json !== "object" || json === null) return null;
  const parsed = graphSchema.safeParse({ ...json, version });
  return parsed.success ? parsed.data : null;
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

/** The version a `save_graph` call answered with. Providers wrap the answer in different ways. */
function versionSaved(output: unknown): number | null {
  const answer = (JSON.stringify(output) ?? "").replace(/\\+n|[\\\s]/gu, "");
  if (!answer.includes('"status":"saved"')) return null;
  const version = /"version":(\d+)/u.exec(answer)?.[1];
  return version ? Number(version) : null;
}

function flowInSave(item: StreamItem): FlowSource | null {
  if (!isAgentToolCallItem(item)) return null;
  const { name, status, detail } = item.payload.data;
  if (status !== "completed" || !name.endsWith("save_graph") || detail.type !== "unknown") {
    return null;
  }
  const text = field(detail.input, "graph") ?? field(field(detail.input, "arguments"), "graph");
  const savedVersion = versionSaved(detail.output);
  return typeof text === "string" && savedVersion !== null ? { text, savedVersion } : null;
}

/** The newest flow in a thread: proposed in a reply, or saved with `save_graph`. */
export function latestFlowSource(items: readonly StreamItem[]): FlowSource | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (!item) continue;
    if (item.kind === "assistant_message") {
      const text = flowInReply(item.text);
      if (text) return { text, savedVersion: null };
    }
    const saved = flowInSave(item);
    if (saved) return saved;
  }
  return null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Null when the thread's newest flow is another graph. */
export function readProposal(source: FlowSource, flowId: string): FlowProposal | null {
  const graph = parseFlow(source.text, source.savedVersion ?? 1);
  if (!graph) return { kind: "unreadable" };
  if (graph.id !== flowId) return null;
  return { kind: "flow", graph, savedVersion: source.savedVersion };
}

/** A flow's content without its version number, for telling two flows apart. */
export function flowContent(graph: SavedGraph): string {
  const parsed = graphSchema.safeParse(graph);
  return JSON.stringify({ ...(parsed.success ? parsed.data : graph), version: 0 });
}

export interface FlowChange {
  added: string[];
  removed: string[];
  changed: string[];
}

/** What differs between two flows, by step name. All empty when only the order or a shape did. */
export function flowChange(before: SavedGraph, after: SavedGraph): FlowChange {
  const steps = (graph: SavedGraph) =>
    new Map(flowSteps(graph).map(({ name, step }) => [name, JSON.stringify(step)]));
  const old = steps(before);
  const next = steps(after);
  return {
    added: [...next.keys()].filter((name) => !old.has(name)),
    removed: [...old.keys()].filter((name) => !next.has(name)),
    changed: [...next].flatMap(([name, step]) =>
      old.has(name) && old.get(name) !== step ? [name] : [],
    ),
  };
}
