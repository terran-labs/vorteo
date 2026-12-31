import type { SidebarStructure } from "@/folders-view/model/structure";
import { useSidebarStructure } from "@/folders-view/state/use-sidebar-structure";
import { useSidebarFolderStore } from "@/sidebar-folders/store";
import {
  useSidebarViewStore,
  type SidebarGroupMode,
  type SidebarListMode,
} from "@/stores/sidebar-view-store";
import { readSidebarViewMode, setSidebarViewMode, type SidebarViewMode } from "./view-mode";

/**
 * The list the sidebar draws. Recent is stored as a view of the folder sidebar, not as a grouping,
 * because an older client cannot read a grouping it does not know; it draws the folders instead.
 */
export function sidebarListMode(input: {
  structure: SidebarStructure;
  groupMode: SidebarGroupMode;
  viewMode: SidebarViewMode;
}): SidebarListMode {
  const { structure, groupMode, viewMode } = input;
  const recent = structure === "folders" && groupMode === "project" && viewMode === "recent";
  return recent ? "recent" : groupMode;
}

export function useSidebarListMode(): SidebarListMode {
  const structure = useSidebarStructure();
  const groupMode = useSidebarViewStore((state) => state.groupMode);
  const viewMode = useSidebarFolderStore((state) => readSidebarViewMode(state.sidebarViewMode));
  return sidebarListMode({ structure, groupMode, viewMode });
}

/** Shows one of the lists. Leaving Recent for another goes back to the folders behind it. */
export function showSidebarList(mode: SidebarListMode): void {
  const stored = readSidebarViewMode(useSidebarFolderStore.getState().sidebarViewMode);
  if (mode === "recent") {
    if (!setSidebarViewMode("recent")) return;
  } else if (stored === "recent") {
    setSidebarViewMode("folders");
  }
  const groupMode: SidebarGroupMode = mode === "status" ? "status" : "project";
  const view = useSidebarViewStore.getState();
  if (view.groupMode !== groupMode) view.setGroupMode(groupMode);
}
