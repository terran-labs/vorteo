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
    description: "Includes pinned and finished workspaces.",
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
