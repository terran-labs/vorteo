import { useStableEvent } from "@/hooks/use-stable-event";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import {
  resolveWorkspaceToolAction,
  workspaceToolForTarget,
  type WorkspaceTool,
} from "@/screens/workspace/workspace-tools";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import type { WorkspaceTab } from "@/workspace-tabs/model";

/** The tool on screen, and what a choice in the compact header's tools sheet does. */
export function usePhoneTools(input: {
  workspaceKey: string | null;
  tabs: readonly WorkspaceTab[];
  activeTab: WorkspaceTabDescriptor | null;
  onSelectTab: (tabId: string) => void;
  onCreateThread: () => void;
  onCreateTerminal: () => void;
}): { activeTool: WorkspaceTool | null; selectTool: (tool: WorkspaceTool) => void } {
  const { workspaceKey, tabs, activeTab } = input;
  const openTab = useWorkspaceLayoutStore((state) => state.openTab);
  const selectTool = useStableEvent(function selectTool(tool: WorkspaceTool) {
    if (!workspaceKey) return;
    const action = resolveWorkspaceToolAction({
      tool,
      tabs,
      activeTabId: activeTab?.tabId ?? null,
    });
    switch (action.kind) {
      case "select":
        input.onSelectTab(action.tabId);
        return;
      case "open":
        // Opens the view's own sheet, not its tile inside the conversation: that tile is not drawn
        // while the thread's cards are folded away, and a tap must always show the view.
        openTab({ workspaceKey, target: action.target, intent: "reveal" });
        return;
      case "new-thread":
        input.onCreateThread();
        return;
      case "new-terminal":
        input.onCreateTerminal();
    }
  });
  return { activeTool: workspaceToolForTarget(activeTab?.target), selectTool };
}
