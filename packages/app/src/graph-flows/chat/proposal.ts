import { graphSchema, type SavedGraph } from "@/graph-flows/model/engine";
import { flowSteps } from "@/graph-flows/model/steps";
import { isAgentToolCallItem, type StreamItem } from "@/types/stream";

/**
 * A reply is untrusted text. These limits are far above any real flow, and below what overflows
 * the stack of a browser that reads one: a Repeat is two levels of nesting, a Choose four.
 */
export const MAX_FLOW_CHARACTERS = 200_000;
export const MAX_FLOW_NESTING = 64;

/**
 * The mark an agent puts a proposed flow in: `<!-- flow {…} -->`, on one line. The thread view
 * leaves HTML comments out, so the owner reads the words and the panel reads the flow.
 */
const FLOW_MARK = /^<!--\s{0,8}flow\s{1,8}(?=\{)/u;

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
  /** The agent marked a flow that is too large, nests too deep or does not have the format. */
  | { kind: "unreadable" };

/** The last complete mark. Each part of the text is read once, however many marks it holds. */
function lastMarkedFlow(text: string): string | null {
  let end = text.length;
  for (
    let at = text.lastIndexOf("<!--");
    at >= 0;
    at = at ? text.lastIndexOf("<!--", at - 1) : -1
  ) {
    const mark = FLOW_MARK.exec(text.slice(at, at + 32))?.[0];
    if (!mark) continue;
    const line = text.slice(at + mark.length, end).split("\n", 1)[0] ?? "";
    const close = line.lastIndexOf("-->");
    if (close >= 0) return line.slice(0, close);
    end = at;
  }
  return null;
}

/** The last closed block of JSON in a reply. */
function lastFencedJson(text: string): string | null {
  const block = text
    .split("```")
    .slice(0, -1)
    .findLast((part) => /^json[ \t]*\n/u.test(part.slice(0, 32)));
  return block?.slice("json".length) ?? null;
}

function flowInReply(text: string): string | null {
  const marked = text.includes("<!--") ? lastMarkedFlow(text) : null;
  if (marked) return marked;
  const fenced = text.includes("```json") ? lastFencedJson(text) : null;
  // Other JSON in a reply is not a flow, and not a mistake either.
  return fenced && parseFlow(fenced, 1) ? fenced : null;
}

/** Counted from the text, since a parser that recurses is what the limit protects. */
function nestsTooDeep(json: string): boolean {
  let depth = 0;
  let quoted = false;
  for (let index = 0; index < json.length; index += 1) {
    const character = json[index];
    if (quoted) {
      if (character === "\\") index += 1;
      else if (character === '"') quoted = false;
    } else if (character === '"') quoted = true;
    else if (character === "{" || character === "[") {
      depth += 1;
      if (depth > MAX_FLOW_NESTING) return true;
    } else if (character === "}" || character === "]") depth -= 1;
  }
  return false;
}

/** An agent writes no version, or a guess: the Host numbers versions itself. */
function parseFlow(text: string, version: number): SavedGraph | null {
  if (text.length > MAX_FLOW_CHARACTERS || nestsTooDeep(text)) return null;
  try {
    const json: unknown = JSON.parse(text);
    if (typeof json !== "object" || json === null) return null;
    const parsed = graphSchema.safeParse({ ...json, version });
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

/** Empty when a tool answered with something no JSON can hold. */
function jsonText(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

/** The version a `save_graph` call answered with. Providers wrap the answer in different ways. */
function versionSaved(output: unknown): number | null {
  const answer = jsonText(output).replace(/\\+n|[\\\s]/gu, "");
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

/** Whether another agent wrote in the thread. The Host records its messages apart from the owner's. */
export function otherAgentWrote(items: readonly StreamItem[]): boolean {
  return items.some((item) => isAgentToolCallItem(item) && Boolean(item.payload.data.agentMessage));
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
