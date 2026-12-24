import type { WorkItem } from "./work-item.js";

/**
 * Asks whether other work under way plans to change the same files. An overlap is advice to wait,
 * not a lock: Git still refuses a push that would lose somebody's commit.
 *
 * A real check needs three things that do not exist yet. A run must carry the files it plans to
 * change. Every live claim must lead to that list, which for other Hosts means writing it on the
 * claim. And two pieces of work that start together must both write their list before either
 * reads the other's, or neither sees the overlap.
 */
export interface OverlapCheck {
  check(work: PlannedWork): Promise<OverlapVerdict>;
}

export interface PlannedWork {
  item: WorkItem;
  /** Paths from the repository's root. */
  files: string[];
}

export type OverlapVerdict =
  /** Not a promise. Only that nothing this check can see overlaps. */
  { kind: "none-known" } | { kind: "overlap"; with: WorkItem; files: string[] };

/** Stands in until runs carry their planned files. It looks at nothing. */
export function createNoOverlapCheck(): OverlapCheck {
  return { check: async () => ({ kind: "none-known" }) };
}
