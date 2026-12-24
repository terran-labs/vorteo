import type { SidebarStatusKeyState } from "@/utils/sidebar-agent-state";
import type { MarkExplanation } from "@/components/ui/mark-hint";

export const FOCUS_EXPLANATION =
  "Show only this item in the sidebar. Use the breadcrumb at the top to go back.";

function plural(count: number, one: string, many: string) {
  return count === 1 ? one : many;
}

export function hiddenItemsExplanation(count: number): MarkExplanation {
  return {
    label: `${count} ${plural(count, "item", "items")} inside`,
    description: "Unfold to see them.",
  };
}

export function projectWorkspacesExplanation(count: number): MarkExplanation {
  return {
    label: `${count} ${plural(count, "open task", "open tasks")}`,
    description: "Includes pinned and finished threads.",
  };
}

export function diffStatExplanation(additions: number, deletions: number): MarkExplanation {
  return {
    label: "Project changes",
    description: `${additions} ${plural(additions, "line", "lines")} added and ${deletions} removed across this project’s checkouts.`,
  };
}

/** For a heading row's leading slot, where the fold arrow appears on hover. */
export function foldExplanation(collapsed: boolean, inside?: string): MarkExplanation {
  const action = collapsed ? "Click the row to unfold it." : "Click the row to fold it.";
  return {
    label: collapsed ? "Expand" : "Collapse",
    description: inside ? `${inside} ${action}` : action,
  };
}

export const CHECK_FOR_UPDATES_EXPLANATION: MarkExplanation = {
  label: "Check for updates",
  description: "Shows update status in Settings.",
};

export const STATUS_EXPLANATION: Record<SidebarStatusKeyState, string> = {
  needs_input: "An agent is waiting for your approval or answer. Open the thread to respond.",
  failed: "An agent stopped with an error. Open the thread to see it.",
  running: "An agent is running here. Nothing is needed from you.",
  attention: "An agent finished. Open the thread to see the result.",
  waiting:
    "An agent waits on a review, on your answer to a question a task depends on, or on another thread to finish.",
  quota_held: "An agent is paused at its usage limit and can continue after reset.",
  unfinished: "Work has stopped with open tasks and no confirmed wait.",
  done: "No agent is running and nothing is waiting for you.",
};

/** A workspace being created or archived shows the working mark, so it takes that state's name. */
export const WORKSPACE_BUSY_EXPLANATION = "This thread is being created or archived.";
