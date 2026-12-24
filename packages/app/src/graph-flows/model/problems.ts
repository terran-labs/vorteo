import { placeOf, type FlowPath } from "./draft";
import { graphSchema, type SavedGraph } from "./engine";

/** The shape the daemon's own checks will answer in. */
export interface FlowProblem {
  /** The place of the item, path or side it belongs to; null for the flow itself. */
  place: string | null;
  /** The field at fault. */
  field?: string;
  /** Why, in the daemon's words. Absent for a format problem, which the screen words by field. */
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

/** What keeps a flow from having the daemon's own format. */
export function formatProblems(graph: SavedGraph): FlowProblem[] {
  const result = graphSchema.safeParse(graph);
  if (result.success) return [];
  return result.error.issues.map((issue) => {
    const path = issue.path.filter((part) => typeof part !== "symbol");
    return { place: placeOf(ownerOf(path)) || null, field: fieldOf(path) };
  });
}

const FIELD_ONLY = new Set(["too_small", "too_big", "invalid_format"]);

/** A stored draft, when it has the shape of a flow. Its fields may still be unfinished. */
export function readDraft(value: unknown): SavedGraph | null {
  const result = graphSchema.safeParse(value);
  if (result.success) return result.data;
  return result.error.issues.every((issue) => FIELD_ONLY.has(issue.code))
    ? (value as SavedGraph)
    : null;
}
