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

/** The Host refuses a flow above these too. The nesting counts every list and object. */
const MAX_FLOW_CHARACTERS = 200_000;
const MAX_FLOW_NESTING = 64;

/** Whether JSON is more than a flow may be. Counted level by level, so no depth is too much for it. */
export function isTooLarge(json: unknown): boolean {
  const holds = (value: unknown): value is object => typeof value === "object" && value !== null;
  let level = [json].filter(holds);
  for (let nesting = 1; level.length; nesting += 1) {
    if (nesting > MAX_FLOW_NESTING) return true;
    level = level.flatMap((each) => Object.values(each).filter(holds));
  }
  return (JSON.stringify(json)?.length ?? 0) > MAX_FLOW_CHARACTERS;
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
