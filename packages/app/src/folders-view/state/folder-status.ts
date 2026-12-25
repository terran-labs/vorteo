import {
  aggregateSidebarStatusKeyStates,
  STATUS_KEY_ORDER,
  type SidebarStatusKeyState,
} from "@/utils/sidebar-agent-state";

function isStatusKeyState(state: string): state is SidebarStatusKeyState {
  const known: readonly string[] = STATUS_KEY_ORDER;
  return known.includes(state);
}

/** What the order reads of a thread. */
interface NeedOrdered {
  id: string;
  ownerWait?: number;
  row: { state: SidebarStatusKeyState; enteredAt: Date };
}

const NEED_GROUP: Record<SidebarStatusKeyState, number> = {
  needs_input: 0,
  failed: 1,
  stalled: 1,
  attention: 1,
  running: 2,
  failed_seen: 3,
  waiting: 3,
  quota_held: 3,
  unfinished: 3,
  done: 4,
};

/** A thread's group among its siblings: waiting for the owner, stopped or stalled, working, in someone else's hands, done. */
export function threadNeedGroup(thread: NeedOrdered): number {
  return (thread.ownerWait ?? 0) > 0 ? 0 : NEED_GROUP[thread.row.state];
}

/**
 * The threads under a starter by what they need: those waiting for the owner, at any depth under
 * them, first; then stopped, working, waiting on something else, and done. Inside a group the
 * newest to enter it comes first, so a row moves only when its group changes.
 */
export function byThreadNeed(left: NeedOrdered, right: NeedOrdered): number {
  return (
    threadNeedGroup(left) - threadNeedGroup(right) ||
    right.row.enteredAt.getTime() - left.row.enteredAt.getTime() ||
    left.id.localeCompare(right.id)
  );
}

/**
 * A folder's mark: the sidebar's one rule for folding many states into one, as a folded project
 * reads its workspaces. New state strings can arrive before the sidebar knows them; they are
 * skipped, never allowed to hide a known urgent state.
 */
export function rollUpFolderStatus(states: Iterable<string>): SidebarStatusKeyState {
  return aggregateSidebarStatusKeyStates(Array.from(states).filter(isStatusKeyState));
}
