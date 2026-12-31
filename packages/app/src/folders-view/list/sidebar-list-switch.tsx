import type { ReactNode } from "react";
import type { SidebarViewMode } from "@/folders-view/directories/view-mode";
import type { SidebarStructure } from "@/folders-view/model/structure";
import type { SidebarListMode } from "@/stores/sidebar-view-store";

interface SidebarListSwitchProps {
  structure: SidebarStructure;
  groupMode: SidebarListMode;
  viewMode: SidebarViewMode;
  today: ReactNode;
  folders: ReactNode;
  byDirectory: ReactNode;
  loading: ReactNode;
  /** Shortcuts today's rows hold, such as archiving the open Space: drawn with the folder lists. */
  folderShortcuts?: ReactNode;
}

export function SidebarListSwitch(props: SidebarListSwitchProps): ReactNode {
  // Status is one list in every structure; its rows are threads where folders are. Recent is drawn
  // by the same list.
  if (props.groupMode !== "project") return props.today;
  if (props.structure === "folders") {
    return (
      <>
        {props.viewMode === "directory" ? props.byDirectory : props.folders}
        {props.folderShortcuts}
      </>
    );
  }
  if (props.structure === "loading") return props.loading;
  return props.today;
}
