import { COLUMN_BREAKPOINT } from "@/agent-stream/columns/geometry";
import type { SplitNode } from "@/stores/workspace-layout-store";

/** Whether a split subtree contains the pane currently projected full-size. */
export function splitNodeContainsPane(node: SplitNode, paneId: string): boolean {
  if (node.kind === "pane") return node.pane.id === paneId;
  return node.group.children.some((child) => splitNodeContainsPane(child, paneId));
}

/** Whether a workspace pane has another visible pane it can be maximized over. */
export function hasMultipleVisiblePanes(node: SplitNode): boolean {
  let visiblePaneCount = 0;
  const visit = (current: SplitNode): void => {
    if (current.kind === "pane") {
      if (current.pane.hidden !== true) visiblePaneCount += 1;
      return;
    }
    for (const child of current.group.children) {
      visit(child);
      if (visiblePaneCount > 1) return;
    }
  };
  visit(node);
  return visiblePaneCount > 1;
}

interface RightPanelVisibility {
  collapsed?: boolean;
  /** The owner opened the panel, rather than it showing because the window is wide. */
  opened: boolean;
  /** The panel holds a card of its own, such as a pull request. */
  hasPanelCards: boolean;
  /** The focused tab is a thread, whose Tasks, Journal and other cards the panel shows. */
  hasThreadCards: boolean;
  workspaceShellWidth: number;
}

/** Whether the right panel shows. An opened panel needs a card to show, not a wide window. */
export function isRightPanelVisible(input: RightPanelVisibility): boolean {
  if (input.collapsed) return false;
  if (input.opened) return input.hasPanelCards || input.hasThreadCards;
  return input.hasThreadCards && input.workspaceShellWidth >= COLUMN_BREAKPOINT;
}
