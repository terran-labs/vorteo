import {
  foldersTopDown,
  threadsBelow,
  threadWithHelpers,
  type FolderTree,
  type FolderViewThread,
} from "./rows";

/**
 * The status rule, handed in. The folder sidebar writes no status rule of its own: the caller
 * passes the sidebar's one rule for a thread's state and its one way of collapsing many states
 * into the most urgent (`aggregateSidebarStateBuckets` in `utils/sidebar-agent-state`).
 *
 * `rollUp` is applied level by level: a folder's state is the roll-up of its own threads' states
 * and the states of the folders inside it. So it must give the same answer for a list as for the
 * roll-ups of that list's parts, which "the most urgent" does.
 */
export interface FolderStatusRule<T, S> {
  stateOf: (thread: T) => S;
  rollUp: (states: Iterable<S>) => S;
  /** Whether a thread in this state waits for the owner; asked of each thread, not of the roll-up. */
  wantsYou: (state: S) => boolean;
}

export interface FolderRollup<S> {
  /** The one mark for everything below the folder; null for a folder that holds no thread. */
  state: S | null;
  /** Unarchived threads anywhere below, subagents included. */
  threadCount: number;
  /** A thread below waits for the owner, also where a more urgent state is the one shown. */
  wantsYou: boolean;
}

/** One state mark and one count for each folder, from every thread below it. Nothing is stored. */
export function rollUpFolders<T extends FolderViewThread, S>(
  tree: FolderTree<T>,
  rule: FolderStatusRule<T, S>,
): Map<string, FolderRollup<S>> {
  const rollups = new Map<string, FolderRollup<S>>();
  // Innermost folders first, so each folder finds the folders inside it already rolled up.
  for (const node of foldersTopDown(tree).toReversed()) {
    const states: S[] = [];
    let threadCount = 0;
    let wantsYou = false;
    for (const child of node.children) {
      if (child.kind === "thread") {
        for (const row of threadWithHelpers(child)) {
          const state = rule.stateOf(row.thread);
          states.push(state);
          wantsYou ||= rule.wantsYou(state);
        }
        continue;
      }
      const inner = rollups.get(child.folder.id);
      if (!inner) continue;
      threadCount += inner.threadCount;
      wantsYou ||= inner.wantsYou;
      if (inner.state !== null) states.push(inner.state);
    }
    for (const child of node.children) {
      if (child.kind === "thread") threadCount += threadWithHelpers(child).length;
    }
    rollups.set(node.folder.id, {
      state: states.length > 0 ? rule.rollUp(states) : null,
      threadCount,
      wantsYou,
    });
  }
  return rollups;
}

/**
 * Adds up what every thread below each folded folder says, starting from `start`. An open folder is
 * left out, as the rows in it say it themselves, unless it is pinned: Pinned draws it folded.
 */
export function sumFoldedFolders<T extends FolderViewThread, S>(
  tree: FolderTree<T>,
  start: S,
  add: (sum: S, thread: T) => S,
): Map<string, S> {
  const sums = new Map<string, S>();
  for (const node of foldersTopDown(tree)) {
    if (node.collapsed || node.pinned)
      sums.set(node.folder.id, threadsBelow(node).reduce(add, start));
  }
  return sums;
}
