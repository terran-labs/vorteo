import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { WorkspaceTab } from "@/workspace-tabs/model";

/**
 * Going to a thread (a sidebar row, a notification, a "go to thread" link) opens that thread's own
 * view of its workspace: the thread alone in the tab strip, plus whatever the owner opened beside
 * it the last time they were there (other threads, terminals, files, splits). Those tabs belong to
 * that view; they do not follow the owner to the next thread.
 *
 * The thread a view belongs to is marked in its tab's `state`, which thread tabs do not otherwise
 * use: the saved layout schema is strict, so a new field would make an older interface discard the
 * whole layout, while `state` already round-trips through every build.
 */
export type WorkspaceTabSlot = "navigation";

export const NAVIGATION_TAB_STATE: JsonValue = { slot: "navigation" };

export function isNavigationTab(tab: WorkspaceTab): boolean {
  const state = tab.state;
  return (
    tab.target.kind === "agent" &&
    typeof state === "object" &&
    state !== null &&
    !Array.isArray(state) &&
    state.slot === "navigation"
  );
}
