import { useSidebarFolderStore } from "@/sidebar-folders/store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { readSidebarViewMode, setSidebarViewMode } from "./view-mode";

/**
 * Brings back the folder list from Active, By directory or Recent. Only the folder list shows a focused
 * folder, and the threads a thread started under it.
 */
export function showFolderList(): void {
  const view = useSidebarViewStore.getState();
  if (view.groupMode === "status") view.setGroupMode("project");
  if (readSidebarViewMode(useSidebarFolderStore.getState().sidebarViewMode) !== "folders") {
    setSidebarViewMode("folders");
  }
}
