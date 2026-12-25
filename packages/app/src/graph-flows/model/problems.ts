import { placeOf, type FlowPath } from "./draft";
import { graphSchema, whyGraphTooLarge, type SavedGraph } from "./engine";

/** What stands in the way of a save, found here or by the Host's own checks. */
export interface FlowProblem {
  /** The place of the item, path or side it belongs to; null for the flow itself. */
  place: string | null;
  /** The field at fault. */
  field?: string;
  /** Why, in the Host's words. Absent for a format problem, which the screen words by field. */
  reason?: string;
}

const LISTS = new Set<string | number>(["items", "paths", "sides"]);

/** The item, path or side a field belongs to. */
function ownerOf(path: FlowPath): FlowPath {
  for (let end = path.length; end > 1; end -= 1) {
    const list = path[end - 2];
    if (typeof path[end - 1] === "number" && list !== undefined && LISTS.has(list)) {
      return path.slice(0, end);
    }
  }
  return [];
}

function fieldOf(path: FlowPath): string {
  return String(path.findLast((part) => typeof part === "string") ?? "");
}

/** The Host refuses it too, and it could not be read again. */
export function isTooLarge(json: unknown): boolean {
  return whyGraphTooLarge(json) !== null;
}

export class FlowTooLargeError extends Error {
  constructor() {
    super("This flow is too large.");
    this.name = "FlowTooLargeError";
  }
}

/** What keeps a flow from having the daemon's own format. */
export function formatProblems(graph: SavedGraph): FlowProblem[] {
  if (isTooLarge(graph)) return [{ place: null, field: "size" }];
  const result = graphSchema.safeParse(graph);
  if (result.success) return [];
  return result.error.issues.map((issue) => {
    const path = issue.path.filter((part) => typeof part !== "symbol");
    return { place: placeOf(ownerOf(path)) || null, field: fieldOf(path) };
  });
}

const FIELD_ONLY = new Set(["too_small", "too_big", "invalid_format"]);

/** Null for JSON that is no flow, whatever is wrong with it. The parser recurses, so size comes first. */
function parseFlow(json: unknown) {
  try {
    return isTooLarge(json) ? null : graphSchema.safeParse(json);
  } catch {
    return null;
  }
}

/** A stored version, exactly in the daemon's format. */
export function readFlow(json: unknown): SavedGraph | null {
  return parseFlow(json)?.data ?? null;
}

/** A stored draft, when it has the shape of a flow. Its fields may still be unfinished. */
export function readDraft(json: unknown): SavedGraph | null {
  const result = parseFlow(json);
  if (!result) return null;
  if (result.success) return result.data;
  return result.error.issues.every((issue) => FIELD_ONLY.has(issue.code))
    ? (json as SavedGraph)
    : null;
}

/** A flow's content as text, the same whoever wrote it: in the format's order, defaults filled in. */
const contents = new WeakMap<SavedGraph, string>();
function contentOf(graph: SavedGraph): string {
  const known = contents.get(graph);
  if (known !== undefined) return known;
  const content = JSON.stringify({ ...(readFlow(graph) ?? graph), version: 0 });
  contents.set(graph, content);
  return content;
}

/** Whether two flows say the same. Their version numbers, which a save gives, do not count. */
export function sameFlow(a: SavedGraph, b: SavedGraph): boolean {
  return a === b || contentOf(a) === contentOf(b);
}
